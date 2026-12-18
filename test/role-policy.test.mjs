import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeRolePolicyDelta, normalizeRolePolicyHeader, assertRolePolicyRevision,
  assertRolePolicyUpdateAuthority, planRolePolicyUpdate, rolePolicyAdmission,
} from '../src/role-policy.mjs';

const PROJECT = 'role-policy-fixture';
const AUTHORITY_ROLE = 'shift-chief-architect', NOW = 2_000_000_000_000;
const A = 'a1111111-1111-4111-8111-11111111111a';
const B = 'b2222222-2222-4222-8222-22222222222b';
const actor = id => ({ sessionUuid: id, name: 'Policy fixture', role: 'Chief Architect' });
const ctx = (revision, id = A) => ({ projectId: PROJECT, actor: actor(id), expectedPolicyRevision: revision });
const authority = extra => ({
  projectId: PROJECT, authorized: true, roleIds: [AUTHORITY_ROLE], now: NOW,
  task: {
    id: 'held-policy-authority', projectId: PROJECT, revision: 1, role: AUTHORITY_ROLE,
    state: 'in_progress', resource: null, assignmentGeneration: 1,
    assignment: { id: 'held-policy-assignment', generation: 1,
      holder: { sessionUuid: A, name: 'Actual fixture holder' },
      expiresAt: new Date(NOW + 10_000).toISOString() },
  },
  role: { id: AUTHORITY_ROLE, title: AUTHORITY_ROLE, capacity: 1,
    criticality: 'critical', scope: 'project', resource: null },
  roles: [{ id: AUTHORITY_ROLE, capacity: 1,
    criticality: 'critical', scope: 'project', resource: null }],
  ...extra,
});
const header = extra => ({ revision: 3, roleCount: 2,
  coordinatorSessionUuids: [A], preparationClaimRoleIds: ['Worker'], ...extra });
const role = (id = 'Worker', extra = {}) => normalizeRolePolicyDelta({ upsert: [{ id, ...extra }] }).upsert[0];
const snapshot = (policy, records = []) => ({ header: policy, selectedRoles: records });
const selected = (id, value) => ({ id, role: value });
const errorCode = code => error => error?.name === 'ShiftError' && error.code === code;

test('policy delta preserves role defaults and complete definitions without mutating its input', () => {
  const input = { upsert: [{ id: 'Worker' }], remove: [] };
  const original = structuredClone(input);
  assert.deepEqual(normalizeRolePolicyDelta(input), {
    upsert: [{ id: 'Worker', title: 'Worker', criticality: 'normal',
      scope: 'project', resource: null, capacity: 1 }], remove: [],
  });
  assert.deepEqual(input, original);
  assert.deepEqual(normalizeRolePolicyDelta({}), { upsert: [], remove: [] });
});

test('policy definitions retain the signed Unicode, text, resource and positive-capacity bounds', () => {
  const id = '🌍'.repeat(100);
  const input = { id, title: 't'.repeat(500), description: 'd'.repeat(2000),
    instructions: 'i'.repeat(10000), criticality: 'critical', scope: 'resource',
    resource: 'a'.repeat(128), capacity: Number.MAX_SAFE_INTEGER };
  assert.deepEqual(normalizeRolePolicyDelta({ upsert: [input] }).upsert[0], input);
  for (const patch of [
    { id: id + 'x' }, { id: ' Worker' }, { title: 't'.repeat(501) },
    { description: 'd'.repeat(2001) }, { instructions: 'i'.repeat(10001) },
    { capacity: 0 }, { capacity: null }, { scope: 'project', resource: 'machine' },
    { resource: 'a'.repeat(129) }, { resource: 'machine-ø' }, { resource: '../machine' },
  ]) assert.throws(() => normalizeRolePolicyDelta({ upsert: [{ ...input, ...patch }] }));
});

