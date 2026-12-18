import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { finished } from 'node:stream/promises';
import { performance } from 'node:perf_hooks';
import { CASE_ENVELOPE_MS, inventoryOwnedTree } from './m01-storage-fixture.mjs';

const worker = fileURLToPath(new URL('./m01-storage-fixture.mjs', import.meta.url));
const projectRoot = path.resolve(path.dirname(worker), '../../..');
const sha = value => createHash('sha256').update(value).digest('hex');
const errorInfo = error => ({ name: error?.name ?? null, code: error?.code ?? null,
  message: error?.message ?? String(error) });
let nativeUnclosed = null;

function save(filename, value) {
  fs.writeFileSync(filename, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
}
function childFlags() {
  // Preserve applicable caller flags and all NODE_OPTIONS/profile limits.
  // A child fixture is a script, so only parent test-runner flags are removed.
  const withValue = new Set(['--test-concurrency', '--test-name-pattern', '--test-skip-pattern',
    '--test-reporter', '--test-reporter-destination', '--test-shard', '--test-timeout',
    '--test-isolation', '--test-global-setup', '--test-rerun-failures']);
  const flags = [];
  for (let index = 0; index < process.execArgv.length; index++) {
    const value = process.execArgv[index];
    if (/^--test(?:$|[-=])/.test(value)) {
      if (!value.includes('=') && withValue.has(value)) index++;
    } else flags.push(value);
  }
  return flags;
}
function outputSink(readable, filename) {
  const stream = fs.createWriteStream(filename, { flags: 'wx' });
  const digest = createHash('sha256');
  let bytes = 0, error = null;
  readable.on('data', chunk => { bytes += chunk.length; digest.update(chunk); });
  readable.on('error', cause => { error ??= errorInfo(cause); });
  stream.on('error', cause => { error ??= errorInfo(cause); });
  readable.pipe(stream);
  const closed = finished(stream).then(() => null, cause => { error ??= errorInfo(cause); return error; });
  return {
    closed,
    result() { return { path: filename, bytes, sha256: digest.digest('hex'), error }; },
  };
}

async function nativeCase(t, kind) {
  assert.equal(nativeUnclosed, null, 'A prior child has no native close proof; do not launch competing work.');
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'shift-m01-' + kind + '-'));
  const dataRoot = path.join(root, 'data'), proofRoot = path.join(root, 'proof');
  fs.mkdirSync(dataRoot); fs.mkdirSync(proofRoot);
  const args = [...childFlags(), worker, kind, root];
  const environment = { ...process.env, TMP: dataRoot, TEMP: dataRoot, TMPDIR: dataRoot };
  const method = fs.readFileSync(worker);
  const intent = { at: new Date().toISOString(), parentPid: process.pid, kind, root, dataRoot, proofRoot,
    executable: process.execPath, args, cwd: projectRoot,
    method: { path: worker, bytes: method.length, sha256: sha(method) },
    childEnvironmentChanges: { TMP: dataRoot, TEMP: dataRoot, TMPDIR: dataRoot },
    otherEnvironmentInherited: true, nodeOptionsInherited: process.env.NODE_OPTIONS ?? null,
    inheritedExternalCache: { NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE ?? null,
      SQLITE_TMPDIR: process.env.SQLITE_TMPDIR ?? null },
    envelopeMs: CASE_ENVELOPE_MS, automaticRetry: false, automaticDataDeletion: false,
    requiredScheduling: 'Public test:measurement uses --test-concurrency=1; existing globs remain present' };
  save(path.join(proofRoot, 'PARENT_INTENT.json'), intent);
  const start = performance.now();
  const parentMemoryBefore = process.memoryUsage();
  const child = spawn(process.execPath, args, { cwd: projectRoot, env: environment, stdio: ['ignore', 'pipe', 'pipe'] });
  nativeUnclosed = child.pid ?? 'spawn_pending';
  const events = [], cancellation = [];
  let spawnError = null, exit = null, close = null, killTimer = null, cancelled = false;
  const terminal = new Promise(resolve => {
    child.once('error', error => { spawnError = errorInfo(error); events.push({ event: 'error', at: new Date().toISOString(), error: spawnError }); });
    child.once('exit', (code, signal) => {
      exit = { at: new Date().toISOString(), code, signal };
      events.push({ event: 'exit', ...exit });
    });
    child.once('close', (code, signal) => {
      close = { at: new Date().toISOString(), code, signal };
      events.push({ event: 'close', ...close });
      nativeUnclosed = null;
      resolve();
    });
  });
  const stdout = outputSink(child.stdout, path.join(proofRoot, 'stdout.log'));
  const stderr = outputSink(child.stderr, path.join(proofRoot, 'stderr.log'));
  save(path.join(proofRoot, 'PARENT_LAUNCH.json'), { at: new Date().toISOString(), parentPid: process.pid,
    childPid: child.pid ?? null, executable: process.execPath, args });
  const cancel = reason => {
    if (cancelled || close !== null) return;
    cancelled = true;
    const request = { at: new Date().toISOString(), reason, signal: 'SIGTERM', delivered: false, error: null };
    try { request.delivered = child.kill('SIGTERM'); } catch (error) { request.error = errorInfo(error); }
    cancellation.push(request);
    save(path.join(proofRoot, 'PARENT_CANCEL.json'), { parentPid: process.pid, childPid: child.pid ?? null,
      cancellation, nativeCloseObserved: close !== null });
    killTimer = setTimeout(() => {
      if (close !== null) return;
      const forced = { at: new Date().toISOString(), reason: 'Owned child did not close after SIGTERM.',
        signal: 'SIGKILL', delivered: false, error: null };
      try { forced.delivered = child.kill('SIGKILL'); } catch (error) { forced.error = errorInfo(error); }
      cancellation.push(forced);
      save(path.join(proofRoot, 'PARENT_KILL.json'), { parentPid: process.pid, childPid: child.pid ?? null,
        cancellation, nativeCloseObserved: close !== null });
    }, 5000);
  };
  const abort = () => cancel('Original node:test signal aborted.');
  t.signal.addEventListener('abort', abort, { once: true });
  const timeout = setTimeout(() => cancel('Original finite case envelope elapsed.'), CASE_ENVELOPE_MS);
  if (t.signal.aborted) abort();
  try {
    await terminal; // Native close, never an invented timeout completion.
    await Promise.all([stdout.closed, stderr.closed]);
  } finally {
    clearTimeout(timeout);
    if (killTimer !== null) clearTimeout(killTimer);
    t.signal.removeEventListener('abort', abort);
  }
  const raw = { stdout: stdout.result(), stderr: stderr.result() };
  let result = null, resultFile = null, resultReadError = null;
  try {
    const filename = path.join(proofRoot, 'RESULT.json'), buffer = fs.readFileSync(filename);
    result = JSON.parse(buffer);
    resultFile = { path: filename, bytes: buffer.length, sha256: sha(buffer) };
    assert.equal(result.pid, child.pid, 'Child result identity differs from the actual launched native process.');
  } catch (error) { resultReadError = errorInfo(error); }
  const postCloseData = inventoryOwnedTree(dataRoot);
  const record = { at: new Date().toISOString(), parentPid: process.pid, childPid: child.pid ?? null,
    kind, root, elapsedMs: performance.now() - start, exit, close, events, spawnError,
    cancellation, raw, resultFile, resultReadError, childStatus: result?.status ?? null,
    postCloseData, proofBytesBeforeParentResult: inventoryOwnedTree(proofRoot).totalBytes,
    parentDriverMemory: { before: parentMemoryBefore, after: process.memoryUsage(),
      nativeMaxRssBytes: process.resourceUsage().maxRSS * 1024,
      scope: 'Parent test driver, separately reported from the child production-controller samples.' },
    completeNativeCloseProof: close !== null, fixtureRetainedForCustody: true, noAutomaticRetry: true,
    moduleAcceptanceClaim: false };
  save(path.join(proofRoot, 'PARENT_RESULT.json'), record);
  t.diagnostic('M01 retained native measurement: ' + JSON.stringify({
    kind, root, parentPid: process.pid, childPid: child.pid ?? null, exit, close,
    resultFile, status: result?.status ?? null, cancellation,
    physicalGrowth: result?.evidence?.physicalGrowth ?? null,
    writerTimings: result?.evidence?.timings ?? null,
    physicalCoverage: result?.physicalCoverage ?? null,
  }));
  assert.equal(spawnError, null);
  assert.equal(cancellation.length, 0, 'Timeout/cancelled original fixture is not PASS.');
  assert.equal(raw.stdout.error, null);
  assert.equal(raw.stderr.error, null);
  assert.equal(resultReadError, null);
  assert.deepEqual(exit && { code: exit.code, signal: exit.signal }, { code: 0, signal: null });
  assert.deepEqual(close && { code: close.code, signal: close.signal }, { code: 0, signal: null });
  assert.equal(result?.status, 'PASS', 'Retained original fixture failed; inspect its exact evidence instead of retrying unchanged.');
  assert.equal(result.allHandlesClosed, true);
  return record;
}

test('M01: 40000 genuine 4096-byte review receipts use bounded production deletion and reclamation',
  { timeout: CASE_ENVELOPE_MS + 15000, concurrency: false }, async t => {
    await nativeCase(t, 'capacity');
  });

test('M01: 10000 real public Store renewals retain history and reclaim to at most 1 MiB net growth',
  { timeout: CASE_ENVELOPE_MS + 15000, concurrency: false }, async t => {
    await nativeCase(t, 'renewals');
  });
