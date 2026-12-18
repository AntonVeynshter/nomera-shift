import test from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { recommendRoleTask } from '../src/roles.mjs';
import { joinRole } from '../src/role-join.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

const REGISTRY = [
  { id: 'critical', criticality: 'critical', capacity: 1 },
  { id: 'routine', criticality: 'normal', capacity: 1 },
];
const PROFILE = { projectId: 'candidate-authorization', roles: REGISTRY, storage: { adapter: 'sqlite' } };
const roleJoinInput = () => ({ continueExisting: true, selection: { kind: 'role-join-v1' } });

function currentTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function assertJoinedClaim(f, selected, requestId, joined) {
  const { result } = joined.outcome;
  const claimed = currentTask(f.store, result);
  assert.equal(claimed.id, selected.id);
  assert.equal(claimed.assignment.holder.sessionUuid, f.actor.sessionUuid);
  const receipt = f.store.getRequest(requestId);
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.deepEqual(receipt.result, result);
  const original = canonicalJSON({
    projectId: selected.projectId, operation: 'claim', targetId: selected.id,
    actor: { ...f.actor, role: null }, input: roleJoinInput(), expectedRevision: selected.revision,
    assignmentId: selected.assignment?.id ?? null, assignmentGeneration: selected.assignmentGeneration,
  });
  assert.equal(receipt.digest, createHash('sha256').update(original).digest('hex'));
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-candidate-authorization-'));
  const dbPath = join(directory, 'authority.sqlite');
  const actor = { sessionUuid: randomUUID(), name: 'Candidate claimant' };
  let now = 2_000_000_000_000, policy = () => undefined;
  const store = openStore({
    dbPath, projectId: PROFILE.projectId, adapter: 'sqlite', initialize: true,
    now: () => now, leaseMs: 10000,
    rolePolicies: Object.fromEntries(REGISTRY.map(role => [role.id, role])),
    authorize: argument => policy(argument),
  });
  t.after(() => {
    try { store.close(); }
    finally { rmSync(directory, { recursive: true, force: true }); }
  });
  assert.equal(readFileSync(dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const ids = [];
  const context = (task, caller = actor) => ({
    requestId: randomUUID(), actor: caller,
    ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
      assignmentGeneration: task.assignmentGeneration } : {}),
  });
  const create = (id, fields = {}) => {
    const task = currentTask(store, store.createTask({
      id, title: id, acceptance: 'Permitted fixture work.', role: 'critical', ...fields,
    }, context()));
    ids.push(id);
    return task;
  };
  const observe = (filters = {}) => {
    const view = store.getRoleContext(REGISTRY.map(role => role.id), { actor, includeExpired: true, ...filters });
    return { view, recommendation: recommendRoleTask(view.tasks, REGISTRY, {
      now, actor, candidates: view.candidates, continuationAdmission: view.continuationAdmission,
    }) };
  };
  const joinWork = (requestId, beforeDispatch) => joinRole(store, PROFILE, { requestId }, actor, {
    operationContext: createExecutionContext({ deadlineMs: 10000 }), beforeDispatch,
  });
  return { store, actor, context, create, observe, joinWork,
    setPolicy(value) { policy = value; },
    advance(delta) { now += delta; },
    snapshot: () => ({ tasks: ids.map(id => store.getTask(id)), events: store.events({ limit: 1000 }).items }),
  };
}

test('actor-bound task and role advice skips a denied claim before other permitted critical work', t => {
  const f = fixture(t);
  const restricted = f.create('restricted-first', { priority: 0, acceptance: 'Restricted fixture work.' });
  const permitted = f.create('permitted-critical', { priority: 4 });
  const routine = f.create('permitted-routine', { role: 'routine', priority: 0 });
  f.setPolicy(({ action, task, actor }) => {
    if (action !== 'claim') return undefined;
    assert.equal(actor.sessionUuid, f.actor.sessionUuid);
    // The policy needs the complete card, not the narrow ranking projection.
    return task.acceptance.criterion !== 'Restricted fixture work.';
  });
  const before = f.snapshot(), deniedRequest = f.context(restricted);
  assert.throws(() => f.store.claimTask(restricted.id, {}, deniedRequest), { code: 'NOT_AUTHORIZED' });
  assert.equal(f.store.getRequest(deniedRequest.requestId), null);
  assert.equal(f.store.nextTask({ actor: f.actor }).id, permitted.id);
  const { view, recommendation } = f.observe();
  assert.equal(view.candidates.find(value => value.roleId === 'critical').task.id, permitted.id);
  assert.equal(recommendation.task.id, permitted.id);
  assert.equal(recommendation.action, 'claim');
  assert.deepEqual(f.snapshot(), before);

  const requestId = randomUUID();
  const result = f.joinWork(requestId);
  assertJoinedClaim(f, permitted, requestId, result);
  assert.deepEqual(f.store.getTask(restricted.id), restricted);
  assert.deepEqual(f.store.getTask(routine.id), routine);
});

