import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';

// Retain the actual original operands before dispatch; never rebuild them from
// a later task snapshot or from a short receipt that omits the request body.
function takeoverIntent(projectId, taskId, input, context) {
  const request = structuredClone({
    projectId, operation: 'takeover', targetId: taskId,
    actor: { sessionUuid: context.actor.sessionUuid.toLowerCase(),
      name: context.actor.name, role: context.actor.role ?? null },
    expectedRevision: context.expectedRevision ?? null,
    assignmentId: context.assignmentId ?? null,
    ...(Object.hasOwn(context, 'assignmentGeneration')
      ? { assignmentGeneration: context.assignmentGeneration } : {}),
    input,
  });
  return { request, digest: createHash('sha256').update(canonicalJSON(request)).digest('hex') };
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-role-join-takeover-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = initializeProject(root, { id: 'role-join-takeover-project' });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const actor = { sessionUuid: randomUUID(), name: 'Former holder' };
  const claimant = { sessionUuid: randomUUID(), name: 'Authorized claimant' };
  const coordinator = { sessionUuid: randomUUID(), name: 'Coordinator' };
  let now = 2000000000000;
  const trace = [];
  const takeovers = [];
  const rawStore = (options = profile) => openStore({ ...options, now: () => now, leaseMs: 1000 });
  rawStore({ ...profile, initialize: true }).close();
  const configure = (patch) => {
    const current = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    fs.writeFileSync(profileFile, JSON.stringify({
      ...current, ...patch, policy: { ...current.policy, ...(patch.policy ?? {}) },
    }));
  };
  configure({ roles: [{ id: 'critical', criticality: 'critical', capacity: 1 }] });
  const factory = (options) => {
    const store = rawStore(options);
    return {
      ...store,
      getRoleContext(...args) { trace.push('getRoleContext'); return store.getRoleContext(...args); },
      claimTask(...args) { trace.push('claimTask'); return store.claimTask(...args); },
      takeoverTask(...args) {
        trace.push('takeoverTask');
        takeovers.push(takeoverIntent(profile.projectId, args[0], args[1], args[2]));
        return store.takeoverTask(...args);
      },
    };
  };
  const call = async (args, who = actor) => {
    const result = await runCLI(args, {
      cwd: root,
      env: { NOMERA_SHIFT_SESSION_ID: who.sessionUuid, NOMERA_SHIFT_AGENT: who.name },
      openStore: factory,
    });
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048, result.output);
    return { exitCode: result.exitCode, ...JSON.parse(result.output) };
  };
  const read = (action, options = {}) => {
    const store = rawStore({ ...profile, ...options });
    try { return action(store); }
    finally { store.close(); }
  };
  const expired = async (id = 'expired-task') => {
    const created = await call(['task', 'create', '--id', id, '--title', 'Existing task',
      '--acceptance', 'Review the actual task result', '--role', 'critical',
      '--next', 'Inspect the retained task and its current operation']);
    assert.equal(created.ok, true, JSON.stringify(created));
    const claimed = await call(['task', 'claim', id, '--request-id', 'initial-' + id]);
    assert.equal(claimed.ok, true, JSON.stringify(claimed));
    const before = read(store => store.getTask(id));
    now += 1001;
    return before;
  };
  return { profile, actor, claimant, coordinator, trace, takeovers, call, read, configure, expired,
    clearTrace: () => { trace.length = 0; }, advance: (milliseconds) => { now += milliseconds; } };
}