test('one policy delta has at most 1000 distinct nonoverlapping affected role IDs', () => {
  const upsert = Array.from({ length: 600 }, (_, i) => ({ id: 'upsert-' + i }));
  const remove = Array.from({ length: 400 }, (_, i) => 'remove-' + i);
  assert.equal(normalizeRolePolicyDelta({ upsert, remove }).upsert.length, 600);
  assert.throws(() => normalizeRolePolicyDelta({ upsert, remove: [...remove, 'extra'] }),
    errorCode('INVALID_ROLE_POLICY'));
  assert.throws(() => normalizeRolePolicyDelta({ upsert: [{ id: 'Worker' }, { id: 'Worker' }] }));
  assert.throws(() => normalizeRolePolicyDelta({ remove: ['Worker', 'Worker'] }),
    errorCode('INVALID_ROLE_POLICY'));
  assert.throws(() => normalizeRolePolicyDelta({ upsert: [{ id: 'Worker' }], remove: ['Worker'] }),
    errorCode('INVALID_ROLE_POLICY'));
  assert.throws(() => normalizeRolePolicyDelta({ authority: true }),
    errorCode('INVALID_ROLE_POLICY'));
});

test('policy proposals and stored headers reject missing elements even at the exact list limits', t => {
  const dense = {
    remove: Array.from({ length: 1000 }, (_, i) => 'old-' + i),
    preparationClaimRoleIds: Array.from({ length: 256 }, (_, i) => 'role-' + i),
    coordinatorSessionUuids: Array.from({ length: 256 }, (_, i) =>
      'a0000000-0000-4000-8000-' + String(i).padStart(12, '0')),
  };
  const accepted = [];
  function check(label, normalize, code) {
    try { normalize(); accepted.push(label); }
    catch (error) { assert.ok(errorCode(code)(error), label + ': ' + error); }
  }
  for (const [field, values] of Object.entries(dense)) {
    const proposal = normalizeRolePolicyDelta({ [field]: values });
    assert.deepEqual(proposal[field], values);
    assert.notEqual(proposal[field], values);
    if (field !== 'remove') assert.deepEqual(normalizeRolePolicyHeader(header({ [field]: values }))[field], values);
    for (const index of [0, values.length / 2, values.length - 1]) {
      const sparse = values.slice();
      delete sparse[index];
      Object.freeze(sparse);
      const input = { [field]: sparse };
      check('delta ' + field + ':' + index, () => normalizeRolePolicyDelta(input), 'INVALID_ROLE_POLICY');
      if (field !== 'remove') check('header ' + field + ':' + index,
        () => normalizeRolePolicyHeader(header(input)), 'INVALID_ROLE_POLICY_SNAPSHOT');
      assert.equal(Object.hasOwn(sparse, index), false);
    }
  }
  t.diagnostic('Observed sparse policy lists accepted: ' + accepted.length + '/15');
  assert.deepEqual(accepted, []);
});

test('settings preserve explicit empty lists and normalize distinct existing grant domains', () => {
  assert.deepEqual(normalizeRolePolicyDelta({ coordinatorSessionUuids: [A.toUpperCase()],
    preparationClaimRoleIds: ['Unconfigured role'] }), {
    upsert: [], remove: [], coordinatorSessionUuids: [A], preparationClaimRoleIds: ['Unconfigured role'],
  });
  const prepared = Array.from({ length: 256 }, (_, i) => 'role-' + i);
  assert.equal(normalizeRolePolicyDelta({ preparationClaimRoleIds: prepared }).preparationClaimRoleIds.length, 256);
  assert.throws(() => normalizeRolePolicyDelta({ preparationClaimRoleIds: [...prepared, 'extra'] }),
    errorCode('INVALID_ROLE_POLICY'));
  assert.throws(() => normalizeRolePolicyDelta({ coordinatorSessionUuids: [A, A.toUpperCase()] }),
    errorCode('INVALID_ROLE_POLICY'));
  assert.throws(() => normalizeRolePolicyDelta({ coordinatorSessionUuids: Array(257).fill(A) }),
    errorCode('INVALID_ROLE_POLICY'));
  assert.throws(() => normalizeRolePolicyDelta({ preparationClaimRoleIds: ['Worker', 'Worker'] }),
    errorCode('INVALID_ROLE_POLICY'));
  assert.deepEqual(normalizeRolePolicyDelta({ coordinatorSessionUuids: [], preparationClaimRoleIds: [] }),
    { upsert: [], remove: [], coordinatorSessionUuids: [], preparationClaimRoleIds: [] });
});

