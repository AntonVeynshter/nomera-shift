import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';

function fixture(t, extraSeedIds = []) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-create-id-admission-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const profile = initializeProject(root, { id: 'create-id-admission' });
  const settings = taskStoreOptions(profile);
  const actor = { sessionUuid: randomUUID(), name: 'Creation ID worker' };
  const seedRequest = randomUUID();
  const seed = openStore({ ...settings, initialize: true });
  try {
    seed.createTask({ id: 'existing', title: 'Existing task', acceptance: 'Keep existing work' },
      { actor, requestId: seedRequest });
    for (const id of extraSeedIds)
      seed.createTask({ id, title: 'Other existing task', acceptance: 'Keep existing work' },
        { actor, requestId: randomUUID() });
  } finally { seed.close(); }
  const database = new DatabaseSync(profile.dbPath);
  try { assert.equal(database.prepare('PRAGMA journal_mode=DELETE').get().journal_mode, 'delete'); }
  finally { database.close(); }
  const bytes = fs.readFileSync(profile.dbPath);
  let opens = 0, writers = 0;

  const create = async (requestId, overrides = {}) => {
    const fields = { 'agent-id': actor.sessionUuid, agent: actor.name, id: 'created',
      title: 'Create a task', acceptance: 'Preserve the exact creation input', ...overrides };
    const args = ['task', 'create', '--project', root, '--request-id', requestId];
    for (const [key, value] of Object.entries(fields))
      if (value !== undefined) args.push('--' + key, value);
    const result = await runCLI(args, { cwd: root, env: {},
      openStore(options) {
        opens++;
        if (options.readOnly !== true) writers++;
        return openStore(options);
      } });
    assert.ok(Buffer.byteLength(result.output) <= 2048);
    const reply = JSON.parse(result.output);
    assert.equal(result.exitCode, reply.ok ? 0 : 1);
    return reply;
  };
  const snapshot = (requestId, taskId) => {
    const reader = openStore({ ...settings, readOnly: true });
    try {
      return { existing: reader.getTask('existing'), extra: extraSeedIds.map(id => reader.getTask(id)),
        events: reader.events({}).items, seedReceipt: reader.getRequest(seedRequest), receipt: reader.getRequest(requestId),
        ...(taskId === undefined ? {} : { task: reader.getTask(taskId) }) };
    } finally { reader.close(); }
  };
  const physical = () => {
    const reader = new DatabaseSync(profile.dbPath, { readOnly: true });
    let mode;
    try { mode = reader.prepare('PRAGMA journal_mode').get().journal_mode; }
    finally { reader.close(); }
    return { opens, writers, mode, unchanged: fs.readFileSync(profile.dbPath).equals(bytes) };
  };
  return { create, snapshot, physical };
}

for (const [label, fields] of [
  ['empty task ID', { id: '' }],
  ['blank task ID', { id: ' \t ' }],
  ['over-limit task ID', { id: '🟢'.repeat(100) + 'x' }],
  ['empty dependency ID', { 'depends-on': '' }],
  ['blank dependency ID', { 'depends-on': ' \t ' }],
  ['trailing empty dependency', { 'depends-on': 'existing,' }],
  ['later blank dependency', { 'depends-on': 'existing, \t ' }],
  ['over-limit dependency ID', { 'depends-on': '🟣'.repeat(100) + 'x' }],
]) {
  test('malformed creation ' + label + ' refuses before the cold SQLite writer', async t => {
    const f = fixture(t), requestId = randomUUID(), before = f.snapshot(requestId);
    const reply = await f.create(requestId, fields);
    const measured = f.physical();
    t.diagnostic(JSON.stringify(measured));
    assert.equal(reply.error?.code, 'ARGUMENT_INVALID', JSON.stringify(reply));
    assert.deepEqual(f.snapshot(requestId), before);
    assert.deepEqual(measured, { opens: 0, writers: 0, mode: 'delete', unchanged: true });
  });
}

