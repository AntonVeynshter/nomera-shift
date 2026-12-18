import test from 'node:test';
import assert from 'node:assert/strict';
import { retireLegacyRolePolicy } from './support/legacy-role-policy-fixture.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { Client } from '@modelcontextprotocol/client';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { VERSION } from '../src/version.mjs';
import { initializeProject, loadProject } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';
import { createReadOnlyServer, MCP_APPLICATION_RESULT_BYTES } from '../src/mcp-server.mjs';
import { beadsOptions } from './support/beads.mjs';
import { snapshotSqliteTree, assertSqliteReadOnlyTree, snapshotSqliteAuthority,
  withSqliteReadOnlySQL } from './support/sqlite-readonly.mjs';

const A = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'Existing worker' };
const B = { sessionUuid: '22222222-2222-4222-8222-222222222222', name: 'Fresh worker' };
const size = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const ctx = (actor, task) => ({
  actor, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});

// Only fresh setup writes are followed by a read. A replay must stand on its own.
function currentTask(store, id, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.equal(receipt.target.kind, 'task');
  assert.equal(receipt.target.id, id);
  const task = store.getTask(id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function fixture(t, roles = [], { missingHelper = false, initializeStore = true, now } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-roles-mcp-')));
  const stores = [];
  t.after(() => {
    for (const store of stores) store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const helper = missingHelper
    ? { helperPath: path.join(root, 'absent-helper.exe'), helperSha256: '0'.repeat(64) }
    : beadsOptions();
  initializeProject(root, { id: 'roles-mcp-fixture', ...helper });
  const file = path.join(root, '.nomera-shift', 'profile.json');
  const profile = JSON.parse(fs.readFileSync(file, 'utf8'));
  profile.roles = roles;
  profile.policy = { ...profile.policy, allowExpiredAssignmentTakeover: false };
  fs.writeFileSync(file, JSON.stringify(profile, null, 2) + '\n');
  const loaded = loadProject(root, { });
  const store = initializeStore ? openStore({ ...loaded, initialize: true, ...(now ? { now, leaseMs: 1000 } : {}) }) : null;
  if (store) stores.push(store);
  return {
    root, file, store, profile, dbPath: loaded.dbPath, projectId: loaded.projectId,
    save() { fs.writeFileSync(file, JSON.stringify(profile, null, 2) + '\n'); },
    create(id, role, priority = 2) {
      const receipt = store.createTask({ id, role, priority, title: 'Task ' + id, acceptance: 'Fixture evidence.' }, ctx(A));
      return currentTask(store, id, receipt);
    },
  };
}
function authoritySnapshot(f) {
  const data = snapshotSqliteAuthority(f.dbPath, f.projectId);
  return { data, files: snapshotSqliteTree(f.root) };
}
function assertAuthorityUnchanged(f, before) {
  assertSqliteReadOnlyTree(before.files, snapshotSqliteTree(f.root), { root: f.root, dbPath: f.dbPath });
  assert.deepEqual(snapshotSqliteAuthority(f.dbPath, f.projectId), before.data);
}
async function connect(t, root) {
  const server = createReadOnlyServer({ projectPath: root });
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const waiting = new Map();
  let sequence = 0;
  client.onmessage = message => {
    if (waiting.has(message.id)) {
      const pending = waiting.get(message.id); waiting.delete(message.id);
      clearTimeout(pending.timer); pending.resolve(message);
    }
  };
  await client.start();
  await server.connect(transport);
  t.after(async () => { await server.close(); await client.close(); });
  const request = (method, params) => withSqliteReadOnlySQL(() => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error('MCP fixture request timed out.')); }, 20000);
    waiting.set(id, { resolve, timer });
    Promise.resolve(client.send({ jsonrpc: '2.0', id, method, params })).catch(error => {
      clearTimeout(timer); waiting.delete(id); reject(error);
    });
  }));
  const initialized = await request('initialize', {
    protocolVersion: '2025-11-25', capabilities: {},
    clientInfo: { name: 'roles-inmemory-consumer', version: '1' },
  });
  assert.equal(initialized.error, undefined);
  assert.equal(initialized.result.serverInfo.name, 'nomera-shift-mcp');
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return {
    request,
    async call(name, args = {}) {
      const response = await request('tools/call', { name, arguments: args });
      assert.equal(response.error, undefined);
      const application = {
        content: response.result.content,
        ...(response.result.isError ? { isError: true } : {}),
      };
      assert.ok(size(application) <= MCP_APPLICATION_RESULT_BYTES);
      assert.ok(size(response.result) <= MCP_APPLICATION_RESULT_BYTES + 256);
      const value = JSON.parse(response.result.content[0].text);
      if (value.ok === true) assert.notEqual(response.result.isError, true);
      return value;
    },
  };
}

test('fresh read-only MCP consumer discovers roles and selects critical work without mutation', { timeout: 60000 }, async t => {
  const f = fixture(t, [
    { id: 'routine', criticality: 'normal' },
    { id: 'urgent', criticality: 'critical', title: 'Critical role' },
  ]);
  f.create('routine-task', 'routine', 0);
  const urgent = f.create('urgent-task', 'urgent', 4);
  assert.equal(urgent.assignmentGeneration, 0);
  const before = authoritySnapshot(f);
  const client = await connect(t, f.root);
  let cursor, names = [];
  do {
    const result = await client.request('tools/list', cursor ? { cursor } : {});
    assert.ok(size(result) <= 65536, 'The complete catalogue reply fits its control budget.');
    names.push(...result.result.tools.map(tool => tool.name));
    for (const tool of result.result.tools) assert.equal(tool.annotations.readOnlyHint, true);
    cursor = result.result.nextCursor;
  } while (cursor);
  assert.deepEqual(names.filter(name => name.startsWith('shift_roles_')),
    ['shift_roles_list', 'shift_roles_show', 'shift_roles_next']);
  const next = await client.call('shift_roles_next', { actor: B });
  assert.equal(next.ok, true);
  assert.equal(next.readOnly, true);
  assert.equal(next.selection.taskId, 'urgent-task');
  assert.equal(next.selection.claimRequired, true);
  assert.equal(next.selection.assignmentId, null);
  assert.equal(next.selection.assignmentGeneration, urgent.assignmentGeneration);
  const shown = await client.call('shift_roles_show', { roleId: 'urgent' });
  assert.equal(shown.role.status, 'vacant');
  assert.equal(shown.source, 'shift_assignments');
  const second = await connect(t, f.root);
  assert.equal((await second.call('shift_roles_next', { actor: A })).selection.taskId, 'urgent-task');
  assertAuthorityUnchanged(f, before);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'details')), false);
});

