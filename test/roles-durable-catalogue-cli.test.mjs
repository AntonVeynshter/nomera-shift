import test from 'node:test';
import assert from 'node:assert/strict';
import { retireLegacyRolePolicy } from './support/legacy-role-policy-fixture.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, loadProject } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore, readRoleContext } from '../src/store.mjs';
import { snapshotSqliteAuthority, withSqliteReadOnlySQL } from './support/sqlite-readonly.mjs';

const NOW = 2_000_000_000_000;
const A = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'Owner' };
const B = { sessionUuid: '22222222-2222-4222-8222-222222222222', name: 'Worker' };
const CHIEF = { id: 'shift-chief-architect', capacity: 1, criticality: 'critical' };
const WORK = { id: 'work', capacity: 1, criticality: 'normal' };
const DURABLE = { id: 'durable-only', title: 'Durable reviewer', capacity: 1, criticality: 'high',
  description: 'Review stored work.', instructions: 'Use the retained task.' };
const context = (actor, task) => ({
  actor, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});

function claimDigest(projectId, actor, task, input) {
  return createHash('sha256').update(canonicalJSON({
    projectId, operation: 'claim', targetId: task.id,
    actor: { sessionUuid: actor.sessionUuid.toLowerCase(), name: actor.name, role: actor.role ?? null },
    expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    ...(Object.hasOwn(task, 'assignmentGeneration') ? { assignmentGeneration: task.assignmentGeneration } : {}),
    input,
  })).digest('hex');
}

function assertOriginalReceipt(value, receipt, taskId) {
  assert.deepEqual(receipt.result.target, { kind: 'task', id: taskId });
  assert.equal(value.requestId, receipt.requestId);
  assert.equal(value.taskId, taskId);
  assert.equal(value.revision, receipt.result.revision);
  assert.equal(value.eventSeq, receipt.result.eventSeq);
  assert.deepEqual(value.result, receipt.result.result);
}

function fixture(t, roles = [CHIEF, WORK]) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-durable-cli-'));
  const handles = new Set();
  t.after(() => {
    for (const handle of handles) handle.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  initializeProject(root, { id: 'durable-cli-fixture' });
  const file = path.join(root, '.nomera-shift', 'profile.json');
  const configureRoles = values => {
    const current = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...current, roles: values }) + '\n');
  };
  configureRoles(roles);
  const loaded = loadProject(root);
  assert.equal(loaded.storage.adapter, 'sqlite');
  const clockOptions = { now: () => NOW, leaseMs: 60_000 };
  const store = openStore({ ...loaded, ...clockOptions, initialize: true,
    rolePolicies: Object.fromEntries(roles.map(role => [role.id, { capacity: role.capacity }])) });
  handles.add(store);
  let observations = 0, mutableOpens = 0;
  const f = {
    root, file, store, dbPath: loaded.dbPath, projectId: loaded.projectId, configureRoles,
    observations: () => observations, mutableOpens: () => mutableOpens,
    configurePolicy(patch) {
      const current = JSON.parse(fs.readFileSync(file, 'utf8'));
      fs.writeFileSync(file, JSON.stringify({ ...current, policy: { ...current.policy, ...patch } }) + '\n');
    },
    create(id, role, fields = {}) {
      const receipt = store.createTask({ id, role, title: id, acceptance: 'Fixture evidence.', ...fields }, context(A));
      assert.deepEqual(receipt.target, { kind: 'task', id });
      const current = store.getTask(receipt.target.id);
      assert.equal(current.revision, receipt.revision);
      return current;
    },
    claim(task, actor = A) {
      const receipt = store.claimTask(task.id, {}, context(actor, task));
      assert.deepEqual(receipt.target, { kind: 'task', id: task.id });
      const current = store.getTask(receipt.target.id);
      assert.equal(current.revision, receipt.revision);
      assert.equal(current.assignment.id, receipt.result.assignmentId);
      return current;
    },
    update(delta, { legacy = false } = {}) {
      const expectedPolicyRevision = store.getRolePolicy().header?.revision ?? null;
      const administrator = openStore({ ...loaded, ...clockOptions,
        rolePolicyAuthority: { roleIds: [CHIEF.id] },
        authorize: ({ action }) => action === 'role_policy_update' });
      try {
        const updateContext = { actor: A, requestId: randomUUID(), expectedPolicyRevision };
        return legacy
          ? retireLegacyRolePolicy(administrator, { ...loaded, ...clockOptions }, delta, updateContext)
          : administrator.updateRolePolicy(delta, updateContext);
      } finally { administrator.close(); }
    },
    snapshot() {
      return { data: snapshotSqliteAuthority(loaded.dbPath, loaded.projectId),
        profile: fs.readFileSync(file, 'utf8') };
    },
    assertUnchanged(before) {
      assert.deepEqual(snapshotSqliteAuthority(loaded.dbPath, loaded.projectId), before.data);
      assert.equal(fs.readFileSync(file, 'utf8'), before.profile);
    },
    rolePage(result) {
      if (!result.detail) return result;
      assert.match(result.detail, /^details:[0-9a-f-]{36}$/);
      return JSON.parse(fs.readFileSync(
        path.join(root, '.nomera-shift', 'details', result.detail.slice(8) + '.json'), 'utf8'));
    },
    async call(args, actor = B, extra = {}) {
      const result = await runCLI(args, { cwd: root,
        env: actor ? { NOMERA_SHIFT_SESSION_ID: actor.sessionUuid, NOMERA_SHIFT_AGENT: actor.name } : {},
        openStore: options => {
          mutableOpens += 1;
          return openStore({ ...options, ...clockOptions });
        },
        readRoleContext: (options, ids, filters) => {
          observations += 1;
          return withSqliteReadOnlySQL(() => readRoleContext({ ...options, ...clockOptions }, ids, filters));
        },
        ...extra });
      assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048, result.output);
      return { exitCode: result.exitCode, ...JSON.parse(result.output) };
    },
  };
  f.chief = f.claim(f.create('chief', CHIEF.id));
  return f;
}

