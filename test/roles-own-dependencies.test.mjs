import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { openStore } from '../src/store.mjs';
import { recommendRoleTask, roleJoinClaimInput } from '../src/roles.mjs';
import { joinRole } from '../src/role-join.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

const NOW = 2_000_000_000_000;
const REGISTRY = [
  { id: 'critical', criticality: 'critical', capacity: 1 },
  { id: 'routine', criticality: 'normal', capacity: 1 },
];
const PROFILE = { projectId: 'own-dependencies', roles: REGISTRY, storage: { adapter: 'sqlite' } };

function fixture(t, { existingRunState, beforeContinuationClaim, recoveryActor, clock = () => NOW } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-own-dependencies-'));
  const actor = { sessionUuid: randomUUID(), name: 'Dependency fixture holder' };
  const editor = { sessionUuid: randomUUID(), name: 'Dependency fixture coordinator' };
  const run = existingRunState === undefined ? null : {
    runId: 'dependency-run-' + randomUUID(), resourceId: 'fixture:own-dependency-run',
    receiptRef: 'fixture:original-operation-receipt',
    instance: { runnerKind: 'fixture', runnerId: 'original-fixture-runner',
      startFingerprint: 'fixture:original-instance' },
  };
  const inspections = run === null ? [] : [existingRunState, 'completed'].map(state => ({
    runId: run.runId, resourceId: run.resourceId, state,
    receiptRef: run.receiptRef, instance: run.instance, observedAt: new Date(NOW).toISOString(),
  }));
  const settings = { dbPath: join(directory, 'authority.sqlite'), projectId: 'own-dependencies',
    now: clock, rolePolicies: Object.fromEntries(REGISTRY.map(role => [role.id, role])) };
  const store = openStore({
    ...settings, initialize: true,
    authorize: ({ action, actor: caller, input }) => {
      if (action === 'claim' && input.continueExisting === true) beforeContinuationClaim?.();
      if (action === 'takeover') return caller.sessionUuid === recoveryActor?.sessionUuid;
      return action === 'edit' ? caller.sessionUuid === editor.sessionUuid
        : ['launch', 'finish'].includes(action)
          ? caller.sessionUuid === actor.sessionUuid || caller.sessionUuid === recoveryActor?.sessionUuid : undefined;
    },
    verifyInspection: ({ task, inspection }) => run !== null && task.run?.runId === run.runId
      && inspections.some(expected => isDeepStrictEqual(inspection, expected)),
  });
  t.after(() => {
    try { store.close(); }
    finally { rmSync(directory, { recursive: true, force: true }); }
  });
  const context = (task, caller = actor) => ({
    requestId: randomUUID(), actor: caller,
    ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
      assignmentGeneration: task.assignmentGeneration } : {}),
  });
  const committedTask = receipt => {
    assert.equal(Object.hasOwn(receipt, 'task'), false);
    assert.equal(receipt.target.kind, 'task');
    const task = store.getTask(receipt.target.id);
    assert.equal(task.revision, receipt.revision);
    return task;
  };
  const create = (id, fields = {}) => committedTask(store.createTask({
    id, title: id, acceptance: 'Fixture task result.', ...fields,
  }, context()));
  const created = create('own-work', { role: 'critical', priority: 0,
    ...(run === null ? {} : { resource: run.resourceId }) });
  const held = committedTask(store.claimTask(created.id, {}, context(created)));
  const linked = run === null ? held : committedTask(store.waitTask(held.id, {
    run, inspection: inspections[0], nextAction: 'Inspect the existing fixture operation.',
  }, context(held)));
  const dependency = create('pending-prerequisite');
  const own = committedTask(store.editTask(linked.id, { dependencies: [dependency.id] }, context(linked, editor)));
  const observe = () => {
    const view = store.getRoleContext(REGISTRY.map(role => role.id), {
      actor, includeExpired: true, continuationInput: roleJoinClaimInput(),
    });
    return { view, recommendation: recommendRoleTask(view.tasks, REGISTRY, {
      now: clock(), actor, candidates: view.candidates, continuationAdmission: view.continuationAdmission,
    }) };
  };
  const joinWork = requestId => joinRole(store, PROFILE, { requestId }, actor, {
    operationContext: createExecutionContext({ deadlineMs: 10000 }),
  });
  return { store, settings, actor, editor, context, create, own, dependency, observe, joinWork, committedTask,
    completedInspection: inspections[1] };
}