test('roles pagination binds durable state while wall time advances and omits oversized labels explicitly', { timeout: 60000 }, async t => {
  const roles = Array.from({ length: 8 }, (_, index) => ({
    id: 'role-' + index, title: '◆'.repeat(500),
    criticality: index < 2 ? 'critical' : 'normal',
  }));
  const f = fixture(t, roles);
  const created = f.create('one-task', 'role-0');
  const client = await connect(t, f.root);
  const first = await client.call('shift_roles_list', { limit: 1 });
  assert.equal(first.shown, 1);
  assert.equal(first.nextOffset, 1);
  assert.equal(first.atomic, false);
  assert.equal(first.snapshotScope, 'durable');
  assert.ok(first.items[0].omittedFields.includes('title'));
  const next = await client.call('shift_roles_list', { offset: first.nextOffset, snapshot: first.snapshot, limit: 1 });
  assert.equal(next.ok, true);
  assert.equal(next.snapshot, first.snapshot);
  assert.notEqual(next.coverageAt, first.coverageAt);
  assert.equal((await client.call('shift_roles_list', { offset: 1 })).error.code, 'ROLES_SNAPSHOT_REQUIRED');
  f.store.claimTask(created.id, {}, ctx(A, created));
  const stale = await client.call('shift_roles_list', { offset: 1, snapshot: first.snapshot });
  assert.equal(stale.error.code, 'ROLES_SNAPSHOT_MISMATCH');
});

test('Unicode role instructions and complete holder assignments have bounded read-only continuation', { timeout: 60000 }, async t => {
  const instructions = 'Continue 🧭; inspect before action.\n'.repeat(90);
  const f = fixture(t, [{ id: 'one', instructions }]);
  let task = f.create('owned-task', 'one');
  task = currentTask(f.store, task.id, f.store.claimTask(task.id, {}, ctx(A, task)));
  const before = authoritySnapshot(f), client = await connect(t, f.root);
  const summary = await client.call('shift_roles_show', { roleId: 'one' });
  assert.equal(summary.role.status, 'covered');
  assert.equal(summary.role.holder.sessionUuid, A.sessionUuid);
  const holders = await client.call('shift_roles_show', { roleId: 'one', view: 'holders' });
  assert.equal(holders.items[0].assignmentId, task.assignment.id);
  assert.equal(holders.items[0].taskId, task.id);
  const continued = await client.call('shift_roles_next', { actor: A });
  assert.equal(continued.selection.taskId, task.id);
  assert.equal(continued.selection.action, 'continue');
  assert.equal(continued.selection.assignmentId, task.assignment.id);
  assert.equal(continued.selection.claimRequired, false);
  let offset = 0, snapshot, result = '', page;
  do {
    page = await client.call('shift_roles_show', { roleId: 'one', view: 'instructions', offset, ...(snapshot ? { snapshot } : {}) });
    assert.equal(page.ok, true);
    result += page.chunk;
    snapshot = page.snapshot; offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(result, instructions);
  assertAuthorityUnchanged(f, before);
});

test('expired selection needs explicit project authority and does not renew or transfer', { timeout: 60000 }, async t => {
  const f = fixture(t, [{ id: 'handoff', criticality: 'critical' }], { now: () => Date.now() - 60000 });
  let task = f.create('expired-task', 'handoff');
  task = currentTask(f.store, task.id, f.store.claimTask(task.id, {}, ctx(A, task)));
  const client = await connect(t, f.root);
  assert.equal((await client.call('shift_roles_next', { actor: B })).selection, null);
  assert.equal((await client.call('shift_roles_next', { actor: B, includeExpired: true })).selection, null);
  assert.equal((await client.call('shift_roles_next', { includeExpired: true })).error.code, 'ROLES_INPUT_INVALID');
  f.profile.policy.allowExpiredAssignmentTakeover = true; f.save();
  const before = authoritySnapshot(f);
  const candidate = await client.call('shift_roles_next', { actor: B, includeExpired: true });
  assert.equal(candidate.selection.taskId, task.id);
  assert.equal(candidate.selection.assignmentId, task.assignment.id);
  assert.equal(candidate.selection.assignmentGeneration, task.assignmentGeneration);
  assertAuthorityUnchanged(f, before);
  assert.equal(f.store.getTask(task.id).assignment.id, task.assignment.id);
});

test('unconfigured or unavailable role authority is explicit and never initialized by MCP', { timeout: 60000 }, async t => {
  const absent = fixture(t, [], { missingHelper: true, initializeStore: false });
  const client = await connect(t, absent.root), before = authoritySnapshot(absent);
  const cli = await roleCLI(absent, ['role', 'list']);
  assert.equal(cli.exitCode, 0);
  assert.equal(cli.ok, true);
  assert.equal(cli.configured, false);
  assert.deepEqual(cli.roles, []);
  const empty = await client.call('shift_roles_list');
  assertUnconfiguredRoleList(empty, cli.policyRevision);
  assertAuthorityUnchanged(absent, before);
  absent.profile.roles = [{ id: 'critical', criticality: 'critical' }]; absent.save();
  const configuredBefore = authoritySnapshot(absent);
  const unavailable = await client.call('shift_roles_next', { actor: B });
  assert.equal(unavailable.error.code, 'ROLES_STORE_UNAVAILABLE');
  assertAuthorityUnchanged(absent, configuredBefore);
  for (const file of [absent.dbPath, absent.dbPath + '-wal', absent.dbPath + '-shm']) {
    assert.equal(fs.existsSync(file), false, 'MCP must not initialize a missing SQLite authority or its caches.');
  }
  assert.notDeepEqual(configuredBefore.files, before.files);
});

test('closed role schemas and tool catalogue reject mutations and caller-selected paths', { timeout: 60000 }, async t => {
  const f = fixture(t, [{ id: 'one' }]), client = await connect(t, f.root);
  const before = authoritySnapshot(f);
  for (const tool of ['shift_roles_join', 'shift_roles_renew', 'shift_roles_reassign']) {
    assert.equal((await client.call(tool)).error.code, 'MCP_TOOL_NOT_FOUND');
  }
  const rejected = await client.call('shift_roles_next', { projectPath: 'PRIVATE_INPUT_MUST_NOT_LEAK', actor: B });
  assert.equal(rejected.error.code, 'MCP_INPUT_INVALID');
  assert.equal(JSON.stringify(rejected).includes('PRIVATE_INPUT_MUST_NOT_LEAK'), false);
  assert.equal((await client.call('shift_roles_show', { roleId: 'one', view: 'instructions', limit: 3 })).error.code, 'ROLES_INPUT_INVALID');
  assertAuthorityUnchanged(f, before);
});

test('cold role snapshot preserves authority with only its documented empty backend metrics cache', { timeout: 60000 }, async t => {
  const f = fixture(t, [{ id: 'cold-role', criticality: 'critical' }]);
  const data = snapshotSqliteAuthority(f.dbPath, f.projectId);
  // Close our setup writer before the physical baseline so MCP is the first
  // cold reader. Only its bounded WAL index and an empty new WAL may appear.
  f.store.close();
  const before = { data, files: snapshotSqliteTree(f.root) };
  const client = await connect(t, f.root);
  const result = await client.call('shift_roles_list');
  assert.equal(result.ok, true);
  assert.equal(result.items[0].status, 'no_work');
  assert.equal(result.items[0].tasks, 0);
  assertAuthorityUnchanged(f, before);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'details')), false);
});

