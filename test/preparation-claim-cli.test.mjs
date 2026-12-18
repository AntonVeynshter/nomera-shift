import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore, readRoleContext } from '../src/store.mjs';
import { beadsOptions } from './support/beads.mjs';

const SCENE_ROLE = 'scene-worker';
const ROLES = [{ id: SCENE_ROLE, capacity: 2 }, { id: 'other-role', capacity: 1 }];

function readAfter(store, receipt) {
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function intentDigest(operation, task, input, actor) {
  const request = { projectId: 'preparation-claim-fixture', operation, targetId: task.id,
    actor: { ...actor, role: null }, expectedRevision: task.revision,
    assignmentId: task.assignment?.id ?? null, assignmentGeneration: task.assignmentGeneration, input };
  return createHash('sha256').update(canonicalJSON(request)).digest('hex');
}

function fixture(t, { preparationClaimRoleIds } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-preparation-claim-'));
  const profile = initializeProject(root, { id: 'preparation-claim-fixture', ...beadsOptions() });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const actor = { sessionUuid: randomUUID(), name: 'First fixture worker' };
  const second = { sessionUuid: randomUUID(), name: 'Second fixture worker' };
  const third = { sessionUuid: randomUUID(), name: 'Fixture coordinator' };
  const configure = patch => {
    const current = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    const next = { ...current, ...patch, policy: { ...current.policy, ...(patch.policy ?? {}) } };
    fs.writeFileSync(profileFile, JSON.stringify(next));
  };
  configure({ roles: ROLES, policy: {
    coordinatorSessionUuids: [third.sessionUuid],
    ...(preparationClaimRoleIds === undefined ? {} : { preparationClaimRoleIds }),
  } });
  // Controlled fixture time stays ahead of the native helper's real commit clock.
  let now = 2000000000000;
  const factory = options => openStore({ ...options, now: () => now });
  const roleReader = (options, ids, filters) => readRoleContext({ ...options, now: () => now }, ids, filters);
  // Trusted hooks below only establish prerequisite fixture data. Public CLI
  // mutations use their own loaded profile authorization through factory.
  const store = factory({ ...profile, initialize: true, authorize: () => true, verifyEvidence: () => true });
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const context = (who, task, requestId = randomUUID()) => ({
    actor: who, requestId,
    ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
  });
  const create = (id, { role = null, resource = null, dependencies = [] } = {}) =>
    readAfter(store, store.createTask({
      id, title: id, role, resource, dependencies,
      acceptance: 'Review the fixture output.',
    }, context(actor)));
  const call = async (args, who = actor) => {
    const result = await runCLI([...args, '--project', root], { cwd: root,
      env: { NOMERA_SHIFT_SESSION_ID: who.sessionUuid, NOMERA_SHIFT_AGENT: who.name },
      openStore: factory, readRoleContext: roleReader });
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    return { exitCode: result.exitCode, ...JSON.parse(result.output) };
  };
  const snapshot = id => ({ task: store.getTask(id), events: store.events({ limit: 100 }) });
  const completePrerequisite = id => {
    let task = store.getTask(id);
    task = readAfter(store, store.claimTask(id, {}, context(actor, task)));
    return readAfter(store, store.finishTask(id, { verification: { ref: 'fixture:prerequisite-proof' } },
      context(actor, task)));
  };
  return { root, actor, second, third, store, configure, create, call, snapshot, context,
    completePrerequisite, advance: milliseconds => { now += milliseconds; } };
}

async function deniedWithoutChange(f, { id, requestId, code, args, actor = f.actor }) {
  const before = f.snapshot(id);
  const previous = f.store.getRequest(requestId);
  const result = await f.call([...args, '--request-id', requestId], actor);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.exitCode, 1);
  assert.equal(result.error.code, code, JSON.stringify(result));
  assert.deepEqual(f.snapshot(id), before);
  assert.deepEqual(f.store.getRequest(requestId), previous);
  return result;
}

function sameAssignment(actual, expected) {
  for (const key of ['id', 'generation', 'holder', 'claimedAt', 'expiresAt']) {
    assert.deepEqual(actual[key], expected[key], 'Assignment field changed: ' + key);
  }
}

