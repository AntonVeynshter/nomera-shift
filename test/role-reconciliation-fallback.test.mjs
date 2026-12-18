import test from 'node:test';
import assert from 'node:assert/strict';
import { recommendRoleTask } from '../src/roles.mjs';

const now = Date.parse('2026-12-06T23:00:00.000Z');
const actor = { sessionUuid: '11111111-2222-4333-a444-555555555555', name: 'Current holder' };
const other = { sessionUuid: '22222222-3333-4444-a555-666666666666', name: 'Another holder' };
const registry = [{ id: 'release', criticality: 'critical' }, { id: 'independent' }, { id: 'empty' }];
const operation = () => ({
  id: 'held-operation', role: 'release', state: 'blocked', blocker: 'reconciliation_required',
  priority: 1, createdAt: '2026-12-06T22:00:00.000Z', resource: null,
  assignment: { id: 'original-assignment', generation: 1, holder: actor,
    expiresAt: '2026-12-06T23:10:00.000Z' },
  run: { runId: 'original-run', state: 'unknown', receiptRef: 'fixture://original-receipt',
    instance: { runnerKind: 'fixture', runnerId: 'original-runner', processId: null } },
  nextAction: 'Reconcile the existing operation; do not start another one.',
});

test('no independent work falls back to the own live operation requiring reconciliation', () => {
  const task = operation(), before = structuredClone(task);
  const result = recommendRoleTask([task], registry, { now, actor });
  assert.notEqual(result, null, 'the existing operation remains actionable through its original run ID');
  assert.equal(result.action, 'continue');
  assert.equal(result.roleId, task.role);
  assert.equal(result.task.run.runId, 'original-run');
  assert.deepEqual(result.task.run, before.run);
  assert.deepEqual(result.task.assignment, before.assignment);
  assert.match(result.reason, /reconcil/i);
  assert.deepEqual(task, before, 'recommendation must not mutate the run, blocker or assignment');
});

test('independent eligible work still precedes a reconciliation fallback', () => {
  const own = operation();
  const available = { id: 'available', role: 'independent', state: 'open', blocker: null,
    priority: 4, createdAt: '2026-12-06T22:30:00.000Z', resource: null, assignment: null };
  const result = recommendRoleTask([own, available], registry, {
    now, actor, candidates: [{ roleId: available.role, task: available }],
  });
  assert.equal(result.action, 'claim');
  assert.equal(result.task.id, available.id);
});

test('fallback never fabricates recruitment or continues another, expired or unlinked operation', () => {
  const own = operation();
  const ineligible = [
    { ...own, assignment: null },
    { ...own, assignment: { ...own.assignment, holder: other } },
    { ...own, assignment: { ...own.assignment, expiresAt: new Date(now).toISOString() } },
    { ...own, state: 'completed' }, { ...own, state: 'awaiting_author' },
    { ...own, blocker: 'need_input' }, { ...own, run: null },
    { ...own, run: { ...own.run, runId: '' } },
    { ...own, run: { ...own.run, state: 'failed' } },
  ];
  for (const task of ineligible) assert.equal(recommendRoleTask([task], registry, { now, actor }), null);
  assert.equal(recommendRoleTask([], registry, { now, actor }), null);
  assert.equal(recommendRoleTask([own], registry, { now, actor, allowedRoleIds: ['independent'] }), null);
  assert.equal(recommendRoleTask([own], registry, { now }), null);
});
