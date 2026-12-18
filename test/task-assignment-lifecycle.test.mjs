import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { openStore, readRoleContext } from '../src/store.mjs';
import { beadsOptions } from './support/beads.mjs';

const person = name => ({ sessionUuid: randomUUID(), name });
const context = (actor, task, extra = {}) => ({
  requestId: randomUUID(), actor,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}), ...extra,
});

const renewContext = (actor, task, extra = {}) => context(actor, task, {
  expectedRenewalNumber: task.assignment?.renewalNumber, ...extra,
});

const progress = { progress: 'Finished fixture checkpoint.', evidence: 'fixture:checkpoint-one' };
const authority = ({ action }) => ['reassign', 'takeover', 'finish'].includes(action) ? true : undefined;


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
  const dir = mkdtempSync(join(tmpdir(), 'shift-assignment-test-'));
  let clock = 2000000000000;
  const settings = { dbPath: join(dir, 'beads'), projectId: 'assignment-fixture', ...beadsOptions(), leaseMs: 10000, ...options };
  const handles = [];
  const open = more => {
    const store = openStore({ ...settings, now: () => clock, ...more });
    handles.push(store);
    return store;
  };
  t.after(() => {
    for (const store of handles) { try { store.close(); } catch {} }
    rmSync(dir, { recursive: true, force: true });
  });
  const store = open({ initialize: true });
  const actor = person('Original worker');
  const create = (input = {}) => currentTask(store, store.createTask({
    title: 'Assignment fixture', acceptance: 'Fixture evidence is accepted.', ...input,
  }, context(actor)));
  return { store, actor, create, open, settings, clock: () => clock, advance: delta => { clock += delta; } };
}

async function race(t, f, requests) {
  const workerSource = `
    const { parentPort, workerData } = require('node:worker_threads');
    import(workerData.module).then(({ openStore }) => {
      const store = openStore({
        ...workerData.settings,
        now: () => workerData.clock,
        authorize: ({ action }) => ['reassign', 'takeover', 'finish'].includes(action) ? true : undefined,
      });
      parentPort.once('message', () => {
        let reply;
        try {
          const result = store[workerData.request.method](...workerData.request.args);
          reply = { ok: true, result };
        } catch (error) { reply = { ok: false, code: error.code, message: error.message }; }
        store.close();
        parentPort.postMessage(reply);
        parentPort.close();
      });
      parentPort.postMessage({ ready: true });
    }).catch(error => {
      parentPort.postMessage({ initError: true, message: error.message });
      parentPort.close();
    });
  `;
  const { authorize, verifyEvidence, verifyInspection, ...serializable } = f.settings;
  const workers = requests.map(request => new Worker(workerSource, { eval: true, workerData: {
    module: new URL('../src/store.mjs', import.meta.url).href,
    settings: serializable, clock: f.clock(), request,
  } }));
  t.after(async () => { await Promise.all(workers.map(worker => worker.terminate())); });
  const ready = workers.map(worker => new Promise((resolve, reject) => {
    worker.once('error', reject);
    worker.once('message', message => message.ready ? resolve() : reject(new Error(message.message || 'Worker did not become ready.')));
  }));
  await Promise.all(ready);
  const outcomes = workers.map(worker => new Promise((resolve, reject) => {
    worker.once('error', reject);
    worker.once('message', resolve);
  }));
  workers.forEach(worker => worker.postMessage('go'));
  return Promise.all(outcomes);
}