test('creation ID checks retain earlier caller, required-field, criterion and priority refusals', async t => {
  const f = fixture(t);
  for (const [fields, code, message] of [
    [{ 'agent-id': 'invalid-actor' }, 'AGENT_ID_REQUIRED', /session UUID/],
    [{ title: undefined }, 'ARGUMENT_MISSING', /title/],
    [{ acceptance: '   ' }, 'INVALID_MANUAL_CRITERION', /description/],
    [{ priority: '5' }, 'ARGUMENT_INVALID', /priority/],
  ]) {
    const requestId = randomUUID(), before = f.snapshot(requestId);
    const reply = await f.create(requestId, { id: '', ...fields });
    assert.equal(reply.error?.code, code, JSON.stringify(reply));
    assert.match(reply.error.message, message);
    assert.deepEqual(f.snapshot(requestId), before);
  }
  assert.deepEqual(f.physical(), { opens: 0, writers: 0, mode: 'delete', unchanged: true });
});

test('refused creation ID leaves the request available for a corrected valid creation', async t => {
  const f = fixture(t), requestId = randomUUID(), before = f.snapshot(requestId);
  const refused = await f.create(requestId, { id: '' });
  assert.equal(refused.error?.code, 'ARGUMENT_INVALID');
  assert.deepEqual(f.snapshot(requestId), before);
  assert.deepEqual(f.physical(), { opens: 0, writers: 0, mode: 'delete', unchanged: true });
  const created = await f.create(requestId, { id: ' corrected ', 'depends-on': 'existing' });
  assert.equal(created.ok, true, JSON.stringify(created));
  const saved = f.snapshot(requestId, ' corrected ');
  assert.equal(saved.task.id, ' corrected ');
  assert.deepEqual(saved.task.dependencies, ['existing']);
  assert.notEqual(saved.receipt, null);
  const replay = await f.create(requestId, { id: ' corrected ', 'depends-on': 'existing' });
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.eventSeq, created.eventSeq);
  assert.deepEqual(f.snapshot(requestId, ' corrected '), saved);
});

test('omitted creation IDs and dependencies retain native ID generation and exact replay', async t => {
  const f = fixture(t), requestId = randomUUID();
  const created = await f.create(requestId, { id: undefined });
  assert.equal(created.ok, true, JSON.stringify(created));
  const taskId = created.target.id;
  assert.match(taskId, /^vt-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  const saved = f.snapshot(requestId, taskId);
  assert.deepEqual(saved.task.dependencies, []);
  const replay = await f.create(requestId, { id: undefined });
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.target.id, taskId);
  assert.equal(replay.eventSeq, created.eventSeq);
  assert.deepEqual(f.snapshot(requestId, taskId), saved);
});

const duplicateDependenciesError = { code: 'INVALID_INPUT',
  message: 'dependencies must be a list of distinct task IDs.', details: {} };
const untouched = { opens: 0, writers: 0, mode: 'delete', unchanged: true };

for (const dependencies of ['existing,existing', 'existing,second,existing']) {
  test('duplicate creation dependencies refuse before the cold SQLite writer: ' + dependencies, async t => {
    const f = fixture(t, ['second']), requestId = randomUUID(), before = f.snapshot(requestId);
    const reply = await f.create(requestId, { 'depends-on': dependencies });
    const measured = f.physical();
    t.diagnostic(JSON.stringify(measured));
    assert.deepEqual(reply.error, duplicateDependenciesError, JSON.stringify(reply));
    assert.deepEqual(f.snapshot(requestId), before);
    assert.deepEqual(measured, untouched);
  });
}

test('duplicate dependency checks retain earlier scalar, fence, text and identifier refusals', async t => {
  const f = fixture(t);
  for (const [fields, code, field, message] of [
    [{ acceptance: '   ' }, 'INVALID_MANUAL_CRITERION', undefined, /description/],
    [{ priority: '5' }, 'ARGUMENT_INVALID', undefined, /priority/],
    [{ id: '' }, 'ARGUMENT_INVALID', undefined, /task ID/],
    [{ 'depends-on': 'existing,existing, ' }, 'ARGUMENT_INVALID', undefined, /dependency ID/],
    [{ generation: '-1' }, 'ARGUMENT_INVALID', undefined, /generation/],
    [{ title: '   ' }, 'INVALID_INPUT', 'title', /^title /],
    [{ source: 'x'.repeat(10001), next: 'x'.repeat(10001) }, 'INVALID_INPUT', 'source', /^source /],
    [{ next: 'x'.repeat(10001) }, 'INVALID_INPUT', 'nextAction', /^nextAction /],
    [{ resource: 'machine one', role: ' reviewer' }, 'INVALID_INPUT', undefined, /^resource /],
    [{ role: ' reviewer' }, 'INVALID_INPUT', 'role', /^role /],
  ]) {
    const requestId = randomUUID(), before = f.snapshot(requestId);
    const reply = await f.create(requestId, { 'depends-on': 'existing,existing', ...fields });
    assert.equal(reply.error?.code, code, JSON.stringify(reply));
    assert.match(reply.error.message, message);
    if (field) assert.equal(reply.error.details?.field, field);
    if (fields.resource) assert.deepEqual(reply.error.details, {});
    assert.deepEqual(f.snapshot(requestId), before);
  }
  assert.deepEqual(f.physical(), untouched);
});

