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
import { snapshotSqliteAuthority, snapshotSqliteTree, withSqliteReadOnlySQL } from './support/sqlite-readonly.mjs';

const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'History readonly fixture' };
const SERVER_INFO = { name: 'nomera-shift-mcp', version: VERSION };
const frameBytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Owned history readonly fixture operation timed out.')), 15000);
    })]);
  } finally { clearTimeout(timer); }
}

// Same installed Client/InMemoryTransport/serveStdio pattern as the existing
// history qualification. This normal-suite case imports no other test module.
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
  const client = new Client({ name: 'history-readonly-consumer', version: '1' }, {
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
    const call = async args => {
      const startIncoming = incoming.length, startOutgoing = outgoing.length;
      const value = await bounded(client.callTool({ name: 'shift_history', arguments: args }));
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
      assert.equal(Object.hasOwn(payload, 'committed'), false);
      return payload;
    };
    return { call, close };
  } catch (error) { await close(); throw error; }
}

test('MCP history preserves a closed DELETE authority through a real page and empty continuation',
  { timeout: 45000, concurrency: false }, async t => {
    const parent = fs.realpathSync.native(os.tmpdir());
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-history-readonly-')));
    assert.equal(fs.realpathSync.native(path.dirname(root)), parent);
    let session;
    t.after(async () => {
      const failures = [];
      try { if (session) await session.close(); } catch (error) { failures.push(error); }
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
      catch (error) { failures.push(error); }
      if (failures.length) throw new AggregateError(failures, 'Owned history readonly cleanup failed.');
    });

    const profile = initializeProject(root, { id: 'history-readonly-fixture' });
    const taskId = 'history-readonly-task', requestId = 'history-readonly-create';
    const seed = openStore({ ...taskStoreOptions(profile), initialize: true });
    let created, nativeEvents;
    try {
      created = seed.createTask({
        id: taskId, title: 'Owned cold history', acceptance: 'Retain the actual committed event and receipt.',
      }, { actor: ACTOR, requestId });
      nativeEvents = seed.events({ taskId, limit: 1000 }).items;
      assert.equal(nativeEvents.length, 1);
      assert.equal(nativeEvents[0].seq, created.eventSeq);
      assert.equal(nativeEvents[0].details.requestId, requestId);
    } finally { seed.close(); }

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
    assert.equal(journalMode(), 'delete');
    assert.equal(fs.existsSync(profile.dbPath + '-wal'), false);
    assert.equal(fs.existsSync(profile.dbPath + '-shm'), false);
    const beforeAuthority = snapshotSqliteAuthority(profile.dbPath, profile.projectId);
    assert.deepEqual(beforeAuthority.events, nativeEvents);
    assert.equal(beforeAuthority.receipts.length, 1);
    assert.equal(beforeAuthority.receipts[0].requestId, requestId);
    const databaseBytes = fs.readFileSync(profile.dbPath);
    const beforeTree = snapshotSqliteTree(root);
    const unchanged = () => {
      // Capture the closed target's files before any post-call SQL observer.
      const actualBytes = fs.readFileSync(profile.dbPath);
      const actualTree = snapshotSqliteTree(root);
      const wal = fs.existsSync(profile.dbPath + '-wal'), shm = fs.existsSync(profile.dbPath + '-shm');
      assert.equal(journalMode(), 'delete',
        'The actual shift_history call must not persist a change from DELETE to WAL.');
      assert.deepEqual(actualBytes, databaseBytes);
      assert.deepEqual(actualTree, beforeTree);
      assert.equal(wal, false);
      assert.equal(shm, false);
      assert.deepEqual(snapshotSqliteTree(root), beforeTree);
    };

    // No Store factory, producer, SQL result or successful response is injected.
    session = await connect(createReadOnlyServer({ projectPath: root, env: {} }));
    unchanged();
    const event = nativeEvents[0];
    const row = {
      seq: event.seq, taskId: event.taskId, action: event.action, at: event.at,
      requestId: event.details.requestId, beforeRevision: event.beforeRevision,
      afterRevision: event.afterRevision,
    };
    // The first call is unguarded so a baseline journal-mode write is observed.
    const page = await session.call({ taskId, afterSeq: 0, limit: 1 });
    assert.deepEqual(page, {
      ok: true, schema: 'shift.history-metadata.v1', projectId: profile.projectId,
      taskId, afterSeq: 0, items: [row], nextSeq: event.seq, hasMore: false,
    });
    unchanged();
    const empty = await withSqliteReadOnlySQL(() => session.call({
      taskId, afterSeq: page.nextSeq, limit: 1,
    }));
    assert.deepEqual(empty, {
      ok: true, schema: 'shift.history-metadata.v1', projectId: profile.projectId,
      taskId, afterSeq: event.seq, items: [], nextSeq: event.seq, hasMore: false,
    });
    unchanged();
    assert.deepEqual(snapshotSqliteAuthority(profile.dbPath, profile.projectId), beforeAuthority);
    unchanged();
    await session.close();
    unchanged();
  });
