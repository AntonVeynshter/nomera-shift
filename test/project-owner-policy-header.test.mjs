import assert from 'node:assert/strict';
import test from 'node:test';
import { generateKeyPairSync } from 'node:crypto';
import { canonicalJson } from '../src/canonical-json.mjs';
import {
  normalizeRolePolicyHeader,
  assertRolePolicyRevision,
  planRolePolicyDelta,
  planRolePolicyUpdate,
  rolePolicyAdmission,
} from '../src/role-policy.mjs';

// Author source only. These tests neither enroll an owner nor verify signatures.
// The runtime fixture exports only a fresh ephemeral Ed25519 public key.
const PUBLIC_KEY = generateKeyPairSync('ed25519').publicKey
  .export({ format: 'der', type: 'spki' }).toString('base64url');
const PROJECT = 'owner-header-author-fixture';
const OWNER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FORMER_OWNER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const WORKER = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const GRANTEE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const COORDINATOR = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const NOW = 1700000000000;
const clone = value => JSON.parse(JSON.stringify(value));

function role(id, capacity = 1) {
  return { id, title: id, criticality: 'normal', scope: 'project', resource: null, capacity };
}

function grant(grantId, status, {
  ownerId = OWNER, ownerBindingRevision = 4,
  notBeforeMs = NOW - 1000, expiresAtMs = NOW + 1000,
} = {}) {
  return {
    projectId: PROJECT, grantId, revision: 2, status,
    proof: {
      payload: {
        domain: 'shift.project-owner', version: 1, kind: 'grant',
        notBeforeMs, expiresAtMs, projectId: PROJECT, ownerId, ownerBindingRevision,
        grantId, granteeId: GRANTEE,
        operations: [{
          projectId: PROJECT,
          actor: { sessionUuid: GRANTEE, name: 'Synthetic grantee', role: null },
          requestId: 'request:' + grantId,
          operation: 'role_policy_update', expectedPolicyRevision: 7,
          operands: { remove: ['retained.worker'] },
        }],
      },
      // Shape-valid synthetic bytes: normalization makes no signature claim.
      signature: Buffer.alloc(64, 9).toString('base64url'),
    },
  };
}

function ownerState(status = 'active') {
  return {
    version: 1,
    binding: { projectId: PROJECT, ownerId: OWNER, publicKey: PUBLIC_KEY, revision: 4, status },
    grants: [
      grant('grant-active', 'active'),
      grant('grant-revoked', 'revoked'),
      grant('grant-historical', 'active', {
        ownerId: FORMER_OWNER, ownerBindingRevision: 1, notBeforeMs: 0, expiresAtMs: 1,
      }),
      grant('grant-future', 'active', { notBeforeMs: NOW + 10000, expiresAtMs: NOW + 20000 }),
    ],
  };
}

function legacyHeader() {
  return {
    revision: 7, roleCount: 5,
    coordinatorSessionUuids: [COORDINATOR],
    preparationClaimRoleIds: ['build.worker'],
  };
}

function ownerHeader(owner = ownerState()) {
  return { ...legacyHeader(), projectOwner: owner };
}

function context() {
  return {
    projectId: PROJECT, expectedPolicyRevision: 7,
    actor: { sessionUuid: WORKER, name: 'Synthetic worker', role: 'policy.admin' },
  };
}

function heldAuthority() {
  return {
    projectId: PROJECT, authorized: true, roleIds: ['policy.admin'], now: NOW,
    role: role('policy.admin'),
    task: {
      id: 'held-policy-task', projectId: PROJECT, revision: 3, state: 'in_progress',
      role: 'policy.admin', resource: null, assignmentGeneration: 2,
      assignment: {
        id: 'held-policy-assignment', generation: 2,
        holder: { sessionUuid: WORKER, name: 'Synthetic worker' },
        claimedAt: new Date(NOW - 1000).toISOString(),
        expiresAt: new Date(NOW + 1000).toISOString(),
      },
    },
  };
}

function assertDetachedFrozen(actual, original) {
  if (original === null || typeof original !== 'object') return;
  assert.notStrictEqual(actual, original);
  assert.equal(Object.isFrozen(actual), true);
  for (const key of Object.keys(original)) assertDetachedFrozen(actual[key], original[key]);
}

