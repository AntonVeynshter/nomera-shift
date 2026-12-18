import test from 'node:test';
import assert from 'node:assert/strict';
import { retireLegacyRolePolicy } from './support/legacy-role-policy-fixture.mjs';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { openStore, readRoleContext, readRolePolicy } from '../src/store.mjs';
import { snapshotSqliteAuthority, withSqliteReadOnlySQL } from './support/sqlite-readonly.mjs';

const CHIEF = 'shift-chief-architect';
const A = { sessionUuid: '10000000-0000-4000-8000-000000000001', name: 'Held Chief' };
const B = { sessionUuid: '20000000-0000-4000-8000-000000000002', name: 'Second worker' };
const taskContext = (requestId, task, actor = A) => ({
  actor, requestId, expectedRevision: task.revision,
  assignmentId: task.assignment?.id ?? null, assignmentGeneration: task.assignmentGeneration,
});

test('role context shares the complete durable catalogue, preserves explicit subsets and never activates legacy policy', async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'shift-role-context-catalogue-'));
  const dbPath = join(root, 'state.sqlite'), projectId = 'role-context-catalogue';
  const now = Date.UTC(2026, 11, 11);
  const legacy = [{ id: CHIEF, capacity: 1, criticality: 'critical' }, { id: 'work', capacity: 1 }];
  const options = {
    dbPath, projectId, now: () => now,
    rolePolicies: Object.fromEntries(legacy.map(role => [role.id, { capacity: role.capacity, criticality: role.criticality }])),
    rolePolicyAuthority: { roleIds: [CHIEF] }, authorize: () => true,
  };
  const store = openStore({ ...options, initialize: true });
  t.after(() => { try { store.close(); } finally { fs.rmSync(root, { recursive: true, force: true }); } });
  const committedTask = receipt => {
    assert.equal(Object.hasOwn(receipt, 'task'), false);
    assert.equal(receipt.target.kind, 'task');
    const task = store.getTask(receipt.target.id);
    assert.equal(task.revision, receipt.revision);
    return task;
  };
  const create = (id, role) => committedTask(store.createTask({ id, role, title: id,
    acceptance: 'Retain catalogue, assignment and history facts.' },
  { actor: A, requestId: 'create-' + id }));
  const claim = task => committedTask(store.claimTask(task.id, {}, taskContext('claim-' + task.id, task)));
  const chief = claim(create('chief-duty', CHIEF));
  const occupied = claim(create('occupied-work', 'work'));
  const available = create('available-work', 'work');
  const legacyIds = Object.freeze(['work']);
  const discovery = Object.freeze({ actor: B, useEffectiveRoleIds: true });

  // Observe real SQLite transaction boundaries as well as all persisted authority.
  // A separately reopened catalogue observation would introduce another BEGIN.
  async function read(ids, filters = {}) {
    const before = snapshotSqliteAuthority(dbPath, projectId);
    const exec = DatabaseSync.prototype.exec;
    let begins = 0, context;
    DatabaseSync.prototype.exec = function (sql, ...args) {
      if (sql === 'BEGIN') begins++;
      return Reflect.apply(exec, this, [sql, ...args]);
    };
    try { context = await withSqliteReadOnlySQL(() => readRoleContext(options, ids, filters)); }
    finally { DatabaseSync.prototype.exec = exec; }
    assert.equal(begins, 1, 'Tasks, candidates and catalogue must share one SQLite read transaction.');
    assert.deepEqual(snapshotSqliteAuthority(dbPath, projectId), before);
    assert.equal(context.observedAt, new Date(now).toISOString());
    assert.equal(context.rolePolicy.projectId, projectId);
    return context;
  }

  const unknown = await read(legacyIds, discovery);
  assert.deepEqual(unknown.rolePolicy, { projectId, header: null, roles: [] });
  assert.deepEqual(unknown.candidates, [{ roleId: 'work', task: null }]);
  assert.equal(store.getRolePolicy().header, null, 'Reading constructor roles must not activate a policy.');

  store.updateRolePolicy({ upsert: [
    legacy[0], { id: 'work', title: 'Durable work', capacity: 2, criticality: 'high' },
    { id: 'durable-only', capacity: 1, criticality: 'critical' },
    { id: 'durable-idle', title: 'No task yet', capacity: 3 },
  ] }, { actor: A, requestId: 'activate-held-catalogue', expectedPolicyRevision: null });
  const durableTask = create('durable-only-task', 'durable-only');
  const policy = store.getRolePolicy();
  const context = await read(legacyIds, discovery);
  assert.deepEqual(context.rolePolicy, policy);
  assert.equal(context.rolePolicy.header.revision, 1);
  assert.equal(context.rolePolicy.roles.find(role => role.id === 'work').capacity, 2);
  assert.equal(context.rolePolicy.roles.find(role => role.id === 'durable-idle').title, 'No task yet');
  assert.deepEqual(context.candidates.map(candidate => candidate.roleId), policy.roles.map(role => role.id));
  const workCandidate = context.candidates.find(candidate => candidate.roleId === 'work').task;
  assert.equal(workCandidate.id, available.id);
  assert.equal(context.candidates.find(candidate => candidate.roleId === 'durable-only').task.id, durableTask.id);
  assert.equal(context.candidates.find(candidate => candidate.roleId === 'durable-idle').task, null);
  assert.deepEqual(legacyIds, ['work']);
  assert.equal(legacy.find(role => role.id === 'work').capacity, 1);

  const subset = await read(legacyIds, { actor: B });
  assert.deepEqual(subset.candidates.map(candidate => candidate.roleId), ['work']);
  assert.deepEqual(subset.rolePolicy, policy, 'Candidate filtering must not truncate the returned catalogue.');
  const noCandidates = await read([], { actor: B });
  assert.deepEqual(noCandidates.candidates, []);
  assert.deepEqual(noCandidates.rolePolicy, policy);
  assert.deepEqual(store.getRoleContext(legacyIds, { actor: B }).rolePolicy, policy);

  context.rolePolicy.header.revision = 99;
  context.rolePolicy.roles.find(role => role.id === 'work').capacity = 99;
  context.rolePolicy.roles.push({ id: 'caller-only' });
  assert.deepEqual(store.getRolePolicy(), policy, 'Returned policy facts must not mutate the Store view or authority.');
  const claimed = store.claimTask(workCandidate.id, {}, taskContext('claim-observed-work', workCandidate, B));
  const admitted = committedTask(claimed);
  assert.equal(admitted.assignment.holder.sessionUuid, B.sessionUuid);
  assert.equal(claimed.target.id, available.id);
  assert.equal(claimed.result.assignmentId, admitted.assignment.id);
  assert.deepEqual(store.getRequest('claim-observed-work').result, claimed);
  assert.deepEqual(store.getTask(chief.id), chief);
  assert.deepEqual(store.getTask(occupied.id), occupied);
  assert.deepEqual(store.getRolePolicy(), policy);

  // Fresh removal of the final authority is refused. Reproduce the historical
  // empty catalogue to ensure it never resurrects the constructor's roles.
  retireLegacyRolePolicy(store, options, { remove: policy.roles.map(role => role.id) },
    { actor: A, requestId: 'retire-held-catalogue', expectedPolicyRevision: 1 });
  const empty = await read(legacyIds, discovery);
  assert.equal(empty.rolePolicy.header.revision, 2);
  assert.equal(empty.rolePolicy.header.roleCount, 0);
  assert.deepEqual(empty.rolePolicy.roles, []);
  assert.deepEqual(empty.candidates, []);
  assert.deepEqual(empty.tasks.map(task => task.id).sort(),
    [chief.id, occupied.id, available.id, durableTask.id].sort());
  assert.deepEqual(store.getTask(chief.id), chief);
  assert.deepEqual(store.getTask(occupied.id), occupied);
  assert.deepEqual(store.getTask(available.id), admitted);
});

