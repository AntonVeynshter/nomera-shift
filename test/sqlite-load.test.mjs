import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { loadStoreWithCasReplanCounter, retainCasReplanSnapshot } from './support/sqlite-cas-replan-counter.mjs';
import { createLoadAdmission } from './support/sqlite-load-admission.mjs';
import { selectLoadScenario, prepareDispatcherKill, observeLoadAdmissionClock, grantAfterKill,
  observeLoadAdmissionTelemetry, retainLoadAdmissionTelemetry, sumLoadAdmissionTelemetry } from './support/sqlite-load-scenario.mjs';

// The load fixture always exercises the current SQLite Store.
const storeModuleURL = new URL('../src/store.mjs', import.meta.url).href;
const admissionClock = observeLoadAdmissionClock(new URL('../src/sqlite-g/admission.mjs', import.meta.url).href,
  { enabled: process.env.NOMERA_SHIFT_SQLITE_LOAD_SCENARIO === 'kill-dispatcher' });
const admissionTelemetry = observeLoadAdmissionTelemetry(new URL('../src/sqlite-g/admission.mjs', import.meta.url).href);
let loadCounter, admissionClockProof, admissionTelemetryProof;
try {
  loadCounter = await loadStoreWithCasReplanCounter(storeModuleURL, { enabled: true, observeAdmission: true });
  admissionClockProof = admissionClock.finish();
  admissionTelemetryProof = await admissionTelemetry.finish();
} catch (error) { admissionClock.cancel(); admissionTelemetry.cancel(); throw error; }
const { openStore, readTaskInventory } = loadCounter.storeModule;

const TASKS = 250, EVENTS = 2000, CLIENTS = 30;
const RECEIPTS = EVENTS + TASKS; // Each of the 250 renewals is eventless.
const OUTER_MS = 150000, BULK_MS = 150000;
const taskId = index => 'load-' + String(index).padStart(3, '0');
const acknowledgement = result => {
  assert.equal(result.target.kind, 'task');
  assert.equal(Object.hasOwn(result, 'task'), false, 'Load acknowledgements use short receipts.');
  return {
    requestId: result.requestId, taskId: result.target.id, operation: result.operation,
    revision: result.revision, eventSeq: result.eventSeq,
  };
};
const errorInfo = error => ({
  code: error.code ?? error.name, message: error.message,
  ...(error.remoteDetails ? { details: error.remoteDetails } : {}),
});

function checkedProcessMemory(snapshot, pid) {
  assert.equal(snapshot?.pid, pid, 'Memory observation must come from the original process.');
  assert.ok(Number.isSafeInteger(snapshot.rssBytes) && snapshot.rssBytes > 0,
    'RSS must be an actual positive byte count.');
  assert.ok(Number.isSafeInteger(snapshot.processPeakRssBytes) &&
    snapshot.processPeakRssBytes >= snapshot.rssBytes, 'Process high-water RSS must cover the observation.');
  return { pid, rssBytes: snapshot.rssBytes, processPeakRssBytes: snapshot.processPeakRssBytes };
}

function processMemorySnapshot() {
  return checkedProcessMemory({ pid: process.pid, rssBytes: process.memoryUsage.rss(),
    processPeakRssBytes: process.resourceUsage().maxRSS * 1024 }, process.pid);
}

