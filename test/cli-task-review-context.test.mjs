import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { syncBuiltinESMExports } from 'node:module';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';

const HOLDER = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Review fixture holder' };
const REVIEWER = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Admitted fixture reviewer' };
const REVIEW_INPUT = { decision: 'accepted', artifact: 'review-evidence.txt',
  reason: 'Read the fixture artifact against the stored criterion.' };

function budget() {
  let remaining = 60000;
  const operationContext = { remainingMs() {
    assert.equal(this, operationContext);
    return remaining;
  } };
  return { operationContext, expire() { remaining = 0; } };
}

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cli-review-context-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const profile = initializeProject(root, { id: 'cli-review-context' });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const config = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  config.acceptance = { ...config.acceptance, manualReviewerSessionIds: [REVIEWER.sessionUuid] };
  fs.writeFileSync(profileFile, JSON.stringify(config));
  const settings = taskStoreOptions(profile), knownRequests = [];
  const read = work => {
    const store = openStore(settings);
    try { return work(store); } finally { store.close(); }
  };
  const seed = openStore({ ...settings, initialize: true });
  let task;
  try {
    const createId = randomUUID();
    knownRequests.push(createId);
    const created = seed.createTask({ id: 'review-context-task', title: 'Review the private context fixture',
      acceptance: 'The artifact states the original caller budget requirement.' },
    { actor: HOLDER, requestId: createId });
    assert.deepEqual(created.target, { kind: 'task', id: 'review-context-task' });
    task = seed.getTask(created.target.id);
    assert.equal(task.revision, created.revision);
    const claimId = randomUUID();
    knownRequests.push(claimId);
    const claimed = seed.claimTask(task.id, {}, { actor: HOLDER, requestId: claimId,
      expectedRevision: task.revision, assignmentId: null,
      assignmentGeneration: task.assignmentGeneration });
    assert.deepEqual(claimed.target, { kind: 'task', id: task.id });
    task = seed.getTask(claimed.target.id);
    assert.equal(task.revision, claimed.revision);
  } finally { seed.close(); }
  const artifact = path.join(root, 'review-evidence.txt');
  fs.writeFileSync(artifact, 'The review caller must retain its original execution budget.\n');
  const snapshot = (extra = []) => read(store => ({
    task: store.getTask(task.id), events: store.events({ taskId: task.id, limit: 1000 }),
    receipts: [...knownRequests, ...extra].map(requestId => ({ requestId, value: store.getRequest(requestId) })),
  }));
  const call = async (control, requestId, { target = root, expireAfterFreshReceipt = false,
    reviewInput = REVIEW_INPUT } = {}) => {
    const calls = { opens: 0, closes: 0, receipts: 0, freshReceipts: 0 };
    let storeContext;
    const result = await runCLI(['task', 'review', task.id, '--project', target,
      '--agent-id', REVIEWER.sessionUuid, '--agent', REVIEWER.name, '--request-id', requestId,
      ...Object.entries(reviewInput).flatMap(([name, value]) => ['--' + name, value]),
      '--revision', String(task.revision), '--assignment', task.assignment.id,
      '--generation', String(task.assignmentGeneration)], {
      cwd: root, env: {}, operationContext: control.operationContext,
      openStore(options) {
        calls.opens++;
        storeContext = options.operationContext;
        const store = openStore(options);
        const getRequestEvidence = store.getRequestEvidence.bind(store), close = store.close.bind(store);
        store.getRequestEvidence = (...args) => {
          calls.receipts++;
          const evidence = getRequestEvidence(...args);
          if (evidence.receipt === null && evidence.committed === null) {
            calls.freshReceipts++;
            if (expireAfterFreshReceipt) control.expire();
          }
          return evidence;
        };
        store.close = (...args) => { calls.closes++; return close(...args); };
        return store;
      },
    });
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    return { exitCode: result.exitCode, value: JSON.parse(result.output), calls, storeContext };
  };
  return { root, task, artifact, dbPath: profile.dbPath, call, snapshot };
}

