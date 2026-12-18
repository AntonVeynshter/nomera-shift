// Owner controls for held roles and durable role administration.
// Real temporary SQLite stores only; no project profile or live authority is modified.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { importStore } from '../src/sqlite-import.mjs';
import { recommendRoleTask, roleJoinClaimInput, summarizeRoles } from '../src/roles.mjs';
import { joinRole } from '../src/role-join.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { isDefiniteTaskRefusal } from '../src/task-operations.mjs';

const NOW = 2_000_000_000_000, LEASE = 10_000;
const CHIEF = 'shift-chief-architect', KEEPER = 'shift-decision-keeper';
const BACKUP = 'shift-decision-keeper-backup';
const actors = ['a', 'b', 'c', 'd'].map((letter, index) => ({
  sessionUuid: letter + '0000000-0000-4000-8000-' + String(index + 1).padStart(12, '0'),
  name: 'Domain actor ' + letter, role: CHIEF,
}));
const [A, B, C, D] = actors;
const authorityRoles = () => [
  { id: CHIEF, capacity: 1, criticality: 'critical' },
  { id: KEEPER, capacity: 1, criticality: 'critical' },
];
const policy = roles => ({ upsert: [...authorityRoles(), ...roles] });

function freshTask(store, receipt) {
  assert.equal(receipt.target.kind, 'task');
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  assert.equal(task.state, receipt.result.state);
  return task;
}