test('renew uses one store lease and a durable request replay never renews twice', t => {
  const f = fixture(t);
  const task = f.create();
  const owned = currentTask(f.store, f.store.claimTask(task.id, {}, context(f.actor, task)));
  const beforeEvents = f.store.events({});
  f.advance(1000);
  const request = renewContext(f.actor, owned);
  const renewed = f.store.renewTask(task.id, progress, request);
  const renewedTask = currentTask(f.store, renewed);
  assert.equal(renewedTask.revision, owned.revision);
  assert.equal(renewedTask.assignment.id, owned.assignment.id);
  assert.equal(renewedTask.assignmentGeneration, owned.assignmentGeneration);
  assert.equal(renewedTask.assignment.renewalNumber, owned.assignment.renewalNumber + 1);
  assert.equal(Date.parse(renewedTask.assignment.expiresAt), f.clock() + 10000);
  assert.equal(renewedTask.assignment.claimedAt, owned.assignment.claimedAt);
  assert.equal(renewedTask.assignment.renewedAt, new Date(f.clock()).toISOString());
  assert.equal(renewedTask.assignment.progress, progress.progress);
  assert.equal(renewedTask.assignment.evidence, progress.evidence);
  assert.equal(renewed.eventSeq, null);
  assert.equal(renewed.result.renewalNumber, renewedTask.assignment.renewalNumber);
  assert.equal(renewed.result.expiresAt, renewedTask.assignment.expiresAt);
  f.advance(5000);
  assert.deepEqual(f.store.renewTask(task.id, progress, request), renewed);
  assert.deepEqual(f.store.getTask(task.id), renewedTask);
  assert.throws(() => f.store.renewTask(task.id, { ...progress, evidence: 'fixture:changed' }, request), { code: 'REQUEST_ID_CONFLICT' });
  assert.deepEqual(f.store.events({}), beforeEvents);
});
test('renew requires current identity, assignment, live lease and nonempty progress evidence', t => {
  const f = fixture(t);
  const task = f.create();
  const owned = currentTask(f.store, f.store.claimTask(task.id, {}, context(f.actor, task)));
  for (const input of [{ progress: '', evidence: 'ref' }, { progress: 'work', evidence: ' ' }, { progress: 'work' }]) {
    assert.throws(() => f.store.renewTask(task.id, input, renewContext(f.actor, owned)), { code: 'INVALID_INPUT' });
  }
  assert.throws(() => f.store.renewTask(task.id, progress, renewContext(person('Other'), owned)), { code: 'STALE_ASSIGNMENT' });
  assert.throws(() => f.store.renewTask(task.id, progress, renewContext(f.actor, owned, { assignmentId: randomUUID() })), { code: 'STALE_ASSIGNMENT' });
  const denied = f.open({ authorize: ({ action }) => action === 'renew' ? false : undefined });
  assert.throws(() => denied.renewTask(task.id, progress, renewContext(f.actor, owned)), { code: 'NOT_AUTHORIZED' });
  assert.deepEqual(f.store.getTask(task.id), owned);
  f.advance(10001);
  assert.throws(() => f.store.renewTask(task.id, progress, renewContext(f.actor, owned)), { code: 'ASSIGNMENT_EXPIRED' });
  assert.deepEqual(f.store.getTask(task.id), owned);
});

test('reassign defaults to denied and requires current assignment CAS plus reason', t => {
  const f = fixture(t);
  const task = f.create();
  const owned = currentTask(f.store, f.store.claimTask(task.id, {}, context(f.actor, task)));
  const integrator = person('Integrator');
  const input = { to: person('Successor'), reason: 'Release priority changed.' };
  assert.throws(() => f.store.reassignTask(task.id, input, context(integrator, owned)), { code: 'NOT_AUTHORIZED' });
  assert.deepEqual(f.store.getTask(task.id), owned);
  const permitted = f.open({ authorize: authority });
  assert.throws(() => permitted.reassignTask(task.id, input, context(integrator, owned, { assignmentId: null })), { code: 'STALE_ASSIGNMENT' });
  assert.throws(() => permitted.reassignTask(task.id, { ...input, reason: ' ' }, context(integrator, owned)), { code: 'INVALID_INPUT' });
  const request = context(integrator, owned);
  const reassigned = permitted.reassignTask(task.id, input, request);
  const reassignedTask = currentTask(permitted, reassigned);
  assert.notEqual(reassignedTask.assignment.id, owned.assignment.id);
  assert.equal(reassignedTask.assignmentGeneration, owned.assignmentGeneration + 1);
  assert.deepEqual(reassignedTask.assignment.holder, { ...input.to, role: null });
  f.advance(1000);
  assert.deepEqual(permitted.reassignTask(task.id, input, request), reassigned);
  assert.deepEqual(f.store.getTask(task.id), reassignedTask);
  assert.throws(() => permitted.renewTask(task.id, progress, renewContext(f.actor, reassignedTask)), { code: 'STALE_ASSIGNMENT' });
});

