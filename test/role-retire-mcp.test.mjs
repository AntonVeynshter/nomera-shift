import test from 'node:test';
import assert from 'node:assert/strict';
import { retireLegacyRolePolicy } from './support/legacy-role-policy-fixture.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { createCallerBoundServer, createReadOnlyServer } from '../src/mcp-server.mjs';

const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Retire caller' };
const OTHER = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Unassigned caller' };
const CHIEF = 'shift-chief-architect', KEEPER = 'shift-decision-keeper';
const TARGET = 'work-to-retire', TOOL = 'shift_roles_retire';
const context = (actor, task) => ({ actor, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}) });

function policyDigest(projectId, actor, expectedPolicyRevision, input) {
  return createHash('sha256').update(canonicalJSON({
    projectId, operation: 'role_policy_update',
    actor: { sessionUuid: actor.sessionUuid.toLowerCase(), name: actor.name, role: actor.role ?? null },
    expectedPolicyRevision, input,
  })).digest('hex');
}

async function connect(server, closers) {
  const [client, transport] = InMemoryTransport.createLinkedPair();
  const pending = new Map();
  let sequence = 0;
  client.onmessage = message => {
    const item = pending.get(message.id);
    if (item) {
      pending.delete(message.id); clearTimeout(item.timer); item.resolve(message);
    }
  };
  await client.start();
  await server.connect(transport);
  closers.push(async () => {
    for (const item of pending.values()) clearTimeout(item.timer);
    pending.clear();
    await server.close(); await client.close();
  });
  const request = (method, params) => new Promise((resolve, reject) => {
    const id = ++sequence;
    const timer = setTimeout(() => {
      pending.delete(id); reject(new Error('Role-retire MCP request timed out.'));
    }, 20000);
    pending.set(id, { resolve, timer });
    Promise.resolve(client.send({ jsonrpc: '2.0', id, method, params })).catch(error => {
      clearTimeout(timer); pending.delete(id); reject(error);
    });
  });
  const initialized = await request('initialize', {
    protocolVersion: '2025-11-25', capabilities: {},
    clientInfo: { name: 'role-retire-control', version: '1' },
  });
  assert.equal(initialized.error, undefined);
  await client.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return {
    async tools() {
      const tools = [];
      let cursor;
      do {
        const response = await request('tools/list', cursor ? { cursor } : {});
        assert.equal(response.error, undefined);
        tools.push(...response.result.tools);
        cursor = response.result.nextCursor;
      } while (cursor);
      return tools;
    },
    async call(args) {
      const response = await request('tools/call', { name: TOOL, arguments: args });
      assert.equal(response.error, undefined);
      assert.ok(Buffer.byteLength(JSON.stringify(response) + '\n', 'utf8') <= 2048,
        'Complete ordinary MCP response must remain within the native frame limit.');
      return { value: JSON.parse(response.result.content[0].text), isError: response.result.isError === true };
    },
  };
}

