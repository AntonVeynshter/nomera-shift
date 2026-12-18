import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCallerBoundServer } from '../src/mcp-server.mjs';
import { createUsageImport, usageImportFailureValue } from '../src/usage-import.mjs';
import { readUsage } from '../src/usage-ledger.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

const ACTOR = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'usage-import-context-caller' };
const MAX_ID = '"\\'.repeat(127) + 'ab';
assert.equal(Buffer.byteLength(JSON.stringify(MAX_ID), 'utf8'), 512);
const hash = value => createHash('sha256').update(value).digest('hex');
const frameBytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Usage import MCP context fixture timed out.')), 15000);
    })]);
  } finally { clearTimeout(timer); }
}

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-usage-import-mcp-context-')));
  const privateRoot = path.join(root, '.nomera-shift'), profileFile = path.join(privateRoot, 'profile.json');
  fs.mkdirSync(privateRoot); fs.mkdirSync(path.join(root, 'data'));
  fs.writeFileSync(profileFile, JSON.stringify({
    schemaVersion: 1, projectId: 'usage-import-context',
    storage: { adapter: 'sqlite', file: 'tasks.sqlite' }, artifactRoots: ['.'],
    policy: { allowWaitRelease: false },
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    usage: { schemaVersion: 1, allowedRoots: ['data'], sources: [
      { id: 'sdk', adapter: 'openai-api', path: 'data/source.json', scopeId: 'fixture-account',
        context: { taskId: 'task-one', agentId: 'agent-one' } },
    ] },
  }));
  const source = path.join(root, 'data', 'source.json');
  const bytes = Buffer.from(JSON.stringify({
    id: 'resp-one', model: 'test-model', created_at: 1796551200,
    usage: { input_tokens: '9007199254740993', output_tokens: '20' },
  }));
  fs.writeFileSync(source, bytes);
  const f = { root, privateRoot, source, bytes, sessions: [], elapsed: 0, factories: 0, entries: 0, stores: 0,
    ledger: path.join(privateRoot, 'usage', 'ledger.sqlite'),
    immutable: [profileFile, source].map(file => [file, hash(fs.readFileSync(file))]) };
  f.context = createExecutionContext({ deadlineMs: 1000 }, { now: () => f.elapsed });
  t.after(async () => {
    const failures = [];
    for (const close of f.sessions.reverse()) try { await close(); } catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Owned usage import MCP cleanup failed; retain fixture.');
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  return f;
}

async function connect(f, era) {
  const server = createCallerBoundServer({
    projectPath: f.root, actor: ACTOR, env: { NOMERA_SHIFT_SESSION_ID: 'not-a-session-uuid' },
    createOperationContext() { f.factories++; return f.context; },
    taskStore() { f.stores++; throw new Error('Usage import must not open the task command Store.'); },
    usageImporter(profile, input, runtime) {
      f.entries++; f.profile = profile;
      assert.equal(profile.root, f.root); assert.equal(profile.projectId, 'usage-import-context');
      assert.deepEqual(input, { sourceId: 'sdk' });
      assert.equal(runtime.actorId, ACTOR.sessionUuid);
      assert.strictEqual(runtime.operationContext, f.context, 'The original request object reaches the real import service.');
      assert.equal(typeof runtime.outputFits, 'function');
      try { return createUsageImport(profile, input, runtime); }
      catch (error) {
        f.nativeError = error;
        f.nativeReceipt = usageImportFailureValue(error);
        throw error;
      }
    },
  });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], sent = [], ids = new Map();
  let nextWireId;
  const sendReply = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return sendReply(...args); };
  // Translate only SDK correlation IDs. The server sees the real maximum-size
  // ID; its full native service result and actual transport frame stay intact.
  const observed = new Proxy(wire, {
    set(target, property, value) {
      if (property === 'onmessage') target.onmessage = (message, ...rest) => {
        if (ids.has(message.id)) {
          const original = ids.get(message.id); ids.delete(message.id);
          return value?.({ ...message, id: original }, ...rest);
        }
        return value?.(message, ...rest);
      };
      else Reflect.set(target, property, value, target);
      return true;
    },
    get(target, property) {
      if (property === 'send') return (message, ...rest) => {
        let request = message;
        if (message.method === 'tools/call' && nextWireId !== undefined) {
          assert.equal(ids.has(nextWireId), false);
          ids.set(nextWireId, message.id);
          request = { ...message, id: nextWireId }; nextWireId = undefined;
        }
        sent.push(structuredClone(request));
        return target.send(request, ...rest);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const client = new Client({ name: 'usage-import-context-fixture', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => server, { transport: serverWire });
  let closing;
  f.sessions.push(() => closing ??= (async () => {
    try { await bounded(client.close()); }
    finally {
      try { await bounded(serving.close()); }
      finally { await wire.close(); await serverWire.close(); }
    }
  })());
  await bounded(client.connect(observed));
  assert.equal(client.getProtocolEra(), era); assert.equal(f.factories, 0);
  return async () => {
    const before = frames.length, requests = sent.length;
    nextWireId = MAX_ID;
    const normalized = await bounded(client.callTool({ name: 'shift_usage_import', arguments: { sourceId: 'sdk' } }));
    const calls = sent.slice(requests).filter(value => value.method === 'tools/call');
    assert.equal(calls.length, 1); assert.equal(calls[0].id, MAX_ID);
    const replies = frames.slice(before).filter(value => value.id === MAX_ID && value.result?.content);
    assert.equal(replies.length, 1); assert.equal(ids.size, 0);
    const frame = replies[0];
    assert.equal(frame.error, undefined); assert.ok(frameBytes(frame) <= 2048, 'The actual escaped ID, SDK metadata and newline fit.');
    assert.equal(frame.result.content.length, 1);
    assert.deepEqual(Object.keys(frame.result.content[0]).sort(), ['text', 'type']);
    assert.equal(frame.result.content[0].type, 'text');
    assert.equal(Object.hasOwn(frame.result, 'structuredContent'), false);
    assert.deepEqual(normalized.content, frame.result.content);
    assert.equal(normalized.isError, true);
    return { frame, value: JSON.parse(frame.result.content[0].text) };
  };
}

// No native completion is mocked. The real SQLite transaction commits, then
// its real close succeeds before acknowledgement loss and original-clock expiry.
function lostCloseAcknowledgement(f) {
  const names = ['openSync', 'readSync', 'closeSync', 'readFileSync', 'writeFileSync', 'writeSync',
    'mkdirSync', 'readdirSync', 'lstatSync', 'statSync', 'fstatSync', 'existsSync', 'fsyncSync', 'chmodSync'];
  const originalFs = Object.fromEntries(names.map(name => [name, fs[name]]));
  const originalDb = { exec: DatabaseSync.prototype.exec, prepare: DatabaseSync.prototype.prepare,
    close: DatabaseSync.prototype.close };
  const descriptors = new Map(), openDbs = new Set(), committed = new Set();
  const trace = { begins: 0, commits: 0, closes: 0, records: 0, sourceOpens: 0, sourceCloses: 0, late: [] };
  const own = value => typeof value === 'string' && (value === f.root || value.startsWith(f.root + path.sep));
  const late = (name, value) => { if (f.elapsed === 1000) trace.late.push([name, value]); };
  for (const name of names) fs[name] = function (...args) {
    const file = typeof args[0] === 'number' ? descriptors.get(args[0]) : args[0];
    if (name !== 'closeSync' && own(file)) late(name, file);
    const result = Reflect.apply(originalFs[name], fs, args);
    if (name === 'openSync' && own(args[0])) {
      descriptors.set(result, args[0]);
      if (args[0] === f.source) trace.sourceOpens++;
    }
    if (name === 'closeSync') {
      descriptors.delete(args[0]);
      if (file === f.source) trace.sourceCloses++;
    }
    return result;
  };
  DatabaseSync.prototype.exec = function (sql, ...args) {
    openDbs.add(this); late('sqlite.exec', sql);
    const result = Reflect.apply(originalDb.exec, this, [sql, ...args]);
    if (sql === 'BEGIN IMMEDIATE') trace.begins++;
    if (sql === 'COMMIT') { trace.commits++; committed.add(this); }
    return result;
  };
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    openDbs.add(this); late('sqlite.prepare', sql);
    const statement = Reflect.apply(originalDb.prepare, this, [sql, ...args]);
    return new Proxy(statement, {
      get(target, property) {
        const member = Reflect.get(target, property, target);
        if (['get', 'all', 'run'].includes(property)) return (...parameters) => {
          late('sqlite.' + property, sql);
          const result = Reflect.apply(member, target, parameters);
          if (property === 'run' && sql.startsWith('INSERT INTO records(')) trace.records++;
          return result;
        };
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
  };
  DatabaseSync.prototype.close = function (...args) {
    const tracked = openDbs.has(this);
    const result = Reflect.apply(originalDb.close, this, args);
    openDbs.delete(this);
    if (tracked) trace.closes++;
    if (tracked && committed.has(this)) {
      f.elapsed = 1000;
      throw Object.assign(new Error('Injected EIO after actual SQLite close.'), { code: 'EIO' });
    }
    return result;
  };
  trace.restore = () => {
    for (const name of names) fs[name] = originalFs[name];
    DatabaseSync.prototype.exec = originalDb.exec;
    DatabaseSync.prototype.prepare = originalDb.prepare;
    DatabaseSync.prototype.close = originalDb.close;
    for (const fd of descriptors.keys()) try { originalFs.closeSync(fd); } catch { /* Preserve assertion outcome. */ }
    for (const db of openDbs) try { Reflect.apply(originalDb.close, db, []); } catch { /* Preserve assertion outcome. */ }
  };
  return trace;
}

for (const era of ['legacy', 'modern']) {
  test(era + ' usage import MCP preserves a real committed result after close acknowledgement loss and expiry', { timeout: 60000 }, async t => {
    const f = fixture(t), call = await connect(f, era), trace = lostCloseAcknowledgement(f);
    let response;
    try { response = await call(); } finally { trace.restore(); }
    assert.equal(f.factories, 1); assert.equal(f.entries, 1); assert.equal(f.stores, 0);
    assert.equal(f.context.remainingMs(), 0);
    assert.equal(trace.begins, 1); assert.equal(trace.commits, 1); assert.equal(trace.records, 1); assert.equal(trace.closes, 1);
    assert.equal(trace.sourceOpens, 1); assert.equal(trace.sourceCloses, 1);
    assert.deepEqual(trace.late, [], 'No new profile, ledger, source or detail I/O follows expiry.');
    assert.equal(f.nativeError?.code, 'USAGE_IMPORT_CLOSE_FAILED'); assert.ok(f.nativeReceipt);
    assert.equal(response.frame.result.isError, true);
    assert.deepEqual(response.value, f.nativeReceipt, 'MCP preserves the complete actual native failure receipt.');
    const details = response.value.error.details, result = details.result;
    assert.deepEqual(Object.keys(details).sort(), ['causeCode', 'closed', 'committed', 'result', 'retryOperation']);
    assert.equal(details.committed, true); assert.equal(details.closed, false);
    assert.equal(details.causeCode, 'EIO'); assert.equal(details.retryOperation, false);
    assert.deepEqual(Object.keys(result).sort(), ['ok', 'sourceId', 'status', 'inserted', 'updated', 'duplicates',
      'conflicts', 'parsedBytes', 'observedSourceBytes', 'coverage', 'checkpoint', 'collectedBy'].sort());
    assert.equal(result.ok, true); assert.equal(result.sourceId, 'sdk'); assert.equal(result.collectedBy, ACTOR.sessionUuid);
    assert.equal(result.inserted, 1);
    for (const key of ['updated', 'duplicates', 'conflicts']) assert.equal(result[key], 0);
    assert.equal(result.parsedBytes, f.bytes.length); assert.equal(result.observedSourceBytes, f.bytes.length);
    assert.deepEqual(result.checkpoint, { offset: f.bytes.length, sha256: hash(f.bytes) });
    const durable = readUsage(f.profile);
    assert.equal(durable.totalRecords, 1); assert.equal(durable.records.length, 1);
    assert.equal(durable.records[0].metrics.inputTokens.value, '9007199254740993');
    assert.equal(durable.records[0].agentId, 'agent-one', 'Collection identity preserves original source attribution.');
    assert.deepEqual(durable.sources[0].checkpoint, result.checkpoint);
    assert.deepEqual(durable.sources[0].coverage, result.coverage);
    assert.equal(result.status, result.coverage.complete ? 'imported' : 'partial');
    for (const [file, before] of f.immutable) assert.equal(hash(fs.readFileSync(file)), before);
    assert.deepEqual(fs.readdirSync(f.privateRoot).sort(), ['profile.json', 'usage']);
    assert.equal(fs.existsSync(path.join(f.privateRoot, 'tasks.sqlite')), false);
    assert.equal(JSON.stringify(response.frame).includes(path.basename(f.root)), false);
    t.diagnostic('Actual committed close-error frame with encoded 512-byte ID: ' + frameBytes(response.frame) + ' bytes.');
  });
}
