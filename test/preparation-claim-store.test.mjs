import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { openStore } from '../src/store.mjs';
import { validateRoleProfile } from '../src/profile-composition.mjs';
import { beadsOptions } from './support/beads.mjs';

const person = name => ({ sessionUuid: randomUUID(), name });
const context = (actor, task, extra = {}) => ({ requestId: randomUUID(), actor,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}), ...extra });
const authority = ({ action }) => ['prepare_claim', 'launch', 'finish', 'author_acceptance'].includes(action) ? true : undefined;

function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'shift-preparation-store-'));
  let clock = 2000000000000;
  const settings = { dbPath: join(root, 'beads'), projectId: 'preparation-store-fixture',
    ...beadsOptions(), rolePolicies: { scene: { capacity: 2 } }, authorize: authority,
    verifyEvidence: () => true, verifyInspection: () => true, verifyLaunch: () => true, ...options };
  const handles = [];
  const open = more => {
    const store = openStore({ ...settings, now: () => clock, ...more });
    handles.push(store); return store;
  };
  const store = open({ initialize: true }), actor = person('Preparation fixture worker');
  // Only observe current state immediately after a fresh write. Replayed
  // acknowledgements below must remain independent of the later task.
  const fresh = receipt => {
    assert.equal(receipt.target.kind, 'task');
    assert.equal(Object.hasOwn(receipt, 'task'), false);
    const task = store.getTask(receipt.target.id);
    assert.equal(task.revision, receipt.revision);
    assert.equal(task.state, receipt.result.state);
    return task;
  };
  const create = (input = {}) => fresh(store.createTask({
    title: 'Preparation fixture', acceptance: 'Fixture evidence.', ...input,
  }, context(actor)));
  t.after(() => {
    for (const handle of handles) { try { handle.close(); } catch {} }
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const snapshot = id => ({ task: store.getTask(id), events: store.events({ limit: 1000 }) });
  const deny = (handle, method, task, input, code, actorOverride = actor) => {
    const before = snapshot(task.id), ctx = context(actorOverride, task);
    assert.throws(() => handle[method](task.id, input, ctx), { code });
    assert.deepEqual(snapshot(task.id), before);
    assert.equal(store.getRequest(ctx.requestId), null);
  };
  const complete = task => {
    const claimed = fresh(store.claimTask(task.id, {}, context(actor, task)));
    return fresh(store.finishTask(task.id, { verification: { ref: 'fixture:prerequisite' } },
      context(actor, claimed)));
  };
  return { root, settings, store, actor, open, create, snapshot, deny, complete, fresh,
    clock: () => clock, advance: delta => { clock += delta; } };
}

test('preparation role policy is bounded, explicit and does not invalidate historical stale-role profiles', () => {
  assert.deepEqual(validateRoleProfile({}).preparationClaimRoleIds, []);
  assert.deepEqual(validateRoleProfile({ roles: [], policy: { preparationClaimRoleIds: ['removed-scene-role'] } })
    .preparationClaimRoleIds, ['removed-scene-role']);
  for (const value of [null, 'scene', {}, ['scene', 'scene'], [''], [' spaced '], Array(257).fill('scene')]) {
    assert.throws(() => validateRoleProfile({ policy: { preparationClaimRoleIds: value } }), { code: 'INVALID_ROLE_POLICY' });
  }
  assert.throws(() => validateRoleProfile({ policy: { coordinatorSessionUuids: null } }), { code: 'INVALID_ROLE_POLICY' });
});

test('generic stores require explicit preparation authority and reject non-fresh task lifecycles', t => {
  const f = fixture(t);
  const scene = f.create({ role: 'scene', resource: 'scene:fresh' });
  f.deny(f.open({ authorize: undefined }), 'claimTask', scene, { prepare: true }, 'NOT_AUTHORIZED');
  for (const input of [{ prepare: 'yes' }, { prepare: true, continueExisting: true }]) {
    f.deny(f.store, 'claimTask', scene, input, 'INVALID_INPUT');
  }
  const roleless = f.create({ resource: 'scene:roleless' });
  f.deny(f.store, 'claimTask', roleless, { prepare: true }, 'PREPARATION_NOT_AVAILABLE');
  const unbound = f.create({ role: 'scene' });
  f.deny(f.store, 'claimTask', unbound, { prepare: true }, 'PREPARATION_NOT_AVAILABLE');
  let old = f.create({ role: 'scene', resource: 'scene:old', acceptance: {
    criterion: 'Fixture review.', requiresAuthorAcceptance: true } });
  old = f.fresh(f.store.claimTask(old.id, {}, context(f.actor, old)));
  f.deny(f.store, 'claimTask', old, { prepare: true }, 'PREPARATION_NOT_AVAILABLE');
  f.advance(3600001);
  f.deny(f.store, 'claimTask', old, { prepare: true }, 'PREPARATION_NOT_AVAILABLE');

  // Legitimate rejection leaves an open unassigned card with earlier assignment
  // generation; it is not fresh preparation work even without operation history.
  const second = f.create({ role: 'scene', resource: 'scene:rejected', acceptance: {
    criterion: 'Fixture review.', requiresAuthorAcceptance: true } });
  let rejected = f.fresh(f.store.claimTask(second.id, {}, context(f.actor, second)));
  rejected = f.fresh(f.store.finishTask(rejected.id, { verification: { ref: 'fixture:review' } }, context(f.actor, rejected)));
  rejected = f.fresh(f.store.recordAuthorAcceptance(rejected.id, { decision: 'rejected', evidence: 'fixture:feedback' },
    context(f.actor, rejected)));
  assert.equal(rejected.state, 'open'); assert.equal(rejected.assignment, null);
  assert.ok(rejected.assignmentGeneration > 0); assert.deepEqual(rejected.runHistory, []);
  f.deny(f.store, 'claimTask', rejected, { prepare: true }, 'PREPARATION_NOT_AVAILABLE');

  // An archived trusted run remains historical evidence and also excludes
  // preparation; build it through normal public store transitions.
  let historical = f.create({ role: 'scene', resource: 'scene:history', acceptance: {
    criterion: 'Fixture run review.', requiresAuthorAcceptance: true } });
  historical = f.fresh(f.store.claimTask(historical.id, {}, context(f.actor, historical)));
  const run = { runId: 'fixture:completed-run', resourceId: historical.resource };
  historical = f.fresh(f.store.waitTask(historical.id, { run, inspection: { ...run, state: 'completed' },
    nextAction: 'Review the fixture output.', release: false }, context(f.actor, historical)));
  historical = f.fresh(f.store.finishTask(historical.id, { verification: { ref: 'fixture:run-review' } },
    context(f.actor, historical)));
  historical = f.fresh(f.store.recordAuthorAcceptance(historical.id, { decision: 'rejected', evidence: 'fixture:run-feedback' },
    context(f.actor, historical)));
  assert.equal(historical.run, null); assert.equal(historical.runHistory.length, 1);
  f.deny(f.store, 'claimTask', historical, { prepare: true }, 'PREPARATION_NOT_AVAILABLE');
});

test('all fresh finish criteria and launch remain fenced by dependencies; historical finish replay remains stable', t => {
  let evidenceCalls = 0, launchCalls = 0;
  const f = fixture(t, { verifyEvidence: () => { evidenceCalls++; return true; },
    verifyLaunch: () => { launchCalls++; return true; } });
  const prerequisite = f.create();
  const criteria = ['Fixture manual acceptance.',
    { type: 'sha256', artifact: 'fixture.txt', expectedSha256: 'a'.repeat(64) },
    { type: 'deployment-manifest', deploymentId: 'fixture', manifestSha256: 'b'.repeat(64) }];
  const prepared = criteria.map((criterion, index) => {
    const scene = f.create({ role: 'scene', resource: 'scene:finish-' + index,
      dependencies: [prerequisite.id], acceptance: { criterion } });
    return f.fresh(f.store.claimTask(scene.id, { prepare: true }, context(f.actor, scene)));
  });
  for (const task of prepared) {
    f.deny(f.store, 'finishTask', task, { verification: { ref: 'fixture:otherwise-valid-proof' } }, 'DEPENDENCY_BLOCKED');
    assert.equal(evidenceCalls, 0, 'No criterion verifier may run ahead of readiness.');
  }
  let launch = f.create({ role: 'scene', resource: 'scene:launch', dependencies: [prerequisite.id] });
  launch = f.fresh(f.store.claimTask(launch.id, { prepare: true }, context(f.actor, launch)));
  const reservation = { projectId: f.settings.projectId, taskId: launch.id, taskRevision: launch.revision,
    assignmentId: launch.assignment.id, initiatingSessionId: f.actor.sessionUuid, resourceId: launch.resource,
    state: 'reserved', runId: 'fixture:launch', attemptId: randomUUID(), commandRef: 'fixture-command.json',
    commandDigest: 'c'.repeat(64), shiftVersion: 'fixture', receiptRef: 'fixture:reservation' };
  f.deny(f.store, 'authorizeLaunchTask', launch, { reservation }, 'DEPENDENCY_BLOCKED');
  assert.equal(launchCalls, 0);
  assert.equal(f.store.getTask(launch.id).run, null);
  assert.equal(f.complete(prerequisite).state, 'completed');
  for (const task of prepared) {
    const request = context(f.actor, task), input = { verification: { ref: 'fixture:otherwise-valid-proof' } };
    const accepted = f.store.finishTask(task.id, input, request);
    const completed = f.fresh(accepted);
    assert.equal(completed.state, 'completed');
    assert.notEqual(completed.assignment.preparation, true);
    assert.equal(completed.assignment.id, task.assignment.id);
    assert.deepEqual(completed.dependencies, task.dependencies);
    const before = f.snapshot(task.id), checksBeforeReplay = evidenceCalls;
    let observedClock = false;
    const revoked = f.open({ authorize: () => false, verifyEvidence: undefined,
      now: () => { observedClock = true; return Date.parse(accepted.expiresAt) - 1; } });
    assert.deepEqual(revoked.finishTask(task.id, input, request), accepted);
    assert.ok(observedClock, 'Check receipt lifetime before replay.');
    assert.equal(evidenceCalls, checksBeforeReplay, 'Replay must not recheck the evidence.');
    assert.deepEqual(f.snapshot(task.id), before);
  }
  const admitted = f.fresh(f.store.authorizeLaunchTask(launch.id, { reservation }, context(f.actor, launch)));
  assert.equal(launchCalls, 1); assert.equal(admitted.run.launchGrant.authorized, true);
  assert.notEqual(admitted.assignment.preparation, true);
  for (const key of ['id', 'generation', 'holder', 'claimedAt', 'expiresAt']) {
    assert.deepEqual(admitted.assignment[key], launch.assignment[key]);
  }
});

test('simultaneous preparation contenders cannot acquire the same resource despite pending prerequisites', { timeout: 90000 }, async t => {
  const f = fixture(t), prerequisite = f.create();
  const tasks = [0, 1].map(index => f.create({ title: 'Concurrent scene ' + index, role: 'scene',
    resource: 'scene:shared', dependencies: [prerequisite.id] }));
  const requests = tasks.map((task, index) => context(person('Contender ' + index), task));
  const workerSource = String.raw`
    const { parentPort, workerData: data } = require('node:worker_threads');
    import(data.module).then(({ openStore }) => {
      const store = openStore({ ...data.settings, initialize: false, now: () => data.clock,
        authorize: ({ action }) => action === 'prepare_claim' ? true : undefined });
      parentPort.once('message', () => {
        let reply;
        try { reply = { ok: true, result: store.claimTask(data.taskId, { prepare: true }, data.request) }; }
        catch (error) { reply = { ok: false, code: error.code, message: error.message }; }
        store.close(); parentPort.postMessage(reply); parentPort.close();
      });
      parentPort.postMessage({ ready: true });
    }).catch(error => { parentPort.postMessage({ initError: true, message: error.message }); parentPort.close(); });
  `;
  const { authorize, verifyEvidence, verifyInspection, verifyLaunch, ...settings } = f.settings;
  const workers = tasks.map((task, index) => new Worker(workerSource, { eval: true, workerData: {
    module: new URL('../src/store.mjs', import.meta.url).href, settings, clock: f.clock(),
    taskId: task.id, request: requests[index],
  } }));
  t.after(async () => { await Promise.all(workers.map(worker => worker.terminate())); });
  await Promise.all(workers.map(worker => new Promise((resolve, reject) => {
    worker.once('error', reject);
    worker.once('message', reply => reply.ready ? resolve() : reject(Error(reply.message)));
  })));
  const replies = workers.map(worker => new Promise((resolve, reject) => {
    worker.once('error', reject); worker.once('message', resolve);
  }));
  workers.forEach(worker => worker.postMessage('go'));
  const outcomes = await Promise.all(replies);
  assert.equal(outcomes.filter(value => value.ok).length, 1, JSON.stringify(outcomes));
  assert.equal(outcomes.find(value => !value.ok).code, 'RESOURCE_BUSY', JSON.stringify(outcomes));
  for (let index = 0; index < tasks.length; index++) {
    const actual = f.store.getTask(tasks[index].id);
    assert.deepEqual(actual.dependencies, tasks[index].dependencies);
    if (outcomes[index].ok) {
      assert.equal(actual.assignment.preparation, true);
      assert.equal(actual.assignment.holder.sessionUuid, requests[index].actor.sessionUuid);
      assert.deepEqual(f.store.getRequest(requests[index].requestId).result, outcomes[index].result);
      assert.deepEqual(f.fresh(outcomes[index].result), actual);
    } else {
      assert.deepEqual(actual, tasks[index]);
      assert.equal(f.store.getRequest(requests[index].requestId), null);
    }
  }
  assert.equal(f.store.events({}).items.filter(event => event.action === 'claim').length, 1);
});