test('MCP role retire uses held authority and retains the native receipt across replay', { timeout: 30000 }, async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-role-retire-mcp-')));
  const closers = [];
  let store;
  t.after(async () => {
    for (const close of closers.reverse()) await close();
    store?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const profile = initializeProject(root, { id: 'retire-mcp-control' });
  const profilePath = path.join(root, '.nomera-shift', 'profile.json');
  const rawProfile = JSON.parse(fs.readFileSync(profilePath, 'utf8'));
  const roles = [CHIEF, KEEPER, TARGET].map(id => ({
    id, title: id, capacity: 1, criticality: 'high', scope: 'project', resource: null,
  }));
  rawProfile.roles = roles;
  rawProfile.policy = { ...rawProfile.policy, rolePolicyAuthorityRoleIds: [CHIEF, KEEPER] };
  fs.writeFileSync(profilePath, JSON.stringify(rawProfile) + '\n');
  store = openStore({ ...taskStoreOptions(profile), initialize: true,
    rolePolicies: Object.fromEntries(roles.map(role => [role.id, role])),
    rolePolicyAuthority: { roleIds: [CHIEF, KEEPER] }, authorize: () => true });
  const created = store.createTask({ id: 'held-chief', role: CHIEF, title: 'Actual policy authority',
    acceptance: 'The current native assignment authorizes this control.' }, context(ACTOR));
  assert.deepEqual(created.target, { kind: 'task', id: 'held-chief' });
  const task = store.getTask(created.target.id);
  assert.equal(task.revision, created.revision);
  const claimed = store.claimTask(task.id, {}, context(ACTOR, task));
  assert.deepEqual(claimed.target, { kind: 'task', id: task.id });
  const held = store.getTask(claimed.target.id);
  assert.equal(held.revision, claimed.revision);
  store.updateRolePolicy({ upsert: roles, remove: [] },
    { actor: ACTOR, requestId: randomUUID(), expectedPolicyRevision: null });
  const initialEvents = store.events({ limit: 1000 }).items;
  const originalProfileBytes = fs.readFileSync(profilePath);
  const readonly = await connect(createReadOnlyServer({ projectPath: root }), closers);
  assert.equal((await readonly.tools()).some(tool => tool.name === TOOL), false);
  assert.equal((await readonly.call({ requestId: randomUUID(), roleId: TARGET, expectedPolicyRevision: 1 }))
    .value.error.code, 'MCP_TOOL_NOT_FOUND');

  const client = await connect(createCallerBoundServer({ projectPath: root, actor: ACTOR }), closers);
  const definition = (await client.tools()).find(tool => tool.name === TOOL);
  assert.ok(definition, 'The caller-bound catalogue must expose the native role-retire operation.');
  assert.equal(definition.annotations.readOnlyHint, false);
  assert.equal(definition.inputSchema.additionalProperties, false);
  const invalidId = randomUUID();
  const invalid = await client.call({ requestId: invalidId, roleId: TARGET,
    expectedPolicyRevision: 1, actor: OTHER });
  assert.equal(invalid.isError, true);
  assert.equal(invalid.value.ok, false);
  assert.equal(invalid.value.error.code, 'ROLE_POLICY_INPUT_INVALID');
  assert.equal(store.getRequest(invalidId), null);
  assert.deepEqual(store.events({ limit: 1000 }).items, initialEvents);

  const unassigned = await connect(createCallerBoundServer({ projectPath: root, actor: OTHER }), closers);
  const refusedId = randomUUID();
  const refused = await unassigned.call({ requestId: refusedId, roleId: TARGET, expectedPolicyRevision: 1 });
  assert.equal(refused.isError, true);
  assert.equal(refused.value.error.code, 'NOT_AUTHORIZED');
  assert.equal(store.getRequest(refusedId), null);
  assert.deepEqual(store.events({ limit: 1000 }).items, initialEvents);

  const input = { requestId: randomUUID(), roleId: TARGET, expectedPolicyRevision: 1 };
  const originalDigest = policyDigest(profile.projectId, ACTOR, input.expectedPolicyRevision, { remove: [TARGET] });
  const first = await client.call(input);
  assert.equal(first.isError, false);
  assert.equal(first.value.ok, true);
  assert.equal(first.value.committed, true);
  assert.equal(first.value.replayed, false);
  const receipt = store.getRequest(input.requestId);
  assert.equal(first.value.requestId, input.requestId);
  assert.equal(first.value.eventSeq, receipt.result.eventSeq);
  assert.equal(receipt.result.revision, 2);
  assert.equal(receipt.result.result.policyRevision, 2);
  assert.equal(first.value.policyRevision, receipt.result.result.policyRevision);
  assert.equal(first.value.revision, receipt.result.revision);
  assert.equal(receipt.digest, originalDigest);
  assert.equal(receipt.result.digest, originalDigest);
  assert.equal(receipt.result.actorId, ACTOR.sessionUuid);
  assert.deepEqual(receipt.result.target, { kind: 'role_policy', id: profile.projectId });
  assert.deepEqual(store.getRolePolicy({ roleIds: [TARGET] }).roles, []);
  assert.equal(store.events({ limit: 1000 }).items.length, initialEvents.length + 1);
  assert.equal(store.getTask(held.id).assignment.id, held.assignment.id);
  assert.deepEqual(fs.readFileSync(profilePath), originalProfileBytes);

  // A historical empty catalogue must not block native replay of the earlier retirement.
  retireLegacyRolePolicy(store, taskStoreOptions(profile), { remove: [CHIEF, KEEPER] },
    { actor: ACTOR, requestId: randomUUID(), expectedPolicyRevision: 2 });
  rawProfile.roles = [{ id: 'invalid-today', unsupported: true }];
  fs.writeFileSync(profilePath, JSON.stringify(rawProfile) + '\n');
  const beforeReplay = store.events({ limit: 1000 }).items;
  const policyBeforeReplay = store.getRolePolicy();
  const replay = await client.call(input);
  assert.equal(replay.isError, false);
  assert.equal(replay.value.ok, true);
  assert.equal(replay.value.committed, true);
  assert.equal(replay.value.replayed, true);
  assert.equal(replay.value.requestId, input.requestId);
  assert.equal(replay.value.eventSeq, first.value.eventSeq);
  assert.deepEqual(store.getRequest(input.requestId), receipt);
  assert.deepEqual(store.getRolePolicy(), policyBeforeReplay);
  assert.deepEqual(store.events({ limit: 1000 }).items, beforeReplay);
});
