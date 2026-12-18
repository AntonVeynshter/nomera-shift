import test from 'node:test';
import assert from 'node:assert/strict';
import { RoleError, summarizeRoles, recommendRoleTask } from '../src/roles.mjs';

const NOW = Date.parse('2030-01-02T03:04:05.000Z');
const OBSERVED = new Date(NOW).toISOString();
const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Worker One' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Previous Worker' };
const registry = [{ id: 'delivery', criticality: 'critical' }];
const lease = (id, actor = A, expires = NOW + 60000, generation = 1) => ({
  id, generation, holder: { ...actor }, expiresAt: new Date(expires).toISOString(),
});
const task = (id, extra = {}) => ({
  id, revision: 1, title: 'Task ' + id, nextAction: 'Inspect the existing evidence.',
  role: 'delivery', state: 'open', assignment: null, priority: 2, resource: null,
  blocker: null, createdAt: '2030-01-01T00:00:00.000Z', ...extra,
});
const coverage = count => ({
  status: 'complete', expected: count, returned: count, omitted: 0,
  scope: 'non-completed tasks in the supplied authority snapshot',
});
function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

test('open tasks retain expired, unassigned and unknown IDs without changing legacy coverage', () => {
  const live = lease('lease-live', { ...A, sessionUuid: A.sessionUuid.toUpperCase() });
  const expired = lease('lease-expired', B, NOW, 2);
  const tasks = [
    task('z-expired', { revision: 7, assignmentGeneration: 2, state: 'in_progress', assignment: expired }),
    task('b-unassigned', { revision: 4, assignmentGeneration: 8 }),
    task('m-unknown', { state: 'blocked', assignment: { ...lease('malformed'), expiresAt: 'not-a-date' } }),
    task('a-live', { revision: 9, assignmentGeneration: 1, state: 'waiting', assignment: live, run: { runId: 'existing-run', state: 'running' } }),
    task('completed', { state: 'completed', assignment: lease('completed-lease', B) }),
  ];
  const [row] = summarizeRoles(tasks, registry, { now: NOW, actor: A });
  const { openTasks, openTasksCoverage, ...legacy } = row;
  assert.deepEqual(legacy, {
    id: 'delivery', title: 'delivery', configured: true, criticality: 'critical',
    scope: 'project', resource: null, capacity: 1, source: 'shift_assignments', status: 'unknown',
    holders: [{ sessionUuid: A.sessionUuid, name: A.name, taskIds: ['a-live'], expiresAt: live.expiresAt }],
    activeTasks: 4, unassignedTasks: 1, expiredAssignments: 1, unknownAssignments: 1,
    unknownTasks: 0, resourceMismatches: 0, ownTaskIds: ['a-live'], availableSlots: null,
  });
  assert.deepEqual(openTasksCoverage, coverage(4));
  assert.deepEqual(openTasks.map(item => [item.id, item.assignmentState]), [
    ['a-live', 'live'], ['b-unassigned', 'unassigned'], ['m-unknown', 'unknown'], ['z-expired', 'expired'],
  ]);
  assert.deepEqual(openTasks[0].lastKnownAssignment, {
    id: 'lease-live', generation: 1, sessionUuid: A.sessionUuid, name: A.name, expiresAt: live.expiresAt,
  });
  assert.deepEqual(openTasks[3].lastKnownAssignment, {
    id: 'lease-expired', generation: 2, sessionUuid: B.sessionUuid, name: B.name, expiresAt: expired.expiresAt,
  });
  assert.equal(openTasks[1].lastKnownAssignment, null);
  assert.equal(openTasks[2].lastKnownAssignment, null);
  assert.deepEqual(openTasks.map(item => [item.id, item.assignmentGeneration]), [
    ['a-live', 1], ['b-unassigned', 8], ['m-unknown', null], ['z-expired', 2],
  ]);
  for (const item of openTasks) {
    assert.equal(item.assignmentObservedAt, OBSERVED);
    assert.deepEqual(Object.keys(item).sort(), [
      'assignmentGeneration', 'assignmentObservedAt', 'assignmentState', 'declaredNextAction', 'id',
      'lastKnownAssignment', 'revision', 'state', 'title',
    ]);
  }
});

test('one live holder still occupies one slot and expired leases stay out of holders', () => {
  const tasks = [
    task('b-live', { state: 'blocked', assignment: lease('lease-b', A, NOW + 5000, 2) }),
    task('z-expired', { state: 'waiting', assignment: lease('lease-old', B, NOW) }),
    task('a-live', { state: 'awaiting_author', assignment: lease('lease-a', A, NOW + 1000) }),
    task('done', { state: 'completed', assignment: lease('lease-done', B) }),
  ];
  const [row] = summarizeRoles(tasks, registry, { now: NOW, actor: A });
  assert.equal(row.status, 'covered');
  assert.equal(row.activeTasks, 3);
  assert.equal(row.availableSlots, 0);
  assert.equal(row.expiredAssignments, 1);
  assert.deepEqual(row.ownTaskIds, ['b-live']);
  assert.deepEqual(row.holders, [{
    sessionUuid: A.sessionUuid, name: A.name, taskIds: ['b-live'],
    expiresAt: new Date(NOW + 5000).toISOString(),
  }]);
  assert.deepEqual(row.openTasks.map(item => item.id), ['a-live', 'b-live', 'z-expired']);
  assert.equal(row.openTasks[2].lastKnownAssignment.sessionUuid, B.sessionUuid);
  assert.deepEqual(row.openTasksCoverage, coverage(3));
});