test('explicit role selections require dense catalogue IDs on context and policy reads', t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'shift-role-selection-'));
  const opts = { dbPath: join(root, 'state.sqlite'), projectId: 'role-selection' };
  const store = openStore({ ...opts, initialize: true });
  t.after(() => { try { store.close(); } finally { fs.rmSync(root, { recursive: true, force: true }); } });
  const before = snapshotSqliteAuthority(opts.dbPath, opts.projectId);
  const exact = ['working role ø', 'Working role ø', '🚉'.repeat(100), 'e\u0301', '\u00e9'];
  const max = Array.from({ length: 1000 }, (_, n) => 'r' + n);
  const routes = {
    context: ids => store.getRoleContext(ids),
    snapshot: ids => readRoleContext(opts, ids),
    policy: ids => store.getRolePolicy({ roleIds: ids }),
    selectedPolicy: ids => readRolePolicy(opts, { roleIds: ids }),
  };
  const invalid = {
    leading: ['\u00a0role'], trailing: ['role\n'], hole: Array(1), mixed: ['role', , 'peer'],
    duplicate: ['role', 'role'], long: ['🚉'.repeat(100) + 'x'], tooMany: [...max, 'overflow'],
  };
  const mismatches = [];
  for (const [route, read] of Object.entries(routes)) {
    for (const [name, ids] of Object.entries(invalid)) {
      try { read(ids); mismatches.push([route, name, 'accepted']); }
      catch (error) { if (error.code !== 'INVALID_INPUT') mismatches.push([route, name, error.code ?? error.name]); }
    }
    for (const ids of [[], exact, max]) {
      const selected = read(ids);
      if (selected.candidates) assert.deepEqual(selected.candidates.map(row => row.roleId), ids);
      else assert.deepEqual(selected.roles, []);
    }
  }
  assert.deepEqual(snapshotSqliteAuthority(opts.dbPath, opts.projectId), before);
  assert.deepEqual(mismatches, []);
});
