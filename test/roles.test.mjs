import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RoleError, validateRoleRegistry, summarizeRoles, rankRoleCandidates, recommendRoleTask,
} from '../src/roles.mjs';

const NOW = Date.parse('2026-12-06T19:00:00.000Z');
const A = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'Agent Æ' };
const B = { sessionUuid: '22222222-2222-4222-8222-222222222222', name: 'Agent B' };
const role = (id, criticality = 'normal', extra = {}) => ({ id, criticality, ...extra });
const task = (id, roleId, extra = {}) => ({
  id, role: roleId, priority: 2, state: 'open', assignment: null, blocker: null,
  createdAt: '2026-12-06T18:00:00.000Z', resource: null, ...extra,
});
const assigned = (actor = A, expiry = NOW + 1000, id = 'assignment-1') => ({
  id, holder: { ...actor }, expiresAt: new Date(expiry).toISOString(),
});
const choice = value => ({ roleId: value.role, task: value });

test('pure catalogue selection rejects sparse definitions and invalid explicit IDs before recommending work', () => {
  const id = 'Ｇ '.repeat(99) + '🌱';
  assert.equal(id.length, 200);
  const work = task('work', id), registry = [role(id)], candidates = [choice(work)];
  const advise = (catalogue, allowedRoleIds) => recommendRoleTask([work], catalogue, {
    now: NOW, actor: A, candidates, allowedRoleIds,
  });
  const rank = (catalogue, allowedRoleIds) => rankRoleCandidates(candidates, catalogue, { allowedRoleIds });
  const sparse = first => {
    const list = [first];
    list.length = 2;
    return Object.freeze(list);
  };
  const broken = sparse(registry[0]);
  const outcome = call => {
    try { call(); return 'accepted'; }
    catch (error) { return error instanceof RoleError ? [error.code, error.details.field] : error.name; }
  };
  const definitions = [
    () => validateRoleRegistry(broken),
    () => summarizeRoles([work], broken, { now: NOW }),
    () => rank(broken),
    () => advise(broken),
  ].map(outcome);
  const selections = [sparse(id), [id, ' edge'], [id, 'edge '], [id, ' '], [id, id + 'a']]
    .flatMap(ids => [() => rank(registry, ids), () => advise(registry, ids)]).map(outcome);
  assert.deepEqual({ definitions, selections }, {
    definitions: Array(4).fill(['INVALID_ROLE_REGISTRY', 'roles[1]']),
    selections: Array(10).fill(['INVALID_ROLE_INPUT', 'allowedRoleIds']),
  });
  assert.equal(advise(registry, []), null);
  assert.equal(advise(registry, Object.freeze([id, id])).task.id, work.id);
  assert.equal(rank(registry, [id])[0].roleId, id);
  assert.equal(advise(registry).roleId, id);
});

test('registry normalizes Unicode roles and rejects ambiguous or invalid definitions', () => {
  const input = [{ id: 'build-ø', title: 'Build № 1', instructions: 'Check the result.' }];
  const expected = [{
    id: 'build-ø', title: 'Build № 1', criticality: 'normal', scope: 'project',
    resource: null, capacity: 1, instructions: 'Check the result.',
  }];
  assert.deepEqual(validateRoleRegistry(input), expected);
  assert.deepEqual(input, [{ id: 'build-ø', title: 'Build № 1', instructions: 'Check the result.' }]);
  assert.deepEqual(validateRoleRegistry(), []);
  const invalid = [
    null, {}, [null], [role('a'), role('a')], [role(' a')],
    [role('a', 'urgent')], [role('a', 'normal', { capacity: 0 })],
    [role('a', 'normal', { capacity: 1.5 })], [role('a', 'normal', { scope: 'machine' })],
    [role('a', 'normal', { scope: 'resource' })],
    [role('a', 'normal', { resource: 'machine-x' })],
    [role('a', 'normal', { privileged: true })], [role('a', null)],
    [role('a', 'normal', { capacity: null })], [role('a', 'normal', { scope: null })],
    [role('a', 'normal', { title: null })],
  ];
  for (const value of invalid) {
    assert.throws(() => validateRoleRegistry(value), error => error instanceof RoleError && error.code === 'INVALID_ROLE_REGISTRY');
  }
  assert.equal(validateRoleRegistry([role('machine', 'high', { scope: 'resource', resource: 'fixture-machine' })])[0].resource, 'fixture-machine');
});

test('roles without open tasks are no_work, never fabricated vacancies', () => {
  const rows = summarizeRoles([task('done', 'release', { state: 'completed', assignment: assigned() })], [role('release', 'critical'), role('empty')], { now: NOW });
  assert.equal(rows[0].status, 'no_work');
  assert.equal(rows[0].source, 'shift_assignments');
  assert.deepEqual(rows[0].holders, []);
  assert.equal(rows[1].status, 'no_work');
});

