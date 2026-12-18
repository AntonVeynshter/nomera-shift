import test from 'node:test';
import assert from 'node:assert/strict';
import { recommendRoleTask, roleJoinClaimInput } from '../src/roles.mjs';

const NOW = Date.parse('2030-01-01T12:00:00Z');
const actor = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'Prepared developer' };
const other = { sessionUuid: '22222222-2222-4222-8222-222222222222', name: 'Other developer' };
const registry = [
  { id: 'preparation', criticality: 'normal', scope: 'resource', resource: 'scene-source', capacity: 2 },
  { id: 'critical', criticality: 'critical', scope: 'resource', resource: 'integration', capacity: 1 },
  { id: 'other', criticality: 'low', scope: 'project', capacity: 2 },
];
function assigned(holder = actor, overrides = {}) {
  return { id: 'assignment-1', generation: 1, holder,
    expiresAt: new Date(NOW + 60_000).toISOString(), ...overrides };
}
function fixture() {
  const pending = { id: 'pending', revision: 1, state: 'open', role: null,
    resource: null, priority: 0, createdAt: '2030-01-01T10:00:00Z', assignment: null, run: null, blocker: null };
  const done = { ...pending, id: 'done', state: 'completed' };
  const prepared = { id: 'prepared', revision: 2, state: 'in_progress', role: 'preparation',
    resource: 'scene-source', priority: 0, createdAt: '2030-01-01T10:01:00Z', blocker: null,
    assignmentGeneration: 1, assignment: assigned(actor, { preparation: true }), run: null,
    dependencies: ['pending'], nextAction: 'Preserve existing source and resume preparation.' };
  const critical = { id: 'critical-work', revision: 1, state: 'open', role: 'critical',
    resource: 'integration', priority: 99, createdAt: '2030-01-01T11:00:00Z',
    assignmentGeneration: 0, assignment: null, run: null, blocker: null, dependencies: ['done'] };
  return { prepared, critical, tasks: [pending, done, prepared, critical],
    // The store supplies only already eligible candidates; this pure function
    // must not invent eligibility from a critical-looking task in records.
    candidates: [{ roleId: 'critical', task: critical }], allowedRoleIds: ['preparation', 'critical', 'other'] };
}
function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function observe(f, roles = registry) {
  const before = structuredClone(f), beforeRoles = structuredClone(roles);
  freeze(f); freeze(roles);
  const result = recommendRoleTask(f.tasks, roles, {
    now: NOW, actor, candidates: f.candidates, allowedRoleIds: f.allowedRoleIds,
    continuationAdmission: f.continuationAdmission,
  });
  assert.deepEqual(f, before, 'recommendation must preserve every supplied task, assignment and candidate');
  assert.deepEqual(roles, beforeRoles, 'recommendation must not change role policy');
  return result;
}
function continues(f, roles) {
  const result = observe(f, roles);
  assert.equal(result.action, 'continue');
  assert.equal(result.task, f.prepared);
}

test('idle lower-critical preparation yields to an actionable critical vacancy without changing its lease', () => {
  const f = fixture();
  const result = observe(f);
  assert.equal(result.action, 'claim');
  assert.equal(result.roleId, 'critical');
  assert.equal(result.task, f.critical);
  assert.equal(f.prepared.assignment.preparation, true);
  assert.equal(f.prepared.assignmentGeneration, 1);
  assert.deepEqual(f.prepared.dependencies, ['pending']);
  assert.match(result.reason, /conditional claim required/);
});

test('a prepared task with any observed operation keeps the existing continuation', () => {
  for (const state of ['running', 'unknown', 'reserved']) {
    const f = fixture();
    f.prepared.run = { runId: 'existing-run', state };
    continues(f);
  }
});

test('a second live own operation sorted after the preparation prevents the new priority branch', () => {
  for (const state of ['running', 'unknown']) {
    const f = fixture();
    f.tasks.push({ id: 'other-owned', revision: 3, state: 'in_progress', role: 'other',
      resource: 'other-resource', priority: 0, assignment: assigned(actor, { id: 'assignment-other' }),
      run: { runId: 'other-existing-run', state }, blocker: null });
    continues(f);
  }
});

test('missing operation data on either relevant own assignment is not proof of no operation', () => {
  const selected = fixture();
  delete selected.prepared.run;
  continues(selected);
  const second = fixture();
  second.tasks.push({ id: 'other-unknown', revision: 3, state: 'in_progress', role: 'other',
    resource: 'other-resource', priority: 0, assignment: assigned(actor, { id: 'assignment-unknown' }), blocker: null });
  continues(second);
});

test('critical-looking records without a store-qualified candidate do not preempt preparation', () => {
  const f = fixture();
  f.critical.dependencies = ['pending'];
  f.candidates = [];
  continues(f);
});

test('candidate role and resource eligibility remain required for critical pickup', () => {
  const excluded = fixture();
  excluded.allowedRoleIds = ['preparation', 'other'];
  continues(excluded);
  const wrongResource = fixture();
  wrongResource.critical.resource = 'different-resource';
  continues(wrongResource);
});

