import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { canonicalJSON, openStore, readRolePolicy } from '../src/store.mjs';
import { recommendRoleTask, summarizeRoles } from '../src/roles.mjs';
import { encodeSqlString } from '../src/sqlite-utf8-strings.mjs';

const projectId = 'policy-store-integration';
const CHIEF = 'shift-chief-architect', KEEPER = 'shift-decision-keeper';
const A = { sessionUuid: '10000000-0000-4000-8000-000000000001', name: 'Coordinator A', role: 'coordinator' };
const B = { sessionUuid: '20000000-0000-4000-8000-000000000002', name: 'Coordinator B', role: 'coordinator' };
const context = (requestId, expectedPolicyRevision, actor = A) => ({ requestId, expectedPolicyRevision, actor });
const taskInput = id => ({ id, title: 'Policy integration task', acceptance: 'Complete retained behavior', role: null });
const taskContext = requestId => ({ actor: A, requestId, expectedRevision: null });
const policyInput = () => ({ upsert: [{ id: 'ops', capacity: 1 },
  { id: CHIEF, capacity: 1, criticality: 'critical' }, { id: KEEPER, capacity: 1, criticality: 'critical' }],
  coordinatorSessionUuids: [A.sessionUuid] });

const digest = request => createHash('sha256').update(canonicalJSON(request)).digest('hex');

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'shift-policy-store-'));
  const dbPath = join(root, 'state.sqlite');
  const handles = [];
  const options = { dbPath, projectId, rolePolicies: { [CHIEF]: { capacity: 1 }, [KEEPER]: { capacity: 1 } } };
  t.after(() => {
    let first;
    for (const handle of handles.reverse()) {
      try { handle.close(); } catch (cause) { first ??= cause; }
    }
    fs.rmSync(root, { recursive: true, force: true });
    if (first) throw first;
  });
  return {
    ...options,
    hold(store, actor = A, roleId = CHIEF) {
      const id = 'authority-' + actor.sessionUuid;
      const creation = store.createTask({ id, title: 'Actual policy authority',
        acceptance: 'Keep the held role authoritative.', role: roleId },
      { actor, requestId: id + '-create', expectedRevision: null });
      assert.deepEqual(creation.target, { kind: 'task', id });
      const created = store.getTask(id);
      assert.equal(created.revision, creation.revision);
      const claim = store.claimTask(id, {}, { actor, requestId: id + '-claim', expectedRevision: created.revision,
        assignmentId: null, assignmentGeneration: created.assignmentGeneration });
      const held = store.getTask(id);
      assert.equal(held.revision, claim.revision);
      assert.equal(held.assignment.id, claim.result.assignmentId);
      assert.equal(held.assignment.holder.sessionUuid, actor.sessionUuid);
      return held;
    },
    open(extra = {}) {
      const handle = openStore({
        ...options, authorize: () => true,
        rolePolicyAuthority: { roleIds: [CHIEF, KEEPER], bootstrapCoordinatorSessionUuids: [A.sessionUuid] },
        ...extra,
      });
      handles.push(handle);
      return handle;
    },
  };
}

