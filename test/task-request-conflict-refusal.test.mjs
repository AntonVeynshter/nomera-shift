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
import { openStore, StoreError } from '../src/store.mjs';
import { ShiftError } from '../src/errors.mjs';

const actor = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Request conflict fixture' };
const context = input => ({ actor, requestId: input.requestId,
  expectedRevision: input.expectedRevision, assignmentId: input.assignmentId,
  assignmentGeneration: input.assignmentGeneration });
const operand = (task, changes) => ({ taskId: task.id, requestId: randomUUID(),
  expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
  assignmentGeneration: task.assignmentGeneration, changes });

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-request-conflict-')));
  let store;
  const cleanup = [];
  t.after(async () => {
    try { for (const close of cleanup.reverse()) await close(); }
    finally {
      try { store?.close(); }
      finally {
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
        assert.equal(fs.existsSync(root), false);
      }
    }
  });
  const profile = initializeProject(root, { id: 'request-conflict-fixture' });
  const settings = taskStoreOptions(profile);
  assert.equal(settings.adapter, 'sqlite');
  store = openStore({ ...settings, initialize: true, authorize: () => true });
  const created = store.createTask({ id: randomUUID(), title: 'Initial title',
    acceptance: 'Check the private fixture.' }, { actor, requestId: randomUUID() });
  const task = store.getTask(created.target.id);
  const f = { root, store, task, cleanup, errors: [], failure: null, closeFailure: null };
  f.snapshot = requestId => ({ task: store.getTask(task.id),
    events: store.events({ limit: 1000 }).items, receipt: store.getRequest(requestId) });
  f.factory = options => {
    const native = openStore(options);
    return { ...native,
      editTask(...args) {
        try {
          if (f.failure) throw f.failure();
          return native.editTask(...args);
        } catch (error) { f.errors.push(error); throw error; }
      },
      close() {
        native.close();
        if (f.closeFailure) throw f.closeFailure();
      },
    };
  };
  return f;
}

async function caller(f, route) {
  if (route === 'cli') return async input => {
    const result = await runCLI(['task', 'edit', input.taskId,
      '--changes', JSON.stringify(input.changes), '--request-id', input.requestId,
      '--revision', String(input.expectedRevision), '--unassigned',
      '--generation', String(input.assignmentGeneration), '--project', f.root,
      '--agent-id', actor.sessionUuid, '--agent', actor.name], {
      cwd: f.root, env: {}, openStore: f.factory,
    });
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    const value = JSON.parse(result.output);
    assert.equal(result.exitCode, value.ok ? 0 : 1);
    return value;
  };
  const server = createCallerBoundServer({ projectPath: f.root, actor, env: {}, taskStore: f.factory });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], send = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'request-conflict-fixture', version: '1' }, {
    capabilities: {},
    ...(route === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => server, { transport: serverWire });
  f.cleanup.push(async () => {
    const results = await Promise.allSettled([client.close(), serving.close()]);
    for (const result of results) assert.equal(result.status, 'fulfilled', String(result.reason));
    await wire.close(); await serverWire.close();
  });
  await client.connect(wire);
  assert.equal(client.getProtocolEra(), route);
  return async input => {
    const start = frames.length;
    await client.callTool({ name: 'shift_tasks_edit', arguments: input });
    const frame = frames.slice(start).findLast(value => value.result?.content);
    assert.ok(frame?.result?.content);
    assert.ok(Buffer.byteLength(JSON.stringify(frame) + '\n', 'utf8') <= 2048);
    const value = JSON.parse(frame.result.content[0].text);
    assert.equal(Boolean(frame.result.isError), value.ok === false);
    return value;
  };
}

function advance(f) {
  const task = f.store.getTask(f.task.id);
  const later = operand(task, { title: 'Later current title' });
  f.store.editTask(task.id, later.changes, context(later));
}

function originalReceipt(f, input) {
  const receipt = f.store.getRequest(input.requestId);
  assert.equal(receipt.result.operation, 'edit');
  assert.equal(receipt.result.target.id, input.taskId);
  return receipt;
}

