import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { readJsonFile, readJsonSnapshot, writeJsonFile, writeImmutableJson, hashFileSnapshot } from '../../../src/paths.mjs';
import { loadProject } from '../../../src/profile-composition.mjs';

// Opt-in through test:measurement, not the ordinary functional-suite glob.
// Fixed sample counts and targets: retain a failed run; do not retry for a better result.
const MiB = 1024 * 1024, PHASE_MS = 60000, WARMUP = 10, SAMPLES = 100;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const environment = () => ({
  node: process.version, v8: process.versions.v8, uv: process.versions.uv,
  platform: process.platform, arch: process.arch, osRelease: os.release(),
  cpu: os.cpus()[0]?.model ?? 'unknown', parallelism: os.availableParallelism(),
  totalMemoryBytes: os.totalmem(),
});

function fixture(t) {
  const base = fs.realpathSync.native(process.env.MEASUREMENT_TEST_TMPDIR || os.tmpdir());
  const root = fs.mkdtempSync(path.join(base, 'shift-m12-measure-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  return root;
}
function phaseBudget() {
  const started = performance.now(), deadline = started + PHASE_MS;
  return {
    started,
    context: Object.freeze({ remainingMs: () => Math.max(0, Math.floor(deadline - performance.now())) }),
    check() {
      assert.ok(performance.now() < deadline, 'The original 60 s phase budget expired; no additional operation admitted');
    },
  };
}
function distribution(values) {
  if (values.length === 0) return { count: 0, p95Ms: null, p99Ms: null };
  const sorted = [...values].sort((a, b) => a - b);
  const rank = p => sorted[Math.ceil(p * sorted.length) - 1];
  return { count: values.length, minMs: sorted[0], medianMs: rank(0.5),
    p95Ms: rank(0.95), p99Ms: rank(0.99), maxMs: sorted.at(-1),
    sumMs: values.reduce((sum, value) => sum + value, 0) };
}
function report(t, name, details) {
  t.diagnostic(JSON.stringify({ workload: name, runtime: environment(),
    scope: 'This runtime and temporary filesystem; reference-machine and other-platform acceptance are separate',
    ...details }));
}
function latency(t, name, phase, data, invoke, verify, after = () => {}) {
  const samples = [], warmup = [];
  let stage = 'warmup', index = 0, admittedCalls = 0, failedCallDurationMs = null;
  try {
    for (stage of ['warmup', 'measured']) {
      for (index = 0; index < (stage === 'warmup' ? WARMUP : SAMPLES); index += 1) {
        phase.check();
        const started = performance.now();
        let result;
        admittedCalls += 1;
        try { result = invoke(phase.context, index, stage); }
        catch (error) { failedCallDurationMs = performance.now() - started; throw error; }
        const elapsed = performance.now() - started;
        // Validation and removal are outside the latency interval, inside the same phase budget.
        verify(result);
        after(result);
        phase.check();
        (stage === 'warmup' ? warmup : samples).push(elapsed);
      }
    }
  } catch (error) {
    report(t, name, { status: 'incomplete', data, phaseBudgetMs: PHASE_MS,
      warmupCompleted: warmup.length, samplesCompleted: samples.length, admittedCalls,
      stoppingStage: stage, stoppingIndex: index, failedCallDurationMs,
      error: { code: error?.code ?? null, message: error?.message ?? String(error) },
      sampleDurationsMs: samples, elapsedPhaseMs: performance.now() - phase.started });
    throw error;
  }
  const stats = distribution(samples);
  report(t, name, { status: 'measured', data, phaseBudgetMs: PHASE_MS,
    warmupCalls: WARMUP, measuredCalls: SAMPLES, admittedCalls,
    warmupDurationMs: warmup.reduce((sum, value) => sum + value, 0),
    elapsedPhaseMs: performance.now() - phase.started, ...stats,
    sampleDurationsMs: samples, quantiles: 'nearest rank; all 100 validated samples',
    interval: 'Synchronous public call only; validation and owned-file cleanup excluded',
    cache: 'Warm filesystem/cache after the declared warmups; no cache eviction or forced GC' });
  return stats;
}
function jsonDataset() {
  const value = { schemaVersion: 1, title: 'M12 Ø 😀', numbers: [0, -1.5, 1e20],
    record: { enabled: true, absent: null, labels: ['plain', 'line\nquote"'] }, padding: '' };
  const empty = Buffer.byteLength(JSON.stringify(value, null, 2) + '\n');
  value.padding = 'p'.repeat(MiB - empty);
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
  assert.equal(bytes.length, MiB);
  return { value, bytes, sha256: sha256(bytes),
    description: { bytes: MiB, layout: 'ordinary key order, two spaces and one LF',
      unicodeAndEscapes: true, paddingCharacters: value.padding.length, sha256: sha256(bytes) } };
}

test('M12 measurement: read and digest 1 MiB JSON', { timeout: PHASE_MS }, t => {
  const phase = phaseBudget(), root = fixture(t), data = jsonDataset(), file = path.join(root, 'input.json');
  fs.writeFileSync(file, data.bytes, { flag: 'wx' });
  const stats = latency(t, 'readJsonSnapshot 1 MiB', phase, data.description,
    operationContext => readJsonSnapshot(file, { root, maxBytes: MiB, operationContext }),
    result => {
      assert.equal(result.bytes, MiB); assert.equal(result.sha256, data.sha256);
      assert.deepEqual(result.value, data.value);
    });
  assert.ok(stats.p95Ms <= 50, 'Read + digest p95 exceeds 50 ms: ' + stats.p95Ms);
  assert.ok(stats.p99Ms <= 200, 'Read + digest p99 exceeds 200 ms: ' + stats.p99Ms);
});

for (const immutable of [false, true]) {
  test('M12 measurement: ' + (immutable ? 'immutable' : 'replaceable') + ' publication of 1 MiB JSON',
    { timeout: PHASE_MS }, t => {
      const phase = phaseBudget(), root = fixture(t), data = jsonDataset(), file = path.join(root, 'record.json');
      const stats = latency(t, (immutable ? 'immutable' : 'replaceable') + ' publication 1 MiB',
        phase, data.description,
        operationContext => writeJsonFile(file, data.value, { root, maxBytes: MiB, immutable, operationContext }),
        result => {
          assert.equal(result.file, file); assert.equal(result.bytes, MiB); assert.equal(result.published, true);
          assert.equal(result.warning, undefined); assert.equal(result.cleanupErrors, undefined);
          assert.deepEqual(fs.readFileSync(file), data.bytes);
          assert.deepEqual(fs.readdirSync(root), ['record.json'], 'An owned temp or reservation survived publication');
        },
        () => {
          // Replaceable publication keeps its previous complete final for the next sample.
          if (immutable) { fs.unlinkSync(file); assert.deepEqual(fs.readdirSync(root), []); }
        });
      assert.ok(stats.p95Ms <= 100, 'Publication p95 exceeds 100 ms: ' + stats.p95Ms);
      assert.ok(stats.p99Ms <= 500, 'Publication p99 exceeds 500 ms: ' + stats.p99Ms);
    });
}

test('M12 measurement: warm caller-facing source profile load', { timeout: PHASE_MS }, t => {
  const phase = phaseBudget(), root = fixture(t);
  fs.mkdirSync(path.join(root, '.nomera-shift')); fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'README.md'), 'M12 measurement fixture\n', { flag: 'wx' });
  const profile = { schemaVersion: 1, kind: 'source-only', projectId: 'm12-measure-profile',
    sourceRead: { roots: ['src'], files: ['README.md'] } };
  const bytes = Buffer.from(JSON.stringify(profile, null, 2) + '\n');
  fs.writeFileSync(path.join(root, '.nomera-shift', 'profile.json'), bytes, { flag: 'wx' });
  const stats = latency(t, 'profile-composition loadProject, source capability', phase,
    { profileBytes: bytes.length, sha256: sha256(bytes), kind: 'source-only',
      selectedValidation: 'source', storeOrHelperExecution: false },
    operationContext => loadProject(root, { purpose: 'source' }, { operationContext }),
    result => {
      assert.equal(result.root, root); assert.equal(result.projectId, profile.projectId);
      assert.equal(result.kind, 'source-only'); assert.ok(Object.isFrozen(result));
      assert.deepEqual(result.sourceRead, profile.sourceRead);
    });
  assert.ok(stats.p95Ms <= 50, 'Warm profile p95 exceeds 50 ms: ' + stats.p95Ms);
});