test('retained unassigned resource drift cannot hide a claimable task of the same role', t => {
  const f = fixture(t), now = 2_000_000_000_000;
  const owner = f.open({ initialize: true, now: () => now });
  f.hold(owner);
  const policy = policyInput();
  policy.upsert.push({ id: 'fallback', criticality: 'low' });
  owner.updateRolePolicy(policy, context('start-wide', null));
  for (const [id, role, resource] of [
    ['previous', 'ops', 'old-machine'], ['eligible', 'ops', 'new-machine'], ['other', 'fallback', null],
  ]) owner.createTask({ ...taskInput(id), role, resource }, taskContext('create-' + id));
  owner.updateRolePolicy({ upsert: [{ id: 'ops', scope: 'resource',
    resource: 'new-machine', criticality: 'critical' }] }, context('limit-scope', 1));
  const reader = f.open({ now: () => now, readOnly: true });
  const before = owner.events().items;
  const view = reader.getRoleContext(['ops', 'fallback'], { actor: B });
  const options = { now, actor: B, candidates: view.candidates };
  const registry = view.rolePolicy.roles;
  const summary = () => summarizeRoles(view.tasks, registry, options).find(row => row.id === 'ops');
  const row = summary();
  assert.equal(row.resourceMismatches, 1);
  assert.equal(row.status, 'unknown', 'Public coverage must retain the off-resource warning.');
  assert.equal(row.availableSlots, null);
  assert.equal(view.candidates[0].task.id, 'eligible');
  assert.equal(reader.nextTask({ role: 'ops', actor: B }).id, 'eligible');
  const advise = (tasks, extra) => recommendRoleTask(tasks, registry, { ...options, ...extra })?.task.id ?? null;
  const selected = [advise(view.tasks), advise(view.tasks, { allowedRoleIds: ['ops'] })];
  const previous = view.tasks.find(card => card.id === 'previous');
  assert.equal(previous.assignment, null);
  for (const patch of [{ assignment: undefined }, { assignment: { id: 'incomplete' } },
    { resource: undefined }, { resource: '' }, { resource: 'bad name' },
    { run: { runId: 'previous-operation', state: 'unknown' } },
    { state: 'unrecognized' }, { assignment: { id: 'retained', holder: A,
      expiresAt: new Date(now + 1000).toISOString() } }]) {
    const uncertain = view.tasks.map(task => task.id === previous.id ? { ...task, ...patch } : task);
    assert.equal(advise(uncertain), 'other');
  }
  assert.equal(advise(view.tasks, { candidates: [{ roleId: 'ops', task: previous }] }), null);
  assert.deepEqual(summary(), row);
  assert.deepEqual(owner.events().items, before);
  const claim = requestId => ({ actor: B, requestId, expectedRevision: 1,
    assignmentId: null, assignmentGeneration: 0 });
  assert.throws(() => owner.claimTask('previous', {}, claim('wrong')), { code: 'ROLE_RESOURCE_MISMATCH' });
  assert.equal(owner.getRequest('wrong'), null);
  const receipt = owner.claimTask('eligible', {}, claim('right'));
  assert.equal(receipt.target.id, 'eligible');
  assert.equal(owner.getTask('eligible').assignment.holder.sessionUuid, B.sessionUuid);
  assert.equal(owner.getTask('previous').assignment, null);
  assert.equal(owner.events().items.length, before.length + 1);
  t.diagnostic('Observed ' + JSON.stringify(selected) + ' vs committed ' + receipt.target.id);
  assert.deepEqual(selected, ['eligible', 'eligible']);
});

test('effective role-policy reads never initialize or activate constructor configuration', t => {
  const f = fixture(t);
  assert.throws(() => readRolePolicy({ dbPath: f.dbPath, projectId, initialize: true }), { code: 'NOT_INITIALIZED' });
  assert.equal(fs.existsSync(f.dbPath), false);
  const store = f.open({ initialize: true, rolePolicies: { ops: { capacity: 7 } }, rolePolicyAuthority: {} });
  const unknown = { projectId, header: null, roles: [] };
  assert.deepEqual(store.getRolePolicy(), unknown);
  assert.deepEqual(readRolePolicy({ dbPath: f.dbPath, projectId, rolePolicies: { ops: { capacity: 9 } } }), unknown);
  assert.throws(() => store.updateRolePolicy(policyInput(), { actor: A, requestId: 'missing-policy-revision' }),
    { code: 'ROLE_POLICY_REVISION_REQUIRED' });
  assert.throws(() => store.updateRolePolicy(policyInput(), context('proposed-grants-cannot-bootstrap', null)),
    { code: 'NOT_AUTHORIZED' });
  assert.deepEqual(store.getRolePolicy(), unknown);
  assert.deepEqual(store.events().items, []);
  assert.equal(store.getRequest('proposed-grants-cannot-bootstrap'), null);
  assert.throws(() => store.getRolePolicy({ roleIds: ['ops', 'ops'] }), { code: 'INVALID_INPUT' });
});

