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
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-create-title-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const profile = initializeProject(root, { id: 'create-title-admission' });
  const settings = taskStoreOptions(profile);
  const actor = { sessionUuid: randomUUID(), name: 'Title author' };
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
    const values = { 'agent-id': actor.sessionUuid, agent: actor.name, id: 'title-new',
      title: 'Create a title task', acceptance: 'Retain the exact supplied title', ...fields };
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
    return { opens, writers, mode, unchanged: fs.readFileSync(profile.dbPath).equals(bytes),
      wal: fs.existsSync(profile.dbPath + '-wal'), shm: fs.existsSync(profile.dbPath + '-shm') };
  };
  const inspect = requestId => {
    const reader = openStore({ ...settings, readOnly: true });
    try {
      let task;
      try { task = reader.getTask('title-new'); }
      catch (error) { if (error.code !== 'TASK_NOT_FOUND') throw error; task = null; }
      return { task, seed: reader.getTask(seedId), events: reader.events({}).items,
        receipt: reader.getRequest(requestId), seedReceipt: reader.getRequest(seedRequest) };
    } finally { reader.close(); }
  };
  return { create, observe, inspect };
}

const untouched = { opens: 0, writers: 0, mode: 'delete', unchanged: true, wal: false, shm: false };

for (const [label, title] of [['blank', ' \t '], ['over-limit', 'x'.repeat(10001)]]) {
  test(label + ' create title refuses before the cold SQLite writer', async t => {
    const f = fixture(t), requestId = randomUUID();
    const before = f.inspect(requestId);
    const reply = await f.create({ title }, requestId);
    const after = f.inspect(requestId);
    const measured = { ...f.observe(), logicalUnchanged: isDeepStrictEqual(after, before) };
    t.diagnostic(JSON.stringify(measured));
    assert.equal(reply.error?.code, 'INVALID_INPUT', JSON.stringify(reply));
    assert.equal(reply.error?.details?.field, 'title');
    assert.match(reply.error.message, /title must be a nonempty string of at most 10000 characters/);
    assert.deepEqual(after, before);
    assert.deepEqual(measured, { ...untouched, logicalUnchanged: true });
  });
}

test('create title retains earlier caller, required-field, criterion, priority, ID and fence refusals', async t => {
  const f = fixture(t);
  const cases = [
    [{ 'agent-id': 'invalid-actor' }, [], 'AGENT_ID_REQUIRED'],
    [{}, ['unexpected-task'], 'ARGUMENT_INVALID'],
    [{ title: undefined }, [], 'ARGUMENT_MISSING'],
    [{ title: '' }, [], 'ARGUMENT_MISSING'],
    [{ acceptance: undefined }, [], 'ARGUMENT_MISSING'],
    [{ acceptance: '   ' }, [], 'INVALID_MANUAL_CRITERION'],
    [{ artifact: 'future.bin' }, [], 'ARTIFACT_CRITERION_INVALID'],
    [{ priority: '5' }, [], 'ARGUMENT_INVALID'],
    [{ id: '' }, [], 'ARGUMENT_INVALID'],
    [{ 'depends-on': ',existing' }, [], 'ARGUMENT_INVALID'],
    [{ revision: '0' }, [], 'ARGUMENT_INVALID'],
    [{ assignment: '   ' }, [], 'ARGUMENT_INVALID'],
    [{ generation: '-1' }, [], 'ARGUMENT_INVALID'],
  ];
  for (const [fields, positional, code] of cases) {
    const requestId = randomUUID(), before = f.inspect(requestId);
    const reply = await f.create({ title: '   ', ...fields }, requestId, positional);
    assert.equal(reply.error?.code, code, JSON.stringify(reply));
    assert.deepEqual(f.inspect(requestId), before);
  }
  assert.deepEqual(f.observe(), untouched);
});

test('title correction, the UTF-16 boundary and exact durable replay retain the supplied string', async t => {
  const f = fixture(t), requestId = randomUUID();
  const before = f.inspect(requestId);
  const refused = await f.create({ title: '   ' }, requestId);
  assert.equal(refused.error?.code, 'INVALID_INPUT');
  assert.deepEqual(f.inspect(requestId), before);
  assert.deepEqual(f.observe(), untouched);
  const title = ' ' + 'x'.repeat(9996) + '\u{1F6AA}' + ' ';
  assert.equal(title.length, 10000);
  const first = await f.create({ title }, requestId);
  assert.equal(first.ok, true, JSON.stringify(first));
  const saved = f.inspect(requestId);
  assert.equal(saved.task.title, title);
  assert.notEqual(saved.receipt, null);
  const replay = await f.create({ title }, requestId);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.eventSeq, first.eventSeq);
  assert.deepEqual(f.inspect(requestId), saved);
  assert.equal(f.observe().writers, 2);
});
