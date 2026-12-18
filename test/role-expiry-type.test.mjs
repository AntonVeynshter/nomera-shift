import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeRoles, recommendRoleTask } from '../src/roles.mjs';

const sessionUuid = '11111111-2222-4333-a444-555555555555';
const now = Date.parse('2026-12-06T23:00:00.000Z');
const future = '2026-12-06T23:10:00.000Z';
const registry = [{ id: 'release', criticality: 'critical' }, { id: 'independent' }];
const assigned = expiresAt => ({
  id: 'held-task', role: 'release', state: 'in_progress', priority: 1,
  createdAt: '2026-12-06T22:00:00.000Z', resource: null, blocker: null,
  assignment: { id: 'assignment-1', holder: { sessionUuid }, expiresAt },
});
const free = {
  id: 'free-task', role: 'independent', state: 'open', priority: 2,
  createdAt: '2026-12-06T22:00:00.000Z', resource: null, blocker: null, assignment: null,
};

test('non-string lease expiry cannot create own continuation or suppress independent work', () => {
  const task = assigned(JSON.parse(JSON.stringify([future])));
  const [row] = summarizeRoles([task], registry, { now, actor: { sessionUuid } });
  assert.equal(row.status, 'unknown');
  assert.equal(row.unknownAssignments, 1);
  assert.equal(row.availableSlots, null);
  assert.deepEqual(row.holders, []);
  const selected = recommendRoleTask([task, free], registry, {
    now, actor: { sessionUuid }, candidates: [{ roleId: free.role, task: free }],
  });
  assert.equal(selected.action, 'claim');
  assert.equal(selected.task.id, free.id);
});

test('malformed expiry objects stay unknown without coercion; valid string leases remain usable', () => {
  let coerced = false;
  const object = { [Symbol.toPrimitive]() { coerced = true; return future; } };
  for (const value of [JSON.parse('{"toString":0}'), Object.create(null), object]) {
    const [row] = summarizeRoles([assigned(value)], registry, { now });
    assert.equal(row.status, 'unknown');
    assert.equal(row.unknownAssignments, 1);
    assert.equal(row.availableSlots, null);
  }
  assert.equal(coerced, false, 'snapshot inspection must not invoke expiry coercion');
  const [live] = summarizeRoles([assigned(future)], registry, { now, actor: { sessionUuid } });
  assert.equal(live.status, 'covered');
  assert.deepEqual(live.ownTaskIds, ['held-task']);
  const [expired] = summarizeRoles([assigned('2026-12-06T22:59:00.000Z')], registry, { now });
  assert.equal(expired.expiredAssignments, 1);
  assert.deepEqual(expired.holders, []);
});
