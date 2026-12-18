import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';

const LIMIT = '\u{1F642}'.repeat(5000);
const OVER = LIMIT + 'x';
assert.equal(LIMIT.length, 10000);
assert.equal(OVER.length, 10001);

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-create-optional-admission-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const profile = initializeProject(root, { id: 'create-optional-admission' });
  const settings = taskStoreOptions(profile);
  const actor = { sessionUuid: randomUUID(), name: 'Optional text author' };
  const seedRequest = randomUUID();
  const seed = openStore({ ...settings, initialize: true });
  let seedId;
  try {
    seedId = seed.createTask({ title: 'Preserve existing work', acceptance: 'Keep existing work unchanged' },
      { actor, requestId: seedRequest }).target.id;
  } finally { seed.close(); }
  const db = new DatabaseSync(profile.dbPath);
  try { assert.equal(db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode, 'delete'); }
  finally { db.close(); }
  const bytes = fs.readFileSync(profile.dbPath);
  let opens = 0, writers = 0;
  const create = async (fields = {}, requestId = randomUUID(), positional = []) => {
    const values = { 'agent-id': actor.sessionUuid, agent: actor.name, id: 'optional-new',
      title: 'Create an optional-text task', acceptance: 'Preserve supplied optional text', ...fields };
    const args = ['task', 'create', ...positional, '--project', root, '--request-id', requestId];
    for (const [name, value] of Object.entries(values))
      if (value !== undefined) args.push('--' + name, value);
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
  const observe = () => {
    const unchanged = fs.readFileSync(profile.dbPath).equals(bytes);
    const immediateWal = fs.existsSync(profile.dbPath + '-wal');
    const immediateShm = fs.existsSync(profile.dbPath + '-shm');
    const reader = new DatabaseSync(profile.dbPath, { readOnly: true });
    let mode;
    try { mode = reader.prepare('PRAGMA journal_mode').get().journal_mode; }
    finally { reader.close(); }
    return { opens, writers, mode, unchanged, immediateWal, immediateShm,
      walAfterProbe: fs.existsSync(profile.dbPath + '-wal'),
      shmAfterProbe: fs.existsSync(profile.dbPath + '-shm') };
  };
  const inspect = requestId => {
    const reader = openStore({ ...settings, readOnly: true });
    try {
      let task;
      try { task = reader.getTask('optional-new'); }
      catch (error) { if (error.code !== 'TASK_NOT_FOUND') throw error; task = null; }
      return { task, seed: reader.getTask(seedId), events: reader.events({}).items,
        receipt: reader.getRequest(requestId), seedReceipt: reader.getRequest(seedRequest) };
    } finally { reader.close(); }
  };
  return { actor, create, observe, inspect };
}

const untouched = { opens: 0, writers: 0, mode: 'delete', unchanged: true,
  immediateWal: false, immediateShm: false, walAfterProbe: false, shmAfterProbe: false };

for (const [option, field] of [['source', 'source'], ['next', 'nextAction']]) {
  for (const [label, value] of [['ASCII', 'x'.repeat(10001)], ['UTF-16 emoji', OVER]]) {
    test('over-limit create ' + option + ' (' + label + ') refuses before the cold SQLite writer', async t => {
      const f = fixture(t), requestId = randomUUID();
      const before = f.inspect(requestId);
      // When both fields are malformed, the existing source-before-next order remains.
      const fields = option === 'source' ? { source: value, next: OVER } : { next: value };
      const reply = await f.create(fields, requestId);
      const immediate = f.observe();
      const after = f.inspect(requestId);
      t.diagnostic(JSON.stringify({ ...immediate, logicalUnchanged: isDeepStrictEqual(after, before) }));
      assert.equal(reply.error?.code, 'INVALID_INPUT', JSON.stringify(reply));
      assert.equal(reply.error?.details?.field, field);
      assert.equal(reply.error.message, field + ' must be a string of at most 10000 characters.');
      assert.deepEqual(after, before);
      assert.deepEqual(immediate, untouched);
      assert.deepEqual(f.observe(), untouched);
    });
  }
}

