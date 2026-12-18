import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openStore } from '../src/store.mjs';

const START = 2_000_000_000_000;
const DATE_MAX = 8_640_000_000_000_000;
const context = (actor, task) => ({
  requestId: randomUUID(), actor,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});
const renewalContext = (actor, task, extra = {}) => ({
  ...context(actor, task), expectedRenewalNumber: task.assignment.renewalNumber, ...extra,
});

function committedTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false, 'The committed reply is a short receipt.');
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

const capture = action => { try { action(); return null; } catch (error) { return error; } };
function assertDomainRefusal(error) {
  assert.ok(error && typeof error.code === 'string' && error.code.length > 0,
    `Expected a stable domain error code, got ${error?.name ?? 'success'}: ${error?.message ?? ''}`);
  assert.ok(!['STORE_BUSY', 'BACKEND_ERROR', 'NATIVE_STATE_CONFLICT', 'OUTCOME_UNKNOWN', 'UNKNOWN_ERROR', 'UNEXPECTED_ERROR'].includes(error.code),
    `Expiry arithmetic must give a definite domain refusal, got ${error.code}`);
}
function fixture(t, leaseMs = 1000) {
  const root = mkdtempSync(join(tmpdir(), 'shift-lease-expiry-review-'));
  let clock = START;
  const options = { dbPath: join(root, 'authority.sqlite'), projectId: 'lease-expiry-review',
    leaseMs, now: () => clock };
  const stores = [];
  const open = more => { const store = openStore({ ...options, initialize: false, ...more }); stores.push(store); return store; };
  t.after(() => {
    for (const store of stores) store.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const store = open({ initialize: true });
  const actor = { sessionUuid: randomUUID(), name: 'Lease boundary holder' };
  const task = committedTask(store, store.createTask({ title: 'Lease expiry boundary', acceptance: 'Keep expiry representable.' },
    context(actor)));
  return { store, open, actor, task, setClock: value => { clock = value; } };
}

test('fresh claim refuses an unrepresentable expiry with a stable code and no durable effects', t => {
  const f = fixture(t);
  const request = context(f.actor, f.task);
  const before = f.store.events({ limit: 1000 }).items;
  const error = capture(() => {
    // Either an early configuration refusal or the fresh expiry check may reject.
    const oversized = f.open({ leaseMs: DATE_MAX });
    oversized.claimTask(f.task.id, {}, request);
  });
  t.diagnostic(JSON.stringify({ action: 'claim', name: error?.name ?? null,
    code: error?.code ?? null, message: error?.message ?? null }));
  assert.deepEqual(f.store.getTask(f.task.id), f.task);
  assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
  assert.equal(f.store.getRequest(request.requestId), null);
  assertDomainRefusal(error);
});

test('fresh renewal rechecks the changing UTC expiry and leaves the valid claim untouched', t => {
  const f = fixture(t, DATE_MAX - START);
  const claim = context(f.actor, f.task);
  const claimed = f.store.claimTask(f.task.id, {}, claim);
  const claimedTask = committedTask(f.store, claimed);
  assert.equal(Date.parse(claimedTask.assignment.expiresAt), DATE_MAX);
  f.setClock(START + 1);
  const request = renewalContext(f.actor, claimedTask);
  const before = f.store.events({ limit: 1000 }).items;
  const error = capture(() => f.store.renewTask(f.task.id, {
    progress: 'Recheck the configured lease.', evidence: 'fixture:lease-boundary',
  }, request));
  t.diagnostic(JSON.stringify({ action: 'renew', name: error?.name ?? null,
    code: error?.code ?? null, message: error?.message ?? null }));
  assert.deepEqual(f.store.getTask(f.task.id), claimedTask);
  assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
  assert.equal(f.store.getRequest(request.requestId), null);
  assert.deepEqual(f.store.claimTask(f.task.id, {}, claim), claimed);
  assertDomainRefusal(error);
});

test('the representable UTC ceiling is accepted and historical replay does not recompute expiry', t => {
  const f = fixture(t, DATE_MAX - START);
  const request = context(f.actor, f.task);
  const first = f.store.claimTask(f.task.id, {}, request);
  const firstTask = committedTask(f.store, first);
  assert.equal(first.result.expiresAt, firstTask.assignment.expiresAt);
  assert.equal(Date.parse(firstTask.assignment.expiresAt), DATE_MAX);
  const events = f.store.events({ limit: 1000 }).items;
  f.setClock(START + 1);
  assert.deepEqual(f.store.claimTask(f.task.id, {}, request), first);
  assert.deepEqual(f.store.getTask(f.task.id), firstTask);
  assert.deepEqual(f.store.events({ limit: 1000 }).items, events);
});

test('at exact expiry fresh renewal and continuation refuse while original claim replay survives', t => {
  const f = fixture(t);
  const claim = context(f.actor, f.task);
  const first = f.store.claimTask(f.task.id, {}, claim);
  const firstTask = committedTask(f.store, first);
  assert.equal(first.result.expiresAt, firstTask.assignment.expiresAt);
  const events = f.store.events({ limit: 1000 }).items;
  f.setClock(Date.parse(firstTask.assignment.expiresAt));
  const renewal = renewalContext(f.actor, firstTask);
  assert.throws(() => f.store.renewTask(firstTask.id, {
    progress: 'At the boundary.', evidence: 'fixture:exact-expiry',
  }, renewal), { code: 'ASSIGNMENT_EXPIRED' });
  const continuation = context(f.actor, firstTask);
  assert.throws(() => f.store.claimTask(firstTask.id, { continueExisting: true }, continuation),
    { code: 'ASSIGNMENT_EXPIRED' });
  assert.equal(f.store.getRequest(renewal.requestId), null);
  assert.equal(f.store.getRequest(continuation.requestId), null);
  assert.deepEqual(f.store.getTask(firstTask.id), firstTask);
  assert.deepEqual(f.store.events({ limit: 1000 }).items, events);
  assert.deepEqual(f.store.claimTask(firstTask.id, {}, claim), first);
});
