import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { setImmediate as drain } from 'node:timers/promises';

const [{ Client }, { InMemoryTransport }, { serveStdio }] = await Promise.all([
  import('@modelcontextprotocol/client'),
  import('@modelcontextprotocol/server'),
  import('@modelcontextprotocol/server/stdio'),
]);
const [{ createCallerBoundServer }, { initializeProject, taskStoreOptions }, { openStore }] = await Promise.all([
  import('../../src/mcp-server.mjs'), import('../../src/profile-composition.mjs'),
  import('../../src/store.mjs'),
]);

const MiB = 1024 * 1024;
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

// npm test waits for the ordinary test process and both output streams to close
// before running this unchanged warm case in its own test process.
test('M13: warm caller adapter handles 2 KiB in-memory results within 10/50 ms',
  { timeout: 120000 }, async t => {
    const WARMUP = 100, MEASURED = 1000, TOOL = 'shift_tasks_comment';
    const metrics = {
      platform: process.platform, arch: process.arch, node: process.version,
      cpus: os.availableParallelism(), resultBytes: 0, warmupCalls: 0, measuredCalls: 0,
      includes: 'SDK, normalization, live profile and scope I/O; no backend or persistent detail I/O',
      sent: 0, replied: 0, serviceOpens: 0, serviceCloses: 0, detailWrites: 0,
      maxFrameBytes: 0, peakSampledRss: 0, errors: [], cleanupErrors: [], samples: [],
    };
    const pending = new Set(), times = [];
    let root, setupStore, server, client, wire, serverWire, serving, channel, lastFrame;
    let primaryError;
    // Same-call observations only: no extra requests or changes to acceptance.
    const timingNames = ['start', 'send', 'store', 'commandEnter', 'commandReturn',
      'detailFactory', 'detailWrite', 'storeClose', 'response', 'finish'];
    const timingCpuNames = ['start', 'store', 'commandReturn', 'response', 'finish'];
    const timingLimit = WARMUP + MEASURED, timingRecords = [], timingById = new Map();
    const timingIssues = { recordLimit: 0, idLimit: 0, overlap: 0, unboundSend: 0,
      invalidId: 0, duplicateId: 0, pendingAmbiguity: 0, unboundStore: 0,
      unboundDetail: 0, unmatchedResponse: 0 };
    const timingFaults = { begin: 0, start: 0, mark: 0, send: 0, capture: 0,
      response: 0, finish: 0, end: 0, report: 0 };
    const timingReport = { schema: 'm13-warm-same-call-v1', status: 'collecting',
      clocks: { wall: 'performance.now milliseconds relative to the original call start',
        cpu: 'process.cpuUsage cumulative process-wide user/system microseconds',
        note: 'Adjacent snapshots include observer overhead and other process threads; not exclusive stage CPU.' },
      limits: { records: timingLimit, rpcIds: timingLimit, slowest: 64,
        representatives: 3, detailedMeasured: 67 },
      issues: timingIssues, faults: timingFaults };
    metrics.sameCallTiming = timingReport;
    let timingActive = null;
    const timingFault = (site, record) => {
      // Diagnostic failures are data, never a replacement for the product error.
      try { timingFaults[site]++; if (record) record.faults++; } catch {}
    };
    const timingMark = (record, name, withCpu = false, wallMs) => {
      if (!record) return;
      try {
        const point = record.marks[name];
        point.count++;
        if (record.finished) point.late++;
        if (point.count !== 1) return; // Retain the first mark; expose repeats.
        if (record.startedMs === null) { timingFault('mark', record); return; }
        point.wallMs = wallMs ?? performance.now() - record.startedMs;
        if (withCpu) {
          const cpu = process.cpuUsage();
          point.userMicros = cpu.user; point.systemMicros = cpu.system;
        }
      } catch { timingFault('mark', record); }
    };
    const timingBegin = (stage, index) => {
      try {
        const previous = timingActive;
        timingActive = null;
        if (timingRecords.length >= timingLimit) { timingIssues.recordLimit++; return null; }
        const record = { stage, index, rpcId: null, hasRpcId: false, bindings: 0,
          startedMs: null, elapsedMs: null, finished: false, ambiguous: false,
          rejectedBoundaries: 0, responseWithoutPending: 0, faults: 0,
          marks: Object.fromEntries(timingNames.map(name => [name,
            { count: 0, late: 0, wallMs: null, userMicros: null, systemMicros: null }])) };
        if (previous) {
          timingIssues.overlap++; previous.ambiguous = true; record.ambiguous = true;
        }
        timingRecords.push(record); timingActive = record;
        return record;
      } catch { timingFault('begin'); return null; }
    };
    const timingStart = (record, started) => {
      if (!record) return;
      try { record.startedMs = started; timingMark(record, 'start', true, 0); }
      catch { timingFault('start', record); }
    };
    const timingSend = id => {
      try {
        const record = timingActive;
        if (!record) { timingIssues.unboundSend++; return; }
        timingMark(record, 'send'); record.bindings++;
        if (record.finished || record.hasRpcId) { record.ambiguous = true; return; }
        if (typeof id !== 'string' && !(typeof id === 'number' && Number.isFinite(id))) {
          timingIssues.invalidId++; record.ambiguous = true; return;
        }
        record.rpcId = id; record.hasRpcId = true;
        if (timingById.has(id)) {
          timingIssues.duplicateId++; timingById.get(id).ambiguous = true;
          record.ambiguous = true; return;
        }
        if (timingById.size >= timingLimit) {
          timingIssues.idLimit++; record.ambiguous = true; return;
        }
        timingById.set(id, record);
        if (pending.size !== 1 || !pending.has(id)) {
          timingIssues.pendingAmbiguity++; record.ambiguous = true;
        }
      } catch { timingFault('send', timingActive); }
    };
    const timingCapture = name => {
      try {
        const record = timingActive;
        if (!record || record.finished || record.ambiguous || !record.hasRpcId
          || pending.size !== 1 || !pending.has(record.rpcId)
          || timingById.get(record.rpcId) !== record) {
          timingIssues[name === 'store' ? 'unboundStore' : 'unboundDetail']++;
          if (record) { record.rejectedBoundaries++; record.ambiguous = true; }
          return null;
        }
        timingMark(record, name, name === 'store');
        return record;
      } catch { timingFault('capture', timingActive); return null; }
    };
    const timingResponse = (id, matchedPending) => {
      let record;
      try {
        record = timingById.get(id);
        if (!record) {
          if (id !== undefined && timingRecords.length) timingIssues.unmatchedResponse++;
          return;
        }
        timingMark(record, 'response', true);
        if (!matchedPending) {
          record.responseWithoutPending++; record.ambiguous = true;
        }
      } catch { timingFault('response', record); }
    };
    const timingFinish = (record, elapsed, onlyMissing = false) => {
      if (!record) return;
      try {
        record.elapsedMs = elapsed;
        if (onlyMissing && record.finished) return;
        timingMark(record, 'finish', true, elapsed); record.finished = true;
      } catch { timingFault('finish', record); }
    };
    const timingEnd = record => {
      try {
        if (timingActive === record) timingActive = null;
        else if (record) { timingIssues.overlap++; record.ambiguous = true; }
      } catch { timingFault('end', record); }
    };
    const reportTiming = () => {
      try {
        const validity = record => {
          const missing = timingNames.filter(name => record.marks[name].count === 0
            || !Number.isFinite(record.marks[name].wallMs));
          const missingCpu = timingCpuNames.filter(name =>
            !Number.isFinite(record.marks[name].userMicros)
            || !Number.isFinite(record.marks[name].systemMicros));
          const duplicate = timingNames.filter(name => record.marks[name].count > 1);
          const late = timingNames.filter(name => record.marks[name].late > 0);
          const outsideCall = Number.isFinite(record.elapsedMs)
            ? timingNames.filter(name => Number.isFinite(record.marks[name].wallMs)
              && (record.marks[name].wallMs < 0 || record.marks[name].wallMs > record.elapsedMs))
            : null;
          const order = missing.length ? null : timingCpuNames.every((name, i) => i === 0
            || record.marks[name].wallMs >= record.marks[timingCpuNames[i - 1]].wallMs);
          const cpuOrder = missingCpu.length ? null : timingCpuNames.every((name, i) => i === 0
            || (record.marks[name].userMicros >= record.marks[timingCpuNames[i - 1]].userMicros
              && record.marks[name].systemMicros >= record.marks[timingCpuNames[i - 1]].systemMicros));
          const complete = record.finished && Number.isFinite(record.elapsedMs)
            && missing.length === 0 && missingCpu.length === 0;
          const unambiguous = record.hasRpcId && record.bindings === 1 && !record.ambiguous
            && duplicate.length === 0 && late.length === 0 && record.faults === 0;
          return { complete, unambiguous, missing, missingCpu, duplicate, late,
            outsideCall, order, cpuOrder, bindings: record.bindings,
            rejectedBoundaries: record.rejectedBoundaries,
            responseWithoutPending: record.responseWithoutPending, faults: record.faults,
            validSpans: complete && unambiguous && outsideCall?.length === 0 && order && cpuOrder };
        };
        const checked = timingRecords.map(record => ({ record, validity: validity(record) }));
        const measured = checked.filter(item => item.record.stage === 'measured');
        const rankingComplete = measured.every(item => Number.isFinite(item.record.elapsedMs));
        // Do not exclude errors or incomplete markers from the observed population.
        const ordered = measured.slice().sort((a, b) => {
          const left = Number.isFinite(a.record.elapsedMs) ? a.record.elapsedMs : Infinity;
          const right = Number.isFinite(b.record.elapsedMs) ? b.record.elapsedMs : Infinity;
          return left - right || a.record.index - b.record.index;
        });
        const representatives = rankingComplete && ordered.length
          ? [0.5, 0.95, 0.99].map(fraction => ({
            fraction, rank: Math.ceil(ordered.length * fraction),
            index: ordered[Math.ceil(ordered.length * fraction) - 1].record.index })) : [];
        const selected = new Set(ordered.slice(-64).map(item => item.record.index));
        for (const item of representatives) selected.add(item.index);
        const span = (record, from, to) => ({
          wallMs: record.marks[to].wallMs - record.marks[from].wallMs,
          userMicros: record.marks[to].userMicros - record.marks[from].userMicros,
          systemMicros: record.marks[to].systemMicros - record.marks[from].systemMicros,
        });
        const samples = ordered.flatMap((item, index) => {
          const { record, validity: checkedRecord } = item;
          if (!selected.has(record.index)) return [];
          return [{ stage: record.stage, index: record.index,
            rpcId: record.hasRpcId ? record.rpcId : null,
            rank: rankingComplete ? index + 1 : null,
            startedMs: record.startedMs, elapsedMs: record.elapsedMs,
            error: metrics.errors.some(error => error.stage === record.stage && error.index === record.index),
            validity: checkedRecord, marks: record.marks,
            spans: checkedRecord.validSpans ? {
              beforeStore: span(record, 'start', 'store'),
              dispatch: span(record, 'store', 'commandReturn'),
              outputAndResponse: span(record, 'commandReturn', 'finish'),
              outputToReply: span(record, 'commandReturn', 'response'),
              replyToCompletion: span(record, 'response', 'finish'),
            } : null }];
        });
        Object.assign(timingReport, {
          status: 'reported', observed: { records: timingRecords.length,
            warmup: checked.filter(item => item.record.stage === 'warmup').length,
            measured: measured.length,
            completedIntervals: checked.filter(item => item.record.finished).length,
            completeMarkers: checked.filter(item => item.validity.complete).length,
            ambiguous: checked.filter(item => !item.validity.unambiguous).length,
            missingMarkers: checked.filter(item => item.validity.missing.length).length,
            missingCpu: checked.filter(item => item.validity.missingCpu.length).length,
            duplicateMarkers: checked.filter(item => item.validity.duplicate.length).length,
            lateMarkers: checked.filter(item => item.validity.late.length).length },
          rpcIds: timingById.size,
          selection: { population: 'all observed measured calls, including errors and incomplete markers',
            expectedCount: MEASURED, observedCount: measured.length,
            fullPopulationObserved: measured.length === MEASURED, rankingComplete,
            unrankable: rankingComplete ? null : 'Missing elapsed values sort last; ranks and representatives are unavailable.',
            representatives, retainedCount: samples.length,
            omittedCount: measured.length - samples.length },
          spans: 'Broad wall boundaries only, not pure stages or causal attribution.',
          samples,
        });
      } catch {
        timingFault('report');
        timingReport.status = 'diagnostic-report-failed';
      }
    };
    const memory = label => {
      const rss = process.memoryUsage().rss;
      metrics.peakSampledRss = Math.max(metrics.peakSampledRss, rss);
      if (label) metrics.samples.push({ label, rss });
    };
    const resources = () => {
      const snapshot = { wirePending: pending.size };
      for (const [label, peer] of [['client', client], ['server', server]]) {
        for (const field of protocolMaps) {
          assert.ok(peer[field] instanceof Map, 'Pinned SDK must expose ' + label + '.' + field);
          snapshot[label + '.' + field] = peer[field].size;
        }
        assert.ok(peer._pendingDebouncedNotifications instanceof Set);
        snapshot[label + '.notifications'] = peer._pendingDebouncedNotifications.size;
      }
      assert.ok(channel?._pendingRequests instanceof Set);
      assert.ok(Array.isArray(channel?._drainWaiters));
      snapshot.channelPending = channel._pendingRequests.size;
      snapshot.drainWaiters = channel._drainWaiters.length;
      for (const [name, count] of Object.entries(snapshot)) {
        assert.equal(count, 0, 'Completed warm calls retained ' + name);
      }
      return snapshot;
    };
    try {
      const setupStarted = performance.now();
      root = fs.realpathSync.native(fs.mkdtempSync(path.join(
        fs.realpathSync.native(os.tmpdir()), 'shift-mcp-warm-')));
      const profile = initializeProject(root, { id: 'm13-warm-fixture' });
      // Initialize a valid authority before timing; the injected port below
      // does not open or query this database during either call loop.
      setupStore = openStore({ ...taskStoreOptions(profile), initialize: true });
      setupStore.close(); setupStore = undefined;
      const input = {
        taskId: 'm13-warm-task', requestId: randomUUID(), expectedRevision: 1,
        assignmentId: null, assignmentGeneration: 0, text: 'Warm adapter fixture.',
      };
      const canned = {
        result: { requestId: input.requestId, eventSeq: 1,
          task: { id: input.taskId, revision: 2, state: 'open',
            assignmentGeneration: 0, title: '', comments: [] } },
        replayed: true,
      };
      canned.result.task.title = 'a'.repeat(2048 - (jsonBytes(canned.result) - 1));
      metrics.resultBytes = jsonBytes(canned.result) - 1;
      assert.equal(metrics.resultBytes, 2048);
      server = createCallerBoundServer({
        projectPath: root, actor: ACTOR, env: {},
        taskStore: () => {
          const trace = timingCapture('store');
          metrics.serviceOpens++;
          return {
            commentTask: () => {
              timingMark(trace, 'commandEnter');
              timingMark(trace, 'commandReturn', true);
              return canned;
            },
            close: () => {
              timingMark(trace, 'storeClose');
              metrics.serviceCloses++;
            },
          };
        },
        taskDetailWriter: () => {
          const trace = timingCapture('detailFactory');
          return () => {
            timingMark(trace, 'detailWrite');
            metrics.detailWrites++;
            return 'details:00000000-0000-4000-8000-000000000001';
          };
        },
      });
      [wire, serverWire] = InMemoryTransport.createLinkedPair();
      const send = wire.send.bind(wire), reply = serverWire.send.bind(serverWire);
      wire.send = (frame, ...rest) => {
        if (frame.method === 'tools/call') { pending.add(frame.id); metrics.sent++; }
        if (frame.method === 'tools/call') timingSend(frame.id);
        return send(frame, ...rest);
      };
      serverWire.send = (frame, ...rest) => {
        if (pending.delete(frame.id)) {
          timingResponse(frame.id, true);
          metrics.replied++;
          metrics.maxFrameBytes = Math.max(metrics.maxFrameBytes, jsonBytes(frame));
          lastFrame = frame; // Only this call; cleared in its finally block.
        } else {
          timingResponse(frame.id, false);
        }
        return reply(frame, ...rest);
      };
      client = new Client({ name: 'm13-warm-adapter', version: '1' }, {
        capabilities: {}, versionNegotiation: { mode: { pin: '2026-07-28' } },
      });
      serving = await serveStdio(() => server, { transport: serverWire });
      await bounded(client.connect(wire));
      assert.equal(client.getProtocolEra(), 'modern');
      channel = server._transport;
      metrics.setupMs = performance.now() - setupStarted;
      memory('ready');

      const call = async (stage, index) => {
        const trace = timingBegin(stage, index);
        lastFrame = null;
        const started = performance.now();
        timingStart(trace, started);
        let elapsed;
        try {
          const result = await client.callTool({ name: TOOL, arguments: input },
            { timeout: 30000, signal: t.signal });
          elapsed = performance.now() - started;
          timingFinish(trace, elapsed);
          assert.ok(lastFrame, 'An actual SDK reply is required.');
          assert.equal(lastFrame.error, undefined);
          assert.ok(jsonBytes(lastFrame) <= 2048);
          assert.equal(result.isError, undefined);
          const value = JSON.parse(result.content[0].text);
          assert.equal(value.ok, true, JSON.stringify(value));
          assert.equal(value.committed, true);
          assert.equal(value.replayed, true);
          assert.equal(value.detail, 'details:00000000-0000-4000-8000-000000000001');
        } catch (error) {
          metrics.errors.push({ stage, index, name: error.name, code: error.code,
            message: String(error.message ?? error) });
        } finally {
          elapsed ??= performance.now() - started;
          timingFinish(trace, elapsed, true);
          if (stage === 'measured') { times.push(elapsed); metrics.measuredCalls++; }
          else metrics.warmupCalls++;
          lastFrame = null;
          timingEnd(trace);
          memory();
        }
        if (t.signal.aborted) throw t.signal.reason;
      };
      for (let index = 0; index < WARMUP; index++) await call('warmup', index);
      await drain();
      metrics.warmResources = resources();
      memory('warm');
      for (let index = 0; index < MEASURED; index++) await call('measured', index);
      await drain();
      metrics.measuredResources = resources();
      memory('measured');
      times.sort((a, b) => a - b);
      metrics.p95Ms = times[Math.ceil(times.length * 0.95) - 1];
      metrics.p99Ms = times[Math.ceil(times.length * 0.99) - 1];
      assert.equal(metrics.warmupCalls, WARMUP);
      assert.equal(metrics.measuredCalls, MEASURED);
      for (const field of ['sent', 'replied', 'serviceOpens', 'serviceCloses', 'detailWrites']) {
        assert.equal(metrics[field], WARMUP + MEASURED, field + ' must count every call');
      }
      assert.equal(metrics.errors.length, 0, JSON.stringify(metrics.errors));
      assert.ok(metrics.p95Ms <= 10, 'Warm adapter p95 exceeded 10 ms: ' + metrics.p95Ms);
      assert.ok(metrics.p99Ms <= 50, 'Warm adapter p99 exceeded 50 ms: ' + metrics.p99Ms);
    } catch (error) {
      primaryError = error;
      throw error;
    } finally {
      for (const close of [() => client?.close(),
        () => serving ? serving.close() : server?.close(),
        () => wire?.close(), () => serverWire?.close()]) {
        try { await bounded(Promise.resolve().then(close)); }
        catch (error) { metrics.cleanupErrors.push(String(error.stack ?? error)); }
      }
      try {
        await drain();
        if (client && server && channel) {
          metrics.closedResources = resources();
          for (const peer of [client, server]) assert.equal(peer.transport, undefined);
        }
        for (const transport of [wire, serverWire].filter(Boolean)) {
          assert.equal(transport._closed, true);
          assert.equal(transport._otherTransport, undefined);
          assert.equal(transport._messageQueue.length, 0);
        }
      } catch (error) { metrics.cleanupErrors.push(String(error.stack ?? error)); }
      try { setupStore?.close(); }
      catch (error) { metrics.cleanupErrors.push(String(error.stack ?? error)); }
      if (root) {
        try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
        catch (error) { metrics.cleanupErrors.push(String(error.stack ?? error)); }
      }
      reportTiming();
      memory('closed');
      metrics.processPeakRss = process.resourceUsage().maxRSS * 1024;
      t.diagnostic('M13_WARM_ADAPTER ' + JSON.stringify(metrics));
      if (!primaryError) {
        assert.equal(metrics.cleanupErrors.length, 0, JSON.stringify(metrics.cleanupErrors));
        assert.ok(metrics.samples.every(sample => sample.rss <= 512 * MiB),
          'S00 steady control-process RSS remains at most 512 MiB.');
        assert.ok(Math.max(metrics.peakSampledRss, metrics.processPeakRss) <= 1024 * MiB,
          'S00 peak control-process RSS remains at most 1 GiB.');
      }
    }
  });