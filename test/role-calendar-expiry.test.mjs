import test from 'node:test';
import assert from 'node:assert/strict';
import { assignmentState, assignmentConfirmationTimes, summarizeRoles, recommendRoleTask } from '../src/roles.mjs';
import { assertRolePolicyUpdateAuthority } from '../src/role-policy.mjs';

const actor = { sessionUuid: '11111111-2222-4333-a444-555555555555', name: 'Calendar holder' };
const registry = [{ id: 'release', criticality: 'critical' }, { id: 'independent' }];
const projectId = 'calendar-expiry';
const held = expiresAt => ({
  id: 'held-task', projectId, revision: 2, role: 'release', state: 'in_progress', priority: 1,
  createdAt: '2026-02-27T12:00:00.000Z', resource: null, blocker: null, run: null,
  assignmentGeneration: 1,
  assignment: { id: 'held-assignment', generation: 1, holder: actor, expiresAt },
});
const free = {
  id: 'free-task', revision: 1, role: 'independent', state: 'open', priority: 2,
  createdAt: '2026-02-27T12:00:00.000Z', resource: null, blocker: null, assignment: null,
  assignmentGeneration: 0,
};

test('impossible calendar expiry is neither live nor expired and cannot hide independent work', () => {
  for (const expiresAt of [
    '2026-02-29T12:00:00.000Z', '2026-02-31T12:00:00.000Z',
    '2026-02-31T12:00:00+02:30', '2026-04-31T12:00:00.000Z',
    '+010000-02-31T12:00:00.000Z', '2026-2-31',
    'Tue, 31 Feb 2026 12:00:00 GMT', 'Sun, 29 Feb 2026 12:00:00 GMT',
    'Sun,29Feb2026', 'Sun, 29 February 2026 12:00:00 GMT',
    'Sun, 29-Feb-2026 12:00:00 GMT', 'Sun Feb 29 2026 12:00:00 GMT',
    'Feb 31,2026', '02/29/2026 12:00:00 GMT', '2026/02/29 12:00:00 GMT',
    'Thu, 29 Feb 1900 12:00:00 GMT', 'Feb 29,1900 12:00:00 GMT',
    '02/29/1900 12:00:00 GMT', '1900/02/29 12:00:00 GMT',
    '02/29/25 12:00:00 GMT', '04/31/25 12:00:00 GMT',
    '02/30/00 12:00:00 GMT', '00/02/30 12:00:00 GMT', '0000/02/30 12:00:00 GMT',
    '02/29/49 12:00:00 GMT', '02/29/50 12:00:00 GMT', '50/02/29 12:00:00 GMT',
    '02/29/100 12:00:00 GMT', '100/02/29 12:00:00 GMT', '32/04/31 12:00:00 GMT',
    '0002/29/01 12:00:00 GMT',
  ]) {
    const task = held(expiresAt);
    for (const now of [Date.parse('2026-03-01T12:00:00.000Z'), Date.parse('+010001-01-01T00:00:00.000Z')]) {
      const row = summarizeRoles([task], registry, { now, actor })[0];
      assert.equal(row.status, 'unknown', expiresAt);
      assert.equal(row.unknownAssignments, 1, expiresAt);
      assert.equal(row.expiredAssignments, 0, expiresAt);
      assert.equal(row.availableSlots, null, expiresAt);
      assert.deepEqual(row.holders, []);
      assert.deepEqual(row.ownTaskIds, []);
      assert.equal(recommendRoleTask([task], registry, { now, actor, candidates: [] }), null);
      const selected = recommendRoleTask([task, free], registry, {
        now, actor, candidates: [{ roleId: free.role, task: free }],
      });
      assert.equal(selected.action, 'claim');
      assert.equal(selected.task.id, free.id);
    }
    for (const confirmation of [{ claimedAt: expiresAt }, { renewedAt: expiresAt, renewalNumber: 1 }]) {
      assert.deepEqual(assignmentConfirmationTimes({ ...task.assignment, ...confirmation }, 60000),
        { lastConfirmationAt: null, nextConfirmationAt: null }, expiresAt);
    }
  }
});

test('calendar admission preserves valid leap days, offsets, fractions and the full Date range', () => {
  for (const expiresAt of [
    '2024-02-29T23:30:10.123-02:00', '0099-01-01T00:00:00.1Z',
    '2026-03-01T12:00:00.12+02:30', '2026-03-01T12:00:00.1234Z',
    '+010000-02-29T00:00:00.000Z', '+275760-09-13T00:00:00.000Z',
    '+275760-09-13T23:59:00+23:59', '-271821-04-19T23:59:00-00:01',
    'Tue, 03 Mar 2026 12:00:00 GMT', '2026-03-01T24:00:00Z',
    'Thu, 29 Feb 2024 12:00:00 GMT', 'Thu, 29-Feb-2024 23:30:10 -0200',
    'Thu February 29 2024 12:00:00 GMT', 'Tue, 29 Feb 2000 12:00:00 GMT',
    'Feb 29,2000 12:00:00 GMT', '02/29/2000 12:00:00 GMT', '2000/02/29 12:00:00 GMT',
    '0001/02/29', '0002/02/29',
    '02/29/24 23:30:10 -0200', '02/29/00 12:00:00 GMT', '00/02/29 12:00:00 GMT',
    '0000/02/29 12:00:00 GMT', '32/02/29 12:00:00 GMT',
    '02/28/49 12:00:00 GMT', '49/02/28 12:00:00 GMT',
    '02/28/50 12:00:00 GMT', '50/02/28 12:00:00 GMT',
    '02/28/100 12:00:00 GMT', '100/02/28 12:00:00 GMT',
    '02/29/400 12:00:00 GMT', '400/02/29 12:00:00 GMT',
    '0002/29/00 12:00:00 GMT',
  ]) {
    const expected = Date.parse(expiresAt);
    assert.ok(Number.isFinite(expected), expiresAt);
    const task = held(expiresAt);
    const live = assignmentState(task, expected - 1);
    assert.equal(live.state, 'live', expiresAt);
    assert.equal(live.expiresMs, expected);
    assert.equal(live.expiresAt, expiresAt, 'The retained spelling must not be rewritten.');
    assert.equal(assignmentState(task, expected).state, 'expired');
    for (const confirmation of [{ claimedAt: expiresAt }, { renewedAt: expiresAt, renewalNumber: 1 }]) {
      const canonical = new Date(expected).toISOString();
      assert.deepEqual(assignmentConfirmationTimes({ ...task.assignment, ...confirmation }, 0),
        { lastConfirmationAt: canonical, nextConfirmationAt: canonical }, expiresAt);
    }
  }
});

test('impossible calendar expiry cannot grant held-role administration', () => {
  const now = Date.parse('2026-03-01T12:00:00.000Z');
  const context = { projectId, actor };
  const authority = task => ({ projectId, authorized: true, roleIds: ['release'], task, now });
  for (const expiresAt of [
    '2026-02-31T12:00:00.000Z', 'Tue, 31 Feb 2026 12:00:00 GMT',
    '02/29/27 12:00:00 GMT', '04/31/27 12:00:00 GMT',
  ]) {
    assert.throws(() => assertRolePolicyUpdateAuthority(null, context,
      authority(held(expiresAt))), { code: 'NOT_AUTHORIZED' });
  }
  const granted = assertRolePolicyUpdateAuthority(null, context,
    authority(held('2026-03-03T12:00:00.000Z')));
  assert.equal(granted.validUntilMs, Date.parse('2026-03-03T12:00:00.000Z'));
});