// Observe real project I/O without replacing its results or native Store operations.
function observeProjectIO(t, root) {
  const calls = [], restores = [];
  let active = true;
  const install = (object, key) => {
    const original = object[key];
    const observed = t.mock.method(object, key, (...args) => {
      const file = typeof args[0] === 'string' ? path.resolve(args[0]) : null;
      if (file === root || file?.startsWith(root + path.sep)) calls.push({ method: key, file });
      return Reflect.apply(original, object, args);
    });
    restores.push(() => observed.mock.restore());
  };
  for (const key of ['existsSync', 'accessSync', 'openSync', 'readFileSync', 'statSync', 'lstatSync']) install(fs, key);
  install(fs.realpathSync, 'native');
  syncBuiltinESMExports();
  const stop = () => {
    if (!active) return;
    active = false;
    for (const restore of restores.reverse()) restore();
    syncBuiltinESMExports();
  };
  t.after(stop);
  return { calls, stop };
}

test('CLI review retains one caller context through authorized SQLite success and recorded replay', async t => {
  const f = fixture(t), requestId = '  review-key-ø-😀  ', control = budget();
  const result = await f.call(control, requestId);
  assert.equal(result.exitCode, 0, JSON.stringify(result.value));
  assert.equal(result.value.ok, true);
  assert.equal(result.storeContext, control.operationContext);
  assert.deepEqual(result.calls, { opens: 1, closes: 1, receipts: 1, freshReceipts: 1 });
  assert.equal(result.value.reviewRef, 'review:' + requestId);
  assert.equal(result.value.reviewDecision, 'accepted');
  const after = f.snapshot([requestId]);
  assert.equal(after.task.revision, f.task.revision + 1);
  assert.equal(after.task.currentTechnicalReview.reviewer.sessionUuid, REVIEWER.sessionUuid);
  assert.equal(after.task.assignment.holder.sessionUuid, HOLDER.sessionUuid);
  assert.ok(after.receipts.at(-1).value?.result, 'A real committed receipt records the review.');
  assert.equal(result.value.requestId, requestId);
  assert.equal(after.receipts.at(-1).value.result.requestId, requestId);
  fs.unlinkSync(f.artifact);
  const replayControl = budget();
  const replay = await f.call(replayControl, requestId);
  assert.equal(replay.exitCode, 0, JSON.stringify(replay.value));
  assert.equal(replay.value.replayed, true);
  assert.equal(replay.storeContext, replayControl.operationContext);
  assert.deepEqual(replay.calls, { opens: 1, closes: 1, receipts: 1, freshReceipts: 0 });
  assert.equal(replay.value.eventSeq, result.value.eventSeq);
  assert.equal(replay.value.reviewRef, result.value.reviewRef);
  assert.deepEqual(f.snapshot([requestId]), after, 'Replay neither rereads missing proof nor duplicates effects.');
});

for (const project of ['existing', 'missing']) {
  test('CLI review refuses an expired caller before ' + project + ' project discovery', async t => {
    const f = fixture(t), requestId = randomUUID(), control = budget();
    const before = f.snapshot([requestId]);
    control.expire();
    const io = observeProjectIO(t, f.root);
    let result;
    try {
      result = await f.call(control, requestId,
        { target: project === 'existing' ? f.root : path.join(f.root, 'missing-project') });
    } finally { io.stop(); }
    assert.equal(result.exitCode, 1, JSON.stringify(result.value));
    assert.equal(result.value.error.code, 'RUN_DEADLINE_EXCEEDED', JSON.stringify(result.value));
    assert.deepEqual(result.calls, { opens: 0, closes: 0, receipts: 0, freshReceipts: 0 });
    assert.deepEqual(io.calls, [], 'An expired caller cannot inspect the selected project.');
    assert.deepEqual(f.snapshot([requestId]), before, 'No task, event or receipt changes.');
  });
}

test('CLI review retains expiry after a real fresh receipt read without recording a review', async t => {
  const f = fixture(t), requestId = randomUUID(), control = budget();
  const before = f.snapshot([requestId]);
  const result = await f.call(control, requestId, { expireAfterFreshReceipt: true });
  assert.equal(result.exitCode, 1, JSON.stringify(result.value));
  assert.equal(result.value.error.code, 'RUN_DEADLINE_EXCEEDED', JSON.stringify(result.value));
  assert.equal(result.storeContext, control.operationContext);
  assert.deepEqual(result.calls, { opens: 1, closes: 1, receipts: 1, freshReceipts: 1 });
  assert.deepEqual(f.snapshot([requestId]), before, 'The expired review creates no durable effect.');
});

