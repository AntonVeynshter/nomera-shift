// Native held-role policy caller controls, including original seed replay.
// Separate from the immutable 9f controls; use the actual SQLite Store.
import test from 'node:test';
import assert from 'node:assert/strict';
import { retireLegacyRolePolicy } from './support/legacy-role-policy-fixture.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCallerBoundServer, createReadOnlyServer } from '../src/mcp-server.mjs';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore, StoreError } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { DatabaseSync } from 'node:sqlite';
import { detailWriter } from '../src/format.mjs';
import { createExecutionContext, requireExecutionBudget } from '../src/execution-context.mjs';

const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Policy caller A' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Policy caller B' };
const CHIEF = 'shift-chief-architect', KEEPER = 'shift-decision-keeper';
const NOW = 2_000_000_000_000, LEASE = 60_000;
const fullRole = (id, extra = {}) => ({ id, title: 'Complete ' + id, capacity: 2,
  criticality: 'high', scope: 'resource', resource: 'build-one',
  description: 'Keep the complete description.', instructions: 'Keep the complete instructions.', ...extra });
const authorityRoles = () => [CHIEF, KEEPER].map(id => ({
  id, title: id, capacity: 1, criticality: 'critical', scope: 'project', resource: null,
}));
const ctx = (actor, task, requestId = randomUUID()) => ({ actor, requestId,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}) });
const policyInput = (expectedPolicyRevision, delta) => ({
  requestId: randomUUID(), expectedPolicyRevision, ...(delta === undefined ? {} : { delta }),
});

function fixture(t, initialRoles = [...authorityRoles(), fullRole('work')]) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-policy-callers-')));
  const profile = initializeProject(root, { id: 'policy-callers' });
  const settings = taskStoreOptions(profile), cleanup = [], handles = [], creationRequests = [];
  let now = NOW, expectedAuthorityRoleIds = [CHIEF, KEEPER], historicalOnly = false;
  const callerCalls = { policyReads: 0, policyWrites: 0 };
  const selectedProfile = changes => {
    const file = path.join(root, '.nomera-shift', 'profile.json');
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    Object.assign(value, changes);
    fs.writeFileSync(file, JSON.stringify(value) + '\n');
  };
  selectedProfile({ roles: initialRoles, policy: { rolePolicyAuthorityRoleIds: [CHIEF, KEEPER] } });
  const nativeOptions = { ...settings, now: () => now, leaseMs: LEASE,
    rolePolicies: { ...Object.fromEntries([...authorityRoles(), ...initialRoles].map(role => [role.id, role])),
      'shift-decision-keeper-backup': { capacity: 1 } },
    rolePolicyAuthority: { roleIds: [CHIEF, KEEPER] }, authorize: () => true };
  const open = extra => {
    const handle = openStore({ ...nativeOptions, ...extra }); handles.push(handle); return handle;
  };
  const store = open({ initialize: true });
  const callerOpen = options => {
    assert.equal(options.initialize, false);
    assert.equal(options.adapter, 'sqlite');
    assert.equal(options.projectId, settings.projectId);
    assert.deepEqual(options.rolePolicyAuthority, { roleIds: expectedAuthorityRoleIds });
    const handle = openStore({ ...options, now: () => now }); handles.push(handle);
    return { ...handle,
      getRolePolicy(...args) {
        callerCalls.policyReads++;
        assert.equal(historicalOnly, false, 'A matched seed must not read today’s catalogue.');
        return handle.getRolePolicy(...args);
      },
      updateRolePolicy(...args) {
        callerCalls.policyWrites++;
        assert.equal(historicalOnly, false, 'A matched seed must not dispatch policy again.');
        return handle.updateRolePolicy(...args);
      },
    };
  };
  const hold = (role = CHIEF, actor = A) => {
    const request = ctx(actor);
    creationRequests.push(request.requestId);
    const created = store.createTask({ id: randomUUID(), role, title: 'Hold the actual administrative role',
      acceptance: 'Use the native current lease and assignment.' }, request);
    assert.equal(created.target.kind, 'task');
    const task = store.getTask(created.target.id);
    const claimed = store.claimTask(task.id, {}, ctx(actor, task));
    assert.deepEqual(claimed.target, { kind: 'task', id: task.id });
    return store.getTask(task.id);
  };
  t.after(async () => {
    const failures = [];
    for (const close of cleanup.reverse()) try { await close(); } catch (error) { failures.push(error); }
    for (const handle of handles) try { handle.close(); } catch (error) { failures.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Policy fixture cleanup failed.');
  });
  return { root, profile, settings, store, cleanup, open, callerOpen, hold, selectedProfile, creationRequests,
    expectAuthorityRoleIds: ids => { expectedAuthorityRoleIds = ids; },
    advance: amount => { now += amount; }, now: () => now, callerCalls,
    historicalOnly: value => { historicalOnly = value; },
    events: () => store.events({ limit: 1000 }).items,
    nativeSeed(requestId = randomUUID(), actor = A, input = { upsert: initialRoles, remove: [] }) {
      return store.updateRolePolicy(input, { actor, requestId, expectedPolicyRevision: null });
    },
  };
}
async function cli(f, action, input, actor = A, runtime = {}) {
  const args = ['role', action, ...(action === 'retire' ? [input.roleId] : []),
    '--project', f.root, '--agent-id', actor.sessionUuid, '--agent', actor.name,
    '--request-id', input.requestId, '--policy-revision', String(input.expectedPolicyRevision)];
  if (Object.hasOwn(input, 'delta')) args.push('--delta', JSON.stringify(input.delta));
  if (Object.hasOwn(input, 'role')) args.push('--definition', JSON.stringify(input.role));
  const result = await runCLI(args, { cwd: f.root, env: {}, openStore: f.callerOpen, ...runtime });
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048, result.output);
  return { value: JSON.parse(result.output), exitCode: result.exitCode };
}
async function complete(f, value) {
  if (!value.detail) return value;
  let offset = 0, text = '';
  for (let count = 0; count < 100; count++) {
    const result = await runCLI(['details', 'show', value.detail, '--project', f.root, '--offset', String(offset)],
      { cwd: f.root, env: {} });
    assert.equal(result.exitCode, 0, result.output);
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    const page = JSON.parse(result.output);
    assert.equal(page.detail, value.detail);
    assert.equal(page.offset, offset);
    text += page.chunk;
    if (page.nextOffset === null) return JSON.parse(text);
    assert.ok(page.nextOffset > offset);
    offset = page.nextOffset;
  }
  assert.fail('The finite detail payload did not reach EOF.');
}
function assertReceipt(value, receipt, replayed) {
  assert.equal(value.requestId, receipt.requestId);
  assert.equal(value.projectId, receipt.result.projectId);
  assert.equal(value.eventSeq, receipt.result.eventSeq);
  assert.equal(value.replayed, replayed);
  assert.equal(value.committed, true);
  assert.equal(value.policyRevision, receipt.result.result.policyRevision);
  assert.equal(value.roleCount, receipt.result.result.roleCount);
}