test('own live operation is recommended with its original runId and never starts again', { timeout: 60000 }, async t => {
  const f = fixture(t, [{ id: 'existing-role' }]);
  let task = f.create('existing-task', 'existing-role');
  task = currentTask(f.store, task.id, f.store.claimTask(task.id, {}, ctx(A, task)));
  task = currentTask(f.store, task.id, f.store.waitTask(task.id, {
    run: { runId: 'original-fixture-operation', instance: { runnerKind: 'fixture', runnerId: 'fixture', processId: null, startFingerprint: null } },
    nextAction: 'Inspect the existing fixture operation.', release: false,
  }, ctx(A, task)));
  const before = authoritySnapshot(f), client = await connect(t, f.root);
  const result = await client.call('shift_roles_next', { actor: A });
  assert.equal(result.selection.action, 'continue');
  assert.equal(result.selection.run.runId, 'original-fixture-operation');
  assert.equal(result.selection.assignmentId, task.assignment.id);
  assert.equal(result.selection.assignmentGeneration, task.assignmentGeneration);
  assert.equal(result.selection.claimRequired, false);
  assertAuthorityUnchanged(f, before);
});

test('public role capacity follows durable policy while stale profile capacity remains unchanged', { timeout: 60000 }, async t => {
  const chiefRole = { id: 'shift-chief-architect', capacity: 1, criticality: 'critical' };
  const f = fixture(t, [chiefRole, { id: 'work', capacity: 1 }]);
  let chief = f.create('capacity-chief', chiefRole.id);
  chief = currentTask(f.store, chief.id, f.store.claimTask(chief.id, {}, ctx(A, chief)));
  let occupied = f.create('capacity-occupied', 'work');
  occupied = currentTask(f.store, occupied.id, f.store.claimTask(occupied.id, {}, ctx(A, occupied)));
  const available = f.create('capacity-independent', 'work');
  const administrator = openStore({
    dbPath: f.dbPath, projectId: f.projectId,
    rolePolicyAuthority: { roleIds: [chiefRole.id] },
    authorize: ({ action }) => action === 'role_policy_update',
  });
  try {
    administrator.updateRolePolicy({ upsert: [chiefRole, { id: 'work', capacity: 2 }] },
      { actor: A, requestId: randomUUID(), expectedPolicyRevision: null });
  } finally { administrator.close(); }
  const policy = f.store.getRolePolicy();
  assert.equal(policy.header.revision, 1);
  assert.equal(policy.roles.find(role => role.id === 'work').capacity, 2);
  assert.equal(f.profile.roles.find(role => role.id === 'work').capacity, 1);
  const candidate = f.store.getRoleContext(['work'], { actor: B }).candidates
    .find(value => value.roleId === 'work').task;
  assert.equal(candidate.id, available.id);
  assert.equal(candidate.assignment, null);
  const before = authoritySnapshot(f), client = await connect(t, f.root);
  const shown = await client.call('shift_roles_show', { roleId: 'work' });
  const advice = await client.call('shift_roles_next', { actor: B });
  assertAuthorityUnchanged(f, before);
  const claimContext = ctx(B, candidate);
  const claim = f.store.claimTask(candidate.id, {}, claimContext);
  const admitted = currentTask(f.store, candidate.id, claim);
  assert.equal(admitted.id, candidate.id);
  assert.equal(admitted.assignment.holder.sessionUuid, B.sessionUuid);
  assert.deepEqual(f.store.getRequest(claimContext.requestId).result, claim);
  assert.equal(claim.result.assignmentId, admitted.assignment.id);
  assert.deepEqual(f.store.getTask(chief.id), chief);
  assert.deepEqual(f.store.getTask(occupied.id), occupied);
  assert.deepEqual(f.store.getRolePolicy(), policy);
  t.diagnostic(JSON.stringify({
    fixture: 'durable-capacity', storedCapacity: 2, profileCapacity: 1,
    storeCandidate: candidate.id, publicCapacity: shown.role?.capacity ?? null,
    publicSlots: shown.role?.slots ?? null, publicAdvice: advice.selection?.taskId ?? null,
    actualClaim: admitted.id,
  }));
  assert.equal(shown.ok, true);
  assert.equal(shown.role.capacity, 2);
  assert.equal(shown.role.slots, 1);
  assert.equal(advice.ok, true);
  assert.equal(advice.selection?.taskId, candidate.id);
  assert.equal(advice.selection.action, 'claim');
});