function assertOwnerRetained(actualHeader, originalHeader) {
  const present = Object.hasOwn(originalHeader, 'projectOwner');
  assert.equal(Object.hasOwn(actualHeader, 'projectOwner'), present);
  if (present) {
    assert.deepEqual(actualHeader.projectOwner, originalHeader.projectOwner);
    assertDetachedFrozen(actualHeader.projectOwner, originalHeader.projectOwner);
  }
}

test('legacy header normalization keeps canonical owner absence', () => {
  const original = legacyHeader();
  const bytes = canonicalJson(original);
  const actual = normalizeRolePolicyHeader(original);
  assert.equal(canonicalJson(actual), bytes);
  assert.equal(canonicalJson(original), bytes);
  assert.equal(Object.hasOwn(actual, 'projectOwner'), false);
  assert.notStrictEqual(actual, original);
  assert.notStrictEqual(actual.coordinatorSessionUuids, original.coordinatorSessionUuids);
  assert.notStrictEqual(actual.preparationClaimRoleIds, original.preparationClaimRoleIds);
  assert.equal(normalizeRolePolicyHeader(null), null);
});

test('explicit null owner metadata stays explicit with selected-project context', () => {
  const original = ownerHeader(null);
  const actual = normalizeRolePolicyHeader(original, { projectId: PROJECT });
  assert.equal(Object.hasOwn(actual, 'projectOwner'), true);
  assert.equal(actual.projectOwner, null);
  assert.equal(canonicalJson(actual), canonicalJson(original));
});

test('header reads retain active revoked historical and future owner data deeply detached', () => {
  for (const status of ['active', 'revoked']) {
    const original = ownerHeader(ownerState(status));
    const before = clone(original);
    const actual = normalizeRolePolicyHeader(original, { projectId: PROJECT });
    assertOwnerRetained(actual, original);
    assert.deepEqual(original, before);
    assert.deepEqual(actual.projectOwner.grants.map(item => [item.grantId, item.status]), [
      ['grant-active', 'active'], ['grant-revoked', 'revoked'],
      ['grant-historical', 'active'], ['grant-future', 'active'],
    ]);
    assert.equal(actual.projectOwner.grants[2].proof.payload.ownerId, FORMER_OWNER);
    assert.equal(actual.projectOwner.grants[2].proof.payload.ownerBindingRevision, 1);
    original.projectOwner.binding.revision = 99;
    original.projectOwner.grants[0].proof.payload.operations[0].operands.remove.push('changed.worker');
    assert.deepEqual(actual.projectOwner, before.projectOwner);
    assert.throws(() => {
      actual.projectOwner.grants[0].proof.payload.operations[0].operands.remove.push('forbidden.worker');
    }, TypeError);
  }
});

test('owner-bearing headers require context and reject a different selected project', () => {
  for (const original of [ownerHeader(null), ownerHeader()]) {
    assert.throws(() => normalizeRolePolicyHeader(original), { code: 'PROJECT_OWNER_STATE_INVALID' });
    assert.throws(() => normalizeRolePolicyHeader(original, {}), { code: 'PROJECT_OWNER_STATE_INVALID' });
    assert.throws(() => normalizeRolePolicyHeader(original, { projectId: '' }),
      { code: 'PROJECT_OWNER_STATE_INVALID' });
  }
  assert.throws(() => normalizeRolePolicyHeader(ownerHeader(), { projectId: 'another-project' }),
    { code: 'PROJECT_OWNER_STATE_INVALID' });
});

test('header consumers refuse malformed durable owner metadata', () => {
  const original = ownerHeader();
  original.projectOwner.binding.status = 'unrecognized';
  const before = canonicalJson(original);
  const snapshot = { header: original, selectedRoles: [] };
  const calls = [
    () => normalizeRolePolicyHeader(original, { projectId: PROJECT }),
    () => assertRolePolicyRevision(original, 7, { projectId: PROJECT }),
    () => rolePolicyAdmission({ projectId: PROJECT, header: original, roleId: null }),
    () => planRolePolicyDelta(snapshot, {}, context()),
  ];
  for (const call of calls) assert.throws(call, { code: 'PROJECT_OWNER_STATE_INVALID' });
  assert.equal(canonicalJson(original), before);
});