test('policy history and replay survive held-role revocation and UUID metadata changes', t => {
  const f = fixture(t);
  let approvals = 0;
  const store = f.open({ initialize: true, authorize: ({ action }) => {
    if (action === 'role_policy_update') approvals++;
    return true;
  } });
  const heldA = f.hold(store);
  f.hold(store, B, KEEPER);
  const seedInput = policyInput(), seedContext = context('policy-seed', null);
  const first = store.updateRolePolicy(seedInput, seedContext, { includeOutcome: true });
  assert.equal(first.replayed, false);
  assert.deepEqual(first.result.target, { kind: 'role_policy', id: projectId });
  assert.equal(first.result.revision, 1);
  assert.deepEqual(first.result.result, { policyRevision: 1, roleCount: 3, changedCount: 3, removedCount: 0 });
  const initial = store.getRolePolicy();
  assert.equal(initial.header.revision, 1);
  assert.equal(initial.header.roleCount, 3);
  assert.deepEqual(initial.roles.map(role => role.id), ['ops', CHIEF, KEEPER]);
  const changed = store.updateRolePolicy({
    upsert: [{ id: 'ops', capacity: 2 }], coordinatorSessionUuids: [B.sessionUuid],
  }, context('policy-new-coordinator', 1));
  assert.equal(changed.result.policyRevision, 2);
  assert.equal(store.getRolePolicy().header.revision, 2);
  assert.equal(approvals, 2);
  assert.deepEqual(store.updateRolePolicy(seedInput, seedContext, { includeOutcome: true }),
    { result: first.result, replayed: true });
  assert.equal(approvals, 2, 'Historical receipt must precede current grants and hooks.');
  assert.throws(() => store.updateRolePolicy({ ...seedInput, upsert: [{ id: 'ops', capacity: 3 }] }, seedContext),
    { code: 'REQUEST_ID_CONFLICT' });
  store.releaseTask(heldA.id, { reason: 'Revoke the actual Chief assignment.', nextAction: 'Retain historical authority.' },
    { actor: B, requestId: 'release-held-chief', expectedRevision: heldA.revision,
      assignmentId: heldA.assignment.id, assignmentGeneration: heldA.assignmentGeneration });
  assert.throws(() => store.updateRolePolicy({ upsert: [{ id: 'ops', capacity: 3 }] }, context('old-grant', 2)),
    { code: 'NOT_AUTHORIZED' });
  const removed = store.updateRolePolicy({ remove: ['ops', 'already-absent'] }, context('remove-last-role', 2, B));
  assert.equal(removed.result.roleCount, 2);
  assert.equal(removed.result.policyRevision, 3);
  assert.equal(removed.result.removedCount, 1);
  const { header } = store.getRolePolicy();
  assert.equal(header.revision, removed.revision);
  assert.equal(header.roleCount, removed.result.roleCount);
  assert.deepEqual(store.getRolePolicy().roles.map(role => role.id), [CHIEF, KEEPER]);
  const bootstrapAgain = f.open({ rolePolicyAuthority: { initializationAuthorized: true } });
  assert.throws(() => bootstrapAgain.updateRolePolicy({ upsert: [{ id: 'wrong' }] }, context('no-reset-of-grants', 3, B)),
    { code: 'NOT_AUTHORIZED' });
  const receipt = store.getRequest('policy-seed');
  assert.deepEqual(receipt.result, first.result);
  assert.equal(receipt.digest, digest({
    projectId, operation: 'role_policy_update', actor: A, expectedPolicyRevision: null, input: seedInput,
  }));
  const events = store.events().items.filter(event => event.subjectKind === 'role_policy');
  assert.equal(events.length, 3);
  assert.equal(events[0].seq, first.result.eventSeq);
  assert.deepEqual(events[0].details.changedRoleIds, ['ops', CHIEF, KEEPER]);
  assert.equal(events[2].seq, removed.eventSeq);
  assert.deepEqual(events[2].details.removedRoleIds, ['ops']);
  assert.ok(events.every(event => event.subjectKind === 'role_policy' && event.taskId === null));
  assert.deepEqual(events.map(event => [event.beforeRevision, event.afterRevision]), [[null, 1], [1, 2], [2, 3]]);
  const reopened = f.open();
  assert.deepEqual(reopened.getRolePolicy({ roleIds: [] }), { projectId, header, roles: [] });
  assert.deepEqual(reopened.updateRolePolicy(seedInput, seedContext), first.result);
});

