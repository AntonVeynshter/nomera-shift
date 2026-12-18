import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { runCLI } from '../src/cli.mjs';
import { createCallerBoundServer } from '../src/mcp-server.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { prepareTaskRecord, writeTaskRecord } from '../src/sqlite-task-records.mjs';
import { writeTaskProjection } from '../src/sqlite-projection.mjs';

const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Counter refusal caller' };
const TASK_ID = 'counter-boundary-task';

function fixture(t, coordinate) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-counter-refusal-')));
  const cleanup = [];
  let store;
  t.after(async () => {
    try { for (const close of cleanup.reverse()) await close(); }
    finally {
      try { store?.close(); }
      finally {
        fs.rmSync(root, { recursive: true, force: true });
        assert.equal(fs.existsSync(root), false);
      }
    }
  });
  const settings = taskStoreOptions(initializeProject(root, { id: 'counter-refusal-fixture' }));
  assert.equal(settings.adapter, 'sqlite');
  const setup = openStore({ ...settings, initialize: true });
  try {
    const created = setup.createTask({
      id: TASK_ID, title: 'A real task at its final safe counter',
      resource: 'counter-fixture-resource',
      acceptance: 'The rejected comment leaves all existing state intact.',
    }, { actor: ACTOR, requestId: randomUUID() });
    setup.claimTask(TASK_ID, {}, {
      actor: ACTOR, requestId: randomUUID(), expectedRevision: created.revision,
      assignmentId: null, assignmentGeneration: 0,
    });
  } finally { setup.close(); }
  const authority = () => {
    const client = createSqliteClient({ ...settings, readOnly: true });
    try { return client.call('export'); } finally { client.close(); }
  };
  const seed = authority();
  // Seed only the unreachable numeric boundary in this newly created disposable
  // database. The tested command and refusal use the ordinary public adapters.
  const database = new DatabaseSync(settings.dbPath);
  try {
    database.exec('BEGIN IMMEDIATE');
    if (coordinate === 'revision') {
      const { task, nativeRevision } = seed.tasks.find(entry => entry.task.id === TASK_ID);
      task.revision = Number.MAX_SAFE_INTEGER;
      writeTaskRecord(database, prepareTaskRecord(task), nativeRevision);
      writeTaskProjection(database, task, nativeRevision);
    } else {
      database.prepare("UPDATE meta SET value=? WHERE key='ledger'")
        .run(JSON.stringify({ ...seed.ledger, seq: Number.MAX_SAFE_INTEGER }));
    }
    database.exec('COMMIT');
  } finally {
    try { if (database.isTransaction) database.exec('ROLLBACK'); }
    finally { database.close(); }
  }
  store = openStore(settings);
  const task = store.getTask(TASK_ID);
  const snapshot = () => {
    const directory = path.join(root, '.nomera-shift', 'verifications');
    return {
      authority: authority(),
      proofs: fs.existsSync(directory) ? fs.readdirSync(directory).sort() : [],
    };
  };
  assert.equal(coordinate === 'revision' ? task.revision : authority().ledger.seq, Number.MAX_SAFE_INTEGER);
  return { root, store, task, snapshot, cleanup };
}

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Counter refusal MCP fixture timed out')), 5000);
    })]);
  } finally { clearTimeout(timer); }
}

async function mcp(f, era) {
  const server = createCallerBoundServer({ projectPath: f.root, actor: ACTOR, env: {} });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], send = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'counter-refusal-test', version: '1' }, {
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
    const start = frames.length;
    await bounded(client.callTool({ name: 'shift_tasks_comment', arguments: input }));
    const frame = frames.slice(start).findLast(value => value.result?.content);
    assert.ok(frame?.result?.content, 'The SDK must return the actual task tool response.');
    assert.ok(Buffer.byteLength(JSON.stringify(frame) + '\n') <= 2048);
    return JSON.parse(frame.result.content[0].text);
  };
}

async function cli(f, input) {
  const response = await runCLI([
    'task', 'comment', input.taskId, '--text', input.text,
    '--project', f.root, '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name,
    '--request-id', input.requestId, '--revision', String(input.expectedRevision),
    '--assignment', input.assignmentId, '--generation', String(input.assignmentGeneration),
  ], { cwd: f.root, env: {} });
  assert.equal(response.exitCode, 1);
  assert.ok(Buffer.byteLength(response.output) <= 2048);
  return JSON.parse(response.output);
}

for (const [coordinate, code] of [
  ['revision', 'REVISION_EXHAUSTED'],
  ['sequence', 'EVENT_SEQUENCE_EXHAUSTED'],
]) {
  for (const transport of ['CLI', 'legacy', 'modern']) {
    test('exhausted ' + coordinate + ' is an absent task refusal through ' + transport, async t => {
      const f = fixture(t, coordinate);
      const call = transport === 'CLI' ? input => cli(f, input) : await mcp(f, transport);
      const input = {
        taskId: f.task.id, requestId: randomUUID(), expectedRevision: f.task.revision,
        assignmentId: f.task.assignment.id, assignmentGeneration: f.task.assignmentGeneration,
        text: 'This comment cannot consume another counter.',
      };
      const before = f.snapshot();
      const result = await call(input);
      assert.deepEqual(f.snapshot(), before, 'The task, history, receipts, resources and proofs must remain unchanged.');
      assert.equal(f.store.getRequest(input.requestId), null);
      assert.equal(result.ok, false);
      assert.equal(result.error.code, code, JSON.stringify(result));
      assert.equal(result.requestId, input.requestId);
      if (transport !== 'CLI') assert.equal(result.dispatched, true);
      assert.equal(result.effect, 'absent');
      for (const key of ['committed', 'replayed', 'eventSeq', 'verificationRef', 'runId', 'receiptRef'])
        assert.equal(Object.hasOwn(result, key), false, key);
    });
  }
}