// These operands are retained by the test before dispatch. The native digest
// proves exact field absence without a retained request body or today's catalogue.
function policyDigest(f, expectedPolicyRevision, input, actor = A) {
  return createHash('sha256').update(canonicalJSON({
    projectId: f.profile.projectId, operation: 'role_policy_update',
    actor: { ...actor, role: actor.role ?? null }, expectedPolicyRevision, input,
  })).digest('hex');
}
function assertPolicyReceipt(f, requestId, expectedPolicyRevision, input, actor = A) {
  const receipt = f.store.getRequest(requestId);
  const digest = policyDigest(f, expectedPolicyRevision, input, actor);
  assert.equal(receipt.requestId, requestId);
  assert.equal(receipt.operation, 'role_policy_update');
  assert.equal(receipt.digest, digest);
  assert.equal(receipt.result.digest, digest);
  assert.equal(receipt.result.requestId, requestId);
  assert.equal(receipt.result.operation, 'role_policy_update');
  assert.equal(receipt.result.actorId, actor.sessionUuid);
  assert.equal(receipt.result.projectId, f.profile.projectId);
  assert.deepEqual(receipt.result.target, { kind: 'role_policy', id: f.profile.projectId });
  assert.equal(receipt.result.revision, expectedPolicyRevision === null ? 1 : expectedPolicyRevision + 1);
  assert.equal(receipt.result.result.policyRevision, receipt.result.revision);
  for (const value of [receipt, receipt.result])
    assert.equal(Object.hasOwn(value, 'request'), false);
  assert.equal(Object.hasOwn(receipt.result, 'task'), false);
  return receipt;
}