test('revision assertion forwards its third selected-project argument and retains conflicts', () => {
  const original = ownerHeader();
  const actual = assertRolePolicyRevision(original, 7, { projectId: PROJECT });
  assertOwnerRetained(actual, original);
  assert.throws(() => assertRolePolicyRevision(original, 7),
    { code: 'PROJECT_OWNER_STATE_INVALID' });
  assert.throws(() => assertRolePolicyRevision(original, 7, { projectId: 'another-project' }),
    { code: 'PROJECT_OWNER_STATE_INVALID' });
  assert.throws(() => assertRolePolicyRevision(original, 6, { projectId: PROJECT }), {
    code: 'ROLE_POLICY_REVISION_CONFLICT',
    details: { expectedPolicyRevision: 6, actualPolicyRevision: 7 },
  });
  assert.equal(assertRolePolicyRevision(null, null, { projectId: PROJECT }), null);
});

test('admission validates owner project before its unnamed-role shortcut', () => {
  const header = ownerHeader();
  const before = canonicalJson(header);
  assert.deepEqual(rolePolicyAdmission({ projectId: PROJECT, header, roleId: null }), {
    available: true, policyRevision: 7, configured: false, coverage: 'not_applicable',
  });
  assert.throws(() => rolePolicyAdmission({ header, roleId: null }),
    { code: 'PROJECT_OWNER_STATE_INVALID' });
  assert.throws(() => rolePolicyAdmission({ projectId: 'another-project', header, roleId: null }),
    { code: 'PROJECT_OWNER_STATE_INVALID' });
  assert.equal(canonicalJson(header), before);
});

test('ordinary named admission retains its capacity result with owner metadata present', () => {
  const input = {
    projectId: PROJECT, header: ownerHeader(), roleId: 'build.worker',
    role: role('build.worker', 2),
    occupancy: { complete: true, occupied: 1, holderPresent: false },
  };
  const before = canonicalJson(input);
  assert.deepEqual(rolePolicyAdmission(input), {
    policyRevision: 7, configured: true, roleId: 'build.worker', capacity: 2,
    available: true, coverage: 'complete', occupied: 1, availableSlots: 1, overCapacity: false,
  });
  assert.deepEqual(rolePolicyAdmission(input), rolePolicyAdmission({ ...input, header: legacyHeader() }));
  assert.equal(canonicalJson(input), before);
});

test('pure data planning preserves absence null and both owner statuses through revision plus one', () => {
  for (const header of [
    legacyHeader(), ownerHeader(null), ownerHeader(), ownerHeader(ownerState('revoked')),
  ]) {
    const snapshot = { header, selectedRoles: [] };
    const before = canonicalJson(snapshot);
    // No actor or authority is supplied: this entry point plans data only.
    const actual = planRolePolicyDelta(snapshot, {}, {
      projectId: PROJECT, expectedPolicyRevision: 7,
    });
    assert.equal(actual.header.revision, 8);
    assert.equal(actual.header.roleCount, 5);
    assert.deepEqual(actual.header.coordinatorSessionUuids, header.coordinatorSessionUuids);
    assert.deepEqual(actual.header.preparationClaimRoleIds, header.preparationClaimRoleIds);
    assert.notStrictEqual(actual.header.coordinatorSessionUuids, header.coordinatorSessionUuids);
    assert.notStrictEqual(actual.header.preparationClaimRoleIds, header.preparationClaimRoleIds);
    assertOwnerRetained(actual.header, header);
    assert.deepEqual(actual.upsert, []);
    assert.deepEqual(actual.remove, []);
    assert.deepEqual(actual.removedRoleIds, []);
    assert.deepEqual(actual.affectedRoleIds, []);
    assert.equal(canonicalJson(snapshot), before);
  }
});

