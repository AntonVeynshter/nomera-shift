import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { setImmediate as drain } from 'node:timers/promises';

const sdkStart = performance.now();
const [{ Client }, { InMemoryTransport }, { serveStdio }] = await Promise.all([
  import('@modelcontextprotocol/client'),
  import('@modelcontextprotocol/server'),
  import('@modelcontextprotocol/server/stdio'),
]);
const coldSdkMs = performance.now() - sdkStart;
const adapterStart = performance.now();
const [{ createReadOnlyServer, createCallerBoundServer },
  { initializeProject, taskStoreOptions }, { openStore },
  { detailWriter, formatBounded }] = await Promise.all([
  import('../src/mcp-server.mjs'), import('../src/profile-composition.mjs'),
  import('../src/store.mjs'), import('../src/format.mjs'),
]);
const coldAdapterMs = performance.now() - adapterStart;

const CLIENTS = 30, CALLS = 5000, MiB = 1024 * 1024;
const ACTOR = { sessionUuid: 'ad010013-1111-4111-8111-111111111111', name: 'M13 load reviewer' };
const protocolMaps = ['_responseHandlers', '_requestHandlerAbortControllers',
  '_progressHandlers', '_timeoutInfo'];
const jsonBytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('M13 load call or cleanup timed out.')), 30000);
    })]);
  } finally { clearTimeout(timer); }
}

function detailManifest(directory) {
  const rows = [];
  const visit = (dir, prefix = '') => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const relative = prefix + entry.name;
      if (entry.isDirectory()) visit(path.join(dir, entry.name), relative + '/');
      else {
        const bytes = fs.readFileSync(path.join(dir, entry.name));
        rows.push({ path: relative, bytes: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex') });
      }
    }
  };
  visit(directory);
  return rows.sort((a, b) => a.path.localeCompare(b.path));
}

function observeNativeResources(details, hasPendingCall) {
  const seen = new WeakSet(), databases = new Set(), descriptors = new Set();
  const counts = { databasesOpened: 0, databasesClosed: 0, peakDatabases: 0,
    detailOpened: 0, detailClosed: 0, peakDetailDescriptors: 0 };
  const exec = DatabaseSync.prototype.exec, prepare = DatabaseSync.prototype.prepare;
  const closeDb = DatabaseSync.prototype.close, open = fs.openSync, closeFd = fs.closeSync;
  const observeDatabase = connection => {
    if (!seen.has(connection)) {
      seen.add(connection); databases.add(connection); counts.databasesOpened += 1;
      counts.peakDatabases = Math.max(counts.peakDatabases, databases.size);
    }
  };
  // Plain forwarding hooks deliberately avoid mock call histories: retaining
  // every invocation would make the measurement itself grow with the workload.
  DatabaseSync.prototype.exec = function (...args) {
    observeDatabase(this); return exec.apply(this, args);
  };
  DatabaseSync.prototype.prepare = function (...args) {
    observeDatabase(this); return prepare.apply(this, args);
  };
  DatabaseSync.prototype.close = function (...args) {
    const result = closeDb.apply(this, args);
    if (databases.delete(this)) counts.databasesClosed += 1;
    return result;
  };
  fs.openSync = function (target, ...args) {
    const descriptor = open.call(this, target, ...args);
    if (hasPendingCall() && typeof target === 'string' &&
        path.resolve(target).startsWith(details + path.sep)) {
      descriptors.add(descriptor); counts.detailOpened += 1;
      counts.peakDetailDescriptors = Math.max(counts.peakDetailDescriptors, descriptors.size);
    }
    return descriptor;
  };
  fs.closeSync = function (descriptor, ...args) {
    const result = closeFd.call(this, descriptor, ...args);
    if (descriptors.delete(descriptor)) counts.detailClosed += 1;
    return result;
  };
  return { counts, databases, descriptors, restore() {
    DatabaseSync.prototype.exec = exec;
    DatabaseSync.prototype.prepare = prepare;
    DatabaseSync.prototype.close = closeDb;
    fs.openSync = open;
    fs.closeSync = closeFd;
  } };
}