test('create optional text retains earlier caller, criterion, priority, ID, fence and title refusals', async t => {
  const f = fixture(t);
  const cases = [
    [{ 'agent-id': 'invalid-actor' }, [], 'AGENT_ID_REQUIRED'],
    [{}, ['unexpected-task'], 'ARGUMENT_INVALID'],
    [{ title: undefined }, [], 'ARGUMENT_MISSING'],
    [{ acceptance: undefined }, [], 'ARGUMENT_MISSING'],
    [{ acceptance: '   ' }, [], 'INVALID_MANUAL_CRITERION'],
    [{ artifact: 'future.bin' }, [], 'ARTIFACT_CRITERION_INVALID'],
    [{ priority: '5' }, [], 'ARGUMENT_INVALID'],
    [{ id: '' }, [], 'ARGUMENT_INVALID'],
    [{ 'depends-on': ',existing' }, [], 'ARGUMENT_INVALID'],
    [{ revision: '0' }, [], 'ARGUMENT_INVALID'],
    [{ assignment: '   ' }, [], 'ARGUMENT_INVALID'],
    [{ generation: '-1' }, [], 'ARGUMENT_INVALID'],
    [{ title: '   ' }, [], 'INVALID_INPUT', 'title'],
    [{ title: 'x'.repeat(10001) }, [], 'INVALID_INPUT', 'title'],
  ];
  for (const [fields, positional, code, field] of cases) {
    const requestId = randomUUID(), before = f.inspect(requestId);
    const reply = await f.create({ source: 'x'.repeat(10001), next: 'x'.repeat(10001), ...fields },
      requestId, positional);
    assert.equal(reply.error?.code, code, JSON.stringify(reply));
    if (field) assert.equal(reply.error?.details?.field, field);
    assert.deepEqual(f.inspect(requestId), before);
  }
  assert.deepEqual(f.observe(), untouched);
});

test('create optional text preserves omitted, empty and whitespace values', async t => {
  for (const fields of [{}, { source: '', next: '' }, { source: ' \t ', next: ' \n ' }]) {
    const f = fixture(t), requestId = randomUUID();
    const reply = await f.create(fields, requestId);
    assert.equal(reply.ok, true, JSON.stringify(reply));
    const saved = f.inspect(requestId);
    assert.equal(saved.task.source, fields.source ?? 'agent:' + f.actor.sessionUuid);
    assert.equal(saved.task.nextAction, fields.next ?? '');
    assert.notEqual(saved.receipt, null);
    assert.equal(f.observe().writers, 1);
  }
});

for (const [option, field] of [['source', 'source'], ['next', 'nextAction']]) {
  test('create ' + option + ' correction, UTF-16 boundary and durable replay preserve exact intent', async t => {
    const f = fixture(t), requestId = randomUUID();
    const before = f.inspect(requestId);
    const refused = await f.create({ [option]: OVER }, requestId);
    assert.equal(refused.error?.code, 'INVALID_INPUT');
    assert.equal(refused.error?.details?.field, field);
    assert.deepEqual(f.inspect(requestId), before);
    assert.deepEqual(f.observe(), untouched);

    const first = await f.create({ [option]: LIMIT }, requestId);
    assert.equal(first.ok, true, JSON.stringify(first));
    const saved = f.inspect(requestId);
    assert.equal(saved.task[field], LIMIT);
    assert.notEqual(saved.receipt, null);
    const replay = await f.create({ [option]: LIMIT }, requestId);
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.replayed, true);
    assert.equal(replay.eventSeq, first.eventSeq);
    assert.deepEqual(f.inspect(requestId), saved);
    assert.equal(f.observe().writers, 2);

    // Malformed transport arguments are refused before services, even with a reused request ID.
    const malformed = await f.create({ [option]: OVER }, requestId);
    assert.equal(malformed.error?.code, 'INVALID_INPUT');
    assert.equal(malformed.error?.details?.field, field);
    assert.equal(f.observe().writers, 2);
    assert.deepEqual(f.inspect(requestId), saved);

    // A different valid intent still reaches the existing durable conflict check.
    const changed = await f.create({ [option]: 'different valid text' }, requestId);
    assert.equal(changed.error?.code, 'REQUEST_ID_CONFLICT', JSON.stringify(changed));
    assert.deepEqual(f.inspect(requestId), saved);
    assert.equal(f.observe().writers, 3);
  });
}