test('privileged reassignment preserves running operation and fences the previous holder', t => {
  const f = fixture(t, { authorize: authority, verifyInspection: () => true, verifyEvidence: () => true });
  const task = f.create({ resource: 'machine-fixture' });
  let owned = currentTask(f.store, f.store.claimTask(task.id, {}, context(f.actor, task)));
  const instance = { runnerKind: 'fixture', runnerId: 'fixture-one', processId: 123, startFingerprint: 'original-instance' };
  const run = { runId: 'run-one', resourceId: task.resource, instance, commandDigest: 'original-digest', assignmentId: owned.assignment.id };
  owned = currentTask(f.store, f.store.waitTask(task.id, { run, nextAction: 'Inspect the existing operation.', release: false,
    inspection: { ...run, state: 'running' } }, context(f.actor, owned)));
  const successor = person('Successor');
  const next = currentTask(f.store, f.store.reassignTask(task.id, { to: successor, reason: 'Continue the running fixture.' }, context(person('Integrator'), owned)));
  assert.deepEqual(next.run, owned.run);
  assert.equal(next.state, owned.state);
  assert.equal(next.nextAction, owned.nextAction);
  assert.throws(() => f.store.transferTask(task.id, { to: successor, reason: 'Old holder retry.' }, context(f.actor, next)), { code: 'STALE_ASSIGNMENT' });
  assert.throws(() => f.store.finishTask(task.id, { verification: { ref: 'fixture:proof' } }, context(f.actor, next)), { code: 'STALE_ASSIGNMENT' });
  assert.throws(() => f.store.resumeTask(task.id, { inspection: { ...run, state: 'running' } }, context(f.actor, next)), { code: 'STALE_ASSIGNMENT' });
  assert.throws(() => f.store.authorizeLaunchTask(task.id, { reservation: {} }, context(successor, next)), { code: 'NOT_AUTHORIZED' });
  const launchAllowed = f.open({ authorize: ({ action }) => action === 'launch' ? true : authority({ action }) });
  assert.throws(() => launchAllowed.authorizeLaunchTask(task.id, { reservation: {} }, context(successor, next)), { code: 'RUN_CONFLICT' });
  const observed = currentTask(f.store, f.store.resumeTask(task.id, { inspection: { ...run, state: 'running' } }, context(successor, next)));
  assert.equal(observed.run.runId, run.runId);
  assert.deepEqual(observed.run.instance, instance);
  const other = f.create({ resource: task.resource });
  f.advance(10001);
  assert.throws(() => f.store.claimTask(other.id, {}, context(person('Third worker'), other)), { code: 'RESOURCE_BUSY' });
});