test('public role discovery includes a role present only in the durable policy', { timeout: 60000 }, async t => {
  const chiefRole = { id: 'shift-chief-architect', capacity: 1, criticality: 'critical' };
  const durableRole = { id: 'durable-only', capacity: 1, criticality: 'high' };
  const f = fixture(t, [chiefRole]);
  let chief = f.create('catalogue-chief', chiefRole.id);
  chief = currentTask(f.store, chief.id, f.store.claimTask(chief.id, {}, ctx(A, chief)));
  const administrator = openStore({
    dbPath: f.dbPath, projectId: f.projectId,
    rolePolicyAuthority: { roleIds: [chiefRole.id] },
    authorize: ({ action }) => action === 'role_policy_update',
  });
  try {
    administrator.updateRolePolicy({ upsert: [chiefRole, durableRole] },
      { actor: A, requestId: randomUUID(), expectedPolicyRevision: null });
  } finally { administrator.close(); }
  const policy = f.store.getRolePolicy();
  assert.equal(policy.header.revision, 1);
  assert.equal(policy.roles.find(role => role.id === durableRole.id).capacity, 1);
  assert.equal(f.profile.roles.some(role => role.id === durableRole.id), false);
  const available = f.create('durable-only-task', durableRole.id);
  const candidate = f.store.getRoleContext([durableRole.id], { actor: B }).candidates
    .find(value => value.roleId === durableRole.id).task;
  assert.equal(candidate.id, available.id);
  assert.equal(candidate.assignment, null);
  const before = authoritySnapshot(f), client = await connect(t, f.root);
  const listed = await client.call('shift_roles_list');
  const shown = await client.call('shift_roles_show', { roleId: durableRole.id });
  const advice = await client.call('shift_roles_next', { actor: B });
  assertAuthorityUnchanged(f, before);
  const claimContext = ctx(B, candidate);
  const claim = f.store.claimTask(candidate.id, {}, claimContext);
  const admitted = currentTask(f.store, candidate.id, claim);
  assert.equal(admitted.id, candidate.id);
  assert.equal(admitted.assignment.holder.sessionUuid, B.sessionUuid);
  assert.deepEqual(f.store.getRequest(claimContext.requestId).result, claim);
  assert.equal(claim.result.assignmentId, admitted.assignment.id);
  assert.deepEqual(f.store.getTask(chief.id), chief);
  assert.deepEqual(f.store.getRolePolicy(), policy);
  const listedRole = listed.items?.find(role => role.id === durableRole.id);
  t.diagnostic(JSON.stringify({
    fixture: 'durable-only-role', storedRole: durableRole.id, profileHasRole: false,
    storeCandidate: candidate.id, publicStatus: shown.role?.status ?? null,
    publicCapacity: shown.role?.capacity ?? null, publicAdvice: advice.selection?.taskId ?? null,
    actualClaim: admitted.id,
  }));
  assert.equal(listed.ok, true);
  assert.equal(listedRole?.capacity, 1);
  assert.equal(listedRole.criticality, 'high');
  assert.equal(shown.ok, true);
  assert.equal(shown.role.capacity, 1);
  assert.equal(shown.role.status, 'vacant');
  assert.equal(advice.ok, true);
  assert.equal(advice.selection?.taskId, candidate.id);
  assert.equal(advice.selection.action, 'claim');
});

test('public MCP role reads retain a historical empty catalogue after rejecting held-Chief self-retirement', { timeout: 60000 }, async t => {
  const chiefRole = { id: 'shift-chief-architect', capacity: 1, criticality: 'critical' };
  const workRole = { id: 'retired-work', capacity: 1, criticality: 'normal' };
  const f = fixture(t, [chiefRole, workRole]);
  let chief = f.create('empty-catalogue-chief', chiefRole.id);
  chief = currentTask(f.store, chief.id, f.store.claimTask(chief.id, {}, ctx(A, chief)));
  const available = f.create('retired-work-task', workRole.id);
  const administrator = openStore({
    dbPath: f.dbPath, projectId: f.projectId,
    rolePolicyAuthority: { roleIds: [chiefRole.id] },
    authorize: ({ action }) => action === 'role_policy_update',
  });
  try {
    administrator.updateRolePolicy({ upsert: [chiefRole, workRole] },
      { actor: A, requestId: randomUUID(), expectedPolicyRevision: null });
    assert.equal(administrator.getRolePolicy().header.revision, 1);
    retireLegacyRolePolicy(administrator, { dbPath: f.dbPath, projectId: f.projectId },
      { remove: [chiefRole.id, workRole.id] },
      { actor: A, requestId: randomUUID(), expectedPolicyRevision: 1 });
  } finally { administrator.close(); }
  const policy = f.store.getRolePolicy();
  assert.equal(policy.header.revision, 2);
  assert.equal(policy.header.roleCount, 0);
  assert.deepEqual(policy.roles, []);
  assert.deepEqual(f.store.getTask(chief.id), chief);
  assert.deepEqual(f.store.getTask(available.id), available);
  assert.equal(f.store.getRoleContext([workRole.id], { actor: B }).candidates[0].task, null);
  assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).roles.length, 2);
  const before = authoritySnapshot(f), client = await connect(t, f.root);
  const listed = await client.call('shift_roles_list');
  const shown = await client.call('shift_roles_show', { roleId: workRole.id });
  const advice = await client.call('shift_roles_next', { actor: B });
  assertAuthorityUnchanged(f, before);
  assertUnconfiguredRoleList(listed, 2);
  for (const result of [shown, advice]) {
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error?.code, 'ROLES_NOT_CONFIGURED');
  }
});

const profileRoles1001 = () => Array.from({ length: 1001 }, (_, index) => ({
  id: 'role-' + String(index).padStart(4, '0'),
}));
async function roleCLI(f, args, { readOnly = true } = {}) {
  const invoke = () => runCLI([...args, '--project', f.root], {
    cwd: f.root, env: { NOMERA_SHIFT_SESSION_ID: B.sessionUuid, NOMERA_SHIFT_AGENT: B.name },
  });
  const result = await (readOnly ? withSqliteReadOnlySQL(invoke, {
    detailMetadataPath: path.join(f.root, '.nomera-shift', 'details-retention.sqlite'),
  }) : invoke());
  return { exitCode: result.exitCode, outputBytes: Buffer.byteLength(result.output, 'utf8'),
    ...JSON.parse(result.output) };
}
function roleCodes(results) {
  return Object.fromEntries(Object.entries(results).map(([name, result]) =>
    [name, result.error?.code ?? (result.ok ? 'OK' : 'UNEXPECTED')]));
}
function assertUnconfiguredRoleList(value, policyRevision) {
  assert.equal(value.ok, true, JSON.stringify(value));
  assert.equal(value.configured, false);
  assert.equal(value.policyRevision, policyRevision);
  assert.equal(value.error, undefined);
  assert.deepEqual(value.items, []);
  assert.equal(value.total, 0);
  assert.equal(value.shown, 0);
  assert.equal(value.omitted, 0);
  assert.equal(value.nextOffset, null);
}

