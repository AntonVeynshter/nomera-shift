import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCallerBoundServer } from '../src/mcp-server.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';

const TOOL = 'shift_tasks_claim';
const CHIEF = 'shift-chief-architect';
const ROLE = 'persisted-worker';
const NOW = 2_000_000_000_000;
const AUTHORITY = { sessionUuid: '10000000-0000-4000-8000-000000000001', name: 'Held policy Chief' };
const CALLER = { sessionUuid: '20000000-0000-4000-8000-000000000002', name: 'MCP policy claimant' };
const context = (actor, task) => ({ actor, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}) });
const operand = (task, extra = {}) => ({
  taskId: task.id, requestId: randomUUID(), expectedRevision: task.revision,
  assignmentId: task.assignment?.id ?? null, assignmentGeneration: task.assignmentGeneration, ...extra,
});

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Native role-policy MCP fixture timed out')), 5000);
    })]);
  } finally { clearTimeout(timer); }
}

for (const era of ['legacy', 'modern']) test(
  'MCP claims use persisted role policy and replay before current policy admission: ' + era,
  { timeout: 15000 }, async t => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-mcp-native-policy-')));
    const profile = initializeProject(root, { id: 'mcp-native-role-policy' });
    const profileFile = path.join(root, '.nomera-shift', 'profile.json');
    const configured = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    configured.roles = [{ id: CHIEF, capacity: 1, criticality: 'critical' },
      { id: 'file-profile-worker', capacity: 1 }];
    configured.policy = { ...configured.policy, preparationClaimRoleIds: [ROLE] };
    fs.writeFileSync(profileFile, JSON.stringify(configured) + '\n');

    // Follow the existing native held-Chief fixture: an actual assignment grants
    // policy authority. Constructor configuration never creates that authority.
    const store = openStore({ ...taskStoreOptions(profile), initialize: true, now: () => NOW,
      rolePolicies: { [CHIEF]: { capacity: 1, criticality: 'critical' } },
      rolePolicyAuthority: { roleIds: [CHIEF] }, authorize: () => true });
    let session;
    t.after(async () => {
      const failures = [];
      if (session) {
        for (const close of [
          () => session.client.close(), () => session.serving.close(),
          () => session.wire.close(), () => session.serverWire.close(),
        ]) try { await bounded(Promise.resolve().then(close)); } catch (error) { failures.push(error); }
      }
      try { store.close(); } catch (error) { failures.push(error); }
      try { fs.rmSync(root, { recursive: true, force: true }); } catch (error) { failures.push(error); }
      if (failures.length) throw new AggregateError(failures, 'Native policy fixture cleanup failed.');
    });

    const seed = {
      upsert: [...configured.roles, { id: ROLE, capacity: 2, scope: 'project' }],
      preparationClaimRoleIds: [ROLE],
    };
    const deniedSeed = { actor: AUTHORITY, requestId: randomUUID(), expectedPolicyRevision: null };
    assert.throws(() => store.updateRolePolicy(seed, deniedSeed), { code: 'NOT_AUTHORIZED' });
    assert.equal(store.getRequest(deniedSeed.requestId), null);
    assert.equal(store.getRolePolicy().header, null);

    const create = (id, input = {}) => {
      const receipt = store.createTask({
        id, title: 'Persisted policy fixture ' + id, acceptance: 'Retain the real assignment and request.',
        ...input,
      }, context(AUTHORITY));
      assert.equal(receipt.target.id, id);
      return store.getTask(receipt.target.id);
    };
    const chief = create('held-chief', { role: CHIEF });
    const chiefReceipt = store.claimTask(chief.id, {}, context(AUTHORITY, chief));
    assert.equal(chiefReceipt.target.id, chief.id);
    const heldChief = store.getTask(chiefReceipt.target.id);
    const seeded = store.updateRolePolicy(seed,
      { actor: AUTHORITY, requestId: randomUUID(), expectedPolicyRevision: null });
    assert.equal(seeded.result.policyRevision, 1);
    assert.equal(store.getTask(heldChief.id).assignment.holder.sessionUuid, AUTHORITY.sessionUuid);
    assert.equal(JSON.parse(fs.readFileSync(profileFile, 'utf8')).roles.some(role => role.id === ROLE), false);
    assert.equal(store.getRolePolicy({ roleIds: [ROLE] }).roles[0].id, ROLE);

    const ordinary = create('ordinary-work', { role: ROLE });
    const dependency = create('unfinished-dependency');
    const preparation = create('preparation-work', {
      role: ROLE, resource: 'fixture:policy-preparation', dependencies: [dependency.id],
    });
    const policyReads = [];
    const server = createCallerBoundServer({
      projectPath: root, actor: CALLER, env: {},
      taskStore(options) {
        const actual = openStore({ ...options, now: () => NOW });
        const read = actual.getRolePolicy.bind(actual);
        actual.getRolePolicy = query => {
          policyReads.push(structuredClone(query));
          return read(query);
        };
        return actual;
      },
    });
    const [wire, serverWire] = InMemoryTransport.createLinkedPair();
    const frames = [];
    const send = serverWire.send.bind(serverWire);
    serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
    const client = new Client({ name: 'native-policy-claim-test', version: '1' }, {
      capabilities: {},
      ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
    });
    const serving = await serveStdio(() => server, { transport: serverWire });
    session = { client, serving, wire, serverWire };
    await bounded(client.connect(wire));
    assert.equal(client.getProtocolEra(), era);
    const call = async input => {
      const before = frames.length;
      await bounded(client.callTool({ name: TOOL, arguments: input }));
      const frame = frames.slice(before).findLast(value => value.result?.content);
      assert.ok(frame?.result?.content);
      assert.ok(Buffer.byteLength(JSON.stringify(frame) + '\n') <= 2048);
      const value = JSON.parse(frame.result.content[0].text);
      assert.equal(frame.result.isError === true, value.ok === false);
      return value;
    };

    const completed = [];
    for (const [task, extra] of [[ordinary, {}], [preparation, { prepare: true }]]) {
      const input = operand(task, extra);
      // Capture the exact original claim intent before dispatch, never from today's task.
      const expectedRequest = {
        projectId: profile.projectId, operation: 'claim', targetId: input.taskId,
        actor: { sessionUuid: CALLER.sessionUuid.toLowerCase(), name: CALLER.name, role: null },
        expectedRevision: input.expectedRevision, assignmentId: input.assignmentId,
        assignmentGeneration: input.assignmentGeneration, input: structuredClone(extra),
      };
      const expectedDigest = createHash('sha256').update(canonicalJSON(expectedRequest)).digest('hex');
      const before = store.events({ taskId: task.id }).items;
      const policyReadsBefore = policyReads.length;
      const result = await call(input);
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.committed, true);
      assert.equal(result.replayed, false);
      assert.ok(policyReads.length > policyReadsBefore, 'Fresh native admission must read persisted policy.');
      for (const query of policyReads.slice(policyReadsBefore)) assert.deepEqual(query, { roleIds: [ROLE] });
      const current = store.getTask(task.id);
      assert.equal(current.assignment.holder.sessionUuid, CALLER.sessionUuid);
      assert.equal(current.assignmentGeneration, task.assignmentGeneration + 1);
      assert.equal(current.assignment.preparation === true, extra.prepare === true);
      assert.deepEqual(current.dependencies, task.dependencies);
      assert.equal(store.events({ taskId: task.id }).items.length, before.length + 1);
      const receipt = store.getRequest(input.requestId);
      assert.equal(receipt.digest, expectedDigest);
      assert.equal(receipt.result.digest, expectedDigest);
      assert.equal(result.eventSeq, receipt.result.eventSeq);
      completed.push({ input, current, receipt });
    }
    assert.deepEqual(store.getTask(dependency.id), dependency);

    const removed = store.updateRolePolicy({ remove: [ROLE], preparationClaimRoleIds: [] },
      { actor: AUTHORITY, requestId: randomUUID(), expectedPolicyRevision: seeded.result.policyRevision });
    assert.equal(removed.result.policyRevision, 2);
    assert.deepEqual(store.getRolePolicy({ roleIds: [ROLE] }).roles, []);
    const beforeReplay = {
      events: store.events({ limit: 1000 }).items,
      policy: store.getRolePolicy(),
      reads: structuredClone(policyReads),
    };
    for (const { input, current, receipt } of completed) {
      const replay = await call(input);
      assert.equal(replay.ok, true, JSON.stringify(replay));
      assert.equal(replay.committed, true);
      assert.equal(replay.replayed, true);
      assert.equal(replay.requestId, input.requestId);
      assert.equal(replay.eventSeq, receipt.result.eventSeq);
      assert.deepEqual(store.getTask(input.taskId), current);
      assert.deepEqual(store.getRequest(input.requestId), receipt);
    }
    assert.deepEqual(policyReads, beforeReplay.reads,
      'Historical claim replay must precede the current role-policy admission hook.');
    assert.deepEqual(store.events({ limit: 1000 }).items, beforeReplay.events);
    assert.deepEqual(store.getRolePolicy(), beforeReplay.policy);
  });