test('pure delta keeps added replaced removed and absent-row accounting with owner state', () => {
  const header = ownerHeader();
  const snapshot = {
    header,
    selectedRoles: [
      { id: 'retired.worker', role: role('retired.worker') },
      { id: 'new.worker.a', role: null },
      { id: 'changed.worker', role: role('changed.worker') },
      { id: 'absent.worker', role: null },
      { id: 'new.worker.b', role: null },
    ],
  };
  const input = {
    upsert: [role('changed.worker', 3), role('new.worker.a'), role('new.worker.b')],
    remove: ['retired.worker', 'absent.worker'],
    coordinatorSessionUuids: [WORKER.toUpperCase()],
    preparationClaimRoleIds: ['new.worker.a'],
  };
  const before = canonicalJson({ snapshot, input });
  const actual = planRolePolicyDelta(snapshot, input, context());
  assert.equal(actual.header.revision, 8);
  assert.equal(actual.header.roleCount, 6);
  assert.deepEqual(actual.upsert, input.upsert);
  assert.deepEqual(actual.remove, ['retired.worker', 'absent.worker']);
  assert.deepEqual(actual.removedRoleIds, ['retired.worker']);
  assert.deepEqual(actual.affectedRoleIds, [
    'changed.worker', 'new.worker.a', 'new.worker.b', 'retired.worker', 'absent.worker',
  ]);
  assert.deepEqual(actual.header.coordinatorSessionUuids, [WORKER]);
  assert.deepEqual(actual.header.preparationClaimRoleIds, ['new.worker.a']);
  assertOwnerRetained(actual.header, header);
  assert.equal(canonicalJson({ snapshot, input }), before);
  input.upsert[0].capacity = 99;
  input.remove.push('later.worker');
  input.preparationClaimRoleIds.push('later.worker');
  assert.equal(actual.upsert[0].capacity, 3);
  assert.deepEqual(actual.remove, ['retired.worker', 'absent.worker']);
  assert.deepEqual(actual.header.preparationClaimRoleIds, ['new.worker.a']);
});

test('first pure catalogue plan retains null-header revision and count behavior without inventing owner', () => {
  const actual = planRolePolicyDelta({
    header: null, selectedRoles: [{ id: 'first.worker', role: null }],
  }, { upsert: [role('first.worker')] }, { projectId: PROJECT, expectedPolicyRevision: null });
  assert.deepEqual(actual.header, {
    revision: 1, roleCount: 1, coordinatorSessionUuids: [], preparationClaimRoleIds: [],
  });
  assert.equal(Object.hasOwn(actual.header, 'projectOwner'), false);
  assert.deepEqual(actual.affectedRoleIds, ['first.worker']);
  assert.deepEqual(actual.removedRoleIds, []);
});

test('pure delta retains complete-row coverage observed-revision and exhaustion guards', () => {
  const snapshot = { header: ownerHeader(), selectedRoles: [] };
  assert.throws(() => planRolePolicyDelta(snapshot, { remove: ['missing.snapshot.row'] }, context()),
    { code: 'INVALID_ROLE_POLICY_SNAPSHOT' });
  assert.throws(() => planRolePolicyDelta(snapshot, {}, { ...context(), expectedPolicyRevision: 6 }),
    { code: 'ROLE_POLICY_REVISION_CONFLICT' });
  const exhausted = { ...snapshot, header: { ...snapshot.header, revision: Number.MAX_SAFE_INTEGER } };
  assert.throws(() => planRolePolicyDelta(exhausted, {}, {
    ...context(), expectedPolicyRevision: Number.MAX_SAFE_INTEGER,
  }), { code: 'REVISION_EXHAUSTED' });
});

test('regular worker deltas cannot inject replace or erase owner metadata', () => {
  for (const header of [legacyHeader(), ownerHeader(null), ownerHeader()]) {
    const snapshot = { header, selectedRoles: [] };
    const before = canonicalJson(snapshot);
    for (const value of [ownerState(), null, undefined]) {
      assert.throws(() => planRolePolicyDelta(snapshot, { projectOwner: value }, context()),
        { code: 'INVALID_ROLE_POLICY' });
    }
    assert.equal(canonicalJson(snapshot), before);
  }
});

test('worker upsert cannot create a project.owner authority role', () => {
  const snapshot = {
    header: ownerHeader(), selectedRoles: [{ id: 'project.owner', role: null }],
  };
  assert.throws(() => planRolePolicyDelta(snapshot, { upsert: [role('project.owner')] }, context()),
    { code: 'PROJECT_OWNER_NOT_WORKER_ROLE' });
});