test('public discovery retains the final role of a valid 1001-role profile without durable policy', { timeout: 60000 }, async t => {
  const roles = profileRoles1001(), lastRole = roles.at(-1).id;
  const f = fixture(t, roles), available = f.create('last-profile-task', lastRole);
  const profileBytes = fs.readFileSync(f.file), before = authoritySnapshot(f);
  const cli = {
    list: await roleCLI(f, ['role', 'list', '--offset', '1000', '--limit', '1']),
    show: await roleCLI(f, ['role', 'show', lastRole]),
    next: await roleCLI(f, ['role', 'next']),
  };
  // CLI may publish its documented detail sidecars; the MCP phase must not.
  const afterCLI = authoritySnapshot(f), client = await connect(t, f.root);
  const firstPage = await client.call('shift_roles_list', { limit: 1 });
  const lastPage = await client.call('shift_roles_list', { offset: 1000, limit: 1,
    ...(firstPage.snapshot ? { snapshot: firstPage.snapshot } : {}) });
  const shown = await client.call('shift_roles_show', { roleId: lastRole });
  const next = await client.call('shift_roles_next', { actor: B });
  t.diagnostic(JSON.stringify({ fixture: 'profile1001-unknown',
    cli: roleCodes(cli), mcp: roleCodes({ firstPage, lastPage, shown, next }) }));

  assert.ok(profileBytes.length < 65536);
  assert.equal(JSON.parse(profileBytes).roles.length, 1001);
  assert.deepEqual(afterCLI.data, before.data);
  assertAuthorityUnchanged(f, afterCLI);
  assert.deepEqual(fs.readFileSync(f.file), profileBytes);
  assert.equal(f.store.getRolePolicy().header, null);
  assert.throws(() => f.store.getRoleContext(roles.map(role => role.id), { actor: B }),
    { code: 'INVALID_INPUT' }, 'An explicit candidate selection remains bounded at 1000 IDs.');
  assert.throws(() => f.store.getRoleContext(roles.map(role => role.id), { actor: B, useEffectiveRoleIds: true }),
    { code: 'INVALID_INPUT' }, 'Discovery cannot disguise an oversized explicit selection.');
  assert.throws(() => f.store.getRoleContext(undefined, { actor: B }),
    { code: 'INVALID_INPUT' }, 'An omitted selector requires explicit full discovery.');
  assert.throws(() => f.store.getRolePolicy({ roleIds: roles.map(role => role.id) }),
    { code: 'INVALID_INPUT' }, 'An explicit policy selection remains bounded at 1000 IDs.');
  assert.deepEqual(f.store.getRoleContext([], { actor: B }).candidates, []);
  assert.equal(f.store.getRoleContext([lastRole], { actor: B }).candidates[0].task.id, available.id);
  for (const result of Object.values(cli)) {
    assert.equal(result.exitCode, 0, JSON.stringify(result));
    assert.equal(result.ok, true);
    assert.ok(result.outputBytes <= 2048);
  }
  assert.equal(cli.list.total, 1001);
  assert.equal(cli.list.offset, 1000);
  assert.equal(cli.list.nextOffset, null);
  assert.deepEqual(cli.list.roles.map(role => role.id), [lastRole]);
  assert.equal(cli.show.roles[0].id, lastRole);
  assert.equal(cli.next.task.id, available.id);
  assert.equal(cli.next.task.selectionReason.roleId, lastRole);
  assert.equal(firstPage.ok, true);
  assert.equal(lastPage.ok, true);
  assert.equal(lastPage.total, 1001);
  assert.equal(lastPage.offset, 1000);
  assert.equal(lastPage.shown, 1);
  assert.equal(lastPage.nextOffset, null);
  assert.equal(lastPage.snapshot, firstPage.snapshot);
  assert.deepEqual(lastPage.items.map(role => role.id), [lastRole]);
  assert.equal(shown.ok, true);
  assert.equal(shown.role.id, lastRole);
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.selection.taskId, available.id);
  assert.equal(next.selection.roleId, lastRole);
});

test('public discovery uses a small or historical empty durable catalogue despite 1001 unused profile selectors', { timeout: 60000 }, async t => {
  const observations = [];
  for (const empty of [false, true]) {
    const roles = profileRoles1001();
    const chiefRole = { id: 'shift-chief-architect', capacity: 1, criticality: 'critical' };
    const durableRole = { id: 'durable-only', capacity: 1, criticality: 'high' };
    roles[0] = chiefRole;
    const f = fixture(t, roles), chief = f.create('large-profile-chief', chiefRole.id);
    f.store.claimTask(chief.id, {}, ctx(A, chief));
    f.create('legacy-only-task', roles.at(-1).id);
    const administrator = openStore({ dbPath: f.dbPath, projectId: f.projectId,
      rolePolicyAuthority: { roleIds: [chiefRole.id] },
      authorize: ({ action }) => action === 'role_policy_update' });
    let available;
    try {
      administrator.updateRolePolicy({ upsert: [chiefRole, durableRole] },
        { actor: A, requestId: randomUUID(), expectedPolicyRevision: null });
      available = f.create('durable-only-task', durableRole.id);
      if (empty) retireLegacyRolePolicy(administrator, { dbPath: f.dbPath, projectId: f.projectId },
        { remove: [chiefRole.id, durableRole.id] },
        { actor: A, requestId: randomUUID(), expectedPolicyRevision: 1 });
    } finally { administrator.close(); }
    const profileBytes = fs.readFileSync(f.file), before = authoritySnapshot(f);
    const cli = {
      list: await roleCLI(f, ['role', 'list']),
      show: await roleCLI(f, ['role', 'show', durableRole.id]),
      next: await roleCLI(f, ['role', 'next']),
    };
    const cliPages = [cli.list];
    for (let offset = cli.list.nextOffset; Number.isSafeInteger(offset);) {
      const page = await roleCLI(f, ['role', 'list', '--offset', String(offset)]);
      cliPages.push(page);
      if (page.nextOffset === null) break;
      assert.ok(Number.isSafeInteger(page.nextOffset) && page.nextOffset > offset, JSON.stringify(page));
      offset = page.nextOffset;
    }
    const afterCLI = authoritySnapshot(f), client = await connect(t, f.root);
    const mcp = {
      list: await client.call('shift_roles_list'),
      show: await client.call('shift_roles_show', { roleId: durableRole.id }),
      next: await client.call('shift_roles_next', { actor: B }),
    };
    observations.push({ empty, f, available, profileBytes, before, afterCLI, cli, cliPages, mcp });
  }
  t.diagnostic(JSON.stringify(observations.map(({ empty, cli, mcp }) => ({
    fixture: empty ? 'profile1001-empty' : 'profile1001-small',
    cli: roleCodes(cli), mcp: roleCodes(mcp),
  }))));
  for (const { empty, f, available, profileBytes, before, afterCLI, cli, cliPages, mcp } of observations) {
    assert.ok(profileBytes.length < 65536);
    assert.equal(JSON.parse(profileBytes).roles.length, 1001);
    assert.deepEqual(afterCLI.data, before.data);
    assertAuthorityUnchanged(f, afterCLI);
    assert.deepEqual(fs.readFileSync(f.file), profileBytes);
    assert.equal(f.store.getRolePolicy().header.roleCount, empty ? 0 : 2);
    for (const result of [...Object.values(cli), ...cliPages.slice(1)]) assert.ok(result.outputBytes <= 2048);
    for (const page of cliPages) assert.equal(page.exitCode, 0, JSON.stringify(page));
    assert.equal(cliPages.at(-1).nextOffset, null);
    assert.equal(cli.list.exitCode, 0, JSON.stringify(cli.list));
    assert.equal(cli.list.ok, true);
    assert.equal(cli.list.configured, !empty);
    assert.equal(cli.next.exitCode, 0, JSON.stringify(cli.next));
    assert.equal(cli.next.ok, true);
    if (empty) {
      assert.deepEqual(cli.list.roles, []);
      assert.equal(cli.next.configured, false);
      assert.equal(cli.next.task, null);
      assert.equal(cli.show.exitCode, 1);
      assert.equal(cli.show.error.code, 'ROLE_NOT_CONFIGURED');
      assertUnconfiguredRoleList(mcp.list, cli.list.policyRevision);
      for (const result of [mcp.show, mcp.next]) {
        assert.equal(result.ok, false, JSON.stringify(result));
        assert.equal(result.error.code, 'ROLES_NOT_CONFIGURED');
      }
    } else {
      assert.equal(cli.list.total, 3, 'Retained legacy work stays visible as unconfigured coverage.');
      const listedRoles = cliPages.flatMap(page => page.roles);
      assert.equal(listedRoles.length, 3);
      assert.deepEqual(new Set(listedRoles.filter(role => role.configured).map(role => role.id)),
        new Set(['shift-chief-architect', 'durable-only']));
      assert.equal(listedRoles.find(role => role.id === 'role-1000').configured, false);
      assert.equal(cli.show.exitCode, 0, JSON.stringify(cli.show));
      assert.equal(cli.show.roles[0].id, 'durable-only');
      assert.equal(cli.next.task.id, available.id);
      for (const result of Object.values(mcp)) assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(mcp.list.total, 3, 'Retained legacy work stays visible as unconfigured coverage.');
      assert.equal(mcp.show.role.id, 'durable-only');
      assert.equal(mcp.next.selection.taskId, available.id);
    }
  }
});