test('CLI task next ranks configured criticality before task priority without changing state', async t => {
  const critical = { id: 'critical-work', capacity: 1, criticality: 'critical' };
  const f = fixture(t, [CHIEF, WORK, critical]);
  f.create('normal-priority-zero', WORK.id, { priority: 0 });
  const required = f.create('critical-priority-four', critical.id, { priority: 4 });
  const before = f.snapshot();

  const next = await f.call(['task', 'next']);
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.task.id, required.id);
  assert.match(next.task.selectionReason, /^criticality=critical;/);
  f.assertUnchanged(before);
});

test('CLI task next retains durable criticality over stale profile criticality', async t => {
  const critical = { id: 'critical-work', capacity: 1, criticality: 'critical' };
  const f = fixture(t, [CHIEF, WORK, critical]);
  f.update({ upsert: [CHIEF, { ...WORK, criticality: 'critical' },
    { ...critical, criticality: 'low' }] });
  f.create('formerly-critical-priority-zero', critical.id, { priority: 0 });
  const required = f.create('durable-critical-priority-four', WORK.id, { priority: 4 });
  const before = f.snapshot();

  const next = await f.call(['task', 'next']);
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.task.id, required.id);
  assert.match(next.task.selectionReason, /^criticality=critical;/);
  f.assertUnchanged(before);
});