test('new incomplete dependency yields own idle work to another admitted critical task', t => {
  const f = fixture(t);
  const ready = f.create('ready-critical', { role: 'critical', priority: 4 });
  const routine = f.create('ready-routine', { role: 'routine', priority: 0 });
  assert.equal(f.own.state, 'in_progress');
  assert.equal(f.own.blocker, null);
  assert.equal(f.own.run, null);
  assert.equal(f.own.assignment.preparation, undefined);
  const ownBefore = f.store.getTask(f.own.id);
  const eventsBefore = f.store.events({ taskId: f.own.id, limit: 1000 }).items;
  const { view, recommendation } = f.observe();
  assert.equal(view.candidates.find(candidate => candidate.roleId === 'critical').task.id, ready.id);
  assert.equal(recommendation.task.id, ready.id);
  assert.equal(recommendation.action, 'claim');

  const requestId = randomUUID();
  const joined = f.joinWork(requestId);
  const receipt = joined.outcome.result;
  assert.equal(receipt.target.id, ready.id);
  assert.equal(receipt.actorId, f.actor.sessionUuid);
  const claimed = f.committedTask(receipt);
  assert.equal(claimed.assignment.id, receipt.result.assignmentId);
  assert.equal(claimed.assignment.holder.sessionUuid, f.actor.sessionUuid);
  assert.deepEqual(f.store.getRequest(requestId).result, receipt);
  assert.equal(f.store.getTask(routine.id).assignment, null);
  assert.deepEqual(f.store.getTask(f.own.id), ownBefore);
  assert.deepEqual(f.store.events({ taskId: f.own.id, limit: 1000 }).items, eventsBefore);

  const cleared = f.committedTask(f.store.editTask(f.own.id, { dependencies: [] }, f.context(ownBefore, f.editor)));
  const resumed = f.observe().recommendation;
  assert.equal(resumed.action, 'continue');
  assert.equal(resumed.task.id, cleared.id);
  assert.deepEqual(resumed.task.assignment, ownBefore.assignment);
});

test('only idle dependency-blocked own work returns no candidate without a mutation', t => {
  const f = fixture(t);
  const tasksBefore = [f.own, f.dependency].map(task => f.store.getTask(task.id));
  const eventsBefore = f.store.events({ limit: 1000 }).items;
  assert.equal(f.observe().recommendation, null);
  const requestId = randomUUID();
  const joined = f.joinWork(requestId);
  assert.equal(joined.value.task, null);
  assert.equal(joined.value.requestRecorded, false);
  assert.equal(f.store.getRequest(requestId), null);
  assert.deepEqual([f.own, f.dependency].map(task => f.store.getTask(task.id)), tasksBefore);
  assert.deepEqual(f.store.events({ limit: 1000 }).items, eventsBefore);
});

test('dependency filtering preserves preparation and existing-operation continuations', t => {
  const f = fixture(t);
  f.create('ready-critical', { role: 'critical', priority: 4 });
  const { view } = f.observe();
  for (const change of [
    { assignment: { ...f.own.assignment, preparation: true } },
    { run: { runId: 'existing-fixture-run', state: 'running' } },
    { run: { runId: 'existing-fixture-run', state: 'unknown' } },
    { run: undefined },
  ]) {
    const tasks = view.tasks.map(task => task.id === f.own.id ? { ...task, ...change } : task);
    const before = structuredClone(tasks);
    const recommendation = recommendRoleTask(tasks, REGISTRY, {
      now: NOW, actor: f.actor, candidates: view.candidates,
    });
    assert.equal(recommendation.action, 'continue');
    assert.equal(recommendation.task.id, f.own.id);
    assert.deepEqual(tasks, before);
  }
});