test('CLI joins the final role of a 1001-role legacy profile and replays without a second effect', async t => {
  const roles = profileRoles1001(), lastRole = roles.at(-1).id;
  const f = fixture(t, roles), available = f.create('join-last-profile-task', lastRole);
  const profileBytes = fs.readFileSync(f.file), requestId = randomUUID();
  const args = ['role', 'join', '--request-id', requestId];
  const joined = await roleCLI(f, args, { readOnly: false });
  const assigned = f.store.getTask(available.id), receipt = f.store.getRequest(requestId);
  const afterJoin = snapshotSqliteAuthority(f.dbPath, f.projectId);
  const replay = await roleCLI(f, args, { readOnly: false });
  const afterReplay = snapshotSqliteAuthority(f.dbPath, f.projectId);
  t.diagnostic(JSON.stringify({ fixture: 'profile1001-join', ...roleCodes({ joined, replay }) }));

  assert.deepEqual(afterReplay, afterJoin);
  assert.deepEqual(fs.readFileSync(f.file), profileBytes);
  assert.ok(profileBytes.length < 65536);
  assert.equal(joined.exitCode, 0, JSON.stringify(joined));
  assert.equal(joined.ok, true);
  assert.equal(joined.target.id, available.id);
  assert.equal(joined.digest, receipt.digest);
  assert.equal(joined.result.assignmentId, assigned.assignment.id);
  assert.equal(joined.selection.roleId, lastRole);
  assert.equal(assigned.assignment.holder.sessionUuid, B.sessionUuid);
  assert.equal(assigned.assignmentGeneration, available.assignmentGeneration + 1);
  assert.equal(receipt.operation, 'claim');
  assert.equal(receipt.result.target.id, assigned.id);
  assert.equal(receipt.result.revision, assigned.revision);
  assert.equal(receipt.result.result.assignmentId, assigned.assignment.id);
  assert.equal(replay.exitCode, 0, JSON.stringify(replay));
  assert.equal(replay.ok, true);
  assert.equal(replay.replayed, true);
  assert.equal(replay.target.id, available.id);
  assert.equal(replay.result.assignmentId, assigned.assignment.id);
  for (const key of Object.keys(receipt.result)) {
    assert.deepEqual(joined[key], receipt.result[key], 'original ' + key);
    assert.deepEqual(replay[key], receipt.result[key], 'replay ' + key);
  }
  assert.deepEqual(f.store.getTask(available.id), assigned);
  assert.deepEqual(f.store.getRequest(requestId), receipt);
  assert.equal(f.store.getRolePolicy().header, null);
  assert.ok(joined.outputBytes <= 2048 && replay.outputBytes <= 2048);
});

