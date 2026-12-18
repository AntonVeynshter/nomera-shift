import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createExecutionContext } from '../src/execution-context.mjs';
import { discoverProject } from '../src/profile-composition.mjs';
import { readUsageReport } from '../src/usage-service.mjs';
import { usageSummaryCsv } from '../src/usage-report.mjs';
import { exportUsageReport, runUsageCLI } from '../src/usage-cli.mjs';

const ACTOR = '166ec0a8-c083-4694-9a0a-1b114ac431de';
const sha = value => createHash('sha256').update(value).digest('hex');

function clock() {
  let elapsed = 0;
  return {
    context: createExecutionContext({ deadlineMs: 1000 }, { now: () => elapsed }),
    expire() { elapsed = 1000; },
    get expired() { return elapsed === 1000; },
  };
}

async function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-usage-context-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  fs.mkdirSync(path.join(root, 'data'));
  const rawProfile = {
    schemaVersion: 1, projectId: 'usage-context-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite',
      helperPath: path.join(root, 'unavailable-helper'), helperSha256: '0'.repeat(64) },
    artifactRoots: ['unavailable-artifacts'], policy: { allowWaitRelease: false },
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    usage: { schemaVersion: 1, allowedRoots: ['data'], sources: [
      { id: 'sdk', adapter: 'openai-api', path: 'data/sdk.json', scopeId: 'fixture-account',
        context: { agentId: 'agent-one', taskId: 'task-one', sessionId: 'session-one',
          role: 'developer', phase: 'development', machineId: 'fixture-machine' } },
    ] },
  };
  fs.writeFileSync(path.join(root, '.nomera-shift', 'profile.json'), JSON.stringify(rawProfile));
  fs.writeFileSync(path.join(root, 'data', 'sdk.json'), JSON.stringify({
    id: 'resp-one', model: 'test-model', created_at: 1796551200,
    usage: { input_tokens: '9007199254740993', output_tokens: '20' },
  }));
  const runtime = { cwd: root, env: { NOMERA_SHIFT_SESSION_ID: ACTOR } };
  const imported = await runUsageCLI({
    flags: { project: root, source: 'sdk' }, positional: ['usage', 'import'],
  }, runtime);
  assert.equal(imported.exitCode, 0, imported.output);
  assert.equal(JSON.parse(imported.output).inserted, 1);
  const profile = discoverProject(root, root, {
    capability: 'usage', resolveArtifactRoots: false,
    validateCapabilityProfiles: false,
  });
  const report = readUsageReport(profile);
  assert.equal(report.totals.inputTokens.measured, '9007199254740993');
  const ledger = path.join(root, '.nomera-shift', 'usage', 'ledger.sqlite');
  return {
    root, profile, report, ledger, ledgerHash: sha(fs.readFileSync(ledger)),
    exports: path.join(root, '.nomera-shift', 'usage', 'exports'),
    bytes(format) {
      return Buffer.from(format === 'json' ? JSON.stringify(report, null, 2) + '\n' : usageSummaryCsv(report));
    },
    call(format, operationContext) {
      return runUsageCLI({
        flags: { project: root, format }, positional: ['usage', 'export'],
      }, { ...runtime, operationContext });
    },
  };
}

// Every successful operation delegates to the real filesystem. Failures below
// occur after an actual partial write or actual close, never a fabricated receipt.
function observeFiles(f, budget, { expireAfter, partialWriteError, closeError } = {}) {
  const names = ['openSync', 'writeFileSync', 'writeSync', 'fsyncSync', 'closeSync',
    'mkdirSync', 'lstatSync', 'statSync', 'fstatSync', 'existsSync', 'readFileSync',
    'readSync', 'realpathSync', 'unlinkSync', 'renameSync'];
  const originals = Object.fromEntries(names.map(name => [name, fs[name]]));
  const originalNative = fs.realpathSync.native;
  const descriptors = new Map(), stillOpen = new Set();
  const trace = { calls: [], late: [], files: [], writes: 0, syncs: 0, closes: 0, partialBytes: 0 };
  const owned = value => typeof value === 'string' && (value === f.root || value.startsWith(f.root + path.sep));
  const exportFile = value => typeof value === 'string' && path.dirname(value) === f.exports;
  const note = (name, value) => {
    const filename = typeof value === 'number' ? descriptors.get(value) : value;
    if (!owned(filename)) return;
    trace.calls.push([name, filename]);
    if (budget.expired && name !== 'closeSync') trace.late.push([name, filename]);
  };
  for (const name of names) fs[name] = function (...args) {
    const target = args[0], filename = typeof target === 'number' ? descriptors.get(target) : target;
    const isExport = exportFile(filename);
    note(name, target);
    if (name === 'writeFileSync' && isExport) {
      trace.writes++;
      if (partialWriteError) {
        const bytes = Buffer.isBuffer(args[1]) ? args[1] : Buffer.from(args[1], 'utf8');
        const wanted = Math.min(17, bytes.length);
        while (trace.partialBytes < wanted) {
          const count = Reflect.apply(originals.writeSync, fs,
            [target, bytes, trace.partialBytes, wanted - trace.partialBytes, null]);
          assert.ok(count > 0, 'The real partial write must make progress.');
          trace.partialBytes += count;
        }
        throw partialWriteError;
      }
    }
    if (name === 'fsyncSync' && isExport) trace.syncs++;
    if (name === 'closeSync' && isExport) trace.closes++;
    const result = Reflect.apply(originals[name], fs, args);
    if (name === 'openSync' && owned(target)) {
      descriptors.set(result, target); stillOpen.add(result);
      if (exportFile(target)) {
        trace.files.push(target);
        if (expireAfter === 'open') budget.expire();
      }
    }
    if (name === 'closeSync') {
      stillOpen.delete(target);
      if (isExport && closeError) throw closeError;
    }
    if (isExport && ((name === 'writeFileSync' && expireAfter === 'write') ||
      (name === 'fsyncSync' && expireAfter === 'sync') ||
      (name === 'closeSync' && expireAfter === 'close'))) budget.expire();
    return result;
  };
  fs.realpathSync.native = function (...args) {
    note('realpathSync.native', args[0]);
    return Reflect.apply(originalNative, fs.realpathSync, args);
  };
  trace.restore = () => {
    for (const name of names) fs[name] = originals[name];
    // Test cleanup cannot hide a missing production close: closes is recorded
    // above, and a leaked descriptor is closed only after instrumentation stops.
    for (const descriptor of stillOpen) {
      try { originals.closeSync(descriptor); } catch { /* Preserve the tested result. */ }
    }
  };
  return trace;
}

