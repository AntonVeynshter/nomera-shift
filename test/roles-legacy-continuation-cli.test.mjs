import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { beadsOptions } from './support/beads.mjs';

const NOW = 2000000000000; // Controlled fixture time, ahead of the native commit deadline clock.
const context = (actor, task) => ({
  actor, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});

function setupTask(store, receipt) {
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  assert.equal(task.state, receipt.result.state);
  return task;
}

test('role join preserves null and removed-role own operations before pending work and on durable replay', { timeout: 180000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-legacy-role-cli-'));
  const profile = initializeProject(root, { id: 'legacy-role-cli', ...beadsOptions() });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const configuration = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  configuration.roles = [
    { id: 'new-critical-work', criticality: 'critical' },
    { id: 'retired-role', criticality: 'high' },
  ];
  fs.writeFileSync(profileFile, JSON.stringify(configuration));
  const factory = options => openStore({ ...options, now: () => NOW });
  const store = factory({ ...profile, initialize: true });
  t.after(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const successor = { sessionUuid: randomUUID(), name: 'Later fixture holder' };
  const cases = [null, 'retired-role'].map((role, index) => {
    const actor = { sessionUuid: randomUUID(), name: 'Original fixture holder ' + index };
    let task = setupTask(store, store.createTask({
      id: 'owned-legacy-' + index, role, priority: 4,
      title: 'Continue the existing fixture operation', acceptance: 'Keep its original identity.',
    }, context(actor)));
    task = setupTask(store, store.claimTask(task.id, {}, context(actor, task)));
    task = setupTask(store, store.waitTask(task.id, {
      run: { runId: 'original-legacy-operation-' + index, instance: {
        runnerKind: 'fixture', runnerId: 'legacy-fixture', processId: null, startFingerprint: null,
      } },
      nextAction: 'Inspect the existing fixture operation; do not start a second one.', release: false,
    }, context(actor, task)));
    return { role, actor, task };
  });
  const alternative = setupTask(store, store.createTask({
    id: 'pending-critical-alternative', role: 'new-critical-work', priority: 0,
    title: 'Pending alternative', acceptance: 'Leave unclaimed during continuation/replay.',
  }, context(successor)));
  // A real catalogue change removes the old definition while preserving the task.
  configuration.roles = configuration.roles.filter(role => role.id !== 'retired-role');
  fs.writeFileSync(profileFile, JSON.stringify(configuration));
  const call = async (args, actor) => {
    const result = await runCLI(args, { cwd: root,
      env: { NOMERA_SHIFT_SESSION_ID: actor.sessionUuid, NOMERA_SHIFT_AGENT: actor.name }, openStore: factory });
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    return { exitCode: result.exitCode, ...JSON.parse(result.output) };
  };

  for (const fixture of cases) await t.test(fixture.role === null ? 'null role' : 'removed/unregistered role', async () => {
    const { task: original, actor, role } = fixture;
    const requestId = 'join-' + original.id;
    const originalRequest = { projectId: profile.projectId, operation: 'claim', targetId: original.id,
      actor: { ...actor, role: null }, expectedRevision: original.revision,
      assignmentId: original.assignment.id, assignmentGeneration: original.assignmentGeneration,
      input: { continueExisting: true, selection: { kind: 'role-join-v1' } } };
    const originalDigest = createHash('sha256').update(canonicalJSON(originalRequest)).digest('hex');
    const joined = await call(['role', 'join', '--request-id', requestId], actor);
    if (!joined.ok) {
      // Retain a meaningful negative: the failure occurs before any claim.
      assert.deepEqual(store.getTask(original.id), original);
      assert.equal(store.getTask(alternative.id).assignment, null);
    }
    assert.equal(joined.ok, true, 'Expected own continuation; CLI returned ' + JSON.stringify(joined));
    assert.equal(joined.exitCode, 0);
    const receipt = store.getRequest(requestId);
    assert.equal(receipt.digest, originalDigest);
    assert.equal(receipt.result.digest, originalDigest);
    assert.equal(receipt.operation, 'claim');
    assert.equal(receipt.result.actorId, actor.sessionUuid);
    assert.deepEqual(receipt.result.target, { kind: 'task', id: original.id });
    assert.equal(Object.hasOwn(receipt, 'request'), false);
    assert.equal(Object.hasOwn(receipt.result, 'task'), false);
    assert.equal(joined.taskId, original.id);
    assert.equal(joined.revision, receipt.result.revision);
    assert.equal(joined.result.assignmentId, original.assignment.id);
    assert.equal(joined.result.assignmentGeneration, original.assignment.generation);
    assert.equal(joined.result.continued, true);
    assert.deepEqual(joined.result, receipt.result.result);
    assert.equal(joined.selection.roleId, role);
    assert.equal(joined.selection.action, 'continue');
    assert.equal(joined.selection.criticality, null);
    assert.equal(joined.selection.scope, null);
    // Role/run are current effects, not fields in the historical short claim result.
    const continued = store.getTask(original.id);
    assert.equal(continued.revision, receipt.result.revision);
    assert.deepEqual(continued.assignment, original.assignment);
    assert.deepEqual(continued.run, original.run);
    assert.equal(continued.run.runId, original.run.runId);
    assert.equal(continued.role, role);
    assert.equal(store.getTask(alternative.id).assignment, null);

    // After transfer, a fresh selection by the old holder would choose pending work.
    // Replaying the retained request must instead return its original committed claim.
    const transferred = setupTask(store, store.transferTask(continued.id,
      { to: successor, reason: 'Fixture handoff after continuation.' }, context(actor, continued)));
    assert.equal(transferred.role, role);
    assert.deepEqual(transferred.run, original.run);
    const beforeReplay = store.events({ limit: 1000 }).items;
    const replay = await call(['role', 'join', '--request-id', requestId], actor);
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.replayed, true);
    assert.equal(replay.taskId, receipt.result.target.id);
    assert.equal(replay.revision, receipt.result.revision);
    assert.equal(replay.result.assignmentId, original.assignment.id);
    assert.equal(replay.result.assignmentGeneration, original.assignment.generation);
    assert.equal(replay.result.continued, true);
    assert.deepEqual(replay.result, receipt.result.result);
    assert.deepEqual(store.getRequest(requestId), receipt);
    assert.deepEqual(store.events({ limit: 1000 }).items, beforeReplay);
    assert.equal(Object.hasOwn(replay, 'selection'), false);
    assert.deepEqual(store.getTask(original.id), transferred);
    assert.equal(store.getTask(alternative.id).assignment, null);
  });
});