test('preparation admission defaults to denied and requires a currently configured allowlisted role', async t => {
  const f = fixture(t);
  const prerequisite = f.create('admission-prerequisite');
  const task = f.create('admission-scene', {
    role: SCENE_ROLE, resource: 'fixture-scene:admission', dependencies: [prerequisite.id],
  });
  const args = ['task', 'claim', task.id, '--prepare'];
  await deniedWithoutChange(f, { id: task.id, args,
    requestId: 'prepare-absent-policy', code: 'NOT_AUTHORIZED' });
  f.configure({ policy: { preparationClaimRoleIds: [] } });
  await deniedWithoutChange(f, { id: task.id, args,
    requestId: 'prepare-empty-policy', code: 'NOT_AUTHORIZED' });
  f.configure({ policy: { preparationClaimRoleIds: ['other-role'] } });
  await deniedWithoutChange(f, { id: task.id, args,
    requestId: 'prepare-other-role-only', code: 'NOT_AUTHORIZED' });

  // Syntactically valid stale policy entries stay loadable; they do not admit
  // a role missing from the current registry.
  f.configure({ roles: [{ id: 'other-role' }], policy: { preparationClaimRoleIds: [SCENE_ROLE] } });
  await deniedWithoutChange(f, { id: task.id, args,
    requestId: 'prepare-removed-role', code: 'ROLE_NOT_FOUND' });
});

test('preparation preserves dependencies while making real capacity and exclusive-resource assignments', async t => {
  const f = fixture(t, { preparationClaimRoleIds: [SCENE_ROLE] });
  const prerequisite = f.create('resource-prerequisite');
  const scene = (id, resource) => f.create(id, {
    role: SCENE_ROLE, resource, dependencies: [prerequisite.id],
  });
  const first = scene('scene-one', 'fixture-scene:one');
  const second = scene('scene-two', 'fixture-scene:two');
  const sameResource = scene('same-scene', 'fixture-scene:one');
  const capacity = scene('capacity-scene', 'fixture-scene:three');
  await deniedWithoutChange(f, { id: first.id,
    args: ['task', 'claim', first.id], requestId: 'ordinary-pending-claim', code: 'DEPENDENCY_BLOCKED' });

  const claimed = [];
  for (const [task, who, requestId] of [
    [first, f.actor, 'prepare-first-scene'], [second, f.second, 'prepare-second-scene'],
  ]) {
    const result = await f.call(['task', 'claim', task.id, '--prepare', '--request-id', requestId], who);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.result.preparation, true, 'Preparation must remain visible inline');
    const actual = f.store.getTask(task.id);
    assert.equal(actual.state, 'in_progress');
    assert.equal(actual.assignment.holder.sessionUuid, who.sessionUuid);
    assert.equal(actual.assignment.preparation, true);
    assert.equal(actual.assignment.generation, 1);
    assert.deepEqual(actual.dependencies, task.dependencies);
    assert.equal(actual.resource, task.resource);
    assert.equal(actual.run, null);
    assert.deepEqual(actual.runHistory, []);
    const digest = intentDigest('claim', task, { prepare: true }, who);
    assert.equal(f.store.getRequest(requestId).result.digest, digest);
    assert.equal(result.digest, digest);
    assert.equal(result.result.assignmentId, actual.assignment.id);
    const event = f.store.events({ taskId: task.id }).items.at(-1);
    assert.equal(event.details.preparation, true, 'The claim event must retain preparation purpose');
    claimed.push(actual);
  }
  await deniedWithoutChange(f, { id: sameResource.id, actor: f.third,
    args: ['task', 'claim', sameResource.id, '--prepare'],
    requestId: 'prepare-same-resource', code: 'RESOURCE_BUSY' });
  await deniedWithoutChange(f, { id: capacity.id, actor: f.third,
    args: ['task', 'claim', capacity.id, '--prepare'],
    requestId: 'prepare-over-capacity', code: 'ROLE_BUSY' });
  assert.deepEqual(f.store.getTask(first.id), claimed[0]);
  assert.deepEqual(f.store.getTask(second.id), claimed[1]);
  assert.deepEqual(f.store.getTask(prerequisite.id), prerequisite);
});