test('CLI policy seed rejects a non-null revision before opening a cold SQLite writer', async t => {
  const f = fixture(t); f.hold(); f.store.close();
  const state = db => db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all()
    .map(({ name }) => [name, db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '"')
      .all().map(row => JSON.stringify(row)).sort()]);
  const setup = new DatabaseSync(f.profile.dbPath, { allowExtension: false });
  let beforeState;
  try {
    assert.equal(setup.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
    assert.equal(setup.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete');
    beforeState = state(setup);
  } finally { setup.close(); }
  const bytes = fs.readFileSync(f.profile.dbPath);
  const sidecars = () => ['-wal', '-shm', '-journal'].map(suffix =>
    fs.existsSync(f.profile.dbPath + suffix));
  assert.deepEqual(sidecars(), [false, false, false]);
  let opened = 0;
  const result = await cli(f, 'policy-seed', policyInput(1), A, {
    openStore(options) { opened++; return f.callerOpen(options); },
  });
  const afterBytes = fs.readFileSync(f.profile.dbPath), afterSidecars = sidecars();
  const reader = new DatabaseSync(f.profile.dbPath, { readOnly: true, allowExtension: false });
  let mode, afterState;
  try {
    mode = reader.prepare('PRAGMA journal_mode').get().journal_mode;
    afterState = state(reader);
  } finally { reader.close(); }
  t.diagnostic(JSON.stringify({ writerOpens: opened, journalMode: mode,
    databaseBytesUnchanged: afterBytes.equals(bytes), sidecars: afterSidecars,
    policyEventsReceiptsUnchanged: JSON.stringify(afterState) === JSON.stringify(beforeState) }));
  assert.equal(result.exitCode, 1, JSON.stringify(result.value));
  assert.equal(result.value.error.code, 'ROLE_POLICY_REVISION_REQUIRED');
  assert.equal(result.value.effect, 'absent');
  assert.deepEqual(afterState, beforeState);
  assert.equal(opened, 0);
  assert.equal(mode, 'delete');
  assert.deepEqual(afterBytes, bytes);
  assert.deepEqual(afterSidecars, [false, false, false]);
});

test('CLI explicitly seeds the full catalogue and applies complete role definitions and raw settings', { timeout: 15000 }, async t => {
  const f = fixture(t), held = f.hold(), before = f.events();
  const partial = await cli(f, 'policy-update', policyInput(null, { upsert: [fullRole('partial')] }));
  assert.equal(partial.value.error.code, 'ROLE_POLICY_SEED_REQUIRED');
  assert.deepEqual(f.events(), before);
  assert.equal(f.store.getRolePolicy().header, null);
  const seed = policyInput(null);
  const seedRoles = [...authorityRoles(), fullRole('work')];
  const first = await cli(f, 'policy-seed', seed);
  assert.equal(first.exitCode, 0);
  const original = assertPolicyReceipt(f, seed.requestId, null, { upsert: seedRoles, remove: [] });
  assertReceipt(first.value, original, false);
  assert.deepEqual((await complete(f, first.value)).result, original.result.result);
  assert.equal(original.result.result.changedCount, seedRoles.length);
  assert.equal(original.result.result.removedCount, 0);
  assert.deepEqual(f.store.getRolePolicy().roles, seedRoles);
  assert.deepEqual(f.events().at(-1).details.authority, { roleId: CHIEF, taskId: held.id,
    assignmentId: held.assignment.id, assignmentGeneration: held.assignmentGeneration, validUntilMs: NOW + LEASE });
  const created = { ...policyInput(1), role: fullRole('new') };
  assert.equal((await cli(f, 'create', created)).exitCode, 0);
  const changed = { ...policyInput(2), role: fullRole('new', { title: 'New complete title',
    description: 'New complete description', instructions: 'New complete instructions', capacity: 3 }) };
  assert.equal((await cli(f, 'update', changed)).exitCode, 0);
  assert.deepEqual(f.store.getRolePolicy({ roleIds: ['new'] }).roles, [changed.role]);
  const delta = { coordinatorSessionUuids: [], preparationClaimRoleIds: ['work'] };
  const settings = policyInput(3, delta);
  assert.equal((await cli(f, 'policy-update', settings)).exitCode, 0);
  const settingsReceipt = assertPolicyReceipt(f, settings.requestId, 3, delta);
  assert.notEqual(settingsReceipt.digest, policyDigest(f, 3, { ...delta, upsert: [] }),
    'An absent upsert remains distinct from an explicit empty upsert in the original canonical intent.');
  const retired = await cli(f, 'retire', { ...policyInput(4), roleId: 'new' });
  assert.equal(retired.exitCode, 0);
  assert.deepEqual(f.store.getRolePolicy({ roleIds: ['new'] }).roles, []);
  assert.equal(f.store.getTask(held.id).assignmentGeneration, held.assignmentGeneration);
});

test('native raw policy replay keeps old field absence after historical authority retirement, expiry and invalid current profile', { timeout: 15000 }, async t => {
  const f = fixture(t); f.hold(); f.nativeSeed();
  const input = policyInput(1, { upsert: [{ id: 'historic', capacity: 3 }] });
  const original = f.store.updateRolePolicy(input.delta, { actor: A, requestId: input.requestId, expectedPolicyRevision: 1 });
  const receipt = f.store.getRequest(input.requestId);
  retireLegacyRolePolicy(f.store, { ...f.settings, now: f.now },
    { remove: f.store.getRolePolicy().roles.map(role => role.id) },
    { actor: A, requestId: randomUUID(), expectedPolicyRevision: 2 });
  f.advance(LEASE + 1);
  f.selectedProfile({ roles: [{ id: 'today', unsupported: true }],
    policy: { rolePolicyAuthorityRoleIds: null } });
  f.expectAuthorityRoleIds([]);
  const before = f.events(), policy = f.store.getRolePolicy();
  const replay = await cli(f, 'policy-update', input);
  assert.equal(replay.exitCode, 0);
  assertReceipt(replay.value, receipt, true);
  const replayed = await complete(f, replay.value);
  assert.deepEqual(replayed.result, original.result);
  assert.equal(replayed.digest, original.digest);
  assert.deepEqual(receipt.result, original);
  assert.deepEqual(f.store.getRequest(input.requestId), receipt);
  assertPolicyReceipt(f, input.requestId, 1, input.delta);
  assert.notEqual(receipt.digest, policyDigest(f, 1, { ...input.delta, remove: [] }),
    'Original remove absence cannot be replaced with an empty list.');
  assert.notEqual(receipt.digest, policyDigest(f, 1, { ...input.delta, coordinatorSessionUuids: [] }),
    'Original coordinatorSessionUuids absence cannot be replaced with an empty list.');
  assert.deepEqual(f.events(), before);
  assert.deepEqual(f.store.getRolePolicy(), policy);
  const conflict = await cli(f, 'policy-update', input, B);
  assert.equal(conflict.value.error.code, 'REQUEST_ID_CONFLICT');
  const fresh = policyInput(policy.header.revision, { upsert: [fullRole('fresh-invalid-current')] });
  const refused = await cli(f, 'policy-update', fresh);
  assert.equal(refused.value.error.code, 'INVALID_ROLE_POLICY');
  assert.equal(f.store.getRequest(fresh.requestId), null);
  assert.deepEqual(f.store.getRequest(input.requestId), receipt);
  assert.deepEqual(f.events(), before);
  const read = await runCLI(['role', 'list', '--project', f.root], { cwd: f.root, env: {} });
  assert.equal(read.exitCode, 1, 'Existing ordinary role-profile validation is not relaxed.');
});

test('seed replay requires a compatible original policy intent and never reseeds a historical empty header', { timeout: 15000 }, async t => {
  const f = fixture(t); f.hold();
  const seed = policyInput(null);
  f.nativeSeed(seed.requestId);
  const receipt = f.store.getRequest(seed.requestId);
  const nonSeedRequest = randomUUID();
  f.store.updateRolePolicy({ upsert: [fullRole('later')], remove: [] },
    { actor: A, requestId: nonSeedRequest, expectedPolicyRevision: 1 });
  retireLegacyRolePolicy(f.store, { ...f.settings, now: f.now },
    { remove: f.store.getRolePolicy().roles.map(role => role.id) },
    { actor: A, requestId: randomUUID(), expectedPolicyRevision: 2 });
  assert.equal(f.store.getRolePolicy().header.roleCount, 0);
  f.advance(LEASE + 1);
  f.selectedProfile({ roles: null });
  const before = f.events(), policy = f.store.getRolePolicy();
  f.historicalOnly(true);
  const replay = await cli(f, 'policy-seed', seed);
  assert.equal(replay.exitCode, 0);
  assertReceipt(replay.value, receipt, true);
  assert.equal(replay.value.digest, receipt.digest);
  assert.deepEqual(replay.value.result, receipt.result.result);
  assert.deepEqual(f.callerCalls, { policyReads: 0, policyWrites: 0 });
  f.historicalOnly(false);
  const refused = await cli(f, 'policy-seed', policyInput(null));
  assert.equal(refused.value.error.code, 'ROLE_POLICY_ALREADY_INITIALIZED');
  f.historicalOnly(true);
  const foreign = f.creationRequests[0];
  const conflict = await cli(f, 'policy-seed', { requestId: foreign, expectedPolicyRevision: null });
  assert.equal(conflict.value.error.code, 'REQUEST_ID_CONFLICT');
  const wrongRevision = await cli(f, 'policy-seed', { requestId: nonSeedRequest, expectedPolicyRevision: null });
  assert.equal(wrongRevision.value.error.code, 'REQUEST_ID_CONFLICT');
  const wrongActor = await cli(f, 'policy-seed', seed, B);
  assert.equal(wrongActor.value.error.code, 'REQUEST_ID_CONFLICT');
  assert.deepEqual(f.events(), before);
  assert.deepEqual(f.store.getRequest(seed.requestId), receipt);

  const renamed = await cli(f, 'policy-seed', seed, { ...A, name: 'Changed original name' });
  assert.equal(renamed.value.error.code, 'REQUEST_ID_CONFLICT');
  const wrongFence = await cli(f, 'policy-seed', { ...seed, expectedPolicyRevision: 1 });
  assert.equal(wrongFence.value.error.code, 'ROLE_POLICY_REVISION_REQUIRED');
  const closeFailure = await cli(f, 'policy-seed', seed, A, { openStore(options) {
    const native = f.callerOpen(options);
    return { ...native, close() { native.close(); throw new Error('Owned close after matched seed'); } };
  } });
  assert.equal(closeFailure.value.error.code, 'STORE_CLOSE_FAILED');
  assertReceipt(closeFailure.value, receipt, true);
  assert.deepEqual(f.store.getRolePolicy(), policy);
  assert.equal(f.callerCalls.policyWrites, 0);

  f.advance(24 * 60 * 60 * 1000 + 1);
  const cleaner = createSqliteClient({ ...f.settings, now: f.now });
  try { assert.equal(cleaner.call('cleanupReceipts', { maxBatches: 4 }).error, null); }
  finally { cleaner.close(); }
  const evidence = f.store.getRequestEvidence(seed.requestId);
  assert.equal(evidence.receipt, null);
  assert.equal(evidence.committed.digest, receipt.digest);
  const expired = await cli(f, 'policy-seed', seed);
  assert.equal(expired.exitCode, 1);
  assert.equal(expired.value.error.code, 'ALREADY_COMMITTED');
  assert.equal(expired.value.committed, true);
  assert.equal(expired.value.effect, 'committed');
  assert.equal(expired.value.replayed, false);
  assert.equal(expired.value.eventSeq, receipt.result.eventSeq);
  assert.equal(expired.value.currentRevision, policy.header.revision);
  for (const actor of [B, { ...A, name: 'Changed original name' }]) {
    const conflict = await cli(f, 'policy-seed', seed, actor);
    assert.equal(conflict.value.error.code, 'REQUEST_ID_CONFLICT');
    assert.notEqual(conflict.value.committed, true);
  }
  const wrongExpiredOperation = await cli(f, 'policy-seed',
    { requestId: foreign, expectedPolicyRevision: null });
  assert.equal(wrongExpiredOperation.value.error.code, 'REQUEST_ID_CONFLICT');
  assert.notEqual(wrongExpiredOperation.value.committed, true);
  assert.equal(f.callerCalls.policyWrites, 0);
  assert.deepEqual(f.store.getRolePolicy(), policy);
  assert.deepEqual(f.events(), before);
});


test('policy seed preserves the exact native shape distinction instead of inferring it from changed IDs',
  { timeout: 15000 }, async t => {
    for (const nativeInput of [
      { upsert: [...authorityRoles(), fullRole('work')] },
      { upsert: [...authorityRoles(), fullRole('work')], remove: [], coordinatorSessionUuids: [] },
    ]) {
      const f = fixture(t); f.hold();
      const request = policyInput(null);
      f.nativeSeed(request.requestId, A, nativeInput);
      const receipt = assertPolicyReceipt(f, request.requestId, null, nativeInput);
      const policy = f.store.getRolePolicy(), before = f.events();
      f.selectedProfile({ roles: null });
      f.historicalOnly(true);
      const refused = await cli(f, 'policy-seed', request);
      assert.equal(refused.value.error.code, 'REQUEST_ID_CONFLICT');
      assert.notEqual(refused.value.committed, true);
      assert.deepEqual(f.callerCalls, { policyReads: 0, policyWrites: 0 });
      assert.deepEqual(f.store.getRequest(request.requestId), receipt);
      assert.deepEqual(f.store.getRolePolicy(), policy);
      assert.deepEqual(f.events(), before);
    }
  });

test('policy seed compares the full original native actor including a role', { timeout: 15000 }, async t => {
  const f = fixture(t); f.hold();
  const request = policyInput(null), actor = { ...A, role: 'Original native role' };
  const originalInput = { upsert: [...authorityRoles(), fullRole('work')], remove: [] };
  f.nativeSeed(request.requestId, actor, originalInput);
  const receipt = assertPolicyReceipt(f, request.requestId, null, originalInput, actor);
  const policy = f.store.getRolePolicy(), before = f.events();
  assert.equal(before.at(-1).actor.role, actor.role);
  f.historicalOnly(true);
  const refused = await cli(f, 'policy-seed', request, A);
  assert.equal(refused.value.error.code, 'REQUEST_ID_CONFLICT');
  assert.notEqual(refused.value.committed, true);
  assert.deepEqual(f.callerCalls, { policyReads: 0, policyWrites: 0 });
  assert.deepEqual(f.store.getRequest(request.requestId), receipt);
  assert.deepEqual(f.store.getRolePolicy(), policy);
  assert.deepEqual(f.events(), before);
});

test('policy seed identifies old permanent events without the original shape fact', { timeout: 15000 }, async t => {
  const f = fixture(t); f.hold();
  const request = policyInput(null);
  f.nativeSeed(request.requestId);
  const receipt = f.store.getRequest(request.requestId), policy = f.store.getRolePolicy();
  const originalEvent = f.events().find(event => event.seq === receipt.result.eventSeq);
  const { requestId, changedRoleIds, removedRoleIds, authority } = originalEvent.details;
  // Real native commit, then the exact pre-scalar permanent-event shape. The
  // fingerprint, original short receipt and all original coordinates stay exact.
  originalEvent.details = { requestId, changedRoleIds, removedRoleIds, authority };
  const db = new DatabaseSync(f.settings.dbPath);
  try {
    assert.equal(db.prepare('UPDATE events SET json=? WHERE seq=?')
      .run(JSON.stringify(originalEvent), originalEvent.seq).changes, 1);
  } finally { db.close(); }
  const before = f.events();
  f.historicalOnly(true);
  const refused = await cli(f, 'policy-seed', request);
  assert.equal(refused.value.error.code, 'REQUEST_REPLAY_UNAVAILABLE');
  assert.notEqual(refused.value.committed, true);
  assert.deepEqual(f.callerCalls, { policyReads: 0, policyWrites: 0 });
  assert.deepEqual(f.store.getRequest(request.requestId), receipt);
  assert.deepEqual(f.store.getRolePolicy(), policy);
  assert.deepEqual(f.events(), before);
});

test('fresh seed rejects unsupported or null whole profile catalogue without silently discarding it', { timeout: 15000 }, async t => {
  const f = fixture(t); f.hold();
  const before = f.events();
  for (const [roles, expectedCode] of [
    [null, 'INVALID_ROLE_POLICY'],
    [[...authorityRoles(), { ...fullRole('bad'), unexpected: 'must not disappear' }], 'INVALID_ROLE_REGISTRY'],
  ]) {
    f.selectedProfile({ roles });
    const input = policyInput(null), result = await cli(f, 'policy-seed', input);
    assert.equal(result.exitCode, 1);
    assert.equal(result.value.error.code, expectedCode);
    assert.equal(f.store.getRequest(input.requestId), null);
    assert.equal(f.store.getRolePolicy().header, null);
    assert.deepEqual(f.events(), before);
  }
});

test('held keeper grants actual fresh authority while a title, UUID or backup seat does not', { timeout: 15000 }, async t => {
  const f = fixture(t);
  f.selectedProfile({ policy: { coordinatorSessionUuids: [A.sessionUuid],
    rolePolicyAuthorityRoleIds: [CHIEF, KEEPER] } });
  f.hold('shift-decision-keeper-backup');
  const before = f.events();
  const refused = await cli(f, 'policy-seed', policyInput(null));
  assert.equal(refused.value.error.code, 'NOT_AUTHORIZED');
  assert.deepEqual(f.events(), before);
  const held = f.hold(KEEPER, B);
  const allowed = await cli(f, 'policy-seed', policyInput(null), B);
  assert.equal(allowed.exitCode, 0);
  assert.equal(f.events().at(-1).details.authority.taskId, held.id);
  assert.equal(f.events().at(-1).details.authority.roleId, KEEPER);
  f.advance(LEASE);
  const expired = policyInput(1, { upsert: [fullRole('expired')] });
  assert.equal((await cli(f, 'policy-update', expired, B)).value.error.code, 'NOT_AUTHORIZED');
  assert.equal(f.store.getRequest(expired.requestId), null);
});

for (const [actor, revision, code] of [
  [B, 2, 'NOT_AUTHORIZED'], [A, 1, 'ROLE_POLICY_REVISION_CONFLICT'],
]) test('CLI reports a definite native policy refusal without a write: ' + code, async t => {
  const f = fixture(t), held = f.hold(); f.nativeSeed();
  f.store.updateRolePolicy({ upsert: [fullRole('work', { capacity: 3 })] },
    { actor: A, requestId: randomUUID(), expectedPolicyRevision: 1 });
  const policy = f.store.getRolePolicy(), before = f.events();
  assert.equal(policy.header.revision, 2);
  const input = policyInput(revision, { upsert: [fullRole('refused')] });
  const result = await cli(f, 'policy-update', input, actor);
  assert.equal(result.exitCode, 1);
  assert.equal(result.value.ok, false, JSON.stringify(result.value));
  assert.equal(result.value.error.code, code);
  assert.equal(result.value.effect, 'absent');
  assert.notEqual(result.value.committed, true);
  assert.equal(f.store.getRequest(input.requestId), null);
  assert.deepEqual(f.store.getRolePolicy(), policy);
  assert.deepEqual(f.store.getTask(held.id), held);
  assert.deepEqual(f.events(), before);
});

test('CLI keeps one original context and complete native receipt across output expiry and close failure', { timeout: 15000 }, async t => {
  const f = fixture(t); f.hold(); f.nativeSeed();
  let elapsed = 0, opened = 0, closed = 0, calls = 0, late = 0, outcome;
  const operationContext = createExecutionContext({ deadlineMs: 100 }, { now: () => elapsed });
  elapsed = 100;
  const input = policyInput(1, { upsert: [fullRole('large', { instructions: 'z'.repeat(9000) })] });
  const initial = await cli(f, 'policy-update', input, A, { operationContext,
    openStore() { opened++; assert.fail('Expired input cannot open Store.'); } });
  assert.equal(initial.value.error.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(opened, 0);
  elapsed = 0;
  const liveContext = createExecutionContext({ deadlineMs: 100 }, { now: () => elapsed });
  const realpath = fs.realpathSync.native;
  const methods = new Map(['lstatSync', 'statSync', 'readFileSync', 'openSync', 'mkdirSync', 'readdirSync']
    .map(name => [name, fs[name]]));
  const observe = file => {
    if (elapsed < 100 || typeof file !== 'string') return;
    const resolved = path.resolve(file);
    if (resolved === f.root || resolved.startsWith(f.root + path.sep)) {
      late++; assert.fail('No scope or detail I/O may begin after the original clock expires.');
    }
  };
  fs.realpathSync.native = function (...args) { observe(args[0]); return Reflect.apply(realpath, this, args); };
  for (const [name, original] of methods)
    fs[name] = function (...args) { observe(args[0]); return Reflect.apply(original, this, args); };
  let result;
  try {
    result = await cli(f, 'policy-update', input, A, { operationContext: liveContext,
      openStore(options) {
        assert.equal(options.operationContext, liveContext); opened++;
        const actual = f.callerOpen(options);
        return { ...actual, updateRolePolicy(...args) {
          calls++; outcome = actual.updateRolePolicy(...args); elapsed = 100; return outcome;
        }, close() { closed++; actual.close(); throw new Error('Private close failure'); } };
      } });
  } finally {
    fs.realpathSync.native = realpath;
    for (const [name, original] of methods) fs[name] = original;
  }
  const receipt = f.store.getRequest(input.requestId);
  assert.equal(outcome.replayed, false);
  assert.deepEqual(outcome.result, receipt.result);
  assert.equal(receipt.result.target.kind, 'role_policy');
  assert.equal(Object.hasOwn(receipt.result, 'header'), false);
  // A large input is not an oversized native short result. Its complete success
  // envelope fits, so expiry cannot invent a primary output/detail failure.
  const fittingReply = { ok: true, kind: 'role-policy', ...receipt.result,
    policyRevision: receipt.result.result.policyRevision, roleCount: receipt.result.result.roleCount,
    committed: true, replayed: false };
  assert.ok(Buffer.byteLength(JSON.stringify(receipt.result) + '\n', 'utf8') <= 2048);
  assert.ok(Buffer.byteLength(JSON.stringify(fittingReply) + '\n', 'utf8') <= 2048);
  assert.equal(result.exitCode, 1);
  assert.equal(result.value.ok, false);
  assert.equal(result.value.error.code, 'STORE_CLOSE_FAILED');
  assert.equal(Object.hasOwn(result.value.error, 'causeCode'), false);
  assert.equal(Object.hasOwn(result.value, 'cleanupFailed'), false);
  assertReceipt(result.value, receipt, false);
  assert.equal(result.value.policyRevision, 2);
  assert.equal(result.value.roleCount, 4);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'details')), false);
  assert.equal(Object.hasOwn(result.value, 'detail'), false);
  assert.deepEqual([opened, closed, calls, late], [1, 1, 1, 0]);
  assert.equal(elapsed, 100);
  assert.equal(JSON.stringify(result).includes('Private close'), false);
});

