import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeRolePolicyDelta, normalizeRolePolicyHeader, rolePolicyAdmission, assertRolePolicyUpdateAuthority,
} from '../src/role-policy.mjs';

const OWNER = 'project.owner';
const RESERVED = 'PROJECT_OWNER_NOT_WORKER_ROLE';
const header = { revision: 3, roleCount: 1, coordinatorSessionUuids: [], preparationClaimRoleIds: [] };
const legacyOwnerRole = { id: OWNER, title: 'Legacy owner-named worker', criticality: 'critical',
  scope: 'project', resource: null, capacity: 1 };
const admission = (role, occupancy, extra = {}) => rolePolicyAdmission({
  header, roleId: role.id, role, occupancy, ...extra,
});

test('project.owner cannot be created or updated through an ordinary worker-role delta', () => {
  for (const role of [
    { id: OWNER },
    { id: OWNER, capacity: 4, criticality: 'critical' },
    { id: OWNER, scope: 'resource', resource: 'Build', capacity: 1 },
  ]) {
    const input = { upsert: [{ id: 'shift.developer' }, role], remove: [] };
    const before = structuredClone(input);
    assert.throws(() => normalizeRolePolicyDelta(input),
      error => error.name === 'ShiftError' && error.code === RESERVED);
    assert.deepEqual(input, before);
  }
});

test('legacy project.owner metadata cannot acquire or continue a worker seat', () => {
  const before = structuredClone(legacyOwnerRole);
  for (const occupancy of [
    { complete: true, occupied: 0, holderPresent: false },
    { complete: true, occupied: 1, holderPresent: true },
    { complete: false },
  ]) {
    const result = admission(legacyOwnerRole, occupancy);
    assert.equal(result.available, false);
    assert.equal(result.reason, RESERVED);
    assert.equal(result.policyRevision, header.revision);
    assert.equal(result.configured, true);
  }
  assert.deepEqual(legacyOwnerRole, before);
  assert.equal(admission(legacyOwnerRole, { complete: true, occupied: 0, holderPresent: false },
    { header: null }).available, false);
});

test('legacy owner-named worker metadata remains readable and removable without an owner grant', () => {
  assert.deepEqual(normalizeRolePolicyHeader(header), header);
  assert.deepEqual(normalizeRolePolicyDelta({ remove: [OWNER] }), { upsert: [], remove: [OWNER] });
  assert.deepEqual(legacyOwnerRole, { id: OWNER, title: 'Legacy owner-named worker',
    criticality: 'critical', scope: 'project', resource: null, capacity: 1 });
});

test('ordinary worker capacity, continuation and exact role identifiers keep their behavior', () => {
  const worker = normalizeRolePolicyDelta({ upsert: [{ id: 'shift.developer', capacity: 4 }] }).upsert[0];
  assert.equal(admission(worker, { complete: true, occupied: 3, holderPresent: false }).available, true);
  const full = admission(worker, { complete: true, occupied: 4, holderPresent: false });
  assert.equal(full.available, false);
  assert.equal(full.reason, 'ROLE_BUSY');
  assert.equal(admission(worker, { complete: true, occupied: 4, holderPresent: true }).available, true);
  const observer = normalizeRolePolicyDelta({ upsert: [{ id: 'project.owner.observer' }] }).upsert[0];
  assert.equal(admission(observer, { complete: true, occupied: 0, holderPresent: false }).available, true);
});

test('the owner worker boundary preserves policy snapshot validation', () => {
  assert.throws(() => admission(legacyOwnerRole, { complete: false }, { header: { ...header, roleCount: 0 } }),
    error => error.code === 'INVALID_ROLE_POLICY_SNAPSHOT');
  assert.throws(() => admission({ ...legacyOwnerRole, id: 'Worker' }, { complete: false }, { roleId: OWNER }),
    error => error.code === 'INVALID_ROLE_POLICY_SNAPSHOT');
});

test('a legacy owner-named worker assignment grants no fresh policy administration', () => {
  const projectId = 'owner-worker-boundary', now = 2_000_000_000_000;
  const sessionUuid = 'a1111111-1111-4111-8111-11111111111a';
  const actor = { sessionUuid, name: 'Actual executor', role: null };
  const authority = {
    projectId, authorized: true, roleIds: [OWNER], now, role: legacyOwnerRole,
    task: { id: 'legacy-owner-worker', projectId, revision: 1, role: OWNER,
      state: 'in_progress', resource: null, assignmentGeneration: 1,
      assignment: { id: 'legacy-assignment', generation: 1, holder: actor,
        expiresAt: new Date(now + 10_000).toISOString() } },
  };
  assert.throws(() => assertRolePolicyUpdateAuthority(header, { projectId, actor }, authority),
    error => error.name === 'ShiftError' && error.code === 'NOT_AUTHORIZED');
});