for (const existingRunState of ['running', 'unknown']) {
  test(`role join continues its own ${existingRunState} run after a new incomplete dependency`, t => {
    const f = fixture(t, { existingRunState });
    const before = f.store.getTask(f.own.id);
    const dependencyBefore = f.store.getTask(f.dependency.id);
    const eventsBefore = f.store.events({ limit: 1000 }).items;
    assert.equal(before.state, existingRunState === 'running' ? 'waiting' : 'blocked');
    assert.equal(before.blocker, existingRunState === 'running' ? null : 'reconciliation_required');
    assert.notEqual(before.blockerOrigin, 'administrative');
    assert.equal(before.assignment.preparation, undefined);
    assert.equal(before.run.state, existingRunState);
    assert.deepEqual(before.dependencies, [f.dependency.id]);
    assert.equal(dependencyBefore.state, 'open');
    const recommendation = f.observe().recommendation;
    assert.equal(recommendation.action, 'continue');
    assert.equal(recommendation.task.id, before.id);

    const requestId = randomUUID();
    const joined = f.joinWork(requestId);
    const receipt = joined.outcome.result;
    assert.equal(receipt.target.id, before.id);
    assert.equal(receipt.result.continued, true);
    const continued = f.committedTask(receipt);
    assert.deepEqual(continued.assignment, before.assignment,
      'Continuation must retain the holder, ID, generation, renewal number and original expiry.');
    assert.equal(continued.assignmentGeneration, before.assignmentGeneration);
    assert.deepEqual(continued.run, before.run, 'The same observed run, instance and receipt must survive.');
    assert.equal(continued.resource, before.resource);
    assert.equal(continued.state, before.state);
    assert.equal(continued.blocker, before.blocker);
    assert.equal(continued.blockerOrigin, before.blockerOrigin);
    assert.deepEqual(continued.dependencies, before.dependencies);
    assert.equal(continued.nextAction, before.nextAction);
    assert.deepEqual(f.store.getTask(f.dependency.id), dependencyBefore);
    const eventsAfter = f.store.events({ limit: 1000 }).items;
    assert.equal(eventsAfter.length, eventsBefore.length + 1);
    assert.deepEqual(eventsAfter.slice(0, eventsBefore.length), eventsBefore);
    assert.equal(eventsAfter.at(-1).details.continued, true);
    const replay = f.joinWork(requestId);
    assert.equal(replay.outcome.replayed, true);
    assert.deepEqual(replay.outcome.result, receipt);
    assert.deepEqual(f.store.getTask(before.id), continued);
    assert.deepEqual(f.store.events({ limit: 1000 }).items, eventsAfter);

    const launchContext = f.context(continued), finishContext = f.context(continued);
    assert.throws(() => f.store.authorizeLaunchTask(continued.id,
      { reservation: {} }, launchContext), { code: 'RUN_CONFLICT' });
    assert.throws(() => f.store.finishTask(continued.id,
      { verification: { ref: 'fixture:not-completed' } }, finishContext),
    { code: existingRunState === 'running' ? 'RUN_NOT_COMPLETED' : 'TASK_BLOCKED' });
    assert.equal(f.store.getRequest(launchContext.requestId), null);
    assert.equal(f.store.getRequest(finishContext.requestId), null);
    assert.deepEqual(f.store.getTask(before.id), continued);
    assert.deepEqual(f.store.events({ limit: 1000 }).items, eventsAfter);

    const completed = f.committedTask(f.store.resumeTask(continued.id,
      { inspection: f.completedInspection }, f.context(continued)));
    assert.equal(completed.run.state, 'completed');
    assert.equal(completed.run.runId, before.run.runId);
    assert.equal(completed.blocker, null);
    assert.deepEqual(completed.assignment, before.assignment);
    const completionEvents = f.store.events({ limit: 1000 }).items;
    const dependencyContext = f.context(completed);
    assert.throws(() => f.store.finishTask(completed.id,
      { verification: { ref: 'fixture:completed-run-with-pending-dependency' } }, dependencyContext),
    { code: 'DEPENDENCY_BLOCKED' });
    assert.equal(f.store.getRequest(dependencyContext.requestId), null);
    assert.deepEqual(f.store.getTask(before.id), completed);
    assert.deepEqual(f.store.events({ limit: 1000 }).items, completionEvents);

    const administrative = f.committedTask(f.store.editTask(completed.id,
      { blocker: 'Administrative hold on this work.' }, f.context(completed, f.editor)));
    const administrativeEvents = f.store.events({ limit: 1000 }).items;
    const blockedContext = f.context(administrative);
    assert.throws(() => f.store.claimTask(administrative.id,
      roleJoinClaimInput(), blockedContext), { code: 'TASK_BLOCKED' });
    assert.equal(f.observe().recommendation, null);
    assert.equal(f.store.getRequest(blockedContext.requestId), null);
    assert.deepEqual(f.store.getTask(before.id), administrative);
    assert.deepEqual(f.store.events({ limit: 1000 }).items, administrativeEvents);
  });
}