test('CLI uses durable capacity for coverage, recommendation and a committed join', async t => {
  const f = fixture(t);
  const occupied = f.claim(f.create('held', WORK.id));
  const available = f.create('free', WORK.id);
  f.update({ upsert: [CHIEF, { ...WORK, capacity: 2 }] });
  const policy = f.store.getRolePolicy();
  assert.equal(policy.roles.find(role => role.id === WORK.id).capacity, 2);
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).roles.find(role => role.id === WORK.id).capacity, 1);
  const before = f.snapshot(), opens = f.mutableOpens();
  const shown = await f.call(['role', 'show', WORK.id]);
  const next = await f.call(['role', 'next', '--role', WORK.id]);
  assert.equal(shown.ok, true, JSON.stringify(shown));
  const row = f.rolePage(shown).roles.find(role => role.id === WORK.id);
  assert.equal(row.capacity, 2);
  assert.equal(row.availableSlots, 1);
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.task.id, available.id);
  assert.equal(next.task.selectionReason.action, 'claim');
  assert.equal(next.roleContext.criticality, WORK.criticality);
  assert.equal(f.mutableOpens(), opens, 'Public role reads must not open a mutable Store.');
  f.assertUnchanged(before);

  const requestId = randomUUID();
  const joined = await f.call(['role', 'join', '--request-id', requestId]);
  assert.equal(joined.ok, true, JSON.stringify(joined));
  assert.equal(joined.taskId, available.id);
  const joinedTask = f.store.getTask(available.id);
  assert.equal(joinedTask.assignment.holder.sessionUuid, B.sessionUuid);
  assert.equal(joinedTask.assignment.id, joined.result.assignmentId);
  assert.equal(joinedTask.revision, joined.revision);
  assert.equal(joined.selection.roleId, WORK.id);
  assert.equal(joined.selection.criticality, WORK.criticality);
  const receipt = f.store.getRequest(requestId);
  assert.equal(receipt.operation, 'claim');
  assertOriginalReceipt(joined, receipt, available.id);
  assert.equal(receipt.result.actorId, B.sessionUuid);
  assert.equal(receipt.result.result.assignmentId, joined.result.assignmentId);
  assert.deepEqual(f.store.getTask(occupied.id), occupied);
  assert.deepEqual(f.store.getTask(f.chief.id), f.chief);
  assert.deepEqual(f.store.getRolePolicy(), policy);
  assert.equal(fs.readFileSync(f.file, 'utf8'), before.profile);
});

test('CLI discovers and joins durable-only roles even when the SQLite profile registry is empty', async t => {
  const f = fixture(t, [CHIEF]);
  f.update({ upsert: [CHIEF, DURABLE] });
  const available = f.create('durable-task', DURABLE.id);
  for (const profileRoles of [[CHIEF], []]) {
    f.configureRoles(profileRoles);
    const before = f.snapshot(), opens = f.mutableOpens();
    const listed = await f.call(['role', 'list', '--offset', '1', '--limit', '1']);
    const shown = await f.call(['role', 'show', DURABLE.id]);
    const next = await f.call(['role', 'next', '--role', DURABLE.id]);
    assert.equal(listed.ok, true, JSON.stringify(listed));
    assert.equal(listed.configured, true);
    assert.equal(listed.total, 2);
    assert.equal(listed.roles[0].id, DURABLE.id);
    assert.equal(listed.roles[0].criticality, DURABLE.criticality);
    assert.equal(shown.ok, true, JSON.stringify(shown));
    const row = f.rolePage(shown).roles[0];
    assert.equal(row.id, DURABLE.id);
    assert.equal(row.capacity, DURABLE.capacity);
    assert.equal(row.status, 'vacant');
    assert.equal(row.description, DURABLE.description);
    assert.equal(row.instructions, DURABLE.instructions);
    assert.equal(next.ok, true, JSON.stringify(next));
    assert.equal(next.task.id, available.id);
    assert.equal(next.task.selectionReason.roleId, DURABLE.id);
    assert.equal(next.roleContext.criticality, DURABLE.criticality);
    assert.equal(f.mutableOpens(), opens, 'Durable discovery must keep the read-only Store path.');
    f.assertUnchanged(before);
  }
  const policy = f.store.getRolePolicy(), requestId = randomUUID();
  const joined = await f.call(['role', 'join', '--request-id', requestId]);
  assert.equal(joined.ok, true, JSON.stringify(joined));
  assert.equal(joined.taskId, available.id);
  const joinedTask = f.store.getTask(available.id);
  assert.equal(joinedTask.assignment.holder.sessionUuid, B.sessionUuid);
  assert.equal(joinedTask.assignment.id, joined.result.assignmentId);
  assert.equal(joinedTask.revision, joined.revision);
  assert.equal(joined.selection.criticality, DURABLE.criticality);
  assert.equal(joined.selection.scope, 'project');
  assertOriginalReceipt(joined, f.store.getRequest(requestId), available.id);
  assert.deepEqual(f.store.getTask(f.chief.id), f.chief);
  assert.deepEqual(f.store.getRolePolicy(), policy);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file, 'utf8')).roles, []);
});