// Only these synchronous operations are observed. Fixture/verification I/O stays
// outside the recorder; real closes and their immediate EBADF checks stay inside.
// This is a finite test assertion, not an OS-wide handle or process inventory.
function observeDescriptors(t, invoke, { reads = false } = {}) {
  const originals = { openSync: fs.openSync, closeSync: fs.closeSync, readSync: fs.readSync };
  const active = new Map();
  const stats = { opened: 0, closed: 0, active: 0, peakActive: 0,
    readCalls: 0, readBytes: 0, maxReadRequest: 0, maxBufferBytes: 0 };
  let inside = false;
  fs.openSync = function (...args) {
    const descriptor = originals.openSync.apply(this, args);
    if (inside) {
      assert.ok(!active.has(descriptor), 'A still-owned descriptor was reused');
      active.set(descriptor, { file: String(args[0]), closeAttempted: false }); stats.opened += 1;
      stats.active = active.size; stats.peakActive = Math.max(stats.peakActive, active.size);
    }
    return descriptor;
  };
  fs.closeSync = function (descriptor) {
    const tracked = active.get(descriptor);
    if (tracked) tracked.closeAttempted = true;
    const result = originals.closeSync.call(this, descriptor);
    if (tracked) {
      active.delete(descriptor); stats.closed += 1; stats.active = active.size;
      assert.throws(() => fs.fstatSync(descriptor), error => error.code === 'EBADF',
        'The actual owned descriptor remains open after close');
    }
    return result;
  };
  if (reads) fs.readSync = function (descriptor, buffer, offset, length, position) {
    if (inside && active.has(descriptor)) {
      stats.maxReadRequest = Math.max(stats.maxReadRequest, length);
      stats.maxBufferBytes = Math.max(stats.maxBufferBytes, buffer.byteLength);
      const count = originals.readSync.call(this, descriptor, buffer, offset, length, position);
      stats.readCalls += 1; stats.readBytes += count;
      return count;
    }
    return originals.readSync.apply(this, arguments);
  };
  const call = operation => {
    assert.equal(inside, false); inside = true;
    const openedBefore = stats.opened;
    try {
      const result = operation();
      assert.ok(stats.opened > openedBefore, 'The descriptor observation must cover each declared filesystem call');
      assert.equal(active.size, 0, 'An owned descriptor survived a completed public operation');
      return result;
    } finally { inside = false; }
  };
  let failed = false;
  try { return invoke(call, stats); }
  catch (error) { failed = true; throw error; }
  finally {
    Object.assign(fs, originals);
    // A failed assertion must not itself leave a known owned test descriptor open.
    // The failure is retained; this cleanup does not convert it to a successful call.
    for (const [descriptor, entry] of active) {
      if (entry.closeAttempted) {
        t.diagnostic('A failed close has unknown completion; it is not retried or counted as released: ' + entry.file);
        continue;
      }
      try { originals.closeSync(descriptor); }
      catch (error) {
        if (error.code !== 'EBADF') {
          if (!failed) throw error;
          t.diagnostic('Cleanup of an already-failed descriptor observation also failed: ' + error.message);
        }
      }
    }
  }
}

