import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-task-fences-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const profile = initializeProject(root, { id: 'cli-ordinary-fences' });
  const actor = { sessionUuid: randomUUID(), name: 'Claimant' };
  const store = openStore({ ...taskStoreOptions(profile), initialize: true });
  let task;
  try {
    const created = store.createTask({ title: 'Retain the original receipt', acceptance: 'Check the exact task.' },
      { actor, requestId: randomUUID() });
    assert.equal(created.target.kind, 'task');
    task = store.getTask(created.target.id);
    assert.equal(task.revision, created.revision);
  } finally { store.close(); }
  const db = new DatabaseSync(profile.dbPath);
  try { assert.equal(db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete'); }
  finally { db.close(); }
  let opens = 0;
  const call = async (args, requestId = randomUUID()) => {
    const result = await runCLI(['task', ...args, '--project', root,
      '--agent-id', actor.sessionUuid, '--agent', actor.name, '--request-id', requestId],
    { cwd: root, env: {}, openStore(settings) { opens++; return openStore(settings); } });
    assert.ok(Buffer.byteLength(result.output) <= 2048);
    const reply = JSON.parse(result.output);
    assert.equal(result.exitCode, reply.ok ? 0 : 1);
    return reply;
  };
  return { root, profile, id: task.id, call, opens: () => opens };
}

test('ordinary task fences and claim or author operands fail before mutable open', async t => {
  const { call, id, profile, opens } = fixture(t);
  const before = fs.readFileSync(profile.dbPath);
  const author = ['author-accept', id, '--decision', 'accepted', '--evidence', 'Review recorded'];
  const operations = [
    ['create', '--title', 'New task', '--acceptance', 'Review it'],
    ['claim', id], ['comment', id, '--text', 'Ready'],
    ['renew', id, '--progress', 'Checking', '--evidence', 'Sample', '--renewal-number', '0'],
    ['question-read', id, 'q'], ['question-resolve', id, 'q', '--text', 'Answered'], author,
  ];
  const malformed = operations.flatMap(operation => [
    [...operation, '--revision', '0'], [...operation, '--assignment', 'x'.repeat(201)],
    [...operation, '--generation', '1.5'],
  ]);
  malformed.push(['claim'], ['claim', id, 'extra'], ['claim', ' '],
    [...author, 'extra'], ['author-accept', ' ', ...author.slice(2)],
    ['author-accept', id, '--evidence', 'Read'], ['author-accept', id, '--decision', 'accepted'],
    ['author-accept', id, '--decision', 'maybe', '--evidence', 'Read'],
    [...author.slice(0, -1), ' '], [...author.slice(0, -1), 'x'.repeat(10001)]);
  const errors = [];
  for (const args of malformed) {
    const reply = await call(args);
    assert.equal(reply.ok, false, args[0]);
    if (args[0] === 'renew') assert.equal(reply.error?.code, 'ARGUMENT_INVALID',
      'A malformed renewal fence must not pass through a missing-counter refusal.');
    errors.push(reply.error?.code);
  }
  const db = new DatabaseSync(profile.dbPath, { readOnly: true });
  let mode;
  try { mode = db.prepare('PRAGMA journal_mode').get().journal_mode; }
  finally { db.close(); }
  assert.deepEqual({ opens: opens(), mode, unchanged: fs.readFileSync(profile.dbPath).equals(before) },
    { opens: 0, mode: 'delete', unchanged: true });
  for (const code of errors) assert.ok(['ARGUMENT_INVALID', 'ARGUMENT_MISSING', 'INVALID_INPUT'].includes(code), code);
});

test('resume explicit fences refuse before mutable open with the existing error contract', async t => {
  const cases = [
    { name: 'revision', flags: ['--revision', '0'], message: '--revision is outside its supported range.' },
    { name: 'assignment', flags: ['--assignment', 'x'.repeat(201)],
      message: 'assignment must be nonblank and contain at most 200 UTF-16 code units.' },
    { name: 'generation', flags: ['--generation', '1.5'], message: '--generation must be an integer.' },
    { name: 'task ID stays before revision', id: ' ', flags: ['--revision', '0'],
      message: 'task ID must be nonblank and contain at most 200 UTF-16 code units.' },
  ];
  for (const entry of cases) await t.test(entry.name, async t => {
    const f = fixture(t), before = fs.readFileSync(f.profile.dbPath);
    const reply = await f.call(['resume', entry.id ?? f.id, ...entry.flags]);
    assert.equal(reply.ok, false);
    assert.equal(reply.error?.code, 'ARGUMENT_INVALID');
    assert.equal(reply.error?.message, entry.message);
    const db = new DatabaseSync(f.profile.dbPath, { readOnly: true });
    let mode;
    try { mode = db.prepare('PRAGMA journal_mode').get().journal_mode; }
    finally { db.close(); }
    assert.deepEqual({
      opens: f.opens(), mode,
      unchanged: fs.readFileSync(f.profile.dbPath).equals(before),
      wal: fs.existsSync(f.profile.dbPath + '-wal'),
      shm: fs.existsSync(f.profile.dbPath + '-shm'),
    }, { opens: 0, mode: 'delete', unchanged: true, wal: false, shm: false });
  });
});

test('claim retains explicit and omitted coordinates on replay, and fresh stale coordinates refuse', async t => {
  for (const flags of [[], ['--revision', '1', '--generation', '0']]) {
    const { call, id, profile } = fixture(t);
    const key = randomUUID();
    const claim = ['claim', id, ...flags];
    const first = await call(claim, key);
    assert.equal(first.ok, true, JSON.stringify(first));
    const changed = await call(['comment', id, '--text', 'Newer revision']);
    assert.equal(changed.ok, true, JSON.stringify(changed));
    const replay = await call(claim, key);
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.replayed, true);
    assert.equal(replay.eventSeq, first.eventSeq);
    assert.equal(replay.revision, first.revision);
    const stale = await call(['claim', id, '--revision', '1', '--generation', '0']);
    assert.equal(stale.ok, false);
    const store = openStore({ ...taskStoreOptions(profile), readOnly: true });
    try {
      assert.equal(store.getTask(id).revision, changed.revision);
      assert.equal(store.events({ taskId: id }).items.length, 3);
    } finally { store.close(); }
  }
});

for (const [label, fields] of [
  ['missing fields', []],
  ['invalid values', ['--decision', 'approved', '--evidence', ' ']],
]) {
  test('author acceptance keeps actor admission ahead of ' + label + ' and malformed fences', async t => {
    const f = fixture(t), requestId = randomUUID();
    const before = fs.readFileSync(f.profile.dbPath);
    let opens = 0;
    const result = await runCLI(['task', 'author-accept', f.id, ...fields,
      '--revision', 'broken', '--project', f.root,
      '--agent-id', 'invalid-actor', '--agent', 'Caller', '--request-id', requestId],
    { cwd: f.root, env: {}, openStore(settings) { opens++; return openStore(settings); } });
    const reply = JSON.parse(result.output);
    assert.equal(result.exitCode, 1, result.output);
    assert.equal(reply.error?.code, 'AGENT_ID_REQUIRED', result.output);
    assert.equal(reply.requestId, requestId);
    assert.equal(opens, 0);
    assert.equal(fs.readFileSync(f.profile.dbPath).equals(before), true);
  });
}