function unchangedLedger(f) {
  assert.equal(sha(fs.readFileSync(f.ledger)), f.ledgerHash);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'coordination.sqlite')), false);
}

function incomplete(f, error, format, flags, trace) {
  assert.equal(error?.code, 'USAGE_EXPORT_INCOMPLETE');
  const details = error.details;
  assert.ok(details && typeof details === 'object');
  assert.match(details.export, /^\.nomera-shift\/usage\/exports\/[0-9a-f-]{36}\.(json|csv)$/u);
  assert.equal(details.export, path.relative(f.root, trace.files[0]).split(path.sep).join('/'));
  for (const [key, value] of Object.entries({ format, created: true, retryOperation: false, ...flags }))
    assert.equal(details[key], value, key);
  if (flags.writeCompleted) {
    assert.equal(details.bytes, f.bytes(format).length);
    assert.equal(details.sha256, sha(f.bytes(format)));
  } else {
    assert.equal(Object.hasOwn(details, 'bytes'), false);
    assert.equal(Object.hasOwn(details, 'sha256'), false);
  }
  assert.equal(trace.files.length, 1, 'The exporter must not retry publication.');
  assert.equal(trace.closes, 1, 'The exporter closes its acquired descriptor exactly once.');
  return details;
}

test('existing usage CLI export stops after a real ledger read exhausts the original context', async t => {
  // This is the genuine old-API regression: no optional new native argument.
  // readUsage uses SQLite, so expiration happens after COMMIT and actual close,
  // not after the earlier twenty-byte filesystem header read.
  for (const format of ['json', 'csv']) {
    const f = await fixture(t), budget = clock(), trace = observeFiles(f, budget);
    const originalExec = DatabaseSync.prototype.exec, originalClose = DatabaseSync.prototype.close;
    const reading = new WeakSet(), committed = new WeakSet();
    let reads = 0, closedReads = 0, result;
    try {
      DatabaseSync.prototype.exec = function (sql, ...args) {
        const value = Reflect.apply(originalExec, this, [sql, ...args]);
        if (sql === 'BEGIN') reading.add(this);
        if (sql === 'COMMIT' && reading.has(this)) { committed.add(this); reads++; }
        return value;
      };
      DatabaseSync.prototype.close = function (...args) {
        const value = Reflect.apply(originalClose, this, args);
        if (committed.has(this)) { closedReads++; budget.expire(); }
        return value;
      };
      result = await f.call(format, budget.context);
    } finally {
      DatabaseSync.prototype.exec = originalExec;
      DatabaseSync.prototype.close = originalClose;
      trace.restore();
    }
    assert.equal(reads, 1); assert.equal(closedReads, 1);
    const observedExports = fs.existsSync(f.exports) ? fs.readdirSync(f.exports).map(name => {
      const bytes = fs.readFileSync(path.join(f.exports, name));
      return { file: name, bytes: bytes.length, sha256: sha(bytes) };
    }) : [];
    assert.deepEqual(observedExports, [], 'Existing CLI wrote these real bytes after the ledger read exhausted its context.');
    assert.equal(result.exitCode, 1, result.output);
    assert.equal(JSON.parse(result.output).error.code, 'RUN_DEADLINE_EXCEEDED');
    assert.equal(fs.existsSync(f.exports), false);
    assert.deepEqual(trace.files, []); assert.deepEqual(trace.late, []);
    unchangedLedger(f);
  }
});

