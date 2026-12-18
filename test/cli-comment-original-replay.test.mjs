import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';

const DAY = 86400000;
const A = { sessionUuid: 'd1000001-1111-4111-8111-111111111111', name: 'Original comment author' };
const B = { sessionUuid: 'd1000002-2222-4222-8222-222222222222', name: 'Later task holder' };
const C = { sessionUuid: 'd1000003-3333-4333-8333-333333333333', name: 'Assignment editor' };
const fences = (actor, task, requestId = randomUUID()) => ({ actor, requestId,
  expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
  assignmentGeneration: task.assignmentGeneration });

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-comment-original-'));
  const profile = initializeProject(root, { id: 'comment-original-input' });
  let now = 2000000000000;
  const settings = { ...taskStoreOptions(profile), now: () => now, leaseMs: 3 * DAY }, calls = [];
  openStore({ ...settings, initialize: true }).close();
  const withStore = fn => {
    const store = openStore({ ...settings, authorize: () => true });
    try { return fn(store); } finally { store.close(); }
  };
  const factory = options => {
    const store = openStore({ ...options, now: () => now, leaseMs: 3 * DAY }), wrapped = { ...store };
    for (const method of ['getTask', 'getRoleContext', 'commentTask']) wrapped[method] = (...args) => {
      calls.push({ method, args: structuredClone(args) });
      return store[method](...args);
    };
    return wrapped;
  };
  const cli = async (id, requestId, text, extra = [], actor = A) => {
    calls.length = 0;
    const result = await runCLI(['task', 'comment', id, '--text', text, '--request-id', requestId,
      '--project', root, '--agent-id', actor.sessionUuid, '--agent', actor.name, ...extra],
    { cwd: root, env: {}, openStore: factory });
    assert.ok(Buffer.byteLength(result.output) <= 2048, result.output);
    return { ...JSON.parse(result.output), exitCode: result.exitCode };
  };
  const native = (operation, input, readOnly = false) => {
    const client = createSqliteClient({ ...settings, readOnly });
    try { const result = client.call(operation, input); assert.equal(result.error ?? null, null); return result; }
    finally { client.close(); }
  };
  const create = id => withStore(store => {
    store.createTask({ id, title: id, acceptance: 'Check the original comment exactly once.' },
      { actor: A, requestId: randomUUID() });
    store.claimTask(id, {}, fences(A, store.getTask(id)));
    return store.getTask(id);
  });
  const noReadOrDispatch = (dispatch = true) => {
    assert.equal(calls.some(c => c.method === 'getTask' || c.method === 'getRoleContext'), false,
      'A repeat must not read the current task to invent original operands.');
    if (!dispatch) assert.equal(calls.some(c => c.method === 'commentTask'), false);
  };
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    assert.equal(fs.existsSync(root), false);
    t.diagnostic('Removed own fixture: ' + root);
  });
  return { cli, calls, withStore, create, noReadOrDispatch, profile,
    snapshot: () => native('export', undefined, true),
    expire() { now += DAY + 1; native('cleanupReceipts', { maxBatches: 4 }); } };
}