test('CLI review preserves a maximum escaped key when the repeated review reference needs a detail', async t => {
  const f = fixture(t), requestId = 'r' + '\u0000'.repeat(199);
  const first = await f.call(budget(), requestId);
  assert.equal(first.exitCode, 0, JSON.stringify(first.value));
  assert.equal(first.value.requestId, requestId);
  const before = f.snapshot([requestId]), recorded = before.receipts.at(-1).value;
  assert.equal(recorded.result.requestId, requestId);
  assert.equal(before.task.currentTechnicalReview.ref, 'review:' + requestId);
  fs.unlinkSync(f.artifact);
  const replay = await f.call(budget(), requestId);
  assert.equal(replay.exitCode, 0, JSON.stringify(replay.value));
  assert.equal(replay.value.requestId, requestId);
  assert.equal(replay.value.replayed, true);
  assert.equal(replay.value.eventSeq, recorded.result.eventSeq);
  assert.deepEqual(f.snapshot([requestId]), before);
});

for (const field of ['decision', 'artifact', 'reason']) {
  for (const mode of ['missing', 'empty']) {
    test('CLI review rejects ' + mode + ' ' + field + ' before opening cold SQLite', async t => {
      const f = fixture(t), requestId = randomUUID(), beforeState = f.snapshot([requestId]);
      const writer = new DatabaseSync(f.dbPath);
      try { assert.equal(writer.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete'); }
      finally { writer.close(); }
      const beforeBytes = fs.readFileSync(f.dbPath);
      for (const suffix of ['-wal', '-shm']) assert.equal(fs.existsSync(f.dbPath + suffix), false);
      const reviewInput = { ...REVIEW_INPUT };
      if (mode === 'missing') delete reviewInput[field];
      else reviewInput[field] = '';
      const result = await f.call(budget(), requestId, { reviewInput });
      const reader = new DatabaseSync(f.dbPath, { readOnly: true });
      let journalMode;
      try { journalMode = reader.prepare('PRAGMA journal_mode').get().journal_mode; }
      finally { reader.close(); }
      const unchanged = fs.readFileSync(f.dbPath).equals(beforeBytes);
      const wal = fs.existsSync(f.dbPath + '-wal'), shm = fs.existsSync(f.dbPath + '-shm');
      t.diagnostic(JSON.stringify({ field, mode, opens: result.calls.opens, closes: result.calls.closes,
        journalMode, unchanged, wal, shm, code: result.value.error?.code }));
      assert.equal(result.exitCode, 1, JSON.stringify(result.value));
      assert.equal(result.value.error?.code, 'ARGUMENT_MISSING', JSON.stringify(result.value));
      assert.equal(result.value.error?.message, 'Option --' + field + ' is required.');
      assert.equal(result.calls.opens, 0);
      assert.equal(result.calls.closes, 0);
      assert.equal(result.calls.receipts, 0);
      assert.equal(journalMode, 'delete');
      assert.equal(unchanged, true);
      assert.equal(wal, false);
      assert.equal(shm, false);
      assert.deepEqual(f.snapshot([requestId]), beforeState, 'No review, event or receipt is committed.');
    });
  }
}

test('CLI review preserves required decision then artifact then reason order', async t => {
  const f = fixture(t);
  for (const [reviewInput, field] of [
    [{}, 'decision'],
    [{ decision: 'accepted' }, 'artifact'],
    [{ decision: 'accepted', artifact: 'review-evidence.txt' }, 'reason'],
  ]) {
    const result = await f.call(budget(), randomUUID(), { reviewInput });
    assert.equal(result.exitCode, 1, JSON.stringify(result.value));
    assert.equal(result.value.error?.code, 'ARGUMENT_MISSING');
    assert.equal(result.value.error?.message, 'Option --' + field + ' is required.');
    assert.equal(result.calls.opens, 0);
  }
});

test('CLI review retains caller deadline priority over missing review fields', async t => {
  const f = fixture(t), control = budget(), requestId = randomUUID();
  const before = f.snapshot([requestId]);
  control.expire();
  const io = observeProjectIO(t, f.root);
  let result;
  try { result = await f.call(control, requestId, { reviewInput: {} }); }
  finally { io.stop(); }
  assert.equal(result.exitCode, 1, JSON.stringify(result.value));
  assert.equal(result.value.error?.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(result.calls.opens, 0);
  assert.deepEqual(io.calls, []);
  assert.deepEqual(f.snapshot([requestId]), before);
});