test('policy and task mutations share one retained writer and one cached replan', t => {
  const f = fixture(t), initial = f.open({ initialize: true }), peer = f.open();
  f.hold(initial);
  const baseline = initial.events().items.length;
  let approvals = 0;
  const store = f.open({ authorize: ({ action }) => {
    if (action === 'role_policy_update') {
      approvals++;
      if (approvals === 1) peer.createTask(taskInput('peer-unrelated'), taskContext('peer-create'));
    }
    return true;
  } });
  const exec = DatabaseSync.prototype.exec;
  const writers = new Map(), domains = new Map();
  DatabaseSync.prototype.exec = function (sql, ...args) {
    const result = exec.call(this, sql, ...args);
    if (sql === 'BEGIN IMMEDIATE') writers.set(this, (writers.get(this) ?? 0) + 1);
    if (sql.startsWith('SAVEPOINT shift_writer_domain_')) domains.set(this, (domains.get(this) ?? 0) + 1);
    return result;
  };
  let result;
  try { result = store.updateRolePolicy(policyInput(), context('retained-policy-writer', null)); }
  finally { DatabaseSync.prototype.exec = exec; }
  assert.equal(approvals, 1, 'No external callback may rerun under the retained writer.');
  assert.deepEqual([...writers.values()].sort(), [2, 2], 'The peer and policy update each register and acquire one domain writer.');
  assert.deepEqual([...domains.values()].sort(), [1, 1], 'Each cached plan retains exactly one actual domain writer.');
  assert.deepEqual([...domains.keys()], [...writers.keys()]);
  assert.equal(result.eventSeq, baseline + 2);
  assert.equal(result.result.policyRevision, 1);
  assert.equal(initial.getTask('peer-unrelated').revision, 1);
  assert.deepEqual(store.events().items.slice(baseline).map(event => event.details.requestId), ['peer-create', 'retained-policy-writer']);
  assert.deepEqual(store.updateRolePolicy(policyInput(), context('retained-policy-writer', null)), result);
  assert.equal(approvals, 1);
});

test('a concurrent policy revision or grant change refuses rather than rebasing an update', t => {
  const f = fixture(t), seed = f.open({ initialize: true });
  f.hold(seed);
  f.hold(seed, B, KEEPER);
  seed.updateRolePolicy(policyInput(), context('race-seed', null));
  const peer = f.open();
  let approvals = 0;
  const store = f.open({ authorize: ({ action }) => {
    if (action === 'role_policy_update') {
      approvals++;
      peer.updateRolePolicy({ coordinatorSessionUuids: [B.sessionUuid] }, context('peer-grants', 1));
    }
    return true;
  } });
  assert.throws(() => store.updateRolePolicy({ upsert: [{ id: 'uncommitted', capacity: 5 }] }, context('stale-policy', 1)),
    { code: 'ROLE_POLICY_REVISION_CONFLICT' });
  assert.equal(approvals, 1);
  assert.equal(store.getRequest('stale-policy'), null);
  const current = store.getRolePolicy();
  assert.equal(current.header.revision, 2);
  assert.deepEqual(current.header.coordinatorSessionUuids, [B.sessionUuid]);
  assert.deepEqual(current.roles.map(role => role.id), ['ops', CHIEF, KEEPER]);
  const next = peer.updateRolePolicy({ upsert: [{ id: 'after-refusal' }] }, context('peer-after-refusal', 2, B));
  assert.equal(next.result.policyRevision, 3);
});