function fixture(t, overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-held-role-policy-'));
  const dbPath = join(directory, 'coordination.sqlite'), projectId = 'held-role-policy-fixture';
  const handles = new Set(), taskIds = [];
  let now = NOW, request = 0, taskNumber = 0, allowed = true, policyCalls = 0;
  const options = { dbPath, projectId, now: () => now, leaseMs: LEASE,
    rolePolicies: { [CHIEF]: { capacity: 1 }, [KEEPER]: { capacity: 1 }, ops: { capacity: 1 },
      low: { capacity: 5, criticality: 'critical' }, high: { capacity: 5, criticality: 'low' },
      [BACKUP]: { capacity: 1 }, scoped: { capacity: 1 } },
    rolePolicyAuthority: { roleIds: [CHIEF, KEEPER] },
    authorize: ({ action }) => { if (action === 'role_policy_update') policyCalls++; return allowed; },
    ...overrides };
  t.after(() => {
    const errors = [];
    for (const handle of handles) { try { handle.close(); } catch (error) { errors.push(error); } }
    try { rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Held-role policy fixture cleanup failed.');
  });
  const f = {
    directory, dbPath, projectId,
    open(extra = {}) { const store = openStore({ ...options, ...extra }); handles.add(store); return store; },
    advance(amount) { now += amount; }, deny() { allowed = false; },
    policyCalls() { return policyCalls; },
    context(actor = A, task) {
      return { actor, requestId: 'domain-request-' + ++request, ...(task ? {
        expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
        assignmentGeneration: task.assignmentGeneration,
      } : { expectedRevision: null }) };
    },
    policyContext(expectedPolicyRevision, actor = A) {
      return { actor, requestId: 'domain-policy-' + ++request, expectedPolicyRevision };
    },
    create(input = {}, actor = A, store = f.store) {
      const task = freshTask(store, store.createTask({ id: 'domain-task-' + ++taskNumber,
        title: 'Exercise a real domain boundary', acceptance: 'Preserve durable authorization and replay.',
        role: null, ...input }, f.context(actor)));
      taskIds.push(task.id); return task;
    },
    claim(task, actor = A, store = f.store) {
      return freshTask(store, store.claimTask(task.id, {}, f.context(actor, task)));
    },
    hold(role = CHIEF, actor = A, store = f.store) {
      return f.claim(f.create({ role }, actor, store), actor, store);
    },
    snapshot(store = f.store) {
      return { policy: store.getRolePolicy(), tasks: taskIds.map(id => store.getTask(id)),
        events: store.events({ limit: 1000 }).items };
    },
  };
  f.store = f.open({ initialize: true });
  return f;
}

function refusePolicy(f, input, context, code = 'NOT_AUTHORIZED', store = f.store) {
  const before = f.snapshot(store);
  assert.throws(() => store.updateRolePolicy(input, context), { code });
  assert.deepEqual(f.snapshot(store), before, 'A refused policy request changes no task, policy or event.');
  assert.equal(store.getRequest(context.requestId), null);
}

function refuseClaim(f, task, actor, code, store = f.store) {
  const context = f.context(actor, task), before = f.snapshot(store);
  assert.throws(() => store.claimTask(task.id, {}, context), { code });
  assert.deepEqual(f.snapshot(store), before, 'A refused assignment changes no task, policy or event.');
  assert.equal(store.getRequest(context.requestId), null);
}

function importWithExpiry(f, held, expiry) {
  return importWithChange(f, held, task => {
    if (expiry === 'missing') delete task.assignment.expiresAt;
    else task.assignment.expiresAt = 'not-a-date';
  });
}

function importWithChange(f, held, change) {
  f.store.close();
  const bridge = createSqliteClient({ dbPath: f.dbPath, projectId: f.projectId });
  let document;
  try { document = bridge.call('export'); } finally { bridge.close(); }
  const retained = structuredClone(document.receipts);
  assert.ok(retained.length > 0);
  const cards = document.tasks.map(entry => entry.task);
  const target = cards.find(task => task.assignment?.id === held.assignment.id);
  assert.ok(target);
  change(target);
  assert.deepEqual(document.receipts, retained);
  const dbPath = join(f.directory, 'received.sqlite');
  assert.deepEqual(importStore({ dbPath, projectId: f.projectId, data: document }),
    { projectId: f.projectId, imported: true });
  f.store = f.open({ dbPath });
  for (const receipt of retained) {
    assert.deepEqual(f.store.getRequest(receipt.requestId).result, receipt);
  }
  return f.store;
}

test('header-null legacy admission stays ordinary and never activates a durable policy', t => {
  const f = fixture(t), task = f.create({ role: 'ops' });
  assert.deepEqual(f.store.getRolePolicy(), { projectId: f.projectId, header: null, roles: [] });
  const held = f.claim(task, B);
  assert.equal(held.assignment.holder.sessionUuid, B.sessionUuid);
  assert.equal(f.store.getRolePolicy().header, null);
  assert.equal(f.store.events().items.some(event => event.subjectKind === 'role_policy'), false);
  refusePolicy(f, policy([]), f.policyContext(null, B));
});

test('UUIDs, initialization flags, titles and a backup role never replace the configured held primary', t => {
  const f = fixture(t, { rolePolicyAuthority: { roleIds: [CHIEF, KEEPER],
    initializationAuthorized: true, bootstrapCoordinatorSessionUuids: [A.sessionUuid] } });
  const input = { ...policy([]), coordinatorSessionUuids: [A.sessionUuid] };
  refusePolicy(f, input, f.policyContext(null));
  f.hold(BACKUP);
  refusePolicy(f, input, f.policyContext(null));
  f.hold(CHIEF);
  const noBinding = f.open({ rolePolicyAuthority: {
    initializationAuthorized: true, bootstrapCoordinatorSessionUuids: [A.sessionUuid] } });
  refusePolicy(f, input, f.policyContext(null), 'NOT_AUTHORIZED', noBinding);
  const granted = f.store.updateRolePolicy(input, f.policyContext(null));
  assert.equal(granted.result.policyRevision, 1);
  assert.equal(f.store.getRolePolicy().header.revision, granted.revision);
});

test('an actual keeper can administer with only the trusted role binding and explicit action approval', t => {
  const f = fixture(t);
  const held = f.hold(KEEPER, B), input = policy([{ id: 'new-role', capacity: 3 }]);
  const context = f.policyContext(null, B);
  const result = f.store.updateRolePolicy(input, context);
  assert.equal(result.result.policyRevision, 1);
  assert.deepEqual(result.target, { kind: 'role_policy', id: f.projectId });
  const { header } = f.store.getRolePolicy();
  assert.equal(header.revision, result.revision);
  assert.deepEqual(header.coordinatorSessionUuids, []);
  const event = f.store.events({ limit: 100 }).items.at(-1);
  assert.deepEqual(event.details.authority, { roleId: KEEPER, taskId: held.id,
    assignmentId: held.assignment.id, assignmentGeneration: held.assignmentGeneration,
    validUntilMs: NOW + LEASE });
  const receipt = f.store.getRequest(context.requestId);
  assert.deepEqual(receipt.result, result);
  assert.equal(receipt.digest, createHash('sha256').update(canonicalJSON(
    { projectId: f.projectId, operation: 'role_policy_update', actor: B,
      expectedPolicyRevision: null, input })).digest('hex'));
});

for (const expiry of ['missing', 'invalid']) {
  test('an imported authority assignment with ' + expiry + ' expiry cannot create its first policy', t => {
    const f = fixture(t), held = f.hold();
    importWithExpiry(f, held, expiry);
    assert.equal(f.store.getTask(held.id).assignment.id, held.assignment.id);
    refusePolicy(f, policy([]), f.policyContext(null));
  });
}

test('a genuinely expired authority assignment refuses fresh administration without effects', t => {
  const f = fixture(t); f.hold();
  f.store.updateRolePolicy(policy([]), f.policyContext(null));
  f.advance(LEASE);
  refusePolicy(f, policy([{ id: 'expired-proposal' }]), f.policyContext(1));
});

test('durable seats, criticality and retirement affect the same handle despite conflicting constructor policy', t => {
  const f = fixture(t); f.hold();
  const low = f.create({ role: 'low', priority: 0 }), high = f.create({ role: 'high', priority: 4 });
  const first = f.create({ role: 'ops' }), second = f.create({ role: 'ops' }), third = f.create({ role: 'ops' });
  f.store.updateRolePolicy(policy([{ id: 'ops', capacity: 1 },
    { id: 'low', criticality: 'low' }, { id: 'high', criticality: 'critical' }]), f.policyContext(null));
  assert.equal(f.store.nextTask({ actor: D }).id, high.id);
  const heldB = f.claim(first, B);
  refuseClaim(f, second, C, 'ROLE_BUSY');
  f.store.updateRolePolicy({ upsert: [{ id: 'ops', capacity: 2 },
    { id: 'low', criticality: 'critical' }, { id: 'high', criticality: 'low' }] }, f.policyContext(1));
  const heldC = f.claim(second, C);
  assert.equal(f.store.nextTask({ actor: D }).id, low.id);
  f.store.updateRolePolicy({ upsert: [{ id: 'ops', capacity: 1 }] }, f.policyContext(2));
  assert.deepEqual(f.store.getTask(first.id), heldB);
  assert.deepEqual(f.store.getTask(second.id), heldC);
  refuseClaim(f, third, D, 'ROLE_BUSY');
  f.store.updateRolePolicy({ remove: ['ops'] }, f.policyContext(3));
  refuseClaim(f, third, D, 'ROLE_NOT_CONFIGURED');
  assert.equal(f.store.nextTask({ actor: D, role: 'ops' }), null);
  const reopened = f.open({ rolePolicies: { ops: { capacity: 99, criticality: 'critical' } } });
  assert.equal(reopened.getRolePolicy({ roleIds: ['ops'] }).roles.length, 0);
  refuseClaim(f, third, D, 'ROLE_NOT_CONFIGURED', reopened);
  assert.deepEqual(f.store.getTask(first.id), heldB);
  assert.deepEqual(f.store.getTask(second.id), heldC);
});

test('self-retirement preserves an alternate authority, denies the former actor and preserves exact historical replay', t => {
  const f = fixture(t); f.hold();
  const named = f.create({ role: CHIEF }), roleless = f.create();
  const seedInput = { upsert: authorityRoles(), coordinatorSessionUuids: [A.sessionUuid] };
  const seedContext = f.policyContext(null), seed = f.store.updateRolePolicy(seedInput, seedContext);
  const retireInput = { remove: [CHIEF] }, retireContext = f.policyContext(1);
  const retired = f.store.updateRolePolicy(retireInput, retireContext);
  assert.equal(retired.result.roleCount, 1);
  assert.equal(f.store.getRolePolicy().header.roleCount, 1);
  assert.deepEqual(f.store.getRolePolicy().roles.map(role => role.id), [KEEPER]);
  refusePolicy(f, seedInput, f.policyContext(2));
  refuseClaim(f, named, B, 'ROLE_NOT_CONFIGURED');
  const reopened = f.open({ rolePolicies: { [CHIEF]: { capacity: 99, criticality: 'critical' } } });
  refuseClaim(f, named, B, 'ROLE_NOT_CONFIGURED', reopened);
  assert.equal(reopened.nextTask({ actor: B, role: CHIEF }), null);
  assert.equal(f.claim(roleless, B, reopened).assignment.holder.sessionUuid, B.sessionUuid);
  const receipts = [f.store.getRequest(seedContext.requestId), f.store.getRequest(retireContext.requestId)];
  const before = f.snapshot(), approvals = f.policyCalls();
  f.advance(LEASE + 1); f.deny();
  assert.deepEqual(reopened.updateRolePolicy(seedInput, seedContext), seed);
  assert.deepEqual(reopened.updateRolePolicy(retireInput, retireContext), retired);
  assert.equal(f.policyCalls(), approvals, 'Historical replay must not call fresh authorization.');
  assert.deepEqual(f.snapshot(), before);
  assert.deepEqual([f.store.getRequest(seedContext.requestId), f.store.getRequest(retireContext.requestId)], receipts);
  const day = 24 * 60 * 60 * 1000;
  f.advance(day - LEASE - 2);
  assert.equal(Date.parse(seed.expiresAt), NOW + day);
  assert.deepEqual(reopened.updateRolePolicy(seedInput, seedContext, { includeOutcome: true }),
    { result: seed, replayed: true });
  f.advance(1);
  for (const [input, context, committed] of [[seedInput, seedContext, seed], [retireInput, retireContext, retired]]) {
    const expired = ({ code, details }) => code === 'ALREADY_COMMITTED'
      && details.committed.eventSeq === committed.eventSeq
      && details.committed.digest === committed.digest
      && details.currentRevision === 2 && details.replayed === false;
    assert.throws(() => reopened.getRequest(context.requestId), expired);
    assert.throws(() => reopened.updateRolePolicy(input, context), expired);
  }
  assert.throws(() => reopened.updateRolePolicy({ upsert: [{ id: CHIEF, capacity: 2 }] }, seedContext),
    { code: 'REQUEST_ID_CONFLICT' });
  assert.equal(f.policyCalls(), approvals, 'Expiry must not turn a historical operation into fresh approval.');
  assert.deepEqual(f.snapshot(), before);
});

test('the durable resource scope governs fresh assignment, a held-task resource edit and resource binding', t => {
  const f = fixture(t); f.hold();
  // Retain an ordinary unbound holder from before durable policy activation.
  const unbound = f.hold('scoped', B);
  const wrong = f.create({ role: 'scoped', resource: 'machine-two' });
  const right = f.create({ role: 'scoped', resource: 'machine-one' });
  f.store.updateRolePolicy(policy([{ id: 'scoped', scope: 'resource', resource: 'machine-one', capacity: 1 }]),
    f.policyContext(null));
  refuseClaim(f, wrong, B, 'ROLE_RESOURCE_MISMATCH');
  const held = f.claim(right, B), editContext = f.context(B, held), beforeEdit = f.snapshot();
  assert.throws(() => f.store.editTask(held.id, { resource: 'machine-two' }, editContext),
    { code: 'ROLE_RESOURCE_MISMATCH' });
  assert.deepEqual(f.snapshot(), beforeEdit);
  assert.equal(f.store.getRequest(editContext.requestId), null);
  f.store.releaseTask(held.id, { reason: 'Release the resource for the retained holder.',
    nextAction: 'Bind only the current policy resource.' }, f.context(B, held));

  const refusedContext = f.context(B, unbound), beforeBind = f.snapshot();
  assert.throws(() => f.store.bindResource(unbound.id, { resource: 'machine-two' }, refusedContext),
    { code: 'ROLE_RESOURCE_MISMATCH' });
  assert.deepEqual(f.snapshot(), beforeBind);
  assert.equal(f.store.getRequest(refusedContext.requestId), null);

  const input = { resource: 'machine-one' }, context = f.context(B, unbound);
  const bound = f.store.bindResource(unbound.id, input, context);
  const current = freshTask(f.store, bound);
  assert.equal(current.id, unbound.id);
  assert.equal(current.resource, 'machine-one');
  assert.equal(current.revision, unbound.revision + 1);
  assert.deepEqual(current.assignment, unbound.assignment);
  assert.equal(current.assignmentGeneration, unbound.assignmentGeneration);
  assert.deepEqual(current.run, unbound.run);
  assert.deepEqual(current.runHistory, unbound.runHistory);
  assert.equal(f.store.events({ limit: 1000 }).items.length, beforeBind.events.length + 1);
  const receipt = f.store.getRequest(context.requestId), committed = f.snapshot();
  assert.deepEqual(receipt.result, bound);
  f.advance(LEASE + 1); f.deny();
  assert.deepEqual(f.store.bindResource(unbound.id, input, context), bound);
  assert.deepEqual(f.snapshot(), committed);
  assert.deepEqual(f.store.getRequest(context.requestId), receipt);
});

test('a concurrent release of the observed authority task is fenced without rerunning its project hook', t => {
  const f = fixture(t), held = f.hold();
  f.store.updateRolePolicy(policy([]), f.policyContext(null));
  const peer = f.open(), before = f.snapshot(), releaseContext = f.context(B, held);
  let approvals = 0;
  const store = f.open({ authorize: ({ action }) => {
    if (action === 'role_policy_update') {
      approvals++;
      if (approvals === 1) peer.releaseTask(held.id,
        { reason: 'Concurrent authority revocation', nextAction: 'Preserve the refused policy intent.' }, releaseContext);
    }
    return true;
  } });
  const context = f.policyContext(1);
  assert.throws(() => store.updateRolePolicy({ upsert: [{ id: 'must-stay-absent' }] }, context),
    error => error.code === 'STORE_BUSY' && error.details?.retryable === false && error.details.taskId === held.id);
  assert.equal(approvals, 1);
  assert.deepEqual(store.getRolePolicy(), before.policy);
  assert.equal(store.getRequest(context.requestId), null);
  assert.equal(store.events({ limit: 1000 }).items.length, before.events.length + 1);
  assert.equal(store.getTask(held.id).assignment, null);
  assert.equal(store.getTask(held.id).assignmentGeneration, held.assignmentGeneration + 1);
});

test('the Store forwards the observed authority expiry to the native policy writer', t => {
  const f = fixture(t); f.hold();
  f.store.updateRolePolicy(policy([]), f.policyContext(null));
  const before = f.snapshot(), context = f.policyContext(1);
  const exec = DatabaseSync.prototype.exec;
  let writers = 0, domains = 0;
  DatabaseSync.prototype.exec = function (sql, ...args) {
    const result = exec.call(this, sql, ...args);
    if (sql === 'BEGIN IMMEDIATE') writers++;
    if (sql.startsWith('SAVEPOINT shift_writer_domain_')) { domains++; f.advance(LEASE); }
    return result;
  };
  try {
    assert.throws(() => f.store.updateRolePolicy({ upsert: [{ id: 'expired-at-writer' }] }, context),
      { code: 'ASSIGNMENT_EXPIRED' });
  } finally { DatabaseSync.prototype.exec = exec; }
  assert.equal(writers, 2, 'One admission followed by one domain writer.');
  assert.equal(domains, 1, 'Expire precisely at acquisition of the real policy writer.');
  assert.deepEqual(f.snapshot(), before);
  assert.equal(f.store.getRequest(context.requestId), null);
});

test('unknown imported occupancy never creates a free seat under an activated durable catalogue', t => {
  const f = fixture(t); f.hold();
  f.store.updateRolePolicy(policy([{ id: 'ops', capacity: 2 }]), f.policyContext(null));
  const held = f.hold('ops', B), candidate = f.create({ role: 'ops' });
  importWithExpiry(f, held, 'invalid');
  assert.equal(f.store.getRolePolicy().header.revision, 1);
  assert.equal(f.store.getRolePolicy({ roleIds: ['ops'] }).roles[0].capacity, 2);
  refuseClaim(f, f.store.getTask(candidate.id), C, 'ROLE_OCCUPANCY_UNKNOWN');
  assert.equal(f.store.nextTask({ actor: C, role: 'ops' }), null);
});

for (const durable of [false, true]) {
  test('unknown imported task state cannot expose a seat: ' + (durable ? 'durable' : 'legacy'), t => {
    const f = fixture(t);
    const roles = [{ id: 'ops', capacity: 1 }, { id: 'scoped', capacity: 1 }];
    if (durable) {
      f.hold();
      f.store.updateRolePolicy(policy(roles), f.policyContext(null));
    }
    const held = f.hold('ops', B), candidate = f.create({ role: 'ops', priority: 0 });
    const alternate = f.create({ role: 'scoped', priority: 1 });
    importWithChange(f, held, task => { task.state = 'legacy_paused'; });
    const before = f.snapshot();
    const view = f.store.getRoleContext(['ops', 'scoped'], { actor: C });
    const coverage = summarizeRoles(view.tasks, roles, { now: NOW, actor: C }).find(row => row.id === 'ops');
    assert.equal(coverage.unknownTasks, 1);
    assert.equal(coverage.status, 'unknown');
    assert.equal(coverage.availableSlots, null);
    assert.equal(view.candidates[1].task.id, alternate.id);
    const selected = f.store.nextTask({ actor: C });
    const context = f.context(C, candidate);
    let outcome;
    try { outcome = f.store.claimTask(candidate.id, {}, context).result.state; }
    catch (error) { outcome = error.code; }
    assert.deepEqual({
      grouped: view.candidates[0].task?.id ?? null, direct: selected?.id, outcome,
    }, { grouped: null, direct: alternate.id, outcome: 'ROLE_OCCUPANCY_UNKNOWN' });
    assert.equal(f.store.getRequest(context.requestId), null);
    assert.deepEqual(f.snapshot(), before);
    assert.equal(f.claim(alternate, C).assignment.holder.sessionUuid, C.sessionUuid);
  });
}

test('durable scope change and exact expiry retain history while role join claims independent work', t => {
  const f = fixture(t, { authorize: ({ actor, task }) =>
    !(actor.sessionUuid === B.sessionUuid && task?.role === CHIEF) });
  f.hold(CHIEF);
  const old = f.claim(f.create({ role: 'scoped', resource: 'former-resource' }));
  const candidate = f.create({ role: 'scoped', resource: 'current-resource', priority: 0 });
  f.store.updateRolePolicy(policy([{ id: 'scoped', capacity: 1, criticality: 'critical',
    scope: 'resource', resource: 'current-resource' }]), f.policyContext(null));
  f.advance(LEASE);
  const before = f.store.getTask(old.id);
  const view = f.store.getRoleContext(['scoped'], {
    actor: B, includeExpired: true, continuationInput: roleJoinClaimInput(),
  });
  assert.equal(view.observedAt, old.assignment.expiresAt);
  assert.equal(view.candidates[0]?.task.id, candidate.id, 'The store admits the independent resource.');
  const options = { actor: B, now: Date.parse(view.observedAt),
    candidates: view.candidates, continuationAdmission: view.continuationAdmission };
  const publicBefore = summarizeRoles(view.tasks, view.rolePolicy.roles, options);
  assert.equal(publicBefore.find(row => row.id === 'scoped').resourceMismatches, 1);
  assert.equal(recommendRoleTask(view.tasks, view.rolePolicy.roles, options)?.task.id, candidate.id);
  const joined = joinRole(f.store, { projectId: f.projectId, storage: { adapter: 'sqlite' }, roles: [] },
    { requestId: 'expired-scope-role-join' }, B, { operationContext: createExecutionContext() });
  assert.equal(joined.outcome?.result.target.id, candidate.id);
  assert.equal(f.store.getTask(candidate.id).assignment.holder.sessionUuid, B.sessionUuid);
  assert.deepEqual(f.store.getTask(old.id), before, 'Joining another task retains the expired assignment.');
  assert.deepEqual(summarizeRoles(view.tasks, view.rolePolicy.roles, options), publicBefore);
});

function changedDurableScope(t, { history = 'live', peerResource = 'former-resource', retainedRun = false } = {}) {
  const f = fixture(t);
  f.hold(CHIEF);
  f.store.updateRolePolicy(policy([{ id: 'scoped', capacity: 2, scope: 'project' }]), f.policyContext(null));
  let peer = f.create({ role: 'scoped', resource: peerResource });
  const originalContext = f.context(B, peer);
  let originalReceipt = null;
  if (history !== 'unassigned') {
    originalReceipt = f.store.claimTask(peer.id, {}, originalContext);
    peer = f.store.getTask(peer.id);
  }
  if (retainedRun) {
    peer = freshTask(f.store, f.store.waitTask(peer.id, {
      run: { runId: 'scope-retained-run', resourceId: peerResource },
      nextAction: 'Inspect the same retained operation.',
    }, f.context(B, peer)));
  }
  if (history === 'released') {
    peer = freshTask(f.store, f.store.releaseTask(peer.id, {
      reason: 'Hand over the existing work without replacing its operation.',
      nextAction: 'Inspect the retained operation before continuing.',
    }, f.context(B, peer)));
  }
  if (history === 'cancelled') {
    f.store.cancelTask(peer.id, { reason: 'Retain completed responsibility without productive occupancy.' },
      f.context(B, peer));
    peer = f.store.getTask(peer.id);
  }
  const candidate = f.create({ role: 'scoped', resource: 'current-resource', priority: 0 });
  f.store.updateRolePolicy({ upsert: [{ id: 'scoped', capacity: 2,
    scope: 'resource', resource: 'current-resource' }] }, f.policyContext(1));
  if (history === 'expired') f.advance(LEASE);
  return { f, peer, candidate, originalContext, originalReceipt };
}

test('live peer outside a changed durable resource scope blocks both Store selectors', t => {
  const { f } = changedDurableScope(t);
  const before = f.snapshot();
  const view = f.store.getRoleContext(['scoped'], { actor: C });
  const options = { actor: C, now: Date.parse(view.observedAt) };
  const row = summarizeRoles(view.tasks, view.rolePolicy.roles, options).find(item => item.id === 'scoped');
  const actual = {
    summary: row.status, mismatches: row.resourceMismatches, availableSlots: row.availableSlots,
    advice: recommendRoleTask(view.tasks, view.rolePolicy.roles, { ...options, candidates: view.candidates })?.task.id ?? null,
    grouped: view.candidates[0]?.task?.id ?? null,
    direct: f.store.nextTask({ actor: C, role: 'scoped' })?.id ?? null,
  };
  t.diagnostic(JSON.stringify(actual));
  assert.deepEqual(actual, {
    summary: 'unknown', mismatches: 1, availableSlots: null, advice: null, grouped: null, direct: null,
  });
  assert.deepEqual(f.snapshot(), before, 'Selection retains the live holder and every task, policy and event.');
});

test('live peer outside a changed durable resource scope yields a definite uncommitted claim refusal', t => {
  const { f, peer, candidate } = changedDurableScope(t);
  const before = f.snapshot(), request = f.context(C, candidate);
  let refusal;
  try { f.store.claimTask(candidate.id, {}, request); } catch (error) { refusal = error; }
  t.diagnostic(JSON.stringify({ refusal: refusal?.code ?? null }));
  assert.equal(refusal?.code, 'ROLE_OCCUPANCY_UNKNOWN');
  assert.equal(isDefiniteTaskRefusal(refusal), true, 'Keep the genuine Store refusal classified as known absent effect.');
  assert.deepEqual(f.snapshot(), before);
  assert.deepEqual(f.store.getTask(peer.id), peer, 'The live off-resource holder is never revoked or rewritten.');
  assert.equal(f.store.getRequest(request.requestId), null, 'Refusal creates no successful receipt.');
});

for (const history of ['unassigned', 'expired', 'cancelled']) {
  test('changed durable resource scope still admits independent work with ' + history + ' off-resource history', t => {
    const { f, peer, candidate } = changedDurableScope(t, { history });
    assert.equal(f.store.nextTask({ actor: C, role: 'scoped' })?.id, candidate.id);
    assert.equal(f.store.getRoleContext(['scoped'], { actor: C }).candidates[0]?.task?.id, candidate.id);
    const claimed = f.claim(candidate, C);
    assert.equal(claimed.assignment.holder.sessionUuid, C.sessionUuid);
    assert.deepEqual(f.store.getTask(peer.id), peer, 'Harmless history remains byte-for-byte equal as data.');
  });
}

test('a live matching-resource peer retains ordinary resource custody instead of unknown role occupancy', t => {
  const { f, candidate } = changedDurableScope(t, { peerResource: 'current-resource' });
  const view = f.store.getRoleContext(['scoped'], { actor: C });
  const row = summarizeRoles(view.tasks, view.rolePolicy.roles,
    { actor: C, now: Date.parse(view.observedAt) }).find(item => item.id === 'scoped');
  assert.equal(row.resourceMismatches, 0);
  assert.notEqual(row.status, 'unknown');
  assert.equal(row.availableSlots, 1);
  refuseClaim(f, candidate, C, 'RESOURCE_BUSY');
});

test('durable scope changes preserve same-holder continuation and original claim replay', t => {
  const { f, peer, originalContext, originalReceipt } = changedDurableScope(t);
  const continued = freshTask(f.store,
    f.store.claimTask(peer.id, { continueExisting: true }, f.context(B, peer)));
  assert.deepEqual(continued.assignment, peer.assignment);
  assert.equal(continued.assignmentGeneration, peer.assignmentGeneration);
  const beforeReplay = f.snapshot();
  assert.deepEqual(f.store.claimTask(peer.id, {}, originalContext), originalReceipt);
  assert.deepEqual(f.snapshot(), beforeReplay, 'Replay does not admit a fresh holder or re-evaluate the changed scope.');
});

test('the same holder may retain multiple scoped tasks without acquiring a second role seat', t => {
  const { f, peer, candidate } = changedDurableScope(t);
  f.store.updateRolePolicy({ upsert: [{ id: 'scoped', capacity: 1,
    scope: 'resource', resource: 'current-resource' }] }, f.policyContext(2));
  const claimed = f.claim(candidate, B);
  assert.equal(claimed.assignment.holder.sessionUuid, peer.assignment.holder.sessionUuid);
  assert.deepEqual(f.store.getTask(peer.id), peer);
  const view = f.store.getRoleContext(['scoped'], { actor: B });
  const row = summarizeRoles(view.tasks, view.rolePolicy.roles,
    { actor: B, now: Date.parse(view.observedAt) }).find(item => item.id === 'scoped');
  assert.equal(row.holders.length, 1, 'Multiple tasks for the same live holder occupy one seat.');
  assert.equal(row.status, 'unknown', 'The public resource mismatch remains visible.');
});

for (const history of ['expired', 'released']) {
  test('retained off-resource operation prevents fresh role admission after ' + history + ' assignment', t => {
    const { f, peer, candidate } = changedDurableScope(t, { history, retainedRun: true });
    const before = f.snapshot(), request = f.context(C, candidate);
    const view = f.store.getRoleContext(['scoped'], { actor: C });
    if (history === 'expired') assert.equal(view.observedAt, peer.assignment.expiresAt);
    else assert.equal(peer.assignment, null);
    assert.equal(peer.run.state, 'uninspected');
    const options = { actor: C, now: Date.parse(view.observedAt), candidates: view.candidates };
    const row = summarizeRoles(view.tasks, view.rolePolicy.roles, options).find(item => item.id === 'scoped');
    const actual = {
      summary: row.status, mismatches: row.resourceMismatches, availableSlots: row.availableSlots,
      advice: recommendRoleTask(view.tasks, view.rolePolicy.roles, options)?.task.id ?? null,
      grouped: view.candidates[0]?.task?.id ?? null,
      direct: f.store.nextTask({ actor: C, role: 'scoped' })?.id ?? null,
    };
    let refusal;
    try {
      actual.claim = f.store.claimTask(candidate.id, {}, request).result.state;
    } catch (error) {
      refusal = error;
      actual.claim = error.code;
    }
    t.diagnostic(JSON.stringify(actual));
    assert.deepEqual(actual, {
      summary: 'unknown', mismatches: 1, availableSlots: null,
      advice: null, grouped: null, direct: null, claim: 'ROLE_OCCUPANCY_UNKNOWN',
    });
    assert.equal(isDefiniteTaskRefusal(refusal), true);
    assert.equal(f.store.getRequest(request.requestId), null, 'Refusal creates no successful receipt.');
    assert.deepEqual(f.snapshot(), before, 'Refusal preserves every task, policy and event.');
    assert.deepEqual(f.store.getTask(peer.id).run, peer.run, 'The same retained operation remains intact.');
  });
}

test('released off-resource history without a run still admits independent work', t => {
  const { f, peer, candidate } = changedDurableScope(t, { history: 'released' });
  assert.equal(peer.assignment, null);
  assert.equal(peer.run, null);
  const view = f.store.getRoleContext(['scoped'], { actor: C });
  assert.equal(recommendRoleTask(view.tasks, view.rolePolicy.roles,
    { actor: C, now: Date.parse(view.observedAt), candidates: view.candidates })?.task.id, candidate.id);
  assert.equal(f.store.nextTask({ actor: C, role: 'scoped' })?.id, candidate.id);
  assert.equal(f.claim(candidate, C).assignment.holder.sessionUuid, C.sessionUuid);
  assert.deepEqual(f.store.getTask(peer.id), peer);
});

test('expired retained operation on the current resource keeps ordinary resource custody', t => {
  const { f, peer, candidate } = changedDurableScope(t,
    { history: 'expired', peerResource: 'current-resource', retainedRun: true });
  assert.equal(f.store.nextTask({ actor: C, role: 'scoped' }), null);
  refuseClaim(f, candidate, C, 'RESOURCE_BUSY');
  assert.deepEqual(f.store.getTask(peer.id), peer);
});

test('a live retained operation preserves owned continuation, replay and the same role seat', t => {
  const { f, peer, candidate, originalContext, originalReceipt } = changedDurableScope(t, { retainedRun: true });
  const continued = freshTask(f.store,
    f.store.claimTask(peer.id, { continueExisting: true }, f.context(B, peer)));
  assert.deepEqual(continued.assignment, peer.assignment);
  assert.equal(continued.assignmentGeneration, peer.assignmentGeneration);
  assert.deepEqual(continued.run, peer.run);
  const beforeReplay = f.snapshot();
  assert.deepEqual(f.store.claimTask(peer.id, {}, originalContext), originalReceipt);
  assert.deepEqual(f.snapshot(), beforeReplay);
  f.store.updateRolePolicy({ upsert: [{ id: 'scoped', capacity: 1,
    scope: 'resource', resource: 'current-resource' }] }, f.policyContext(2));
  const beforeClaim = f.store.getTask(peer.id);
  assert.equal(f.claim(candidate, B).assignment.holder.sessionUuid, B.sessionUuid);
  assert.deepEqual(f.store.getTask(peer.id), beforeClaim);
});

test('a retained completed run on productive expired history still keeps scope occupancy unknown', t => {
  const f = fixture(t, { verifyInspection: () => true });
  f.hold(CHIEF);
  f.store.updateRolePolicy(policy([{ id: 'scoped', capacity: 2 }]), f.policyContext(null));
  let peer = f.claim(f.create({ role: 'scoped', resource: 'former-resource' }), B);
  peer = freshTask(f.store, f.store.waitTask(peer.id, {
    run: { runId: 'scope-completed-run', resourceId: peer.resource },
    nextAction: 'Inspect the existing fixture operation.',
  }, f.context(B, peer)));
  peer = freshTask(f.store, f.store.resumeTask(peer.id, {
    inspection: { runId: peer.run.runId, resourceId: peer.resource, state: 'completed' },
  }, f.context(B, peer)));
  assert.equal(peer.state, 'in_progress');
  assert.equal(peer.run.state, 'completed');
  const candidate = f.create({ role: 'scoped', resource: 'current-resource', priority: 0 });
  f.store.updateRolePolicy({ upsert: [{ id: 'scoped', capacity: 2,
    scope: 'resource', resource: 'current-resource' }] }, f.policyContext(1));
  f.advance(LEASE);
  const view = f.store.getRoleContext(['scoped'], { actor: C });
  assert.equal(view.observedAt, peer.assignment.expiresAt);
  assert.equal(recommendRoleTask(view.tasks, view.rolePolicy.roles,
    { actor: C, now: Date.parse(view.observedAt), candidates: view.candidates }), null);
  assert.equal(f.store.nextTask({ actor: C, role: 'scoped' }), null);
  refuseClaim(f, candidate, C, 'ROLE_OCCUPANCY_UNKNOWN');
  assert.deepEqual(f.store.getTask(peer.id), peer);
});

function ownBlockedAfterScopeChange(t, { retainedRun = false } = {}) {
  const { f, peer, candidate } = changedDurableScope(t, { retainedRun });
  f.store.updateRolePolicy({ upsert: [{ id: 'scoped', capacity: 1,
    scope: 'resource', resource: 'current-resource' }] }, f.policyContext(2));
  const held = freshTask(f.store, f.store.editTask(peer.id,
    { blocker: 'Waiting for an external decision on this task.' }, f.context(B, peer)));
  assert.equal(held.state, 'blocked');
  assert.equal(held.assignment.holder.sessionUuid, B.sessionUuid);
  const view = f.store.getRoleContext(['scoped'], {
    actor: B, includeExpired: true, continuationInput: roleJoinClaimInput(),
  });
  const options = { actor: B, now: Date.parse(view.observedAt),
    candidates: view.candidates, continuationAdmission: view.continuationAdmission };
  return { f, held, candidate, view, options };
}

test('same-holder scoped advice keeps independent admitted work beside an own blocked former resource', t => {
  const { f, held, candidate, view, options } = ownBlockedAfterScopeChange(t);
  const before = f.snapshot();
  const publicBefore = summarizeRoles(view.tasks, view.rolePolicy.roles, options);
  const row = publicBefore.find(item => item.id === 'scoped');
  assert.equal(row.status, 'unknown', 'Public scope diagnostics still describe the retained mismatch.');
  assert.equal(row.resourceMismatches, 1);
  assert.equal(row.holders.length, 1, 'The same holder already occupies the one role seat.');
  assert.equal(f.store.nextTask({ actor: B, role: 'scoped' })?.id, candidate.id);
  assert.equal(view.candidates[0]?.task.id, candidate.id, 'Atomic admission supplied a usable candidate.');
  const advice = recommendRoleTask(view.tasks, view.rolePolicy.roles, options);
  assert.equal(advice?.task.id, candidate.id);
  assert.equal(advice.action, 'claim');
  assert.deepEqual(f.snapshot(), before, 'Recommendation never changes either task or its lease.');
  assert.deepEqual(f.store.getTask(held.id), held);
  assert.deepEqual(summarizeRoles(view.tasks, view.rolePolicy.roles, options), publicBefore);
});

test('same-holder scoped join claims the admitted task without moving the blocked assignment', t => {
  const { f, held, candidate } = ownBlockedAfterScopeChange(t);
  const joined = joinRole(f.store, { projectId: f.projectId, storage: { adapter: 'sqlite' }, roles: [] },
    { requestId: 'own-blocked-scoped-role-join' }, B, { operationContext: createExecutionContext() });
  assert.equal(joined.outcome?.result.target.id, candidate.id);
  assert.equal(f.store.getTask(candidate.id).assignment.holder.sessionUuid, B.sessionUuid);
  assert.deepEqual(f.store.getTask(held.id), held, 'The blocked task, assignment, generation and lease stay intact.');
  const after = f.store.getRoleContext(['scoped'], { actor: B });
  const row = summarizeRoles(after.tasks, after.rolePolicy.roles,
    { actor: B, now: Date.parse(after.observedAt) }).find(item => item.id === 'scoped');
  assert.equal(row.holders.length, 1, 'The claim does not invent a second role seat.');
  assert.equal(row.status, 'unknown', 'A successful own claim does not erase public scope uncertainty.');
});

test('same-holder scoped advice preserves the retained-operation boundary on a blocked former resource', t => {
  const { f, held, view, options } = ownBlockedAfterScopeChange(t, { retainedRun: true });
  const before = f.snapshot();
  assert.equal(held.run.state, 'uninspected');
  assert.equal(recommendRoleTask(view.tasks, view.rolePolicy.roles, options), null);
  const joined = joinRole(f.store, { projectId: f.projectId, storage: { adapter: 'sqlite' }, roles: [] },
    { requestId: 'own-blocked-scoped-operation-join' }, B, { operationContext: createExecutionContext() });
  assert.equal(joined.value?.task, null);
  assert.equal(joined.value?.requestRecorded, false);
  assert.deepEqual(f.snapshot(), before, 'No operation custody or task assignment is changed.');
});

for (const [label, input] of [
  ['empty seed', { upsert: [] }],
  ['worker-only seed', { upsert: [{ id: 'ops', capacity: 1 }] }],
]) {
  test('Authority lockout: refuse ' + label + ' without publishing a policy', t => {
    const f = fixture(t); f.hold(CHIEF);
    refusePolicy(f, input, f.policyContext(null), 'INVALID_ROLE_POLICY');
    assert.equal(f.store.getRolePolicy().header, null);
  });
}

test('Authority lockout: refuse retiring the last authority while workers remain', t => {
  const f = fixture(t); f.hold(CHIEF);
  f.store.updateRolePolicy({ upsert: [{ id: CHIEF, capacity: 1 }, { id: 'ops', capacity: 2 }] },
    f.policyContext(null));
  refusePolicy(f, { remove: [CHIEF] }, f.policyContext(1), 'INVALID_ROLE_POLICY');
  assert.equal(f.store.getRolePolicy().header.roleCount, 2);
});

test('Authority lockout: preserve an unaffected alternative authority and its next update', t => {
  const f = fixture(t); f.hold(CHIEF);
  f.store.updateRolePolicy(policy([{ id: 'ops', capacity: 1 }]), f.policyContext(null));
  f.store.updateRolePolicy({ remove: [CHIEF] }, f.policyContext(1));
  assert.deepEqual(f.store.getRolePolicy().roles.map(role => role.id).sort(), [KEEPER, 'ops'].sort());
  f.hold(KEEPER, B);
  const updated = f.store.updateRolePolicy({ upsert: [{ id: 'ops', capacity: 2 }] },
    f.policyContext(2, B));
  assert.equal(updated.result.policyRevision, 3);
});

test('Authority lockout: permit one atomic replacement with a different trusted authority', t => {
  const f = fixture(t); f.hold(CHIEF);
  f.store.updateRolePolicy({ upsert: [{ id: CHIEF, capacity: 1 }, { id: 'ops', capacity: 1 }] },
    f.policyContext(null));
  f.store.updateRolePolicy({ remove: [CHIEF], upsert: [{ id: KEEPER, capacity: 1 }] },
    f.policyContext(1));
  f.hold(KEEPER, B);
  const updated = f.store.updateRolePolicy({ upsert: [{ id: 'ops', capacity: 2 }] },
    f.policyContext(2, B));
  assert.equal(updated.result.policyRevision, 3);
});