test('concurrent renewal and integrator reassignment commit only one assignment transition', { timeout: 60000 }, async t => {
  const f = fixture(t, { authorize: authority });
  const task = f.create();
  const owned = currentTask(f.store, f.store.claimTask(task.id, {}, context(f.actor, task)));
  const beforeEvents = f.store.events({ taskId: task.id, limit: 1000 }).items;
  const successor = person('Successor');
  f.advance(1000);
  const renewalRequest = renewContext(f.actor, owned);
  const reassignmentRequest = context(person('Integrator'), owned);
  const outcomes = await race(t, f, [
    { method: 'renewTask', args: [task.id, progress, renewalRequest] },
    { method: 'reassignTask', args: [task.id, { to: successor, reason: 'Concurrent transfer.' }, reassignmentRequest] },
  ]);
  const [renewal, reassignment] = outcomes;
  const current = f.store.getTask(task.id);
  const afterEvents = f.store.events({ taskId: task.id, limit: 1000 }).items;
  let retainedCheckpoint;
  if (reassignment.ok) {
    assert.equal(current.revision, owned.revision + 1);
    assert.notEqual(current.assignment.id, owned.assignment.id);
    assert.equal(current.assignmentGeneration, owned.assignmentGeneration + 1);
    assert.equal(current.assignment.holder.sessionUuid, successor.sessionUuid);
    assert.equal(current.assignment.renewalNumber, 0);
    assert.equal(reassignment.result.revision, current.revision);
    assert.equal(reassignment.result.result.assignmentId, current.assignment.id);
    assert.equal(afterEvents.length, beforeEvents.length + 1);
    assert.deepEqual(afterEvents.slice(0, -1), beforeEvents);
    const transition = afterEvents.at(-1);
    assert.equal(transition.action, 'reassign');
    assert.equal(transition.seq, reassignment.result.eventSeq);
    retainedCheckpoint = transition.details.previousAssignment;
    assert.deepEqual(f.store.getRequest(reassignmentRequest.requestId).result, reassignment.result);
  } else {
    // A renewal can change the native preimage after the authorization hook.
    // Reusing that hook for a different task is refused until an explicit retry.
    assert.equal(reassignment.code, 'STORE_BUSY', JSON.stringify(outcomes));
    assert.equal(renewal.ok, true, JSON.stringify(outcomes));
    assert.equal(current.revision, owned.revision);
    assert.equal(current.assignmentGeneration, owned.assignmentGeneration);
    assert.deepEqual(current.assignment.holder, owned.assignment.holder);
    assert.deepEqual(afterEvents, beforeEvents);
    assert.equal(f.store.getRequest(reassignmentRequest.requestId), null);
    retainedCheckpoint = current.assignment;
  }
  assert.equal(retainedCheckpoint.id, owned.assignment.id);
  assert.equal(retainedCheckpoint.generation, owned.assignment.generation);
  assert.equal(retainedCheckpoint.claimedAt, owned.assignment.claimedAt);
  if (renewal.ok) {
    // Eventless renewal may serialize before reassignment without consuming
    // its task revision. The live or archived checkpoint must stay exact.
    assert.equal(renewal.result.eventSeq, null);
    assert.equal(renewal.result.revision, owned.revision);
    assert.equal(renewal.result.result.renewalNumber, owned.assignment.renewalNumber + 1);
    assert.equal(retainedCheckpoint.renewalNumber, renewal.result.result.renewalNumber);
    assert.equal(retainedCheckpoint.expiresAt, renewal.result.result.expiresAt);
    assert.equal(retainedCheckpoint.renewedAt, new Date(f.clock()).toISOString());
    assert.equal(retainedCheckpoint.progress, progress.progress);
    assert.equal(retainedCheckpoint.evidence, progress.evidence);
    assert.deepEqual(f.store.getRequest(renewalRequest.requestId).result, renewal.result);
  } else {
    assert.equal(reassignment.ok, true, JSON.stringify(outcomes));
    assert.equal(renewal.code, 'REVISION_CONFLICT');
    assert.deepEqual(retainedCheckpoint, owned.assignment);
    assert.equal(f.store.getRequest(renewalRequest.requestId), null);
  }
});
test('single role capacity counts identities once and filters next for a fresh agent', t => {
  const f = fixture(t, { rolePolicies: { integrator: { capacity: 1 }, reader: { capacity: null } }, authorize: authority });
  const first = f.create({ role: 'integrator' });
  const second = f.create({ role: 'integrator' });
  const unrelated = f.create({ role: 'reader' });
  const owned = currentTask(f.store, f.store.claimTask(first.id, {}, context(f.actor, first)));
  const fresh = person('Fresh worker');
  assert.equal(f.store.nextTask({ role: 'integrator', actor: fresh }), null);
  assert.equal(f.store.nextTask({ role: 'integrator' }), null);
  assert.equal(f.store.nextTask({ role: 'integrator', actor: f.actor }).id, second.id);
  const alsoOwned = currentTask(f.store, f.store.claimTask(second.id, {}, context(f.actor, second)));
  assert.throws(() => f.store.reassignTask(first.id, { to: fresh, reason: 'Capacity must still apply.' }, context(person('Integrator'), owned)), { code: 'ROLE_BUSY' });
  assert.throws(() => f.store.transferTask(first.id, { to: fresh, reason: 'Capacity must still apply.' }, context(f.actor, owned)), { code: 'ROLE_BUSY' });
  assert.equal(currentTask(f.store, f.store.claimTask(unrelated.id, {}, context(fresh, unrelated))).assignment.holder.sessionUuid, fresh.sessionUuid);
  f.advance(10001);
  assert.ok([first.id, second.id].includes(f.store.nextTask({ role: 'integrator', actor: fresh, includeExpired: true }).id));
  assert.throws(() => f.store.claimTask(first.id, {}, context(fresh, owned)), { code: 'ASSIGNMENT_EXPIRED' });
  assert.equal(currentTask(f.store, f.store.takeoverTask(first.id, {
    reason: 'Continue the expired role assignment.', nextAction: 'Inspect the existing role checkpoint.',
  }, context(fresh, owned))).assignment.holder.sessionUuid, fresh.sessionUuid);
  assert.equal(f.store.getTask(second.id).revision, alsoOwned.revision);
});