test('unknown header and positively configured empty catalogue are distinct', () => {
  assert.equal(normalizeRolePolicyHeader(null), null);
  const empty = header({ revision: 1, roleCount: 0, coordinatorSessionUuids: [], preparationClaimRoleIds: [] });
  assert.deepEqual(normalizeRolePolicyHeader(empty), empty);
  for (const invalid of [undefined, {}, header({ revision: 0 }), header({ roleCount: -1 }),
    { revision: 1, roleCount: 0 }]) {
    assert.throws(() => normalizeRolePolicyHeader(invalid), errorCode('INVALID_ROLE_POLICY_SNAPSHOT'));
  }
});

test('observed policy revision is explicit, never zero or replaced by the current revision', () => {
  assert.equal(assertRolePolicyRevision(null, null), null);
  assert.deepEqual(assertRolePolicyRevision(header(), 3), header());
  for (const invalid of [undefined, 0, -1, 1.5]) {
    assert.throws(() => assertRolePolicyRevision(header(), invalid), errorCode('ROLE_POLICY_REVISION_REQUIRED'));
  }
  assert.throws(() => assertRolePolicyRevision(header(), 2), error => {
    assert.equal(error.code, 'ROLE_POLICY_REVISION_CONFLICT');
    assert.deepEqual(error.details, { expectedPolicyRevision: 2, actualPolicyRevision: 3 });
    return true;
  });
  assert.throws(() => assertRolePolicyRevision(header(), null), errorCode('ROLE_POLICY_REVISION_CONFLICT'));
  assert.throws(() => assertRolePolicyRevision(null, 3), errorCode('ROLE_POLICY_REVISION_CONFLICT'));
});

test('configuration requires explicit project approval and a current held configured role', () => {
  assert.doesNotThrow(() => assertRolePolicyUpdateAuthority(header(), ctx(3), authority()));
  for (const grant of [authority({ authorized: undefined }), authority({ authorized: false }),
    authority({ projectId: 'another-project' }), authority({ roleIds: [] }), authority({ role: null })]) {
    assert.throws(() => assertRolePolicyUpdateAuthority(header(), ctx(3), grant), errorCode('NOT_AUTHORIZED'));
  }
  assert.throws(() => assertRolePolicyUpdateAuthority(header(), ctx(3, B), authority()), errorCode('NOT_AUTHORIZED'));
  assert.doesNotThrow(() => assertRolePolicyUpdateAuthority(header({ coordinatorSessionUuids: [B] }), ctx(3),
    authority()), 'Historical UUID metadata cannot revoke an actual configured held role.');
  assert.throws(() => assertRolePolicyUpdateAuthority(header(), ctx(3),
    authority({ task: undefined, bootstrapCoordinatorSessionUuids: [A], initializationAuthorized: true })),
  errorCode('NOT_AUTHORIZED'));
  assert.throws(() => assertRolePolicyUpdateAuthority(header(), ctx(3), authority({ now: NOW + 10_000 })),
    errorCode('NOT_AUTHORIZED'));
});

test('the first policy requires a live held role instead of UUID or initialization flags', () => {
  assert.doesNotThrow(() => assertRolePolicyUpdateAuthority(null, ctx(null), authority()));
  for (const flags of [
    { bootstrapCoordinatorSessionUuids: [A] }, { initializationAuthorized: true },
    { bootstrapCoordinatorSessionUuids: [A], initializationAuthorized: true },
  ]) assert.throws(() => assertRolePolicyUpdateAuthority(null, ctx(null),
    authority({ ...flags, task: undefined })), errorCode('NOT_AUTHORIZED'));
  assert.throws(() => assertRolePolicyUpdateAuthority(null, ctx(null, B), authority()),
    errorCode('NOT_AUTHORIZED'));
});

