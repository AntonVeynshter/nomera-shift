import test from 'node:test';
import assert from 'node:assert/strict';
import { retireLegacyRolePolicy } from './support/legacy-role-policy-fixture.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, loadProject } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { snapshotSqliteAuthority } from './support/sqlite-readonly.mjs';

const NOW = 2000000000000;
const CHIEF = { id: 'shift-chief-architect', capacity: 1, criticality: 'critical' };
const WORK = { id: 'durable-only', capacity: 1, criticality: 'high' };
const A = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'Held chief' };
const B = { sessionUuid: '22222222-2222-4222-8222-222222222222', name: 'Claiming worker' };
const context = (actor, task) => ({
  actor, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-durable-task-claim-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  initializeProject(root, { id: 'durable-task-claim-fixture' });
  const file = path.join(root, '.nomera-shift', 'profile.json');
  const rawProfile = JSON.parse(fs.readFileSync(file, 'utf8'));
  rawProfile.roles = [CHIEF];
  fs.writeFileSync(file, JSON.stringify(rawProfile));
  const profileBytes = fs.readFileSync(file, 'utf8');
  const profile = loadProject(root);
  const factory = options => openStore({ ...options, now: () => NOW });
  factory({ ...profile, initialize: true }).close();
  const read = work => {
    const store = factory(profile);
    try { return work(store); } finally { store.close(); }
  };
  const create = (id, role) => read(store => {
    const created = store.createTask({
      id, role, title: id, acceptance: 'Review the fixture output',
    }, context(A));
    assert.deepEqual(created.target, { kind: 'task', id });
    const task = store.getTask(created.target.id);
    assert.equal(task.revision, created.revision);
    return task;
  });
  const chief = create('held-chief', CHIEF.id);
  read(store => store.claimTask(chief.id, {}, context(A, chief)));
  return {
    create, read, projectId: profile.projectId,
    authority: () => snapshotSqliteAuthority(profile.dbPath, profile.projectId),
    assertProfileUnchanged: () => assert.equal(fs.readFileSync(file, 'utf8'), profileBytes),
    updatePolicy(input = { upsert: [CHIEF, WORK], remove: [] }, { legacy = false } = {}) {
      const administrator = factory({ ...profile,
        rolePolicyAuthority: { roleIds: [CHIEF.id] },
        authorize: ({ action }) => action === 'role_policy_update',
      });
      try {
        const updateContext = { actor: A, requestId: randomUUID(),
          expectedPolicyRevision: administrator.getRolePolicy().header?.revision ?? null };
        return legacy
          ? retireLegacyRolePolicy(administrator, { ...profile, now: () => NOW }, input, updateContext)
          : administrator.updateRolePolicy(input, updateContext);
      } finally { administrator.close(); }
    },
    async call(args, actor = B) {
      const result = await runCLI(args.includes('--project') ? args : [...args, '--project', root], { cwd: root,
        env: { NOMERA_SHIFT_SESSION_ID: actor.sessionUuid, NOMERA_SHIFT_AGENT: actor.name },
        openStore: factory,
      });
      assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
      return { exitCode: result.exitCode, ...JSON.parse(result.output) };
    },
  };
}

test('direct CLI claim admits a durable-only role absent from the unchanged profile', async t => {
  const f = fixture(t);
  f.updatePolicy();
  const task = f.create('durable-task', WORK.id);
  const policy = f.read(store => store.getRolePolicy());
  const advice = await f.call(['task', 'next']);
  assert.equal(advice.ok, true, JSON.stringify(advice));
  assert.equal(advice.task.id, task.id);
  assert.equal(advice.selection.action, 'claim');
  const result = await f.call(['task', 'claim', task.id, '--revision', '1',
    '--request-id', 'claim-durable']);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.exitCode, 0);
  const actual = f.read(store => store.getTask(task.id));
  const receipt = f.read(store => store.getRequest('claim-durable'));
  assert.equal(actual.assignment.holder.sessionUuid, B.sessionUuid);
  assert.equal(actual.assignmentGeneration, 1);
  assert.equal(task.assignmentGeneration, 0);
  // Bind the original CLI fences without restoring a historical request body.
  assert.equal(receipt.result.digest, createHash('sha256').update(canonicalJSON({
    projectId: f.projectId, operation: 'claim', targetId: task.id,
    actor: { ...B, role: null }, expectedRevision: task.revision,
    assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration, input: {},
  })).digest('hex'));
  assert.deepEqual(receipt.result.target, { kind: 'task', id: task.id });
  assert.equal(receipt.result.revision, actual.revision);
  assert.equal(receipt.result.result.assignmentId, actual.assignment.id);
  assert.deepEqual(f.read(store => store.getRolePolicy()), policy);
  f.assertProfileUnchanged();
});