async function connect(root, index, sessions, metrics) {
  const era = index % 2 ? 'modern' : 'legacy';
  const server = index % 4 < 2
    ? createReadOnlyServer({ projectPath: root, env: {} })
    : createCallerBoundServer({ projectPath: root, actor: ACTOR, env: {} });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'm13-load-' + index, version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const session = { index, era, server, client, wire, serverWire, channel: null,
    pending: new Map(), sent: 0, replied: 0, measured: 0, lastFrame: null, closed: false };
  sessions.push(session);
  const send = wire.send.bind(wire), reply = serverWire.send.bind(serverWire);
  wire.send = (...args) => {
    const frame = args[0];
    if (frame.method === 'tools/call') {
      session.pending.set(frame.id, true); session.sent += 1;
      metrics.peakWirePending = Math.max(metrics.peakWirePending,
        sessions.reduce((sum, item) => sum + item.pending.size, 0));
    }
    return send(...args);
  };
  serverWire.send = (...args) => {
    const frame = args[0];
    if (session.pending.delete(frame.id)) {
      session.replied += 1; session.lastFrame = frame;
      metrics.maxFrameBytes = Math.max(metrics.maxFrameBytes, jsonBytes(frame));
    }
    return reply(...args);
  };
  session.serving = await serveStdio(() => server, { transport: serverWire });
  session.close = async () => {
    if (session.closed) return;
    try { await bounded(client.close()); }
    finally {
      try { await bounded(session.serving.close()); }
      finally { await wire.close(); await serverWire.close(); }
    }
    session.closed = true; metrics.sessionsClosed += 1;
  };
  await bounded(client.connect(wire));
  assert.equal(client.getProtocolEra(), era);
  session.channel = server._transport;
  metrics.sessionsOpened += 1;
  return session;
}

function drainedResources(sessions, native) {
  let sdkPending = 0, channelsPending = 0, drainWaiters = 0, wirePending = 0;
  for (const session of sessions) {
    for (const protocol of [session.client, session.server]) {
      for (const field of protocolMaps) {
        assert.ok(protocol[field] instanceof Map, 'Pinned SDK must expose its real ' + field);
        sdkPending += protocol[field].size;
      }
    }
    assert.ok(session.channel?._pendingRequests instanceof Set);
    assert.ok(Array.isArray(session.channel?._drainWaiters));
    channelsPending += session.channel._pendingRequests.size;
    drainWaiters += session.channel._drainWaiters.length;
    wirePending += session.pending.size;
  }
  return { sdkPending, channelsPending, drainWaiters, wirePending,
    databases: native.databases.size, detailDescriptors: native.descriptors.size };
}