for (const existingRunState of ['running', 'unknown']) {
  test(`role join replans its own ${existingRunState} run after a real resource CAS conflict`, t => {
    const peerRequestId = randomUUID(), requestId = randomUUID();
    let peer, peerReceipt, hookCalls = 0;
    const f = fixture(t, {
      existingRunState,
      beforeContinuationClaim() {
        assert.equal(++hookCalls, 1, 'Cached replanning must reuse the original authorization.');
        // This is a real competing commit. The unassigned peer does not take
        // the resource, but updates its native row while the original plan
        // still observes the prior resource revision in its SQLite snapshot.
        peerReceipt = peer.createTask({
          id: 'resource-peer', title: 'Unassigned work on the retained resource',
          resource: f.own.resource, acceptance: 'Keep the original resource holder.',
        }, { requestId: peerRequestId, actor: f.editor });
      },
    });
    peer = openStore(f.settings);
    try {
      const before = f.store.getTask(f.own.id);
      const dependencyBefore = f.store.getTask(f.dependency.id);
      const eventsBefore = f.store.events({ limit: 1000 }).items;
      assert.equal(f.observe().recommendation.task.id, before.id);
      assert.equal(hookCalls, 0, 'Read-only existing-run selection performs no competing write.');
      const joined = f.joinWork(requestId), receipt = joined.outcome.result;
      assert.equal(joined.outcome.replayed, false);
      assert.equal(receipt.result.continued, true);
      assert.equal(hookCalls, 1);
      assert.equal(receipt.eventSeq, peerReceipt.eventSeq + 1);
      assert.deepEqual(peer.getRequest(peerRequestId).result, peerReceipt);
      const peerTask = peer.getTask('resource-peer');
      assert.equal(peerTask.assignment, null);
      assert.equal(peerTask.resource, before.resource);
      const continued = f.committedTask(receipt);
      assert.deepEqual(continued.assignment, before.assignment);
      assert.equal(continued.assignmentGeneration, before.assignmentGeneration);
      assert.deepEqual(continued.run, before.run);
      assert.equal(continued.resource, before.resource);
      assert.equal(continued.state, before.state);
      assert.equal(continued.blocker, before.blocker);
      assert.equal(continued.blockerOrigin, before.blockerOrigin);
      assert.equal(continued.nextAction, before.nextAction);
      assert.deepEqual(continued.dependencies, before.dependencies);
      assert.deepEqual(f.store.getTask(f.dependency.id), dependencyBefore);
      const eventsAfter = f.store.events({ limit: 1000 }).items;
      assert.deepEqual(eventsAfter.slice(0, eventsBefore.length), eventsBefore);
      assert.deepEqual(eventsAfter.slice(eventsBefore.length)
        .map(event => [event.action, event.taskId, event.details.requestId]), [
          ['create', peerTask.id, peerRequestId], ['claim', before.id, requestId],
        ]);
      const replay = f.joinWork(requestId);
      assert.equal(replay.outcome.replayed, true);
      assert.deepEqual(replay.outcome.result, receipt);
      assert.equal(hookCalls, 1);
      assert.deepEqual(f.store.getTask(before.id), continued);
      assert.deepEqual(peer.getTask(peerTask.id), peerTask);
      assert.deepEqual(f.store.events({ limit: 1000 }).items, eventsAfter);
    } finally { peer.close(); }
  });
}