test('direct CLI claim preserves durable capacity refusal and its unchanged authority', async t => {
  const f = fixture(t);
  f.updatePolicy();
  const occupied = f.create('occupied-durable-task', WORK.id);
  f.read(store => store.claimTask(occupied.id, {}, context(B, occupied)));
  const pending = f.create('pending-durable-task', WORK.id);
  const before = f.authority();
  const result = await f.call(['task', 'claim', pending.id, '--revision', '1',
    '--request-id', 'claim-full-role'], A);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'ROLE_BUSY');
  assert.deepEqual(f.authority(), before);
  assert.equal(f.read(store => store.getRequest('claim-full-role')), null);
  f.assertProfileUnchanged();
});

test('a historical empty durable catalogue refuses a role still present in the profile', async t => {
  const f = fixture(t);
  f.updatePolicy();
  const pending = f.create('profile-only-task', CHIEF.id);
  f.updatePolicy({ upsert: [], remove: [CHIEF.id, WORK.id] }, { legacy: true });
  const policy = f.read(store => store.getRolePolicy());
  assert.equal(policy.header.roleCount, 0);
  assert.deepEqual(policy.roles, []);
  const before = f.authority();
  const result = await f.call(['task', 'claim', pending.id, '--revision', '1',
    '--request-id', 'claim-empty-policy']);
  assert.equal(result.ok, false, JSON.stringify(result));
  assert.equal(result.error.code, 'ROLE_NOT_CONFIGURED');
  assert.deepEqual(f.authority(), before);
  assert.equal(f.read(store => store.getRequest('claim-empty-policy')), null);
  f.assertProfileUnchanged();
});

test('direct CLI claim replays its durable receipt after the role is retired', async t => {
  const f = fixture(t);
  f.updatePolicy();
  const task = f.create('historical-durable-task', WORK.id);
  const args = ['task', 'claim', task.id, '--revision', '1', '--request-id', 'claim-before-retirement'];
  const first = await f.call(args);
  assert.equal(first.ok, true, JSON.stringify(first));
  const receipt = f.read(store => store.getRequest('claim-before-retirement'));
  f.updatePolicy({ upsert: [], remove: [WORK.id] });
  const before = f.authority();
  const replay = await f.call(args);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.result.assignmentId, receipt.result.result.assignmentId);
  assert.equal(replay.digest, receipt.result.digest);
  assert.equal(replay.revision, receipt.result.revision);
  assert.deepEqual(replay.target, receipt.result.target);
  assert.deepEqual(replay.result, receipt.result.result);
  assert.deepEqual(f.read(store => store.getRequest('claim-before-retirement')), receipt);
  assert.deepEqual(f.authority(), before);
  f.assertProfileUnchanged();
});

test('unknown durable policy retains the legacy missing-role guard and configured claim', async t => {
  const f = fixture(t);
  assert.equal(f.read(store => store.getRolePolicy()).header, null);
  const missing = f.create('unconfigured-task', WORK.id);
  const before = f.authority();
  const refused = await f.call(['task', 'claim', missing.id, '--revision', '1',
    '--request-id', 'claim-unconfigured']);
  assert.equal(refused.ok, false, JSON.stringify(refused));
  assert.equal(refused.error.code, 'ROLE_NOT_FOUND');
  assert.deepEqual(f.authority(), before);
  assert.equal(f.read(store => store.getRequest('claim-unconfigured')), null);
  const configured = f.create('configured-task', CHIEF.id);
  const admitted = await f.call(['task', 'claim', configured.id, '--revision', '1',
    '--request-id', 'claim-configured'], A);
  assert.equal(admitted.ok, true, JSON.stringify(admitted));
  assert.equal(f.read(store => store.getTask(configured.id)).assignment.holder.sessionUuid, A.sessionUuid);
  assert.equal(f.read(store => store.getRolePolicy()).header, null);
  f.assertProfileUnchanged();
});