test('M13: 5000 real MCP calls across 30 clients retain no pending work, connections or details',
  { timeout: 300000 }, async t => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-mcp-load-')));
    const sessions = [], errors = [], samples = [];
    const metrics = { platform: process.platform, arch: process.arch, node: process.version,
      cpus: os.availableParallelism(), clients: CLIENTS, targetCalls: CALLS,
      datasetTasks: 2, coldSdkMs, coldAdapterMs, warmupCalls: 0, completedCalls: 0,
      callsByTool: { shift_tasks_list: 0, shift_tasks_show: 0, shift_details_show: 0 },
      sessionsOpened: 0, sessionsClosed: 0, peakWirePending: 0, maxFrameBytes: 0,
      peakSampledRss: 0, peakSampledHeapUsed: 0, errors, samples };
    let store, native, baselineDetails, beforeNative, durationStart, primaryError;
    const profile = initializeProject(root, { id: 'm13-load-fixture' });
    const details = path.join(profile.privateRoot, 'details');
    const captureMemory = label => {
      const memory = process.memoryUsage();
      metrics.peakSampledRss = Math.max(metrics.peakSampledRss, memory.rss);
      metrics.peakSampledHeapUsed = Math.max(metrics.peakSampledHeapUsed, memory.heapUsed);
      if (label) samples.push({ label, completedCalls: metrics.completedCalls,
        rss: memory.rss, heapUsed: memory.heapUsed, external: memory.external,
        resources: drainedResources(sessions, native) });
    };
    try {
      store = openStore({ ...taskStoreOptions(profile), initialize: true });
      store.createTask({ id: 'small-task', title: 'Small MCP load control',
        acceptance: 'Only isolated MCP fixture data.' }, { actor: ACTOR, requestId: randomUUID() });
      store.createTask({ id: 'wide-task',
        title: 'MCP repeated result Ø😀 "quoted" '.repeat(100),
        acceptance: 'Repeated reads preserve original fixture data.' },
      { actor: ACTOR, requestId: randomUUID() });
      // The detail payload is an explicit current fixture read, not an expanded receipt.
      const currentTask = store.getTask('wide-task');
      const rendered = JSON.parse(formatBounded(currentTask, {
        actorId: ACTOR.sessionUuid, writeDetail: detailWriter(profile),
      }));
      assert.match(rendered.detail, /^details:[0-9a-f-]{36}$/);
      const detailBytes = fs.readFileSync(path.join(details, rendered.detail.slice(8) + '.json'));
      assert.ok(detailBytes.length > 2048);
      store.close(); store = null;
      const databaseBefore = fs.readFileSync(profile.dbPath);
      native = observeNativeResources(details, () => sessions.some(session => session.pending.size > 0));

      const call = async (session, kind, measured) => {
        const names = ['shift_tasks_list', 'shift_tasks_show', 'shift_details_show'];
        const args = [{ limit: 2 }, { taskId: 'wide-task' }, { detail: rendered.detail, offset: 0 }];
        session.lastFrame = null;
        const result = await bounded(session.client.callTool({ name: names[kind], arguments: args[kind] }));
        const frame = session.lastFrame;
        assert.ok(frame, 'Count the real SDK reply, not dispatch acknowledgement.');
        assert.equal(frame.error, undefined);
        assert.ok(jsonBytes(frame) <= 2048, 'The full actual reply stays within its framing cap.');
        assert.equal(result.isError, undefined);
        assert.equal(result.content.length, 1);
        assert.equal(result.content[0].type, 'text');
        const value = JSON.parse(result.content[0].text);
        assert.equal(value.ok, true, JSON.stringify(value));
        if (kind === 0) { assert.equal(value.total, 2); assert.equal(value.tasks.length, 2); }
        if (kind === 1) {
          assert.equal(value.schema, 'shift.task-metadata.v1');
          assert.equal(value.id, 'wide-task');
        }
        if (kind === 2) {
          assert.equal(value.detail, rendered.detail);
          assert.equal(value.offset, 0);
          const actual = Buffer.from(value.chunk, 'utf8');
          assert.deepEqual(actual, detailBytes.subarray(0, actual.length));
          assert.ok(actual.length > 0);
        }
        session.lastFrame = null;
        if (measured) {
          session.measured += 1; metrics.completedCalls += 1; metrics.callsByTool[names[kind]] += 1;
        } else metrics.warmupCalls += 1;
      };

      for (let index = 0; index < CLIENTS; index += 1) {
        await connect(root, index, sessions, metrics);
      }
      for (let kind = 0; kind < 3; kind += 1) {
        const warm = await Promise.allSettled(sessions.map(session => call(session, kind, false)));
        for (let index = 0; index < warm.length; index += 1) {
          if (warm[index].status === 'rejected') errors.push({ stage: 'warmup', kind, client: index,
            message: String(warm[index].reason?.stack ?? warm[index].reason) });
        }
        assert.equal(errors.length, 0, 'Retain warmup failures and drain every admitted request.');
      }
      await drain();
      baselineDetails = detailManifest(details);
      beforeNative = { ...native.counts };
      captureMemory('ready');
      const emptyResources = { sdkPending: 0, channelsPending: 0, drainWaiters: 0,
        wirePending: 0, databases: 0, detailDescriptors: 0 };
      assert.deepEqual(drainedResources(sessions, native), emptyResources);
      durationStart = performance.now();
      for (let offset = 0; offset < CALLS; offset += CLIENTS) {
        const batch = Math.floor(offset / CLIENTS);
        const count = Math.min(CLIENTS, CALLS - offset);
        const result = await Promise.allSettled(sessions.slice(0, count).map((session, index) =>
          call(session, (offset + index + batch) % 3, true)));
        for (let index = 0; index < result.length; index += 1) {
          if (result[index].status === 'rejected') errors.push({
            call: offset + index, client: index,
            name: result[index].reason?.name, code: result[index].reason?.code,
            message: String(result[index].reason?.stack ?? result[index].reason),
          });
        }
        await drain();
        captureMemory((batch + 1) % 20 === 0 || offset + count === CALLS
          ? 'drained-' + (offset + count) : null);
        assert.equal(errors.length, 0, 'Keep every error/timeout from the first failing batch.');
        assert.deepEqual(drainedResources(sessions, native), emptyResources,
          'Each drained batch returns real SDK, native connection and descriptor counts to zero.');
        assert.deepEqual(detailManifest(details), baselineDetails,
          'Repeated identical calls do not accumulate detail files or change their contents.');
      }
      metrics.durationMs = performance.now() - durationStart;
      assert.equal(metrics.completedCalls, CALLS);
      assert.equal(metrics.warmupCalls, CLIENTS * 3);
      assert.deepEqual(sessions.map(session => session.measured),
        Array.from({ length: CLIENTS }, (_, index) => index < 20 ? 167 : 166));
      assert.ok(sessions.every(session => session.sent === session.replied));
      assert.deepEqual(fs.readFileSync(profile.dbPath), databaseBefore,
        'The workload preserves the real SQLite authority bytes.');
      metrics.detailFiles = baselineDetails.length;
      metrics.detailBytes = baselineDetails.reduce((sum, item) => sum + item.bytes, 0);
      metrics.native = Object.fromEntries(Object.entries(native.counts).map(([key, value]) =>
        [key, key.startsWith('peak') ? value : value - beforeNative[key]]));
      assert.ok(metrics.native.databasesOpened > 0);
      assert.equal(metrics.native.databasesOpened, metrics.native.databasesClosed);
      assert.ok(metrics.native.detailOpened > 0);
      assert.equal(metrics.native.detailOpened, metrics.native.detailClosed);
      assert.ok(metrics.peakWirePending <= CLIENTS);
      assert.ok(samples.every(sample => sample.rss <= 512 * MiB),
        'S00 steady control-process RSS remains at most 512 MiB.');
      metrics.processPeakRss = process.resourceUsage().maxRSS * 1024;
      assert.ok(Math.max(metrics.peakSampledRss, metrics.processPeakRss) <= 1024 * MiB,
        'S00 peak control-process RSS remains at most 1 GiB.');
    } catch (error) {
      primaryError = error;
      throw error;
    } finally {
      if (durationStart !== undefined && metrics.durationMs === undefined) {
        metrics.durationMs = performance.now() - durationStart;
      }
      const cleanupErrors = [];
      for (const session of sessions.reverse()) {
        try {
          if (session.close) await session.close();
          else { await session.client.close(); await session.server.close();
            await session.wire.close(); await session.serverWire.close(); }
        } catch (error) { cleanupErrors.push(String(error.stack ?? error)); }
      }
      if (native) {
        try { await drain(); captureMemory('closed'); }
        catch (error) { cleanupErrors.push(String(error.stack ?? error)); }
        metrics.nativeFinal = { ...native.counts, databases: native.databases.size,
          detailDescriptors: native.descriptors.size };
        native.restore();
      }
      try { store?.close(); } catch (error) { cleanupErrors.push(String(error.stack ?? error)); }
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
      catch (error) { cleanupErrors.push(String(error.stack ?? error)); }
      metrics.cleanupErrors = cleanupErrors;
      t.diagnostic('M13_LOAD ' + JSON.stringify(metrics));
      if (!primaryError) {
        assert.equal(metrics.sessionsOpened, CLIENTS);
        assert.equal(metrics.sessionsClosed, CLIENTS);
        assert.equal(cleanupErrors.length, 0);
        assert.equal(metrics.nativeFinal.databases, 0);
        assert.equal(metrics.nativeFinal.detailDescriptors, 0);
      }
    }
  });