test('one target may transfer its single role slot and completed tasks release capacity', t => {
  const f = fixture(t, { rolePolicies: { integrator: { capacity: 1 } }, authorize: authority, verifyEvidence: () => true });
  const first = f.create({ role: 'integrator' });
  let owned = currentTask(f.store, f.store.claimTask(first.id, {}, context(f.actor, first)));
  const successor = person('Successor');
  owned = currentTask(f.store, f.store.transferTask(first.id, { to: successor, reason: 'Pass the only slot.' }, context(f.actor, owned)));
  assert.equal(owned.assignment.holder.sessionUuid, successor.sessionUuid);
  const completed = currentTask(f.store, f.store.finishTask(first.id, { verification: { ref: 'fixture:proof' } }, context(successor, owned)));
  assert.equal(completed.state, 'completed');
  assert.ok(completed.assignment, 'historical assignment stays recorded');
  const second = f.create({ role: 'integrator' });
  assert.equal(currentTask(f.store, f.store.claimTask(second.id, {}, context(f.actor, second))).assignment.holder.sessionUuid, f.actor.sessionUuid);
});

test('awaiting author frees productive capacity without losing history; pooled roles count distinct agents', t => {
  const f = fixture(t, { rolePolicies: { integrator: { capacity: 1 }, pooled: { capacity: 2 } }, authorize: authority, verifyEvidence: () => true });
  const first = f.create({ role: 'integrator', acceptance: { criterion: 'Author must accept.', requiresAuthorAcceptance: true } });
  let owned = currentTask(f.store, f.store.claimTask(first.id, {}, context(f.actor, first)));
  owned = currentTask(f.store, f.store.finishTask(first.id, { verification: { ref: 'fixture:proof' } }, context(f.actor, owned)));
  assert.equal(owned.state, 'awaiting_author');
  const waitingHistory = f.store.events({ taskId: owned.id, limit: 1000 }).items;
  const other = f.create({ role: 'integrator' });
  const fresh = person('Fresh productive worker');
  const occupied = currentTask(f.store, f.store.claimTask(other.id, {}, context(fresh, other)));
  assert.equal(occupied.state, 'in_progress');
  assert.equal(occupied.assignment.holder.sessionUuid, fresh.sessionUuid);
  const blocked = f.create({ role: 'integrator' });
  assert.throws(() => f.store.claimTask(blocked.id, {}, context(person('Next contender'), blocked)), { code: 'ROLE_BUSY' });
  const actors = [f.actor, person('Second'), person('Third')];
  for (let i = 0; i < 3; i++) {
    const task = f.create({ role: 'pooled' });
    if (i < 2) f.store.claimTask(task.id, {}, context(actors[i], task));
    else assert.throws(() => f.store.claimTask(task.id, {}, context(actors[i], task)), { code: 'ROLE_BUSY' });
  }
  assert.deepEqual(f.store.getTask(owned.id), owned, 'Waiting for author must preserve the entire old task.');
  assert.deepEqual(f.store.getTask(owned.id).assignment, owned.assignment);
  assert.deepEqual(f.store.events({ taskId: owned.id, limit: 1000 }).items, waitingHistory);
});

test('different tasks race for a single role through the same authority', { timeout: 60000 }, async t => {
  const f = fixture(t, { rolePolicies: { integrator: { capacity: 1 } } });
  const first = f.create({ role: 'integrator' });
  const second = f.create({ role: 'integrator' });
  const outcomes = await race(t, f, [
    { method: 'claimTask', args: [first.id, {}, context(f.actor, first)] },
    { method: 'claimTask', args: [second.id, {}, context(person('Other contender'), second)] },
  ]);
  assert.equal(outcomes.filter(item => item.ok).length, 1, JSON.stringify(outcomes));
  assert.equal(outcomes.find(item => !item.ok).code, 'ROLE_BUSY');
  const tasks = [f.store.getTask(first.id), f.store.getTask(second.id)];
  assert.equal(tasks.filter(task => task.assignment).length, 1);
});