test('all denied claims yield no work or receipt while anonymous discovery stays advisory', t => {
  const f = fixture(t);
  const first = f.create('first', { priority: 0 });
  f.create('second', { role: 'routine', priority: 1 });
  let claimCalls = 0;
  f.setPolicy(({ action }) => {
    if (action !== 'claim') return undefined;
    claimCalls += 1;
    return false;
  });
  const before = f.snapshot();
  assert.equal(f.store.nextTask().id, first.id);
  assert.equal(claimCalls, 0, 'Anonymous discovery cannot invent a policy actor.');
  assert.equal(f.store.nextTask({ actor: f.actor }), null);
  assert.equal(f.observe().recommendation, null);
  const requestId = randomUUID();
  const joined = f.joinWork(requestId);
  assert.equal(joined.value.task, null);
  assert.equal(joined.value.requestRecorded, false);
  assert.equal(f.store.getRequest(requestId), null);
  const request = f.context(first);
  assert.throws(() => f.store.claimTask(first.id, {}, request), { code: 'NOT_AUTHORIZED' });
  assert.equal(f.store.getRequest(request.requestId), null);
  assert.deepEqual(f.snapshot(), before);
});

test('ordinary claim defaults remain permissive while expired takeover still needs explicit true', t => {
  const f = fixture(t);
  const expired = f.create('expired-first', { priority: 0 });
  f.store.claimTask(expired.id, {}, f.context(expired, {
    sessionUuid: randomUUID(), name: 'Previous holder',
  }));
  const fresh = f.create('fresh-second', { priority: 1 });
  f.advance(10001);
  const before = f.snapshot();
  for (const [answer, expected] of [
    [undefined, fresh.id], [null, fresh.id], [false, null], [true, expired.id],
  ]) {
    f.setPolicy(() => answer);
    assert.equal(f.store.nextTask({ actor: f.actor, includeExpired: true })?.id ?? null, expected);
  }
  assert.deepEqual(f.snapshot(), before);
});

test('claim policy exceptions and asynchronous answers do not become fallback permission', t => {
  const f = fixture(t);
  f.create('first', { priority: 0 });
  f.create('fallback', { role: 'routine', priority: 1 });
  const before = f.snapshot(), rejected = new Error('Policy observation failed.');
  f.setPolicy(({ action }) => { if (action === 'claim') throw rejected; });
  assert.throws(() => f.store.nextTask({ actor: f.actor }), error => error === rejected);
  assert.throws(() => f.observe(), error => error === rejected);
  f.setPolicy(({ action }) => action === 'claim' ? Promise.resolve(false) : undefined);
  assert.throws(() => f.store.nextTask({ actor: f.actor }), { code: 'ASYNC_HOOK' });
  assert.throws(() => f.observe(), { code: 'ASYNC_HOOK' });
  assert.deepEqual(f.snapshot(), before);
});

test('advice does not grant final mutation authority or replace historical receipt replay', t => {
  const f = fixture(t);
  f.create('permitted-then-denied');
  let allowed = true, dispatchCalls = 0;
  f.setPolicy(({ action }) => action === 'claim' ? allowed : undefined);
  const before = f.snapshot(), deniedRequest = randomUUID();
  assert.throws(() => f.joinWork(deniedRequest, () => {
    dispatchCalls += 1;
    allowed = false;
  }), { code: 'NOT_AUTHORIZED' });
  assert.equal(dispatchCalls, 1);
  assert.equal(f.store.getRequest(deniedRequest), null);
  assert.deepEqual(f.snapshot(), before);

  allowed = true;
  const requestId = randomUUID();
  const claimed = f.joinWork(requestId).outcome;
  const after = f.snapshot(), receipt = f.store.getRequest(requestId);
  assert.equal(receipt.result.projectId, PROFILE.projectId);
  allowed = false;
  // Only the profile bound to this synthetic project may replay the original selection.
  assert.throws(() => joinRole(f.store, { ...PROFILE, projectId: 'other-fixture' }, { requestId }, f.actor, {
    operationContext: createExecutionContext({ deadlineMs: 10000 }),
    beforeDispatch() { assert.fail('A different project must be refused before dispatch.'); },
  }), { code: 'REQUEST_ID_CONFLICT' });
  assert.deepEqual(f.snapshot(), after);
  assert.deepEqual(f.store.getRequest(requestId), receipt);
  const replayed = f.joinWork(requestId).outcome;
  assert.equal(replayed.replayed, true);
  assert.deepEqual(replayed.result, claimed.result);
  assert.deepEqual(f.snapshot(), after);
  assert.deepEqual(f.store.getRequest(requestId), receipt);
});


