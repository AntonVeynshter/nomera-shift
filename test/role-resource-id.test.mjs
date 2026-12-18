import test from 'node:test';
import assert from 'node:assert/strict';
import { validateRoleProfile } from '../src/profile-composition.mjs';

function profile(resource) {
  return { roles: [{ id: 'mac-worker', scope: 'resource', resource }] };
}

for (const [name, resource] of [
  ['embedded space', 'mac desk'],
  ['129 characters', 'a'.repeat(129)],
]) {
  test(`role profile rejects a resource ID with ${name}`, () => {
    assert.throws(() => validateRoleProfile(profile(resource)), error =>
      error.code === 'INVALID_ROLE_REGISTRY'
      && error.details.field === 'roles[0].resource');
  });
}

for (const [name, resource] of [
  ['128 characters', 'a'.repeat(128)],
  ['portable punctuation', 'mac:desk-01.arm_64'],
]) {
  test(`role profile preserves a resource ID with ${name}`, () => {
    const loaded = validateRoleProfile(profile(resource));
    assert.equal(loaded.roles[0].resource, resource);
    assert.equal(loaded.roles[0].scope, 'resource');
  });
}
