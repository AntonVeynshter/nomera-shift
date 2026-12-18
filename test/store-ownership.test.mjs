import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openStore } from '../src/store.mjs';

// These tests require M01's real in-process SQLite Store. A missing dependency
// is a failure, never a skip or a fallback to an injected persistence adapter.
const person = name => ({ sessionUuid: randomUUID(), name });
const context = (actor, task, extra = {}) => ({
  requestId: randomUUID(), actor,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
  ...extra,
});

const renewContext = (actor, task, extra = {}) => context(actor, task, {
  expectedRenewalNumber: task.assignment?.renewalNumber, ...extra,
});

const checkpoint = (extra = {}) => ({
  reason: 'Continue from the recorded fixture checkpoint.',
  nextAction: 'Inspect the existing task before further work.',
  ...extra,
});
const takeoverAuthority = ({ action }) => action === 'takeover' ? true : undefined;


// Only fresh mutations use this read. Replay assertions keep the original
// short receipt and compare the task separately against its saved state.
function currentTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-store-ownership-'));
  const handles = new Set();
  let time = 2000000000000;
  const settings = {
    adapter: 'sqlite', dbPath: join(directory, 'coordination.sqlite'),
    projectId: 'ownership-fixture', leaseMs: 10000, ...options, now: () => time,
  };
  t.after(() => {
    const errors = [];
    for (const handle of handles) {
      try { handle.close(); } catch (error) { errors.push(error); }
    }
    try { rmSync(directory, { recursive: true, force: true }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Ownership fixture cleanup failed.');
  });
  const open = extra => {
    const store = openStore({ ...settings, initialize: false, ...extra });
    handles.add(store);
    return store;
  };
  const store = open({ initialize: true });
  assert.equal(readFileSync(settings.dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0',
    'The public Store must create an actual SQLite file.');
  const actor = person('Original fixture owner');
  const create = (input = {}) => currentTask(store, store.createTask({
    title: 'Ownership transition fixture', acceptance: 'Preserve the task and its original operation.',
    nextAction: 'Original checkpoint.', ...input,
  }, context(actor)));
  return {
    store, actor, create, open, leaseMs: settings.leaseMs,
    now: () => time,
    advance: milliseconds => { time += milliseconds; },
    closeAll: () => { for (const handle of handles) handle.close(); handles.clear(); },
  };
}

function durable(store, taskId) {
  return { task: store.getTask(taskId), events: store.events({ taskId, limit: 1000 }).items };
}

function refused(store, task, method, input, request, code) {
  const before = durable(store, task.id);
  assert.throws(() => store[method](task.id, input, request), { code }, method + ': ' + code);
  assert.deepEqual(durable(store, task.id), before, 'A refused transition must not change task or history.');
  assert.ok(!store.getRequest(request.requestId), 'A refused transition must not create a success receipt.');
}

function assertReceipt(store, request, result, operation) {
  const receipt = store.getRequest(request.requestId);
  assert.equal(receipt.requestId, request.requestId);
  assert.equal(receipt.operation, operation);
  assert.deepEqual(receipt.result, result);
  return receipt;
}

function observeDomainRun(f, task, state) {
  // Trusted domain observations only: no process is launched or claimed to have
  // been observed on this machine. This is the existing Store inspection fixture.
  const run = {
    runId: 'ownership-run-' + randomUUID(), resourceId: task.resource,
    receiptRef: 'fixture:ownership-run', assignmentId: task.assignment.id,
    initiatingSessionId: f.actor.sessionUuid,
  };
  return currentTask(f.store, f.store.waitTask(task.id, {
    run, inspection: { ...run, state, observedAt: new Date(f.now()).toISOString() },
    nextAction: 'Reconcile the same domain fixture operation.', release: false,
  }, context(f.actor, task)));
}

test('no-run release frees a real role seat and durable replay cannot clear a later owner', t => {
  const f = fixture(t, { rolePolicies: { 'one-seat': { capacity: 1 } } });
  const first = f.create({ role: 'one-seat' });
  const contender = f.create({ role: 'one-seat' });
  const owned = currentTask(f.store, f.store.claimTask(first.id, {}, context(f.actor, first)));
  const successor = person('Next fixture owner');
  refused(f.store, contender, 'claimTask', {}, context(successor, contender), 'ROLE_BUSY');

  f.advance(100);
  const input = checkpoint({ evidence: 'fixture:release-checkpoint' });
  const request = context(f.actor, owned);
  const result = f.store.releaseTask(owned.id, input, request);
  const resultTask = currentTask(f.store, result);
  assert.equal(resultTask.state, 'open');
  assert.equal(resultTask.assignment, null);
  assert.equal(resultTask.assignmentGeneration, owned.assignmentGeneration + 1);
  assert.equal(resultTask.run, null);
  assert.equal(resultTask.nextAction, input.nextAction);
  assert.deepEqual(resultTask.acceptance, owned.acceptance);
  assert.deepEqual(resultTask.runHistory, owned.runHistory);
  const event = f.store.events({ taskId: owned.id }).items.at(-1);
  assert.equal(event.action, 'release');
  assert.equal(event.seq, result.eventSeq);
  assert.deepEqual(event.details.previousAssignment, owned.assignment);
  assert.equal(event.details.previousNextAction, owned.nextAction);
  assert.equal(event.details.evidence, input.evidence);
  assert.equal(event.details.releaseAuthority, 'holder');
  const receipt = assertReceipt(f.store, request, result, 'release');

  const other = currentTask(f.store, f.store.claimTask(contender.id, {}, context(successor, contender)));
  assert.equal(other.assignment.holder.sessionUuid, successor.sessionUuid, 'Release must free the actual seat.');
  const reclaimed = currentTask(f.store, f.store.claimTask(owned.id, {}, context(successor, resultTask)));
  assert.notEqual(reclaimed.assignment.id, owned.assignment.id);
  assert.equal(reclaimed.assignmentGeneration, resultTask.assignmentGeneration + 1);

  f.closeAll();
  f.advance(f.leaseMs + 1);
  const reopened = f.open();
  const beforeReplay = durable(reopened, owned.id);
  assert.deepEqual(reopened.getRequest(request.requestId), receipt);
  assert.deepEqual(reopened.releaseTask(owned.id, input, request), result);
  assert.deepEqual(durable(reopened, owned.id), beforeReplay);
  assert.deepEqual(reopened.getTask(owned.id), reclaimed, 'Historical release must not erase the later assignment.');
  assert.throws(() => reopened.releaseTask(owned.id, { ...input, reason: 'Changed intent.' }, request),
    { code: 'REQUEST_ID_CONFLICT' });
  assert.deepEqual(durable(reopened, owned.id), beforeReplay);
});

test('release and reclaim reject a stale generation even when both observations are unassigned', t => {
  const f = fixture(t), created = f.create();
  assert.equal(created.assignmentGeneration, 0);
  refused(f.store, created, 'claimTask', {},
    context(f.actor, created, { assignmentGeneration: undefined }), 'INVALID_INPUT');
  const owned = currentTask(f.store, f.store.claimTask(created.id, {}, context(f.actor, created)));
  const firstRelease = currentTask(f.store, f.store.releaseTask(owned.id, checkpoint(), context(f.actor, owned)));
  assert.equal(firstRelease.assignment, null);
  assert.equal(firstRelease.assignmentGeneration, 2);
  refused(f.store, firstRelease, 'claimTask', {},
    context(f.actor, firstRelease, { assignmentGeneration: created.assignmentGeneration }), 'STALE_ASSIGNMENT');
  const successor = person('Reclaim epoch owner');
  const reclaimed = currentTask(f.store, f.store.claimTask(created.id, {}, context(successor, firstRelease)));
  assert.equal(reclaimed.assignmentGeneration, 3);
  const secondRelease = currentTask(f.store, f.store.releaseTask(created.id, checkpoint(), context(successor, reclaimed)));
  assert.equal(secondRelease.assignment, null);
  assert.equal(secondRelease.assignmentGeneration, 4);
  refused(f.store, secondRelease, 'claimTask', {},
    context(f.actor, secondRelease, { assignmentGeneration: firstRelease.assignmentGeneration }), 'STALE_ASSIGNMENT');
  refused(f.store, secondRelease, 'claimTask', {},
    context(f.actor, secondRelease, { assignmentGeneration: undefined }), 'INVALID_INPUT');
  const finalOwner = currentTask(f.store, f.store.claimTask(created.id, {}, context(f.actor, secondRelease)));
  assert.equal(finalOwner.assignmentGeneration, 5);
  assert.notEqual(finalOwner.assignment.id, owned.assignment.id);
  assert.notEqual(finalOwner.assignment.id, reclaimed.assignment.id);
});

test('release rejects stale fences and denied or expired holders without writes; a scoped coordinator can release', t => {
  const f = fixture(t);
  const task = f.create();
  const owned = currentTask(f.store, f.store.claimTask(task.id, {}, context(f.actor, task)));
  const input = checkpoint();
  refused(f.store, owned, 'releaseTask', input,
    context(f.actor, owned, { expectedRevision: owned.revision - 1 }), 'REVISION_CONFLICT');
  refused(f.store, owned, 'releaseTask', input,
    context(f.actor, owned, { assignmentId: randomUUID() }), 'STALE_ASSIGNMENT');
  refused(f.store, owned, 'releaseTask', input,
    context(f.actor, owned, { assignmentGeneration: owned.assignmentGeneration + 1 }), 'STALE_ASSIGNMENT');
  refused(f.store, owned, 'releaseTask', input,
    context(f.actor, owned, { assignmentGeneration: -1 }), 'INVALID_INPUT');
  refused(f.store, owned, 'releaseTask', input,
    context(f.actor, owned, { assignmentGeneration: undefined }), 'INVALID_INPUT');
  refused(f.store, owned, 'releaseTask', { ...input, assignmentGeneration: owned.assignmentGeneration },
    context(f.actor, owned), 'INVALID_INPUT');
  refused(f.store, owned, 'releaseTask', input, context(person('Unprivileged outsider'), owned), 'NOT_AUTHORIZED');
  const denied = f.open({ authorize: ({ action }) => action === 'release' ? false : undefined });
  refused(denied, owned, 'releaseTask', input, context(f.actor, owned), 'NOT_AUTHORIZED');

  f.advance(Date.parse(owned.assignment.expiresAt) - f.now());
  refused(f.store, owned, 'releaseTask', input, context(f.actor, owned), 'NOT_AUTHORIZED');
  const coordinator = person('Scoped coordinator');
  const permitted = f.open({ authorize: ({ action, actor }) =>
    action === 'reassign' ? actor.sessionUuid === coordinator.sessionUuid : undefined });
  const request = context(coordinator, owned);
  const released = permitted.releaseTask(owned.id, input, request);
  const releasedTask = currentTask(permitted, released);
  assert.equal(releasedTask.assignment, null);
  assert.equal(releasedTask.state, 'open');
  assert.equal(releasedTask.assignmentGeneration, owned.assignmentGeneration + 1);
  assert.equal(permitted.events({ taskId: owned.id }).items.at(-1).details.releaseAuthority, 'coordinator');
  assertReceipt(permitted, request, released, 'release');
});

for (const state of ['running', 'unknown']) {
  test('release preserves ' + state + ' operation custody after assignment expiry', t => {
    const f = fixture(t, { verifyInspection: () => true });
    const first = f.create({ resource: 'ownership-resource' });
    const contender = f.create({ resource: first.resource });
    let owned = currentTask(f.store, f.store.claimTask(first.id, {}, context(f.actor, first)));
    owned = observeDomainRun(f, owned, state);
    const input = checkpoint({ evidence: 'fixture:operation-checkpoint' });
    const request = context(f.actor, owned);
    const result = f.store.releaseTask(owned.id, input, request);
    const resultTask = currentTask(f.store, result);
    assert.equal(resultTask.assignment, null);
    assert.equal(resultTask.assignmentGeneration, owned.assignmentGeneration + 1);
    for (const key of ['state', 'blocker', 'resource', 'run', 'runHistory', 'lastConfirmed', 'lastVerified']) {
      assert.deepEqual(resultTask[key], owned[key], 'Release must retain ' + key + '.');
    }
    assert.equal(resultTask.nextAction, input.nextAction);
    assertReceipt(f.store, request, result, 'release');

    f.advance(Date.parse(owned.assignment.expiresAt) - f.now() + 1);
    refused(f.store, contender, 'claimTask', {}, context(person('Resource contender'), contender), 'RESOURCE_BUSY');
    assert.deepEqual(f.store.getTask(owned.id).run, owned.run);
  });
}

test('takeover needs an explicit grant and exact expired preimage; durable replay never extends its lease', t => {
  const f = fixture(t);
  const task = f.create();
  let owned = currentTask(f.store, f.store.claimTask(task.id, {}, context(f.actor, task)));
  owned = currentTask(f.store, f.store.commentTask(owned.id, { text: 'Preserve the original ownership history.' }, context(f.actor, owned)));
  const successor = person('Takeover successor');
  const input = checkpoint();
  const permitted = f.open({ authorize: takeoverAuthority });
  f.advance(Date.parse(owned.assignment.expiresAt) - f.now() - 1);
  refused(permitted, owned, 'takeoverTask', input, context(successor, owned), 'ASSIGNMENT_NOT_EXPIRED');

  f.advance(1);
  refused(f.store, owned, 'takeoverTask', input, context(successor, owned), 'NOT_AUTHORIZED');
  const denied = f.open({ authorize: ({ action }) => action === 'takeover' ? false : undefined });
  refused(denied, owned, 'takeoverTask', input, context(successor, owned), 'NOT_AUTHORIZED');
  refused(permitted, owned, 'takeoverTask', input,
    context(successor, owned, { expectedRevision: owned.revision - 1 }), 'REVISION_CONFLICT');
  refused(permitted, owned, 'takeoverTask', input,
    context(successor, owned, { assignmentId: randomUUID() }), 'STALE_ASSIGNMENT');
  refused(permitted, owned, 'takeoverTask', input,
    context(successor, owned, { assignmentGeneration: owned.assignmentGeneration + 1 }), 'STALE_ASSIGNMENT');
  refused(permitted, owned, 'takeoverTask', input,
    context(successor, owned, { assignmentGeneration: -1 }), 'INVALID_INPUT');
  refused(permitted, owned, 'takeoverTask', input,
    context(successor, owned, { assignmentGeneration: undefined }), 'INVALID_INPUT');

  const request = context(successor, owned);
  const result = permitted.takeoverTask(owned.id, input, request);
  const resultTask = currentTask(permitted, result);
  const current = resultTask;
  assert.notEqual(current.assignment.id, owned.assignment.id);
  assert.equal(current.assignment.holder.sessionUuid, successor.sessionUuid);
  assert.equal(current.assignmentGeneration, owned.assignmentGeneration + 1);
  assert.equal(current.assignment.generation, current.assignmentGeneration);
  assert.equal(Date.parse(current.assignment.claimedAt), f.now());
  assert.equal(Date.parse(current.assignment.expiresAt), f.now() + f.leaseMs);
  for (const key of ['state', 'comments', 'run', 'runHistory', 'resource', 'blocker', 'acceptance']) {
    assert.deepEqual(current[key], owned[key], 'Takeover must retain ' + key + '.');
  }
  assert.equal(current.nextAction, input.nextAction);
  const event = permitted.events({ taskId: owned.id }).items.at(-1);
  assert.equal(event.action, 'takeover');
  assert.deepEqual(event.details.previousAssignment, owned.assignment);
  assert.equal(event.details.previousNextAction, owned.nextAction);
  assert.equal(event.details.reason, input.reason);
  const receipt = assertReceipt(permitted, request, result, 'takeover');

  refused(permitted, current, 'takeoverTask', input, context(f.actor, owned), 'REVISION_CONFLICT');
  refused(permitted, current, 'takeoverTask', input,
    context(f.actor, current, { assignmentId: owned.assignment.id }), 'STALE_ASSIGNMENT');
  refused(permitted, current, 'renewTask', { progress: 'Old holder retry.', evidence: 'fixture:stale' },
    renewContext(f.actor, current), 'STALE_ASSIGNMENT');
  const updated = currentTask(permitted, permitted.commentTask(current.id, { text: 'Progress belongs to the successor.' },
    context(successor, current)));
  f.closeAll();
  f.advance(f.leaseMs + 1);
  const reopened = f.open({ authorize: takeoverAuthority });
  const beforeReplay = durable(reopened, current.id);
  assert.deepEqual(reopened.getRequest(request.requestId), receipt);
  assert.deepEqual(reopened.takeoverTask(current.id, input, request), result);
  assert.deepEqual(reopened.getTask(current.id), updated);
  assert.deepEqual(durable(reopened, current.id), beforeReplay);
  assert.throws(() => reopened.takeoverTask(current.id, { ...input, nextAction: 'Changed intent.' }, request),
    { code: 'REQUEST_ID_CONFLICT' });
  assert.deepEqual(durable(reopened, current.id), beforeReplay);
});

for (const state of ['running', 'unknown']) {
  test('takeover retains ' + state + ' operation identity, state and resource fence', t => {
    const f = fixture(t, {
      verifyInspection: () => true,
      authorize: ({ action }) => ['takeover', 'launch'].includes(action) ? true : undefined,
    });
    const first = f.create({ resource: 'takeover-resource' });
    const contender = f.create({ resource: first.resource });
    let owned = currentTask(f.store, f.store.claimTask(first.id, {}, context(f.actor, first)));
    owned = observeDomainRun(f, owned, state);
    const successor = person('Operation successor');
    f.advance(Date.parse(owned.assignment.expiresAt) - f.now());
    const input = checkpoint();
    const request = context(successor, owned);
    const result = f.store.takeoverTask(owned.id, input, request);
    const resultTask = currentTask(f.store, result);
    for (const key of ['state', 'blocker', 'resource', 'run', 'runHistory', 'lastConfirmed', 'lastVerified']) {
      assert.deepEqual(resultTask[key], owned[key], 'Takeover must retain ' + key + '.');
    }
    assert.notEqual(resultTask.assignment.id, owned.assignment.id);
    assert.equal(resultTask.assignment.holder.sessionUuid, successor.sessionUuid);
    assert.equal(resultTask.assignmentGeneration, owned.assignmentGeneration + 1);
    assert.equal(resultTask.nextAction, input.nextAction);
    assertReceipt(f.store, request, result, 'takeover');
    refused(f.store, resultTask, 'authorizeLaunchTask', { reservation: {} },
      context(successor, resultTask), 'RUN_CONFLICT');
    f.advance(f.leaseMs + 1);
    refused(f.store, contender, 'claimTask', {}, context(person('Other resource owner'), contender), 'RESOURCE_BUSY');
    assert.deepEqual(f.store.getTask(owned.id).run, owned.run);
  });
}

test('takeover rechecks real capacity and an already counted holder still occupies one seat', t => {
  const f = fixture(t, {
    rolePolicies: { 'one-seat': { capacity: 1 } }, authorize: takeoverAuthority,
  });
  const first = f.create({ role: 'one-seat' });
  const second = f.create({ role: 'one-seat' });
  const expired = currentTask(f.store, f.store.claimTask(first.id, {}, context(f.actor, first)));
  f.advance(Date.parse(expired.assignment.expiresAt) - f.now());
  const currentHolder = person('Current capacity holder');
  const occupied = currentTask(f.store, f.store.claimTask(second.id, {}, context(currentHolder, second)));
  const input = checkpoint();
  refused(f.store, expired, 'takeoverTask', input, context(person('Third holder'), expired), 'ROLE_BUSY');
  assert.deepEqual(f.store.getTask(second.id), occupied);
  const taken = currentTask(f.store, f.store.takeoverTask(expired.id, input, context(currentHolder, expired)));
  assert.equal(taken.assignment.holder.sessionUuid, currentHolder.sessionUuid);
  assert.equal(taken.assignmentGeneration, expired.assignmentGeneration + 1);
  assert.deepEqual(f.store.getTask(second.id), occupied);
});
