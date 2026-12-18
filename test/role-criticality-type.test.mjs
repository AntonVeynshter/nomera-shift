import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RoleError, validateRoleRegistry } from '../src/roles.mjs';
import { loadProject } from '../src/profile-composition.mjs';

const levels = ['critical', 'high', 'normal', 'low'];
const invalidCriticality = error => error instanceof RoleError
  && error.code === 'INVALID_ROLE_REGISTRY'
  && error.details.field === 'roles[0].criticality';

test('criticality accepts enum strings without coercing arrays or objects', () => {
  for (const criticality of levels) {
    assert.equal(validateRoleRegistry([{ id: 'release', criticality }])[0].criticality, criticality);
    assert.throws(() => validateRoleRegistry([{ id: 'release', criticality: [criticality] }]), invalidCriticality);
  }
  assert.equal(validateRoleRegistry([{ id: 'release' }])[0].criticality, 'normal');
  let coerced = false;
  const object = { [Symbol.toPrimitive]() { coerced = true; return 'critical'; } };
  for (const criticality of [object, Object.create(null), { toString: 'critical' }]) {
    assert.throws(() => validateRoleRegistry([{ id: 'release', criticality }]), invalidCriticality);
  }
  assert.equal(coerced, false, 'validation must not invoke a non-string value');
});

test('JSON array criticality is rejected before use and retained for diagnostics', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-role-criticality-type-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, '.nomera-shift');
  fs.mkdirSync(directory);
  const file = path.join(directory, 'profile.json');
  const profile = {
    schemaVersion: 1, projectId: 'criticality-type-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite' }, artifactRoots: ['.'],
    roles: [{ id: 'release', criticality: ['critical'] }],
  };
  const before = Buffer.from(JSON.stringify(profile));
  fs.writeFileSync(file, before);
  assert.throws(() => loadProject(root, { }), invalidCriticality);
  assert.deepEqual(loadProject(root, {
    validateCapabilityProfiles: false,
  }).roles[0].criticality, ['critical']);
  assert.deepEqual(fs.readFileSync(file), before, 'failed validation must not rewrite the profile');
});