test('task plans guard observed policy without adding policy fields to historical task intent', t => {
  const f = fixture(t), seed = f.open({ initialize: true });
  f.hold(seed);
  seed.updateRolePolicy(policyInput(), context('task-guard-seed', null));
  const existingInput = taskInput('preserved-task');
  seed.createTask(existingInput, taskContext('historical-task-intent'));
  assert.equal(seed.getRequest('historical-task-intent').digest, digest({
    projectId, operation: 'create', targetId: null, actor: A, expectedRevision: null,
    assignmentId: null, input: existingInput,
  }));
  const peer = f.open();
  let approvals = 0;
  const store = f.open({ authorize: ({ action }) => {
    if (action === 'create') {
      approvals++;
      peer.updateRolePolicy({ upsert: [{ id: 'ops', capacity: 2 }] }, context('task-race-policy', 1));
    }
    return true;
  } });
  assert.throws(() => store.createTask(taskInput('must-stay-absent'), taskContext('refused-task')),
    { code: 'ROLE_POLICY_REVISION_CONFLICT' });
  assert.equal(approvals, 1);
  assert.equal(store.getRequest('refused-task'), null);
  assert.throws(() => store.getTask('must-stay-absent'), { code: 'TASK_NOT_FOUND' });
  assert.equal(store.getTask('preserved-task').revision, 1);
});

test('a task absence observed by a policy hook remains fenced during cached retry', t => {
  const f = fixture(t), seed = f.open({ initialize: true }), peer = f.open();
  f.hold(seed);
  const baseline = seed.events().items.length;
  let approvals = 0, store;
  store = f.open({ authorize: ({ action }) => {
    if (action === 'role_policy_update') {
      approvals++;
      assert.throws(() => store.getTask('observed-missing'), { code: 'TASK_NOT_FOUND' });
      peer.createTask(taskInput('observed-missing'), taskContext('peer-observed-create'));
    }
    return true;
  } });
  assert.throws(() => store.updateRolePolicy(policyInput(), context('fenced-policy', null)),
    error => error.code === 'STORE_BUSY' && error.details.retryable === false && error.details.taskId === 'observed-missing');
  assert.equal(approvals, 1);
  assert.equal(seed.getRolePolicy().header, null);
  assert.equal(seed.getRequest('fenced-policy'), null);
  assert.deepEqual(seed.events().items.slice(baseline).map(event => event.details.requestId), ['peer-observed-create']);
});

test('a collection observed by a policy hook requires an explicit fresh attempt after change', t => {
  const f = fixture(t), seed = f.open({ initialize: true }), peer = f.open();
  f.hold(seed);
  const baseline = seed.events().items.length;
  let approvals = 0, store;
  store = f.open({ authorize: ({ action }) => {
    if (action === 'role_policy_update') {
      approvals++;
      store.events();
      if (approvals === 1) peer.createTask(taskInput('event-collection-peer'), taskContext('event-collection-create'));
    }
    return true;
  } });
  const input = policyInput(), ctx = context('collection-policy', null);
  assert.throws(() => store.updateRolePolicy(input, ctx),
    error => error.code === 'STORE_BUSY' && error.details.retryable === false);
  assert.equal(approvals, 1);
  assert.equal(seed.getRolePolicy().header, null);
  assert.equal(seed.getRequest(ctx.requestId), null);
  const fresh = store.updateRolePolicy(input, ctx);
  assert.equal(approvals, 2);
  assert.equal(fresh.eventSeq, baseline + 2);
  assert.equal(fresh.result.policyRevision, 1);
});