test('usage export refuses an expired entry before any filesystem operation', async t => {
  const f = await fixture(t), budget = clock(); budget.expire();
  const trace = observeFiles(f, budget);
  let failure;
  try { await exportUsageReport(f.profile, f.report, 'json', { operationContext: budget.context }); }
  catch (error) { failure = error; }
  finally { trace.restore(); }
  assert.equal(failure?.code, 'RUN_DEADLINE_EXCEEDED');
  assert.deepEqual(trace.calls, []);
  assert.equal(fs.existsSync(f.exports), false);
  unchangedLedger(f);
});

test('usage export preserves acknowledged phases at actual create, write and sync expiry', async t => {
  for (const format of ['json', 'csv']) for (const stage of ['open', 'write', 'sync']) {
    const f = await fixture(t), budget = clock();
    const trace = observeFiles(f, budget, { expireAfter: stage });
    let failure;
    try { await exportUsageReport(f.profile, f.report, format, { operationContext: budget.context }); }
    catch (error) { failure = error; }
    finally { trace.restore(); }
    assert.equal(budget.expired, true);
    const wrote = stage !== 'open', synced = stage === 'sync';
    incomplete(f, failure, format, {
      writeCompleted: wrote, syncCompleted: synced, pathVerified: false, closed: true,
      causeCode: 'RUN_DEADLINE_EXCEEDED',
    }, trace);
    assert.equal(trace.writes, wrote ? 1 : 0); assert.equal(trace.syncs, synced ? 1 : 0);
    assert.deepEqual(trace.late, [], 'Only the necessary descriptor close is permitted after expiry.');
    assert.deepEqual(fs.readFileSync(trace.files[0]), wrote ? f.bytes(format) : Buffer.alloc(0));
    assert.deepEqual(fs.readdirSync(f.exports), [path.basename(trace.files[0])]);
    unchangedLedger(f);
  }
});

test('usage export keeps completed success when the actual final close exhausts the context', async t => {
  for (const format of ['json', 'csv']) {
    const f = await fixture(t), budget = clock();
    const trace = observeFiles(f, budget, { expireAfter: 'close' });
    let result;
    try { result = await exportUsageReport(f.profile, f.report, format, { operationContext: budget.context }); }
    finally { trace.restore(); }
    assert.equal(budget.expired, true);
    assert.equal(trace.files.length, 1); assert.equal(trace.writes, 1);
    assert.equal(trace.syncs, 1); assert.equal(trace.closes, 1);
    assert.deepEqual(trace.late, []);
    const relative = path.relative(f.root, trace.files[0]).split(path.sep).join('/');
    assert.deepEqual(result, {
      ok: true, schemaVersion: 1, projectId: f.profile.projectId, export: relative,
      bytes: f.bytes(format).length, sha256: sha(f.bytes(format)), format,
    });
    assert.deepEqual(fs.readFileSync(trace.files[0]), f.bytes(format));
    unchangedLedger(f);
  }
});

test('usage export retains a real partial write and its primary error when actual close also reports failure', async t => {
  const f = await fixture(t), budget = clock();
  const primary = Object.assign(new Error('Injected after a real partial write.'), { code: 'ENOSPC' });
  const cleanup = Object.assign(new Error('Injected after the real descriptor close.'), { code: 'EIO' });
  const trace = observeFiles(f, budget, { partialWriteError: primary, closeError: cleanup });
  let failure;
  try { await exportUsageReport(f.profile, f.report, 'json', { operationContext: budget.context }); }
  catch (error) { failure = error; }
  finally { trace.restore(); }
  incomplete(f, failure, 'json', {
    writeCompleted: false, syncCompleted: false, pathVerified: false, closed: false, causeCode: 'ENOSPC',
  }, trace);
  assert.equal(trace.writes, 1); assert.equal(trace.syncs, 0);
  assert.equal(trace.partialBytes, 17);
  assert.deepEqual(fs.readFileSync(trace.files[0]), f.bytes('json').subarray(0, trace.partialBytes));
  unchangedLedger(f);
});

test('usage CLI preserves the native incomplete export receipt after actual write expiry', async t => {
  for (const format of ['json', 'csv']) {
    const f = await fixture(t), budget = clock();
    const trace = observeFiles(f, budget, { expireAfter: 'write' });
    let result;
    try { result = await f.call(format, budget.context); }
    finally { trace.restore(); }
    assert.equal(result.exitCode, 1, result.output);
    const output = JSON.parse(result.output);
    assert.equal(output.ok, false);
    incomplete(f, output.error, format, {
      writeCompleted: true, syncCompleted: false, pathVerified: false, closed: true,
      causeCode: 'RUN_DEADLINE_EXCEEDED',
    }, trace);
    assert.ok(Buffer.byteLength(result.output) <= 2048);
    assert.equal(result.output.includes(f.root), false);
    assert.equal(trace.writes, 1); assert.equal(trace.syncs, 0);
    assert.deepEqual(trace.late, []);
    assert.deepEqual(fs.readFileSync(trace.files[0]), f.bytes(format));
    unchangedLedger(f);
  }
});
