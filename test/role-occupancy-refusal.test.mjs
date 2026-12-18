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
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { importStore } from '../src/sqlite-import.mjs';

const NOW = 2_000_000_000_000;
const CALLER = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Occupancy caller' };
const HOLDER = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Retained holder' };
const context = (actor, task) => ({ actor, requestId: randomUUID(), ...(task ? {
  expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
  assignmentGeneration: task.assignmentGeneration,
} : {}) });

function fixture(t, missing) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-occupancy-refusal-')));
  const cleanup = [];
  let store;
  t.after(async () => {
    try { for (const close of cleanup.reverse()) await close(); }
    finally {
      try { store?.close(); }
      finally { fs.rmSync(root, { recursive: true, force: true }); }
    }
  });
  const settings = taskStoreOptions(initializeProject(root, { id: 'occupancy-refusal' }));
  assert.equal(settings.adapter, 'sqlite');
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  profile.roles = [{ id: 'ops', capacity: 2 }];
  fs.writeFileSync(profileFile, JSON.stringify(profile) + '\n');

  store = openStore({ ...settings, initialize: true, now: () => NOW,
    rolePolicies: { ops: { capacity: 2 } }, authorize: () => true });
  const create = id => {
    const receipt = store.createTask({ id, title: 'Preserve imported role occupancy',
      role: 'ops', acceptance: 'Keep unknown occupancy and refuse a fresh claim.' }, context(HOLDER));
    return store.getTask(receipt.target.id);
  };
  let held = create('retained-holder');
  store.claimTask(held.id, {}, context(HOLDER, held));
  held = store.getTask(held.id);
  const candidate = create('waiting-candidate');
  store.close();

  const bridge = createSqliteClient(settings);
  let data;
  try { data = bridge.call('export'); } finally { bridge.close(); }
  const retained = data.tasks.find(row => row.task.id === held.id).task;
  if (missing === 'expiry') retained.assignment.expiresAt = 'not-a-date';
  else retained.state = 'legacy_paused';
  const dbPath = path.join(root, 'received.sqlite');
  assert.deepEqual(importStore({ ...settings, dbPath, data }),
    { projectId: settings.projectId, imported: true });

  const open = options => openStore({ ...options, dbPath, now: () => NOW });
  store = open({ ...settings, rolePolicies: { ops: { capacity: 2 } }, authorize: () => true });
  assert.equal(fs.readFileSync(dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const snapshot = () => ({
    tasks: [held.id, candidate.id].map(id => store.getTask(id)),
    events: store.events({ limit: 1000 }).items,
    policy: store.getRolePolicy(),
  });
  return { root, store, candidate, open, snapshot, cleanup };
}

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Occupancy MCP fixture timed out')), 5000);
    })]);
  } finally { clearTimeout(timer); }
}

async function connect(f, era) {
  const server = createCallerBoundServer({ projectPath: f.root, actor: CALLER, env: {},
    taskStore: f.open });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], send = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'occupancy-refusal', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => server, { transport: serverWire });
  f.cleanup.push(async () => {
    try { await bounded(client.close()); }
    finally {
      try { await bounded(serving.close()); }
      finally { try { await wire.close(); } finally { await serverWire.close(); } }
    }
  });
  await bounded(client.connect(wire));
  assert.equal(client.getProtocolEra(), era);
  return async input => {
    const first = frames.length;
    await bounded(client.callTool({ name: 'shift_tasks_claim', arguments: input }));
    const frame = frames.slice(first).findLast(value => value.result?.content);
    assert.ok(frame?.result?.content);
    assert.ok(Buffer.byteLength(JSON.stringify(frame) + '\n') <= 2048);
    assert.equal(frame.result.isError, true);
    return JSON.parse(frame.result.content[0].text);
  };
}

for (const missing of ['expiry', 'state']) {
  for (const caller of ['CLI', 'legacy', 'modern']) {
    test('claim reports unknown imported ' + missing + ' refusal as absent: ' + caller,
      { timeout: 15000 }, async t => {
        const f = fixture(t, missing), task = f.candidate;
        const input = {
          taskId: task.id, requestId: randomUUID(), expectedRevision: task.revision,
          assignmentId: null, assignmentGeneration: task.assignmentGeneration,
        };
        const before = f.snapshot();
        let result;
        if (caller === 'CLI') {
          const reply = await runCLI(['task', 'claim', task.id, '--project', f.root,
            '--request-id', input.requestId, '--revision', String(input.expectedRevision),
            '--generation', String(input.assignmentGeneration)], {
            cwd: f.root, env: { NOMERA_SHIFT_SESSION_ID: CALLER.sessionUuid, NOMERA_SHIFT_AGENT: CALLER.name },
            openStore: f.open,
          });
          assert.equal(reply.exitCode, 1);
          result = JSON.parse(reply.output);
        } else {
          const call = await connect(f, caller);
          result = await call(input);
        }
        assert.equal(result.ok, false, JSON.stringify(result));
        assert.equal(result.error.code, 'ROLE_OCCUPANCY_UNKNOWN', JSON.stringify(result));
        assert.equal(result.dispatched, true);
        if (caller !== 'CLI') assert.equal(result.taskId, task.id);
        assert.equal(result.requestId, input.requestId);
        assert.deepEqual(f.snapshot(), before, 'Refusal changes no task, policy or project event.');
        assert.equal(f.store.getRequest(input.requestId), null, 'Refusal publishes no success receipt.');
        assert.equal(result.effect, 'absent', 'Unknown role occupancy is a definite refusal of this claim.');
        for (const key of ['committed', 'replayed', 'eventSeq', 'receiptRef', 'runId'])
          assert.equal(Object.hasOwn(result, key), false, key);
      });
  }
}
