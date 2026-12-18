import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { initializeProject } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';
import { createReadOnlyServer, MCP_APPLICATION_RESULT_BYTES } from '../src/mcp-server.mjs';
import { beadsOptions } from './support/beads.mjs';
import { VERSION } from '../src/version.mjs';

const size = value => Buffer.byteLength(JSON.stringify(value) + '\n');
const context = (actor, task) => ({ actor, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}) });

async function deadline(promise, milliseconds = 20000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Preparation MCP fixture timed out.')), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

// The production stdio adapter selects the real negotiated codec. A bare
// Server.connect transport and two initialize versions do not prove modern output.
async function connect(root, era) {
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const incoming = [], outgoing = [], manual = new Map();
  const observed = new Proxy(wire, {
    set(target, property, value) {
      if (property === 'onmessage') {
        target.onmessage = (message, ...rest) => {
          incoming.push(structuredClone(message));
          if (manual.has(message.id)) {
            manual.get(message.id)(message);
            manual.delete(message.id);
            return;
          }
          return value?.(message, ...rest);
        };
      } else Reflect.set(target, property, value, target);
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
  const info = { name: 'preparation-observer-fixture', version: '1' };
  const options = { capabilities: {} };
  if (era === 'modern') options.versionNegotiation = { mode: { pin: '2026-07-28' } };
  const client = new Client(info, options);
  let serving, closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { await deadline(client.close()); }
    finally {
      try { if (serving) await deadline(serving.close()); }
      finally {
        try { await wire.close(); }
        finally { await serverWire.close(); }
      }
    }
  };
  try {
    serving = await serveStdio(() => createReadOnlyServer({ projectPath: root, env: {} }),
      { transport: serverWire });
    await deadline(client.connect(observed));
    assert.equal(client.getProtocolEra(), era);
    let protocolVersion;
    if (era === 'modern') {
      const discovery = outgoing.find(message => message.method === 'server/discover');
      assert.ok(discovery, 'Observe the official modern discovery.');
      assert.equal(discovery.params?._meta?.['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
      const response = incoming.find(message => message.id === discovery.id);
      assert.equal(response?.error, undefined);
      assert.ok(response?.result?.supportedVersions.includes('2026-07-28'));
      assert.equal(response.result.resultType, 'complete');
      assert.deepEqual(response.result._meta?.['io.modelcontextprotocol/serverInfo'],
        { name: 'nomera-shift-mcp', version: VERSION });
      protocolVersion = client.getNegotiatedProtocolVersion();
      assert.equal(protocolVersion, '2026-07-28');
      assert.equal(outgoing.some(message => message.method === 'initialize'), false);
    } else {
      const response = incoming.find(message => message.result?.serverInfo &&
        typeof message.result.protocolVersion === 'string');
      assert.ok(response, 'Observe the actual legacy initialization.');
      protocolVersion = response.result.protocolVersion;
      assert.equal(protocolVersion, '2025-11-25');
      assert.deepEqual(response.result.serverInfo, { name: 'nomera-shift-mcp', version: VERSION });
    }
    const inspect = frame => {
      assert.equal(frame.error, undefined, JSON.stringify(frame));
      const raw = frame.result;
      assert.equal(raw.content.length, 1);
      assert.deepEqual(Object.keys(raw.content[0]).sort(), ['text', 'type']);
      assert.equal(raw.content[0].type, 'text');
      assert.equal(Object.hasOwn(raw, 'structuredContent'), false);
      if (era === 'modern') {
        assert.equal(raw.resultType, 'complete');
        assert.deepEqual(raw._meta?.['io.modelcontextprotocol/serverInfo'],
          { name: 'nomera-shift-mcp', version: VERSION });
      } else {
        assert.equal(Object.hasOwn(raw, 'resultType'), false);
        assert.equal(raw._meta?.['io.modelcontextprotocol/serverInfo'], undefined);
      }
      const application = { content: raw.content,
        ...(Object.hasOwn(raw, 'isError') ? { isError: raw.isError } : {}) };
      assert.ok(size(application) <= MCP_APPLICATION_RESULT_BYTES);
      assert.ok(size(frame) <= 2048, 'The actual SDK response envelope stays bounded.');
      const result = JSON.parse(raw.content[0].text);
      assert.equal(result.ok, true, JSON.stringify(result));
      return result;
    };
    return {
      close,
      call: async (name, args = {}, id) => {
        if (id === undefined) {
          const start = incoming.length;
          const value = await deadline(client.callTool({ name, arguments: args }));
          const frame = incoming.slice(start).findLast(message => Array.isArray(message.result?.content));
          assert.ok(frame, 'Observe the actual response to the official Client call.');
          assert.deepEqual(value.content, frame.result.content);
          assert.equal(value.isError ?? false, frame.result.isError ?? false);
          return inspect(frame);
        }
        const pending = new Promise(resolve => { manual.set(id, resolve); });
        try {
          let request = { jsonrpc: '2.0', id, method: 'tools/call',
            params: { name, arguments: args } };
          if (era === 'modern') {
            const template = outgoing.findLast(message => message.method === 'tools/call');
            assert.ok(template?.params?._meta);
            request = { ...structuredClone(template), id,
              params: { ...structuredClone(template.params), name, arguments: args } };
            assert.equal(request.params._meta['io.modelcontextprotocol/protocolVersion'], protocolVersion);
            assert.deepEqual(request.params._meta['io.modelcontextprotocol/clientInfo'], info);
          }
          await observed.send(request);
          const frame = await deadline(pending);
          assert.equal(frame.id, id);
          return inspect(frame);
        } finally { manual.delete(id); }
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

function readAfter(store, receipt) {
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

test('read-only MCP observers retain preparation on task and role records through bounded projections', { timeout: 90000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-preparation-mcp-'));
  const actor = { sessionUuid: randomUUID(), name: 'Preparation MCP owner' };
  const profile = initializeProject(root, { id: 'preparation-mcp-fixture', ...beadsOptions() });
  const config = JSON.parse(fs.readFileSync(profile.profileFile, 'utf8'));
  config.roles = [{ id: 'scene', capacity: 2, title: 'Scene role '.repeat(40),
    instructions: 'Observe preparation; preserve all prerequisites. '.repeat(120) }];
  config.policy = { ...config.policy, preparationClaimRoleIds: ['scene'] };
  fs.writeFileSync(profile.profileFile, JSON.stringify(config));
  const store = openStore({ ...profile, initialize: true, now: () => 2000000000000, authorize: () => true,
    rolePolicies: { scene: { capacity: 2 } } });
  let client;
  t.after(async () => {
    if (client) await client.close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const create = input => readAfter(store, store.createTask({ acceptance: 'Fixture review.', ...input }, context(actor)));
  const prerequisite = create({ id: 'prerequisite', title: 'Unfinished prerequisite' });
  let prepared = create({ id: 'prepared-scene', title: 'Preparation scene '.repeat(80),
    role: 'scene', priority: 0, resource: 'scene:prepared', dependencies: [prerequisite.id] });
  prepared = readAfter(store, store.claimTask(prepared.id, { prepare: true }, context(actor, prepared)));
  assert.equal(prepared.assignmentGeneration, 1);
  let ordinary = create({ id: 'ordinary-scene', title: 'Ordinary scene', role: 'scene', priority: 2, resource: 'scene:ordinary' });
  ordinary = readAfter(store, store.claimTask(ordinary.id, {}, context(actor, ordinary)));
  const before = { prepared: store.getTask(prepared.id), ordinary: store.getTask(ordinary.id), events: store.events({}) };
  const profileBytes = fs.readFileSync(profile.profileFile);
  for (const era of ['legacy', 'modern']) {
    client = await connect(root, era);
    const shown = await client.call('shift_tasks_show', { taskId: prepared.id });
    assert.equal(shown.assignment.preparation, true);
    assert.equal(shown.assignment.id, prepared.assignment.id);
    const ordinaryShown = await client.call('shift_tasks_show', { taskId: ordinary.id });
    assert.equal(Object.hasOwn(ordinaryShown.assignment, 'preparation'), false);
    const listed = await client.call('shift_tasks_list');
    assert.equal(listed.tasks.find(task => task.id === prepared.id).preparation, true);
    assert.equal(Object.hasOwn(listed.tasks.find(task => task.id === ordinary.id), 'preparation'), false);
    const holders = await client.call('shift_roles_show', { roleId: 'scene', view: 'holders' });
    assert.equal(holders.items.find(item => item.taskId === prepared.id).preparation, true);
    assert.equal(Object.hasOwn(holders.items.find(item => item.taskId === ordinary.id), 'preparation'), false);
    for (const id of [undefined, 'bounded-preparation-' + 'x'.repeat(250)]) {
      const next = await client.call('shift_roles_next', { actor }, id);
      assert.equal(next.selection.taskId, prepared.id);
      assert.equal(next.selection.action, 'continue');
      assert.equal(next.selection.preparation, true);
      assert.equal(next.selection.assignmentId, prepared.assignment.id);
      assert.equal(next.selection.assignmentGeneration, prepared.assignmentGeneration);
      assert.ok(next.omittedFields.includes('instructions'));
      assert.match(next.reason, /preparation/);
    }
    await client.close(); client = null;
  }
  assert.deepEqual({ prepared: store.getTask(prepared.id), ordinary: store.getTask(ordinary.id), events: store.events({}) }, before);
  assert.deepEqual(fs.readFileSync(profile.profileFile), profileBytes);
  assert.equal(store.getTask(prerequisite.id).state, 'open');
});
