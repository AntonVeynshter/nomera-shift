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

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-create-priority-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const profile = initializeProject(root, { id: 'create-priority-admission' });
  const settings = taskStoreOptions(profile);
  const actor = { sessionUuid: randomUUID(), name: 'Priority author' };
  const seedRequest = randomUUID();
  const seed = openStore({ ...settings, initialize: true });
  let seedId;
  try {
    seedId = seed.createTask({ title: 'Preserve existing work', acceptance: 'Keep the existing task intact' },
      { actor, requestId: seedRequest }).target.id;
  } finally { seed.close(); }
  const db = new DatabaseSync(profile.dbPath);
  try { assert.equal(db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode, 'delete'); }
  finally { db.close(); }
  const bytes = fs.readFileSync(profile.dbPath);
  let opens = 0, writers = 0;
  const create = async (fields = {}, requestId = randomUUID(), positional = []) => {
    const values = { 'agent-id': actor.sessionUuid, agent: actor.name, id: 'priority-new',
      title: 'Create a priority task', acceptance: 'Retain the requested priority', ...fields };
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
    const db = new DatabaseSync(profile.dbPath, { readOnly: true });
    let mode;
    try { mode = db.prepare('PRAGMA journal_mode').get().journal_mode; }
    finally { db.close(); }
    return { opens, writers, mode, unchanged: fs.readFileSync(profile.dbPath).equals(bytes) };
  };
  const inspect = (requestId, taskId = 'priority-new') => {
    const reader = openStore({ ...settings, readOnly: true });
    try {
      let task;
      try { task = reader.getTask(taskId); }
      catch (error) { if (error.code !== 'TASK_NOT_FOUND') throw error; task = null; }
      return { task, seed: reader.getTask(seedId), events: reader.events({}).items,
        taskEvents: reader.events({ taskId }).items, receipt: reader.getRequest(requestId), seedReceipt: reader.getRequest(seedRequest) };
    } finally { reader.close(); }
  };
  return { create, observe, inspect };
}

for (const priority of ['5', '1.5']) {
  test('invalid priority ' + priority + ' refuses before the cold SQLite writer', async t => {
    const f = fixture(t), requestId = randomUUID();
    const before = f.inspect(requestId);
    const reply = await f.create({ priority }, requestId);
    const after = f.inspect(requestId);
    const measured = { ...f.observe(), logicalUnchanged: isDeepStrictEqual(after, before) };
    t.diagnostic(JSON.stringify(measured));
    assert.equal(reply.error?.code, 'ARGUMENT_INVALID', JSON.stringify(reply));
    assert.deepEqual(after, before, 'existing task, events and both request receipts must remain unchanged');
    assert.deepEqual(measured, { opens: 0, writers: 0, mode: 'delete', unchanged: true, logicalUnchanged: true });
  });
}

test('create priority keeps earlier caller, arity, required-field and criterion refusals', async t => {
  const f = fixture(t);
  const cases = [
    [{ 'agent-id': 'invalid-actor' }, [], 'AGENT_ID_REQUIRED'],
    [{}, ['unexpected-task'], 'ARGUMENT_INVALID'],
    [{ title: undefined }, [], 'ARGUMENT_MISSING'],
    [{ acceptance: undefined }, [], 'ARGUMENT_MISSING'],
    [{ acceptance: '   ' }, [], 'INVALID_MANUAL_CRITERION'],
    [{ artifact: 'future.bin' }, [], 'ARTIFACT_CRITERION_INVALID'],
    [{ 'review-subject': 'subject.patch' }, [], 'ARGUMENT_MISSING'],
    [{ artifact: 'future.bin', sha256: 'a'.repeat(64), deployment: 'release-one' }, [], 'DEPLOYMENT_CRITERION_INVALID'],
  ];
  for (const [fields, positional, code] of cases) {
    const requestId = randomUUID(), before = f.inspect(requestId);
    const reply = await f.create({ priority: '5', ...fields }, requestId, positional);
    assert.equal(reply.error?.code, code, JSON.stringify(reply));
    if (positional.length) assert.match(reply.error.message, /does not accept an existing task ID/);
    assert.deepEqual(f.inspect(requestId), before);
  }
  assert.deepEqual(f.observe(), { opens: 0, writers: 0, mode: 'delete', unchanged: true });
});

test('valid priority retains the existing explicit fence and task ID validation', async t => {
  const f = fixture(t);
  for (const [fields, message] of [
    [{ revision: '0' }, /--revision is outside its supported range/],
    [{ id: '' }, /task ID must be nonblank and contain at most 200 UTF-16 code units/],
  ]) {
    const requestId = randomUUID(), before = f.inspect(requestId);
    const reply = await f.create({ priority: '2', ...fields }, requestId);
    assert.equal(reply.error?.code, 'ARGUMENT_INVALID', JSON.stringify(reply));
    assert.match(reply.error.message, message);
    assert.deepEqual(f.inspect(requestId), before);
  }
});

test('leading-zero priority and exact durable create replay retain the original result', async t => {
  const f = fixture(t), requestId = randomUUID();
  const fields = { priority: '04' };
  const first = await f.create(fields, requestId);
  assert.equal(first.ok, true, JSON.stringify(first));
  const saved = f.inspect(requestId);
  assert.equal(saved.task.priority, 4);
  assert.equal(saved.taskEvents.length, 1);
  assert.notEqual(saved.receipt, null);
  const replay = await f.create(fields, requestId);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.eventSeq, first.eventSeq);
  assert.deepEqual(f.inspect(requestId), saved);
  assert.equal(f.observe().writers, 2);
});