test('CLI treats a historical empty durable catalogue as authoritative and retains original join replay', async t => {
  const f = fixture(t);
  f.update({ upsert: [CHIEF, WORK] });
  const available = f.create('retained', WORK.id), requestId = randomUUID();
  const joined = await f.call(['role', 'join', '--request-id', requestId]);
  assert.equal(joined.ok, true, JSON.stringify(joined));
  assert.equal(joined.taskId, available.id);
  const joinedReceipt = f.store.getRequest(requestId);
  assertOriginalReceipt(joined, joinedReceipt, available.id);
  f.update({ remove: [CHIEF.id, WORK.id] }, { legacy: true });
  assert.equal(f.store.getRolePolicy().header.roleCount, 0);
  assert.deepEqual(f.store.getRolePolicy().roles, []);
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).roles.length, 2);
  const before = f.snapshot(), opens = f.mutableOpens();
  const listed = await f.call(['role', 'list']);
  const next = await f.call(['role', 'next']);
  const shown = await f.call(['role', 'show', WORK.id]);
  assert.equal(listed.ok, true, JSON.stringify(listed));
  assert.equal(listed.configured, false);
  assert.deepEqual(listed.roles, []);
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.configured, false);
  assert.equal(next.task, null);
  assert.equal(shown.ok, false);
  assert.equal(shown.error.code, 'ROLE_NOT_CONFIGURED');
  assert.equal(f.mutableOpens(), opens);

  const freshRequestId = randomUUID();
  const refused = await f.call(['role', 'join', '--request-id', freshRequestId]);
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'ROLE_NOT_CONFIGURED');
  assert.equal(f.store.getRequest(freshRequestId), null);
  const replay = await f.call(['role', 'join', '--request-id', requestId]);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(Object.hasOwn(replay, 'selection'), false);
  assert.equal(replay.taskId, joined.taskId);
  assert.equal(replay.result.assignmentId, joined.result.assignmentId);
  assertOriginalReceipt(replay, joinedReceipt, available.id);
  assert.deepEqual(f.store.getRequest(requestId), joinedReceipt);
  f.assertUnchanged(before);
});

test('CLI role next wait refreshes the durable catalogue with each real SQLite observation', async t => {
  const f = fixture(t);
  f.claim(f.create('held', WORK.id));
  f.create('free', WORK.id);
  f.update({ upsert: [CHIEF, WORK] });
  const before = f.snapshot(), initialReads = f.observations(), opens = f.mutableOpens();
  let elapsed = 0, sleeps = 0, afterOwnerWrite, available;
  const next = await f.call(['role', 'next', '--project', f.root, '--wait-ms', '3000'], B, {
    roleWait: {
      now: () => elapsed,
      async sleep(delay) {
        assert.equal(sleeps++, 0, 'The next observation must find the new role.');
        assert.equal(delay, 1000);
        f.assertUnchanged(before);
        f.update({ upsert: [{ ...WORK, capacity: 2 }, DURABLE] });
        available = f.create('new-role-task', DURABLE.id);
        afterOwnerWrite = f.snapshot();
        elapsed += delay;
      },
    },
  });
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(sleeps, 1);
  assert.equal(f.observations() - initialReads, 2);
  assert.equal(f.mutableOpens(), opens);
  assert.equal(next.task.id, available.id);
  assert.equal(next.task.selectionReason.action, 'claim');
  assert.equal(next.task.selectionReason.roleId, DURABLE.id);
  assert.equal(next.roleContext.criticality, DURABLE.criticality);
  assert.equal(fs.readFileSync(f.file, 'utf8'), before.profile, 'Only the durable policy changed while waiting.');
  f.assertUnchanged(afterOwnerWrite);
});