test('retiring an old owner-named catalogue row preserves the trusted owner metadata', () => {
  const header = ownerHeader();
  const actual = planRolePolicyDelta({
    header, selectedRoles: [{ id: 'project.owner', role: role('project.owner') }],
  }, { remove: ['project.owner'] }, context());
  assert.equal(actual.header.revision, 8);
  assert.equal(actual.header.roleCount, 4);
  assert.deepEqual(actual.removedRoleIds, ['project.owner']);
  assertOwnerRetained(actual.header, header);
});

test('a retained owner-named row cannot replace future ordinary worker authority', () => {
  for (const original of [
    legacyHeader(), ownerHeader(null), ownerHeader(), ownerHeader(ownerState('revoked')),
  ]) {
    const admin = role('policy.admin'), owner = role('project.owner');
    const header = { ...original, roleCount: 2 };
    const snapshot = { header, selectedRoles: [{ id: admin.id, role: admin }] };
    const authority = {
      ...heldAuthority(), roleIds: [admin.id, owner.id], roles: [admin, owner],
    };
    const input = { remove: [admin.id] };
    const before = canonicalJson({ snapshot, authority, input });
    assert.equal(rolePolicyAdmission({
      projectId: PROJECT, header, roleId: owner.id, role: owner,
      occupancy: { complete: true, occupied: 0, holderPresent: false },
    }).reason, 'PROJECT_OWNER_NOT_WORKER_ROLE');
    assert.throws(() => planRolePolicyUpdate(snapshot, input, context(), authority),
      { code: 'INVALID_ROLE_POLICY' });
    assert.equal(canonicalJson({ snapshot, authority, input }), before);

    const backup = role('policy.backup');
    const withBackup = { ...snapshot, header: { ...header, roleCount: 3 } };
    const replacement = planRolePolicyUpdate(withBackup, input, context(), {
      ...authority, roleIds: [...authority.roleIds, backup.id],
      roles: [...authority.roles, backup],
    });
    assert.equal(replacement.header.roleCount, 2);
    assertOwnerRetained(replacement.header, withBackup.header);
  }
});

test('existing update entry keeps its live worker authority and preserves owner data', () => {
  for (const header of [
    legacyHeader(), ownerHeader(null), ownerHeader(), ownerHeader(ownerState('revoked')),
  ]) {
    const snapshot = {
      header, selectedRoles: [{ id: 'build.worker', role: role('build.worker') }],
    };
    const input = { upsert: [role('build.worker', 2)] };
    const bound = context();
    const authority = { ...heldAuthority(), roles: [role('policy.admin')] };
    const before = canonicalJson({ snapshot, input, bound, authority });
    const actual = planRolePolicyUpdate(snapshot, input, bound, authority);
    assert.equal(actual.header.revision, 8);
    assert.equal(actual.header.roleCount, 5);
    assertOwnerRetained(actual.header, header);
    assert.deepEqual(actual.upsert, [role('build.worker', 2)]);
    assert.deepEqual(actual.affectedRoleIds, ['build.worker']);
    assert.deepEqual(actual.removedRoleIds, []);
    assert.equal(canonicalJson({ snapshot, input, bound, authority }), before);
  }
});

test('existing update entry refuses fabricated owner markers and absent or expired worker custody', () => {
  const snapshot = { header: ownerHeader(), selectedRoles: [] };
  const marker = {
    projectId: PROJECT, authorized: true, authorityKind: 'project_owner', ownerId: OWNER,
  };
  const ownerRole = heldAuthority();
  ownerRole.roleIds = ['project.owner'];
  ownerRole.role = role('project.owner');
  ownerRole.task.role = 'project.owner';
  const unassigned = heldAuthority();
  unassigned.task.assignment = null;
  const expired = heldAuthority();
  expired.task.assignment.expiresAt = new Date(NOW).toISOString();
  const staleGeneration = heldAuthority();
  staleGeneration.task.assignmentGeneration = 1;
  for (const authority of [undefined, marker, ownerRole, unassigned, expired, staleGeneration]) {
    assert.throws(() => planRolePolicyUpdate(snapshot, {}, context(), authority),
      { code: 'NOT_AUTHORIZED' });
  }
  assert.throws(() => planRolePolicyUpdate(snapshot, {}, {
    ...context(), actor: { sessionUuid: OWNER, name: 'Synthetic owner label', role: 'project.owner' },
  }, marker), { code: 'NOT_AUTHORIZED' });
});
