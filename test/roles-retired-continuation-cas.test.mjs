import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { openStore } from '../src/store.mjs';
import { joinRole } from '../src/role-join.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

const NOW = 2_000_000_000_000;
const REGISTRY = [
  { id: 'Admin', criticality: 'normal', capacity: 1 },
  { id: 'Worker', criticality: 'critical', capacity: 1 },
];

test('role join preserves an owned run after durable role retirement and a real resource CAS', t => {
  const directory = mkdtempSync(join(tmpdir(), 'shift-retired-continuation-'));
  const admin = { sessionUuid: randomUUID(), name: 'Retirement fixture administrator' };
  const holder = { sessionUuid: randomUUID(), name: 'Retirement fixture holder' };
  const settings = { dbPath: join(directory, 'authority.sqlite'), projectId: 'retired-continuation',
    now: () => NOW, rolePolicies: Object.fromEntries(REGISTRY.map(role => [role.id, role])),
    rolePolicyAuthority: { roleIds: ['Admin'] } };
  const profile = { projectId: settings.projectId, roles: REGISTRY, storage: { adapter: 'sqlite' } };
  const run = { runId: 'retired-run-' + randomUUID(), resourceId: 'fixture:retired-operation',
    receiptRef: 'fixture:original-operation-receipt',
    instance: { runnerKind: 'fixture', runnerId: 'original-fixture-runner',
      startFingerprint: 'fixture:original-instance' } };
  const inspection = { ...run, state: 'running', observedAt: new Date(NOW).toISOString() };
  let peer, peerReceipt, injectRace = false, hookCalls = 0;
  const context = (task, actor = holder) => ({ requestId: randomUUID(), actor,
    ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
      assignmentGeneration: task.assignmentGeneration } : {}) });
  const store = openStore({ ...settings, initialize: true,
    authorize: ({ action, actor, input }) => {
      if (injectRace && action === 'claim' && input.continueExisting === true) {
        assert.equal(++hookCalls, 1);
        // A real peer write advances the resource fence without changing its holder.
        peerReceipt = peer.createTask({ id: 'resource-peer', title: 'Unassigned work on the retained resource',
          resource: run.resourceId, acceptance: 'Keep the original resource holder.' }, context(null, admin));
      }
      return action === 'role_policy_update' ? actor.sessionUuid === admin.sessionUuid : undefined;
    },
    verifyInspection: ({ task, inspection: actual }) => task.run?.runId === run.runId
      && isDeepStrictEqual(actual, inspection),
  });
  t.after(() => {
    try { peer?.close(); }
    finally {
      try { store.close(); }
      finally { rmSync(directory, { recursive: true, force: true }); }
    }
  });
  const committedTask = receipt => {
    assert.equal(receipt.target.kind, 'task');
    assert.equal(Object.hasOwn(receipt, 'task'), false);
    const task = store.getTask(receipt.target.id);
    assert.equal(task.revision, receipt.revision);
    return task;
  };
  const create = (id, fields) => committedTask(store.createTask({
    id, title: id, acceptance: 'Preserve the original assignment and operation.', ...fields,
  }, context(null, admin)));
  const joinWork = requestId => joinRole(store, profile, { requestId }, holder, {
    operationContext: createExecutionContext({ deadlineMs: 60000 }),
  });

  const administrativeTask = create('admin-work', { role: 'Admin' });
  committedTask(store.claimTask(administrativeTask.id, {}, context(administrativeTask, admin)));
  const seed = store.updateRolePolicy({ upsert: REGISTRY }, {
    actor: admin, requestId: randomUUID(), expectedPolicyRevision: null,
  });
  const created = create('own-work', { role: 'Worker', resource: run.resourceId });
  const fresh = create('fresh-work', { role: 'Worker', resource: 'fixture:fresh-worker' });
  const held = committedTask(store.claimTask(created.id, {}, context(created)));
  const linked = committedTask(store.waitTask(held.id, {
    run, inspection, nextAction: 'Inspect the existing fixture operation.',
  }, context(held)));
  store.updateRolePolicy({ remove: ['Worker'] }, {
    actor: admin, requestId: randomUUID(), expectedPolicyRevision: seed.result.policyRevision,
  });
  const policyBefore = store.getRolePolicy();
  assert.deepEqual(policyBefore.roles.map(role => role.id), ['Admin']);
  assert.deepEqual(store.getTask(linked.id), linked, 'Retiring a role preserves the retained task.');

  // Ordinary continuation already succeeds with the removed durable role.
  const control = joinWork(randomUUID());
  assert.equal(control.outcome.result.result.continued, true);
  assert.equal(control.outcome.result.target.id, linked.id);
  assert.equal(control.presentation.selection.action, 'continue');
  assert.equal(control.presentation.selection.criticality, null);
  assert.equal(control.presentation.selection.scope, null);
  const before = store.getTask(linked.id);
  assert.deepEqual(before.assignment, linked.assignment);
  assert.deepEqual(before.run, linked.run);

  const freshContext = context(fresh);
  const eventsBefore = store.events({ limit: 1000 }).items;
  assert.throws(() => store.claimTask(fresh.id, {}, freshContext), { code: 'ROLE_NOT_CONFIGURED' });
  assert.deepEqual(store.getTask(fresh.id), fresh);
  assert.equal(store.getRequest(freshContext.requestId), null);
  assert.deepEqual(store.events({ limit: 1000 }).items, eventsBefore);

  peer = openStore(settings);
  injectRace = true;
  const requestId = randomUUID();
  const joined = joinWork(requestId);
  const receipt = joined.outcome.result;
  assert.equal(hookCalls, 1);
  assert.equal(joined.outcome.replayed, false);
  assert.equal(receipt.target.id, before.id);
  assert.equal(receipt.result.continued, true);
  assert.equal(peerReceipt.target.id, 'resource-peer');
  const after = committedTask(receipt);
  assert.equal(after.revision, before.revision + 1);
  for (const field of ['assignment', 'assignmentGeneration', 'role', 'resource', 'run',
    'runHistory', 'state', 'blocker', 'blockerOrigin', 'nextAction']) {
    assert.deepEqual(after[field], before[field], 'Continuation preserves ' + field + '.');
  }
  assert.deepEqual(store.getRolePolicy(), policyBefore);
  const peerTask = store.getTask(peerReceipt.target.id);
  assert.equal(peerTask.resource, before.resource);
  assert.equal(peerTask.assignment, null);
  const eventsAfter = store.events({ limit: 1000 }).items;
  assert.deepEqual(eventsAfter.slice(0, eventsBefore.length), eventsBefore);
  assert.deepEqual(eventsAfter.slice(eventsBefore.length).map(event => [event.action, event.taskId]),
    [['create', peerTask.id], ['claim', before.id]]);
  assert.deepEqual(store.getRequest(requestId).result, receipt);

  const replay = joinWork(requestId);
  assert.equal(replay.outcome.replayed, true);
  assert.deepEqual(replay.outcome.result, receipt);
  assert.equal(hookCalls, 1);
  assert.deepEqual(store.getTask(before.id), after);
  assert.deepEqual(store.events({ limit: 1000 }).items, eventsAfter);
  assert.deepEqual(store.getRolePolicy(), policyBefore);
});