for (const mode of ['CLI note', 'native omitted kind', 'native explicit note and fences', 'CLI question']) {
  test('comment repeats original operands after ownership change and receipt expiry: ' + mode, async t => {
    const f = fixture(t), task = f.create('comment-subject'), requestId = randomUUID();
    f.create('other-subject');
    const text = 'The original comment remains unchanged.', flags = mode === 'CLI question' ? ['--question'] : [];
    if (mode.startsWith('CLI')) {
      const first = await f.cli(task.id, requestId, text, flags);
      assert.equal(first.ok, true, JSON.stringify(first));
      assert.equal(first.replayed, false);
    } else {
      const context = mode === 'native explicit note and fences'
        ? fences(A, task, requestId) : { actor: A, requestId, expectedRevision: task.revision };
      f.withStore(store => store.commentTask(task.id,
        { text, ...(mode === 'native explicit note and fences' ? { kind: 'note' } : {}) }, context));
    }
    const original = f.withStore(store => store.getRequest(requestId).result);
    assert.equal(Object.hasOwn(original, 'request'), false);
    assert.equal(Object.hasOwn(original, 'task'), false);
    const event = f.withStore(store => store.events({ taskId: task.id }).items.find(e => e.seq === original.eventSeq));
    assert.equal(event.details.assignmentBefore, task.assignment.id, 'The original task had an owner.');
    f.withStore(store => store.reassignTask(task.id, { to: B, reason: 'A real later ownership change.' },
      fences(C, store.getTask(task.id))));
    const current = f.withStore(store => store.getTask(task.id)), before = f.snapshot();
    const replay = await f.cli(task.id, requestId, text, flags);
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.replayed, true);
    assert.equal(replay.digest, original.digest);
    assert.equal(replay.revision, original.revision);
    assert.deepEqual(replay.result, original.result);
    f.noReadOrDispatch(); assert.deepEqual(f.snapshot(), before);
    const delivered = f.calls.find(c => c.method === 'commentTask');
    assert.deepEqual(delivered.args[1], { text,
      ...(mode === 'native omitted kind' ? {} : { kind: mode === 'CLI question' ? 'question' : 'note' }) });
    const explicit = mode === 'native explicit note and fences';
    assert.equal(event.details.requestAssignmentId, explicit ? task.assignment.id : null);
    assert.equal(event.details.assignmentGenerationBefore, explicit ? task.assignmentGeneration : null);
    assert.equal(delivered.args[2].assignmentId ?? null, explicit ? task.assignment.id : null);
    assert.equal(Object.hasOwn(delivered.args[2], 'assignmentGeneration'), explicit);

    f.expire();
    assert.equal(f.withStore(store => store.getRequestEvidence(requestId).receipt), null);
    const expired = f.snapshot(), aged = await f.cli(task.id, requestId, text, flags);
    assert.equal(aged.ok, false);
    assert.equal(aged.error?.code, 'ALREADY_COMMITTED', JSON.stringify(aged));
    assert.equal(aged.error.details.effect, 'committed');
    assert.equal(aged.error.details.committed.digest, original.digest);
    assert.equal(aged.error.details.committed.eventSeq, original.eventSeq);
    assert.equal(aged.error.details.currentRevision, current.revision);
    assert.equal(Object.hasOwn(aged, 'task'), false);
    assert.equal(Object.hasOwn(aged, 'result'), false);
    f.noReadOrDispatch(false); assert.deepEqual(f.snapshot(), expired);

    for (const change of [
      { text: text + ' changed' },
      { flags: mode === 'CLI question' ? [] : ['--question'] },
      { actor: { ...A, name: A.name + ' changed' } },
      { actor: B },
      { id: 'other-subject' },
      { flags: [...flags, '--revision', String(current.revision)] },
      { flags: [...flags, '--assignment', current.assignment.id] },
      { flags: [...flags, '--generation', String(current.assignmentGeneration)] },
    ]) {
      const wrong = await f.cli(change.id ?? task.id, requestId, change.text ?? text,
        change.flags ?? flags, change.actor ?? A);
      assert.equal(wrong.ok, false, JSON.stringify(wrong));
      assert.equal(wrong.error?.code, 'REQUEST_ID_CONFLICT', JSON.stringify(wrong));
      assert.notEqual(wrong.committed, true);
      f.noReadOrDispatch(false); assert.deepEqual(f.snapshot(), expired);
    }
    const taskAfter = f.withStore(store => store.getTask(task.id));
    assert.equal(taskAfter.assignment.id, current.assignment.id);
    assert.equal(taskAfter.revision, current.revision);
  });
}


test('comment rejects a create request ID before dispatch, with and without the receipt', async t => {
  const f = fixture(t), task = f.create('cross-operation-subject');
  const original = f.withStore(store => store.events({ taskId: task.id }).items.find(e => e.action === 'create'));
  assert.ok(original?.details?.requestId);
  for (const expired of [false, true]) {
    if (expired) f.expire();
    const before = f.snapshot();
    const result = await f.cli(task.id, original.details.requestId, 'A different operation.');
    assert.equal(result.error?.code, 'REQUEST_ID_CONFLICT', JSON.stringify(result));
    f.noReadOrDispatch(false);
    assert.deepEqual(f.snapshot(), before);
  }
});
