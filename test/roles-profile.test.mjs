import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadProject, validateRoleProfile } from '../src/profile-composition.mjs';

const coordinator = '11111111-2222-4333-a444-555555555555';
function fixture(t, override = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-role-profile-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  fs.writeFileSync(path.join(root, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, projectId: 'role-profile-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite' }, artifactRoots: ['.'], ...override,
  }));
  return root;
}
test('legacy profiles default to no configured roles and no coordinator authority', t => {
  const profile = loadProject(fixture(t), { });
  assert.deepEqual(profile.roles, []);
  assert.deepEqual(profile.policy.coordinatorSessionUuids, []);
  assert.deepEqual(profile.policy.preparationClaimRoleIds, []);
});
test('role profile normalization preserves unrelated project policies without editing disk', t => {
  const root = fixture(t, { roles: [{ id: 'release', criticality: 'critical' }],
    policy: { allowExpiredAssignmentTakeover: true, coordinatorSessionUuids: [coordinator.toUpperCase()], preparationClaimRoleIds: ['release'] } });
  const file = path.join(root, '.nomera-shift', 'profile.json'), before = fs.readFileSync(file);
  const loaded = loadProject(root, { });
  assert.equal(loaded.roles[0].capacity, 1);
  assert.equal(loaded.roles[0].criticality, 'critical');
  assert.equal(loaded.policy.allowExpiredAssignmentTakeover, true);
  assert.deepEqual(loaded.policy.coordinatorSessionUuids, [coordinator]);
  assert.deepEqual(loaded.policy.preparationClaimRoleIds, ['release']);
  assert.deepEqual(fs.readFileSync(file), before);
});
test('malformed coordinator authority fails closed', () => {
  for (const coordinatorSessionUuids of [null, 'all', ['*'], [coordinator, coordinator.toUpperCase()]]) {
    assert.throws(() => validateRoleProfile({ policy: { coordinatorSessionUuids } }), { code: 'INVALID_ROLE_POLICY' });
  }
});
test('invalid role registry is rejected before use while diagnostic loading remains possible', t => {
  const root = fixture(t, { roles: [{ id: 'release', capacity: 0 }] });
  assert.throws(() => loadProject(root, { }), { code: 'INVALID_ROLE_REGISTRY' });
  assert.equal(loadProject(root, { validateCapabilityProfiles: false }).roles[0].capacity, 0);
});

test('role-policy authority IDs require explicit project configuration', t => {
  const unconfigured = loadProject(fixture(t), { resolveTaskHelper: false });
  assert.deepEqual(unconfigured.policy.rolePolicyAuthorityRoleIds, []);
  for (const rolePolicyAuthorityRoleIds of [[], ['project-maintainer'],
    Array.from({ length: 256 }, (_, index) => 'admin-' + index)]) {
    const root = fixture(t, { policy: { rolePolicyAuthorityRoleIds } });
    const file = path.join(root, '.nomera-shift', 'profile.json'), before = fs.readFileSync(file);
    const loaded = loadProject(root, { resolveTaskHelper: false });
    assert.deepEqual(loaded.policy.rolePolicyAuthorityRoleIds, rolePolicyAuthorityRoleIds);
    assert.deepEqual(fs.readFileSync(file), before);
  }
});
test('malformed project role-policy authority IDs are refused', () => {
  for (const rolePolicyAuthorityRoleIds of [null, 'project-maintainer', {},
    [null], [''], [' admin'], ['x'.repeat(201)], ['admin', 'admin'],
    Array.from({ length: 257 }, (_, index) => 'admin-' + index)]) {
    assert.throws(() => validateRoleProfile({ policy: { rolePolicyAuthorityRoleIds } }),
      { code: 'INVALID_ROLE_POLICY' });
  }
});