test('unique dependency IDs preserve surrounding whitespace, case, Unicode and supplied order', async t => {
  const f = fixture(t, [' existing ', 'Existing', 'Task🙂']), requestId = randomUUID();
  const dependencies = ['Task🙂', 'Existing', ' existing ', 'existing'];
  const fields = { 'depends-on': dependencies.join(',') };
  const created = await f.create(requestId, fields);
  assert.equal(created.ok, true, JSON.stringify(created));
  const saved = f.snapshot(requestId, 'created');
  assert.deepEqual(saved.task.dependencies, dependencies);
  assert.notEqual(saved.receipt, null);
  const replay = await f.create(requestId, fields);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.eventSeq, created.eventSeq);
  assert.deepEqual(f.snapshot(requestId, 'created'), saved);
  assert.equal(f.physical().writers, 2);
});

test('duplicate dependency correction and replay retain the same request and exact ordered intent', async t => {
  const f = fixture(t, ['second']), requestId = randomUUID(), before = f.snapshot(requestId);
  const refused = await f.create(requestId, { 'depends-on': 'existing,existing' });
  assert.deepEqual(refused.error, duplicateDependenciesError);
  assert.deepEqual(f.snapshot(requestId), before);
  assert.deepEqual(f.physical(), untouched);

  const fields = { 'depends-on': 'existing,second' };
  const created = await f.create(requestId, fields);
  assert.equal(created.ok, true, JSON.stringify(created));
  const saved = f.snapshot(requestId, 'created');
  assert.deepEqual(saved.task.dependencies, ['existing', 'second']);
  assert.notEqual(saved.receipt, null);
  const replay = await f.create(requestId, fields);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.eventSeq, created.eventSeq);
  assert.deepEqual(f.snapshot(requestId, 'created'), saved);
  assert.equal(f.physical().writers, 2);

  // Malformed transport input stays before Store even with a committed request ID.
  const malformed = await f.create(requestId, { 'depends-on': 'existing,existing' });
  assert.deepEqual(malformed.error, duplicateDependenciesError);
  assert.equal(f.physical().writers, 2);
  assert.deepEqual(f.snapshot(requestId, 'created'), saved);

  // Reordering distinct dependencies is a different valid input, not a replay.
  const changed = await f.create(requestId, { 'depends-on': 'second,existing' });
  assert.equal(changed.error?.code, 'REQUEST_ID_CONFLICT', JSON.stringify(changed));
  assert.equal(f.physical().writers, 3);
  assert.deepEqual(f.snapshot(requestId, 'created'), saved);
});

for (const [dependency, error] of [
  ['missing', { code: 'TASK_NOT_FOUND', message: 'Task not found.', details: { taskId: 'missing' } }],
  ['created', { code: 'DEPENDENCY_CYCLE',
    message: 'Dependencies must not refer to this task or form a cycle.',
    details: { taskId: 'created', dependencyId: 'created' } }],
]) {
  test('distinct dependency ' + dependency + ' retains its Store domain refusal', async t => {
    const f = fixture(t), requestId = randomUUID(), before = f.snapshot(requestId);
    const reply = await f.create(requestId, { 'depends-on': dependency });
    assert.deepEqual(reply.error, error, JSON.stringify(reply));
    assert.deepEqual(f.snapshot(requestId), before);
    const measured = f.physical();
    assert.equal(measured.opens, 1);
    assert.equal(measured.writers, 1);
  });
}