test('CLI retained policy replay survives a real closed connection fault without a second event', { timeout: 15000 }, async t => {
  const f = fixture(t); f.hold(); f.nativeSeed();
  const input = policyInput(1, { upsert: [fullRole('retained')] });
  f.store.updateRolePolicy(input.delta, { actor: A, requestId: input.requestId, expectedPolicyRevision: 1 });
  const receipt = f.store.getRequest(input.requestId), before = f.events();
  let closed = 0;
  const result = await cli(f, 'policy-update', input, A, { openStore(options) {
    const actual = f.callerOpen(options);
    return { ...actual, close() { closed++; actual.close(); throw new Error('Owned close fault'); } };
  } });
  assert.equal(result.value.error.code, 'STORE_CLOSE_FAILED');
  assertReceipt(result.value, receipt, true);
  assert.equal(closed, 1);
  assert.deepEqual(f.events(), before);
});

test('d050 policy CLI preserves a 200-unit native request key without portable-ID normalization', { timeout: 15000 }, async t => {
  const f = fixture(t); f.hold(); f.nativeSeed();
  const requestId = ' ' + 'Ø'.repeat(198) + ' ';
  assert.equal(requestId.length, 200);
  const delta = { preparationClaimRoleIds: [] };
  f.store.updateRolePolicy(delta, { actor: A, requestId, expectedPolicyRevision: 1 });
  const receipt = f.store.getRequest(requestId), before = f.events();
  f.advance(LEASE + 1);
  const replay = await cli(f, 'policy-update', { requestId, expectedPolicyRevision: 1, delta });
  assert.equal(replay.exitCode, 0, JSON.stringify(replay.value));
  assertReceipt(replay.value, receipt, true);
  assert.equal(replay.value.requestId, requestId);
  assert.deepEqual(f.store.getRequest(requestId), receipt);
  assert.deepEqual(f.events(), before);
});