test('CLI direct task claim admits a role present only in the durable catalogue', async t => {
  const f = fixture(t, [CHIEF]);
  f.update({ upsert: [CHIEF, DURABLE] });
  const task = f.create('direct-durable', DURABLE.id), requestId = randomUUID();
  const policy = f.store.getRolePolicy(), profile = fs.readFileSync(f.file, 'utf8');
  assert.equal(JSON.parse(profile).roles.some(role => role.id === DURABLE.id), false);
  const originalDigest = claimDigest(f.projectId, B, task, {});
  const claimed = await f.call(['task', 'claim', task.id, '--request-id', requestId]);
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  assert.equal(claimed.exitCode, 0);
  assert.equal(claimed.taskId, task.id);
  const actual = f.store.getTask(task.id);
  assert.equal(actual.assignment.holder.sessionUuid, B.sessionUuid);
  assert.equal(actual.assignment.id, claimed.result.assignmentId);
  assert.equal(actual.revision, claimed.revision);
  const receipt = f.store.getRequest(requestId);
  assert.equal(receipt.operation, 'claim');
  assert.equal(receipt.digest, originalDigest);
  assert.equal(receipt.result.digest, originalDigest);
  assert.equal(receipt.result.actorId, B.sessionUuid);
  assertOriginalReceipt(claimed, receipt, task.id);
  assert.equal(receipt.result.result.assignmentId, claimed.result.assignmentId);
  assert.deepEqual(f.store.getTask(f.chief.id), f.chief);
  assert.deepEqual(f.store.getRolePolicy(), policy);
  assert.equal(fs.readFileSync(f.file, 'utf8'), profile);
});

test('CLI direct claim replays its receipt after historical catalogue retirement while refusing a fresh claim', async t => {
  const f = fixture(t);
  f.update({ upsert: [CHIEF, WORK] });
  const retained = f.create('direct-retained', WORK.id), fresh = f.create('direct-fresh', WORK.id);
  const requestId = randomUUID(), args = ['task', 'claim', retained.id, '--request-id', requestId];
  const first = await f.call(args);
  assert.equal(first.ok, true, JSON.stringify(first));
  const historical = f.store.getRequest(requestId);
  f.update({ remove: [CHIEF.id, WORK.id] }, { legacy: true });
  assert.equal(f.store.getRolePolicy().header.roleCount, 0);
  assert.deepEqual(f.store.getRolePolicy().roles, []);
  const before = f.snapshot();
  const replay = await f.call(args);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.revision, first.revision);
  assert.equal(replay.result.assignmentId, first.result.assignmentId);
  assert.equal(replay.result.expiresAt, first.result.expiresAt);
  assertOriginalReceipt(replay, historical, retained.id);
  assert.deepEqual(f.store.getRequest(requestId), historical);

  const freshRequestId = randomUUID();
  const refused = await f.call(['task', 'claim', fresh.id, '--request-id', freshRequestId]);
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.error.code, 'ROLE_NOT_CONFIGURED');
  assert.equal(f.store.getRequest(freshRequestId), null);
  assert.deepEqual(f.store.getTask(fresh.id), fresh);
  f.assertUnchanged(before);
});

