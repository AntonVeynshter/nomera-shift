import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { createCallerBoundServer, createReadOnlyServer, MCP_APPLICATION_RESULT_BYTES } from '../src/mcp-server.mjs';
import { snapshotSqliteAuthority } from './support/sqlite-readonly.mjs';

const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Held Chief' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Keeper candidate' };
const CHIEF = 'shift-chief-architect', KEEPER = 'shift-decision-keeper';
const NOW = 2_000_000_000_000, LEASE = 60_000, TOOL = 'shift_roles_update';
const size = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const ctx = (actor, task) => ({ actor, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}) });
const fullRole = extra => ({ id: 'work', title: 'Original work', capacity: 2,
  criticality: 'high', scope: 'resource', resource: 'build-one',
  description: 'Original description.', instructions: 'Original instructions.', ...extra });

function policyDigest(projectId, actor, expectedPolicyRevision, input) {
  return createHash('sha256').update(canonicalJSON({
    projectId, operation: 'role_policy_update',
    actor: { sessionUuid: actor.sessionUuid.toLowerCase(), name: actor.name, role: actor.role ?? null },
    expectedPolicyRevision, input,
  })).digest('hex');
}

function fixture(t) {
  const parent = process.env.NOMERA_SHIFT_TEST_TMP_ROOT || os.tmpdir();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-mcp-role-update-')));
  const cleanup = [], handles = [];
  t.after(async () => {
    const failures = [];
    for (const close of cleanup.reverse()) try { await close(); } catch (error) { failures.push(error); }
    for (const handle of handles) try { handle.close(); } catch (error) { failures.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
    catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Role-update fixture cleanup failed.');
    assert.equal(fs.existsSync(root), false);
  });
  const profile = initializeProject(root, { id: 'mcp-role-update-fixture' });
  const authorityRoles = [CHIEF, KEEPER].map(id => ({
    id, title: id, capacity: 1, criticality: 'critical', scope: 'project', resource: null,
  }));
  const roles = [...authorityRoles, fullRole()];
  const configured = JSON.parse(fs.readFileSync(profile.profileFile, 'utf8'));
  fs.writeFileSync(profile.profileFile, JSON.stringify({ ...configured, roles,
    policy: { ...configured.policy, rolePolicyAuthorityRoleIds: [CHIEF, KEEPER] } }) + '\n');
  const profileBytes = fs.readFileSync(profile.profileFile), settings = taskStoreOptions(profile);
  let now = NOW, taskStoreOpens = 0;
  const store = openStore({ ...settings, initialize: true, now: () => now, leaseMs: LEASE,
    rolePolicies: Object.fromEntries(authorityRoles.map(role => [role.id, role])),
    rolePolicyAuthority: { roleIds: [CHIEF, KEEPER] }, authorize: () => true });
  handles.push(store);
  assert.equal(fs.readFileSync(profile.dbPath).subarray(0, 16).toString(), 'SQLite format 3\0');
  return { root, profile, profileBytes, roles, store, cleanup,
    hold(role, actor) {
      const taskId = randomUUID();
      const created = store.createTask({ id: taskId, role, title: 'Hold the actual policy authority',
        acceptance: 'Use the native live assignment and lease.' }, ctx(actor));
      assert.deepEqual(created.target, { kind: 'task', id: taskId });
      const task = store.getTask(created.target.id);
      assert.equal(task.revision, created.revision);
      const claimed = store.claimTask(task.id, {}, ctx(actor, task));
      assert.deepEqual(claimed.target, { kind: 'task', id: task.id });
      const held = store.getTask(claimed.target.id);
      assert.equal(held.revision, claimed.revision);
      return held;
    },
    get taskStoreOpens() { return taskStoreOpens; },
    taskStore(options) {
      taskStoreOpens++;
      assert.equal(options.initialize, false);
      assert.equal(options.adapter, 'sqlite');
      assert.equal(options.projectId, profile.projectId);
      assert.deepEqual(options.rolePolicyAuthority, { roleIds: [CHIEF, KEEPER] });
      assert.equal(typeof options.operationContext?.remainingMs, 'function');
      // Keep the caller's actual authorization and context; only the fixture clock is selected.
      const actual = openStore({ ...options, now: () => now });
      handles.push(actual);
      return actual;
    },
    expire() { now += LEASE + 1; },
    events: () => store.events({ limit: 1000 }).items,
    snapshot: () => snapshotSqliteAuthority(profile.dbPath, profile.projectId),
  };
}

async function connect(f, actor, readOnly = false) {
  const server = readOnly ? createReadOnlyServer({ projectPath: f.root })
    : createCallerBoundServer({ projectPath: f.root, actor, taskStore: f.taskStore });
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const waiting = new Map();
  let sequence = 0;
  client.onmessage = message => {
    const pending = waiting.get(message.id);
    if (pending) {
      waiting.delete(message.id);
      clearTimeout(pending.timer);
      pending.resolve(message);
    }
  };
  await client.start();
  await server.connect(transport);
  f.cleanup.push(async () => { await server.close(); await client.close(); });
  const request = (method, params, rpcId) => new Promise((resolve, reject) => {
    const id = rpcId === undefined ? ++sequence : rpcId;
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error('Role-update MCP request timed out.'));
    }, 20000);
    waiting.set(id, { resolve, timer });
    Promise.resolve(client.send({ jsonrpc: '2.0', id, method, params })).catch(error => {
      clearTimeout(timer); waiting.delete(id); reject(error);
    });
  });
  const initialized = await request('initialize', {
    protocolVersion: '2025-11-25', capabilities: {},
    clientInfo: { name: 'role-update-native-consumer', version: '1' },
  });
  assert.equal(initialized.error, undefined);
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const rawUpdate = (input, rpcId) => request('tools/call', { name: TOOL, arguments: input }, rpcId);
  return {
    rawUpdate,
    async names() {
      const names = [];
      let cursor;
      do {
        const response = await request('tools/list', cursor ? { cursor } : {});
        assert.equal(response.error, undefined);
        // M13 gives catalogue/control replies a separate 64 KiB budget.
        assert.ok(size(response) <= 65536, 'The complete catalogue reply fits its control budget.');
        names.push(...response.result.tools.map(tool => tool.name));
        cursor = response.result.nextCursor;
      } while (cursor);
      return names;
    },
    async update(input, rpcId) {
      const response = await rawUpdate(input, rpcId);
      assert.equal(response.error, undefined);
      if (rpcId !== undefined) {
        assert.equal(response.id, rpcId);
        assert.ok(size(response) <= 2048, 'The complete RPC reply fits with the maximum admitted ID.');
      }
      const application = { content: response.result.content,
        ...(response.result.isError ? { isError: true } : {}) };
      assert.ok(size(application) <= MCP_APPLICATION_RESULT_BYTES);
      assert.ok(size(response.result) <= MCP_APPLICATION_RESULT_BYTES + 256);
      return JSON.parse(response.result.content[0].text);
    },
  };
}