test('one distinct holder occupies one slot across multiple tasks and states', () => {
  const tasks = [
    task('second', 'release', { state: 'blocked', blocker: 'waiting_for_package', assignment: assigned(A, NOW + 5000, 'a2') }),
    task('first', 'release', { state: 'awaiting_author', assignment: assigned(A, NOW + 1000, 'a1') }),
    task('done', 'release', { state: 'completed', assignment: assigned(B) }),
  ];
  const [row] = summarizeRoles(tasks, [role('release')], { now: NOW, actor: A });
  assert.equal(row.status, 'covered');
  assert.equal(row.holders.length, 1);
  assert.deepEqual(row.holders[0].taskIds, ['second']);
  assert.deepEqual(row.ownTaskIds, ['second']);
  assert.equal(row.holders[0].expiresAt, new Date(NOW + 5000).toISOString());
  assert.equal(row.availableSlots, 0);
});

test('pool coverage and existing over-capacity observations remain explicit', () => {
  const tasks = [task('a', 'pool', { assignment: assigned(A) }), task('b', 'pool', { assignment: assigned(B) })];
  const [partial] = summarizeRoles(tasks.slice(0, 1), [role('pool', 'high', { capacity: 2 })], { now: NOW });
  assert.equal(partial.status, 'understaffed');
  assert.equal(partial.availableSlots, 1);
  const [over] = summarizeRoles(tasks, [role('pool')], { now: NOW });
  assert.equal(over.status, 'over_capacity');
  assert.equal(over.holders.length, 2);
  assert.equal(over.availableSlots, 0);
});

test('expired, missing and malformed assignment data never become silent vacancies', () => {
  const roles = ['expired', 'missing', 'malformed', 'vacant'].map(id => role(id));
  const missing = task('missing', 'missing');
  delete missing.assignment;
  const rows = new Map(summarizeRoles([
    task('expired', 'expired', { assignment: assigned(A, NOW) }), missing,
    task('malformed', 'malformed', { assignment: { ...assigned(), expiresAt: 'not-a-date' } }),
    task('vacant', 'vacant'),
  ], roles, { now: NOW }).map(row => [row.id, row]));
  assert.equal(rows.get('expired').status, 'stale');
  assert.equal(rows.get('expired').expiredAssignments, 1);
  assert.equal(rows.get('missing').status, 'unknown');
  assert.equal(rows.get('missing').availableSlots, null);
  assert.equal(rows.get('malformed').status, 'unknown');
  assert.equal(rows.get('vacant').status, 'vacant');
});

test('unconfigured roles and resource drift stay visible as unknown', () => {
  const rows = summarizeRoles([
    task('old-task', 'old-role', { assignment: assigned(A) }), task('unassigned-role', null),
    task('wrong-machine', 'machine', { resource: 'another-machine' }),
  ], [role('machine', 'critical', { scope: 'resource', resource: 'declared-machine' })], { now: NOW });
  assert.equal(rows[0].status, 'unknown');
  assert.equal(rows[0].resourceMismatches, 1);
  const legacy = rows.find(row => row.id === 'old-role');
  assert.equal(legacy.configured, false);
  assert.equal(legacy.status, 'unknown');
  assert.equal(legacy.holders[0].sessionUuid, A.sessionUuid);
  assert.equal(rows.find(row => row.id === null).status, 'unknown');
});

test('critical uncovered work ranks before less critical task priority', () => {
  const critical = task('critical', 'urgent-role', { priority: 4 });
  const normal = task('normal', 'routine-role', { priority: 0 });
  const registry = [role('routine-role'), role('urgent-role', 'critical')];
  const result = recommendRoleTask([normal, critical], registry, {
    now: NOW, actor: A, candidates: [choice(normal), choice(critical)],
  });
  assert.equal(result.action, 'claim');
  assert.equal(result.roleId, 'urgent-role');
  assert.equal(result.task.id, 'critical');
  assert.match(result.reason, /conditional claim required/);
});

test('recommendation uses supplied store candidates and cannot invent eligibility', () => {
  const unavailable = task('not-selected-by-store', 'urgent-role', { priority: 0 });
  const selected = task('selected', 'routine-role', { priority: 4 });
  const registry = [role('urgent-role', 'critical'), role('routine-role')];
  assert.equal(recommendRoleTask([unavailable, selected], registry, { now: NOW, actor: A }), null);
  const result = recommendRoleTask([unavailable, selected], registry, { now: NOW, actor: A, candidates: [choice(selected)] });
  assert.equal(result.task.id, 'selected');
});