test('preparation refuses missing resources and existing assignments; ordinary ready claims keep their request shape', async t => {
  const f = fixture(t, { preparationClaimRoleIds: [SCENE_ROLE] });
  const noResource = f.create('unnamed-preparation', { role: SCENE_ROLE });
  await deniedWithoutChange(f, { id: noResource.id,
    args: ['task', 'claim', noResource.id, '--prepare'],
    requestId: 'prepare-without-resource', code: 'PREPARATION_NOT_AVAILABLE' });
  const ready = f.create('ordinary-ready', { role: SCENE_ROLE, resource: 'fixture-scene:ready' });
  const ordinary = await f.call(['task', 'claim', ready.id, '--request-id', 'ordinary-ready-claim']);
  assert.equal(ordinary.ok, true, JSON.stringify(ordinary));
  assert.notEqual(ordinary.result.preparation, true);
  assert.notEqual(f.store.getTask(ready.id).assignment.preparation, true);
  assert.equal(f.store.getRequest('ordinary-ready-claim').result.digest,
    intentDigest('claim', ready, {}, f.actor));
  await deniedWithoutChange(f, { id: ready.id,
    args: ['task', 'claim', ready.id, '--prepare'],
    requestId: 'prepare-existing-assignment', code: 'PREPARATION_NOT_AVAILABLE' });
});

test('preparation replay survives policy and role removal without accepting a changed flag or renewing the assignment', async t => {
  const f = fixture(t, { preparationClaimRoleIds: [SCENE_ROLE] });
  const prerequisite = f.create('replay-prerequisite');
  const task = f.create('replay-scene', {
    role: SCENE_ROLE, resource: 'fixture-scene:replay', dependencies: [prerequisite.id],
  });
  const args = ['task', 'claim', task.id, '--prepare', '--request-id', 'prepare-before-policy-change'];
  const first = await f.call(args);
  assert.equal(first.ok, true, JSON.stringify(first));
  const historical = f.store.getRequest('prepare-before-policy-change');
  let current = f.store.getTask(task.id);
  current = readAfter(f.store, f.store.commentTask(task.id, { text: 'Later fixture observation.' }, f.context(f.actor, current)));
  f.advance(1000);
  f.configure({ roles: [{ id: 'other-role' }], policy: { preparationClaimRoleIds: [] } });
  const before = f.snapshot(task.id);
  const replay = await f.call(args);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, first.revision);
  assert.notEqual(replay.revision, current.revision);
  assert.equal(replay.digest, historical.result.digest);
  assert.equal(replay.result.assignmentId, first.result.assignmentId);
  assert.equal(replay.result.expiresAt, first.result.expiresAt);
  assert.equal(replay.result.preparation, true);
  assert.deepEqual(f.snapshot(task.id), before);
  assert.deepEqual(f.store.getRequest('prepare-before-policy-change'), historical);
  await deniedWithoutChange(f, { id: task.id,
    args: ['task', 'claim', task.id], requestId: 'prepare-before-policy-change', code: 'REQUEST_ID_CONFLICT' });
});

