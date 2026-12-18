import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCallerBoundServer, createReadOnlyServer } from '../src/mcp-server.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { runCLI } from '../src/cli.mjs';

const TOOL = 'shift_roles_create';
const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Actual policy holder' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Another caller' };
const CHIEF = 'shift-chief-architect', KEEPER = 'shift-decision-keeper';
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const role = (id, title = 'Complete role ' + id) => ({
  id, title, capacity: 2, criticality: 'high', scope: 'resource', resource: 'fixture-one',
  description: 'Keep the complete description.', instructions: 'Retain the original instruction.',
});

function policyDigest(projectId, actor, expectedPolicyRevision, input) {
  return createHash('sha256').update(canonicalJSON({
    projectId, operation: 'role_policy_update',
    actor: { sessionUuid: actor.sessionUuid.toLowerCase(), name: actor.name, role: actor.role ?? null },
    expectedPolicyRevision, input,
  })).digest('hex');
}

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Role-create fixture timed out')), 5000);
    })]);
  } finally { clearTimeout(timer); }
}

async function connect(server, era) {
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const incoming = [], outgoing = [];
  const observed = new Proxy(wire, {
    set(target, property, value) {
      if (property === 'onmessage') target.onmessage = (message, ...rest) => {
        incoming.push(structuredClone(message));
        return value?.(message, ...rest);
      };
      else Reflect.set(target, property, value, target);
      return true;
    },
    get(target, property) {
      if (property === 'send') return (...args) => {
        outgoing.push(structuredClone(args[0]));
        return target.send(...args);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const client = new Client({ name: 'native-role-create-fixture', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  let serving, closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    try { await bounded(client.close()); }
    finally {
      try { if (serving) await bounded(serving.close()); else await bounded(server.close()); }
      finally { try { await wire.close(); } finally { await serverWire.close(); } }
    }
  }
  try {
    serving = await serveStdio(() => server, { transport: serverWire });
    await bounded(client.connect(observed));
    assert.equal(client.getProtocolEra(), era);
    return {
      client, close,
      async tools() {
        const tools = [];
        let cursor;
        do {
          const page = await bounded(client.listTools(cursor ? { cursor } : {}));
          tools.push(...page.tools);
          cursor = page.nextCursor;
          assert.ok(tools.length < 1000, 'The finite catalogue must finish');
        } while (cursor);
        return tools;
      },
      async call(input) {
        const response = await bounded(client.callTool({ name: TOOL, arguments: input }));
        const sent = outgoing.findLast(item => item.method === 'tools/call');
        assert.ok(sent, 'Use the actual SDK tool request');
        const frame = incoming.findLast(item => item.id === sent.id);
        assert.ok(frame?.result, 'Capture the actual response frame');
        assert.equal(frame.error, undefined);
        assert.ok(bytes(frame) <= 2048, 'Include actual JSON-RPC ID and SDK framing');
        const neutral = { content: response.content, ...(response.isError ? { isError: true } : {}) };
        assert.ok(bytes(neutral) <= 1792);
        assert.equal(response.content.length, 1);
        assert.equal(response.content[0].type, 'text');
        return { response, value: JSON.parse(response.content[0].text) };
      },
    };
  } catch (error) {
    try { await close(); } catch (cleanupError) { error.cleanupError = cleanupError; }
    throw error;
  }
}

async function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-mcp-role-create-')));
  const connections = [];
  let store;
  t.after(async () => {
    const failures = [];
    for (const connection of connections.reverse()) {
      try { await connection.close(); } catch (error) { failures.push(error); }
    }
    try { store?.close(); } catch (error) { failures.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Owned role-create cleanup failed');
  });
  const profile = initializeProject(root, { id: 'mcp-role-create' });
  const authorityRoles = [CHIEF, KEEPER].map(id => ({
    id, title: id, capacity: 1, criticality: 'critical', scope: 'project', resource: null,
  }));
  const file = path.join(root, '.nomera-shift', 'profile.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  data.roles = [...authorityRoles, role('work')];
  data.policy = { ...data.policy, rolePolicyAuthorityRoleIds: [CHIEF, KEEPER] };
  fs.writeFileSync(file, JSON.stringify(data) + '\n');
  store = openStore({
    ...taskStoreOptions(profile), initialize: true,
    rolePolicies: Object.fromEntries(authorityRoles.map(item => [item.id, item])),
    rolePolicyAuthority: { roleIds: [CHIEF, KEEPER] },
  });
  const created = store.createTask({
    id: 'held-chief', role: CHIEF, title: 'Hold the actual administrative role',
    acceptance: 'Use the real current assignment.',
  }, { actor: A, requestId: randomUUID() });
  assert.deepEqual(created.target, { kind: 'task', id: 'held-chief' });
  const task = store.getTask(created.target.id);
  assert.equal(task.revision, created.revision);
  const claimed = store.claimTask(task.id, {}, {
    actor: A, requestId: randomUUID(), expectedRevision: task.revision,
    assignmentId: task.assignment?.id ?? null, assignmentGeneration: task.assignmentGeneration,
  });
  assert.deepEqual(claimed.target, { kind: 'task', id: task.id });
  const held = store.getTask(claimed.target.id);
  assert.equal(held.revision, claimed.revision);
  assert.equal(held.assignment.holder.sessionUuid, A.sessionUuid);
  const seed = await runCLI([
    'role', 'policy-seed', '--project', root, '--agent-id', A.sessionUuid, '--agent', A.name,
    '--request-id', randomUUID(), '--policy-revision', 'null',
  ], { cwd: root, env: {} });
  assert.equal(seed.exitCode, 0, seed.output);
  assert.equal(store.getRolePolicy().header.revision, 1);
  return {
    root, store,
    events: () => store.events({ limit: 1000 }).items,
    async connection(era, actor = A, extra = {}) {
      const server = actor === null ? createReadOnlyServer({ projectPath: root, env: {} })
        : createCallerBoundServer({ projectPath: root, env: {}, actor, ...extra });
      const connection = await connect(server, era);
      connections.push(connection);
      return connection;
    },
  };
}

for (const era of ['legacy', 'modern']) {
  test(era + ' caller-bound MCP role create uses native held authority and historical full-role upsert',
  { timeout: 15000 }, async t => {
    const f = await fixture(t);
    const holder = await f.connection(era);
    const definition = (await holder.tools()).find(item => item.name === TOOL);
    assert.ok(definition, 'Declare the assigned writer in caller mode');
    assert.equal(definition.annotations.readOnlyHint, false);
    assert.equal(definition.inputSchema.additionalProperties, false);
    assert.deepEqual([...definition.inputSchema.required].sort(),
      ['expectedPolicyRevision', 'requestId', 'role']);
    const input = { requestId: '  create-Ø-' + era + '  ', expectedPolicyRevision: 1, role: role('new') };
    const originalDigest = policyDigest('mcp-role-create', A, input.expectedPolicyRevision, { upsert: [input.role] });
    const created = await holder.call(input);
    assert.equal(created.response.isError, undefined, JSON.stringify(created.value));
    assert.equal(created.value.ok, true);
    assert.equal(created.value.committed, true);
    assert.equal(created.value.replayed, false);
    assert.equal(created.value.requestId, input.requestId, 'Preserve the original request text');
    assert.equal(created.value.projectId, 'mcp-role-create');
    assert.equal(created.value.revision, 2);
    assert.equal(created.value.policyRevision, 2);
    assert.equal(created.value.roleCount, 4);
    const receipt = f.store.getRequest(input.requestId);
    assert.equal(receipt.digest, originalDigest, 'Keep the native intent without invented remove/defaults');
    assert.equal(receipt.result.digest, originalDigest);
    assert.equal(receipt.result.actorId, A.sessionUuid);
    assert.deepEqual(receipt.result.target, { kind: 'role_policy', id: 'mcp-role-create' });
    assert.equal(created.value.revision, receipt.result.revision);
    assert.equal(created.value.policyRevision, receipt.result.result.policyRevision);
    assert.equal(created.value.roleCount, receipt.result.result.roleCount);
    assert.deepEqual(created.value.result, receipt.result.result);
    assert.equal(created.value.eventSeq, receipt.result.eventSeq);
    assert.deepEqual(f.store.getRolePolicy({ roleIds: ['new'] }).roles, [input.role]);

    // Native role create is a full upsert, including an already present ID.
    const replacement = { requestId: randomUUID(), expectedPolicyRevision: 2,
      role: role('new', 'Replacement title remains complete') };
    const updated = await holder.call(replacement);
    assert.equal(updated.value.ok, true, JSON.stringify(updated.value));
    const replacementReceipt = f.store.getRequest(replacement.requestId);
    assert.equal(updated.value.revision, 3);
    assert.equal(updated.value.policyRevision, 3);
    assert.equal(updated.value.roleCount, 4);
    assert.equal(updated.value.revision, replacementReceipt.result.revision);
    assert.deepEqual(updated.value.result, replacementReceipt.result.result);
    assert.deepEqual(f.store.getRolePolicy({ roleIds: ['new'] }).roles, [replacement.role]);
    const before = { policy: f.store.getRolePolicy(), events: f.events(), receipt: f.store.getRequest(input.requestId) };
    const replay = await holder.call(input);
    assert.equal(replay.value.ok, true);
    assert.equal(replay.value.replayed, true);
    assert.equal(replay.value.eventSeq, receipt.result.eventSeq);
    assert.equal(replay.value.policyRevision, 2, 'Return the historical receipt, not the newer policy');
    assert.equal(replay.value.revision, receipt.result.revision);
    assert.deepEqual(replay.value.result, receipt.result.result);
    const cliReplay = await runCLI([
      'role', 'create', '--project', f.root, '--agent-id', A.sessionUuid, '--agent', A.name,
      '--request-id', input.requestId, '--policy-revision', '1', '--definition', JSON.stringify(input.role),
    ], { cwd: f.root, env: {} });
    assert.equal(cliReplay.exitCode, 0, cliReplay.output);
    assert.equal(JSON.parse(cliReplay.output).replayed, true);
    assert.equal(JSON.parse(cliReplay.output).eventSeq, receipt.result.eventSeq);
    const conflict = await holder.call({ ...input, role: { ...input.role, unsupported: true } });
    assert.equal(conflict.value.error.code, 'REQUEST_ID_CONFLICT',
      'Canonical replay must precede fresh role-domain validation');

    const other = await f.connection(era, B);
    const refused = { requestId: randomUUID(), expectedPolicyRevision: 3, role: role('not-authorized') };
    const denied = await other.call(refused);
    assert.equal(denied.value.error.code, 'NOT_AUTHORIZED');
    assert.equal(f.store.getRequest(refused.requestId), null);
    for (const extra of [{ actor: B }, { projectPath: f.root }, { operationContext: { remainingMs: 60000 } }]) {
      const request = { requestId: randomUUID(), expectedPolicyRevision: 3, role: role('override'), ...extra };
      const rejected = await holder.call(request);
      assert.equal(rejected.response.isError, true);
      assert.ok(['MCP_INPUT_INVALID', 'ROLE_POLICY_INPUT_INVALID'].includes(rejected.value.error.code));
      assert.equal(f.store.getRequest(request.requestId), null);
    }
    const readonly = await f.connection(era, null);
    assert.equal((await readonly.tools()).some(item => item.name === TOOL), false);
    const readonlyInput = { requestId: randomUUID(), expectedPolicyRevision: 3, role: role('readonly') };
    const readonlyResult = await readonly.call(readonlyInput);
    assert.equal(readonlyResult.value.error.code, 'MCP_TOOL_NOT_FOUND');
    assert.equal(f.store.getRequest(readonlyInput.requestId), null);

    let contexts = 0;
    const expired = await f.connection(era, A, { createOperationContext() {
      contexts += 1;
      return Object.freeze({ remainingMs() { return 0; } });
    } });
    const expiredInput = { requestId: randomUUID(), expectedPolicyRevision: 3, role: role('expired') };
    const expiredResult = await expired.call(expiredInput);
    assert.equal(expiredResult.value.error.code, 'RUN_DEADLINE_EXCEEDED');
    assert.equal(expiredResult.value.effect, 'absent', 'Expiry before dispatch cannot have a policy effect');
    assert.equal(contexts, 1, 'Use the one original request context');
    assert.equal(f.store.getRequest(expiredInput.requestId), null);
    assert.deepEqual(f.store.getRolePolicy(), before.policy);
    assert.deepEqual(f.events(), before.events);
    assert.deepEqual(f.store.getRequest(input.requestId), before.receipt);
  });
}

for (const era of ['legacy', 'modern']) {
  test(era + ' policy write with a lost acknowledgement stays unknown until exact native reconciliation',
  { timeout: 15000 }, async t => {
    const f = await fixture(t);
    let dispatches = 0, closes = 0;
    const uncertain = await f.connection(era, A, { taskStore(options) {
      const actual = openStore(options);
      return new Proxy(actual, {
        get(target, property) {
          if (property === 'updateRolePolicy') return (...args) => {
            dispatches += 1;
            target.updateRolePolicy(...args);
            // The actual SQLite transaction committed, but its acknowledgement
            // never reached the shared caller. Do not fabricate an outcome.
            throw new Error('Synthetic lost acknowledgement after actual policy commit');
          };
          if (property === 'close') return () => { closes += 1; target.close(); };
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    } });
    const input = { requestId: randomUUID(), expectedPolicyRevision: 1, role: role('uncertain') };
    const originalDigest = policyDigest('mcp-role-create', A, input.expectedPolicyRevision, { upsert: [input.role] });
    const lost = await uncertain.call(input);
    assert.equal(lost.response.isError, true);
    assert.equal(lost.value.error.code, 'ROLE_POLICY_OPERATION_FAILED');
    assert.equal(lost.value.projectId, 'mcp-role-create');
    assert.equal(lost.value.requestId, input.requestId);
    assert.equal(lost.value.committed, undefined, 'The caller has no acknowledged commit');
    assert.equal(lost.value.eventSeq, undefined, 'Do not invent a receipt');
    assert.equal(dispatches, 1);
    assert.equal(closes, 1, 'Close the actually acquired Store once');
    const receipt = f.store.getRequest(input.requestId);
    assert.ok(receipt, 'The original transaction really committed in SQLite');
    assert.equal(receipt.result.revision, 2);
    assert.equal(receipt.result.result.policyRevision, 2);
    assert.equal(receipt.digest, originalDigest);
    assert.equal(receipt.result.digest, originalDigest);
    assert.equal(receipt.result.actorId, A.sessionUuid);
    const events = f.events(), policy = f.store.getRolePolicy();
    const recovery = await f.connection(era);
    const replay = await recovery.call(input);
    assert.equal(replay.value.ok, true);
    assert.equal(replay.value.committed, true);
    assert.equal(replay.value.replayed, true);
    assert.equal(replay.value.eventSeq, receipt.result.eventSeq);
    assert.equal(replay.value.policyRevision, 2);
    assert.equal(replay.value.revision, receipt.result.revision);
    assert.deepEqual(replay.value.result, receipt.result.result);
    assert.deepEqual(f.events(), events, 'Reconciliation must not emit another event');
    assert.deepEqual(f.store.getRolePolicy(), policy);
    assert.deepEqual(f.store.getRequest(input.requestId), receipt);
    assert.equal(lost.value.effect, 'unknown', 'Keep dispatch without acknowledgement explicit');
  });
}
