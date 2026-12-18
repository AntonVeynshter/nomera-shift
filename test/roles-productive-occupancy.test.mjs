import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeRoles, recommendRoleTask } from '../src/roles.mjs';

const NOW = Date.parse('2026-12-10T12:00:00.000Z');
const A = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'Previous owner' };
const B = { sessionUuid: '22222222-2222-4222-8222-222222222222', name: 'Next worker' };
const C = { sessionUuid: '33333333-3333-4333-8333-333333333333', name: 'Productive worker' };
const registry = [{ id: 'delivery', criticality: 'critical' }];
const task = (id, state, actor = A, extra = {}) => ({
  id, role: 'delivery', state, priority: 2, resource: null, blocker: null,
  createdAt: '2026-12-10T11:00:00.000Z', revision: 3, nextAction: 'Inspect the existing result.',
  assignment: actor && { id: 'lease-' + id, generation: 2, holder: { ...actor },
    expiresAt: new Date(NOW + 60000).toISOString() },
  run: null, ...extra,
});
const choice = value => ({ roleId: value.role, task: value });
const coverage = row => {
  assert.equal(row.activeTasks, row.openTasks.length);
  assert.equal(row.openTasksCoverage.expected, row.openTasks.length);
  assert.equal(row.openTasksCoverage.returned, row.openTasks.length);
  assert.equal(row.openTasksCoverage.omitted, 0);
};

for (const state of ['open', 'in_progress', 'waiting', 'blocked']) {
  test('M03 productive ' + state + ' responsibility occupies its seat', () => {
    const [row] = summarizeRoles([task('held', state)], registry, { now: NOW, actor: A });
    assert.equal(row.availableSlots, 0);
    assert.deepEqual(row.holders.map(holder => holder.sessionUuid), [A.sessionUuid]);
    assert.deepEqual(row.ownTaskIds, ['held']);
    coverage(row);
  });
}

for (const state of ['awaiting_author', 'cancelled']) {
  test('M03 ' + state + ' retains responsibility without occupying productive capacity', () => {
    const item = task('history', state, A, { run: { runId: 'original-operation', state: 'unknown' } });
    const before = structuredClone(item);
    const [row] = summarizeRoles([item], registry, { now: NOW, actor: A });
    assert.equal(row.availableSlots, 1);
    assert.equal(row.unknownTasks, 0);
    assert.deepEqual(row.holders, []);
    assert.deepEqual(row.ownTaskIds, []);
    assert.equal(row.openTasks[0].state, state);
    assert.equal(row.openTasks[0].assignmentState, 'live');
    assert.deepEqual(row.openTasks[0].lastKnownAssignment, {
      id: item.assignment.id, generation: 2, sessionUuid: A.sessionUuid, name: A.name,
      expiresAt: item.assignment.expiresAt,
    });
    assert.deepEqual(item, before, 'Projection must not release ownership or rewrite run custody.');
    coverage(row);
  });

  test('M03 ' + state + ' history does not hide an eligible critical candidate', () => {
    const history = task('history', state);
    const candidate = task('candidate', 'open', null);
    const routine = task('routine', 'open', null, { role: 'routine', priority: 0 });
    const rows = [...registry, { id: 'routine', criticality: 'normal' }];
    const options = { now: NOW, actor: B };
    assert.equal(recommendRoleTask([history, candidate, routine], rows, options), null,
      'A free productive seat alone does not invent an eligible task.');
    const result = recommendRoleTask([history, candidate, routine], rows,
      { ...options, candidates: [choice(routine), choice(candidate)] });
    assert.equal(result.action, 'claim');
    assert.equal(result.task, candidate);
  });
}

test('M03 counts distinct productive holders while preserving every non-completed record', () => {
  const tasks = [
    task('author', 'awaiting_author', A), task('cancelled', 'cancelled', B),
    task('active-one', 'in_progress', C), task('active-two', 'blocked', C),
    task('completed', 'completed', A),
  ];
  const [row] = summarizeRoles(tasks, [{ ...registry[0], capacity: 2 }], { now: NOW });
  assert.equal(row.status, 'understaffed');
  assert.equal(row.availableSlots, 1);
  assert.deepEqual(row.holders.map(holder => holder.sessionUuid), [C.sessionUuid]);
  assert.deepEqual(row.holders[0].taskIds, ['active-one', 'active-two']);
  assert.deepEqual(row.openTasks.map(item => item.id), ['active-one', 'active-two', 'author', 'cancelled']);
  coverage(row);
});

test('M03 incomplete productive assignments retain unknown capacity', () => {
  for (const state of ['open', 'in_progress', 'waiting', 'blocked']) {
    const [row] = summarizeRoles([task('uncertain', state, A, { assignment: undefined })], registry, { now: NOW });
    assert.equal(row.status, 'unknown');
    assert.equal(row.availableSlots, null);
    assert.equal(row.unknownAssignments, 1);
    assert.equal(row.unknownTasks, 0);
    assert.equal(row.openTasks[0].assignmentState, 'unknown');
    coverage(row);
  }
});