test('M12 measurement: stream 128 MiB through at most 64 KiB', { timeout: PHASE_MS }, t => {
  const phase = phaseBudget(), root = fixture(t), file = path.join(root, 'stream.bin');
  const bytes = 128 * MiB, block = Buffer.alloc(65536), expectedHash = createHash('sha256');
  for (let index = 0; index < block.length; index += 1) block[index] = index % 251;
  const descriptor = fs.openSync(file, 'wx');
  try {
    for (let written = 0; written < bytes; written += block.length) {
      phase.check(); let offset = 0;
      while (offset < block.length) {
        const count = fs.writeSync(descriptor, block, offset, block.length - offset);
        assert.ok(count > 0); offset += count;
      }
      expectedHash.update(block);
    }
    fs.fsyncSync(descriptor);
  } finally { fs.closeSync(descriptor); }
  const expected = expectedHash.digest('hex'), samples = [];
  let warmupMs = null, completed = 0;
  observeDescriptors(t, (call, descriptors) => {
    try {
      for (let index = 0; index < 6; index += 1) {
        phase.check(); const beforeBytes = descriptors.readBytes, beforeCloses = descriptors.closed;
        const started = performance.now();
        const result = call(() => hashFileSnapshot(file, { root, maxBytes: bytes, bufferBytes: 65536,
          operationContext: phase.context }));
        const elapsed = performance.now() - started;
        assert.equal(result.bytes, bytes); assert.equal(result.sha256, expected);
        assert.equal(descriptors.readBytes - beforeBytes, bytes);
        assert.equal(descriptors.closed - beforeCloses, 1);
        assert.ok(descriptors.maxReadRequest <= 65536); assert.ok(descriptors.maxBufferBytes <= 65536);
        phase.check(); completed += 1;
        if (index === 0) warmupMs = elapsed; else samples.push(elapsed);
      }
    } catch (error) {
      report(t, 'stream 128 MiB', { status: 'incomplete', bytes, completedCalls: completed,
        measuredDurationsMs: samples, warmupMs, descriptors, elapsedPhaseMs: performance.now() - phase.started,
        error: { code: error?.code ?? null, message: error?.message ?? String(error) } });
      throw error;
    }
    const rates = samples.map(ms => 128 / (ms / 1000));
    report(t, 'stream 128 MiB', { status: 'measured', bytes, sha256: expected, pattern: 'byte index modulo 251 in a repeated 64 KiB block',
      warmupCalls: 1, measuredCalls: 5, warmupMs, sampleDurationsMs: samples, ...distribution(samples),
      ratesMiBPerSecond: rates, minimumMiBPerSecond: Math.min(...rates),
      aggregateMiBPerSecond: 5 * 128 / (samples.reduce((sum, ms) => sum + ms, 0) / 1000),
      descriptors, elapsedPhaseMs: performance.now() - phase.started, phaseBudgetMs: PHASE_MS,
      interval: 'Public call plus descriptor/read-counter instrumentation; fixture generation and digest validation excluded',
      cache: 'One declared warmup; fixture generation and warmup warm the filesystem cache',
      targetMiBPerSecond: 100, maximumBufferBytes: 65536 });
    assert.ok(rates.every(rate => rate >= 100), 'A measured 128 MiB stream is below 100 MiB/s');
  }, { reads: true });
});