test('role join uses the authorized explicit takeover with the actual expired assignment fence', async (t) => {
  const f = fixture(t);
  const before = await f.expired();
  // Takeover is on by default; the denial is an explicit profile false.
  f.configure({ policy: { allowExpiredAssignmentTakeover: false } });
  f.clearTrace();
  const denied = await f.call(['role', 'join', '--request-id', 'join-without-permission'], f.claimant);
  assert.equal(denied.task, null, JSON.stringify(denied));
  assert.equal(denied.requestRecorded, false);
  assert.equal(f.trace.includes('claimTask'), false);
  assert.equal(f.trace.includes('takeoverTask'), false);
  assert.deepEqual(f.read(store => store.getTask(before.id)), before);
  assert.equal(f.read(store => store.getRequest('join-without-permission')), null);

  f.configure({ policy: { allowExpiredAssignmentTakeover: true } });
  f.clearTrace();
  const joined = await f.call(['role', 'join', '--request-id', 'join-expired-once'], f.claimant);
  assert.equal(joined.ok, true, JSON.stringify(joined));
  assert.equal(joined.exitCode, 0);
  assert.equal(joined.taskId, before.id);
  assert.equal(joined.selection.action, 'takeover');
  assert.equal(joined.actorId, f.claimant.sessionUuid);
  assert.equal(joined.result.assignmentGeneration, before.assignmentGeneration + 1);
  assert.notEqual(joined.result.assignmentId, before.assignment.id);
  assert.deepEqual(f.trace.filter(name => name.endsWith('Task')), ['takeoverTask']);
  const after = f.read(store => store.getTask(before.id));
  assert.equal(after.assignmentGeneration, before.assignmentGeneration + 1);
  assert.equal(after.assignment.holder.sessionUuid, f.claimant.sessionUuid);
  assert.equal(after.nextAction, before.nextAction);
  assert.deepEqual(after.run, before.run);
  assert.equal(joined.revision, after.revision);
  assert.equal(joined.result.assignmentId, after.assignment.id);
  const receipt = f.read(store => store.getRequest('join-expired-once'));
  assert.equal(receipt.operation, 'takeover');
  assert.deepEqual(receipt.result.target, { kind: 'task', id: before.id });
  assert.equal(receipt.result.actorId, f.claimant.sessionUuid);
  assert.equal(receipt.result.revision, joined.revision);
  assert.equal(receipt.result.eventSeq, joined.eventSeq);
  assert.deepEqual(receipt.result.result, joined.result);
  assert.equal(f.takeovers.length, 1);
  assert.deepEqual(f.takeovers[0].request, {
    projectId: f.profile.projectId, operation: 'takeover', targetId: before.id,
    actor: { ...f.claimant, role: null },
    expectedRevision: before.revision, assignmentId: before.assignment.id,
    assignmentGeneration: before.assignmentGeneration,
    input: { reason: joined.selection.reason, nextAction: before.nextAction,
      selection: { kind: 'role-join-v1' } },
  });
  assert.equal(receipt.result.digest, f.takeovers[0].digest);
  assert.equal(joined.digest, receipt.result.digest);
  const formerRenewal = await f.call(['task', 'renew', before.id,
    '--revision', String(after.revision),
    '--progress', 'Former holder observation', '--evidence', 'fixture:former',
    '--assignment', before.assignment.id, '--generation', String(before.assignmentGeneration),
    '--renewal-number', String(before.assignment.renewalNumber),
    '--request-id', 'former-holder-renewal']);
  assert.equal(formerRenewal.ok, false);
  assert.equal(formerRenewal.error.code, 'STALE_ASSIGNMENT');
  assert.deepEqual(f.read(store => store.getTask(before.id)), after);
});

test('role join replays its takeover receipt before the current registry, authority and selection', async (t) => {
  const f = fixture(t);
  const before = await f.expired();
  f.configure({ policy: { allowExpiredAssignmentTakeover: true,
    coordinatorSessionUuids: [f.coordinator.sessionUuid] } });
  const first = await f.call(['role', 'join', '--request-id', 'retained-role-takeover'], f.claimant);
  assert.equal(first.ok, true, JSON.stringify(first));
  const receipt = f.read(store => store.getRequest('retained-role-takeover'));
  const transferred = await f.call(['task', 'reassign', before.id,
    '--to-agent-id', f.actor.sessionUuid, '--to-agent', f.actor.name,
    '--reason', 'Move the current responsibility after the recorded join',
    '--request-id', 'later-transfer'], f.coordinator);
  assert.equal(transferred.ok, true, JSON.stringify(transferred));
  f.configure({ roles: [], policy: { allowExpiredAssignmentTakeover: false } });
  f.advance(5000);
  const current = f.read(store => store.getTask(before.id));
  f.clearTrace();
  const replay = await f.call(['role', 'join', '--request-id', 'retained-role-takeover'], f.claimant);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.requestId, 'retained-role-takeover');
  assert.equal(replay.taskId, first.taskId);
  assert.equal(replay.revision, first.revision);
  assert.equal(replay.actorId, first.actorId);
  assert.deepEqual(replay.result, first.result);
  assert.deepEqual(replay.result, receipt.result.result);
  assert.equal(replay.revision, receipt.result.revision);
  assert.equal(replay.digest, receipt.result.digest);
  assert.equal(f.takeovers.at(-1).digest, f.takeovers[0].digest);
  assert.ok(current.revision > replay.revision);
  assert.equal(Object.hasOwn(replay, 'selection'), false);
  assert.equal(f.trace.includes('getRoleContext'), false);
  assert.deepEqual(f.trace.filter(name => name.endsWith('Task')), ['takeoverTask']);
  assert.deepEqual(f.read(store => store.getTask(before.id)), current);
  assert.deepEqual(f.read(store => store.getRequest('retained-role-takeover')), receipt);
  f.clearTrace();
  const otherActor = await f.call(['role', 'join', '--request-id', 'retained-role-takeover'], f.actor);
  assert.equal(otherActor.ok, false);
  assert.equal(otherActor.error.code, 'REQUEST_ID_CONFLICT');
  assert.equal(f.trace.includes('getRoleContext'), false);
  assert.deepEqual(f.read(store => store.getTask(before.id)), current);
});