test('d050 policy CLI admits the original budget before JSON operand parsing and any profile I/O', { timeout: 15000 }, async t => {
  const f = fixture(t), before = f.events();
  let elapsed = 0, opened = 0, touched = 0;
  const original = createExecutionContext({ deadlineMs: 100 }, { now: () => elapsed });
  const realpath = fs.realpathSync.native, readFile = fs.readFileSync;
  const observe = file => { if (typeof file === 'string' && path.resolve(file).startsWith(f.root)) touched++; };
  elapsed = 100;
  let result;
  fs.realpathSync.native = (...args) => { observe(args[0]); return realpath(...args); };
  fs.readFileSync = (...args) => { observe(args[0]); return readFile(...args); };
  try {
    result = await runCLI(['role', 'policy-update', '--project', f.root,
      '--agent-id', A.sessionUuid, '--agent', A.name, '--request-id', randomUUID(),
      '--policy-revision', '1', '--delta', '{'], {
      cwd: f.root, env: {}, operationContext: original,
      openStore() { opened++; assert.fail('Expired input cannot acquire Store.'); },
    });
  } finally { fs.realpathSync.native = realpath; fs.readFileSync = readFile; }
  assert.equal(JSON.parse(result.output).error.code, 'RUN_DEADLINE_EXCEEDED');
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  assert.deepEqual([opened, touched], [0, 0]);
  assert.deepEqual(f.events(), before);
});

