import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalJSON, openStore } from '../src/store.mjs';

const actor = name => ({ sessionUuid: randomUUID(), name });
const context = (person, task, extra = {}) => ({
  requestId: randomUUID(), actor: person,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}), ...extra,
});
const marked = () => ({
  reason: 'The selected role assignment has actually expired.',
  nextAction: 'Inspect the retained task and reconcile its existing operation.',
  selection: { kind: 'role-join-v1' },
});

function currentTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function assertOrigin(f, request, input, result) {
  const receipt = f.store.getRequest(request.requestId);
  assert.equal(receipt.operation, 'takeover');
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  const canonical = canonicalJSON({
    projectId: 'role-join-origin', operation: 'takeover', targetId: f.held.id,
    actor: { ...request.actor, role: null }, input,
    expectedRevision: request.expectedRevision, assignmentId: request.assignmentId,
    assignmentGeneration: request.assignmentGeneration,
  });
  assert.equal(receipt.digest, createHash('sha256').update(canonical).digest('hex'));
  assert.deepEqual(receipt.result, result);
  return receipt;
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-role-join-origin-'));
  let now = 2_000_000_000_000, authorized = true, authorizationCalls = 0;
  const original = actor('Original holder'), successor = actor('Selected successor');
  const store = openStore({
    dbPath: join(directory, 'coordination.sqlite'), projectId: 'role-join-origin',
    initialize: true, leaseMs: 10_000, now: () => now,
    rolePolicies: { reviewer: { capacity: 1 } },
    authorize() { authorizationCalls += 1; return authorized; },
  });
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const created = currentTask(store, store.createTask({
    id: 'role-task', title: 'Replay a selected role takeover', role: 'reviewer',
    resource: 'fixture:role-origin',
    acceptance: 'The origin discriminator cannot change ownership authority.',
  }, context(original)));
  const held = currentTask(store, store.claimTask(created.id, {}, context(original, created)));
  return { store, held, original, successor,
    advance: delta => { now += delta; },
    authorize: value => { authorized = value; },
    calls: () => authorizationCalls,
    snapshot: () => ({ task: store.getTask(held.id), events: store.events({ limit: 100 }).items }),
  };
}

test('role-join takeover persists its exact origin and replays before current authority or assignment checks', t => {
  const f = fixture(t);
  f.advance(10_001);
  const input = marked(), request = context(f.successor, f.held);
  const result = f.store.takeoverTask(f.held.id, input, request);
  const current = currentTask(f.store, result);
  assert.equal(current.assignment.holder.sessionUuid, f.successor.sessionUuid);
  assert.equal(current.assignmentGeneration, f.held.assignmentGeneration + 1);
  assert.equal(current.state, f.held.state);
  assert.equal(current.resource, f.held.resource);
  assert.deepEqual(current.run, f.held.run);
  assert.deepEqual(current.runHistory, f.held.runHistory);
  const receipt = assertOrigin(f, request, input, result);
  const replaced = currentTask(f.store, f.store.reassignTask(f.held.id, {
    to: f.original, reason: 'Later explicit coordinator assignment.',
  }, context(actor('Coordinator'), current)));
  f.advance(10_001);
  f.authorize(false);
  const before = f.snapshot(), calls = f.calls();
  assert.deepEqual(f.store.takeoverTask(f.held.id, input, request), result);
  assert.deepEqual(f.snapshot(), before);
  assert.deepEqual(f.store.getTask(f.held.id), replaced);
  assert.equal(f.calls(), calls, 'Historical replay must not invoke current authorization.');
  assert.throws(() => f.store.takeoverTask(f.held.id,
    { ...input, selection: { kind: 'changed-origin' } }, request), { code: 'REQUEST_ID_CONFLICT' });
  assert.deepEqual(f.snapshot(), before);
  assert.deepEqual(f.store.getRequest(request.requestId), receipt);
});

test('fresh malformed marked takeover inputs have no task, event or receipt effects', t => {
  const f = fixture(t);
  f.advance(10_001);
  const variants = [
    { ...marked(), selection: null },
    { ...marked(), selection: [] },
    { ...marked(), selection: 'role-join-v1' },
    { ...marked(), selection: {} },
    { ...marked(), selection: { kind: 'ordinary-takeover' } },
    { ...marked(), selection: { kind: 'role-join-v1', extra: true } },
    { ...marked(), extra: true },
    { reason: marked().reason, selection: { kind: 'role-join-v1' } },
    { nextAction: marked().nextAction, selection: { kind: 'role-join-v1' } },
  ];
  const before = f.snapshot();
  for (const input of variants) {
    const request = context(f.successor, f.held);
    assert.throws(() => f.store.takeoverTask(f.held.id, input, request), { code: 'INVALID_INPUT' });
    assert.equal(f.store.getRequest(request.requestId), null);
    assert.deepEqual(f.snapshot(), before);
  }
  const plain = { reason: 'Ordinary task takeover.', nextAction: 'Inspect retained work.' };
  const request = context(f.successor, f.held);
  const result = f.store.takeoverTask(f.held.id, plain, request);
  assert.equal(currentTask(f.store, result).assignment.holder.sessionUuid, f.successor.sessionUuid);
  assertOrigin(f, request, plain, result);
});

test('the role-join origin never grants permission or bypasses live-lease and observed-generation fences', t => {
  const f = fixture(t), input = marked(), before = f.snapshot();
  let request = context(f.successor, f.held);
  assert.throws(() => f.store.takeoverTask(f.held.id, input, request), { code: 'ASSIGNMENT_NOT_EXPIRED' });
  assert.equal(f.store.getRequest(request.requestId), null);
  assert.deepEqual(f.snapshot(), before);
  f.advance(10_001);
  f.authorize(false);
  request = context(f.successor, f.held);
  assert.throws(() => f.store.takeoverTask(f.held.id, input, request), { code: 'NOT_AUTHORIZED' });
  assert.equal(f.store.getRequest(request.requestId), null);
  assert.deepEqual(f.snapshot(), before);
  f.authorize(true);
  request = context(f.successor, f.held, { assignmentGeneration: f.held.assignmentGeneration + 1 });
  assert.throws(() => f.store.takeoverTask(f.held.id, input, request), { code: 'STALE_ASSIGNMENT' });
  assert.equal(f.store.getRequest(request.requestId), null);
  assert.deepEqual(f.snapshot(), before);
});