test('M12 measurement: 10,000 bounded operations retain no owned files or descriptors', { timeout: PHASE_MS }, t => {
  const phase = phaseBudget(), root = fixture(t), records = path.join(root, 'records');
  fs.mkdirSync(records);
  const value = { kind: 'm12-resource-cycle', count: 17, text: 'bounded Ø 😀', items: [true, null, 3.5] };
  const bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n'), expected = sha256(bytes);
  const memoryBefore = process.memoryUsage();
  let completedOperations = 0, completedCycles = 0;
  observeDescriptors(t, (call, descriptors) => {
    try {
      for (let cycle = 0; cycle < 2500; cycle += 1) {
        phase.check();
        const published = call(() => writeImmutableJson(records, value,
          { id: 'current', maxBytes: 4096, operationContext: phase.context }));
        completedOperations += 1;
        assert.equal(published.warning, undefined); assert.equal(published.cleanupErrors, undefined);
        assert.deepEqual(fs.readdirSync(records), ['current.json'], 'An owned temporary or reservation file survived');
        const read = call(() => readJsonFile(published.file, { root, maxBytes: 4096, operationContext: phase.context }));
        completedOperations += 1; assert.deepEqual(read, value);
        const snapshot = call(() => readJsonSnapshot(published.file, { root, maxBytes: 4096, operationContext: phase.context }));
        completedOperations += 1;
        assert.equal(snapshot.bytes, bytes.length); assert.equal(snapshot.sha256, expected); assert.deepEqual(snapshot.value, value);
        const hashed = call(() => hashFileSnapshot(published.file,
          { root, maxBytes: 4096, bufferBytes: 65536, operationContext: phase.context }));
        completedOperations += 1; assert.equal(hashed.bytes, bytes.length); assert.equal(hashed.sha256, expected);
        // Only the final file created by this cycle is removed; no reservation takeover.
        fs.unlinkSync(published.file); assert.deepEqual(fs.readdirSync(records), []);
        phase.check(); completedCycles += 1;
      }
    } catch (error) {
      report(t, '10,000 bounded operations', { status: 'incomplete', completedOperations, completedCycles,
        descriptors, memoryBefore, memoryAfter: process.memoryUsage(), elapsedPhaseMs: performance.now() - phase.started,
        error: { code: error?.code ?? null, message: error?.message ?? String(error) } });
      throw error;
    }
    assert.equal(completedOperations, 10000); assert.equal(completedCycles, 2500);
    assert.ok(descriptors.opened >= completedOperations);
    assert.equal(descriptors.closed, descriptors.opened); assert.equal(descriptors.active, 0);
    assert.deepEqual(fs.readdirSync(root), ['records']); assert.deepEqual(fs.readdirSync(records), []);
    report(t, '10,000 bounded operations', { status: 'completed', completedOperations, completedCycles,
      operationsPerCycle: ['writeImmutableJson', 'readJsonFile', 'readJsonSnapshot', 'hashFileSnapshot'],
      dataBytes: bytes.length, contentCapBytes: 4096, sha256: expected, descriptors,
      retainedTemporaryFiles: 0, retainedReservationFiles: 0, retainedFinalFiles: 0,
      elapsedPhaseMs: performance.now() - phase.started, phaseBudgetMs: PHASE_MS,
      memoryBefore, memoryAfter: process.memoryUsage(),
      memoryScope: 'Before/after observations only; no forced GC, process-wide handle inventory or leak inference from RSS',
      cleanupScope: 'Actual descriptors opened by these synchronous APIs and each owned fixture namespace' });
  });
});