test('CLI preparation uses a durable-only resource role without bypassing profile grants or scope', async t => {
  const f = fixture(t, [CHIEF]);
  const scoped = { ...DURABLE, scope: 'resource', resource: 'fixture:permitted' };
  f.update({ upsert: [CHIEF, scoped] });
  f.configurePolicy({ preparationClaimRoleIds: [DURABLE.id] });
  const prerequisite = f.create('prepare-prerequisite', null);
  const fields = { resource: scoped.resource, dependencies: [prerequisite.id] };
  const permitted = f.create('prepare-durable', DURABLE.id, fields);
  const noGrant = f.create('prepare-no-grant', DURABLE.id, fields);
  const wrongScope = f.create('prepare-wrong-scope', DURABLE.id,
    { ...fields, resource: 'fixture:different' });
  const profile = fs.readFileSync(f.file, 'utf8'), requestId = randomUUID();
  const originalDigest = claimDigest(f.projectId, B, permitted, { prepare: true });
  const prepared = await f.call(['task', 'claim', permitted.id, '--prepare', '--request-id', requestId]);
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  assert.equal(prepared.result.preparation, true);
  const actual = f.store.getTask(permitted.id);
  assert.equal(actual.assignment.holder.sessionUuid, B.sessionUuid);
  assert.equal(actual.assignment.preparation, true);
  assert.equal(actual.resource, scoped.resource);
  assert.deepEqual(actual.dependencies, permitted.dependencies);
  assert.equal(actual.run, null);
  assert.deepEqual(actual.runHistory, []);
  const receipt = f.store.getRequest(requestId);
  assert.equal(receipt.digest, originalDigest);
  assert.equal(receipt.result.digest, originalDigest);
  assert.equal(receipt.result.actorId, B.sessionUuid);
  assertOriginalReceipt(prepared, receipt, permitted.id);
  assert.equal(actual.assignment.id, prepared.result.assignmentId);
  assert.equal(actual.revision, prepared.revision);
  assert.deepEqual(f.store.getTask(prerequisite.id), prerequisite);
  assert.equal(fs.readFileSync(f.file, 'utf8'), profile);

  for (const [grants, task] of [[[], noGrant], [[DURABLE.id], wrongScope]]) {
    f.configurePolicy({ preparationClaimRoleIds: grants });
    const before = f.snapshot(), deniedId = randomUUID();
    const refused = await f.call(['task', 'claim', task.id, '--prepare', '--request-id', deniedId]);
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.error.code, 'NOT_AUTHORIZED');
    assert.equal(f.store.getRequest(deniedId), null);
    assert.deepEqual(f.store.getTask(task.id), task);
    f.assertUnchanged(before);
  }
});

test('CLI direct claim and preparation retain profile admission while the durable policy is unknown', async t => {
  const configuredRoles = [CHIEF, { ...WORK, capacity: 2 }];
  const f = fixture(t, [...configuredRoles, { id: 'missing-role', capacity: 1 }]);
  const absent = f.create('legacy-missing-role', 'missing-role');
  f.configureRoles(configuredRoles);
  f.configurePolicy({ preparationClaimRoleIds: [WORK.id] });
  assert.equal(f.store.getRolePolicy().header, null);
  const ordinary = f.create('legacy-direct', WORK.id);
  const prerequisite = f.create('legacy-prerequisite', null);
  const pending = f.create('legacy-prepare', WORK.id,
    { resource: 'fixture:legacy', dependencies: [prerequisite.id] });
  const profile = fs.readFileSync(f.file, 'utf8');
  const claimed = await f.call(['task', 'claim', ordinary.id, '--request-id', randomUUID()]);
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  const ordinaryCurrent = f.store.getTask(ordinary.id);
  assert.equal(ordinaryCurrent.assignment.holder.sessionUuid, B.sessionUuid);
  assert.equal(ordinaryCurrent.assignment.id, claimed.result.assignmentId);
  assert.equal(ordinaryCurrent.revision, claimed.revision);
  assert.notEqual(claimed.result.preparation, true);
  assert.notEqual(ordinaryCurrent.assignment.preparation, true);
  const prepared = await f.call(['task', 'claim', pending.id, '--prepare', '--request-id', randomUUID()], A);
  assert.equal(prepared.ok, true, JSON.stringify(prepared));
  const preparedCurrent = f.store.getTask(pending.id);
  assert.equal(preparedCurrent.assignment.holder.sessionUuid, A.sessionUuid);
  assert.equal(preparedCurrent.assignment.id, prepared.result.assignmentId);
  assert.equal(preparedCurrent.revision, prepared.revision);
  assert.equal(prepared.result.preparation, true);
  assert.equal(preparedCurrent.assignment.preparation, true);
  assert.deepEqual(preparedCurrent.dependencies, pending.dependencies);
  assert.equal(f.store.getRolePolicy().header, null);
  assert.equal(fs.readFileSync(f.file, 'utf8'), profile);

  const requestId = randomUUID();
  const before = f.snapshot();
  const refused = await f.call(['task', 'claim', absent.id, '--request-id', requestId]);
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.error.code, 'ROLE_NOT_FOUND');
  assert.equal(f.store.getRequest(requestId), null);
  f.assertUnchanged(before);
});