function receiptResult(reply, receipt, replayed) {
  assert.equal(reply.ok, true);
  assert.equal(reply.kind, 'role-policy');
  assert.equal(reply.committed, true);
  assert.equal(reply.replayed, replayed);
  assert.equal(reply.policyRevision, receipt.result.result.policyRevision);
  assert.equal(reply.roleCount, receipt.result.result.roleCount);
  const { ok, kind, committed, replayed: observedReplay, policyRevision, roleCount, ...result } = reply;
  assert.deepEqual(result, receipt.result, 'The bounded native receipt is returned whole.');
}

function authorityEvent(f, role, held) {
  assert.deepEqual(f.events().at(-1).details.authority, {
    roleId: role, taskId: held.id, assignmentId: held.assignment.id,
    assignmentGeneration: held.assignmentGeneration, validUntilMs: NOW + LEASE,
  });
}

test('MCP role update preserves held authority, complete upserts and historical receipts', { timeout: 60000 }, async t => {
  const f = fixture(t), chief = f.hold(CHIEF, A);
  f.store.updateRolePolicy({ upsert: f.roles, remove: [] },
    { actor: A, requestId: 'seed-role-update-fixture', expectedPolicyRevision: null });
  const first = await connect(f, A), second = await connect(f, B);
  assert.equal((await first.names()).includes(TOOL), true);

  const maximumRpcId = 'Ø'.repeat(255), oversizedRpcId = maximumRpcId + 'A';
  assert.equal(Buffer.byteLength(JSON.stringify(maximumRpcId), 'utf8'), 512);
  assert.equal(Buffer.byteLength(JSON.stringify(oversizedRpcId), 'utf8'), 513);
  assert.equal(f.store.getRolePolicy().header.revision, 1);
  const oversizedInput = { requestId: 'oversized-rpc-role-update', expectedPolicyRevision: 1,
    role: fullRole({ title: 'This oversized request must not commit' }) };
  const beforeOversized = f.snapshot(), opensBeforeOversized = f.taskStoreOpens;
  const refused = await first.rawUpdate(oversizedInput, oversizedRpcId);
  assert.equal(f.taskStoreOpens, opensBeforeOversized,
    'An oversized RPC ID is refused before the native Store opener.');
  assert.equal(refused.jsonrpc, '2.0');
  assert.equal(refused.id, oversizedRpcId);
  assert.equal(refused.error?.code, -32600);
  assert.equal(Object.hasOwn(refused, 'result'), false);
  assert.ok(size(refused) <= 65536, 'The exact-ID protocol refusal fits the control budget.');
  assert.equal(f.store.getRequest(oversizedInput.requestId), null);
  assert.deepEqual(f.snapshot(), beforeOversized, 'No task, event, receipt or role policy changes.');

  const changed = fullRole({ title: 'Chief update', capacity: 3, criticality: 'critical',
    scope: 'project', resource: null, description: 'Complete Ø description.', instructions: 'Keep 🧭 instructions.' });
  const input = { requestId: ' update-Ø-😀 ', expectedPolicyRevision: 1, role: changed };
  const originalDigest = policyDigest(f.profile.projectId, A, input.expectedPolicyRevision, { upsert: [changed] });
  const beforeFirst = f.events().length;
  const value = await first.update(input, maximumRpcId), receipt = f.store.getRequest(input.requestId);
  assert.equal(f.taskStoreOpens, opensBeforeOversized + 1, 'The admitted update opens one real Store.');
  receiptResult(value, receipt, false);
  assert.equal(receipt.operation, 'role_policy_update');
  assert.equal(receipt.requestId, input.requestId);
  assert.equal(receipt.digest, originalDigest);
  assert.equal(receipt.result.digest, originalDigest);
  assert.equal(receipt.result.actorId, A.sessionUuid);
  assert.deepEqual(receipt.result.target, { kind: 'role_policy', id: f.profile.projectId });
  assert.equal(receipt.result.revision, 2);
  assert.equal(receipt.result.result.policyRevision, 2);
  assert.deepEqual(f.store.getRolePolicy({ roleIds: ['work'] }).roles, [changed]);
  assert.equal(f.store.getRolePolicy().header.revision, 2);
  assert.equal(f.events().length, beforeFirst + 1);
  authorityEvent(f, CHIEF, chief);

  const keeperRole = fullRole({ title: 'Keeper update', capacity: 4, scope: 'project', resource: null,
    description: 'Keeper complete description.', instructions: 'Keeper complete instructions.' });
  const deniedInput = { requestId: 'keeper-without-hold', expectedPolicyRevision: 2, role: keeperRole };
  const beforeDenied = f.snapshot();
  assert.equal((await second.update(deniedInput)).error.code, 'NOT_AUTHORIZED');
  assert.equal(f.store.getRequest(deniedInput.requestId), null);
  assert.deepEqual(f.snapshot(), beforeDenied);

  const keeper = f.hold(KEEPER, B), beforeKeeper = f.events().length;
  const keeperInput = { ...deniedInput, requestId: 'keeper-held-update' };
  receiptResult(await second.update(keeperInput), f.store.getRequest(keeperInput.requestId), false);
  assert.deepEqual(f.store.getRolePolicy({ roleIds: ['work'] }).roles, [keeperRole]);
  assert.equal(f.store.getRolePolicy().header.revision, 3);
  assert.equal(f.events().length, beforeKeeper + 1);
  authorityEvent(f, KEEPER, keeper);

  // Both actual administrative leases expire. Replay still returns the first,
  // historical result without overwriting the newer keeper policy.
  f.expire();
  const beforeReplay = f.snapshot();
  receiptResult(await first.update(input), receipt, true);
  assert.deepEqual(f.store.getRequest(input.requestId), receipt);
  assert.deepEqual(f.snapshot(), beforeReplay);
  const fresh = { ...input, requestId: 'expired-chief-fresh-update', expectedPolicyRevision: 3 };
  assert.equal((await first.update(fresh)).error.code, 'NOT_AUTHORIZED');
  assert.equal(f.store.getRequest(fresh.requestId), null);
  assert.deepEqual(f.snapshot(), beforeReplay);

  const readOnly = await connect(f, A, true), beforeReadOnly = f.snapshot();
  assert.equal((await readOnly.names()).includes(TOOL), false);
  assert.equal((await readOnly.update(input)).error.code, 'MCP_TOOL_NOT_FOUND');
  assert.deepEqual(f.snapshot(), beforeReadOnly);
  assert.deepEqual(fs.readFileSync(f.profile.profileFile), f.profileBytes,
    'Policy operations do not rewrite the selected project profile.');
});
