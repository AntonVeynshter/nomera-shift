// Final placement: paired-review/test/recipient-authority-review.test.mjs.
// Three real-SQLite cases; no invented authorization action or service.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openStore } from '../src/store.mjs';

const FIXED_UTC_MS = 2_000_000_000_000;
const LEASE_MS = 10_000;
const person = name => ({ sessionUuid: randomUUID(), name });
const context = (actor, task) => ({
  requestId: randomUUID(),
  actor,
  ...(task ? {
    expectedRevision: task.revision,
    assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration,
  } : {}),
});

function currentTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  assert.equal(task.state, receipt.result.state);
  return task;
}

function fixture(t, denyRecipient = true) {
  const directory = mkdtempSync(join(tmpdir(), 'granit-recipient-authority-'));
  const dbPath = join(directory, 'coordination.sqlite');
  const holder = person('Current holder A');
  const recipient = person('Recipient B');
  const coordinator = person('Coordinator C');
  const successor = person('Recipient D');
  const denied = new Set(denyRecipient ? [recipient.sessionUuid] : []);
  const calls = [];
  const handles = [];
  let now = FIXED_UTC_MS;
  const authorize = ({ action, actor }) => {
    calls.push({ action, sessionUuid: actor.sessionUuid });
    return !denied.has(actor.sessionUuid);
  };
  const open = initialize => {
    const store = openStore({
      dbPath,
      projectId: 'granit-recipient-authority',
      initialize,
      now: () => now,
      leaseMs: LEASE_MS,
      rolePolicies: { reviewer: { capacity: 1 } },
      authorize,
    });
    handles.push(store);
    return store;
  };
  t.after(() => {
    for (const store of handles) store.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const store = open(true);
  assert.equal(readFileSync(dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const create = () => currentTask(store, store.createTask({
    title: 'Recipient authority review',
    acceptance: 'Keep the same task and durable request history.',
    role: 'reviewer',
    resource: 'fixture-resource',
    nextAction: 'Continue the retained checkpoint.',
  }, context(holder)));
  return {
    store, holder, recipient, coordinator, successor, denied, calls, create,
    reopen: () => open(false),
    advance: milliseconds => { now += milliseconds; },
  };
}

function assertDeniedWithoutEffects(t, store, task, request, operation) {
  const beforeEvents = store.events({ taskId: task.id }).items;
  let error;
  let result;
  try { result = operation(); } catch (cause) { error = cause; }
  // Capture all durable observations before asserting the expected refusal.
  const afterTask = store.getTask(task.id);
  const afterEvents = store.events({ taskId: task.id }).items;
  const receipt = store.getRequest(request.requestId);
  const observation = {
    requestId: request.requestId,
    outcome: error ? 'threw' : 'returned',
    actualCode: error?.code ?? null,
    returnedTask: result?.target?.id ?? null,
    currentHolder: afterTask.assignment?.holder?.sessionUuid ?? null,
    beforeRevision: task.revision,
    afterRevision: afterTask.revision,
    eventDelta: afterEvents.length - beforeEvents.length,
    hasReceipt: receipt !== null,
  };
  t.diagnostic(JSON.stringify(observation));
  assert.equal(error?.code, 'NOT_AUTHORIZED', JSON.stringify(observation));
  assert.deepEqual(afterTask, task);
  assert.deepEqual(afterEvents, beforeEvents);
  assert.equal(receipt, null);
}

function claimAfterDeniedControl(t, f) {
  const task = f.create();
  const deniedClaim = context(f.recipient, task);
  const beforeCalls = f.calls.length;
  assertDeniedWithoutEffects(t, f.store, task, deniedClaim,
    () => f.store.claimTask(task.id, {}, deniedClaim));
  assert.ok(f.calls.slice(beforeCalls).some(call =>
    call.action === 'claim' && call.sessionUuid === f.recipient.sessionUuid));
  return currentTask(f.store, f.store.claimTask(task.id, {}, context(f.holder, task)));
}

test('transfer refuses a recipient denied by the existing authorization policy', t => {
  const f = fixture(t);
  const task = claimAfterDeniedControl(t, f);
  const request = context(f.holder, task);
  const input = { to: f.recipient, reason: 'Transfer the retained checkpoint.' };
  assertDeniedWithoutEffects(t, f.store, task, request,
    () => f.store.transferTask(task.id, input, request));
});

test('coordinator reassign refuses a recipient denied by the existing authorization policy', t => {
  const f = fixture(t);
  const task = claimAfterDeniedControl(t, f);
  const request = context(f.coordinator, task);
  const input = { to: f.recipient, reason: 'Reassign the retained checkpoint.' };
  assertDeniedWithoutEffects(t, f.store, task, request,
    () => f.store.reassignTask(task.id, input, request));
});

test('admitted transfer and reassign retain receipts and replay after recipient denial', t => {
  const f = fixture(t, false);
  const created = f.create();
  const held = currentTask(f.store, f.store.claimTask(created.id, {}, context(f.holder, created)));
  const transferInput = { to: f.recipient, reason: 'Transfer to admitted recipient B.' };
  const transferRequest = context(f.holder, held);
  const transferred = f.store.transferTask(held.id, transferInput, transferRequest);
  const afterTransfer = currentTask(f.store, transferred);
  assert.equal(afterTransfer.id, held.id);
  assert.equal(afterTransfer.assignment.holder.sessionUuid, f.recipient.sessionUuid);
  assert.notEqual(afterTransfer.assignment.id, held.assignment.id);
  assert.equal(afterTransfer.assignmentGeneration, held.assignmentGeneration + 1);
  assert.equal(afterTransfer.revision, held.revision + 1);
  assert.equal(afterTransfer.state, held.state);
  assert.equal(afterTransfer.resource, held.resource);
  assert.deepEqual(afterTransfer.run, held.run);
  assert.deepEqual(afterTransfer.runHistory, held.runHistory);

  const reassignInput = { to: f.successor, reason: 'Coordinator assigns admitted recipient D.' };
  const reassignRequest = context(f.coordinator, afterTransfer);
  const reassigned = f.store.reassignTask(held.id, reassignInput, reassignRequest);
  const afterReassign = currentTask(f.store, reassigned);
  assert.equal(afterReassign.id, held.id);
  assert.equal(afterReassign.assignment.holder.sessionUuid, f.successor.sessionUuid);
  assert.notEqual(afterReassign.assignment.id, afterTransfer.assignment.id);
  assert.equal(afterReassign.assignmentGeneration, afterTransfer.assignmentGeneration + 1);
  assert.equal(afterReassign.revision, afterTransfer.revision + 1);
  assert.equal(afterReassign.state, held.state);
  assert.equal(afterReassign.resource, held.resource);
  assert.deepEqual(afterReassign.run, held.run);
  assert.deepEqual(afterReassign.runHistory, held.runHistory);

  const transferReceipt = f.store.getRequest(transferRequest.requestId);
  const reassignReceipt = f.store.getRequest(reassignRequest.requestId);
  assert.deepEqual(transferReceipt.result, transferred);
  assert.deepEqual(reassignReceipt.result, reassigned);
  const beforeEvents = f.store.events({ taskId: held.id }).items;
  assert.deepEqual(beforeEvents.slice(-2).map(event => event.action), ['transfer', 'reassign']);

  f.denied.add(f.recipient.sessionUuid);
  f.denied.add(f.successor.sessionUuid);
  f.advance(LEASE_MS + 1);
  const reopened = f.reopen();
  const beforeReplayCalls = f.calls.length;
  assert.deepEqual(reopened.transferTask(held.id, transferInput, transferRequest), transferred);
  assert.deepEqual(reopened.reassignTask(held.id, reassignInput, reassignRequest), reassigned);
  assert.equal(f.calls.length, beforeReplayCalls, 'Historical replay must not reauthorize recipients.');
  assert.deepEqual(reopened.getTask(held.id), afterReassign);
  assert.deepEqual(reopened.events({ taskId: held.id }).items, beforeEvents);
  assert.deepEqual(reopened.getRequest(transferRequest.requestId), transferReceipt);
  assert.deepEqual(reopened.getRequest(reassignRequest.requestId), reassignReceipt);
});