test('real Store rejects changed request and preserves the historical receipt and replay', t => {
  const f = fixture(t), input = operand(f.task, { title: 'Original committed title' });
  const first = f.store.editTask(input.taskId, input.changes, context(input));
  const receipt = originalReceipt(f, input);
  advance(f);
  const before = f.snapshot(input.requestId);
  assert.throws(() => f.store.editTask(input.taskId, { title: 'Different valid title' }, context(input)),
    error => error instanceof StoreError && error.code === 'REQUEST_ID_CONFLICT' &&
      error.details?.indeterminate !== true);
  assert.deepEqual(f.snapshot(input.requestId), before);
  assert.deepEqual(f.store.editTask(input.taskId, input.changes, context(input)), first);
  assert.deepEqual(f.store.getRequest(input.requestId), receipt);
  assert.deepEqual(f.snapshot(input.requestId), before);
  assert.notEqual(before.task.revision, first.revision);
});

for (const route of ['cli', 'legacy', 'modern']) {
  test(route + ' reports the real changed-request refusal as absent and retains exact replay',
    { timeout: 15000 }, async t => {
      const f = fixture(t), call = await caller(f, route);
      const input = operand(f.task, { title: 'Original committed title' });
      const first = await call(input);
      assert.equal(first.ok, true, JSON.stringify(first));
      const receipt = originalReceipt(f, input);
      advance(f);
      const before = f.snapshot(input.requestId);
      const changed = await call({ ...input, changes: { title: 'Different valid title' } });
      assert.equal(f.errors.length, 1);
      assert.ok(f.errors[0] instanceof StoreError);
      assert.equal(f.errors[0].code, 'REQUEST_ID_CONFLICT');
      assert.deepEqual(f.snapshot(input.requestId), before);
      const replay = await call(input);
      assert.equal(replay.ok, true, JSON.stringify(replay));
      assert.equal(replay.replayed, true);
      assert.equal(replay.eventSeq, first.eventSeq);
      assert.equal(replay.revision, first.revision);
      assert.notEqual(replay.revision, before.task.revision);
      assert.deepEqual(f.store.getRequest(input.requestId), receipt);
      assert.deepEqual(f.snapshot(input.requestId), before);
      assert.equal(changed.ok, false);
      assert.equal(changed.error.code, 'REQUEST_ID_CONFLICT');
      assert.equal(changed.requestId, input.requestId);
      assert.equal(changed.taskId, input.taskId);
      assert.equal(changed.dispatched, true);
      for (const key of ['committed', 'replayed', 'eventSeq', 'revision'])
        assert.equal(Object.hasOwn(changed, key), false, key);
      t.diagnostic('Observed changed attempt: ' + JSON.stringify(changed));
      assert.equal(changed.effect, 'absent');
    });

  for (const [label, failure] of [
    ['renamed ordinary Error', () => Object.assign(new Error('Unproven refusal'),
      { name: 'StoreError', code: 'REQUEST_ID_CONFLICT' })],
    ['ShiftError', () => new ShiftError('REQUEST_ID_CONFLICT', 'Unproven caller refusal')],
    ['indeterminate StoreError', () => new StoreError('REQUEST_ID_CONFLICT',
      'Indeterminate control', { indeterminate: true })],
  ]) {
    test(route + ' keeps ' + label + ' unknown after dispatch', { timeout: 15000 }, async t => {
      const f = fixture(t), call = await caller(f, route);
      const input = operand(f.task, { title: 'Unconfirmed edit' });
      const before = f.snapshot(input.requestId);
      f.failure = failure;
      const result = await call(input);
      assert.equal(result.ok, false);
      assert.equal(result.dispatched, true);
      assert.equal(result.effect, 'unknown', JSON.stringify(result));
      assert.notEqual(result.committed, true);
      assert.deepEqual(f.snapshot(input.requestId), before);
    });
  }

  test(route + ' retains a known committed result when close reports the conflict code',
    { timeout: 15000 }, async t => {
      const f = fixture(t), call = await caller(f, route);
      const input = operand(f.task, { title: 'Committed before close failure' });
      f.closeFailure = () => new StoreError('REQUEST_ID_CONFLICT', 'Close failure control');
      const result = await call(input);
      f.closeFailure = null;
      assert.equal(result.ok, false);
      assert.equal(result.committed, true, JSON.stringify(result));
      assert.equal(result.error.code, 'STORE_CLOSE_FAILED');
      assert.notEqual(result.effect, 'absent');
      const receipt = originalReceipt(f, input);
      assert.equal(result.eventSeq, receipt.result.eventSeq);
      assert.equal(result.revision, receipt.result.revision);
      const before = f.snapshot(input.requestId);
      assert.equal(before.task.title, input.changes.title);
      const replay = await call(input);
      assert.equal(replay.ok, true);
      assert.equal(replay.replayed, true);
      assert.equal(replay.eventSeq, result.eventSeq);
      assert.deepEqual(f.snapshot(input.requestId), before);
    });
}