test('an optional unknown generation does not discard an otherwise valid lease', () => {
  const values = [undefined, 0, '2', 2];
  const tasks = values.map((generation, index) => {
    const assignment = lease('lease-' + index);
    if (generation === undefined) delete assignment.generation;
    else assignment.generation = generation;
    return task('task-' + index, { assignment });
  });
  const [row] = summarizeRoles(tasks, registry, { now: NOW });
  assert.equal(row.holders.length, 1);
  assert.equal(row.status, 'covered');
  assert.equal(row.unknownAssignments, 0);
  assert.deepEqual(row.openTasks.map(item => item.lastKnownAssignment.generation), [null, null, null, 2]);
  assert.deepEqual(row.openTasks.map(item => item.assignmentState), ['live', 'live', 'live', 'live']);
  assert.deepEqual(row.openTasks.map(item => item.lastKnownAssignment.id), ['lease-0', 'lease-1', 'lease-2', 'lease-3']);
});

test('missing fields remain null, full declared text is retained and inputs are immutable', () => {
  const completeText = 'Observe the same operation. '.repeat(300);
  const tasks = [
    { id: 'z-missing', role: 'delivery', state: 'blocked' },
    task('a-full', { revision: 12, title: 'Complete declared title', nextAction: completeText, assignment: lease('lease-full') }),
  ];
  const roles = structuredClone(registry);
  const before = structuredClone({ tasks, roles });
  freeze(tasks); freeze(roles);
  const [row] = summarizeRoles(tasks, roles, { now: NOW, actor: A });
  assert.deepEqual(row.openTasks.map(item => item.id), ['a-full', 'z-missing']);
  assert.equal(row.openTasks[0].declaredNextAction, completeText);
  assert.ok(Buffer.byteLength(completeText) > 2048);
  assert.deepEqual(row.openTasks[1], {
    id: 'z-missing', revision: null, state: 'blocked', assignmentGeneration: null,
    title: null, declaredNextAction: null,
    assignmentState: 'unknown', assignmentObservedAt: OBSERVED, lastKnownAssignment: null,
  });
  row.openTasks[0].lastKnownAssignment.name = 'Projection-only edit';
  row.openTasks[0].title = 'Projection-only title';
  assert.deepEqual({ tasks, roles }, before);
  assert.deepEqual(row.openTasksCoverage, coverage(2));
});

test('unclassified work keeps unknown criticality and complete supplied-snapshot coverage', () => {
  const tasks = [
    task('z-unknown', { role: null, state: 'unrecognized-state', assignment: undefined }),
    task('a-expired', { role: null, state: 'blocked', assignment: lease('lease-orphan', B, NOW) }),
    task('completed', { role: null, state: 'completed' }),
  ];
  const rows = summarizeRoles(tasks, [{ id: 'empty', criticality: 'high' }], { now: NOW });
  const unclassified = rows.find(row => row.id === null);
  assert.equal(unclassified.configured, false);
  assert.equal(unclassified.criticality, null);
  assert.equal(unclassified.status, 'unknown');
  assert.equal(unclassified.availableSlots, null);
  assert.equal(unclassified.unknownTasks, 1);
  assert.equal(unclassified.unknownAssignments, 1);
  assert.equal(unclassified.expiredAssignments, 1);
  assert.deepEqual(unclassified.holders, []);
  assert.deepEqual(unclassified.openTasks.map(item => item.id), ['a-expired', 'z-unknown']);
  assert.equal(unclassified.openTasks[1].state, 'unrecognized-state');
  assert.deepEqual(unclassified.openTasksCoverage, coverage(2));
  const empty = rows.find(row => row.id === 'empty');
  assert.equal(empty.status, 'no_work');
  assert.deepEqual(empty.openTasks, []);
  assert.deepEqual(empty.openTasksCoverage, coverage(0));
});

test('visible expired work does not create eligibility or bypass allowed-role selection', () => {
  const expired = task('expired', { assignmentGeneration: 1, assignment: lease('lease-old', B, NOW) });
  const options = { now: NOW, actor: A };
  assert.equal(recommendRoleTask([expired], registry, options), null);
  const candidate = { roleId: 'delivery', task: expired };
  const selected = recommendRoleTask([expired], registry, { ...options, candidates: [candidate] });
  assert.equal(selected.action, 'takeover');
  assert.equal(selected.expectedRevision, expired.revision);
  assert.equal(selected.assignmentId, expired.assignment.id);
  assert.equal(selected.assignmentGeneration, expired.assignmentGeneration);
  assert.equal(selected.task, expired);
  assert.equal(recommendRoleTask([expired], registry, {
    ...options, candidates: [candidate], allowedRoleIds: [],
  }), null);
});

