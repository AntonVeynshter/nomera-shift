// Test-only observer of the real source factory and official stdio transport.
// No handler/provider/clock is replaced; Protocol maps are read-only metrics.
import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { setImmediate as turn } from 'node:timers/promises';
import { sdkSnapshot } from './m13-load.mjs';

const [projectPath, sessionUuid, name, metricsPrefix] = process.argv.slice(2);
if (!projectPath || !sessionUuid || !name || !metricsPrefix) throw new Error('Fixture arguments required');
// Modern SDK negotiation creates a disposable sibling with the same argv.
// Give every actual process its own records; never share its primary's file.
const metricsFile = metricsPrefix + '.' + process.pid + '.json';
const startedAtMs = Date.now(), cold = {}, instances = new Set(), wirePending = new Map();
const wire = { requests: 0, responses: 0, notifications: 0, byMethod: {},
  peakPending: 0, maxApplicationFrameBytes: 0, maxControlFrameBytes: 0 };
let phase = 'loading', factoryCalls = 0, serverClosedObservations = 0, errors = 0;
let lastSdk, handle, timer, closing, processExit;
const peaks = { rss: 0, heapUsed: 0, external: 0, activeInstances: 0, channelPending: 0, sdk: {} };
function reportError(error) {
  errors++;
  fs.appendFileSync(metricsFile + '.errors.jsonl', JSON.stringify({ utc: new Date().toISOString(),
    name: error?.name, code: error?.code, message: error?.message ?? String(error), stack: error?.stack }) + '\n');
}

const metricsRenamePause = new Int32Array(new SharedArrayBuffer(4));
function publishMetrics(source, target) {
  const maximumAttempts = 4;
  for (let attempt = 1; attempt <= maximumAttempts; attempt++) {
    try { fs.renameSync(source, target); return; }
    catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) throw error;
      // Keep every original transient cause. Exhaustion still reaches reportError.
      fs.appendFileSync(metricsFile + '.publication-retries.jsonl', JSON.stringify({
        utc: new Date().toISOString(), operation: 'rename', source, target,
        attempt, maximumAttempts, exhausted: attempt === maximumAttempts,
        name: error?.name, code: error?.code, message: error?.message ?? String(error), stack: error?.stack,
      }) + '\n');
      if (attempt === maximumAttempts) throw error;
      // Four attempts, at most 24ms of scheduled waits. No product deadline changes.
      Atomics.wait(metricsRenamePause, 0, 0, 4 * attempt);
    }
  }
}
function counters() {
  const sdk = { ...(lastSdk ?? {}) };
  for (const key of Object.keys(sdk)) sdk[key] = 0;
  let channelPending = 0;
  for (const server of instances) {
    for (const [key, value] of Object.entries(sdkSnapshot(server))) sdk[key] = (sdk[key] ?? 0) + value;
    const pending = server.transport?._pendingRequests;
    if (pending instanceof Set) channelPending += pending.size;
  }
  for (const [key, value] of Object.entries(sdk)) peaks.sdk[key] = Math.max(peaks.sdk[key] ?? 0, value);
  peaks.activeInstances = Math.max(peaks.activeInstances, instances.size);
  peaks.channelPending = Math.max(peaks.channelPending, channelPending);
  return { sdk, channelPending };
}
function snapshot(nextPhase = phase) {
  phase = nextPhase;
  const memory = process.memoryUsage();
  for (const key of ['rss', 'heapUsed', 'external']) peaks[key] = Math.max(peaks[key], memory[key]);
  const record = { pid: process.pid, parentPid: process.ppid, node: process.version, phase, cold, memory,
    ...counters(), instances: instances.size, factoryCalls, serverClosedObservations, errors, peaks,
    wire: { ...wire, pending: wirePending.size }, startedAtMs, processExit,
    entryLexicalQueueGauge: 'unavailable' };
  fs.writeFileSync(metricsFile + '.next', JSON.stringify(record) + '\n');
  publishMetrics(metricsFile + '.next', metricsFile);
}
async function close() {
  if (closing) return closing;
  closing = (async () => {
    clearInterval(timer);
    try { await handle?.close(); await turn(); snapshot('closed'); }
    catch (error) { reportError(error); snapshot('close-failed'); process.exitCode = 1; }
  })();
  return closing;
}
process.once('exit', code => {
  processExit = { code, atMs: Date.now() };
  try { snapshot(phase === 'closed' ? phase : 'exited-without-confirmed-close'); }
  catch (error) { reportError(error); process.exitCode = 1; }
});
try {
  snapshot();
  let start = performance.now();
  const { StdioServerTransport, serveStdio } = await import('@modelcontextprotocol/server/stdio');
  await import('@modelcontextprotocol/server');
  cold.sdkImportMs = performance.now() - start;
  start = performance.now();
  const { createCallerBoundServer } = await import('../../src/mcp-server.mjs');
  cold.providerGraphImportMsAfterSdk = performance.now() - start;
  const transport = new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 65536 });
  // Observe below serveStdio, including the real sibling's server/discover.
  const observed = new Proxy(transport, {
    set(target, property, value) {
      if (property === 'onmessage' && typeof value === 'function') target.onmessage = (message, ...rest) => {
        if (message.id !== undefined && message.method) {
          wire.requests++; wire.byMethod[message.method] = (wire.byMethod[message.method] ?? 0) + 1;
          wirePending.set(message.id, message.method);
          wire.peakPending = Math.max(wire.peakPending, wirePending.size);
        } else wire.notifications++;
        counters();
        const result = value?.(message, ...rest);
        counters();
        return result;
      };
      else Reflect.set(target, property, value, target);
      return true;
    },
    get(target, property) {
      if (property === 'send') return (message, ...rest) => {
        if (message.id !== undefined && wirePending.has(message.id)) {
          const method = wirePending.get(message.id), bytes = Buffer.byteLength(JSON.stringify(message) + '\n');
          const field = method === 'tools/call' ? 'maxApplicationFrameBytes' : 'maxControlFrameBytes';
          wire[field] = Math.max(wire[field], bytes);
          wire.responses++; wirePending.delete(message.id);
          if (message.error || message.result?.isError === true)
            fs.appendFileSync(metricsFile + '.rpc-errors.jsonl', JSON.stringify({ method, frame: message }) + '\n');
        }
        counters();
        return target.send(message, ...rest);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  handle = serveStdio(() => {
    const at = performance.now();
    const server = createCallerBoundServer({ projectPath, actor: { sessionUuid, name }, env: {} });
    cold.factoryConstructionMs = (cold.factoryConstructionMs ?? 0) + performance.now() - at;
    factoryCalls++; instances.add(server); lastSdk = sdkSnapshot(server);
    const previous = server.onclose;
    server.onclose = (...args) => {
      try {
        lastSdk = sdkSnapshot(server); serverClosedObservations++; instances.delete(server);
        snapshot();
      } finally { previous?.(...args); }
    };
    snapshot('serving'); return server;
  }, { transport: observed, onerror: reportError });
  snapshot('ready');
  timer = setInterval(() => { try { snapshot(); } catch (error) { reportError(error); } }, 250);
  timer.unref();
  process.stdin.once('end', close);
  process.once('SIGTERM', close);
  process.once('SIGINT', close);
} catch (error) {
  reportError(error); snapshot('startup-failed'); process.exitCode = 1;
}
