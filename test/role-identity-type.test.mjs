import test from 'node:test';
import assert from 'node:assert/strict';
import { RoleError, summarizeRoles, recommendRoleTask } from '../src/roles.mjs';

const sessionUuid = '11111111-2222-4333-a444-555555555555';
const now = Date.parse('2026-12-06T23:00:00.000Z');
const role = { id: 'release' };
const task = value => ({
  id: 'release-task', role: 'release', state: 'in_progress', priority: 1,
  createdAt: '2026-12-06T22:00:00.000Z', resource: null, blocker: null,
  assignment: { id: 'assignment-1', holder: { sessionUuid: value, name: 'Test agent' },
    expiresAt: '2026-12-06T23:10:00.000Z' },
});

test('malformed holder UUID values remain unknown without aborting role coverage', () => {
  let coerced = false;
  const object = { [Symbol.toPrimitive]() { coerced = true; return sessionUuid; } };
  for (const value of [[sessionUuid], { toString: sessionUuid }, Object.create(null), object]) {
    const [row] = summarizeRoles([task(value)], [role], { now });
    assert.equal(row.status, 'unknown');
    assert.equal(row.unknownAssignments, 1);
    assert.equal(row.availableSlots, null);
    assert.deepEqual(row.holders, []);
  }
  assert.equal(coerced, false, 'snapshot inspection must not invoke UUID coercion');
  const [valid] = summarizeRoles([task(sessionUuid.toUpperCase())], [role], {
    now, actor: { sessionUuid },
  });
  assert.equal(valid.status, 'covered');
  assert.equal(valid.holders[0].sessionUuid, sessionUuid);
  assert.deepEqual(valid.ownTaskIds, ['release-task']);
});

test('malformed actor UUID values use the public input error before recommendation', () => {
  let coerced = false;
  const object = { [Symbol.toPrimitive]() { coerced = true; return sessionUuid; } };
  for (const value of [[sessionUuid], { toString: sessionUuid }, Object.create(null), object]) {
    const options = { now, actor: { sessionUuid: value } };
    for (const call of [
      () => summarizeRoles([task(sessionUuid)], [role], options),
      () => recommendRoleTask([task(sessionUuid)], [role], options),
    ]) {
      assert.throws(call, error => error instanceof RoleError
        && error.code === 'INVALID_ROLE_INPUT' && error.details.field === 'actor');
    }
  }
  assert.equal(coerced, false, 'invalid actor identity must not be coerced');
});