test('role observation time is representable UTC in coverage and advice reads', () => {
  const last = 8_640_000_000_000_000;
  const work = task('edge', { assignment: lease('last', A, last), assignmentGeneration: 1 });
  const free = task('free');
  const read = now => summarizeRoles([work], registry, { now })[0];
  const live = read(last - 1), expired = read(last);
  assert.equal(live.availableSlots, 0);
  assert.equal(expired.availableSlots, 1);
  assert.equal(expired.openTasks[0].assignmentState, 'expired');
  assert.equal(expired.openTasks[0].assignmentObservedAt, '+275760-09-13T00:00:00.000Z');
  assert.equal(read(0).openTasks[0].assignmentObservedAt, '1970-01-01T00:00:00.000Z');

  const observed = [];
  for (const now of [last + 1, Number.MAX_SAFE_INTEGER]) {
    for (const operation of [
      () => read(now),
      () => recommendRoleTask([free], registry, { now, actor: A, candidates: [{ roleId: free.role, task: free }] }),
    ]) {
      try { operation(); observed.push('accepted'); }
      catch (error) { observed.push(error instanceof RoleError ? [error.code, error.details.field] : error.name); }
    }
  }
  assert.deepEqual(observed, Array(4).fill(['INVALID_ROLE_INPUT', 'now']));
});

test('idle continuation advice checks revision and generation without releasing role occupancy', () => {
  const last = Number.MAX_SAFE_INTEGER;
  const cases = [
    ['idle with different generations', 7, 1, 2, 'idle', 'claim'],
    ['idle at the last revision', last, 1, 1, 'idle', 'claim'],
    ['idle at the last matching generation', last - 1, last, last, 'idle', 'continue'],
    ['existing run outside the idle guard', last, 1, 2, 'run', 'continue'],
    ['critical preparation outside the idle guard', last, 1, 2, 'preparation', 'continue'],
  ];
  for (const [label, revision, assignmentGeneration, generation, mode, action] of cases) {
    const held = task('held', {
      revision, assignmentGeneration, priority: 0, state: 'in_progress', dependencies: [],
      assignment: { ...lease('held-lease', A, NOW + 60000, generation),
        ...(mode === 'preparation' ? { preparation: true } : {}) },
      run: mode === 'run' ? { runId: 'existing-run', state: 'running' } : null,
    });
    const fallback = task('fallback', { assignmentGeneration: 0, priority: 4, dependencies: [], run: null });
    const inputs = {
      tasks: [held, fallback], roles: structuredClone(registry),
      options: {
        now: NOW, actor: { ...A, sessionUuid: A.sessionUuid.toUpperCase() },
        // This is already-admitted advice input, not a Store claim or join.
        candidates: [{ roleId: fallback.role, task: fallback }],
        continuationAdmission: {
          actorId: A.sessionUuid,
          input: { continueExisting: true, selection: { kind: 'role-join-v1' } },
          taskIds: mode === 'idle' ? [held.id] : [],
        },
      },
    };
    const before = structuredClone(inputs);
    freeze(inputs);
    const [row] = summarizeRoles(inputs.tasks, inputs.roles, { now: NOW, actor: inputs.options.actor });
    if (mode === 'idle') {
      assert.equal(row.status, 'covered', label);
      assert.equal(row.availableSlots, 0, label);
      assert.deepEqual(row.ownTaskIds, [held.id], label);
      assert.deepEqual(row.holders, [{
        sessionUuid: A.sessionUuid, name: A.name, taskIds: [held.id], expiresAt: held.assignment.expiresAt,
      }], label);
      assert.deepEqual(row.openTasksCoverage, coverage(2), label);
      const observed = row.openTasks.find(card => card.id === held.id);
      assert.equal(observed.assignmentState, 'live', label);
      assert.equal(observed.revision, revision, label);
      assert.equal(observed.assignmentGeneration, assignmentGeneration, label);
      assert.equal(observed.lastKnownAssignment.generation, generation, label);
    }
    const advice = recommendRoleTask(inputs.tasks, inputs.roles, inputs.options);
    const expected = action === 'continue' ? held : fallback;
    assert.equal(advice.action, action, label);
    assert.equal(advice.roleId, expected.role, label);
    assert.deepEqual(advice.task, expected, label);
    assert.equal(advice.expectedRevision, expected.revision, label);
    if (action === 'continue') {
      assert.equal(advice.assignmentId, held.assignment.id, label);
      assert.equal(advice.assignmentGeneration, assignmentGeneration, label);
    }
    assert.deepEqual(summarizeRoles(inputs.tasks, inputs.roles, { now: NOW, actor: inputs.options.actor }), [row], label);
    assert.deepEqual(inputs, before, label);
  }
});