test('a reduced durable capacity respects the renewed seat through both expiry boundaries', t => {
  const f = fixture(t);
  const candidate = { sessionUuid: '30000000-0000-4000-8000-000000000003', name: 'Next worker' };
  let now = 2_000_000_000_000;
  const clock = { leaseMs: 10_000, now: () => now };
  const owner = f.open({ ...clock, initialize: true }), client = f.open(clock);
  f.hold(owner);
  const policy = policyInput();
  policy.upsert[0].capacity = 3;
  owner.updateRolePolicy(policy, context('three-seats', null));
  const claim = (actor, requestId) => ({ actor, requestId, expectedRevision: 1,
    assignmentId: null, assignmentGeneration: 0 });
  for (const id of ['first', 'second', 'waiting']) {
    owner.createTask({ ...taskInput(id), role: 'ops' }, taskContext('create-' + id));
  }
  owner.claimTask('first', {}, claim(A, 'hold-first'));
  owner.claimTask('second', {}, claim(B, 'hold-second'));
  const first = owner.getTask('first'), second = owner.getTask('second'), waiting = owner.getTask('waiting');
  const observe = (revision, holders, status, free) => {
    const view = client.getRoleContext(['ops'], { actor: candidate });
    const options = { now, actor: candidate, candidates: view.candidates };
    assert.equal(view.rolePolicy.header.revision, revision);
    const row = summarizeRoles(view.tasks, view.rolePolicy.roles, options).find(item => item.id === 'ops');
    assert.equal(row.status, status);
    assert.equal(row.availableSlots, free);
    assert.deepEqual(row.holders.map(item => item.sessionUuid), holders.map(actor => actor.sessionUuid));
    const next = recommendRoleTask(view.tasks, view.rolePolicy.roles, options);
    const expected = free ? waiting.id : null;
    assert.equal(next?.task.id ?? null, expected);
    assert.equal(client.nextTask({ role: 'ops', actor: candidate })?.id ?? null, expected);
  };
  now += 1000;
  const renew = { actor: A, requestId: 'first-renew', expectedRevision: first.revision,
    assignmentId: first.assignment.id, assignmentGeneration: first.assignmentGeneration, expectedRenewalNumber: 0 };
  const progress = { progress: 'Still using the first seat.', evidence: 'fixture:one' };
  const receipt = owner.renewTask('first', progress, renew);
  const renewed = owner.getTask('first'), baseline = client.events().items;
  assert.equal(renewed.revision, first.revision);
  assert.equal(renewed.assignment.renewalNumber, 1);
  assert.equal(receipt.eventSeq, null);
  observe(1, [A, B], 'understaffed', 1);

  // The recommendation and the first claim observation both see a free
  // third seat. A different connection commits the reduction before dispatch.
  let changes = 0;
  const contender = f.open({ ...clock, authorize: ({ action }) => {
    assert.equal(action, 'claim');
    assert.equal(++changes, 1);
    owner.updateRolePolicy({ upsert: [{ id: 'ops', capacity: 1 }] }, context('reduce', 1));
    return true;
  } });
  const stale = claim(candidate, 'old-recommendation');
  assert.throws(() => contender.claimTask('waiting', {}, stale), { code: 'ROLE_POLICY_REVISION_CONFLICT' });
  assert.equal(changes, 1);
  assert.equal(owner.getRequest(stale.requestId), null);
  assert.deepEqual(owner.getTask('waiting'), waiting);
  const history = client.events().items;
  assert.deepEqual(history.slice(0, -1), baseline);
  assert.equal(history.at(-1).details.requestId, 'reduce');
  observe(2, [A, B], 'over_capacity', 0);
  const denied = actor => {
    const ctx = claim(actor, 'denied-' + actor.name + '-' + now);
    assert.throws(() => client.claimTask('waiting', {}, ctx), { code: 'ROLE_BUSY' });
    assert.equal(owner.getRequest(ctx.requestId), null);
    assert.deepEqual(owner.getTask('waiting'), waiting);
  };
  denied(A);
  denied(candidate);
  now = Date.parse(second.assignment.expiresAt);
  observe(2, [A], 'covered', 0);
  denied(candidate);
  now = Date.parse(renewed.assignment.expiresAt);
  observe(2, [], 'stale', 1);
  assert.deepEqual(client.events().items, history);
  client.claimTask('waiting', {}, claim(candidate, 'new-recommendation'));
  observe(2, [candidate], 'covered', 0);
  assert.deepEqual(client.renewTask('first', progress, renew), receipt);
  assert.deepEqual(client.getTask('first'), renewed);
  assert.deepEqual(client.getTask('second'), second);
  assert.equal(client.getTask('waiting').assignment.holder.sessionUuid, candidate.sessionUuid);
  assert.equal(client.events().items.length, history.length + 1);
});

