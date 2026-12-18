import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAgentCensus } from '../src/agent-census.mjs';

const AS_OF = '2026-12-11T18:00:00.000Z';
const actor = n => '22222222-2222-4222-8222-' + String(n).padStart(12, '0');
const ago = minutes => new Date(Date.parse(AS_OF) - minutes * 60_000).toISOString();
const event = (id, actorId, extra = {}) => ({
  id, source: 'usage', sourceId: 'usage-ledger', machineId: 'machine-a',
  occurredAt: AS_OF, actorId, kind: 'verified_result', evidenceRef: 'evidence:' + id,
  role: 'review', task: 'task-a', assignmentId: 'assignment-current', ...extra,
});
const roles = [{
  id: 'review', title: 'Review', configured: true, criticality: 'high', status: 'covered',
  activeTasks: 1, unassignedTasks: 0, expiredAssignments: 0, unknownAssignments: 0,
  observedAt: AS_OF, evidenceRef: 'roles:observed',
  holders: [{
    sessionUuid: actor(1), name: 'Agent 1', taskIds: ['task-a'],
    expiresAt: ago(-30), assignmentId: 'assignment-current',
  }],
}];
const build = events => buildAgentCensus({
  schema: 'shift.agent-evidence.v1', projectId: 'census-usage',
  machines: ['machine-a', 'machine-b'],
  identities: [1, 2, 3].map(n => ({
    id: actor(n), name: 'Agent ' + n, sessionType: 'mother',
    observedAt: AS_OF, evidenceRef: 'identity:' + n,
  })),
  events, roles,
}, { asOf: AS_OF });

test('usage observations remain indications and cannot establish activity or holder confirmation', () => {
  for (const kind of ['agent_action', 'verified_result']) {
    const report = build([event('usage-only', actor(1), { kind })]);
    assert.deepEqual(report.windows.map(row => row.total), [0, 0, 0], kind);
    assert.deepEqual(report.roster, [], kind);
    assert.ok(report.byMachine.every(row => row.windows.every(window => window.total === 0)), kind);
    assert.deepEqual(report.byWorkstream, [], kind);
    assert.equal(report.roles[0].holders[0].activityStatus, 'unknown', kind);
    assert.equal(report.roles[0].holders[0].assignmentActivityStatus, 'unknown', kind);
    assert.equal(report.roles[0].pickupState, 'verify-holder', kind);
    assert.equal(report.unknownActivity.counts.indications, 1, kind);
    const indication = report.unknownActivity.indications[0];
    assert.equal(indication.id, 'usage-only', kind);
    assert.equal(indication.source, 'usage', kind);
    assert.equal(indication.evidenceRef, 'evidence:usage-only', kind);
    assert.equal(indication.reason, 'USAGE_NOT_ACTIVITY', kind);
  }
});

test('recent usage does not refresh real activity or add machine and workstream evidence', () => {
  const report = build([
    event('real-git', actor(1), {
      source: 'git', sourceId: 'repository', occurredAt: ago(45), kind: 'agent_action',
    }),
    event('recent-usage', actor(1), { machineId: 'machine-b', role: 'usage-only' }),
    event('usage-only-agent', actor(2), { machineId: 'machine-b', role: 'usage-only' }),
    event('real-dc', actor(3), { source: 'desktop-commander', sourceId: 'history', task: 'task-b' }),
  ]);
  assert.deepEqual(report.windows.map(row => row.total), [2, 1, 1]);
  assert.deepEqual(report.roster.map(row => row.id), [actor(1), actor(3)]);
  const first = report.roster.find(row => row.id === actor(1));
  assert.deepEqual(first.windows, [60]);
  assert.deepEqual(first.machines, ['machine-a']);
  assert.deepEqual(first.roles, ['review']);
  assert.equal(first.lastAction.id, 'real-git');
  assert.equal(first.lastVerifiedResult, null);
  assert.deepEqual(first.evidence.map(row => row.eventId), ['real-git']);
  assert.ok(report.byMachine.find(row => row.machineId === 'machine-b').windows.every(row => row.total === 0));
  assert.deepEqual(report.byWorkstream.map(row => row.role), ['review']);
  assert.equal(report.roles[0].holders[0].assignmentActivityStatus, 'unknown');
  assert.equal(report.unknownActivity.counts.indications, 2);
});