test('d050 detail continuation uses the original context and closes an actually opened page before refusing expiry', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const full = { complete: 'A real immutable detail, with Ø and 😀 preserved.' };
  const ref = detailWriter(f.profile)(full);
  const live = await runCLI(['details', 'show', ref, '--project', f.root], { cwd: f.root, env: {} });
  assert.equal(live.exitCode, 0, live.output);
  const page = JSON.parse(live.output);
  assert.equal(page.nextOffset, null);
  assert.deepEqual(JSON.parse(page.chunk), full);
  const file = path.join(f.root, '.nomera-shift', 'details', ref.slice('details:'.length) + '.json');
  const before = fs.readFileSync(file);
  let elapsed = 0, descriptor, opened = 0, read = 0, closed = 0, late = 0;
  const original = createExecutionContext({ deadlineMs: 100 }, { now: () => elapsed });
  const open = fs.openSync, readSync = fs.readSync, close = fs.closeSync, lstat = fs.lstatSync, mkdir = fs.mkdirSync;
  fs.openSync = (...args) => {
    if (elapsed >= 100) { late++; assert.fail('No later open after page expiry.'); }
    const actual = open(...args);
    if (path.resolve(String(args[0])) === file) { descriptor = actual; opened++; elapsed = 100; }
    return actual;
  };
  fs.readSync = (...args) => {
    if (args[0] === descriptor) { read++; assert.fail('An expired open cannot begin the page read.'); }
    return readSync(...args);
  };
  fs.closeSync = (...args) => { if (args[0] === descriptor) closed++; return close(...args); };
  fs.lstatSync = (...args) => { if (elapsed >= 100) { late++; assert.fail('No later path read after page expiry.'); } return lstat(...args); };
  fs.mkdirSync = (...args) => { if (elapsed >= 100) { late++; assert.fail('No late error-detail publication.'); } return mkdir(...args); };
  let result;
  try {
    result = await runCLI(['details', 'show', ref, '--project', f.root], {
      cwd: f.root, env: {}, operationContext: original,
    });
  } finally {
    fs.openSync = open; fs.readSync = readSync; fs.closeSync = close;
    fs.lstatSync = lstat; fs.mkdirSync = mkdir;
  }
  assert.equal(result.exitCode, 1);
  assert.equal(JSON.parse(result.output).error.code, 'RUN_DEADLINE_EXCEEDED');
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  assert.deepEqual([opened, read, closed, late], [1, 0, 1, 0]);
  assert.deepEqual(fs.readFileSync(file), before);
});