test('lost policy COMMIT reply reconciles the same durable receipt after writer cleanup', t => {
  const f = fixture(t), store = f.open({ initialize: true });
  f.hold(store);
  const baseline = store.events().items.length;
  const exec = DatabaseSync.prototype.exec, prepare = DatabaseSync.prototype.prepare, writing = new WeakMap();
  let injected = false, writers = 0, domainStarts = 0, admissionCommits = 0, domainCommits = 0, writersAfterLoss = 0;
  DatabaseSync.prototype.exec = function (sql, ...args) {
    if (sql === 'BEGIN IMMEDIATE' && injected) writersAfterLoss++;
    const wasWriter = writing.get(this) === true;
    const targetCommit = sql === 'COMMIT' && wasWriter
      && prepare.call(this, 'SELECT request_id FROM receipts WHERE request_id=?').get(encodeSqlString('policy-lost-reply'));
    const result = exec.call(this, sql, ...args);
    if (sql === 'BEGIN IMMEDIATE') { writing.set(this, true); writers++; }
    if (sql.startsWith('SAVEPOINT shift_writer_domain_')) domainStarts++;
    if (sql === 'COMMIT' || sql === 'ROLLBACK') writing.delete(this);
    if (sql === 'COMMIT' && wasWriter && !targetCommit) admissionCommits++;
    if (sql === 'COMMIT' && wasWriter && targetCommit && !injected) {
      domainCommits++;
      injected = true;
      throw Object.assign(new Error('Synthetic lost reply after actual SQLite COMMIT.'), { code: 'ERR_SQLITE_ERROR', errcode: 10 });
    }
    return result;
  };
  const input = policyInput(), ctx = context('policy-lost-reply', null);
  let result;
  try { result = store.updateRolePolicy(input, ctx, { includeOutcome: true }); }
  finally { DatabaseSync.prototype.exec = exec; }
  assert.equal(injected, true);
  assert.equal(writers, 2);
  assert.equal(domainStarts, 1);
  assert.equal(admissionCommits, 1);
  assert.equal(domainCommits, 1);
  assert.equal(writersAfterLoss, 0, 'No writer may follow an uncertain domain COMMIT.');
  assert.equal(result.replayed, true);
  assert.equal(result.result.eventSeq, baseline + 1);
  assert.equal(store.events().items.length, baseline + 1);
  assert.deepEqual(store.getRequest(ctx.requestId).result, result.result);
  assert.deepEqual(store.updateRolePolicy(input, ctx, { includeOutcome: true }), result);
  const reopened = f.open();
  assert.equal(result.result.result.policyRevision, 1);
  assert.equal(reopened.getRolePolicy().header.revision, result.result.revision);
  assert.deepEqual(reopened.getRequest(ctx.requestId).result, result.result);
});