test('proposed UUID metadata cannot authorize its own first configuration', () => {
  const proposal = { upsert: [{ id: AUTHORITY_ROLE }, { id: 'Worker' }], coordinatorSessionUuids: [B] };
  const before = snapshot(null, [selected(AUTHORITY_ROLE, null), selected('Worker', null)]);
  assert.throws(() => planRolePolicyUpdate(before,
    proposal, ctx(null, B), authority()), errorCode('NOT_AUTHORIZED'));
  const planned = planRolePolicyUpdate(before, proposal, ctx(null),
    authority({ bootstrapCoordinatorSessionUuids: [A] }));
  assert.equal(planned.header.revision, 1);
  assert.deepEqual(planned.header.coordinatorSessionUuids, [B]);
});

test('fresh empty initialization cannot publish a policy without a trusted authority role', () => {
  assert.throws(() => planRolePolicyUpdate(snapshot(null), {}, ctx(null),
    authority({ bootstrapCoordinatorSessionUuids: [A] })), errorCode('INVALID_ROLE_POLICY'));
});

test('selected-row delta changes the derived catalogue count without needing the full catalogue', () => {
  const before = snapshot(header({ roleCount: 10000 }), [
    selected('Worker', role()), selected('New', null),
    selected('Old', role('Old')), selected('Already absent', null),
  ]);
  const original = structuredClone(before);
  const planned = planRolePolicyUpdate(before, {
    upsert: [{ id: 'Worker', capacity: 2 }, { id: 'New', criticality: 'high' }],
    remove: ['Old', 'Already absent'],
  }, ctx(3), authority());
  assert.equal(planned.header.revision, 4);
  assert.equal(planned.header.roleCount, 10000);
  assert.deepEqual(planned.removedRoleIds, ['Old']);
  assert.deepEqual(planned.remove, ['Old', 'Already absent']);
  assert.deepEqual(planned.header.coordinatorSessionUuids, [A]);
  assert.deepEqual(planned.header.preparationClaimRoleIds, ['Worker']);
  assert.equal(planned.upsert[0].capacity, 2);
  assert.equal(planned.upsert[1].criticality, 'high');
  assert.deepEqual(before, original);
});

test('omitted settings preserve history while clearing UUID metadata does not revoke a held role', () => {
  const preserved = planRolePolicyUpdate(snapshot(header()), {}, ctx(3), authority());
  assert.deepEqual(preserved.header.coordinatorSessionUuids, [A]);
  assert.deepEqual(preserved.header.preparationClaimRoleIds, ['Worker']);
  const cleared = planRolePolicyUpdate(snapshot(header()), {
    coordinatorSessionUuids: [], preparationClaimRoleIds: [],
  }, ctx(3), authority());
  assert.deepEqual(cleared.header.coordinatorSessionUuids, []);
  assert.deepEqual(cleared.header.preparationClaimRoleIds, []);
  assert.doesNotThrow(() => planRolePolicyUpdate(snapshot(cleared.header), {}, ctx(4), authority()));
  assert.throws(() => planRolePolicyUpdate(snapshot(cleared.header), {}, ctx(4), authority({ task: undefined })),
    errorCode('NOT_AUTHORIZED'));
});

test('selected policy rows cannot silently turn unavailable coverage into absent records', () => {
  const input = { upsert: [{ id: 'Worker' }] };
  for (const selectedRoles of [
    [], [selected('Worker', undefined)], [selected('Other', null)],
    [selected('Worker', role('Other'))],
  ]) assert.throws(() => planRolePolicyUpdate(snapshot(header(), selectedRoles),
    input, ctx(3), authority()), errorCode('INVALID_ROLE_POLICY_SNAPSHOT'));
  assert.throws(() => planRolePolicyUpdate(snapshot(null, [selected('Worker', role())]),
    input, ctx(null), authority({ initializationAuthorized: true })), errorCode('INVALID_ROLE_POLICY_SNAPSHOT'));
});

test('fresh policy planning refuses an exhausted revision without changing observed state', () => {
  const before = snapshot(header({ revision: Number.MAX_SAFE_INTEGER }));
  const original = structuredClone(before);
  assert.throws(() => planRolePolicyUpdate(before, {}, ctx(Number.MAX_SAFE_INTEGER), authority()),
    errorCode('REVISION_EXHAUSTED'));
  assert.deepEqual(before, original);
});

