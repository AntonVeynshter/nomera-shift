// Final placement: paired-review/test/administrative-blocker-review.test.mjs.
// Real SQLite persistence; trusted domain observations only, never an OS-process claim.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openStore } from '../src/store.mjs';

const FIXED_UTC_MS = 2_000_000_000_000;
const LEASE_MS = 10_000;
const ADMIN_BLOCKER = 'Awaiting external approval of the retained result.';
const person = name => ({ sessionUuid: randomUUID(), name });
const context = (actor, task) => ({
  requestId: randomUUID(), actor,
  ...(task ? {
    expectedRevision: task.revision,
    assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration,
  } : {}),
});

function freshTask(store, receipt) {
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  assert.equal(task.state, receipt.result.state);
  return task;
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'granit-administrative-blocker-'));
  const dbPath = join(directory, 'coordination.sqlite');
  const holder = person('Operation holder');
  const editor = person('Other authorized editor');
  const handles = new Set();
  const trustedInspections = new Set();
  const calls = { authorize: 0, verifyInspection: 0 };
  let now = FIXED_UTC_MS;
  let run;
  let inspectionNumber = 0;
  const authorize = ({ action, actor }) => {
    calls.authorize += 1;
    return action === 'edit'
      ? actor.sessionUuid === editor.sessionUuid
      : actor.sessionUuid === holder.sessionUuid;
  };
  const verifyInspection = ({ inspection }) => {
    calls.verifyInspection += 1;
    return trustedInspections.has(JSON.stringify(inspection));
  };
  const open = initialize => {
    const store = openStore({
      dbPath, projectId: 'granit-administrative-blocker', initialize,
      now: () => now, leaseMs: LEASE_MS, authorize, verifyInspection,
      rolePolicies: { reviewer: { capacity: 1 } },
    });
    handles.add(store);
    return store;
  };
  const closeAll = () => {
    const errors = [];
    for (const handle of handles) {
      try { handle.close(); } catch (error) { errors.push(error); }
    }
    handles.clear();
    if (errors.length) throw new AggregateError(errors, 'Fixture Store close failed.');
  };
  t.after(() => {
    const errors = [];
    try { closeAll(); } catch (error) { errors.push(error); }
    try { rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Administrative blocker fixture cleanup failed.');
  });
  const store = open(true);
  assert.equal(readFileSync(dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const inspection = state => {
    // The fixture supplies an explicitly trusted domain observation. M05's
    // process observation and transition validation are outside this test.
    const value = {
      runId: run.runId, resourceId: run.resourceId, state,
      receiptRef: 'fixture:inspection-' + (++inspectionNumber),
      observedAt: new Date(now).toISOString(),
      ...(state === 'running' ? { startedAt: new Date(FIXED_UTC_MS).toISOString() } : {}),
      ...(['completed', 'failed'].includes(state) ? { finishedAt: new Date(now).toISOString() } : {}),
    };
    trustedInspections.add(JSON.stringify(value));
    return value;
  };
  const link = (state = 'running') => {
    const created = freshTask(store, store.createTask({
      title: 'Administrative blocker observation review',
      acceptance: 'Preserve administrative decisions while recording the same operation.',
      role: 'reviewer', resource: 'fixture-resource',
      nextAction: 'Observe the retained domain operation.',
    }, context(holder)));
    const claimed = freshTask(store, store.claimTask(created.id, {}, context(holder, created)));
    run = {
      runId: 'domain-run-' + randomUUID(), resourceId: claimed.resource,
      receiptRef: 'fixture:linked-domain-run', assignmentId: claimed.assignment.id,
      initiatingSessionId: holder.sessionUuid,
    };
    return freshTask(store, store.waitTask(claimed.id, {
      run, inspection: inspection(state), release: false,
      nextAction: 'Observe this same domain operation.',
    }, context(holder, claimed)));
  };
  return {
    store, holder, editor, calls, link, inspection, closeAll,
    reopen: () => open(false),
    now: () => now,
    advance: milliseconds => { now += milliseconds; },
  };
}

function addAdministrativeBlocker(f, task) {
  assert.notEqual(f.holder.sessionUuid, f.editor.sessionUuid);
  const result = f.store.editTask(task.id, { blocker: ADMIN_BLOCKER }, context(f.editor, task));
  const current = freshTask(f.store, result);
  assert.equal(current.blocker, ADMIN_BLOCKER);
  assert.equal(current.state, 'blocked');
  assert.deepEqual(current.run, task.run);
  assert.deepEqual(current.assignment, task.assignment);
  assert.equal(current.resource, task.resource);
  return current;
}

function assertRetainedCustody(after, before) {
  assert.deepEqual(after.assignment, before.assignment);
  assert.equal(after.assignmentGeneration, before.assignmentGeneration);
  assert.equal(after.resource, before.resource);
  assert.equal(after.role, before.role);
  assert.deepEqual(after.runHistory, before.runHistory);
}

function assertReceiptAndReplay(f, method, input, request, result) {
  const receipt = f.store.getRequest(request.requestId);
  assert.ok(receipt);
  assert.deepEqual(receipt.result, result);
  const task = freshTask(f.store, result);
  const events = f.store.events({ taskId: task.id, limit: 1000 }).items;
  assert.equal(events.at(-1).seq, result.eventSeq);
  assert.equal(events.at(-1).details.requestId, request.requestId);
  f.closeAll();
  f.advance(LEASE_MS + 1);
  const reopened = f.reopen();
  const beforeCalls = { ...f.calls };
  assert.deepEqual(reopened[method](task.id, input, request), result);
  assert.deepEqual(f.calls, beforeCalls, 'Original replay must not reauthorize or reinspect.');
  assert.deepEqual(reopened.getTask(task.id), task);
  assert.deepEqual(reopened.events({ taskId: task.id, limit: 1000 }).items, events);
  assert.deepEqual(reopened.getRequest(request.requestId), receipt);
}

for (const method of ['waitTask', 'resumeTask']) {
  for (const observedState of ['running', 'completed']) {
    test(method + ' preserves another editor administrative blocker after ' + observedState, t => {
      const f = fixture(t);
      const linked = f.link('running');
      const blocked = addAdministrativeBlocker(f, linked);
      f.advance(1);
      const inspection = f.inspection(observedState);
      const input = method === 'waitTask' ? {
        run: { runId: blocked.run.runId, resourceId: blocked.resource },
        inspection, release: false, nextAction: 'Continue observing the same operation.',
      } : { inspection };
      const request = context(f.holder, blocked);
      const eventsBefore = f.store.events({ taskId: blocked.id, limit: 1000 }).items;
      const result = f.store[method](blocked.id, input, request);
      const current = freshTask(f.store, result);
      assert.equal(current.id, blocked.id);
      const receipt = f.store.getRequest(request.requestId);
      const eventsAfter = f.store.events({ taskId: blocked.id, limit: 1000 }).items;
      t.diagnostic(JSON.stringify({
        operation: method, observation: observedState,
        blockerBefore: blocked.blocker, blockerAfter: current.blocker,
        stateBefore: blocked.state, stateAfter: current.state,
        retainedRunId: current.run.runId,
        inspectedState: current.run.inspection.state,
        eventDelta: eventsAfter.length - eventsBefore.length,
        hasReceipt: receipt !== null,
      }));
      assert.equal(result.revision, blocked.revision + 1);
      assert.equal(eventsAfter.length, eventsBefore.length + 1);
      assert.equal(eventsAfter.at(-1).seq, result.eventSeq);
      assertRetainedCustody(current, blocked);
      assert.deepEqual(current.run, {
        ...blocked.run, state: observedState,
        inspection: { ...inspection, recordedAt: new Date(f.now()).toISOString() },
      });
      // Exercise durable receipt/replay before the expected blocker assertion,
      // so an original failing source still records these actual controls.
      assertReceiptAndReplay(f, method, input, request, result);
      assert.equal(current.blocker, ADMIN_BLOCKER);
      assert.equal(current.state, 'blocked');
    });
  }
}

test('trusted reconciliation still clears run-generated unknown and failed blockers', t => {
  const controls = [
    { before: 'unknown', blocker: 'reconciliation_required', after: 'running', state: 'waiting' },
    { before: 'failed', blocker: 'operation_failed', after: 'completed', state: 'in_progress' },
  ];
  for (const control of controls) {
    const f = fixture(t);
    const blocked = f.link(control.before);
    assert.equal(blocked.blocker, control.blocker);
    assert.equal(blocked.state, 'blocked');
    f.advance(1);
    const inspection = f.inspection(control.after);
    const input = { inspection };
    const request = context(f.holder, blocked);
    const result = f.store.resumeTask(blocked.id, input, request);
    const current = freshTask(f.store, result);
    t.diagnostic(JSON.stringify({
      control: 'run-owned reconciliation', from: control.before, to: control.after,
      blockerBefore: blocked.blocker, blockerAfter: current.blocker,
      stateAfter: current.state,
    }));
    assert.equal(current.blocker, null);
    assert.equal(current.state, control.state);
    assertRetainedCustody(current, blocked);
    assert.deepEqual(current.run, {
      ...blocked.run, state: control.after,
      inspection: { ...inspection, recordedAt: new Date(f.now()).toISOString() },
    });
    assertReceiptAndReplay(f, 'resumeTask', input, request, result);
  }
});

test('only the authorized editor explicitly clears the administrative blocker with a reason', t => {
  const f = fixture(t);
  const blocked = addAdministrativeBlocker(f, f.link('running'));
  const input = { blocker: null, reason: 'External approval has been received.' };
  const deniedRequest = context(f.holder, blocked);
  const beforeEvents = f.store.events({ taskId: blocked.id, limit: 1000 }).items;
  assert.throws(() => f.store.editTask(blocked.id, input, deniedRequest), { code: 'NOT_AUTHORIZED' });
  assert.deepEqual(f.store.getTask(blocked.id), blocked);
  assert.deepEqual(f.store.events({ taskId: blocked.id, limit: 1000 }).items, beforeEvents);
  assert.equal(f.store.getRequest(deniedRequest.requestId), null);

  const missingReason = context(f.editor, blocked);
  assert.throws(() => f.store.editTask(blocked.id, { blocker: null }, missingReason), { code: 'INVALID_INPUT' });
  assert.deepEqual(f.store.getTask(blocked.id), blocked);
  assert.deepEqual(f.store.events({ taskId: blocked.id, limit: 1000 }).items, beforeEvents);
  assert.equal(f.store.getRequest(missingReason.requestId), null);

  const request = context(f.editor, blocked);
  const result = f.store.editTask(blocked.id, input, request);
  const current = freshTask(f.store, result);
  t.diagnostic(JSON.stringify({
    control: 'explicit authorized administrative clear',
    blockerBefore: blocked.blocker, blockerAfter: current.blocker,
    stateAfter: current.state,
  }));
  assert.equal(current.blocker, null);
  assert.equal(current.state, 'waiting');
  assertRetainedCustody(current, blocked);
  assert.deepEqual(current.run, blocked.run);
  assertReceiptAndReplay(f, 'editTask', input, request, result);
});
