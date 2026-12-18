import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { runCLI } from '../src/cli.mjs';
import { createCallerBoundServer } from '../src/mcp-server.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';

const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'ReadOrders fixture' };
const SCOPED = { id: 'resource-role', scope: 'resource', resource: 'machine-a', capacity: 1 };
const context = (task, requestId = randomUUID()) => ({
  actor: ACTOR, requestId,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});
const policy = role => ({ [role.id]: { capacity: role.capacity, scope: role.scope, resource: role.resource } });

function fixture(t, { role = SCOPED, rolePolicies = policy(role) } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-legacy-resource-')));
  const settings = taskStoreOptions(initializeProject(root, { id: 'legacy-resource-scope' }));
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const handles = [], cleanup = [];
  const configure = definition => {
    const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    profile.roles = [definition];
    fs.writeFileSync(profileFile, JSON.stringify(profile) + '\n');
  };
  configure(role);
  const open = extra => {
    const store = openStore({ ...settings, rolePolicies, authorize: () => true, ...extra });
    handles.push(store);
    return store;
  };
  const store = open({ initialize: true });
  assert.equal(fs.readFileSync(settings.dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  assert.equal(store.getRolePolicy().header, null, 'Exercise the profile-backed legacy catalogue.');
  const readAfter = (using, receipt) => using.getTask(receipt.target.id);
  const create = (resource, using = store) => readAfter(using, using.createTask({
    id: 'scope-' + randomUUID(), role: role.id, resource, title: 'Respect the configured role resource',
    acceptance: 'Keep task ownership and the role resource consistent.',
  }, context()));
  const claim = (task, using = store) => readAfter(using, using.claimTask(task.id, {}, context(task)));
  const durable = id => ({ task: store.getTask(id), events: store.events({ taskId: id, limit: 1000 }).items });
  t.after(async () => {
    try { for (const close of cleanup.reverse()) await close(); }
    finally {
      try { for (const handle of handles.reverse()) handle.close(); }
      finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    }
  });
  return { root, store, create, claim, durable, configure, open, cleanup };
}

async function cli(f, args) {
  const response = await runCLI([...args, '--project', f.root,
    '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name], { cwd: f.root, env: {} });
  assert.ok(Buffer.byteLength(response.output) <= 2048);
  return { ...JSON.parse(response.output), exitCode: response.exitCode };
}

async function connect(f) {
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [];
  const send = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'legacy-resource-scope-test', version: '1' }, {
    capabilities: {}, versionNegotiation: { mode: { pin: '2026-07-28' } },
  });
  const serving = await serveStdio(() => createCallerBoundServer({
    projectPath: f.root, actor: ACTOR, env: {},
  }), { transport: serverWire });
  f.cleanup.push(async () => {
    try { await client.close(); }
    finally {
      try { await serving.close(); }
      finally { try { await wire.close(); } finally { await serverWire.close(); } }
    }
  });
  await client.connect(wire);
  assert.equal(client.getProtocolEra(), 'modern');
  return async (name, input) => {
    const start = frames.length;
    await client.callTool({ name, arguments: input });
    const frame = frames.slice(start).findLast(value => value.result?.content);
    assert.ok(frame?.result?.content, 'The actual SDK request returned a tool result.');
    assert.ok(Buffer.byteLength(JSON.stringify(frame) + '\n') <= 2048);
    return JSON.parse(frame.result.content[0].text);
  };
}

async function claimThrough(f, channel, task, requestId) {
  if (channel === 'CLI') return cli(f, ['task', 'claim', task.id,
    '--revision', String(task.revision), '--generation', String(task.assignmentGeneration), '--request-id', requestId]);
  const call = await connect(f);
  return call('shift_tasks_claim', { taskId: task.id, requestId,
    expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration });
}

for (const channel of ['CLI', 'MCP']) {
  test('legacy resource scope refuses a mismatched direct claim through ' + channel,
    { timeout: 15000 }, async t => {
      const f = fixture(t), task = f.create('machine-b'), before = f.durable(task.id);
      if (channel === 'CLI') {
        const advice = await cli(f, ['role', 'next']);
        assert.equal(advice.ok, true);
        assert.equal(advice.task, null, 'Recommendation already rejects this mismatched resource.');
      }
      const requestId = 'refuse-' + channel.toLowerCase();
      const result = await claimThrough(f, channel, task, requestId);
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.error?.code, 'ROLE_RESOURCE_MISMATCH', JSON.stringify(result));
      assert.deepEqual(f.durable(task.id), before);
      assert.equal(f.store.getRequest(requestId), null);
      assert.equal(f.store.getRolePolicy().header, null);
    });

  test('legacy resource scope admits the matching direct claim through ' + channel,
    { timeout: 15000 }, async t => {
      const f = fixture(t), task = f.create('machine-a');
      const result = await claimThrough(f, channel, task, 'accept-' + channel.toLowerCase());
      assert.equal(result.ok, true, JSON.stringify(result));
      const current = f.store.getTask(task.id);
      assert.equal(current.state, 'in_progress');
      assert.equal(current.resource, 'machine-a');
      assert.equal(current.assignment.holder.sessionUuid, ACTOR.sessionUuid);
      assert.equal(f.store.getRolePolicy().header, null);
    });
}

test('raw Store legacy resource scope is enforced even with unlimited role capacity', t => {
  const f = fixture(t, { rolePolicies: policy({ ...SCOPED, capacity: null }) });
  const task = f.create('machine-b'), before = f.durable(task.id), request = context(task, 'unlimited-refusal');
  assert.throws(() => f.store.claimTask(task.id, {}, request), { code: 'ROLE_RESOURCE_MISMATCH' });
  assert.deepEqual(f.durable(task.id), before);
  assert.equal(f.store.getRequest(request.requestId), null);
  const matching = f.claim(f.create('machine-a'));
  assert.equal(matching.assignment.holder.sessionUuid, ACTOR.sessionUuid);
});

test('a held legacy task cannot change only its resource away from the configured role', t => {
  const f = fixture(t), task = f.claim(f.create('machine-a'));
  const before = f.durable(task.id), request = context(task, 'resource-edit-refusal');
  assert.throws(() => f.store.editTask(task.id, { resource: 'machine-b' }, request),
    { code: 'ROLE_RESOURCE_MISMATCH' });
  assert.deepEqual(f.durable(task.id), before);
  assert.equal(f.store.getRequest(request.requestId), null);
});

test('binding a retained unbound task respects a newly configured legacy resource scope', t => {
  const f = fixture(t, { role: { id: SCOPED.id, scope: 'project', capacity: 1 } });
  const task = f.claim(f.create(null));
  f.configure(SCOPED);
  const scoped = f.open({ rolePolicies: policy(SCOPED) });
  const before = f.durable(task.id), request = context(task, 'resource-bind-refusal');
  assert.throws(() => scoped.bindResource(task.id, { resource: 'machine-b' }, request),
    { code: 'ROLE_RESOURCE_MISMATCH' });
  assert.deepEqual(f.durable(task.id), before);
  assert.equal(scoped.getRequest(request.requestId), null);
  scoped.bindResource(task.id, { resource: 'machine-a' }, context(task, 'resource-bind-matching'));
  const current = scoped.getTask(task.id);
  assert.equal(current.resource, 'machine-a');
  assert.equal(current.assignment.id, task.assignment.id);
});

test('a profile resource change preserves historical claim replay and same-holder role continuation',
  { timeout: 15000 }, async t => {
    const f = fixture(t), task = f.create('machine-a');
    const args = ['task', 'claim', task.id, '--revision', String(task.revision),
      '--generation', String(task.assignmentGeneration), '--request-id', 'original-scope-claim'];
    const first = await cli(f, args);
    assert.equal(first.ok, true, JSON.stringify(first));
    const before = f.durable(task.id), original = f.store.getRequest('original-scope-claim');
    f.configure({ ...SCOPED, resource: 'machine-b' });
    const replay = await cli(f, args);
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.result, first.result);
    assert.deepEqual(f.store.getRequest('original-scope-claim'), original);
    assert.deepEqual(f.durable(task.id), before);
    const continued = await cli(f, ['role', 'join', '--request-id', 'continue-original-scope']);
    assert.equal(continued.ok, true, JSON.stringify(continued));
    assert.equal(continued.result.continued, true);
    const current = f.store.getTask(task.id);
    assert.deepEqual(current.assignment, before.task.assignment, 'Continuation must neither reassign nor renew.');
    assert.equal(current.resource, 'machine-a');
    assert.equal(current.role, SCOPED.id);
  });