test('CLI wait keeps a historical catalogue empty even when the caller acquires legacy work', async t => {
  const f = fixture(t);
  const occupied = f.claim(f.create('retire-held', WORK.id));
  const available = f.create('retire-available', WORK.id);
  f.update({ upsert: [CHIEF, WORK] });
  const before = f.snapshot(), initialReads = f.observations(), opens = f.mutableOpens();
  let elapsed = 0, sleeps = 0, afterOwnerWrite, retained;
  const next = await f.call(['role', 'next', '--project', f.root, '--wait-ms', '3000'], B, {
    roleWait: {
      now: () => elapsed,
      async sleep(delay) {
        assert.equal(sleeps++, 0, 'Observing the historical empty catalogue must end this wait.');
        assert.equal(delay, 1000);
        f.assertUnchanged(before);
        f.update({ upsert: [{ ...WORK, capacity: 2 }] });
        retained = f.claim(available, B);
        assert.equal(retained.assignment.holder.sessionUuid, B.sessionUuid);
        f.update({ remove: [CHIEF.id, WORK.id] }, { legacy: true });
        const policy = f.store.getRolePolicy();
        assert.notEqual(policy.header, null);
        assert.equal(policy.header.roleCount, 0);
        assert.deepEqual(policy.roles, []);
        assert.deepEqual(f.store.getTask(retained.id), retained);
        afterOwnerWrite = f.snapshot();
        elapsed += delay;
      },
    },
  });
  assert.equal(next.exitCode, 0, JSON.stringify(next));
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.kind, 'role-next');
  assert.equal(next.configured, false, 'The historical empty catalogue must not be reported as configured.');
  assert.equal(next.task, null, 'An owned assignment must not resurrect a retired role recommendation.');
  assert.deepEqual(next.roles, []);
  assert.equal(sleeps, 1);
  assert.equal(f.observations() - initialReads, 2, 'The refresh uses one read-only catalogue observation.');
  assert.equal(f.mutableOpens(), opens);
  assert.equal(fs.readFileSync(f.file, 'utf8'), before.profile, 'The historical fixture only changes native policy.');
  assert.deepEqual(f.store.getTask(f.chief.id), f.chief);
  assert.deepEqual(f.store.getTask(occupied.id), occupied);
  assert.deepEqual(f.store.getTask(retained.id), retained);
  f.assertUnchanged(afterOwnerWrite);
});