test('role advice and join admit unassigned work for the actual claim intent', t => {
  const f = fixture(t), ready = f.create('role-join-only');
  const inputs = [];
  f.setPolicy(({ action, task, input, actor }) => {
    if (action !== 'claim') return undefined;
    assert.deepEqual(task, ready, 'Candidate policy receives the complete current card.');
    assert.equal(actor.sessionUuid, f.actor.sessionUuid);
    inputs.push(input);
    return isDeepStrictEqual(input, roleJoinInput());
  });
  const before = f.snapshot();
  assert.equal(f.store.nextTask({ actor: f.actor }), null);
  assert.equal(f.observe().recommendation, null);
  const { view, recommendation } = f.observe({ continuationInput: roleJoinInput() });
  assert.equal(view.candidates.find(value => value.roleId === ready.role)?.task?.id, ready.id);
  assert.equal(recommendation?.task.id, ready.id);
  assert.equal(recommendation?.action, 'claim');
  assert.deepEqual(inputs, [{}, {}, roleJoinInput()]);
  assert.deepEqual(f.snapshot(), before);

  const requestId = randomUUID(), joined = f.joinWork(requestId);
  assertJoinedClaim(f, ready, requestId, joined);
  assert.deepEqual(inputs, [{}, {}, roleJoinInput(), roleJoinInput(), roleJoinInput()]);
});

test('explicit candidate intent can deny generic-permitted work without hiding the next allowed task', t => {
  const f = fixture(t), restricted = f.create('generic-only', { priority: 0 });
  const permitted = f.create('permitted-role-join', { priority: 1 });
  f.setPolicy(({ action, task, input }) => action !== 'claim' ? undefined
    : isDeepStrictEqual(input, {}) || (isDeepStrictEqual(input, roleJoinInput()) && task.id === permitted.id));
  const before = f.snapshot();
  assert.equal(f.store.nextTask({ actor: f.actor }).id, restricted.id);
  assert.equal(f.observe().recommendation.task.id, restricted.id);
  assert.equal(f.observe({ continuationInput: roleJoinInput() }).recommendation.task.id, permitted.id);
  const requestId = randomUUID();
  const joined = f.joinWork(requestId);
  assertJoinedClaim(f, permitted, requestId, joined);
  assert.deepEqual(f.store.getTask(restricted.id), restricted);
  assert.equal(before.events.length + 1, f.snapshot().events.length);
});

test('known candidate intent preserves ordinary undefined and null defaults without changing generic claim input', t => {
  const f = fixture(t), ready = f.create('defaults');
  const before = f.snapshot();
  for (const answer of [undefined, null, false, true]) {
    const inputs = [];
    f.setPolicy(({ action, input }) => {
      if (action !== 'claim') return undefined;
      inputs.push(input);
      return answer;
    });
    const { recommendation } = f.observe({ continuationInput: roleJoinInput() });
    assert.equal(recommendation?.task.id ?? null, answer === false ? null : ready.id);
    assert.deepEqual(inputs, [roleJoinInput()]);
  }
  assert.deepEqual(f.snapshot(), before);
  const inputs = [];
  f.setPolicy(({ action, input }) => { if (action === 'claim') inputs.push(input); });
  const claimed = f.store.claimTask(ready.id, {}, f.context(ready));
  assert.equal(currentTask(f.store, claimed).id, ready.id);
  assert.deepEqual(inputs, [{}]);
});

test('candidate claim intent does not replace the separate expired takeover authority', t => {
  const f = fixture(t), initial = f.create('expired', { priority: 0 });
  const expired = currentTask(f.store, f.store.claimTask(initial.id, {}, f.context(initial, {
    sessionUuid: randomUUID(), name: 'Previous holder',
  })));
  const fresh = f.create('unassigned', { priority: 1 });
  f.advance(10001);
  const before = f.snapshot();
  for (const takeoverAllowed of [false, true]) {
    const calls = [];
    f.setPolicy(({ action, task, input }) => {
      calls.push({ action, taskId: task.id, input });
      if (action === 'takeover') return takeoverAllowed;
      return action === 'claim' ? isDeepStrictEqual(input, roleJoinInput()) : undefined;
    });
    const { recommendation } = f.observe({ continuationInput: roleJoinInput() });
    assert.equal(recommendation?.task.id, takeoverAllowed ? expired.id : fresh.id);
    assert.equal(recommendation.action, takeoverAllowed ? 'takeover' : 'claim');
    assert.deepEqual(calls, [{ action: 'takeover', taskId: expired.id, input: {} },
      ...(!takeoverAllowed ? [{ action: 'claim', taskId: fresh.id, input: roleJoinInput() }] : [])]);
  }
  assert.deepEqual(f.snapshot(), before);
});

test('errors for the actual candidate claim intent cannot become fallback permission', t => {
  const f = fixture(t);
  f.create('first', { priority: 0 });
  f.create('fallback', { role: 'routine', priority: 1 });
  const before = f.snapshot(), failure = new Error('Actual claim intent policy failed.');
  f.setPolicy(({ action, input }) => {
    if (action === 'claim' && isDeepStrictEqual(input, roleJoinInput())) throw failure;
  });
  assert.throws(() => f.observe({ continuationInput: roleJoinInput() }), error => error === failure);
  const requestId = randomUUID();
  assert.throws(() => f.joinWork(requestId), error => error === failure);
  assert.equal(f.store.getRequest(requestId), null);
  f.setPolicy(({ action, input }) => action === 'claim' && isDeepStrictEqual(input, roleJoinInput())
    ? Promise.resolve(true) : undefined);
  assert.throws(() => f.observe({ continuationInput: roleJoinInput() }), { code: 'ASYNC_HOOK' });
  assert.deepEqual(f.snapshot(), before);
});