test('an ordinary explicit takeover request ID is not accepted as a role join retry', async (t) => {
  const f = fixture(t);
  const before = await f.expired();
  f.configure({ policy: { allowExpiredAssignmentTakeover: true } });
  // Seed the ordinary receipt through the real Store; role join remains the CLI under test.
  const input = { reason: 'Ordinary explicit task takeover', nextAction: before.nextAction };
  const context = {
    actor: f.claimant, requestId: 'ordinary-takeover', expectedRevision: before.revision,
    assignmentId: before.assignment.id, assignmentGeneration: before.assignmentGeneration,
  };
  const original = takeoverIntent(f.profile.projectId, before.id, input, context);
  const plain = f.read(store => store.takeoverTask(before.id, input, context),
    { authorize: ({ action }) => action === 'takeover' });
  assert.deepEqual(plain.target, { kind: 'task', id: before.id });
  assert.equal(plain.actorId, f.claimant.sessionUuid);
  const current = f.read(store => store.getTask(before.id));
  assert.equal(current.assignment.holder.sessionUuid, f.claimant.sessionUuid);
  assert.equal(plain.result.assignmentId, current.assignment.id);
  const receipt = f.read(store => store.getRequest('ordinary-takeover'));
  assert.equal(receipt.operation, 'takeover');
  assert.deepEqual(receipt.result, plain);
  assert.equal(receipt.result.digest, original.digest);
  f.clearTrace();
  const collision = await f.call(['role', 'join', '--request-id', 'ordinary-takeover'], f.claimant);
  assert.equal(collision.ok, false);
  assert.equal(collision.error.code, 'REQUEST_ID_REUSED');
  assert.deepEqual(f.trace, []);
  assert.deepEqual(f.read(store => store.getTask(before.id)), current);
  assert.deepEqual(f.read(store => store.getRequest('ordinary-takeover')), receipt);
});

test('role join takeover preserves explicit revision and generation conflicts without a receipt or change', async (t) => {
  const f = fixture(t);
  const before = await f.expired();
  f.configure({ policy: { allowExpiredAssignmentTakeover: true } });
  const cases = [
    { requestId: 'stale-role-revision', revision: before.revision - 1,
      generation: before.assignmentGeneration, code: 'REVISION_CONFLICT' },
    { requestId: 'stale-role-generation', revision: before.revision,
      generation: before.assignmentGeneration + 1, code: 'STALE_ASSIGNMENT' },
  ];
  for (const item of cases) {
    f.clearTrace();
    const refused = await f.call(['role', 'join', '--request-id', item.requestId,
      '--revision', String(item.revision), '--assignment', before.assignment.id,
      '--generation', String(item.generation)], f.claimant);
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.error.code, item.code);
    assert.deepEqual(f.trace.filter(name => name.endsWith('Task')), ['takeoverTask']);
    assert.deepEqual(f.read(store => store.getTask(before.id)), before);
    assert.equal(f.read(store => store.getRequest(item.requestId)), null);
  }
});