test('own actionable assignment precedes a new role and preserves its current run', () => {
  const own = task('existing', 'routine', { state: 'waiting', assignment: assigned(A), run: { id: 'same-operation', state: 'running' } });
  const other = task('critical', 'urgent');
  const result = recommendRoleTask([other, own], [role('urgent', 'critical'), role('routine')], {
    now: NOW, actor: A, candidates: [choice(other)],
  });
  assert.equal(result.action, 'continue');
  assert.equal(result.task.run.id, 'same-operation');
  assert.equal(result.task.id, 'existing');
});

test('blocked and author-wait assignments do not stop independent useful selection', () => {
  const blocked = task('blocked', 'blocked-role', { state: 'blocked', blocker: 'need_input', assignment: assigned(A) });
  const author = task('author', 'author-role', { state: 'awaiting_author', assignment: assigned(A) });
  const explicitBlocker = task('implicit-blocked', 'blocker-role', { state: 'waiting', blocker: 'need_package', assignment: assigned(A) });
  const available = task('available', 'free-role');
  const registry = [role('blocked-role', 'critical'), role('author-role', 'critical'), role('blocker-role'), role('free-role', 'low')];
  const result = recommendRoleTask([blocked, author, explicitBlocker, available], registry, {
    now: NOW, actor: A, candidates: [choice(available)],
  });
  assert.equal(result.task.id, 'available');
  assert.equal(result.action, 'claim');
  assert.equal(recommendRoleTask([author], registry, { now: NOW, actor: A }), null);
});

test('full single-role and unknown coverage cannot recommend another holder', () => {
  const held = task('held', 'single', { assignment: assigned(B) });
  const unassigned = task('free', 'single');
  const registry = [role('single', 'critical')];
  assert.equal(recommendRoleTask([held, unassigned], registry, { now: NOW, actor: A, candidates: [choice(unassigned)] }), null);
  const unknown = { ...held, assignment: undefined };
  assert.equal(recommendRoleTask([unknown, unassigned], registry, { now: NOW, actor: A, candidates: [choice(unassigned)] }), null);
  assert.equal(recommendRoleTask([held, unassigned], [role('single', 'critical', { capacity: 2 })], {
    now: NOW, actor: A, candidates: [choice(unassigned)],
  }).task.id, 'free');
});

test('expired roles can be recommended only when store supplied an eligible candidate', () => {
  const expired = task('expired', 'single', { revision: 7, assignmentGeneration: 4,
    assignment: { ...assigned(B, NOW), generation: 4 } });
  const registry = [role('single')];
  assert.equal(recommendRoleTask([expired], registry, { now: NOW, actor: A }), null);
  assert.equal(recommendRoleTask([expired], registry, { now: NOW - 1, actor: A, candidates: [choice(expired)] }), null);
  const before = structuredClone(expired);
  const result = recommendRoleTask([expired], registry, { now: NOW, actor: A, candidates: [choice(expired)] });
  assert.equal(result.task.id, 'expired');
  assert.equal(result.action, 'takeover');
  assert.equal(result.expectedRevision, 7);
  assert.equal(result.assignmentId, expired.assignment.id);
  assert.equal(result.assignmentGeneration, 4);
  assert.match(result.reason, /explicit conditional takeover required/);
  assert.deepEqual(expired, before);
});

test('ranking is deterministic, honors allowed role IDs and resource bindings', () => {
  const a = task('a', 'one'), b = task('b', 'two');
  const registry = [role('one'), role('two'), role('machine', 'critical', { scope: 'resource', resource: 'x' })];
  const wrong = task('wrong', 'machine', { resource: 'y' });
  assert.deepEqual(rankRoleCandidates([choice(b), choice(a), choice(wrong), choice(a)], registry).map(item => item.task.id), ['a', 'b']);
  assert.deepEqual(rankRoleCandidates([choice(a), choice(b)], registry, { allowedRoleIds: ['two'] }).map(item => item.task.id), ['b']);
  assert.deepEqual(rankRoleCandidates([choice(a)], registry, { allowedRoleIds: [] }), []);
  assert.throws(() => rankRoleCandidates([{ roleId: 'one', task: b }], registry), { code: 'INVALID_ROLE_INPUT' });
});

test('allowed role eligibility also applies to an existing own continuation', () => {
  const own = task('own', 'excluded', { assignment: assigned(A) });
  const eligible = task('eligible', 'allowed');
  const registry = [role('excluded', 'critical'), role('allowed')];
  const result = recommendRoleTask([own, eligible], registry, {
    now: NOW, actor: A, allowedRoleIds: ['allowed'], candidates: [choice(eligible)],
  });
  assert.equal(result.task.id, 'eligible');
  assert.equal(result.action, 'claim');
  assert.equal(recommendRoleTask([own], registry, { now: NOW, actor: A, allowedRoleIds: [] }), null);
});