test('idle dependency-blocked work still refuses continuation, fresh launch and finish', t => {
  const f = fixture(t);
  const before = f.store.getTask(f.own.id), eventsBefore = f.store.events({ limit: 1000 }).items;
  const claimContext = f.context(before), launchContext = f.context(before), finishContext = f.context(before);
  assert.equal(before.run, null);
  assert.throws(() => f.store.claimTask(before.id, roleJoinClaimInput(), claimContext),
    { code: 'DEPENDENCY_BLOCKED' });
  assert.throws(() => f.store.authorizeLaunchTask(before.id, { reservation: {} }, launchContext),
    { code: 'DEPENDENCY_BLOCKED' });
  assert.throws(() => f.store.finishTask(before.id,
    { verification: { ref: 'fixture:pending-dependency' } }, finishContext), { code: 'DEPENDENCY_BLOCKED' });
  for (const context of [claimContext, launchContext, finishContext]) {
    assert.equal(f.store.getRequest(context.requestId), null);
  }
  assert.equal(f.observe().recommendation, null);
  assert.deepEqual(f.store.getTask(before.id), before);
  assert.deepEqual(f.store.events({ limit: 1000 }).items, eventsBefore);
});

for (const existingRunState of ['running', 'unknown']) {
  for (const releaseMethod of ['release', 'wait-release']) {
    test(`${releaseMethod} preserves recovery of an existing ${existingRunState} run after dependencies change`, t => {
      const successor = { sessionUuid: randomUUID(), name: 'Existing operation successor' };
      const f = fixture(t, { existingRunState, recoveryActor: successor });
      const before = f.store.getTask(f.own.id), dependencyBefore = f.store.getTask(f.dependency.id);
      const nextAction = 'Reconcile only the already linked operation.';
      const released = f.committedTask(releaseMethod === 'release'
        ? f.store.releaseTask(before.id, { reason: 'Hand over the existing run.', nextAction }, f.context(before))
        : f.store.waitTask(before.id, { run: before.run, nextAction, release: true }, f.context(before)));
      assert.equal(released.assignment, null);
      assert.deepEqual(released.run, before.run);
      const contender = f.create('resource-contender', { resource: released.resource });
      assert.throws(() => f.store.claimTask(contender.id, {}, f.context(contender, successor)),
        { code: 'RESOURCE_BUSY' });
      const candidate = f.store.nextTask({ actor: successor, role: 'critical', includeExpired: true });
      const request = f.context(released, successor);
      const outcome = releaseMethod === 'release'
        ? f.store.claimTask(released.id, {}, request, { includeOutcome: true })
        : joinRole(f.store, PROFILE, { requestId: request.requestId }, successor, {
          operationContext: createExecutionContext({ deadlineMs: 10000 }),
        }).outcome;
      assert.ok(outcome, 'The released operation remains selectable for reconciliation.');
      const claimed = f.committedTask(outcome.result);
      assert.equal(candidate?.id, released.id);
      assert.equal(claimed.id, released.id);
      assert.equal(claimed.assignment.holder.sessionUuid, successor.sessionUuid);
      assert.notEqual(claimed.assignment.id, before.assignment.id);
      assert.equal(claimed.assignmentGeneration, released.assignmentGeneration + 1);
      assert.deepEqual(claimed.run, before.run);
      assert.deepEqual(claimed.dependencies, before.dependencies);
      assert.deepEqual(f.store.getTask(f.dependency.id), dependencyBefore);
      const stale = f.context(claimed, f.actor);
      stale.assignmentId = before.assignment.id;
      stale.assignmentGeneration = before.assignmentGeneration;
      assert.throws(() => f.store.resumeTask(claimed.id,
        { inspection: f.completedInspection }, stale), { code: 'STALE_ASSIGNMENT' });
      assert.throws(() => f.store.resumeTask(claimed.id,
        { inspection: f.completedInspection }, f.context(claimed)), { code: 'STALE_ASSIGNMENT' });
      assert.throws(() => f.store.claimTask(contender.id, {}, f.context(contender, successor)),
        { code: 'RESOURCE_BUSY' });
      assert.throws(() => f.store.authorizeLaunchTask(claimed.id,
        { reservation: {} }, f.context(claimed, successor)), { code: 'RUN_CONFLICT' });
      assert.throws(() => f.store.finishTask(claimed.id,
        { verification: { ref: 'fixture:not-completed' } }, f.context(claimed, successor)),
      { code: existingRunState === 'running' ? 'RUN_NOT_COMPLETED' : 'TASK_BLOCKED' });
      const completed = f.committedTask(f.store.resumeTask(claimed.id,
        { inspection: f.completedInspection }, f.context(claimed, successor)));
      assert.equal(completed.run.state, 'completed');
      assert.equal(completed.run.runId, before.run.runId);
      assert.deepEqual(completed.run.instance, before.run.instance);
      assert.equal(completed.blocker, null);
      assert.throws(() => f.store.finishTask(completed.id,
        { verification: { ref: 'fixture:pending-prerequisite' } }, f.context(completed, successor)),
      { code: 'DEPENDENCY_BLOCKED' });
      const eventsBeforeReplay = f.store.events({ limit: 1000 }).items;
      const replay = releaseMethod === 'release'
        ? f.store.claimTask(released.id, {}, request, { includeOutcome: true })
        : joinRole(f.store, PROFILE, { requestId: request.requestId }, successor, {
          operationContext: createExecutionContext({ deadlineMs: 10000 }),
        }).outcome;
      assert.equal(replay.replayed, true);
      assert.deepEqual(replay.result, outcome.result);
      assert.deepEqual(f.store.getTask(completed.id), completed);
      assert.deepEqual(f.store.events({ limit: 1000 }).items, eventsBeforeReplay);
    });
  }

  test(`a released ${existingRunState} run recovery replans after a real resource CAS conflict`, t => {
    const successor = { sessionUuid: randomUUID(), name: 'Operation successor after conflict' };
    const peerRequestId = randomUUID();
    let peer, peerReceipt, hookCalls = 0;
    const f = fixture(t, {
      existingRunState, recoveryActor: successor,
      beforeContinuationClaim() {
        assert.equal(++hookCalls, 1, 'Cached replanning must reuse the original authorization.');
        peerReceipt = peer.createTask({
          id: 'resource-peer', title: 'Unassigned work on the retained resource',
          resource: f.own.resource, acceptance: 'Keep the original resource holder.',
        }, { requestId: peerRequestId, actor: f.editor });
      },
    });
    const released = f.committedTask(f.store.releaseTask(f.own.id, {
      reason: 'Release the assignment while keeping its operation.', nextAction: 'Reconcile the same run.',
    }, f.context(f.own)));
    peer = openStore(f.settings);
    try {
      const request = f.context(released, successor);
      const eventsBefore = f.store.events({ limit: 1000 }).items;
      const outcome = f.store.claimTask(released.id, roleJoinClaimInput(), request, { includeOutcome: true });
      const claimed = f.committedTask(outcome.result);
      assert.equal(outcome.replayed, false);
      assert.equal(hookCalls, 1);
      assert.equal(outcome.result.eventSeq, peerReceipt.eventSeq + 1);
      assert.equal(claimed.assignment.holder.sessionUuid, successor.sessionUuid);
      assert.equal(claimed.assignmentGeneration, released.assignmentGeneration + 1);
      assert.deepEqual(claimed.run, released.run);
      assert.deepEqual(claimed.dependencies, released.dependencies);
      const eventsAfter = f.store.events({ limit: 1000 }).items;
      assert.deepEqual(eventsAfter.slice(0, eventsBefore.length), eventsBefore);
      assert.deepEqual(eventsAfter.slice(eventsBefore.length)
        .map(event => [event.action, event.taskId, event.details.requestId]), [
          ['create', 'resource-peer', peerRequestId], ['claim', released.id, request.requestId],
        ]);
      const replay = f.store.claimTask(released.id, roleJoinClaimInput(), request, { includeOutcome: true });
      assert.equal(replay.replayed, true);
      assert.deepEqual(replay.result, outcome.result);
      assert.equal(hookCalls, 1);
      assert.deepEqual(f.store.getTask(claimed.id), claimed);
      assert.deepEqual(f.store.events({ limit: 1000 }).items, eventsAfter);
    } finally { peer.close(); }
  });

  test(`an administrative blocker still prevents released ${existingRunState} run recovery`, t => {
    const successor = { sessionUuid: randomUUID(), name: 'Blocked operation successor' };
    const f = fixture(t, { existingRunState, recoveryActor: successor });
    const released = f.committedTask(f.store.releaseTask(f.own.id, {
      reason: 'Leave the operation for its successor.', nextAction: 'Reconcile the same run.',
    }, f.context(f.own)));
    const blocked = f.committedTask(f.store.editTask(released.id,
      { blocker: 'Wait for the explicit project decision.' }, f.context(released, f.editor)));
    const eventsBefore = f.store.events({ limit: 1000 }).items;
    const request = f.context(blocked, successor);
    assert.throws(() => f.store.claimTask(blocked.id, {}, request), { code: 'TASK_BLOCKED' });
    assert.equal(f.store.nextTask({ actor: successor, role: 'critical', includeExpired: true }), null);
    assert.deepEqual(f.store.getTask(blocked.id), blocked);
    assert.deepEqual(f.store.events({ limit: 1000 }).items, eventsBefore);
    assert.equal(f.store.getRequest(request.requestId), null);
  });

  test(`role selection preserves an authorized expired ${existingRunState} run takeover with pending dependencies`, t => {
    const successor = { sessionUuid: randomUUID(), name: 'Expired operation successor' };
    let time = NOW;
    const f = fixture(t, { existingRunState, recoveryActor: successor, clock: () => time });
    const before = f.store.getTask(f.own.id);
    time = Date.parse(before.assignment.expiresAt);
    const candidate = f.store.nextTask({ actor: successor, role: 'critical', includeExpired: true });
    const taken = f.committedTask(f.store.takeoverTask(before.id, {
      reason: 'Continue the same operation after lease expiry.', nextAction: 'Reconcile the original run.',
    }, f.context(before, successor)));
    assert.equal(candidate?.id, before.id, 'Selection must expose the same already allowed takeover.');
    assert.equal(taken.assignment.holder.sessionUuid, successor.sessionUuid);
    assert.deepEqual(taken.run, before.run);
    const completed = f.committedTask(f.store.resumeTask(taken.id,
      { inspection: f.completedInspection }, f.context(taken, successor)));
    assert.equal(completed.run.state, 'completed');
    assert.throws(() => f.store.finishTask(completed.id,
      { verification: { ref: 'fixture:pending-prerequisite' } }, f.context(completed, successor)),
    { code: 'DEPENDENCY_BLOCKED' });
  });
}