test('MCP policy seed binds the held actor and replays the complete catalogue after profile and lease changes',
  { timeout: 15000 }, async t => {
    const initialRoles = [...authorityRoles(), fullRole('work', {
      instructions: 'Retain the full policy instructions, including every quoted "step".\n'.repeat(60),
    })];
    const f = fixture(t, initialRoles), launchActor = { ...A }, contexts = [];
    const server = createCallerBoundServer({
      projectPath: f.root, actor: launchActor,
      env: { NOMERA_SHIFT_SESSION_ID: B.sessionUuid, NOMERA_SHIFT_AGENT: B.name },
      taskStore(options) {
        assert.ok(contexts.at(-1));
        assert.equal(options.operationContext, contexts.at(-1));
        return f.callerOpen(options);
      },
      taskDetailWriter(profile, options) {
        assert.equal(options.operationContext, contexts.at(-1));
        return detailWriter(profile, options);
      },
      createOperationContext() {
        const context = createExecutionContext();
        contexts.push(context);
        return context;
      },
    });
    Object.assign(launchActor, B);
    const connect = async server => {
      const [wire, serverWire] = InMemoryTransport.createLinkedPair();
      const frames = [], send = serverWire.send.bind(serverWire);
      serverWire.send = (...args) => {
        frames.push(structuredClone(args[0]));
        return send(...args);
      };
      const client = new Client({ name: 'role-policy-seed-test', version: '1' }, {
        capabilities: {}, versionNegotiation: { mode: { pin: '2026-07-28' } },
      });
      const bounded = async promise => {
        let timer;
        try {
          return await Promise.race([promise, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error('Policy seed MCP fixture timed out.')), 5000);
          })]);
        } finally { clearTimeout(timer); }
      };
      let serving;
      f.cleanup.push(async () => {
        try { await bounded(client.close()); }
        finally {
          try { if (serving) await bounded(serving.close()); }
          finally { try { await wire.close(); } finally { await serverWire.close(); } }
        }
      });
      serving = await serveStdio(() => server, { transport: serverWire });
      await bounded(client.connect(wire));
      assert.equal(client.getProtocolEra(), 'modern');
      return async input => {
        const from = frames.length;
        await bounded(client.callTool({ name: 'shift_roles_policy_seed', arguments: input }));
        const frame = frames.slice(from).findLast(value => value.result?.content);
        assert.ok(frame?.result?.content, 'The actual SDK must return the policy result.');
        assert.equal(frame.error, undefined);
        assert.ok(Buffer.byteLength(JSON.stringify(frame) + '\n', 'utf8') <= 2048,
          'The complete observed MCP frame must fit, including its actual RPC ID.');
        assert.equal(frame.result._meta?.['io.modelcontextprotocol/serverInfo']?.name, 'nomera-shift-mcp');
        const value = JSON.parse(frame.result.content[0].text);
        assert.equal(frame.result.isError === true, value.ok === false);
        return value;
      };
    };

    const readOnlyCall = await connect(createReadOnlyServer({ projectPath: f.root, env: {} }));
    const readOnlyInput = policyInput(null);
    const beforeReadOnly = f.events(), policyBeforeReadOnly = f.store.getRolePolicy();
    const readOnly = await readOnlyCall(readOnlyInput);
    assert.equal(readOnly.ok, false);
    assert.equal(readOnly.error.code, 'MCP_TOOL_NOT_FOUND');
    assert.equal(f.store.getRequest(readOnlyInput.requestId), null);
    assert.deepEqual(f.events(), beforeReadOnly);
    assert.deepEqual(f.store.getRolePolicy(), policyBeforeReadOnly);
    const call = await connect(server);

    const deniedInput = policyInput(null), before = f.events();
    const denied = await call(deniedInput);
    assert.equal(denied.ok, false);
    assert.equal(denied.error.code, 'NOT_AUTHORIZED');
    assert.equal(f.store.getRolePolicy().header, null);
    assert.equal(f.store.getRequest(deniedInput.requestId), null);
    assert.deepEqual(f.events(), before);

    const held = f.hold(), beforeSeed = f.events();
    const seed = { requestId: 'Seed ' + randomUUID() + ' ', expectedPolicyRevision: null };
    const first = await call(seed);
    assert.equal(first.ok, true);
    const receipt = assertPolicyReceipt(f, seed.requestId, null, { upsert: initialRoles, remove: [] });
    assertReceipt(first, receipt, false);
    assert.equal(first.digest, receipt.digest);
    assert.deepEqual((await complete(f, first)).result, receipt.result.result);
    assert.equal(Object.hasOwn(first, 'changed'), false, 'The complete catalogue is not a short receipt field.');
    assert.deepEqual(f.store.getRolePolicy().roles, initialRoles);
    assert.equal(f.store.getRolePolicy().header.revision, 1);
    assert.equal(f.events().length, beforeSeed.length + 1);
    assert.deepEqual(f.events().at(-1).details.authority, {
      roleId: CHIEF, taskId: held.id, assignmentId: held.assignment.id,
      assignmentGeneration: held.assignmentGeneration, validUntilMs: NOW + LEASE,
    });

    const committedEvents = f.events(), committedPolicy = f.store.getRolePolicy();
    f.selectedProfile({ roles: null });
    f.advance(LEASE + 1);
    f.historicalOnly(true);
    const replayCalls = { ...f.callerCalls };
    const replay = await call(seed);
    assert.equal(replay.ok, true);
    assertReceipt(replay, receipt, true);
    assert.deepEqual((await complete(f, replay)).result, receipt.result.result);
    assert.equal(replay.digest, receipt.digest);
    assert.deepEqual(f.store.getRequest(seed.requestId), receipt);
    assert.deepEqual(f.events(), committedEvents);
    assert.deepEqual(f.store.getRolePolicy(), committedPolicy);

    const cliReplay = await cli(f, 'policy-seed', seed);
    assert.equal(cliReplay.exitCode, 0);
    assertReceipt(cliReplay.value, receipt, true);
    assert.deepEqual(await complete(f, cliReplay.value), await complete(f, replay));
    assert.deepEqual(f.store.getRequest(seed.requestId), receipt);
    assert.deepEqual(f.events(), committedEvents);
    assert.deepEqual(f.store.getRolePolicy(), committedPolicy);

    assert.deepEqual(f.callerCalls, replayCalls, 'Matched seed retries must not read or reseed today’s catalogue.');
    f.advance(24 * 60 * 60 * 1000 + 1);
    const cleaner = createSqliteClient({ ...f.settings, now: f.now });
    try { assert.equal(cleaner.call('cleanupReceipts', { maxBatches: 4 }).error, null); }
    finally { cleaner.close(); }
    const evidence = f.store.getRequestEvidence(seed.requestId);
    assert.equal(evidence.receipt, null);
    assert.equal(evidence.committed.digest, receipt.digest);
    const expired = await call(seed);
    assert.equal(expired.error.code, 'ALREADY_COMMITTED');
    assert.equal(expired.committed, true);
    assert.equal(expired.effect, 'committed');
    assert.equal(expired.replayed, false);
    assert.equal(expired.eventSeq, receipt.result.eventSeq);
    assert.equal(expired.currentRevision, committedPolicy.header.revision);
    const foreign = await connect(createCallerBoundServer({
      projectPath: f.root, actor: B, env: {}, taskStore: f.callerOpen,
    }));
    const changedActor = await foreign(seed);
    assert.equal(changedActor.error.code, 'REQUEST_ID_CONFLICT');
    assert.notEqual(changedActor.committed, true);
    assert.deepEqual(f.callerCalls, replayCalls);
    assert.deepEqual(f.events(), committedEvents);
    assert.deepEqual(f.store.getRolePolicy(), committedPolicy);
  });