test('full or unknown critical capacity falls back to the existing preparation', () => {
  const full = fixture();
  full.tasks.push({ id: 'critical-holder', revision: 2, state: 'in_progress', role: 'critical',
    resource: 'integration', assignment: assigned(other, { id: 'assignment-critical' }), run: null, blocker: null });
  continues(full);
  const unknown = fixture();
  unknown.tasks.push({ id: 'critical-unknown', revision: 2, state: 'in_progress', role: 'critical',
    resource: 'integration', run: null, blocker: null });
  continues(unknown);
});

test('the exception is limited to a known less-critical preparation and a critical candidate', () => {
  const ordinary = fixture();
  delete ordinary.prepared.assignment.preparation;
  // Keep this ordinary idle task actionable; unfinished prerequisites are covered separately.
  ordinary.prepared.dependencies = ['done'];
  ordinary.continuationAdmission = { actorId: actor.sessionUuid, input: roleJoinClaimInput(),
    taskIds: [ordinary.prepared.id] };
  continues(ordinary);
  const sameRank = fixture();
  const roles = registry.map(role => role.id === 'preparation' ? { ...role, criticality: 'critical' } : { ...role });
  continues(sameRank, roles);
  const lowerCandidate = fixture();
  const lowerRoles = registry.map(role => role.id === 'critical' ? { ...role, criticality: 'normal' } : { ...role });
  continues(lowerCandidate, lowerRoles);
  const unknownOwnRole = fixture();
  unknownOwnRole.prepared.role = 'legacy-unconfigured';
  unknownOwnRole.allowedRoleIds.push('legacy-unconfigured');
  continues(unknownOwnRole);
});

test('blocked, excluded or missing own operations prevent only the preparation exception', () => {
  const cases = [
    { state: 'blocked', blocker: 'reconciliation_required', run: { runId: 'blocked-run', state: 'unknown' } },
    { state: 'in_progress', blocker: null, run: { runId: 'excluded-run', state: 'running' }, excluded: true },
    { state: 'blocked', blocker: 'reconciliation_required' },
  ];
  for (const { excluded, ...operation } of cases) {
    const f = fixture();
    f.tasks.push({ id: 'other-operation', revision: 3, role: 'other', resource: 'other-resource',
      priority: 0, assignment: assigned(actor, { id: 'assignment-operation' }), ...operation });
    if (excluded) f.allowedRoleIds = f.allowedRoleIds.filter(id => id !== 'other');
    continues(f);
  }

  // Preserve the pre-existing independent-work ordering outside this exception.
  const independent = fixture();
  independent.tasks = independent.tasks.filter(task => task.id !== independent.prepared.id);
  independent.tasks.push({ id: 'existing-reconciliation', revision: 3, role: 'other',
    resource: 'other-resource', assignment: assigned(actor, { id: 'assignment-reconciliation' }),
    state: 'blocked', blocker: 'reconciliation_required', run: { runId: 'existing-run', state: 'unknown' } });
  assert.equal(observe(independent).task, independent.critical);

  // A completed assignment's historical operation is not unfinished own work.
  const completed = fixture();
  completed.tasks.push({ id: 'completed-operation', revision: 4, role: 'other',
    resource: 'other-resource', assignment: assigned(actor, { id: 'assignment-completed' }),
    state: 'completed', blocker: null, run: { runId: 'completed-run', state: 'completed' } });
  assert.equal(observe(completed).task, completed.critical);
});


test('awaiting-author completed runs do not prevent idle preparation from yielding to critical work', () => {
  for (const excluded of [false, true]) {
    const f = fixture();
    const waiting = { id: 'author-wait', revision: 4, state: 'awaiting_author', role: 'other',
      resource: 'other-resource', priority: 0, assignment: assigned(actor, { id: 'assignment-author' }),
      run: { runId: 'original-completed-run', state: 'completed' }, blocker: null };
    f.tasks.push(waiting);
    if (excluded) f.allowedRoleIds = f.allowedRoleIds.filter(id => id !== 'other');
    const result = observe(f);
    assert.equal(result.action, 'claim');
    assert.equal(result.task, f.critical);
    assert.equal(f.tasks.at(-1), waiting);
    assert.equal(waiting.run.runId, 'original-completed-run');
    assert.equal(waiting.state, 'awaiting_author');
  }
});

test('author waits retain active and uncertain operation fences during preparation pickup', () => {
  const cases = [
    { state: 'awaiting_author', run: { runId: 'other-run', state: 'running' } },
    { state: 'awaiting_author', run: { runId: 'other-run', state: 'unknown' } },
    { state: 'awaiting_author', run: { runId: 'other-run', state: 'reserved' } },
    { state: 'awaiting_author', run: { runId: 'other-run', state: 'failed' } },
    { state: 'awaiting_author' },
    { state: 'awaiting_author', run: { state: 'completed' } },
    { state: 'awaiting_author', run: { runId: '', state: 'completed' } },
    { state: 'awaiting_author', run: { runId: 'other-run', state: 'completed' }, blocker: 'reconciliation_required' },
    { state: 'in_progress', run: { runId: 'other-run', state: 'completed' } },
  ];
  for (const operation of cases) {
    const f = fixture();
    f.tasks.push({ id: 'other-owned', revision: 3, role: 'other', resource: 'other-resource',
      priority: 0, assignment: assigned(actor, { id: 'assignment-other' }), blocker: null, ...operation });
    continues(f);
  }
  const selected = fixture();
  selected.prepared.run = { runId: 'prepared-run', state: 'completed' };
  continues(selected);
});