test('a released completed run gives no dependency exception to a fresh claim', t => {
  const successor = { sessionUuid: randomUUID(), name: 'Completed operation successor' };
  const f = fixture(t, { existingRunState: 'running', recoveryActor: successor });
  const completed = f.committedTask(f.store.resumeTask(f.own.id,
    { inspection: f.completedInspection }, f.context(f.own)));
  const released = f.committedTask(f.store.releaseTask(completed.id, {
    reason: 'The operation is already reconciled.', nextAction: 'Complete the actual prerequisite.',
  }, f.context(completed)));
  const request = f.context(released, successor);
  assert.throws(() => f.store.claimTask(released.id, {}, request), { code: 'DEPENDENCY_BLOCKED' });
  assert.equal(f.store.nextTask({ actor: successor, role: 'critical', includeExpired: true }), null);
  assert.equal(f.store.getRequest(request.requestId), null);
  assert.deepEqual(f.store.getTask(released.id), released);
});

for (const existingRunState of ['running', 'unknown']) {
  test(`completed own ${existingRunState} run yields to ready work while a dependency remains pending`, t => {
    const f = fixture(t, { existingRunState });
    const completed = f.committedTask(f.store.resumeTask(f.own.id,
      { inspection: f.completedInspection }, f.context(f.own)));
    assert.equal(completed.state, 'in_progress');
    assert.equal(completed.run.state, 'completed');
    assert.equal(completed.blocker, null);
    const eventsBefore = f.store.events({ limit: 1000 }).items;
    const context = f.context(completed);
    assert.throws(() => f.store.claimTask(completed.id, roleJoinClaimInput(), context),
      { code: 'DEPENDENCY_BLOCKED' });
    assert.equal(f.store.getRequest(context.requestId), null);
    assert.deepEqual(f.store.getTask(completed.id), completed);
    assert.deepEqual(f.store.events({ limit: 1000 }).items, eventsBefore);

    const ready = f.create('ready-after-terminal', { role: 'critical', priority: 4 });
    const routine = f.create('routine-after-terminal', { role: 'routine', priority: 0 });
    const next = f.observe().recommendation;
    assert.equal(next.action, 'claim');
    assert.equal(next.task.id, ready.id);
    const requestId = randomUUID();
    const joined = f.joinWork(requestId);
    assert.equal(joined.outcome.result.target.id, ready.id);
    assert.equal(joined.outcome.result.actorId, f.actor.sessionUuid);
    const claimed = f.committedTask(joined.outcome.result);
    assert.equal(claimed.assignment.holder.sessionUuid, f.actor.sessionUuid);
    assert.equal(f.store.getTask(routine.id).assignment, null);
    assert.deepEqual(f.store.getTask(completed.id), completed);
    assert.deepEqual(f.store.getTask(f.dependency.id), f.dependency);
    const replay = f.joinWork(requestId);
    assert.equal(replay.outcome.replayed, true);
    assert.deepEqual(replay.outcome.result, joined.outcome.result);
    assert.deepEqual(f.store.getTask(completed.id), completed);
  });
}