test('CLI exposes observed role policy revision for reads and conditional updates', async t => {
  const f = fixture(t);
  f.configurePolicy({ rolePolicyAuthorityRoleIds: [CHIEF.id] });
  let before = f.snapshot(), opens = f.mutableOpens();
  const legacyList = await f.call(['role', 'list']);
  const legacyShow = await f.call(['role', 'show', WORK.id]);
  assert.equal(legacyList.ok, true, JSON.stringify(legacyList));
  assert.equal(legacyShow.ok, true, JSON.stringify(legacyShow));
  assert.equal(legacyList.policyRevision, null, JSON.stringify(legacyList));
  assert.equal(legacyShow.policyRevision, null);
  assert.equal(f.mutableOpens(), opens);
  f.assertUnchanged(before);

  f.update({ upsert: [CHIEF, WORK] });
  before = f.snapshot(); opens = f.mutableOpens();
  const listed = await f.call(['role', 'list', '--limit', '1']);
  const shown = await f.call(['role', 'show', WORK.id]);
  assert.equal(listed.policyRevision, 1);
  assert.equal(shown.policyRevision, listed.policyRevision);
  assert.equal(f.mutableOpens(), opens);
  f.assertUnchanged(before);

  const updated = await f.call(['role', 'policy-update', '--project', f.root,
    '--delta', JSON.stringify({ upsert: [{ ...WORK, title: 'Updated work' }] }),
    '--policy-revision', String(listed.policyRevision), '--request-id', randomUUID()], A);
  assert.equal(updated.ok, true, JSON.stringify(updated));
  assert.equal(updated.committed, true);
  assert.equal(updated.header?.revision ?? updated.policyRevision, 2);
  const refreshed = await f.call(['role', 'show', WORK.id]);
  assert.equal(refreshed.policyRevision, 2);

  f.update({ remove: [CHIEF.id, WORK.id] }, { legacy: true });
  before = f.snapshot(); opens = f.mutableOpens();
  const empty = await f.call(['role', 'list']);
  assert.equal(empty.ok, true);
  assert.equal(empty.configured, false);
  assert.deepEqual(empty.roles, []);
  assert.equal(empty.policyRevision, 3);
  const emptyShow = await f.call(['role', 'show', WORK.id]);
  assert.equal(emptyShow.error.code, 'ROLE_NOT_CONFIGURED');
  assert.equal(emptyShow.error.details.policyRevision, 3);
  assert.equal(f.mutableOpens(), opens);
  f.assertUnchanged(before);
});

test('CLI role list binds durable catalogue continuation and preserves unbound callers', async t => {
  const alpha = { id: 'review-alpha', capacity: 1, criticality: 'normal' };
  const beta = { id: 'review-beta', capacity: 1, criticality: 'normal' };
  const f = fixture(t, [CHIEF, alpha, beta]);
  f.update({ upsert: [CHIEF, alpha, beta] });
  const before = f.snapshot(), opens = f.mutableOpens();
  const first = await f.call(['role', 'list', '--limit', '2']);
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.match(first.snapshot, /^[0-9a-f]{64}$/);
  assert.equal(first.snapshotScope, 'durable');
  assert.equal(first.atomic, false);
  assert.deepEqual(first.roles.map(role => role.id), [CHIEF.id, alpha.id]);
  assert.equal(first.nextOffset, 2);

  const continuation = ['role', 'list', '--offset', String(first.nextOffset),
    '--limit', '2', '--snapshot', first.snapshot];
  const stable = await f.call(continuation);
  assert.equal(stable.ok, true, JSON.stringify(stable));
  assert.equal(stable.snapshot, first.snapshot);
  assert.deepEqual(stable.roles.map(role => role.id), [beta.id]);
  assert.equal(stable.nextOffset, null);
  const stableIds = [...first.roles, ...stable.roles].map(role => role.id);
  assert.equal(new Set(stableIds).size, 3);
  assert.equal(stableIds.length, 3);
  f.assertUnchanged(before);

  f.update({ upsert: [{ ...beta, criticality: 'critical' }] });
  const changed = f.snapshot();
  const stale = await f.call(continuation);
  assert.equal(stale.exitCode, 1);
  assert.equal(stale.error.code, 'ROLES_SNAPSHOT_MISMATCH');
  assert.match(stale.error.message, /restart from the first page/i);

  const unbound = await f.call(['role', 'list', '--offset', '2', '--limit', '2']);
  assert.equal(unbound.ok, true, JSON.stringify(unbound));
  assert.deepEqual(unbound.roles.map(role => role.id), [alpha.id]);
  const restarted = await f.call(['role', 'list', '--limit', '100']);
  assert.equal(restarted.ok, true, JSON.stringify(restarted));
  assert.notEqual(restarted.snapshot, first.snapshot);
  assert.deepEqual(restarted.roles.map(role => role.id), [beta.id, CHIEF.id, alpha.id]);
  assert.equal(restarted.nextOffset, null);
  assert.equal(f.mutableOpens(), opens, 'Snapshot reads must not open a mutable Store.');
  f.assertUnchanged(changed);
});