test('CLI project authority replaces legacy role names and can explicitly disable fresh administration',
  { timeout: 15000 }, async t => {
    const administrator = 'project-maintainer';
    const f = fixture(t, [...authorityRoles(), { id: administrator, title: 'Project maintainer', capacity: 1,
      criticality: 'critical', scope: 'project', resource: null }, fullRole('work')]);
    f.callerOpen = options => f.open(options);
    f.hold(CHIEF, A);
    for (const policy of [
      { coordinatorSessionUuids: [A.sessionUuid] },
      { rolePolicyAuthorityRoleIds: [administrator], coordinatorSessionUuids: [A.sessionUuid] },
    ]) {
      f.selectedProfile({ policy });
      const deniedInput = policyInput(null), before = f.events();
      const denied = await cli(f, 'policy-seed', deniedInput, A);
      assert.equal(denied.value.error?.code, 'NOT_AUTHORIZED', JSON.stringify(denied));
      assert.equal(f.store.getRequest(deniedInput.requestId), null);
      assert.deepEqual(f.events(), before);
    }

    const held = f.hold(administrator, B), seed = policyInput(null);
    const seeded = await cli(f, 'policy-seed', seed, B);
    assert.equal(seeded.exitCode, 0, JSON.stringify(seeded));
    assert.equal(f.events().at(-1).details.authority.roleId, administrator);
    assert.equal(f.events().at(-1).details.authority.taskId, held.id);
    const update = policyInput(1, { upsert: [fullRole('custom-created')] });
    assert.equal((await cli(f, 'policy-update', update, B)).exitCode, 0);
    const receipt = f.store.getRequest(update.requestId), committed = f.events();

    f.selectedProfile({ policy: { rolePolicyAuthorityRoleIds: [],
      coordinatorSessionUuids: [A.sessionUuid, B.sessionUuid] } });
    const replay = await cli(f, 'policy-update', update, B);
    assert.equal(replay.exitCode, 0, JSON.stringify(replay));
    assertReceipt(replay.value, receipt, true);
    for (const actor of [A, B]) {
      const fresh = policyInput(2, { upsert: [fullRole('disabled')] });
      const refused = await cli(f, 'policy-update', fresh, actor);
      assert.equal(refused.value.error?.code, 'NOT_AUTHORIZED', JSON.stringify(refused));
      assert.equal(f.store.getRequest(fresh.requestId), null);
    }
    assert.deepEqual(f.events(), committed);
    assert.deepEqual(f.store.getRequest(update.requestId), receipt);
  });

for (const failureMode of ['lookup', 'deadline'])
  test('matched expired policy seed keeps its original commit through ' + failureMode + ' and close failure',
    { timeout: 15000 }, async t => {
      const f = fixture(t); f.hold();
      const seed = policyInput(null);
      f.nativeSeed(seed.requestId);
      const receipt = f.store.getRequest(seed.requestId);
      f.advance(24 * 60 * 60 * 1000 + 1);
      const cleaner = createSqliteClient({ ...f.settings, now: f.now });
      try { assert.equal(cleaner.call('cleanupReceipts', { maxBatches: 4 }).error, null); }
      finally { cleaner.close(); }
      const evidence = f.store.getRequestEvidence(seed.requestId);
      assert.equal(evidence.receipt, null);
      assert.equal(evidence.committed.digest, receipt.digest);
      const beforeEvents = f.events(), beforePolicy = f.store.getRolePolicy();
      f.selectedProfile({ roles: null });
      f.historicalOnly(true);
      let elapsed = 0;
      const operationContext = createExecutionContext({ deadlineMs: 100 }, { now: () => elapsed });
      const calls = { opens: 0, evidence: 0, events: 0, lookups: 0, closes: 0 };
      const result = await cli(f, 'policy-seed', seed, A, {
        operationContext,
        openStore(options) {
          calls.opens++;
          assert.equal(options.operationContext, operationContext);
          const native = f.callerOpen(options);
          return {
            ...native,
            getRequestEvidence(requestId, options) {
              calls.evidence++;
              assert.equal(requestId, seed.requestId);
              return native.getRequestEvidence(requestId, options);
            },
            events(query) {
              calls.events++;
              assert.deepEqual(query, { afterSeq: receipt.result.eventSeq - 1, limit: 1 });
              return native.events(query);
            },
            getRequest(requestId, options) {
              calls.lookups++;
              assert.equal(requestId, seed.requestId);
              assert.deepEqual(options, { expectedDigest: receipt.digest });
              // The original commit is real; only this later display lookup is faulted.
              if (failureMode === 'deadline') {
                elapsed = 100;
                requireExecutionBudget(operationContext);
                assert.fail('An expired lookup must not continue.');
              }
              throw new StoreError('REQUEST_LOOKUP_CONTROL', 'Labelled policy seed follow-up lookup fault.');
            },
            close() {
              calls.closes++;
              native.close();
              throw new Error('Labelled secondary policy seed close fault.');
            },
          };
        },
      });
      assert.equal(result.exitCode, 1);
      assert.equal(result.value.ok, false);
      assert.equal(result.value.error.code,
        failureMode === 'deadline' ? 'RUN_DEADLINE_EXCEEDED' : 'REQUEST_LOOKUP_CONTROL');
      assert.equal(result.value.requestId, seed.requestId);
      assert.equal(result.value.projectId, receipt.result.projectId);
      assert.equal(result.value.revision, receipt.result.revision);
      assert.equal(result.value.eventSeq, receipt.result.eventSeq);
      assert.equal(result.value.currentRevision, null, 'No follow-up current-policy observation completed.');
      assert.equal(result.value.committed, true);
      assert.equal(result.value.effect, 'committed');
      assert.equal(result.value.replayed, false);
      assert.equal(result.value.retryable, false);
      assert.equal(result.value.cleanupFailed, true);
      assert.equal(Object.hasOwn(result.value, 'result'), false);
      assert.equal(Object.hasOwn(result.value, 'roleCount'), false);
      assert.equal(Object.hasOwn(result.value, 'detail'), false);
      assert.equal(JSON.stringify(result.value).includes('Labelled'), false);
      assert.deepEqual(calls, { opens: 1, evidence: 1, events: 1, lookups: 1, closes: 1 });
      assert.deepEqual(f.callerCalls, { policyReads: 0, policyWrites: 0 });
      assert.deepEqual(f.store.getRequestEvidence(seed.requestId), evidence);
      assert.deepEqual(f.events(), beforeEvents);
      assert.deepEqual(f.store.getRolePolicy(), beforePolicy);
      assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'details')), false);
    });