test('role policies reject invalid capacities and preserve unlimited and absent legacy roles', t => {
  const f = fixture(t);
  for (const capacity of [0, -1, 1.5, '1', undefined]) {
    assert.throws(() => f.open({ rolePolicies: { role: { capacity } } }), { code: 'INVALID_INPUT' });
  }
  const store = f.open({ rolePolicies: { unlimited: { capacity: null } } });
  for (const role of ['unlimited', 'legacy']) {
    for (const actor of [f.actor, person('Other')]) {
      const task = f.create({ role });
      assert.equal(currentTask(store, store.claimTask(task.id, {}, context(actor, task))).assignment.holder.sessionUuid, actor.sessionUuid);
    }
  }
});

test('role context uses one clock snapshot and the read-only export never initializes an authority', t => {
  const f = fixture(t, { rolePolicies: { integrator: { capacity: 1 }, ready: { capacity: 1 } }, authorize: authority });
  const held = f.create({ role: 'integrator' });
  f.store.claimTask(held.id, {}, context(f.actor, held));
  f.create({ role: 'integrator' });
  const ready = f.create({ role: 'ready' });
  const fresh = person('Fresh');
  let clockReads = 0;
  // Count policy time on a read-only handle. Mutable native maintenance samples
  // UTC independently; it must not change the resulting role observation.
  const store = f.open({ readOnly: true, now: () => { clockReads++; return f.clock(); } });
  const first = store.getRoleContext(['integrator', 'ready'], { actor: fresh, includeExpired: true });
  assert.equal(clockReads, 1);
  assert.equal(first.tasks.length, 3);
  assert.equal(first.candidates[0].task, null);
  assert.equal(first.candidates[1].task.id, ready.id);
  assert.equal(first.observedAt, new Date(f.clock()).toISOString());
  const mutable = f.store.getRoleContext(['integrator', 'ready'], { actor: fresh, includeExpired: true });
  assert.deepEqual(mutable, first);
  const before = f.store.events({}).items;
  const second = readRoleContext({ ...f.settings, now: () => f.clock() }, ['integrator', 'ready'], { actor: fresh, includeExpired: true });
  assert.deepEqual(second, first);
  assert.deepEqual(f.store.events({}).items, before);
  const missing = join(f.settings.dbPath, 'must-not-be-created');
  assert.throws(() => readRoleContext({ ...f.settings, dbPath: missing }, ['ready']));
  assert.equal(existsSync(missing), false);
  assert.throws(() => store.getRoleContext(['ready', 'ready']), { code: 'INVALID_INPUT' });
});

test('continueExisting claim records an idempotent join without lease renewal or new assignment', t => {
  const f = fixture(t);
  const task = f.create();
  const owned = currentTask(f.store, f.store.claimTask(task.id, {}, context(f.actor, task)));
  f.advance(1000);
  const request = context(f.actor, owned);
  const input = { continueExisting: true };
  const joined = f.store.claimTask(task.id, input, request);
  const joinedTask = currentTask(f.store, joined);
  assert.deepEqual(joinedTask.assignment, owned.assignment);
  assert.equal(joinedTask.assignmentGeneration, owned.assignmentGeneration);
  assert.equal(joinedTask.state, owned.state);
  assert.deepEqual(joinedTask.run, owned.run);
  assert.equal(joinedTask.revision, owned.revision + 1);
  assert.equal(f.store.events({}).items.at(-1).details.continued, true);
  f.advance(2000);
  assert.deepEqual(f.store.claimTask(task.id, input, request), joined);
  assert.deepEqual(f.store.getTask(task.id), joinedTask);
  assert.throws(() => f.store.claimTask(task.id, {}, context(f.actor, joinedTask)), { code: 'ALREADY_ASSIGNED' });
  assert.throws(() => f.store.claimTask(task.id, input, context(person('Other'), joinedTask)), { code: 'ALREADY_ASSIGNED' });
  assert.throws(() => f.store.claimTask(task.id, input, context(f.actor, joinedTask, { assignmentId: randomUUID() })), { code: 'STALE_ASSIGNMENT' });
  f.advance(10001);
  const expiredRequest = context(f.actor, joinedTask);
  const beforeExpiryRefusal = f.store.events({}).items;
  assert.throws(() => f.store.claimTask(task.id, input, expiredRequest), { code: 'ASSIGNMENT_EXPIRED' });
  assert.deepEqual(f.store.getTask(task.id), joinedTask);
  assert.deepEqual(f.store.events({}).items, beforeExpiryRefusal);
  assert.equal(f.store.getRequest(expiredRequest.requestId), null);
  assert.deepEqual(f.store.claimTask(task.id, input, request), joined);
});
