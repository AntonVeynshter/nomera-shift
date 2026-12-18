import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAgentCensus, censusPage } from '../src/agent-census.mjs';
import { summarizeRoles } from '../src/roles.mjs';

const AS_OF = '2026-01-02T12:00:00.000Z';
const NOW = Date.parse(AS_OF);
const SCOPE = 'non-completed tasks in the supplied authority snapshot';
const UUID = n => '12345678-abcd-4123-8123-' + String(n).padStart(12, '0');
const ago = minutes => new Date(NOW - minutes * 60_000).toISOString();
const instant = milliseconds => new Date(NOW + milliseconds).toISOString();
const coverage = count => ({ status: 'complete', expected: count, returned: count, omitted: 0, scope: SCOPE });
const lastAssignment = (extra = {}) => ({
  id: 'assignment-current', generation: 2, sessionUuid: UUID(1),
  name: 'Declared holder', expiresAt: ago(-60), ...extra,
});
const work = (id = 'task-a', extra = {}) => ({
  id, revision: 1, state: 'open', title: 'Inspect the existing operation',
  declaredNextAction: '', assignmentState: 'unassigned', assignmentObservedAt: ago(1),
  lastKnownAssignment: null, ...extra,
});
const leasedWork = (extra = {}) => work('task-a', {
  state: 'in_progress', assignmentState: 'live', lastKnownAssignment: lastAssignment(), ...extra,
});
const role = (tasks, extra = {}) => ({
  id: 'development', title: 'Development', configured: true, criticality: 'critical',
  status: 'vacant', activeTasks: tasks.length,
  unassignedTasks: tasks.filter(row => row?.assignmentState === 'unassigned').length,
  expiredAssignments: tasks.filter(row => row?.assignmentState === 'expired').length,
  unknownAssignments: tasks.filter(row => row?.assignmentState === 'unknown').length,
  holders: [], observedAt: ago(1), evidenceRef: 'role:observed',
  openTasks: tasks, openTasksCoverage: coverage(tasks.length), ...extra,
});
const action = (extra = {}) => ({
  id: 'prior-attempt', source: 'desktop-commander', sourceId: 'fixture-history',
  machineId: 'fixture-host', occurredAt: ago(2), actorId: UUID(1),
  kind: 'agent_action', action: 'Inspect existing task', task: 'task-a', role: 'development',
  assignmentId: 'assignment-previous', evidenceRef: 'action:prior-attempt', ...extra,
});
function fixture(roles, events = []) {
  return {
    schema: 'shift.agent-evidence.v1', projectId: 'open-work-fixture',
    machines: ['fixture-host'], identities: [], events, roles,
    coverage: ['git', 'files', 'desktop-commander'].map(source => ({
      machineId: 'fixture-host', source, from: ago(60), to: AS_OF, status: 'complete',
      evidenceRef: 'coverage:' + source,
    })),
  };
}
const build = input => buildAgentCensus(input, { asOf: AS_OF, timezone: 'Europe/Berlin' });
const one = raw => build(fixture([raw])).roles[0];
function freeze(value) {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
function legacyRole(row) {
  const { openTasks, openTasksCoverage, ...legacy } = row;
  return legacy;
}
function assertUnknownTask(row, expectedId) {
  assert.equal(row.id, expectedId);
  for (const field of ['revision', 'state', 'title', 'declaredNextAction', 'assignmentObservedAt', 'lastKnownAssignment', 'evidenceRef']) {
    assert.equal(row[field], null, field + ' must not select one conflicting copy');
  }
  assert.equal(row.assignmentState, 'unknown');
  assert.equal(row.assignmentAtCutoff, 'unknown');
}

test('native unfinished work and the null role retain full metadata without becoming agent activity', () => {
  const longNext = 'Inspect the existing run before another decision. '.repeat(240);
  assert.ok(longNext.length > 10_000);
  const nativeLease = extra => ({ id: 'lease-native', holder: { sessionUuid: UUID(1), name: 'Declared holder' },
    expiresAt: ago(-60), ...extra });
  const task = (id, state, extra = {}) => ({ id, revision: 3, role: 'development',
    state, title: 'Task ' + id, nextAction: '', assignment: null, ...extra });
  const tasks = [
    task('a-open-ø', 'open'),
    task('b-live', 'in_progress', { nextAction: longNext, assignment: nativeLease() }),
    task('c-wait', 'waiting'),
    task('d-blocked', 'blocked', { assignment: nativeLease({ id: 'expired', generation: 1, expiresAt: ago(2) }) }),
    task('e-author', 'awaiting_author'),
    task('completed', 'completed'),
    task('legacy-null', 'open', { role: null, assignment: nativeLease({ id: 'legacy', expiresAt: ago(2) }) }),
  ];
  delete tasks[4].assignment;
  delete tasks[4].revision;
  delete tasks[4].title;
  delete tasks[4].nextAction;
  const native = summarizeRoles(tasks, [{ id: 'development', criticality: 'critical' }], { now: Date.parse(ago(1)) });
  const projections = native.map(row => ({ ...row, observedAt: ago(1), evidenceRef: 'native:' + String(row.id) }));
  projections[0].openTasks[0].privateDetail = 'PRIVATE_FIXTURE_FIELD_NOT_PROJECTED';
  const report = build(fixture(projections));
  const named = report.roles.find(row => row.id === 'development');
  assert.deepEqual(named.openTasks.map(row => row.id), ['a-open-ø', 'b-live', 'c-wait', 'd-blocked', 'e-author']);
  assert.equal(named.activeTasks, 5);
  assert.equal(named.openTasksCoverage.status, 'complete');
  assert.equal(named.openTasksCoverage.expected, 5);
  assert.equal(named.openTasksCoverage.returned, 5);
  assert.equal(named.openTasksCoverage.omitted, 0);
  assert.deepEqual(named.openTasksCoverage.conflictingObservations, []);
  const byId = new Map(named.openTasks.map(row => [row.id, row]));
  assert.equal(byId.get('a-open-ø').declaredNextAction, '');
  assert.equal(byId.get('b-live').declaredNextAction, longNext);
  assert.equal(byId.get('b-live').lastKnownAssignment.generation, null);
  assert.equal(byId.get('b-live').assignmentAtCutoff, 'live-lease');
  assert.equal(byId.get('d-blocked').assignmentAtCutoff, 'expired-lease');
  assert.equal(byId.get('e-author').revision, null);
  assert.equal(byId.get('e-author').title, null);
  assert.equal(byId.get('e-author').declaredNextAction, null);
  assert.equal(byId.get('e-author').assignmentAtCutoff, 'unknown');
  for (const row of named.openTasks) {
    assert.equal(row.assignmentObservedAt, ago(1));
    assert.deepEqual(row.evidenceRefs, ['native:development']);
    assert.equal(row.evidenceRef, 'native:development');
    assert.deepEqual(row.issues, []);
  }
  const unclassified = report.roles.find(row => row.id === null);
  assert.equal(unclassified.classification, 'unclassified-work');
  assert.equal(unclassified.criticality, null);
  assert.deepEqual(unclassified.openTasks.map(row => row.id), ['legacy-null']);
  assert.equal(unclassified.openTasks[0].assignmentAtCutoff, 'expired-lease');
  assert.deepEqual(report.roster, []);
  assert.ok(report.windows.every(row => row.total === 0));
  assert.equal(JSON.stringify(report).includes('PRIVATE_FIXTURE_FIELD_NOT_PROJECTED'), false);
});

test('open-work metadata preserves counts and legacy holder logic, including assignment fencing', () => {
  const current = role([leasedWork()], {
    status: 'covered', unassignedTasks: 0,
    holders: [{ sessionUuid: UUID(1), name: 'Declared holder', taskIds: ['task-a'],
      expiresAt: ago(-60), assignmentId: 'assignment-current' }],
  });
  const withoutWork = structuredClone(current);
  delete withoutWork.openTasks;
  delete withoutWork.openTasksCoverage;
  const baseline = build(fixture([withoutWork], [action()]));
  const enriched = build(fixture([current], [action()]));
  assert.deepEqual(enriched.windows, baseline.windows);
  assert.deepEqual(enriched.roster, baseline.roster);
  assert.deepEqual(legacyRole(enriched.roles[0]), legacyRole(baseline.roles[0]));
  assert.equal(enriched.roles[0].openTasks[0].assignmentAtCutoff, 'live-lease');
  assert.equal(enriched.roles[0].holders[0].activityStatus, 'recent-action-observed');
  assert.equal(enriched.roles[0].holders[0].assignmentActivityStatus, 'unknown');
  assert.equal(enriched.roles[0].holders[0].lastAssignmentAction, null);
  assert.equal(enriched.roles[0].pickupState, 'verify-holder');
  assert.equal(enriched.roles[0].pickupRequired, null);
});

test('assignment-at-cutoff uses the known lease clock, not a live label or optional generation', () => {
  const cases = [
    ['future expiry', leasedWork({ lastKnownAssignment: lastAssignment({ expiresAt: instant(1) }) }), 'live-lease', 'complete'],
    ['expiry exactly cutoff', leasedWork({ lastKnownAssignment: lastAssignment({ expiresAt: AS_OF }) }), 'expired-lease', 'complete'],
    ['lease crossed cutoff', leasedWork({ lastKnownAssignment: lastAssignment({ expiresAt: ago(0.5) }) }), 'expired-lease', 'complete'],
    ['already expired', leasedWork({ assignmentState: 'expired', lastKnownAssignment: lastAssignment({ expiresAt: ago(2) }) }), 'expired-lease', 'complete'],
    ['nullable legacy generation', leasedWork({ lastKnownAssignment: lastAssignment({ generation: null }) }), 'live-lease', 'complete'],
    ['explicit unassigned', work(), 'unassigned', 'complete'],
    ['explicit unknown', work('task-a', { assignmentState: 'unknown' }), 'unknown', 'complete'],
    ['invalid expiry', leasedWork({ lastKnownAssignment: lastAssignment({ expiresAt: 'not-an-instant' }) }), 'unknown', 'partial'],
    ['contradictory expired label', leasedWork({ assignmentState: 'expired' }), 'unknown', 'partial'],
  ];
  for (const [label, task, expected, completeness] of cases) {
    const row = one(role([task]));
    assert.equal(row.openTasks[0].assignmentAtCutoff, expected, label);
    assert.equal(row.openTasksCoverage.status, completeness, label);
    assert.deepEqual(row.holders, [], label + ' must not infer a current holder');
  }
});

test('fresh task evidence is required independently of an enclosing role observation', () => {
  const cases = [
    ['freshness inclusive boundary', ago(30), ago(30), true, 'live-lease', 'complete'],
    ['stale role', ago(31), ago(31), true, 'unknown', 'partial'],
    ['stale task under fresh role', ago(1), ago(31), true, 'unknown', 'partial'],
    ['task newer than role', ago(2), ago(1), true, 'unknown', 'partial'],
    ['future observation', ago(-1), ago(-1), true, 'unknown', 'partial'],
    ['missing role provenance', ago(1), ago(1), false, 'unknown', 'partial'],
    ['invalid task time', ago(1), 'invalid-time', true, 'unknown', 'partial'],
  ];
  for (const [label, roleTime, taskTime, proof, assignment, completeness] of cases) {
    const raw = role([leasedWork({ assignmentObservedAt: taskTime })], { observedAt: roleTime });
    if (!proof) delete raw.evidenceRef;
    const row = one(raw);
    assert.equal(row.openTasks[0].assignmentAtCutoff, assignment, label);
    assert.equal(row.openTasksCoverage.status, completeness, label);
    if (label === 'stale task under fresh role') {
      assert.equal(row.assignmentFresh, true);
      assert.ok(row.openTasks[0].issues.includes('TASK_ASSIGNMENT_OBSERVATION_STALE'));
    }
  }
});

test('absence is unavailable while an explicit reconciled empty list is complete', () => {
  const empty = role([], { status: 'no_work' });
  assert.equal(one(empty).openTasksCoverage.status, 'complete');
  assert.equal(one(empty).openTasksCoverage.omitted, 0);
  for (const rawValue of [undefined, null, {}]) {
    const missing = structuredClone(empty);
    if (rawValue === undefined) delete missing.openTasks;
    else missing.openTasks = rawValue;
    const row = one(missing);
    assert.deepEqual(row.openTasks, []);
    assert.equal(row.openTasksCoverage.status, 'unavailable');
    assert.equal(row.openTasksCoverage.returned, 0);
    assert.equal(row.openTasksCoverage.omitted, null);
  }
  const noDeclaration = structuredClone(empty);
  delete noDeclaration.openTasksCoverage;
  assert.equal(one(noDeclaration).openTasksCoverage.status, 'partial');
});

test('coverage reconciles count declarations, exact scope and excluded completed rows', () => {
  const missingOne = one(role([work()], { activeTasks: 2,
    openTasksCoverage: { status: 'partial', expected: 2, returned: 1, omitted: 1, scope: SCOPE } }));
  assert.deepEqual({ expected: missingOne.openTasksCoverage.expected, returned: missingOne.openTasksCoverage.returned,
    omitted: missingOne.openTasksCoverage.omitted, status: missingOne.openTasksCoverage.status },
  { expected: 2, returned: 1, omitted: 1, status: 'partial' });
  for (const change of [{ expected: 2 }, { returned: 2 }, { omitted: 1 }, { scope: 'all project work' }]) {
    const row = one(role([work()], { openTasksCoverage: { ...coverage(1), ...change } }));
    assert.equal(row.openTasksCoverage.status, 'partial');
    if (change.scope) assert.ok(row.openTasksCoverage.reasons.includes('OPEN_TASK_SCOPE_UNVERIFIED'));
  }
  const unknownCount = one(role([work()], { activeTasks: null }));
  assert.equal(unknownCount.openTasksCoverage.expected, null);
  assert.equal(unknownCount.openTasksCoverage.omitted, null);
  assert.equal(unknownCount.openTasksCoverage.status, 'partial');
  const completed = one(role([work('done', { state: 'completed' }), work('open')], { activeTasks: 1 }));
  assert.deepEqual(completed.openTasks.map(row => row.id), ['open']);
  assert.equal(completed.openTasksCoverage.status, 'partial');
  assert.ok(completed.openTasksCoverage.reasons.includes('COMPLETED_TASK_IN_OPEN_LIST'));
});

test('invalid metadata stays explicit and contradictory duplicate IDs cannot select a winner', () => {
  const bad = work('bad', { revision: 0, state: 'retired', title: 7, declaredNextAction: 9,
    assignmentState: 'live', lastKnownAssignment: lastAssignment({ expiresAt: 'bad-date' }) });
  const row = one(role([work('good'), bad, work('')]));
  assert.deepEqual(row.openTasks.map(task => task.id), ['bad', 'good']);
  assert.equal(row.openTasksCoverage.status, 'partial');
  assert.equal(row.openTasksCoverage.omitted, 1);
  const invalid = row.openTasks[0];
  assert.equal(invalid.revision, null);
  assert.equal(invalid.state, 'retired');
  assert.equal(invalid.title, null);
  assert.equal(invalid.declaredNextAction, null);
  assert.equal(invalid.assignmentAtCutoff, 'unknown');
  assert.equal(invalid.lastKnownAssignment, null);
  for (const issue of ['TASK_REVISION_INVALID', 'TASK_STATE_UNKNOWN', 'TASK_TITLE_INVALID',
    'TASK_NEXT_ACTION_INVALID', 'TASK_LAST_ASSIGNMENT_INVALID']) assert.ok(invalid.issues.includes(issue));
  const original = work('duplicate');
  const identical = one(role([original, structuredClone(original)], { activeTasks: 1 }));
  assert.equal(identical.openTasks.length, 1);
  assert.equal(identical.openTasks[0].revision, 1);
  assert.equal(identical.openTasksCoverage.status, 'partial');
  assert.ok(identical.openTasksCoverage.reasons.includes('DUPLICATE_OPEN_TASK_ID'));
  const contradictory = one(role([original, { ...original, revision: 2 }], { activeTasks: 1 }));
  assertUnknownTask(contradictory.openTasks[0], 'duplicate');
  assert.deepEqual(contradictory.openTasks[0].evidenceRefs, ['role:observed']);
  assert.ok(contradictory.openTasks[0].issues.includes('TASK_ID_CONFLICT'));
  assert.equal(contradictory.openTasksCoverage.status, 'partial');
});

test('same-time alternatives retain the union of task IDs with their own proof references', () => {
  const left = role([work('task-A')], { evidenceRef: 'role:left' });
  const right = role([leasedWork({ id: 'task-B' })], { evidenceRef: 'role:right', status: 'covered', unassignedTasks: 0 });
  for (const alternatives of [[left, right], [right, left]]) {
    const result = build(fixture(alternatives)).roles[0];
    assert.equal(result.assignmentStatus, 'conflict');
    assert.equal(result.assignmentFresh, false);
    assert.equal(result.pickupRequired, null);
    assert.deepEqual(result.openTasks.map(row => row.id), ['task-A', 'task-B']);
    for (const task of result.openTasks) assertUnknownTask(task, task.id);
    assert.deepEqual(result.openTasks[0].evidenceRefs, ['role:left']);
    assert.deepEqual(result.openTasks[1].evidenceRefs, ['role:right']);
    const c = result.openTasksCoverage;
    assert.equal(c.status, 'partial');
    assert.equal(c.expected, null);
    assert.equal(c.returned, 2);
    assert.equal(c.omitted, null);
    assert.equal(c.evidenceRef, null);
    assert.deepEqual(new Map(c.conflictingObservations.map(row => [row.evidenceRef, row.taskIds])),
      new Map([['role:left', ['task-A']], ['role:right', ['task-B']]]));
  }
});

test('coverage and provenance disagreements participate in conflicts, while later work wins by time', () => {
  const first = role([work()]);
  for (const alter of [
    row => { row.openTasksCoverage.omitted = 1; },
    row => { row.evidenceRef = 'role:other-proof'; },
  ]) {
    const second = structuredClone(first);
    alter(second);
    const result = build(fixture([first, second])).roles[0];
    assert.equal(result.assignmentStatus, 'conflict');
    assert.equal(result.openTasksCoverage.status, 'partial');
    assertUnknownTask(result.openTasks[0], 'task-a');
  }
  const old = role([leasedWork({ lastKnownAssignment: lastAssignment({ id: 'lease-old' }), assignmentObservedAt: ago(5) })],
    { observedAt: ago(5), evidenceRef: 'role:old' });
  const current = role([leasedWork({ revision: 2, lastKnownAssignment: lastAssignment({ id: 'lease-new', sessionUuid: UUID(2) }) })],
    { evidenceRef: 'role:new' });
  const selected = build(fixture([old, current], [action({ assignmentId: 'lease-old', occurredAt: ago(0) })])).roles[0];
  assert.equal(selected.assignmentStatus, 'observed');
  assert.equal(selected.openTasksCoverage.status, 'complete');
  assert.equal(selected.openTasks[0].revision, 2);
  assert.equal(selected.openTasks[0].lastKnownAssignment.id, 'lease-new');
  assert.equal(selected.openTasks[0].lastKnownAssignment.sessionUuid, UUID(2));
  assert.equal(selected.openTasks[0].evidenceRef, 'role:new');
  assert.deepEqual(selected.holders, []);
});

test('full Unicode work metadata is read-only, deterministic and complete across bounded role pages', () => {
  const task = work('task-ø-🧭', {
    title: 'Verification ＱＡ 🧭 '.repeat(140),
    declaredNextAction: 'Continue the existing recorded operation. '.repeat(300),
  });
  assert.ok(task.declaredNextAction.length > 10_000);
  const input = freeze(fixture([role([task])]));
  const before = JSON.stringify(input);
  const report = build(input);
  assert.equal(JSON.stringify(input), before);
  assert.equal(build(input).snapshot, report.snapshot);
  const first = censusPage(report, { section: 'roles', limitBytes: 512 });
  let page = first, consumed = 0, pages = 0;
  const chunks = [];
  while (true) {
    assert.ok(++pages < 200, 'bounded pages must make finite progress');
    assert.equal(page.offset, consumed);
    assert.equal(page.snapshot, first.snapshot);
    assert.equal(page.reportSnapshot, report.snapshot);
    assert.ok(Buffer.byteLength(JSON.stringify(page) + '\n', 'utf8') <= 2048);
    assert.equal(Buffer.from(page.chunk, 'utf8').toString('utf8'), page.chunk);
    chunks.push(page.chunk);
    consumed += Buffer.byteLength(page.chunk, 'utf8');
    if (page.nextOffset === null) break;
    assert.equal(page.nextOffset, consumed);
    page = censusPage(report, { section: 'roles', offset: page.nextOffset, snapshot: page.snapshot, limitBytes: 512 });
  }
  assert.ok(pages > 1);
  const document = JSON.parse(chunks.join(''));
  assert.deepEqual(document.roles, report.roles);
  assert.equal(document.roles[0].openTasks[0].title, task.title);
  assert.equal(document.roles[0].openTasks[0].declaredNextAction, task.declaredNextAction);
  const changed = structuredClone(input);
  changed.roles[0].openTasks[0].title += ' changed';
  const newer = build(changed);
  assert.notEqual(newer.snapshot, report.snapshot);
  assert.throws(() => censusPage(newer, { section: 'roles', offset: first.nextOffset, snapshot: first.snapshot, limitBytes: 512 }));
});

test('current M03 cancelled responsibility remains complete census history without pickup backlog', () => {
  const prior = {
    id: 'cancelled-owned', revision: 3, role: 'development', state: 'cancelled',
    title: 'Cancelled task', nextAction: 'Reconcile the original operation.',
    assignment: { id: 'retained-lease', generation: 4, holder: { sessionUuid: UUID(1), name: 'Previous owner' },
      expiresAt: ago(-60) },
  };
  const tasks = [prior, { ...prior, id: 'cancelled-unassigned', assignment: null },
    { ...prior, id: 'author-wait', state: 'awaiting_author', assignment: null }];
  const before = structuredClone(tasks);
  const [native] = summarizeRoles(tasks, [{ id: 'development', criticality: 'critical' }],
    { now: Date.parse(ago(1)) });
  assert.equal(native.availableSlots, 1);
  const report = build(fixture([{ ...native, observedAt: ago(1), evidenceRef: 'native:current-m03' }]));
  const row = report.roles[0];
  assert.equal(row.openTasksCoverage.status, 'complete');
  assert.equal(row.activeTasks, 3);
  assert.equal(row.openTasksCoverage.expected, 3);
  assert.equal(row.openTasksCoverage.returned, 3);
  assert.deepEqual(row.openTasks.map(item => item.state), ['awaiting_author', 'cancelled', 'cancelled']);
  assert.ok(row.openTasks.every(item => item.issues.length === 0));
  const owned = row.openTasks.find(item => item.id === 'cancelled-owned');
  assert.equal(owned.lastKnownAssignment.id, 'retained-lease');
  assert.equal(owned.lastKnownAssignment.generation, 4);
  assert.equal(owned.assignmentAtCutoff, 'live-lease');
  assert.deepEqual(row.holders, []);
  assert.equal(row.unassignedTasks, 0);
  assert.notEqual(row.pickupRequired, true, 'Historical records alone do not request a new worker.');
  assert.deepEqual(report.roster, [], 'Role history is not proof of agent activity.');
  assert.ok(report.windows.every(window => window.total === 0));
  assert.deepEqual(tasks, before);
});

test('L-01 roles pass an expired unnamed tenure to census without implying a current holder', () => {
  const task = { id: 'work', revision: 2, state: 'in_progress', role: 'development', assignmentGeneration: 0,
    assignment: { generation: 0, holder: { sessionUuid: UUID(1), name: 'Former' }, expiresAt: ago(2) } };
  const [native] = summarizeRoles([task], [{ id: 'development' }], { now: Date.parse(ago(1)) });
  const row = one({ ...native, observedAt: ago(1), evidenceRef: 'role:test' });
  assert.equal(row.openTasks[0].assignmentAtCutoff, 'expired-lease');
  assert.equal(row.openTasks[0].lastKnownAssignment.id, null);
  assert.equal(row.openTasks[0].lastKnownAssignment.generation, 0);
  assert.equal(row.openTasksCoverage.status, 'complete');
  assert.deepEqual(row.holders, []);
  for (const change of [{ assignmentGeneration: 2 }, { assignmentState: 'live' }]) {
    const invalid = one(role([{ ...native.openTasks[0], ...change }]));
    assert.equal(invalid.openTasks[0].assignmentAtCutoff, 'unknown');
    assert.equal(invalid.openTasksCoverage.status, 'partial');
  }
});
