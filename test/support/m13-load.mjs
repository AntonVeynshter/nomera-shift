import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { setImmediate as turn } from 'node:timers/promises';

const serverEntry = fileURLToPath(new URL('./m13-load-server.mjs', import.meta.url));
const sdkFields = ['_responseHandlers', '_timeoutInfo', '_progressHandlers',
  '_requestHandlerAbortControllers', '_pendingDebouncedNotifications'];
const size = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const hash = value => createHash('sha256').update(value).digest('hex');
const errorValue = error => ({ name: error?.name, code: error?.code,
  message: error?.message ?? String(error), stack: error?.stack });

// Read-only observations of pinned SDK 2.4.0 Protocol fields, not a public API.
// No method/handler/map is replaced; the wire correlation map below is separate.
export function sdkSnapshot(instance) {
  const result = {};
  for (const field of sdkFields) {
    const value = instance[field];
    assert.ok(value instanceof Map || value instanceof Set, 'SDK 2.4.0 field unavailable: ' + field);
    result[field] = value.size;
  }
  return result;
}
function zeroPending(instance) {
  const values = sdkSnapshot(instance);
  assert.ok(Object.values(values).every(value => value === 0), JSON.stringify(values));
  return values;
}
function detailsSnapshot(directory) {
  let files = 0, bytes = 0, digest = 0n;
  if (!fs.existsSync(directory)) return { files, bytes, digest: '0' };
  const iterator = fs.opendirSync(directory);
  try {
    let entry;
    while ((entry = iterator.readSync())) {
      assert.ok(entry.isFile(), 'Unexpected nested detail fixture object: ' + entry.name);
      const file = path.join(directory, entry.name), current = fs.readFileSync(file);
      files++; bytes += current.length;
      digest ^= BigInt('0x' + hash(Buffer.concat([Buffer.from(entry.name + '\0'), current])));
    }
  } finally { iterator.closeSync(); }
  return { files, bytes, digest: digest.toString(16) };
}
async function bounded(promise, label, milliseconds = 30000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error(label + ' timed out'),
        { code: 'LOAD_OBSERVER_TIMEOUT' })), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}
function actorFor(slot) {
  return { sessionUuid: '10000000-0000-4000-8000-' + String(slot + 1).padStart(12, '0'),
    name: 'M13 load logical client ' + slot };
}

