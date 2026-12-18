import test from 'node:test';
import assert from 'node:assert/strict';
import { planRolePolicyUpdate, assertRolePolicyUpdateAuthority } from '../src/role-policy.mjs';

const PROJECT = 'granit-policy-boundaries';
const A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CHIEF = 'shift-chief-architect', NOW = 2_000_000_000_000;
const header = (revision, coordinators, roleCount = 1) => ({
  revision, roleCount, coordinatorSessionUuids: coordinators, preparationClaimRoleIds: [],
});
const context = (expectedPolicyRevision, sessionUuid = A) => ({
  projectId: PROJECT, actor: { sessionUuid, name: 'Boundary reviewer' }, expectedPolicyRevision,
});
const approval = extra => ({
  projectId: PROJECT, authorized: true, roleIds: [CHIEF], now: NOW,
  task: {
    projectId: PROJECT, id: 'held-authority', revision: 1, role: CHIEF,
    state: 'in_progress', resource: null, assignmentGeneration: 1,
    assignment: { id: 'held-authority-assignment', generation: 1,
      holder: { sessionUuid: A, name: 'Actual holder' },
      expiresAt: new Date(NOW + 10000).toISOString() },
  },
  role: { id: CHIEF, capacity: 1, criticality: 'critical', scope: 'project', resource: null },
  roles: [{ id: CHIEF, capacity: 1, criticality: 'critical', scope: 'project', resource: null }],
  ...extra,
});
const code = expected => error => error?.code === expected;

test('a case-normalized actor retains its actual held role without bootstrap flags', () => {
  const current = header(7, [A]);
  const observed = structuredClone(current);
  const result = planRolePolicyUpdate({ header: current, selectedRoles: [] }, {},
    context(7, A.toUpperCase()), approval());
  assert.equal(result.header.revision, 8);
  assert.deepEqual(result.header.coordinatorSessionUuids, [A]);
  assert.equal(result.header.roleCount, 1);
  assert.deepEqual(current, observed);
});

test('a known empty policy cannot bootstrap or self-grant after its authority role is retired', () => {
  const current = header(1, [], 0);
  const input = { coordinatorSessionUuids: [A] };
  const trusted = approval({ initializationAuthorized: true, bootstrapCoordinatorSessionUuids: [A] });
  assert.throws(() => planRolePolicyUpdate({ header: current, selectedRoles: [] }, input,
    context(1), trusted), code('NOT_AUTHORIZED'));
  assert.deepEqual(current, header(1, [], 0));
  // The actual live role remains sufficient without a historical UUID grant.
  const admitted = planRolePolicyUpdate({ header: header(1, []), selectedRoles: [] }, input,
    context(1), approval());
  assert.equal(admitted.header.revision, 2);
  assert.equal(admitted.header.roleCount, 1);
  assert.deepEqual(admitted.header.coordinatorSessionUuids, [A]);
});

test('prior trusted approval cannot override changed policy revision or removed held authority', () => {
  const previouslyApproved = approval();
  const before = { header: header(7, [A]), selectedRoles: [] };
  const original = context(7);
  assert.equal(planRolePolicyUpdate(before, {}, original, previouslyApproved).header.revision, 8);
  const changed = { header: header(8, [A, B]), selectedRoles: [] };
  // Keep the earlier task and UUID metadata, but use the current observation
  // that this authority role is no longer in the durable catalogue.
  const revoked = { ...previouslyApproved, role: null };
  assert.throws(() => planRolePolicyUpdate(changed, {}, original, revoked),
    code('ROLE_POLICY_REVISION_CONFLICT'));
  assert.equal(original.expectedPolicyRevision, 7);
  assert.throws(() => assertRolePolicyUpdateAuthority(changed.header, original, revoked),
    code('NOT_AUTHORIZED'));
  assert.throws(() => planRolePolicyUpdate(changed, {}, context(8), revoked),
    code('NOT_AUTHORIZED'));
  assert.deepEqual(changed.header.coordinatorSessionUuids, [A, B]);
  assert.equal(previouslyApproved.task.assignment.holder.sessionUuid, A);
});

test('UUID metadata and bootstrap flags cannot replace the actual current held assignment', () => {
  const flags = { projectId: PROJECT, authorized: true, roleIds: [CHIEF],
    initializationAuthorized: true, bootstrapCoordinatorSessionUuids: [A] };
  for (const current of [null, header(1, [A])]) {
    assert.throws(() => planRolePolicyUpdate({ header: current, selectedRoles: [] }, {},
      context(current?.revision ?? null), flags), code('NOT_AUTHORIZED'));
  }
  const current = header(1, [A, B]);
  const held = approval();
  assert.throws(() => planRolePolicyUpdate({ header: current, selectedRoles: [] }, {},
    context(1, B), held), code('NOT_AUTHORIZED'));
  const released = { ...held, task: { ...held.task, assignment: null, assignmentGeneration: 2 } };
  assert.throws(() => planRolePolicyUpdate({ header: current, selectedRoles: [] }, {},
    context(1), released), code('NOT_AUTHORIZED'));
  assert.deepEqual(current, header(1, [A, B]));
});