test('roleless work remains available while unknown named-role policy is not unlimited', () => {
  assert.deepEqual(rolePolicyAdmission({ header: null, roleId: null }),
    { available: true, policyRevision: null, configured: false, coverage: 'not_applicable' });
  assert.deepEqual(rolePolicyAdmission({ header: null, roleId: 'Worker', role: null }), {
    available: false, policyRevision: null, configured: false, coverage: 'unknown', reason: 'ROLE_POLICY_UNKNOWN',
  });
});

test('known empty and nonempty catalogues both refuse absent named roles', () => {
  const empty = header({ roleCount: 0 });
  assert.equal(rolePolicyAdmission({ header: empty, roleId: 'Legacy named work', role: null }).available, false);
  assert.equal(rolePolicyAdmission({ header: empty, roleId: 'Legacy named work', role: null }).reason, 'ROLE_NOT_CONFIGURED');
  assert.deepEqual(rolePolicyAdmission({ header: header(), roleId: 'Missing', role: null }), {
    available: false, policyRevision: 3, configured: false, coverage: 'complete', reason: 'ROLE_NOT_CONFIGURED',
  });
  assert.throws(() => rolePolicyAdmission({ header: empty, roleId: 'Worker', role: role() }),
    errorCode('INVALID_ROLE_POLICY_SNAPSHOT'));
});

test('a same holder consumes no additional role seat while a new holder cannot take the final seat', () => {
  const base = { header: header(), roleId: 'Worker', role: role() };
  const same = rolePolicyAdmission({ ...base, occupancy: { complete: true, occupied: 1, holderPresent: true } });
  assert.equal(same.available, true);
  assert.equal(same.occupied, 1);
  assert.equal(same.availableSlots, 0);
  const fresh = rolePolicyAdmission({ ...base, occupancy: { complete: true, occupied: 1, holderPresent: false } });
  assert.equal(fresh.available, false);
  assert.equal(fresh.reason, 'ROLE_BUSY');
  assert.equal(fresh.overCapacity, false);
});

test('unknown occupancy never produces free seats or invented zero holders', () => {
  const result = rolePolicyAdmission({ header: header(), roleId: 'Worker', role: role(),
    occupancy: { complete: false } });
  assert.equal(result.available, false);
  assert.equal(result.coverage, 'unknown');
  assert.equal(result.availableSlots, null);
  assert.equal(result.reason, 'ROLE_OCCUPANCY_UNKNOWN');
  assert.equal(Object.hasOwn(result, 'occupied'), false);
  assert.throws(() => rolePolicyAdmission({ header: header(), roleId: 'Worker', role: role(),
    occupancy: { complete: true, occupied: -1, holderPresent: false } }), errorCode('INVALID_ROLE_POLICY_SNAPSHOT'));
});

test('capacity reduction preserves the observed holders and exposes over_capacity', () => {
  const before = snapshot(header(), [selected('Worker', role('Worker', { capacity: 3 }))]);
  const original = structuredClone(before);
  const planned = planRolePolicyUpdate(before, { upsert: [{ id: 'Worker', capacity: 1 }] }, ctx(3), authority());
  const occupancy = { complete: true, occupied: 2, holderPresent: true };
  const observed = structuredClone(occupancy);
  const result = rolePolicyAdmission({ header: planned.header, roleId: 'Worker',
    role: planned.upsert[0], occupancy });
  assert.equal(result.overCapacity, true);
  assert.equal(result.occupied, 2);
  assert.equal(result.capacity, 1);
  assert.equal(result.availableSlots, 0);
  assert.equal(result.available, false);
  assert.deepEqual(occupancy, observed);
  assert.deepEqual(before, original);
});

test('resource-scoped admission uses the effective role scope rather than just its capacity', () => {
  const scoped = role('Worker', { scope: 'resource', resource: 'machine-one' });
  const base = { header: header(), roleId: 'Worker', role: scoped,
    occupancy: { complete: true, occupied: 0, holderPresent: false } };
  assert.equal(rolePolicyAdmission({ ...base, resourceId: 'machine-one' }).available, true);
  const wrong = rolePolicyAdmission({ ...base, resourceId: 'machine-two' });
  assert.equal(wrong.available, false);
  assert.equal(wrong.reason, 'ROLE_RESOURCE_MISMATCH');
});