test('completed own run waits without a join write and continues after dependencies clear', t => {
  const f = fixture(t, { existingRunState: 'running' });
  const completed = f.committedTask(f.store.resumeTask(f.own.id,
    { inspection: f.completedInspection }, f.context(f.own)));
  const eventsBefore = f.store.events({ limit: 1000 }).items;
  assert.equal(f.observe().recommendation, null);
  const requestId = randomUUID();
  const noWork = f.joinWork(requestId);
  assert.equal(noWork.value.task, null);
  assert.equal(noWork.value.requestRecorded, false);
  assert.equal(f.store.getRequest(requestId), null);
  assert.deepEqual(f.store.getTask(completed.id), completed);
  assert.deepEqual(f.store.events({ limit: 1000 }).items, eventsBefore);

  const cleared = f.committedTask(f.store.editTask(completed.id,
    { dependencies: [] }, f.context(completed, f.editor)));
  const next = f.observe().recommendation;
  assert.equal(next.action, 'continue');
  assert.equal(next.task.id, completed.id);
  const continued = f.committedTask(f.joinWork(randomUUID()).outcome.result);
  assert.deepEqual(continued.assignment, cleared.assignment);
  assert.deepEqual(continued.run, completed.run);
  assert.deepEqual(continued.dependencies, []);
});