async function within(promise, milliseconds, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

// Independent Node processes retain each acknowledged sample in the parent,
// including when a later call or that original process fails.
function startClient(options, actor, initialNow, onWrite, signal, scenario) {
  signal.throwIfAborted();
  const childStartedNs = scenario === 'kill-dispatcher' ? process.hrtime.bigint() : null;
  const child = fork(new URL('./support/sqlite-load-worker.mjs', import.meta.url),
    [options.dbPath, options.projectId, JSON.stringify(actor), String(initialNow),
      JSON.stringify(options.writeAdmission ?? null), scenario], {
      execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    });
  const pending = new Map(), samples = { acks: [], mutationMs: [], listMs: [], errors: [], replies: [], casReplans: null,
    memory: { ready: null, load: null, close: null } };
  let nextCall = 0, exited = false, becameReady = false, stderr = '';
  const diagnostics = () => ({ pending: [...pending].map(([callId, waiter]) => ({ callId, action: waiter.action })), stderr });
  let readyResolve, readyReject, exitResolve;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const exit = new Promise(resolve => { exitResolve = resolve; });
  const fail = error => {
    if (!becameReady || pending.size) samples.errors.push({ phase: 'transport', ...errorInfo(error), ...diagnostics() });
    readyReject(error);
    for (const waiter of pending.values()) waiter.reject(error);
    pending.clear();
  };
  child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
  child.on('error', fail);
  child.on('message', message => {
    try {
      samples.casReplans = retainCasReplanSnapshot(samples.casReplans, message.casReplans, true);
      samples.admissionTelemetry = retainLoadAdmissionTelemetry(samples.admissionTelemetry, message.admissionTelemetry, child.pid);
    } catch (error) {
      samples.errors.push({ phase: 'replan_counter', ...errorInfo(error) });
      fail(error);
      return;
    }
    if (message.kind === 'error') { fail(new Error(message.error?.message ?? 'Client initialization failed.')); return; }
    if (message.kind === 'ready') {
      if (message.pid !== child.pid) { fail(new Error('Unexpected load client identity.')); return; }
      const proof = message.casReplanInstrumentation;
      if (!proof || proof.available !== true ||
          proof.sourceSha256 !== loadCounter.instrumentation.sourceSha256 ||
          proof.instrumentedSha256 !== loadCounter.instrumentation.instrumentedSha256) {
        fail(new Error('Load worker did not instrument the same exact Store source.'));
        return;
      }
      if (message.admissionTelemetryProof?.sourceSha256 !== admissionTelemetryProof.sourceSha256 ||
          message.admissionTelemetryProof?.instrumentedSha256 !== admissionTelemetryProof.instrumentedSha256 ||
          message.admissionTelemetryProof?.workerSha256 !== admissionTelemetryProof.workerSha256) {
        fail(new Error('Load worker did not observe the same exact admission and diagnostic producer sources.'));
        return;
      }
      if (message.writeAdmission?.strategy !== (options.writeAdmission?.strategy ?? 'current')) {
        fail(new Error('Load worker actual admission does not match the selected configuration.'));
        return;
      }
      if (scenario === 'kill-dispatcher') {
        try {
          assert.equal(message.admissionClockProof?.sourceSha256, admissionClockProof.sourceSha256);
          assert.equal(message.admissionClockProof?.instrumentedSha256, admissionClockProof.instrumentedSha256);
          assert.match(message.clockNs, /^[1-9][0-9]*$/);
          const receivedNs = process.hrtime.bigint();
          assert.ok(BigInt(message.clockNs) >= childStartedNs && BigInt(message.clockNs) <= receivedNs,
            'Parent and child monotonic clocks must share the measured runtime interval.');
          samples.admissionClockProof = message.admissionClockProof;
          samples.clockWindow = { parentBeforeForkNs: childStartedNs.toString(),
            workerReadyNs: message.clockNs, parentReadyReceiveNs: receivedNs.toString() };
        } catch (error) { fail(error); return; }
      }
      try { samples.memory.ready = checkedProcessMemory(message.memory, child.pid); }
      catch (error) { fail(error); return; }
      samples.writeAdmissionReady = message.writeAdmission;
      samples.casReplans.ready = true;
      samples.casReplans.instrumentation = proof;
      becameReady = true;
      readyResolve();
      return;
    }
    if (message.kind === 'sample') {
      if (message.data.ack) {
        samples.acks.push(message.data.ack);
        samples.mutationMs.push(message.data.mutationMs);
        if (scenario === 'kill-dispatcher') {
          (samples.admissionRoutes ??= []).push(message.data.admissionRoute ?? null);
          (samples.admissionGrants ??= []).push({ requestId: message.data.ack.requestId,
            operationId: message.data.admissionOperationId, route: message.data.admissionRoute,
            grantedNs: message.data.admissionGrantedNs });
          try {
            assert.match(message.data.admissionOperationId, /^[0-9a-f-]{36}$/);
            assert.match(message.data.admissionGrantedNs, /^[1-9][0-9]*$/);
            assert.ok(BigInt(message.data.admissionGrantedNs) >= BigInt(samples.clockWindow.workerReadyNs) &&
              BigInt(message.data.admissionGrantedNs) <= process.hrtime.bigint(),
              'Every recorded grant must be between worker readiness and parent sample receipt.');
          } catch (error) { fail(error); return; }
        }
        onWrite(message.data);
      }
      if (Object.hasOwn(message.data, 'listMs')) samples.listMs.push(message.data.listMs);
      return;
    }
    const waiter = pending.get(message.callId);
    if (!waiter) return;
    if ((waiter.action === 'load' || waiter.action === 'close') && (message.ok || message.memory !== undefined)) {
      try { samples.memory[waiter.action] = checkedProcessMemory(message.memory, child.pid); }
      catch (error) { fail(error); return; }
    }
    pending.delete(message.callId);
    if (message.ok) {
      if (waiter.action === 'close') {
        samples.casReplans.closed = true;
        samples.writeAdmissionClose = message.data?.writeAdmission;
      }
      samples.replies.push({ action: waiter.action, status: message.data?.status ?? null,
        ack: message.data?.ack ?? null, replayed: message.data?.replayed ?? null });
      for (const error of message.data?.errors ?? []) samples.errors.push({ action: waiter.action, ...error });
      waiter.resolve(message.data);
    } else {
      samples.errors.push({ action: waiter.action, code: message.error?.code,
        message: message.error?.message, details: message.error?.details });
      waiter.reject(Object.assign(
      new Error('Load client ' + child.pid + ' action ' + waiter.action + ': ' +
        (message.error?.message ?? 'SQLite load client failed.') +
        (message.error?.details ? ' ' + JSON.stringify(message.error.details) : '')),
      { code: message.error?.code, remoteStack: message.error?.stack,
        remoteDetails: message.error?.details, stderr }));
    }
  });
  child.on('exit', () => { exited = true; });
  child.on('close', (code, signal) => {
    exited = true;
    fail(new Error('Load client ' + child.pid + ' exited: ' + code + '/' + signal + '\n' + stderr));
    exitResolve({ code, signal });
  });
  return {
    actor, pid: child.pid, ready, exit, samples, diagnostics, cancelPending: fail,
    selectedAdmission: options.writeAdmission?.strategy ?? 'current',
    request(action, data = {}) {
      if (signal.aborted) return Promise.reject(signal.reason);
      const callId = ++nextCall;
      const response = new Promise((resolve, reject) => {
        if (exited) { reject(new Error('Load client already exited.')); return; }
        pending.set(callId, { resolve, reject, action });
        child.send({ callId, action, ...data }, error => {
          if (error) { pending.delete(callId); reject(error); }
        });
      });
      return within(response, 90000, 'Timed out waiting for load client ' + child.pid + ': ' + action);
    },
    async stop() {
      if (!exited) child.kill();
      try { await within(exit, 5000, 'Client did not stop.'); }
      catch {
        if (!exited) child.kill('SIGKILL');
        await within(exit, 5000, 'Original client still running: ' + child.pid);
      }
    },
  };
}

async function phase(clients, action, data) {
  const settled = await Promise.allSettled(clients.map(client => client.request(action, data)));
  const errors = settled.flatMap((result, index) => result.status === 'rejected'
    ? [{ client: clients[index].pid, phase: action, ...errorInfo(result.reason) }] : []);
  assert.equal(errors.length, 0, 'Concurrent phase failures: ' + JSON.stringify(errors));
  return settled.map(result => result.value);
}

function percentile(samples, fraction) {
  if (samples.length === 0) return null;
  const ordered = [...samples].sort((a, b) => a - b);
  return ordered[Math.ceil(ordered.length * fraction) - 1];
}

function summarizeMutationLatency(groups) {
  const summarize = samples => ({
    mutationP95Ms: percentile(samples, .95),
    mutationP99Ms: percentile(samples, .99),
    mutationMaxMs: samples.length ? Math.max(...samples) : null,
    invalidMutationSamples: samples.filter(value => !Number.isFinite(value) || value < 0).length,
  });
  const samplesByClient = groups.map(({ client, pid, mutationMs, lists }) => ({
    client, pid, writes: mutationMs.length, lists, ...summarize(mutationMs),
  }));
  const worst = field => samplesByClient.reduce((previous, client) =>
    Number.isFinite(client[field]) && (previous === null || client[field] > previous[field])
      ? client : previous, null);
  return {
    ...summarize(groups.flatMap(group => group.mutationMs)),
    worstClientP95: worst('mutationP95Ms'),
    worstClientP99: worst('mutationP99Ms'),
    samplesByClient,
  };
}

function assertMutationLatency(measured) {
  const check = (scope, sample) => {
    assert.equal(sample.invalidMutationSamples, 0, scope + ' invalid mutation samples');
    assert.ok(Number.isFinite(sample.mutationP95Ms) && sample.mutationP95Ms <= 500,
      scope + ' mutation p95 missing or exceeds 500 ms: ' + sample.mutationP95Ms);
    assert.ok(Number.isFinite(sample.mutationP99Ms) && sample.mutationP99Ms <= 2000,
      scope + ' mutation p99 missing or exceeds 2 s: ' + sample.mutationP99Ms);
  };
  check('Overall', measured);
  for (const client of measured.samplesByClient) {
    check('Client ' + client.client + ' (PID ' + client.pid + ')', client);
  }
  // The maximum is diagnostic only; there is no acceptance threshold for it.
}

test('Mutation latency: pooled percentiles cannot hide a slow client', () => {
  const fast = { client: 0, pid: 100, mutationMs: Array(1000).fill(1), lists: 0 };
  const slow = { client: 1, pid: 101, mutationMs: [2501], lists: 0 };
  const measured = summarizeMutationLatency([fast, slow]);
  assert.equal(measured.mutationP95Ms, 1);
  assert.equal(measured.mutationP99Ms, 1);
  assert.equal(measured.worstClientP95.client, 1);
  assert.equal(measured.worstClientP99.client, 1);
  assert.equal(measured.mutationMaxMs, 2501);
  assert.throws(() => assertMutationLatency(measured), /Client 1 .*p95/);
  const tail = summarizeMutationLatency([fast, { ...slow, mutationMs: [...Array(98).fill(1), 2001, 2001] }]);
  assert.equal(tail.mutationP99Ms, 1);
  assert.equal(tail.worstClientP99.mutationP99Ms, 2001);
  assert.throws(() => assertMutationLatency(tail), /Client 1 .*p99/);
});

test('Mutation latency: inclusive boundaries, independent worst clients and report-only maximum', () => {
  const measured = summarizeMutationLatency([
    { client: 0, pid: 100, mutationMs: Array(100).fill(500), lists: 0 },
    { client: 1, pid: 101, mutationMs: [...Array(98).fill(1), 2000, 20600], lists: 0 },
  ]);
  assert.equal(measured.worstClientP95.client, 0);
  assert.equal(measured.worstClientP95.mutationP95Ms, 500);
  assert.equal(measured.worstClientP99.client, 1);
  assert.equal(measured.worstClientP99.mutationP99Ms, 2000);
  assert.equal(measured.mutationMaxMs, 20600);
  assert.doesNotThrow(() => assertMutationLatency(measured));
});

test('Mutation latency: empty or invalid client measurements cannot pass', () => {
  const fast = { client: 0, pid: 100, mutationMs: [1], lists: 0 };
  const missing = { client: 1, pid: 101, mutationMs: [], lists: 0 };
  const empty = summarizeMutationLatency([fast, missing]);
  assert.equal(empty.samplesByClient[1].mutationP95Ms, null);
  assert.throws(() => assertMutationLatency(empty), /Client 1 .*p95 missing/);
  const invalid = summarizeMutationLatency([fast, { ...missing, mutationMs: [-1] }]);
  assert.throws(() => assertMutationLatency(invalid), /Overall invalid mutation samples/);
});

test('Storage retains 250 tasks and 2000 events under 30 concurrent clients, replay and expired leases',
  { timeout: OUTER_MS }, async t => {
    const callbackStarted = performance.now();
    const parentMemory = { entry: processMemorySnapshot(), ready: null, terminal: null };
    let bodyElapsedMs = null, bulkElapsedMs = null;
    const directory = mkdtempSync(join(realpathSync(tmpdir()), 'shift-sqlite-load-'));
    let admission, scenario;
    try {
      admission = createLoadAdmission(directory);
      scenario = selectLoadScenario(admission.mode);
    }
    catch (error) {
      rmSync(directory, { recursive: true, force: true });
      throw error;
    }
    const options = { dbPath: join(directory, 'coordination.sqlite'), projectId: 'sqlite-load-fixture',
      ...(admission.writeAdmission === undefined ? {} : { writeAdmission: admission.writeAdmission }) };
    t.diagnostic('Selected load backend: ' + JSON.stringify({ backend: 'sqlite', storeModuleURL, dbKind: 'file',
      outerEnvelopeMs: OUTER_MS, bulkEnvelopeMs: BULK_MS, casReplanInstrumentation: loadCounter.instrumentation,
      writeAdmission: admission.describe(), scenario, admissionClockProof, admissionTelemetryProof }));
    const clients = [], acknowledged = [], seedMs = [], setupHistoryMs = [], phaseTimings = [];
    const bulkControl = new AbortController();
    const signal = AbortSignal.any([t.signal, bulkControl.signal]);
    signal.addEventListener('abort', () => {
      for (const client of clients) client.cancelPending(signal.reason);
    }, { once: true });
    const jobs = Array.from({ length: CLIENTS }, () => []);
    const fixtureStarted = performance.now();
    let clock = Date.now(), store, takeover, takeoverClientIndex = null, stage = 'initializing', samplesPrinted = false;
    let phaseStarted = fixtureStarted, bulkTimer;
    let parentSeedReplans = null, bulkReplanBaseline = null;
    let killDispatcher = null, faultEvidence = null, receivedBulkWrites = 0;
    const routesAfterKill = { G: 0, D: 0, 'G+D': 0, unknown: 0 };
    const replanCounts = () => {
      const workers = clients.map((client, index) => {
        const state = client.samples.casReplans;
        const cumulative = state?.latest ?? null;
        const baseline = bulkReplanBaseline?.[index] ?? null;
        return { client: index, pid: client.pid, ready: state?.ready === true,
          closed: state?.closed === true, reports: state?.reports ?? 0, cumulative,
          bulkBaseline: baseline, bulk: cumulative === null || baseline === null ? null : cumulative - baseline };
      });
      const observed = workers.filter(worker => worker.ready && worker.cumulative !== null);
      const terminal = observed.filter(worker => worker.closed);
      const complete = workers.length === CLIENTS && terminal.length === CLIENTS;
      const bulkComplete = complete && workers.every(worker => worker.bulk !== null);
      return { available: true, definition: 'classified CAS fallback invocations started',
        expectedClients: CLIENTS, observedClients: observed.length, terminalClients: terminal.length, complete,
        parentSeedReplans, parentOwnReplans: loadCounter.readReplans(),
        observedWorkerReplans: observed.reduce((sum, worker) => sum + worker.cumulative, 0),
        workerReplans: complete ? workers.reduce((sum, worker) => sum + worker.cumulative, 0) : null,
        bulkReplans: bulkComplete ? workers.reduce((sum, worker) => sum + worker.bulk, 0) : null,
        workers };
    };
    const admissionTelemetryCounts = (parentClosed = false) => {
      const parent = admissionTelemetry.snapshot();
      const workers = clients.map((client, index) => ({ client: index, pid: client.pid,
        ready: client.samples.casReplans?.ready === true, closed: client.samples.casReplans?.closed === true,
        snapshot: client.samples.admissionTelemetry ?? null }));
      const observed = workers.filter(worker => worker.snapshot !== null);
      const complete = parentClosed && workers.length === CLIENTS &&
        workers.every(worker => worker.ready && worker.closed && worker.snapshot !== null);
      const totals = sumLoadAdmissionTelemetry([parent, ...observed.map(worker => worker.snapshot)]);
      return { available: true, complete, expectedClients: CLIENTS, observedClients: observed.length,
        definition: 'all process-lifetime consumed channel-unresponsive and fallback-started reports, and successful caller grants counted separately; includes setup, conflicts, replays and cleanup; not the 1749 bulk population',
        channelUnresponsiveReports: complete ? totals.channelUnresponsiveReports : null,
        fallbackStarts: complete ? totals.fallbackStarts : null,
        grants: complete ? totals.grants : null, observed: totals, parent, workers };
    };
    const reportResources = fixtureRemoved => {
      const callbackElapsedMs = performance.now() - callbackStarted;
      parentMemory.terminal = processMemorySnapshot();
      const workers = clients.map((client, index) => ({ client: index, pid: client.pid,
        closed: client.samples.casReplans?.closed === true, ...client.samples.memory }));
      const complete = fixtureRemoved && bodyElapsedMs !== null && !signal.aborted &&
        parentMemory.ready !== null && workers.length === CLIENTS &&
        workers.every(worker => worker.closed && worker.ready && worker.load && worker.close);
      t.diagnostic('Load process memory and deadline margins: ' + JSON.stringify({
        complete, stage, aborted: signal.aborted,
        memory: {
          unit: 'bytes',
          definition: 'Per-process RSS at named boundaries. Ready is after Store open and before workload. processPeakRssBytes is OS high-water since process start, including bootstrap; no simultaneous group peak is inferred.',
          parent: parentMemory, workers,
        },
        deadlines: {
          clock: 'performance.now',
          definition: 'Configured budget minus measured elapsed time; negative margins are retained. Callback timing starts before fixture setup; terminal timing includes fixture removal.',
          outerEnvelopeMs: OUTER_MS, bodyElapsedMs,
          bodyCompletionMarginMs: bodyElapsedMs === null ? null : OUTER_MS - bodyElapsedMs,
          callbackElapsedThroughCleanupMs: callbackElapsedMs,
          cleanupCompletionMarginMs: OUTER_MS - callbackElapsedMs,
          bulkEnvelopeMs: BULK_MS, bulkElapsedMs,
          bulkCompletionMarginMs: bulkElapsedMs === null ? null : BULK_MS - bulkElapsedMs,
        },
      }));
    };
    const progress = () => ({
      stage, elapsedMs: Math.round(performance.now() - fixtureStarted),
      phaseElapsedMs: Math.round(performance.now() - phaseStarted),
      parentAcknowledged: acknowledged.length, seededTasks: seedMs.length, setupHistoryComments: setupHistoryMs.length,
      clientsStarted: clients.length, bulkAcknowledged: clients.reduce((sum, client) => sum + client.samples.acks.length, 0),
      takeoverAcknowledged: Boolean(takeover), aborted: signal.aborted,
      cancellation: signal.aborted ? errorInfo(signal.reason) : null,
    });
    const setStage = value => {
      signal.throwIfAborted();
      const now = performance.now();
      phaseTimings.push({ stage, elapsedMs: now - phaseStarted });
      stage = value;
      phaseStarted = now;
      t.diagnostic('Load phase: ' + JSON.stringify({ ...progress(), completedPhase: phaseTimings.at(-1) }));
    };
    // The existing bulk latency population includes takeover once; attribute it to
    // the original successor client rather than inventing a separate client.
    const mutationGroups = () => clients.map((client, index) => ({
      client: index, pid: client.pid, lists: client.samples.listMs.length,
      mutationMs: [
        ...(takeover && index === takeoverClientIndex ? [takeover.mutationMs] : []),
        ...client.samples.mutationMs,
      ],
    }));
    const printSamples = () => {
      if (samplesPrinted) return;
      samplesPrinted = true;
      t.diagnostic('Load parent samples: ' + JSON.stringify({
        ...progress(), phaseTimings, seedMs, setupHistoryMs, acknowledged, takeover: takeover ? { ack: takeover.ack, mutationMs: takeover.mutationMs } : null,
        casReplans: replanCounts(), mutationLatency: summarizeMutationLatency(mutationGroups()),
        scenario, faultEvidence, routesAfterKill,
      }));
      for (let index = 0; index < clients.length; index++) {
        t.diagnostic('Load raw client samples: ' + JSON.stringify({
          client: index, pid: clients[index].pid, jobs: jobs[index].map(job => job.id),
          ...clients[index].samples, ...clients[index].diagnostics(),
        }));
      }
    };
    t.after(async () => {
      clearTimeout(bulkTimer);
      t.diagnostic('Load cleanup entry: ' + JSON.stringify({ ...progress(),
        clients: clients.map(client => ({ pid: client.pid, ...client.diagnostics() })),
      }));
      const stopped = await Promise.allSettled(clients.map(client => client.stop()));
      t.diagnostic('Load cleanup progress: ' + JSON.stringify(progress()));
      printSamples();
      t.diagnostic('Load CAS_CONFLICT replan counts (cleanup): ' + JSON.stringify(replanCounts()));
      const failures = stopped.filter(result => result.status === 'rejected').map(result => result.reason);
      let parentTelemetryClosed = false;
      try { store?.close(); parentTelemetryClosed = true; } catch (error) { failures.push(error); }
      t.diagnostic('Load G admission telemetry (terminal): ' + JSON.stringify(admissionTelemetryCounts(parentTelemetryClosed)));
      if (!failures.length) {
        try { t.diagnostic('Load admission cleanup: ' + JSON.stringify(await admission.settle())); }
        catch (error) { failures.push(error); }
      }
      if (failures.length) {
        t.diagnostic('Preserved fixture because owned client or admission cleanup is unresolved: ' + directory);
        reportResources(false);
        throw new AggregateError(failures, 'SQLite load client cleanup failed.');
      }
      try { rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
      catch (error) { reportResources(false); throw error; }
      reportResources(true);
    });
    store = openStore({ ...options, now: () => clock, initialize: true });
    const actualSeedAdmission = loadCounter.readAdmission(store);
    t.diagnostic('Load parent actual admission: ' + JSON.stringify(actualSeedAdmission));
    assert.equal(actualSeedAdmission.strategy, admission.mode,
      'The actual Store client must use the selected load admission.');
    const author = { sessionUuid: randomUUID(), name: 'Load fixture seeder' };
    // Real retained history reconciles the signed 2000-event fixture with eventless renewals.
    // These 250 comments are setup, not part of the original 1749 measured bulk mutations.
    // The changed initial dataset is not a direct comparison with old pre-growth runs.
    function seedHistory(created) {
      const id = created.target.id;
      const started = performance.now();
      const result = store.commentTask(id, { text: 'Preparatory retained history for ' + id }, {
        requestId: 'seed-history-' + id, actor: author,
        expectedRevision: created.revision, assignmentId: null,
      });
      setupHistoryMs.push(performance.now() - started);
      assert.equal(result.revision, 2);
      assert.equal(result.operation, 'comment');
      acknowledged.push(acknowledgement(result));
    }
    setStage('seeding');
    // Reserve task zero for a fresh same-request race across all thirty clients.
    for (let index = 1; index < TASKS; index++) {
      signal.throwIfAborted();
      const started = performance.now();
      const created = store.createTask({
        id: taskId(index), title: 'SQLite load task ' + index,
        acceptance: 'The isolated fixture task completes with retained history.',
      }, { requestId: 'seed-' + index, actor: author });
      acknowledged.push(acknowledgement(created));
      seedMs.push(performance.now() - started);
      seedHistory(created);
      await yieldTurn();
      signal.throwIfAborted();
    }

    parentSeedReplans = loadCounter.readReplans();
    setStage('client-startup');
    let firstWrite;
    const firstAcknowledgedWrite = new Promise(resolve => { firstWrite = resolve; });
    const onWrite = sample => {
      firstWrite();
      receivedBulkWrites++;
      if (scenario !== 'kill-dispatcher') return;
      if (faultEvidence) {
        try {
          if (grantAfterKill(sample.admissionGrantedNs, faultEvidence)) {
            const route = Object.hasOwn(routesAfterKill, sample.admissionRoute) ? sample.admissionRoute : 'unknown';
            routesAfterKill[route]++;
          }
        } catch (error) { bulkControl.abort(error); return; }
      }
      // Half of the original 1748 client writes; the takeover is the 1749th
      // measured mutation. No extra domain operation or pause is introduced.
      if (receivedBulkWrites === 874) {
        try {
          faultEvidence = { ...killDispatcher(), afterClientWrites: receivedBulkWrites };
          t.diagnostic('Load dispatcher kill: ' + JSON.stringify(faultEvidence));
        } catch (error) {
          bulkControl.abort(error);
        }
      }
    };
    for (let index = 0; index < CLIENTS; index++) {
      const clientOptions = scenario === 'mixed' && index % 2 === 1
        ? { ...options, writeAdmission: undefined } : options;
      clients.push(startClient(clientOptions,
        { sessionUuid: randomUUID(), name: 'Load client ' + index }, clock, onWrite, signal, scenario));
    }
    const ready = await within(Promise.allSettled(clients.map(client => client.ready)),
      30000, 'Thirty clients did not become ready.');
    assert.ok(ready.every(result => result.status === 'fulfilled'),
      'Client startup failures: ' + JSON.stringify(ready.filter(result => result.status === 'rejected').map(result => errorInfo(result.reason))));
    assert.equal(new Set(clients.map(client => client.pid)).size, CLIENTS);
    parentMemory.ready = processMemorySnapshot();
    const before = await phase(clients, 'observe', { taskId: taskId(1) });
    assert.ok(before.every(result => result.task.revision === 2 && result.task.assignment === null));

    setStage('same-request-race');
    clock = Date.now();
    const creations = await phase(clients, 'createReplayRace', {
      now: clock,
      input: { id: taskId(0), title: 'SQLite load task 0',
        acceptance: 'The isolated fixture task completes with retained history.' },
      context: { requestId: 'seed-0', actor: author },
    });
    assert.equal(creations.filter(result => result.replayed === false).length, 1);
    assert.equal(creations.filter(result => result.replayed === true).length, CLIENTS - 1);
    for (const creation of creations) assert.deepEqual(creation.result, creations[0].result);
    acknowledged.push(creations[0].ack);
    seedHistory(creations[0].result);
    assert.equal(setupHistoryMs.length, TASKS);
    t.diagnostic('Load setup outside measured population: ' + JSON.stringify({
      freshCreates: TASKS, realHistoryComments: setupHistoryMs.length,
      freshReceipts: TASKS * 2, seedRevision: 2, measuredBulkWrites: 1749,
      retainedEvents: EVENTS, retainedReceipts: RECEIPTS, eventlessRenewals: TASKS,
      dataset: '250 tasks with one preparatory retained comment each; no added warmup',
    }));

    setStage('competing-claim-race');
    clock = Date.now();
    // Creation/comment receipts omit assignmentGeneration; the next real claim needs it.
    const raceTask = store.getTask(taskId(0));
    const races = await phase(clients, 'race', {
      now: clock, taskId: raceTask.id, expectedRevision: raceTask.revision,
      assignmentId: raceTask.assignment?.id ?? null,
      assignmentGeneration: raceTask.assignmentGeneration,
    });
    const winners = races.map((result, index) => ({ ...result, index })).filter(result => result.status === 'won');
    assert.equal(winners.length, 1, 'Only one of thirty competing claims may succeed.');
    assert.equal(races.filter(result => result.status === 'lost').length, CLIENTS - 1);
    const winner = winners[0], successorIndex = (winner.index + 1) % CLIENTS;
    acknowledged.push(winner.ack);
    const firstAssignment = winner.result.result;
    const observed = await phase(clients, 'observe', { taskId: taskId(0) });
    for (const { task } of observed) {
      assert.equal(task.assignment.id, firstAssignment.assignmentId,
        'Every client must observe the same sole live holder.');
      assert.equal(task.assignment.generation, firstAssignment.assignmentGeneration);
      assert.equal(task.assignment.renewalNumber, 0);
      assert.deepEqual(task.assignment.holder, { ...clients[winner.index].actor, role: null });
    }

    if (scenario === 'kill-dispatcher') {
      killDispatcher = await prepareDispatcherKill(admission, clients.map(client => client.pid));
    }
    bulkReplanBaseline = clients.map(client => client.samples.casReplans?.latest ?? null);
    setStage('bulk-with-expiry');
    for (let index = 1; index < TASKS; index++) jobs[index % CLIENTS].push({ id: taskId(index), alreadyClaimed: false });
    const runs = new Array(CLIENTS), liveLoaders = new Set(), errors = [];
    const sampleCount = () => clients.reduce((sum, client) => sum + client.samples.acks.length, 0);
    const startBulk = (index, pauseAfterFirstWrite) => {
      signal.throwIfAborted();
      liveLoaders.add(index);
      runs[index] = clients[index].request('load', { now: clock, jobs: jobs[index], pauseAfterFirstWrite })
        .then(value => ({ status: 'fulfilled', value }), reason => ({ status: 'rejected', reason }))
        .finally(() => liveLoaders.delete(index));
    };
    const started = performance.now();
    bulkTimer = setTimeout(() => bulkControl.abort(Object.assign(
      new Error('Concurrent bulk phase exceeded ' + BULK_MS + ' ms.'), { code: 'BULK_TIMEOUT' })), BULK_MS);
    for (let index = 0; index < CLIENTS; index++) {
      if (index !== winner.index && index !== successorIndex) startBulk(index, true);
    }
    const earlyRuns = runs.filter(Boolean);
    let writesDuringLeaseCase = 0;
    try {
      await within(Promise.race([
        firstAcknowledgedWrite,
        Promise.all(earlyRuns).then(() => { throw new Error('All competing clients stopped before their first write.'); }),
      ]), 30000, 'No competing write before the lease-expiry case.');
      assert.ok(liveLoaders.size > 0, 'Expiry must begin during the competing workload.');
      const writesBeforeExpiry = sampleCount();
      // Short claim lease expires while normal sixty-second leases remain live.
      // IPC clock changes release the first-write gates and bulk writes continue.
      clock = Date.parse(firstAssignment.expiresAt);
      await phase(clients, 'advanceClock', { now: clock });
      assert.deepEqual(await clients[winner.index].request('expired', { now: clock, taskId: taskId(0) }),
        { fenced: true });
      takeoverClientIndex = successorIndex;
      takeover = await clients[successorIndex].request('takeover', { now: clock, taskId: taskId(0) });
      assert.notEqual(takeover.result.result.assignmentId, firstAssignment.assignmentId);
      assert.equal(takeover.result.result.assignmentGeneration, firstAssignment.assignmentGeneration + 1);
      assert.equal(takeover.result.actorId, clients[successorIndex].actor.sessionUuid);
      assert.equal(takeover.result.result.renewalNumber, 0);
      assert.deepEqual(await clients[winner.index].request('fenced', {
        now: clock, taskId: taskId(0), assignmentId: firstAssignment.assignmentId,
      }), { fenced: true, replayed: true });
      assert.equal(store.getTask(taskId(0)).assignment.id, takeover.result.result.assignmentId);
      writesDuringLeaseCase = sampleCount() - writesBeforeExpiry;
      assert.ok(writesDuringLeaseCase > 0, 'Other clients must acknowledge writes during the lease-expiry case.');
    } catch (error) {
      errors.push({ phase: 'expiry_during_load', ...errorInfo(error) });
    } finally {
      // Also release gates after an earlier failure; retain every original client's result.
      if (!signal.aborted) {
        const releases = await Promise.allSettled(clients.map(client => client.request('advanceClock', { now: clock })));
        for (let index = 0; index < releases.length; index++) {
          if (releases[index].status === 'rejected') errors.push({
            client: clients[index].pid, phase: 'clock_release', ...errorInfo(releases[index].reason),
          });
        }
      }
    }
    signal.throwIfAborted();
    if (takeover) jobs[successorIndex].unshift({ id: taskId(0), alreadyClaimed: true });
    startBulk(winner.index, false);
    startBulk(successorIndex, false);
    const settled = await Promise.all(runs);
    clearTimeout(bulkTimer);
    signal.throwIfAborted();
    const bulkMs = performance.now() - started;
    bulkElapsedMs = bulkMs;
    const results = [];
    for (let index = 0; index < settled.length; index++) {
      const result = settled[index], client = clients[index];
      if (result.status === 'rejected') {
        errors.push({ client: client.pid, phase: 'load_transport', ...errorInfo(result.reason) });
        continue;
      }
      results.push(result.value);
      for (const error of result.value.errors) errors.push({ client: client.pid, phase: 'load', ...error });
      try {
        assert.deepEqual(result.value.acks, client.samples.acks);
        assert.deepEqual(result.value.mutationMs, client.samples.mutationMs);
        assert.deepEqual(result.value.listMs, client.samples.listMs);
        assert.equal(result.value.writeAdmission?.strategy, client.selectedAdmission,
          'The measured client must retain its selected admission.');
        client.samples.writeAdmissionLast = result.value.writeAdmission;
      } catch (error) { errors.push({ client: client.pid, phase: 'sample_retention', ...errorInfo(error) }); }
    }
    const bulkAcks = [...(takeover ? [takeover.ack] : []), ...clients.flatMap(client => client.samples.acks)];
    const groups = mutationGroups();
    const mutations = groups.flatMap(group => group.mutationMs);
    const lists = clients.flatMap(client => client.samples.listMs);
    const measured = {
      backend: 'sqlite', writeAdmission: admission.mode, scenario,
      selectedClientAdmissions: clients.map(client => client.selectedAdmission),
      faultEvidence, routesAfterKill,
      shortFixture: true, complete: errors.length === 0, clients: CLIENTS, tasks: TASKS,
      acknowledgedBulkWrites: bulkAcks.length, writesDuringLeaseCase, bulkMs: Math.round(bulkMs),
      bulkCompletionMarginMs: BULK_MS - bulkMs,
      setupHistoryComments: setupHistoryMs.length, expectedRetainedEvents: EVENTS,
      expectedRetainedReceipts: RECEIPTS, expectedEventlessRenewals: TASKS,
      writesPerSecond: bulkAcks.length * 1000 / bulkMs,
      ...summarizeMutationLatency(groups),
      listP95Ms: percentile(lists, .95), listP99Ms: percentile(lists, .99),
    };
    printSamples();
    t.diagnostic('Storage short-fixture measurements (partial when complete=false): ' + JSON.stringify(measured));
    if (errors.length) t.diagnostic('All collected load errors: ' + JSON.stringify(errors));

    setStage('closing-clients');
    const closing = await Promise.allSettled(clients.map(async client => {
      await client.request('close');
      return within(client.exit, 5000, 'Client did not exit after close.');
    }));
    for (let index = 0; index < closing.length; index++) {
      const result = closing[index];
      if (result.status === 'rejected') errors.push({ client: clients[index].pid, phase: 'close', ...errorInfo(result.reason) });
      else if (result.value.code !== 0 || result.value.signal !== null) errors.push({ client: clients[index].pid, phase: 'close', ...result.value });
    }
    const finalReplans = replanCounts();
    t.diagnostic('Load CAS_CONFLICT replan counts: ' + JSON.stringify(finalReplans));
    t.diagnostic('Load actual admission by client: ' + JSON.stringify(clients.map((client, index) => ({
      client: index, pid: client.pid, ready: client.samples.writeAdmissionReady,
      last: client.samples.writeAdmissionLast, close: client.samples.writeAdmissionClose,
    }))));
    assert.equal(errors.length, 0, 'Collected workload failures: ' + JSON.stringify(errors));
    if (scenario === 'kill-dispatcher') {
      assert.equal(faultEvidence?.signal, 'SIGKILL', 'The original dispatcher must actually receive the one kill signal.');
      assert.equal(faultEvidence.afterClientWrites, 874, 'Kill must occur halfway through the unchanged bulk population.');
      assert.equal(routesAfterKill.unknown, 0, 'Every post-signal grant must retain its actual admission route.');
      assert.ok(routesAfterKill.D > 0, 'At least one actual direction-D grant must occur after the kill signal, regardless of IPC delivery or delayed cleanup.');
      assert.equal(clients.reduce((sum, client) => sum + client.samples.admissionRoutes.length, 0), 1748);
    }
    if (scenario === 'mixed') {
      assert.equal(clients.filter(client => client.selectedAdmission === 'g').length, 15);
      assert.equal(clients.filter(client => client.selectedAdmission === 'current').length, 15);
    }
    assert.equal(finalReplans.complete, true, 'All thirty workers must retain terminal replan counters.');
    assert.ok(clients.every(client => client.samples.memory.ready && client.samples.memory.load &&
      client.samples.memory.close), 'All thirty workers must retain ready, load and terminal memory observations.');
    assert.ok(Number.isSafeInteger(finalReplans.bulkReplans) && finalReplans.bulkReplans >= 0);
    assert.equal(results.length, CLIENTS);
    assert.equal(new Set(results.map(result => result.pid)).size, CLIENTS);
    assert.ok(results.every(result => result.acks.length > 0), 'Every client must perform actual writes.');
    const completed = results.flatMap(result => result.completed);
    assert.equal(completed.length, TASKS);
    assert.equal(new Set(completed).size, TASKS);
    assert.equal(results.reduce((sum, result) => sum + result.replays, 0), TASKS);
    assert.equal(bulkAcks.length, 1749);
    assert.equal(mutations.length, bulkAcks.length);
    assert.equal(measured.samplesByClient.length, CLIENTS);
    for (const client of measured.samplesByClient) {
      assert.equal(client.writes, clients[client.client].samples.acks.length + Number(Boolean(takeover && client.client === takeoverClientIndex)));
    }
    assert.equal(lists.length, TASKS);
    acknowledged.push(...bulkAcks);

    setStage('verifying-retained-authority');
    store.close();
    store = openStore({ ...options, initialize: false, now: () => clock });
    const finalTasks = [];
    let page = readTaskInventory(options, { limit: 100 });
    const snapshotId = page.snapshotId;
    for (;;) {
      finalTasks.push(...page.tasks);
      assert.equal(page.total, TASKS);
      if (page.nextOffset === null) break;
      await yieldTurn();
      signal.throwIfAborted();
      page = readTaskInventory(options, { limit: 100, offset: page.nextOffset, snapshotId });
    }
    assert.equal(finalTasks.length, TASKS);
    assert.equal(new Set(finalTasks.map(task => task.id)).size, TASKS);
    for (const task of finalTasks) {
      assert.equal(task.state, 'completed', 'Inventory state for ' + task.id);
      assert.equal(task.revision, 8, 'Inventory revision for ' + task.id);
    }
    for (let index = 0; index < TASKS; index++) {
      const task = store.getTask(taskId(index));
      assert.equal(task.state, 'completed', task.id);
      assert.equal(task.revision, 8, task.id);
      assert.equal(task.assignment.renewalNumber, 1, task.id);
      assert.equal(task.comments.length, index === 0 ? 4 : 5, task.id);
      assert.equal(task.comments[0].text, 'Preparatory retained history for ' + task.id);
      if (index % 8 === 0) {
        await yieldTurn();
        signal.throwIfAborted();
      }
    }
    const events = [];
    let afterSeq = 0;
    for (;;) {
      const batch = store.events({ afterSeq, limit: 1000 });
      events.push(...batch.items);
      if (!batch.hasMore) break;
      assert.ok(batch.nextSeq > afterSeq);
      afterSeq = batch.nextSeq;
      await yieldTurn();
      signal.throwIfAborted();
    }
    assert.equal(events.length, EVENTS, 'Rejected commands, replays and renewals must add no extra events.');
    assert.equal(acknowledged.length, RECEIPTS);
    const byRequest = new Map(acknowledged.map(item => [item.requestId, item]));
    const eventAcks = acknowledged.filter(item => item.eventSeq !== null);
    const renewalAcks = acknowledged.filter(item => item.eventSeq === null);
    const bySequence = new Map(eventAcks.map(item => [item.eventSeq, item]));
    assert.equal(byRequest.size, RECEIPTS);
    assert.equal(eventAcks.length, EVENTS);
    assert.equal(bySequence.size, EVENTS);
    assert.equal(renewalAcks.length, TASKS);
    assert.equal(new Set(renewalAcks.map(item => item.taskId)).size, TASKS);
    for (const ack of renewalAcks) {
      assert.equal(ack.operation, 'renew');
      assert.equal(ack.revision, ack.taskId === taskId(0) ? 4 : 3,
        'Renewal retains the original task revision.');
    }
    for (let index = 0; index < EVENTS; index++) {
      const event = events[index], ack = bySequence.get(index + 1);
      assert.ok(ack, 'Missing acknowledged event sequence ' + (index + 1));
      assert.equal(event.seq, index + 1);
      assert.equal(event.taskId, ack.taskId);
      assert.equal(event.details.requestId, ack.requestId);
      assert.equal(event.afterRevision, ack.revision);
      assert.equal(event.action, ack.operation === 'finish' ? 'technical_acceptance' : ack.operation);
    }
    for (let index = 0; index < acknowledged.length; index++) {
      const ack = acknowledged[index], receipt = store.getRequest(ack.requestId);
      assert.ok(receipt, 'Lost acknowledged request ' + ack.requestId);
      assert.equal(receipt.result.requestId, ack.requestId);
      assert.equal(receipt.result.operation, ack.operation);
      assert.equal(receipt.result.eventSeq, ack.eventSeq);
      assert.deepEqual(receipt.result.target, { kind: 'task', id: ack.taskId });
      assert.equal(receipt.result.revision, ack.revision);
      assert.equal(Object.hasOwn(receipt.result, 'task'), false);
      if (ack.operation === 'renew') assert.equal(receipt.result.result.renewalNumber, 1);
      if (index % 8 === 0) {
        await yieldTurn();
        signal.throwIfAborted();
      }
    }
    t.diagnostic('Reopened authority retains exactly 250 completed revision8 tasks, 2000 events and 2250 short receipts including 250 eventless renewals.');
    // Latency is report-only in `npm test`; correctness above is always enforced.
    // test/support/measurement/sqlite-load-latency.test.mjs enforces the thresholds below.
    t.diagnostic('Latency report: ' + JSON.stringify({
      worstClientMutationP95Ms: measured.worstClientP95?.mutationP95Ms,
      worstClientMutationP99Ms: measured.worstClientP99?.mutationP99Ms,
      writesPerSecond: measured.writesPerSecond, listP95Ms: measured.listP95Ms, listP99Ms: measured.listP99Ms }));
    if (process.env.NOMERA_SHIFT_SQLITE_LOAD_ENFORCE_LATENCY === '1') {
      assertMutationLatency(measured);
      assert.ok(measured.writesPerSecond >= 20, 'Throughput below20 writes/s: ' + measured.writesPerSecond);
      assert.ok(measured.listP95Ms <= 250, 'List p95 exceeds250ms: ' + measured.listP95Ms);
      assert.ok(measured.listP99Ms <= 1000, 'List p99 exceeds1s: ' + measured.listP99Ms);
    }
    setStage('complete');
    bodyElapsedMs = performance.now() - callbackStarted;
  });