test('preparation survives pending handoffs and own continuation, then clears on continuation after prerequisites complete', async t => {
  const f = fixture(t, { preparationClaimRoleIds: [SCENE_ROLE] });
  const prerequisite = f.create('continuation-prerequisite');
  const task = f.create('continuation-scene', {
    role: SCENE_ROLE, resource: 'fixture-scene:continuation', dependencies: [prerequisite.id],
  });
  const prepared = await f.call(['task', 'claim', task.id, '--prepare', '--request-id', 'prepare-for-continuation']);
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const transferred = await f.call(['task', 'transfer', task.id,
    '--to-agent-id', f.second.sessionUuid, '--to-agent', f.second.name,
    '--reason', 'Fixture preparation handoff.', '--request-id', 'transfer-preparation']);
  assert.equal(transferred.ok, true, JSON.stringify(transferred));
  const handoff = readAfter(f.store, transferred);
  assert.equal(handoff.assignment.preparation, true);
  assert.equal(transferred.result.assignmentId, handoff.assignment.id);
  assert.equal(handoff.assignment.holder.sessionUuid, f.second.sessionUuid);
  const reassigned = await f.call(['task', 'reassign', task.id,
    '--to-agent-id', f.actor.sessionUuid, '--to-agent', f.actor.name,
    '--reason', 'Fixture coordinator returns preparation.', '--request-id', 'reassign-preparation'], f.third);
  assert.equal(reassigned.ok, true, JSON.stringify(reassigned));
  const returned = readAfter(f.store, reassigned);
  assert.equal(returned.assignment.preparation, true);
  assert.equal(reassigned.result.assignmentId, returned.assignment.id);
  assert.equal(returned.assignment.holder.sessionUuid, f.actor.sessionUuid);
  assert.equal(reassigned.result.assignmentGeneration, 3);

  const before = f.store.getTask(task.id);
  f.advance(1000);
  const next = await f.call(['role', 'next']);
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.task.id, task.id);
  assert.equal(next.task.assignment.preparation, true);
  const joined = await f.call(['role', 'join', '--request-id', 'continue-pending-preparation']);
  assert.equal(joined.ok, true, JSON.stringify(joined));
  assert.equal(joined.target.id, task.id);
  assert.equal(joined.result.preparation, true);
  const continued = f.store.getTask(task.id);
  sameAssignment(continued.assignment, before.assignment);
  assert.deepEqual(continued.dependencies, before.dependencies);
  assert.deepEqual(continued.run, before.run);
  assert.deepEqual(continued.runHistory, before.runHistory);
  assert.equal(f.store.getTask(prerequisite.id).state, 'open');

  assert.equal(f.completePrerequisite(prerequisite.id).state, 'completed');
  f.advance(1000);
  const ready = await f.call(['role', 'join', '--request-id', 'continue-ready-preparation']);
  assert.equal(ready.ok, true, JSON.stringify(ready));
  assert.equal(ready.target.id, task.id);
  assert.equal(ready.result.preparation, false);
  const actual = f.store.getTask(task.id);
  sameAssignment(actual.assignment, continued.assignment);
  assert.notEqual(actual.assignment.preparation, true);
  assert.deepEqual(actual.dependencies, task.dependencies);
  assert.equal(actual.run, null);
});


test('preparation respects a configured fixed resource without changing committed replay', async t => {
  const f = fixture(t, { preparationClaimRoleIds: [SCENE_ROLE] });
  const prerequisite = f.create('scope-prerequisite');
  const permitted = f.create('scope-permitted', {
    role: SCENE_ROLE, resource: 'fixture-scene:permitted', dependencies: [prerequisite.id],
  });
  const different = f.create('scope-different', {
    role: SCENE_ROLE, resource: 'fixture-scene:different', dependencies: [prerequisite.id],
  });
  f.configure({ roles: [{ id: SCENE_ROLE, scope: 'resource', resource: permitted.resource }] });
  await deniedWithoutChange(f, { id: different.id,
    args: ['task', 'claim', different.id, '--prepare'],
    requestId: 'prepare-resource-scope-mismatch', code: 'NOT_AUTHORIZED' });
  const args = ['task', 'claim', permitted.id, '--prepare', '--request-id', 'prepare-resource-scope-match'];
  const first = await f.call(args);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(first.result.preparation, true);
  const historical = f.store.getRequest('prepare-resource-scope-match');
  const before = f.snapshot(permitted.id);
  f.configure({ roles: [{ id: SCENE_ROLE, scope: 'resource', resource: different.resource }] });
  const replay = await f.call(args);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.result.assignmentId, first.result.assignmentId);
  assert.equal(replay.result.expiresAt, first.result.expiresAt);
  assert.equal(replay.digest, historical.result.digest);
  assert.deepEqual(f.snapshot(permitted.id), before);
  assert.deepEqual(f.store.getRequest('prepare-resource-scope-match'), historical);
  assert.deepEqual(f.store.getTask(different.id), different);
});