test('M03 incomplete historical assignments stay visible without blocking productive capacity', () => {
  for (const state of ['awaiting_author', 'cancelled']) {
    const history = task('uncertain', state, A, { assignment: undefined });
    const before = structuredClone(history);
    const [row] = summarizeRoles([history], registry, { now: NOW });
    assert.equal(row.status, state === 'cancelled' ? 'no_work' : 'vacant');
    assert.equal(row.availableSlots, 1);
    assert.equal(row.unknownAssignments, 1);
    assert.equal(row.unknownTasks, 0);
    assert.equal(row.openTasks[0].assignmentState, 'unknown');
    assert.deepEqual(history, before, 'Historical responsibility and operation facts are unchanged.');
    coverage(row);
    const candidate = task('eligible', 'open', null);
    assert.equal(recommendRoleTask([history, candidate], registry,
      { now: NOW, actor: B, candidates: [choice(candidate)] })?.task, candidate);
  }
});

test('M03 historical resource mismatches remain visible without consuming a productive seat', () => {
  const scoped = [{ ...registry[0], scope: 'resource', resource: 'current-resource' }];
  for (const state of ['awaiting_author', 'cancelled']) {
    const history = task('history', state, A, { resource: 'former-resource' });
    const candidate = task('candidate', 'open', null, { resource: 'current-resource' });
    const before = structuredClone(history);
    const [row] = summarizeRoles([history, candidate], scoped, { now: NOW, actor: B });
    assert.equal(row.resourceMismatches, 1, 'The historical mismatch is still reported.');
    assert.equal(row.availableSlots, 1);
    assert.equal(row.status, 'vacant');
    assert.deepEqual(row.holders, []);
    assert.equal(row.openTasks.find(item => item.id === history.id).assignmentState, 'live');
    assert.equal(recommendRoleTask([history, candidate], scoped,
      { now: NOW, actor: B, candidates: [choice(candidate)] })?.task, candidate);
    assert.deepEqual(history, before);
    coverage(row);
  }
});

test('M03 exact expiry stays historical and never extends a lease during reads', () => {
  const expired = task('expired', 'in_progress');
  expired.assignment.expiresAt = new Date(NOW).toISOString();
  const [row] = summarizeRoles([expired], registry, { now: NOW, actor: A });
  assert.equal(row.status, 'stale');
  assert.equal(row.availableSlots, 1);
  assert.equal(row.expiredAssignments, 1);
  assert.equal(row.openTasks[0].lastKnownAssignment.expiresAt, new Date(NOW).toISOString());
  assert.deepEqual(row.ownTaskIds, []);
});

test('M03 productive capacity does not bypass an unresolved own operation', () => {
  for (const state of ['awaiting_author', 'cancelled']) {
    const history = task('history', state, A, { run: { runId: 'original-operation', state: 'unknown' } });
    const preparation = task('preparation', 'open', A, { role: 'routine' });
    preparation.assignment.preparation = true;
    const candidate = task('candidate', 'open', null);
    const result = recommendRoleTask([history, preparation, candidate],
      [...registry, { id: 'routine', criticality: 'normal' }],
      { now: NOW, actor: A, candidates: [choice(candidate)] });
    assert.equal(result.action, 'continue');
    assert.equal(result.task, preparation, 'Unresolved old operation still fences preparation yielding.');
    assert.equal(history.run.runId, 'original-operation');
  }
});

test('M03 historical unassigned tasks do not become productive pickup backlog', () => {
  for (const state of ['awaiting_author', 'cancelled']) {
    const [row] = summarizeRoles([task('history', state, null)], registry, { now: NOW });
    assert.equal(row.availableSlots, 1);
    assert.equal(row.unassignedTasks, 0);
    assert.deepEqual(row.holders, []);
    assert.equal(row.openTasks[0].assignmentState, 'unassigned');
    assert.equal(row.openTasks[0].lastKnownAssignment, null);
    if (state === 'cancelled') assert.equal(row.status, 'no_work');
    else assert.notEqual(row.status, 'no_work');
    coverage(row);
  }
});

test('M03 later historical expiry does not extend the same productive holder', () => {
  for (const state of ['awaiting_author', 'cancelled']) {
    const productive = task('productive', 'in_progress');
    productive.assignment.expiresAt = new Date(NOW + 1000).toISOString();
    const history = task('history', state);
    const [row] = summarizeRoles([productive, history], registry, { now: NOW, actor: A });
    assert.equal(row.availableSlots, 0);
    assert.deepEqual(row.holders[0].taskIds, ['productive']);
    assert.equal(row.holders[0].expiresAt, productive.assignment.expiresAt);
    assert.equal(row.openTasks.find(item => item.id === 'history').lastKnownAssignment.expiresAt,
      history.assignment.expiresAt);
    coverage(row);
  }
});

