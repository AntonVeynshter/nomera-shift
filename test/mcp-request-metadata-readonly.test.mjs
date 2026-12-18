import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createReadOnlyServer } from '../src/mcp-server.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';
import { VERSION } from '../src/version.mjs';
import { snapshotSqliteAuthority, snapshotSqliteTree } from './support/sqlite-readonly.mjs';

const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Request metadata readonly fixture' };
const SERVER_INFO = { name: 'nomera-shift-mcp', version: VERSION };
const frameBytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Owned request metadata readonly fixture operation timed out.')), 15000);
    })]);
  } finally { clearTimeout(timer); }
}

// Same installed Client/InMemoryTransport/serveStdio pattern as the existing
// request metadata qualification. This normal-suite case imports no other test module.
async function connect(server) {
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const incoming = [], outgoing = [];
  const observed = new Proxy(wire, {
    set(target, property, value) {
      if (property === 'onmessage' && typeof value === 'function') {
        target.onmessage = (message, ...rest) => {
          incoming.push(structuredClone(message));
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
  const client = new Client({ name: 'request-metadata-readonly-consumer', version: '1' }, {
    capabilities: {}, versionNegotiation: { mode: { pin: '2026-07-28' } },
  });
  let serving, closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { await bounded(client.close()); }
    finally {
      try { if (serving) await bounded(serving.close()); else await bounded(server.close()); }
      finally { try { await wire.close(); } finally { await serverWire.close(); } }
    }
  };
  try {
    serving = await serveStdio(() => server, { transport: serverWire });
    await bounded(client.connect(observed));
    assert.equal(client.getProtocolEra(), 'modern');
    assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28');
    const call = async (args, name = 'shift_requests_show') => {
      const startIncoming = incoming.length, startOutgoing = outgoing.length;
      const value = await bounded(client.callTool({ name, arguments: args }));
      const requests = outgoing.slice(startOutgoing).filter(message => message.method === 'tools/call');
      assert.equal(requests.length, 1, 'One actual MCP request, without retry.');
      const frames = incoming.slice(startIncoming).filter(message => message.id === requests[0].id);
      assert.equal(frames.length, 1, 'One response for the actual client-generated request ID.');
      const frame = frames[0];
      assert.equal(frame.error, undefined);
      assert.ok(frameBytes(frame) <= 2048, JSON.stringify(frame));
      assert.equal(frame.result.resultType, 'complete');
      assert.deepEqual(frame.result._meta?.['io.modelcontextprotocol/serverInfo'], SERVER_INFO);
      assert.equal(frame.result.isError ?? false, false);
      assert.equal(value.isError ?? false, false);
      assert.deepEqual(value.content, frame.result.content);
      assert.equal(frame.result.content.length, 1);
      assert.deepEqual(Object.keys(frame.result.content[0]).sort(), ['text', 'type']);
      assert.equal(frame.result.content[0].type, 'text');
      assert.equal(Object.hasOwn(frame.result, 'structuredContent'), false);
      const payload = JSON.parse(frame.result.content[0].text);
      if (name === 'shift_requests_show') assert.equal(payload.committed, true);
      return payload;
    };
    return { call, close };
  } catch (error) { await close(); throw error; }
}

test('MCP task advice leaves due detail cleanup to the writer', { timeout: 45000 }, async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-advice-retention-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const profile = initializeProject(root, { id: 'advice-retention' });
  const options = taskStoreOptions(profile);
  const then = Date.now() - 2 * 60 * 60 * 1000;
  const seed = openStore({ ...options, initialize: true, now: () => then });
  const id = 'next-with-due-maintenance';
  try {
    seed.createTask({ id, title: 'Read existing work', acceptance: 'Keep retained data.' },
      { actor: ACTOR, requestId: 'setup-advice' });
  } finally { seed.close(); }

  const dir = path.join(root, '.nomera-shift', 'details');
  const payload = path.join(dir, 'beb10ee7-0123-4427-8ba2-a21d3fbaf823.json');
  const index = path.join(root, '.nomera-shift', 'details-retention.sqlite');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(payload, '{"synthetic":true}', { flag: 'wx' });
  fs.utimesSync(payload, new Date(then), new Date(then));
  const observe = () => ({
    payload: fs.existsSync(payload) ? fs.readFileSync(payload, 'utf8') : null,
    sidecar: fs.existsSync(index) ? fs.statSync(index).mtimeMs : null,
  });
  const before = observe();
  const session = await connect(createReadOnlyServer({ projectPath: root, env: {} }));
  try {
    const result = await session.call({}, 'shift_tasks_next');
    assert.equal(result.advisory, true);
    assert.equal(result.task.id, id);
  } finally { await session.close(); }
  assert.deepEqual(observe(), before);
  // Positive control: the unmodified scheduled-cleanup hook can reclaim this exact payload.
  assert.equal(options.cleanupDetails({}).removed, 1);
  assert.equal(fs.existsSync(payload), false);
});

test('MCP request metadata preserves a cold DELETE database and the historical receipt',
  { timeout: 45000, concurrency: false }, async t => {
    const parent = fs.realpathSync.native(os.tmpdir());
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-request-metadata-readonly-')));
    assert.equal(fs.realpathSync.native(path.dirname(root)), parent);
    let session;
    t.after(async () => {
      const failures = [];
      try { if (session) await session.close(); } catch (error) { failures.push(error); }
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
      catch (error) { failures.push(error); }
      if (failures.length) throw new AggregateError(failures, 'Owned request metadata readonly cleanup failed.');
    });

    const profile = initializeProject(root, { id: 'request-readonly-fixture' });
    const taskId = 'request-readonly-task', requestId = 'request-readonly-create';
    const privateText = 'Private task body and later comment must not enter request metadata.';
    const committedAt = new Date().toISOString();
    let clock = Date.parse(committedAt);
    const seed = openStore({ ...taskStoreOptions(profile), initialize: true, now: () => clock });
    let created, receipt;
    try {
      created = seed.createTask({
        id: taskId, title: privateText, acceptance: privateText, source: privateText, nextAction: privateText,
      }, { actor: ACTOR, requestId });
      receipt = seed.getRequest(requestId);
      assert.equal(created.revision, 1);
      assert.deepEqual(created.target, { kind: 'task', id: taskId });
      assert.equal(Object.hasOwn(created, 'task'), false);
      const createdTask = seed.getTask(taskId);
      assert.equal(createdTask.id, taskId);
      assert.equal(createdTask.revision, created.revision);
      assert.equal(created.eventSeq, 1);
      assert.equal(receipt.operation, 'create');
      assert.equal(receipt.at, committedAt);
      assert.equal(receipt.requestId, requestId);
      assert.equal(receipt.result.revision, 1);
      assert.deepEqual(receipt.result, created);
      clock += 1000;
      const later = seed.commentTask(taskId, { text: privateText }, {
        actor: ACTOR, requestId: 'request-readonly-later-comment',
        expectedRevision: created.revision, assignmentId: createdTask.assignment?.id ?? null,
        assignmentGeneration: createdTask.assignmentGeneration,
      });
      assert.equal(later.revision, 2);
      assert.equal(later.eventSeq, 2);
      assert.deepEqual(seed.getRequest(requestId), receipt,
        'The actual current task revision must not replace the saved create receipt.');
    } finally { seed.close(); }

    // This is supported native setup, after every owner Store handle has closed.
    const setup = new DatabaseSync(profile.dbPath, { allowExtension: false });
    try {
      assert.equal(setup.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
      assert.equal(setup.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete');
    } finally { setup.close(); }
    const journalMode = () => {
      const reader = new DatabaseSync(profile.dbPath, { readOnly: true, allowExtension: false });
      try { return reader.prepare('PRAGMA journal_mode').get().journal_mode; }
      finally { reader.close(); }
    };
    const beforeAuthority = snapshotSqliteAuthority(profile.dbPath, profile.projectId);
    assert.equal(beforeAuthority.events.length, 2);
    assert.equal(beforeAuthority.receipts.length, 2);
    const exportedReceipt = beforeAuthority.receipts.find(item => item.requestId === requestId);
    assert.deepEqual(exportedReceipt, receipt.result,
      'The authority retains the complete original native short receipt.');
    assert.deepEqual(exportedReceipt, created);
    assert.equal(Object.hasOwn(receipt, 'request'), false);
    assert.equal(Object.hasOwn(exportedReceipt, 'requestCanonical'), false);
    assert.equal(Object.hasOwn(exportedReceipt, 'request'), false);
    assert.equal(Object.hasOwn(exportedReceipt, 'task'), false);
    assert.equal(JSON.stringify(exportedReceipt).includes(privateText), false);
    assert.equal(beforeAuthority.tasks.find(entry => entry.task.id === taskId).task.revision, 2);
    assert.equal(journalMode(), 'delete');
    assert.equal(fs.existsSync(profile.dbPath + '-wal'), false);
    assert.equal(fs.existsSync(profile.dbPath + '-shm'), false);
    const databaseBytes = fs.readFileSync(profile.dbPath);
    const beforeTree = snapshotSqliteTree(root);
    const unchanged = () => {
      // Capture physical target bytes before any post-call SQL observer.
      const actualBytes = fs.readFileSync(profile.dbPath);
      const actualTree = snapshotSqliteTree(root);
      const wal = fs.existsSync(profile.dbPath + '-wal'), shm = fs.existsSync(profile.dbPath + '-shm');
      assert.equal(journalMode(), 'delete',
        'The actual shift_requests_show call must not persist a change from DELETE to WAL.');
      assert.deepEqual(actualBytes, databaseBytes);
      assert.deepEqual(actualTree, beforeTree);
      assert.equal(wal, false);
      assert.equal(shm, false);
      assert.deepEqual(snapshotSqliteTree(root), beforeTree);
    };

    // No Store factory, SQL guard, receipt DTO or successful response is injected.
    // The first and only tools/call reaches the real default native reader unguarded.
    session = await connect(createReadOnlyServer({ projectPath: root, env: {} }));
    unchanged();
    const metadata = await session.call({ requestId });
    assert.deepEqual(metadata, {
      ok: true, schema: 'shift.request-metadata.v1', committed: true,
      projectId: profile.projectId, requestId, operation: 'create', committedAt,
      eventSeq: created.eventSeq, taskId, revision: 1,
    });
    assert.equal(JSON.stringify(metadata).includes(privateText), false);
    unchanged();
    assert.deepEqual(snapshotSqliteAuthority(profile.dbPath, profile.projectId), beforeAuthority);
    unchanged();
    await session.close();
    unchanged();
  });