test('MCP exposes observed role policy revision and fences policy-only page changes', { timeout: 60000 }, async t => {
  const chief = { id: 'shift-chief-architect', capacity: 1, criticality: 'critical' };
  const work = { id: 'work', capacity: 1, criticality: 'normal', instructions: 'Read before acting. '.repeat(200) };
  const f = fixture(t, [chief, work]);
  const task = f.create('chief', chief.id);
  f.store.claimTask(task.id, {}, ctx(A, task));
  const update = (delta, { legacy = false } = {}) => {
    const options = loadProject(f.root);
    const administrator = openStore({ ...options,
      rolePolicyAuthority: { roleIds: [chief.id] },
      authorize: ({ action }) => action === 'role_policy_update' });
    try {
      const updateContext = { actor: A, requestId: randomUUID(),
        expectedPolicyRevision: f.store.getRolePolicy().header?.revision ?? null };
      return legacy
        ? retireLegacyRolePolicy(administrator, options, delta, updateContext)
        : administrator.updateRolePolicy(delta, updateContext);
    } finally { administrator.close(); }
  };
  const client = await connect(t, f.root);
  let before = authoritySnapshot(f);
  assert.equal((await client.call('shift_roles_list')).policyRevision, null);
  assert.equal((await client.call('shift_roles_show', { roleId: work.id })).policyRevision, null);
  assertAuthorityUnchanged(f, before);

  update({ upsert: [chief, work] });
  before = authoritySnapshot(f);
  const first = await client.call('shift_roles_list', { limit: 1 });
  assert.equal(first.policyRevision, 1);
  assert.equal(first.nextOffset, 1);
  for (const view of ['summary', 'holders', 'instructions']) {
    const shown = await client.call('shift_roles_show', { roleId: work.id, view });
    assert.equal(shown.ok, true, JSON.stringify(shown));
    assert.equal(shown.policyRevision, first.policyRevision);
  }
  assertAuthorityUnchanged(f, before);

  // Roles and tasks stay the same; a new policy revision must still fence this page.
  update({ coordinatorSessionUuids: [] });
  before = authoritySnapshot(f);
  const stale = await client.call('shift_roles_list', {
    offset: first.nextOffset, limit: 1, snapshot: first.snapshot,
  });
  assert.equal(stale.error.code, 'ROLES_SNAPSHOT_MISMATCH');
  const current = await client.call('shift_roles_list', { limit: 1 });
  assert.equal(current.policyRevision, 2);
  assert.notEqual(current.snapshot, first.snapshot);
  assertAuthorityUnchanged(f, before);

  update({ remove: [chief.id, work.id] }, { legacy: true });
  before = authoritySnapshot(f);
  assertUnconfiguredRoleList(await client.call('shift_roles_list'), 3);
  const empty = await client.call('shift_roles_show', { roleId: work.id });
  assert.equal(empty.error.code, 'ROLES_NOT_CONFIGURED');
  assert.equal(empty.error.details.policyRevision, 3);
  assertAuthorityUnchanged(f, before);
});