test('M03 cancelled known history without an operation is not recruiting demand', () => {
  for (const expired of [false, true]) {
    const history = task('history', 'cancelled');
    if (expired) history.assignment.expiresAt = new Date(NOW).toISOString();
    const before = structuredClone(history);
    const [row] = summarizeRoles([history], registry, { now: NOW });
    assert.equal(row.status, 'no_work');
    assert.equal(row.availableSlots, 1);
    assert.equal(row.unassignedTasks, 0);
    assert.equal(row.expiredAssignments, expired ? 1 : 0);
    assert.equal(row.openTasks[0].assignmentState, expired ? 'expired' : 'live');
    assert.equal(row.openTasks[0].lastKnownAssignment.id, history.assignment.id);
    assert.deepEqual(history, before);
    coverage(row);
  }
});

test('M03 missing and retained operation observations never become no_work', () => {
  for (const run of [undefined, { runId: 'live-operation', state: 'running' },
    { runId: 'unknown-operation', state: 'unknown' }]) {
    const history = task('history', 'cancelled', null, { run });
    const before = structuredClone(history);
    const [row] = summarizeRoles([history], registry, { now: NOW });
    assert.notEqual(row.status, 'no_work');
    assert.equal(row.activeTasks, 1);
    assert.equal(row.openTasks[0].state, 'cancelled');
    assert.deepEqual(history, before);
    coverage(row);
  }
});

test('M03 expired off-resource history does not hide an independent eligible candidate', () => {
  const scoped = [{ ...registry[0], scope: 'resource', resource: 'current-resource' }];
  const candidate = task('candidate', 'open', null, { resource: 'current-resource' });
  for (const state of ['open', 'in_progress', 'waiting', 'blocked']) {
    for (const expiry of [NOW - 1, NOW]) {
      const history = task('history', state, A, { resource: 'former-resource' });
      history.assignment.expiresAt = new Date(expiry).toISOString();
      const records = [history, candidate], before = structuredClone(records);
      const options = { now: NOW, actor: B };
      const publicBefore = summarizeRoles(records, scoped, options);
      assert.equal(publicBefore[0].resourceMismatches, 1);
      assert.equal(publicBefore[0].expiredAssignments, 1);
      assert.equal(publicBefore[0].status, 'unknown', 'Public scope diagnostics stay visible.');
      assert.equal(recommendRoleTask(records, scoped, options), null, 'History does not invent a candidate.');
      const result = recommendRoleTask(records, scoped, { ...options, candidates: [choice(candidate)] });
      assert.equal(result?.action, 'claim', state + ' at expiry ' + expiry);
      assert.equal(result.task, candidate);
      assert.deepEqual(records, before, 'Advice neither releases history nor claims the candidate.');
      assert.deepEqual(summarizeRoles(records, scoped, options), publicBefore);
    }
  }
});

test('M03 off-resource advice retains live, uncertain and operation custody fences', () => {
  const scoped = [{ ...registry[0], scope: 'resource', resource: 'current-resource' }];
  const candidate = task('candidate', 'open', null, { resource: 'current-resource' });
  const expired = task('history', 'in_progress', A, { resource: 'former-resource' });
  expired.assignment.expiresAt = new Date(NOW).toISOString();
  const cases = [
    { label: 'live assignment', assignment: { ...expired.assignment, expiresAt: new Date(NOW + 1).toISOString() } },
    { label: 'missing assignment', assignment: undefined },
    { label: 'unknown expiry', assignment: { ...expired.assignment, expiresAt: 'unknown' } },
    { label: 'unknown holder', assignment: { ...expired.assignment, holder: { sessionUuid: 'unknown' } } },
    { label: 'missing run observation', run: undefined },
    { label: 'running operation', run: { runId: 'running-original', state: 'running' } },
    { label: 'unknown operation', run: { runId: 'unknown-original', state: 'unknown' } },
    { label: 'retained completed operation', run: { runId: 'completed-original', state: 'completed' } },
    { label: 'missing resource', resource: undefined },
    { label: 'unbound resource', resource: null },
    { label: 'malformed resource', resource: 'bad resource' },
    { label: 'unknown task state', state: 'unknown' },
  ];
  for (const { label, ...change } of cases) {
    const history = { ...expired, ...change }, records = [history, candidate];
    const before = structuredClone(records);
    assert.equal(recommendRoleTask(records, scoped,
      { now: NOW, actor: B, candidates: [choice(candidate)] }), null, label);
    assert.deepEqual(records, before, label + ' must preserve its original record.');
  }
  for (const holder of [task('holder', 'in_progress', C, { resource: 'current-resource' }),
    task('unknown-holder', 'in_progress', A, { resource: 'current-resource', assignment: undefined })]) {
    assert.equal(recommendRoleTask([expired, holder, candidate], scoped,
      { now: NOW, actor: B, candidates: [choice(candidate)] }), null,
    'An independent historical record does not override actual current occupancy.');
  }
});