test('projections preserve complete source objects and validate snapshot inputs', () => {
  const tasks = [task('task', 'role', { assignment: assigned(A) })], registry = [role('role')];
  const before = JSON.stringify({ tasks, registry });
  summarizeRoles(tasks, registry, { now: NOW, actor: A });
  recommendRoleTask(tasks, registry, { now: NOW, actor: A, candidates: [] });
  assert.equal(JSON.stringify({ tasks, registry }), before);
  assert.throws(() => summarizeRoles(tasks, registry, { now: NaN }), { code: 'INVALID_ROLE_INPUT' });
  assert.throws(() => summarizeRoles([...tasks, ...tasks], registry, { now: NOW }), { code: 'INVALID_ROLE_INPUT' });
  assert.throws(() => summarizeRoles(tasks, registry, { now: NOW, actor: { sessionUuid: 'not-an-identity' } }), { code: 'INVALID_ROLE_INPUT' });
});

test('takeover advice preserves criticality ordering and the same retained operation', () => {
  const expired = task('expired-critical', 'urgent', { priority: 4, revision: 11, assignmentGeneration: 6,
    assignment: { ...assigned(B, NOW, 'previous-owner'), generation: 6 },
    state: 'blocked', blocker: 'reconciliation_required',
    run: { runId: 'original-unknown-run', state: 'unknown', receiptRef: 'fixture:original' } });
  const routine = task('routine', 'routine', { priority: 0, revision: 2, assignmentGeneration: 0 });
  const registry = [role('routine'), role('urgent', 'critical')];
  const before = structuredClone([expired, routine]);
  const result = recommendRoleTask([routine, expired], registry, {
    now: NOW, actor: A, candidates: [choice(routine), choice(expired)],
  });
  assert.equal(result.action, 'takeover');
  assert.equal(result.task, expired);
  assert.deepEqual(result.task.run, before[0].run);
  assert.deepEqual(result.task.assignment, before[0].assignment);
  assert.deepEqual([expired, routine], before);
});

test('observed claim fences retain both initial zero and a later unassigned generation', () => {
  for (const assignmentGeneration of [0, 8]) {
    const available = task('free', 'single', { revision: 13, assignmentGeneration });
    const result = recommendRoleTask([available], [role('single')], {
      now: NOW, actor: A, candidates: [choice(available)],
    });
    assert.equal(result.action, 'claim');
    assert.equal(result.expectedRevision, available.revision);
    assert.equal(result.assignmentId, null);
    assert.equal(result.assignmentGeneration, assignmentGeneration);
    assert.equal(result.task, available);
  }
});

test('missing or invalid generation stays unknown instead of becoming zero or a lease fallback', () => {
  for (const assignmentGeneration of [undefined, null, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '4']) {
    const expired = task('expired', 'single', { revision: 9,
      assignment: { ...assigned(B, NOW), generation: 4 },
      ...(assignmentGeneration === undefined ? {} : { assignmentGeneration }),
    });
    const before = structuredClone(expired);
    const result = recommendRoleTask([expired], [role('single')], {
      now: NOW, actor: A, candidates: [choice(expired)],
    });
    assert.equal(result.action, 'takeover', 'Advice does not add a new eligibility rule.');
    assert.equal(result.assignmentGeneration, null);
    assert.equal(result.expectedRevision, 9);
    assert.equal(result.assignmentId, expired.assignment.id);
    assert.equal(summarizeRoles([expired], [role('single')], { now: NOW })[0].openTasks[0].assignmentGeneration, null);
    assert.deepEqual(expired, before);
  }
});

test('L-01 only a verified expired unnamed lease with a matching generation frees a role seat', () => {
  const lease = { ...assigned(A, NOW, null), generation: 1 };
  const summarize = (assignment, now = NOW) => summarizeRoles([
    task('import', 'desk', { assignmentGeneration: 1, assignment }),
  ], [role('desk')], { now })[0];
  for (const id of [null, undefined]) {
    const assignment = { ...lease, id };
    assert.equal(summarize(assignment, NOW - 1).availableSlots, null);
    const row = summarize(assignment);
    assert.equal(row.status, 'stale');
    assert.equal(row.availableSlots, 1);
    assert.equal(row.unassignedTasks, 0);
    assert.equal(row.expiredAssignments, 1);
    assert.equal(row.openTasks[0].lastKnownAssignment.id, null);
    assert.equal(row.openTasks[0].lastKnownAssignment.sessionUuid, A.sessionUuid);
  }
  for (const change of [{ generation: undefined }, { generation: 2 }, { id: '' }, { id: false },
    { expiresAt: '2026-02-31' }, { holder: {} }, { expiresAt: undefined }]) {
    assert.equal(summarize({ ...lease, ...change }).availableSlots, null, JSON.stringify(change));
  }
});