// Use both actual SDK codecs: a result-only byte check misses the RPC ID and
// modern result metadata. Setup remains the existing real SQLite fixture.
async function connectRoleCodec(t, root, era) {
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const sent = [], pending = new Map();
  const send = wire.send.bind(wire);
  wire.send = (message, options) => {
    sent.push(structuredClone(message));
    return send(message, options);
  };
  const client = new Client({ name: 'role-frame-fixture', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => createReadOnlyServer({ projectPath: root, env: {} }),
    { transport: serverWire });
  t.after(async () => {
    try { await client.close(); }
    finally {
      try { await serving.close(); }
      finally { await wire.close(); await serverWire.close(); }
    }
  });
  await client.connect(wire);
  assert.equal(client.getProtocolEra(), era);
  const receive = wire.onmessage;
  wire.onmessage = (message, ...rest) => {
    const waiter = pending.get(message.id);
    if (waiter) waiter(message);
    else receive?.(message, ...rest);
  };
  await withSqliteReadOnlySQL(() => client.callTool({ name: 'shift_roles_list', arguments: { limit: 1 } }));
  const template = sent.findLast(message => message.method === 'tools/call');
  assert.ok(template);
  if (era === 'modern')
    assert.equal(template.params._meta['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
  const stats = { maxFrameBytes: 0 };
  return {
    stats,
    async call(name, args, id) {
      return withSqliteReadOnlySQL(async () => {
        let timer;
        const response = new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Role frame request timed out.')), 15000);
          pending.set(id, resolve);
        });
        try {
          await wire.send({ ...structuredClone(template), id,
            params: { ...structuredClone(template.params), name, arguments: args } });
          const frame = await response;
          assert.equal(frame.id, id, 'Keep the complete correlation ID.');
          assert.equal(frame.error, undefined);
          if (era === 'modern') {
            assert.equal(frame.result.resultType, 'complete');
            assert.deepEqual(frame.result._meta['io.modelcontextprotocol/serverInfo'],
              { name: 'nomera-shift-mcp', version: VERSION });
          } else assert.equal(Object.hasOwn(frame.result, 'resultType'), false);
          stats.maxFrameBytes = Math.max(stats.maxFrameBytes, size(frame));
          assert.ok(size(frame) <= 2048, 'Actual ' + era + ' role frame is ' + size(frame) + ' bytes.');
          return JSON.parse(frame.result.content[0].text);
        } finally { clearTimeout(timer); pending.delete(id); }
      });
    },
  };
}

const ROLE_FRAME_IDS = [
  'rpc-01', 'x'.repeat(254), 'x'.repeat(510), 'Ø'.repeat(255), '\n'.repeat(255),
];
assert.deepEqual(ROLE_FRAME_IDS.map(id => Buffer.byteLength(JSON.stringify(id), 'utf8')),
  [8, 256, 512, 512, 512]);

for (const era of ['legacy', 'modern']) {
  test('role title pages retain the displayed fallback for observed-only roles: ' + era,
    { timeout: 60000 }, async t => {
      const active = { id: 'active', title: 'Working group' }, retired = '🧭 expedition';
      const f = fixture(t, [active, { id: retired, title: 'Former label', instructions: 'Former instructions' }]);
      f.create('retained', retired);
      f.create('unassigned', null);
      f.profile.roles = [active];
      f.save();
      const before = authoritySnapshot(f), client = await connectRoleCodec(t, f.root, era);
      const show = args => client.call('shift_roles_show', args, 'recovery');
      const shown = [];
      for (const [roleId, title] of [[retired, retired], [null, 'Unconfigured role'], [active.id, active.title]]) {
        const summary = await show({ roleId });
        assert.equal(summary.ok, true);
        assert.equal(summary.role.title, title);
        assert.equal(summary.role.configured, roleId === active.id);
        if (roleId !== active.id) {
          assert.equal(summary.role.status, 'unknown');
          assert.equal(summary.role.slots, null);
          for (const view of ['description', 'instructions']) {
            const empty = await show({ roleId, view });
            assert.equal(empty.ok, true);
            assert.equal(empty.chunk, '');
          }
        }
        const text = await show({ roleId, view: 'title' });
        assert.equal(text.ok, true);
        assert.equal(text.complete, true);
        assert.equal(text.offsetUnit, 'unicode_scalar');
        shown.push(text.chunk);
        const stale = await show({ roleId, view: 'title', snapshot: summary.snapshot });
        assert.equal(stale.error.code, 'ROLES_SNAPSHOT_MISMATCH');
      }
      assert.deepEqual(shown, [retired, 'Unconfigured role', active.title]);
      const page = await show({ roleId: retired, view: 'title' });
      const suffix = await show({ roleId: retired, view: 'title', offset: 1, snapshot: page.snapshot });
      assert.equal(suffix.chunk, ' expedition');
      assertAuthorityUnchanged(f, before);
    });

  test('role list full frames preserve every page at supported RPC IDs: ' + era,
    { timeout: 60000 }, async t => {
      const roles = Array.from({ length: 12 }, (_, index) => ({
        id: 'role-' + index, title: 'Independent reviewer ' + index, criticality: 'critical',
      }));
      const f = fixture(t, roles), before = authoritySnapshot(f);
      const client = await connectRoleCodec(t, f.root, era);
      let stableSnapshot;
      for (const id of ROLE_FRAME_IDS) {
        const seen = [];
        let offset = 0, snapshot;
        do {
          const page = await client.call('shift_roles_list',
            { limit: 25, offset, ...(snapshot ? { snapshot } : {}) }, id);
          assert.equal(page.ok, true);
          assert.equal(page.offset, offset);
          assert.equal(page.total, roles.length);
          assert.equal(page.shown, page.items.length);
          assert.ok(page.shown > 0);
          stableSnapshot ??= page.snapshot;
          assert.equal(page.snapshot, stableSnapshot, 'Request ID does not alter the durable cursor.');
          seen.push(...page.items.map(item => item.id));
          snapshot = page.snapshot;
          assert.equal(page.nextOffset, seen.length < roles.length ? seen.length : null);
          offset = page.nextOffset;
        } while (offset !== null);
        assert.deepEqual([...seen].sort(), roles.map(role => role.id).sort());
        assert.equal(new Set(seen).size, roles.length);
        const end = await client.call('shift_roles_list', { offset: roles.length, snapshot }, id);
        assert.equal(end.ok, true);
        assert.deepEqual(end.items, []);
        assert.equal(end.nextOffset, null);
      }
      assertAuthorityUnchanged(f, before);
      t.diagnostic('largest observed complete frame: ' + client.stats.maxFrameBytes + ' bytes');
    });

  test('role summary and holders preserve immutable identities in complete frames: ' + era,
    { timeout: 60000 }, async t => {
      const f = fixture(t, [{ id: 'held', title: '◆'.repeat(240),
        criticality: 'critical', capacity: 8 }]);
      const expected = [];
      for (let index = 0; index < 5; index += 1) {
        const actor = { sessionUuid: randomUUID(), name: 'Holder ' + index };
        const created = f.create('framed-task-' + index, 'held');
        const claimed = currentTask(f.store, created.id, f.store.claimTask(created.id, {}, ctx(actor, created)));
        expected.push({ taskId: claimed.id, assignmentId: claimed.assignment.id, sessionUuid: actor.sessionUuid });
      }
      const before = authoritySnapshot(f), client = await connectRoleCodec(t, f.root, era);
      let stableSnapshot;
      for (const id of ROLE_FRAME_IDS) {
        const summary = await client.call('shift_roles_show', { roleId: 'held' }, id);
        assert.equal(summary.ok, true);
        assert.equal(summary.role.id, 'held');
        assert.equal(summary.role.holders, expected.length);
        const seen = [];
        let offset = 0, snapshot;
        do {
          const page = await client.call('shift_roles_show', { roleId: 'held', view: 'holders',
            offset, limit: 25, ...(snapshot ? { snapshot } : {}) }, id);
          assert.equal(page.ok, true);
          assert.equal(page.offset, offset);
          assert.ok(page.shown > 0);
          stableSnapshot ??= page.snapshot;
          assert.equal(page.snapshot, stableSnapshot);
          for (const item of page.items) {
            assert.deepEqual({ taskId: item.taskId, assignmentId: item.assignmentId, sessionUuid: item.sessionUuid },
              expected.find(value => value.taskId === item.taskId));
            seen.push(item.taskId);
          }
          snapshot = page.snapshot;
          assert.equal(page.nextOffset, seen.length < expected.length ? seen.length : null);
          offset = page.nextOffset;
        } while (offset !== null);
        assert.deepEqual([...seen].sort(), expected.map(value => value.taskId).sort());
        const end = await client.call('shift_roles_show',
          { roleId: 'held', view: 'holders', offset: expected.length, snapshot }, id);
        assert.equal(end.ok, true);
        assert.deepEqual(end.items, []);
        assert.equal(end.nextOffset, null);
      }
      assertAuthorityUnchanged(f, before);
      t.diagnostic('largest observed complete frame: ' + client.stats.maxFrameBytes + ' bytes');
    });

  test('role text full frames reconstruct Unicode scalar pages at maximum IDs: ' + era,
    { timeout: 60000 }, async t => {
      const role = { id: 'text', title: 'Title 🧭 '.repeat(55),
        description: 'Note ◆◆◆◆Ø 🧭\n'.repeat(120), instructions: 'Abc '.repeat(700) + 'Ø🧭'.repeat(50) };
      const f = fixture(t, [role]), before = authoritySnapshot(f);
      const client = await connectRoleCodec(t, f.root, era), snapshots = new Map();
      for (const id of ROLE_FRAME_IDS) for (const view of ['title', 'description', 'instructions']) {
        let offset = 0, snapshot, text = '';
        do {
          const page = await client.call('shift_roles_show',
            { roleId: role.id, view, offset, ...(snapshot ? { snapshot } : {}) }, id);
          assert.equal(page.ok, true);
          assert.equal(page.offsetUnit, 'unicode_scalar');
          assert.equal(page.offset, offset);
          assert.ok([...page.chunk].length > 0);
          if (!snapshots.has(view)) snapshots.set(view, page.snapshot);
          assert.equal(page.snapshot, snapshots.get(view));
          text += page.chunk;
          snapshot = page.snapshot;
          assert.equal(page.nextOffset, page.complete ? null : [...text].length);
          offset = page.nextOffset;
        } while (offset !== null);
        assert.equal(text, role[view]);
        const end = await client.call('shift_roles_show',
          { roleId: role.id, view, offset: [...text].length, snapshot }, id);
        assert.equal(end.ok, true);
        assert.equal(end.chunk, '');
        assert.equal(end.complete, true);
        assert.equal(end.nextOffset, null);
      }
      assertAuthorityUnchanged(f, before);
      t.diagnostic('largest observed complete frame: ' + client.stats.maxFrameBytes + ' bytes');
    });

  test('unconfigured role results keep the complete frame budget: ' + era,
    { timeout: 60000 }, async t => {
      const f = fixture(t, []), before = authoritySnapshot(f);
      const client = await connectRoleCodec(t, f.root, era);
      for (const id of ROLE_FRAME_IDS) {
        const result = await client.call('shift_roles_list', {}, id);
        assert.equal(result.ok, true);
        assert.equal(result.configured, false);
        assert.deepEqual(result.items, []);
        assert.equal(result.nextOffset, null);
      }
      assertAuthorityUnchanged(f, before);
    });
}