// The mandatory test calls this with 5000/30. A separately labelled tiny smoke
// may use smaller values to check transport/telemetry, never as qualification.
export async function runMcpLoad({ applicationCalls, logicalClients, concurrency,
  completeReads = 2 * logicalClients, evidenceDirectory, label }) {
  assert.ok(Number.isSafeInteger(applicationCalls) && applicationCalls >= logicalClients * 8);
  assert.ok(Number.isSafeInteger(logicalClients) && logicalClients > 0);
  assert.ok(Number.isSafeInteger(concurrency) && concurrency > 0 && concurrency <= logicalClients);
  assert.ok(Number.isSafeInteger(completeReads) && completeReads >= 2 * logicalClients);
  fs.mkdirSync(evidenceDirectory, { recursive: true });
  const logFile = path.join(evidenceDirectory, 'observations.jsonl');
  const log = fs.openSync(logFile, 'wx');
  const emit = value => fs.writeFileSync(log, JSON.stringify({ utc: new Date().toISOString(), ...value }) + '\n');
  const summary = {
    label, requested: { applicationCalls, logicalClients, concurrency, completeReads },
    node: process.version, platform: process.platform, arch: process.arch,
    logicalClientsStarted: 0, childExits: 0, activeConnections: 0, peakConnections: 0,
    application: { attempted: 0, sent: 0, responses: 0, success: 0, expectedRefusals: 0, committedCreates: 0, replays: 0 },
    pages: { sent: 0, responses: 0, completeReads: 0 },
    control: { sent: 0, responses: 0, byMethod: {} },
    discovery: { sent: 0, responses: 0, closed: 0 }, discoveryProbes: [],
    notifications: 0, unexpected: 0, observerTimeouts: 0, sdkTimeouts: 0, transportErrors: 0, cleanupFailures: 0,
    maxFrameBytes: { application: 0, page: 0, control: 0 }, maxInputBytes: 0,
    clientSdkPeaks: Object.fromEntries(sdkFields.map(field => [field, 0])),
    observerWirePendingPeak: 0, clientRecorderSampledMemoryPeak: { rss: 0, heapUsed: 0, external: 0 },
    sampledPrimaryServerRssSumPeak: 0, cold: [], checkpoints: 0, children: [],
    latency: { count: 0, sumMs: 0, maxMs: 0 },
    limitations: [
      'Thirty logical clients need not be simultaneous; actual peak connections and fixed waves are reported.',
      'SDK underscore maps are pinned 2.4.0 observations, not a public metrics API; the serveStdio lexical entry queue is not directly measured.',
      'Server memory/counters are sampled and endpoint observations, not continuous physical peak or a heap leak proof. Lifetime peak uses fixture entry/exit timestamps, not kernel spawn timestamps.',
      'Client/recorder RSS and heap are combined in the parent; no artificial byte threshold or forced GC is applied.',
      'Cold provider graph import follows the separately timed cold SDK import; no optional game/native provider is invoked.',
    ],
  };
  let root, profile, store, active = [];
  const ownedChildren = [], ownedProbes = new Map();
  let setup;
  const recordFailure = (kind, error, context = {}) => {
    summary.unexpected++;
    if (error?.code === 'LOAD_OBSERVER_TIMEOUT') summary.observerTimeouts++;
    if (error?.code === 'REQUEST_TIMEOUT') summary.sdkTimeouts++;
    emit({ kind, ...context, error: errorValue(error) });
  };
  const sampleParent = () => {
    const memory = process.memoryUsage();
    for (const key of Object.keys(summary.clientRecorderSampledMemoryPeak))
      summary.clientRecorderSampledMemoryPeak[key] = Math.max(summary.clientRecorderSampledMemoryPeak[key], memory[key]);
    return memory;
  };
  const captureSdk = client => {
    const current = sdkSnapshot(client);
    for (const field of sdkFields) summary.clientSdkPeaks[field] = Math.max(summary.clientSdkPeaks[field], current[field]);
    return current;
  };
  async function closeSession(session) {
    if (session.closed) return;
    session.closed = true;
    try { await bounded(session.client.close(), 'Client close', 10000); }
    catch (error) { summary.cleanupFailures++; recordFailure('client-close-failure', error, { slot: session.slot }); }
    try {
      await bounded(session.exit, 'Actual owned child exit and stdio close', 10000);
      assert.deepEqual(session.ownership.exit, { code: 0, signal: null });
      assert.deepEqual(session.ownership.close, { code: 0, signal: null });
      assert.equal(session.child.exitCode, 0, 'Owned server exit status');
      assert.equal(session.child.signalCode, null, 'Owned server must close normally');
      zeroPending(session.client);
      assert.equal(session.wirePending.size, 0, 'Observer correlation returns to zero');
      const final = JSON.parse(fs.readFileSync(session.metricsFile, 'utf8'));
      assert.equal(final.phase, 'closed');
      assert.equal(final.errors, 0);
      assert.equal(final.wire.pending, 0);
      assert.ok(Object.values(final.sdk).every(value => value === 0), 'Server SDK pending maps clear on close');
      summary.children.push({ slot: session.slot, pid: session.child.pid,
        exitCode: session.child.exitCode, signalCode: session.child.signalCode,
        metricsFile: path.basename(session.metricsFile),
        exit: session.ownership.exit, close: session.ownership.close,
        cold: final.cold, finalMemory: final.memory, sampledPeaks: final.peaks,
        factoryCalls: final.factoryCalls, serverClosedObservations: final.serverClosedObservations });
      emit({ kind: 'child-closed', slot: session.slot, final });
    } catch (error) {
      summary.cleanupFailures++; recordFailure('child-cleanup-failure', error, { slot: session.slot });
      if (session.child && !session.exitObserved) {
        session.child.kill('SIGKILL'); // Only this fixture's retained ChildProcess.
        try { await bounded(session.exit, 'Owned child after cleanup kill', 5000); }
        catch (last) { recordFailure('owned-child-still-unconfirmed', last, { slot: session.slot }); }
      }
    } finally {
      if (session.exitObserved) summary.childExits++;
      summary.activeConnections--;
      fs.closeSync(session.stderrFd);
    }
  }
  try {
    const sdkAt = performance.now();
    const [{ Client }, { StdioClientTransport }] = await Promise.all([
      import('@modelcontextprotocol/client'), import('@modelcontextprotocol/client/stdio'),
    ]);
    summary.clientSdkImportMs = performance.now() - sdkAt;

    // SDK 2.4.0 deliberately probes subclasses in place. No method is overridden.
    // This makes each real discovery process directly owned and normally closable;
    // a validated, actually received prior then opens the separate primary session.
    class OwnedDiscoveryTransport extends StdioClientTransport {}
    async function discoverModern(slot, serverParams) {
      const transport = new OwnedDiscoveryTransport(serverParams);
      const client = new Client({ name: 'm13-load-' + slot, version: '1' },
        { capabilities: {}, versionNegotiation: { mode: { pin: '2026-07-28' } } });
      const stderrFd = fs.openSync(path.join(evidenceDirectory, 'server-' + slot + '.probe.stderr'), 'wx');
      const pending = new Map(), wire = { requests: 0, responses: 0 };
      let child, ownership, exited, closed, exitReceipt, closeReceipt, prior, failure;
      transport.stderr?.on('data', chunk => fs.writeFileSync(stderrFd, chunk));
      const captureChild = () => {
        if (child || !transport._process) return;
        child = transport._process;
        assert.ok(Number.isSafeInteger(child.pid) && child.pid > 0, 'Actual discovery child PID');
        ownership = { slot, pid: child.pid, child, primary: false,
          metricsFile: serverParams.args[4] + '.' + child.pid + '.json' };
        ownedChildren.push(ownership);
        ownedProbes.set(slot, { slot, pid: child.pid, metricsFile: ownership.metricsFile });
        exited = new Promise(resolve => child.once('exit', (code, signal) => {
          exitReceipt = { code, signal }; ownership.exit = exitReceipt;
          emit({ kind: 'discovery-child-exit', slot, pid: child.pid, ...exitReceipt });
          resolve(exitReceipt);
        }));
        closed = new Promise(resolve => child.once('close', (code, signal) => {
          closeReceipt = { code, signal }; ownership.close = closeReceipt;
          emit({ kind: 'discovery-stdio-closed', slot, pid: child.pid, ...closeReceipt });
          resolve(closeReceipt);
        }));
      };
      const observed = new Proxy(transport, {
        set(target, property, value) {
          if (property === 'onmessage' && typeof value === 'function') {
            target.onmessage = (message, ...rest) => {
              if (message.id !== undefined) {
                assert.ok(pending.has(message.id), 'Actual discovery response correlation');
                pending.delete(message.id); wire.responses++; summary.discovery.responses++;
                const bytes = size(message);
                assert.ok(bytes <= 65536, 'Complete discovery response including LF');
                summary.maxFrameBytes.control = Math.max(summary.maxFrameBytes.control, bytes);
                emit({ kind: 'discovery-response', slot, pid: child?.pid, frame: message });
              }
              return value(message, ...rest);
            };
          } else Reflect.set(target, property, value, target);
          return true;
        },
        get(target, property) {
          if (property === 'start') return async (...args) => {
            const starting = target.start(...args); captureChild();
            await starting; captureChild();
          };
          if (property === 'send') return (message, ...rest) => {
            const bytes = size(message);
            assert.ok(bytes <= 65536, 'Complete discovery request including LF');
            assert.equal(message.method, 'server/discover');
            assert.notEqual(message.id, undefined);
            assert.equal(pending.has(message.id), false);
            pending.set(message.id, message.method); wire.requests++; summary.discovery.sent++;
            summary.maxInputBytes = Math.max(summary.maxInputBytes, bytes);
            emit({ kind: 'discovery-request', slot, pid: child?.pid, frame: message });
            return target.send(message, ...rest);
          };
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      try {
        const connecting = client.connect(observed); captureChild();
        await bounded(connecting, 'Discovery connect'); captureChild();
        assert.ok(child && exited && closed, 'Retain actual discovery child and both terminal events');
        assert.equal(client.getProtocolEra(), 'modern');
        const discover = client.getDiscoverResult();
        assert.ok(discover && typeof discover === 'object', 'Prior comes from this real discovery reply');
        assert.equal(wire.requests, 1); assert.equal(wire.responses, 1);
        assert.equal(pending.size, 0);
        zeroPending(client);
        prior = { kind: 'modern', discover };
      } catch (error) { failure = error; }
      finally {
        try {
          captureChild();
          await bounded(client.close(), 'Discovery client close', 10000);
          // Failed negotiation may precede Protocol attachment. Close only its
          // still-owned actual transport, never an inferred PID or another child.
          if (transport._process) await bounded(transport.close(), 'Discovery transport close', 10000);
          assert.ok(child && exited && closed, 'Actual discovery process was observed');
          await bounded(Promise.all([exited, closed]), 'Actual discovery exit and stdio close', 10000);
          assert.deepEqual(exitReceipt, { code: 0, signal: null });
          assert.deepEqual(closeReceipt, { code: 0, signal: null });
          assert.equal(child.exitCode, 0); assert.equal(child.signalCode, null);
          zeroPending(client); assert.equal(pending.size, 0);
          const final = JSON.parse(fs.readFileSync(ownership.metricsFile, 'utf8'));
          assert.equal(final.phase, 'closed'); assert.equal(final.processExit?.code, 0);
          assert.equal(final.errors, 0); assert.equal(final.instances, 0);
          assert.equal(final.wire.requests, 1); assert.equal(final.wire.responses, 1);
          assert.equal(final.wire.byMethod['server/discover'], 1);
          assert.equal(final.wire.pending, 0);
          assert.ok(Object.values(final.sdk).every(value => value === 0));
          const receipt = { slot, pid: child.pid, metricsFile: ownership.metricsFile,
            exit: exitReceipt, close: closeReceipt };
          ownedProbes.set(slot, receipt);
          summary.discovery.closed++; summary.discoveryProbes.push(receipt);
          emit({ kind: 'discovery-closed', ...receipt, final });
        } catch (error) {
          summary.cleanupFailures++; recordFailure('discovery-cleanup-failure', error, { slot, pid: child?.pid });
          failure ??= error;
          if (child && !exitReceipt) {
            child.kill('SIGKILL'); // Only the retained discovery ChildProcess.
            try { await bounded(Promise.all([exited, closed]), 'Discovery after cleanup kill', 5000); }
            catch (last) { recordFailure('discovery-child-still-unconfirmed', last, { slot, pid: child.pid }); }
          }
        } finally { fs.closeSync(stderrFd); }
      }
      if (failure) throw failure;
      return prior;
    }
    const providerAt = performance.now();
    const [{ initializeProject, loadProject, taskStoreOptions }, storage, formatting] = await Promise.all([
      import('../../src/profile-composition.mjs'), import('../../src/store.mjs'), import('../../src/format.mjs'),
    ]);
    summary.fixtureProviderImportMs = performance.now() - providerAt;
    setup = { loadProject, taskStoreOptions, openStore: storage.openStore };
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-m13-load-')));
    profile = initializeProject(root, { id: 'm13-load', artifactRoots: ['.'] });
    store = storage.openStore({ ...taskStoreOptions(profile), initialize: true });
    assert.equal(fs.readFileSync(profile.dbPath).subarray(0, 16).toString(), 'SQLite format 3\0');
    store.close(); store = undefined;
    const detailRef = formatting.detailWriter(profile)({
      kind: 'm13-load-immutable', text: 'Ø🙂 \\ quoted " value\n'.repeat(160),
    });
    const detailFile = path.join(profile.privateRoot, 'details', detailRef.slice('details:'.length) + '.json');
    const detailBytes = fs.readFileSync(detailFile), detailSha = hash(detailBytes);
    assert.ok(detailBytes.length > 2048);
    const detailDirectory = path.dirname(detailFile);
    const indexDirectory = path.join(profile.privateRoot, 'details-index', 'sha256-v1');
    const retained = () => ({ payloads: detailsSnapshot(detailDirectory), index: detailsSnapshot(indexDirectory) });
    summary.initialDetails = retained();
    assert.equal(summary.initialDetails.payloads.files, 1);
    assert.equal(summary.initialDetails.payloads.bytes, detailBytes.length);
    assert.equal(summary.initialDetails.index.files, 0);
    emit({ kind: 'start', requested: summary.requested, node: process.version, platform: process.platform,
      cpus: os.cpus().length, totalMemory: os.totalmem(), detailBytes: detailBytes.length,
      detailSha, clientSdkImportMs: summary.clientSdkImportMs,
      fixtureProviderImportMs: summary.fixtureProviderImportMs, clientRecorderMemory: sampleParent() });

    async function connect(slot) {
      const actor = actorFor(slot), era = slot % 2 ? 'modern' : 'legacy';
      const started = performance.now();
      const metricsPrefix = path.join(evidenceDirectory, 'server-' + slot);
      const serverParams = { command: process.execPath,
        args: [serverEntry, root, actor.sessionUuid, actor.name, metricsPrefix],
        cwd: root, stderr: 'pipe',
        env: Object.fromEntries(Object.entries(process.env).filter(([key]) =>
          ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR'].includes(key))),
      };
      const prior = era === 'modern' ? await discoverModern(slot, serverParams) : undefined;
      const stderrFd = fs.openSync(path.join(evidenceDirectory, 'server-' + slot + '.stderr'), 'wx');
      const transport = new StdioClientTransport(serverParams);
      const client = new Client({ name: 'm13-load-' + slot, version: '1' },
        { capabilities: {}, ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}) });
      const wirePending = new Map();
      const session = { slot, actor, era, client, transport, wirePending, metricsFile: undefined, stderrFd,
        category: 'control', closed: false, exitObserved: false };
      const captureChild = () => {
        if (session.child || !transport._process) return;
        session.child = transport._process;
        session.metricsFile = metricsPrefix + '.' + session.child.pid + '.json';
        session.ownership = { slot, pid: session.child.pid, child: session.child,
          primary: true, metricsFile: session.metricsFile };
        ownedChildren.push(session.ownership);
        const exited = new Promise(resolve => session.child.once('exit', (code, signal) => {
          session.ownership.exit = { code, signal };
          session.exitObserved = true; emit({ kind: 'child-exit', slot, code, signal });
          resolve(session.ownership.exit);
        }));
        const closed = new Promise(resolve => session.child.once('close', (code, signal) => {
          session.ownership.close = { code, signal };
          emit({ kind: 'child-stdio-closed', slot, code, signal }); resolve(session.ownership.close);
        }));
        session.exit = Promise.all([exited, closed]);
        transport.stderr?.on('data', chunk => fs.writeFileSync(stderrFd, chunk));
      };
      const observed = new Proxy(transport, {
        set(target, property, value) {
          if (property === 'onmessage' && typeof value === 'function') target.onmessage = (message, ...rest) => {
            const pending = wirePending.get(message.id);
            if (pending) {
              const category = pending.category, bytes = size(message);
              summary.maxFrameBytes[category] = Math.max(summary.maxFrameBytes[category], bytes);
              summary[category === 'application' ? 'application' : category === 'page' ? 'pages' : 'control'].responses++;
              if (bytes > (category === 'control' ? 65536 : 2048))
                recordFailure('frame-budget', new Error('Complete frame exceeds contract'), { slot, category, bytes, frame: message });
              if (message.error || message.result?.isError === true)
                emit({ kind: 'rpc-error-result', slot, category, method: pending.method, frame: message });
              wirePending.delete(message.id);
            } else if (message.id !== undefined) {
              recordFailure('unmatched-response', new Error('No current observer correlation'), { slot, message });
            }
            captureSdk(client);
            const result = value?.(message, ...rest);
            captureSdk(client);
            return result;
          };
          else if (property === 'onerror' && typeof value === 'function') target.onerror = error => {
            summary.transportErrors++; recordFailure('transport-error', error, { slot }); return value?.(error);
          };
          else Reflect.set(target, property, value, target);
          return true;
        },
        get(target, property) {
          if (property === 'start') return async (...args) => {
            const starting = target.start(...args); captureChild();
            await starting; captureChild();
          };
          if (property === 'send') return (message, ...rest) => {
            const bytes = size(message);
            summary.maxInputBytes = Math.max(summary.maxInputBytes, bytes);
            if (message.id !== undefined && message.method) {
              const category = message.method === 'tools/call' ? session.category : 'control';
              assert.equal(wirePending.has(message.id), false);
              wirePending.set(message.id, { category, method: message.method });
              summary.observerWirePendingPeak = Math.max(summary.observerWirePendingPeak, wirePending.size);
              const counters = category === 'application' ? summary.application : category === 'page' ? summary.pages : summary.control;
              counters.sent++;
              if (category === 'control') summary.control.byMethod[message.method] = (summary.control.byMethod[message.method] ?? 0) + 1;
            } else summary.notifications++;
            captureSdk(client);
            return target.send(message, ...rest);
          };
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      const connecting = client.connect(observed, prior ? { prior } : undefined);
      // Retain the SDK's actual child object, not its early-cleared pid getter.
      captureChild();
      active.push(session);
      summary.activeConnections++; summary.peakConnections = Math.max(summary.peakConnections, summary.activeConnections);
      await bounded(connecting, 'Client connect');
      assert.ok(session.child && session.exit, 'Retain actual spawned child before relying on exit evidence');
      assert.equal(client.getProtocolEra(), era);
      summary.logicalClientsStarted++;
      summary.cold.push({ slot, era, connectMs: performance.now() - started });
      const catalogue = await bounded(client.listTools(), 'Tool catalogue');
      for (const name of ['shift_tasks_create', 'shift_tasks_show', 'shift_requests_show', 'shift_details_show'])
        assert.ok(catalogue.tools.some(tool => tool.name === name), 'Actual catalogue includes ' + name);
      await turn(); zeroPending(client);
      return session;
    }
    async function call(session, category, name, argumentsValue) {
      session.category = category;
      const started = performance.now();
      try {
        const result = await bounded(session.client.callTool({ name, arguments: argumentsValue },
          { timeout: 30000 }), name, 35000);
        assert.equal(result.content.length, 1);
        assert.equal(result.content[0].type, 'text');
        const value = JSON.parse(result.content[0].text);
        assert.equal(result.isError === true, value.ok === false);
        return value;
      } finally {
        const elapsed = performance.now() - started;
        if (category === 'application') {
          summary.latency.count++; summary.latency.sumMs += elapsed;
          summary.latency.maxMs = Math.max(summary.latency.maxMs, elapsed);
        }
        await turn(); captureSdk(session.client);
      }
    }
    async function pages(session) {
      const digest = createHash('sha256'); let offset = 0;
      do {
        const value = await call(session, 'page', 'shift_details_show', { detail: detailRef, offset });
        assert.equal(value.ok, true, JSON.stringify(value));
        assert.equal(value.detail, detailRef); assert.equal(value.offset, offset);
        assert.equal(value.totalBytes, detailBytes.length);
        const chunk = Buffer.from(value.chunk, 'utf8'), end = offset + chunk.length;
        assert.deepEqual(chunk, detailBytes.subarray(offset, end));
        digest.update(chunk);
        assert.equal(value.nextOffset, end < detailBytes.length ? end : null);
        assert.ok(end > offset || offset === detailBytes.length);
        offset = end;
        if (value.nextOffset === null) break;
      } while (offset <= detailBytes.length);
      assert.equal(offset, detailBytes.length); assert.equal(digest.digest('hex'), detailSha);
      const eof = await call(session, 'page', 'shift_details_show', { detail: detailRef, offset });
      assert.equal(eof.ok, true); assert.equal(eof.chunk, ''); assert.equal(eof.nextOffset, null);
      summary.pages.completeReads++;
    }
    async function application(session, index) {
      summary.application.attempted++;
      const id = 'load-' + session.slot, requestId = 'load-create-' + session.slot;
      try {
        let value;
        switch (index % 4) {
          case 0:
            value = await call(session, 'application', 'shift_tasks_create', { requestId, id,
              title: 'Logical client ' + session.slot + ' Ø🙂', acceptance: 'Preserve this finite task.' });
            assert.equal(value.ok, true, JSON.stringify(value));
            assert.equal(value.taskId, id); assert.equal(value.revision, 1);
            assert.equal(value.committed, true); assert.equal(value.replayed, index > 0);
            if (value.replayed) summary.application.replays++; else summary.application.committedCreates++;
            break;
          case 1:
            value = await call(session, 'application', 'shift_tasks_show', { taskId: id });
            assert.equal(value.ok, true, JSON.stringify(value)); assert.equal(value.id, id); assert.equal(value.revision, 1);
            break;
          case 2:
            value = await call(session, 'application', 'shift_requests_show', { requestId });
            assert.equal(value.ok, true, JSON.stringify(value)); assert.equal(value.requestId, requestId);
            assert.equal(value.taskId, id); assert.equal(value.committed, true); assert.equal(value.operation, 'create');
            break;
          case 3:
            value = await call(session, 'application', 'shift_tasks_show', { taskId: 'missing-' + session.slot });
            assert.equal(value.ok, false); assert.equal(value.error.code, 'TASK_NOT_FOUND');
            summary.application.expectedRefusals++; return;
        }
        summary.application.success++;
      } catch (error) {
        recordFailure('application-validation', error, { slot: session.slot, index });
        if (error?.code === 'LOAD_OBSERVER_TIMEOUT' || error?.code === 'REQUEST_TIMEOUT' || session.exitObserved) throw error;
      }
    }
    function checkpoint(phase) {
      let serverRss = 0;
      const servers = active.map(session => {
        const record = JSON.parse(fs.readFileSync(session.metricsFile, 'utf8'));
        serverRss += record.memory.rss;
        return { slot: session.slot, memory: record.memory, sdk: record.sdk, sampledPeaks: record.peaks };
      });
      summary.sampledPrimaryServerRssSumPeak = Math.max(summary.sampledPrimaryServerRssSumPeak, serverRss);
      summary.checkpoints++;
      emit({ kind: 'checkpoint', phase, applicationResponses: summary.application.responses,
        clientRecorderMemory: sampleParent(), serverRssSum: serverRss, servers,
        details: retained() });
    }
    for (let first = 0; first < logicalClients; first += concurrency) {
      active = [];
      for (let slot = first; slot < Math.min(first + concurrency, logicalClients); slot++) await connect(slot);
      // Native short create/replay outcomes fit inline. The explicit detail
      // fixture remains available for the same complete paged reads. Keep these
      // initial calls before continuing the unchanged measured workload.
      for (const session of active) for (let index = 0; index <= 4; index++) await application(session, index);
      const initialDetails = retained();
      assert.equal(initialDetails.payloads.files, 1);
      assert.deepEqual(initialDetails, summary.initialDetails,
        'Inline short create and replay outcomes preserve the exact explicit detail snapshot');
      assert.equal(initialDetails.index.files, 0, 'Explicit publication creates no content-reuse index');
      checkpoint('wave-' + first + '-distinct-outcomes');
      await Promise.all(active.map(async session => {
        try {
          await pages(session);
          const quota = Math.floor(applicationCalls / logicalClients) +
            (session.slot < applicationCalls % logicalClients ? 1 : 0);
          for (let index = 5; index < quota; index++) await application(session, index);
          // Preserve both original reads per client and distribute the extra
          // complete reads evenly. Each one verifies bytes, digest and EOF.
          const reads = Math.floor(completeReads / logicalClients) +
            (session.slot < completeReads % logicalClients ? 1 : 0);
          for (let read = 1; read < reads; read++) await pages(session);
          zeroPending(session.client);
        } catch (error) { recordFailure('logical-client', error, { slot: session.slot }); }
      }));
      const completedDetails = retained();
      assert.equal(completedDetails.payloads.files, 1,
        'Native short create and replay responses need no extra retained payload');
      assert.deepEqual(completedDetails, summary.initialDetails,
        'Every completed wave retains the exact explicit detail snapshot');
      assert.equal(completedDetails.index.files, 0, 'Short responses create no content-reuse index');
      checkpoint('wave-' + first + '-complete');
      for (const session of active) await closeSession(session);
      active = [];
      assert.equal(summary.activeConnections, 0);
      emit({ kind: 'wave-closed', first, applicationResponses: summary.application.responses,
        clientRecorderMemory: sampleParent(), details: retained() });
    }
    const expectedProbes = Math.floor(logicalClients / 2);
    assert.equal(ownedProbes.size, expectedProbes);
    assert.equal(summary.discovery.closed, expectedProbes);
    assert.equal(summary.discoveryProbes.length, expectedProbes);
    assert.equal(summary.discovery.sent, expectedProbes);
    assert.equal(summary.discovery.responses, expectedProbes);
    // A separate final observation gets its own ordinary operation context.
    const currentProfile = setup.loadProject(root);
    assert.equal(currentProfile.projectId, profile.projectId);
    assert.equal(currentProfile.dbPath, profile.dbPath);
    store = setup.openStore({ ...setup.taskStoreOptions(currentProfile), initialize: false, readOnly: true });
    assert.equal(store.events({ limit: 1000 }).items.length, logicalClients, 'Exactly one actual create event per logical client');
    for (let slot = 0; slot < logicalClients; slot++) {
      assert.equal(store.getTask('load-' + slot).revision, 1);
      const receipt = store.getRequest('load-create-' + slot);
      assert.equal(receipt.operation, 'create'); assert.equal(receipt.result.target.kind, 'task');
      assert.equal(receipt.result.target.id, 'load-' + slot); assert.equal(receipt.result.revision, 1);
    }
    summary.finalDetails = retained();
    assert.deepEqual(summary.finalDetails, summary.initialDetails,
      'The final read-only Store inspection preserves the exact explicit detail snapshot');
  } catch (error) { recordFailure('harness', error); }
  finally {
    for (const session of active) await closeSession(session);
    try { store?.close(); } catch (error) { summary.cleanupFailures++; recordFailure('store-close', error); }
    try {
      if (root) { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); assert.equal(fs.existsSync(root), false); }
      summary.fixtureRemoved = true;
    } catch (error) { summary.cleanupFailures++; recordFailure('fixture-cleanup', error); }
    // Match every metrics file to its exact originally owned ChildProcess.
    // Its retained exit AND stdio-close events prove that process closed;
    // a later numeric-PID lookup cannot identify the original process.
    summary.serverProcesses = []; summary.serverRequestRpc = 0;
    summary.serverApplicationRpc = 0; summary.serverControlRpc = 0;
    summary.negotiationSiblingRequestRpc = 0; summary.allServerProcessesClosed = 0;
    const lifetimeEvents = [];
    for (const name of fs.readdirSync(evidenceDirectory)) {
      if (!/^server-[0-9]+\.[0-9]+\.json$/.test(name)) continue;
      try {
        const record = JSON.parse(fs.readFileSync(path.join(evidenceDirectory, name), 'utf8'));
        const matches = ownedChildren.filter(owned => path.basename(owned.metricsFile) === name);
        assert.equal(matches.length, 1, 'Exactly one originally owned child for each metrics file');
        const owned = matches[0], primary = owned.primary;
        assert.equal(owned.metricsFile, path.join(evidenceDirectory, name));
        assert.equal(name, 'server-' + owned.slot + '.' + owned.pid + '.json');
        assert.equal(record.pid, owned.pid);
        assert.equal(owned.child.pid, owned.pid);
        assert.deepEqual(owned.exit, { code: 0, signal: null });
        assert.deepEqual(owned.close, { code: 0, signal: null });
        assert.equal(owned.child.exitCode, 0);
        assert.equal(owned.child.signalCode, null);
        if (!primary) {
          const probe = ownedProbes.get(owned.slot);
          assert.ok(probe, 'Every discovery process has its retained actual child receipt');
          assert.equal(probe.pid, owned.pid);
          assert.equal(probe.metricsFile, owned.metricsFile);
          assert.strictEqual(probe.exit, owned.exit);
          assert.strictEqual(probe.close, owned.close);
          assert.deepEqual(probe.exit, { code: 0, signal: null });
          assert.deepEqual(probe.close, { code: 0, signal: null });
        }
        assert.equal(record.phase, 'closed'); assert.equal(record.processExit?.code, 0);
        assert.equal(record.errors, 0); assert.equal(record.wire.pending, 0);
        assert.equal(record.wire.requests, record.wire.responses);
        assert.ok(Object.values(record.sdk).every(value => value === 0));
        assert.equal(record.instances, 0);
        assert.ok(record.wire.maxApplicationFrameBytes <= 2048);
        assert.ok(record.wire.maxControlFrameBytes <= 65536);
        summary.allServerProcessesClosed++;
        const application = record.wire.byMethod['tools/call'] ?? 0;
        summary.serverRequestRpc += record.wire.requests; summary.serverApplicationRpc += application;
        summary.serverControlRpc += record.wire.requests - application;
        if (!primary) summary.negotiationSiblingRequestRpc += record.wire.requests;
        lifetimeEvents.push([record.startedAtMs, 1], [record.processExit.atMs, -1]);
        const observed = { slot: owned.slot, pid: record.pid, primary, metricsFile: name,
          cold: record.cold, memory: record.memory, sampledPeaks: record.peaks,
          wire: record.wire, processExit: record.processExit,
          originalProcessClosed: true, exit: owned.exit, close: owned.close };
        summary.serverProcesses.push(observed); emit({ kind: 'owned-process-reconciled', ...observed });
      } catch (error) { summary.cleanupFailures++; recordFailure('process-reconciliation', error, { name }); }
    }
    let alive = 0; summary.observedFixtureLifetimePeak = 0;
    for (const [, change] of lifetimeEvents.sort((a, b) => a[0] - b[0] || a[1] - b[1])) {
      alive += change; summary.observedFixtureLifetimePeak = Math.max(summary.observedFixtureLifetimePeak, alive);
    }
    summary.clientRecorderMemoryFinal = sampleParent();
    summary.totalApplicationRpc = summary.application.sent + summary.pages.sent;
    summary.observedPrimaryRequestRpc = summary.totalApplicationRpc + summary.control.sent;
    summary.totalRequestRpc = summary.serverRequestRpc;
    emit({ kind: 'summary', summary }); fs.closeSync(log);
    fs.writeFileSync(path.join(evidenceDirectory, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  }
  return summary;
}
