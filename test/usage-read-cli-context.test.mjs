import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runCLI } from '../src/cli.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { COMPARISON_KEYS } from '../src/usage-report.mjs';

const ACTOR = '166ec0a8-c083-4694-9a0a-1b114ac431de';
const commands = [
  { name: 'status', args: ['status'] },
  { name: 'summary', args: ['summary'] },
  { name: 'page', args: ['page'] },
  { name: 'compare', args: ['compare', 'pair'] },
];
const sha = value => createHash('sha256').update(value).digest('hex');

function clock() {
  let elapsed = 0;
  return {
    context: createExecutionContext({ deadlineMs: 1000 }, { now: () => elapsed }),
    expire() { elapsed = 1000; },
    get expired() { return elapsed === 1000; },
  };
}

function snapshot(root) {
  const result = [];
  function walk(directory, relative = '') {
    for (const name of fs.readdirSync(directory).sort()) {
      const filename = path.join(directory, name), reference = path.join(relative, name);
      if (fs.lstatSync(filename).isDirectory()) {
        result.push([reference, 'directory']);
        walk(filename, reference);
      } else result.push([reference, sha(fs.readFileSync(filename))]);
    }
  }
  walk(root);
  return result;
}

async function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-usage-read-context-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  fs.mkdirSync(path.join(root, 'data'));
  const common = Object.fromEntries(COMPARISON_KEYS.map(key => [key, 'd'.repeat(64)]));
  Object.assign(common, { provider: 'openai', model: 'usage-read-fixture-model',
    modelVersion: 'fixture-revision-1', cacheCondition: 'fixture-uncached' });
  const tasks = ['left', 'right'];
  const profile = {
    schemaVersion: 1, projectId: 'usage-read-context-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite',
      helperPath: path.join(root, 'unavailable-helper'), helperSha256: '0'.repeat(64) },
    artifactRoots: ['unavailable-artifacts'], policy: { allowWaitRelease: false },
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    usage: { schemaVersion: 1, allowedRoots: ['data'], maxEvents: 32,
      sources: tasks.map(taskId => ({
        id: taskId, adapter: 'openai-api', path: 'data/' + taskId + '.json',
        scopeId: 'fixture-account', context: {
          taskId, agentId: 'agent-' + taskId, sessionId: 'session-' + taskId,
          role: 'developer', phase: 'development', machineId: 'fixture-machine',
        },
      })),
      comparisons: [{ id: 'pair', schemaVersion: 1,
        left: { ...common, taskId: 'left' }, right: { ...common, taskId: 'right' } }],
    },
  };
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const profileText = JSON.stringify(profile);
  fs.writeFileSync(profileFile, profileText);
  for (const [index, taskId] of tasks.entries()) {
    fs.writeFileSync(path.join(root, 'data', taskId + '.json'), JSON.stringify({
      id: 'response-' + taskId, model: common.model, created_at: 1796551200,
      usage: { input_tokens: String((index + 1) * 100), output_tokens: String((index + 1) * 10) },
    }));
    const imported = await runCLI(['usage', 'import', '--source', taskId, '--project', root],
      { cwd: root, env: { NOMERA_SHIFT_SESSION_ID: ACTOR } });
    assert.equal(imported.exitCode, 0, imported.output);
    assert.equal(JSON.parse(imported.output).inserted, 1);
  }
  const before = snapshot(root);
  return {
    root, profileFile, profileBytes: Buffer.byteLength(profileText),
    call(args, operationContext) {
      return runCLI(['usage', ...args, '--project', root],
        { cwd: root, env: {}, operationContext });
    },
    unchanged() {
      assert.deepEqual(snapshot(root), before);
      assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'coordination.sqlite')), false);
    },
  };
}

// These wrappers execute the native operation first. Only the clock changes,
// after a real profile descriptor close or a real ledger COMMIT and close.
// No service result, SQLite row, filesystem byte, or error is fabricated.
function observeReads(f, budget, expireAfter) {
  const names = ['openSync', 'readSync', 'readFileSync', 'closeSync',
    'lstatSync', 'statSync', 'fstatSync', 'existsSync', 'realpathSync',
    'accessSync', 'readdirSync'];
  const originals = Object.fromEntries(names.map(name => [name, fs[name]]));
  const nativeRealpath = fs.realpathSync.native;
  const originalExec = DatabaseSync.prototype.exec;
  const originalPrepare = DatabaseSync.prototype.prepare;
  const originalClose = DatabaseSync.prototype.close;
  const descriptors = new Map(), stillOpen = new Set();
  const reading = new WeakSet(), committed = new WeakSet();
  const trace = { files: [], sql: [], late: [], profileBytes: 0, profileCloses: 0,
    reads: 0, closedReads: 0, leakedDescriptors: 0 };
  const key = filename => process.platform === 'win32' ? filename.toLowerCase() : filename;
  const owned = filename => typeof filename === 'string' &&
    (key(filename) === key(f.root) || key(filename).startsWith(key(f.root + path.sep)));
  const isProfile = filename => typeof filename === 'string' &&
    key(filename) === key(f.profileFile);
  const noteFile = (name, filename) => {
    if (!owned(filename)) return;
    trace.files.push([name, filename]);
    if (budget.expired && name !== 'closeSync') trace.late.push([name, filename]);
  };
  const noteSql = (name, sql) => {
    trace.sql.push([name, sql]);
    if (budget.expired && name !== 'close') trace.late.push(['sqlite.' + name, sql]);
  };
  for (const name of names) fs[name] = function (...args) {
    const target = args[0], filename = typeof target === 'number' ? descriptors.get(target) : target;
    noteFile(name, filename);
    const result = Reflect.apply(originals[name], fs, args);
    if (name === 'openSync' && owned(filename)) {
      descriptors.set(result, filename);
      stillOpen.add(result);
    }
    if (name === 'readSync' && isProfile(filename)) trace.profileBytes += result;
    if (name === 'closeSync') {
      stillOpen.delete(target);
      descriptors.delete(target);
      if (isProfile(filename) && trace.profileBytes > 0) {
        trace.profileCloses++;
        if (expireAfter === 'profile') budget.expire();
      }
    }
    return result;
  };
  fs.realpathSync.native = function (...args) {
    noteFile('realpathSync.native', args[0]);
    return Reflect.apply(nativeRealpath, fs.realpathSync, args);
  };
  DatabaseSync.prototype.exec = function (sql, ...args) {
    noteSql('exec', sql);
    const result = Reflect.apply(originalExec, this, [sql, ...args]);
    if (sql === 'BEGIN') reading.add(this);
    if (sql === 'COMMIT' && reading.has(this)) {
      committed.add(this);
      trace.reads++;
    }
    return result;
  };
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    noteSql('prepare', sql);
    return Reflect.apply(originalPrepare, this, [sql, ...args]);
  };
  DatabaseSync.prototype.close = function (...args) {
    noteSql('close');
    const result = Reflect.apply(originalClose, this, args);
    if (committed.has(this)) {
      committed.delete(this);
      trace.closedReads++;
      if (expireAfter === 'ledger') budget.expire();
    }
    return result;
  };
  trace.restore = () => {
    for (const name of names) fs[name] = originals[name];
    DatabaseSync.prototype.exec = originalExec;
    DatabaseSync.prototype.prepare = originalPrepare;
    DatabaseSync.prototype.close = originalClose;
    trace.leakedDescriptors = stillOpen.size;
    // Cleanup cannot hide an omitted production close; record any leak first.
    for (const descriptor of stillOpen) {
      try { originals.closeSync(descriptor); } catch { /* Preserve the tested result. */ }
    }
  };
  return trace;
}

function expired(result) {
  assert.equal(result.exitCode, 1, result.output);
  const value = JSON.parse(result.output);
  assert.equal(value.ok, false);
  assert.equal(value.error.code, 'RUN_DEADLINE_EXCEEDED');
}

function successful(result) {
  assert.equal(result.exitCode, 0, result.output);
  const value = JSON.parse(result.output);
  assert.equal(value.ok, true);
  return value;
}

for (const command of commands) {
  test('public usage ' + command.name + ' checks an expired original context before project I/O', async t => {
    const f = await fixture(t), budget = clock();
    budget.expire();
    const trace = observeReads(f, budget);
    let result;
    try { result = await f.call(command.args, budget.context); }
    finally { trace.restore(); }
    expired(result);
    assert.deepEqual(trace.files, []);
    assert.deepEqual(trace.sql, []);
    assert.equal(trace.leakedDescriptors, 0);
    f.unchanged();
  });

  test('public usage ' + command.name + ' stops after the real profile read expires its original context', async t => {
    const f = await fixture(t), budget = clock(), trace = observeReads(f, budget, 'profile');
    let result;
    try { result = await f.call(command.args, budget.context); }
    finally { trace.restore(); }
    assert.equal(trace.profileBytes, f.profileBytes);
    assert.equal(trace.profileCloses, 1);
    assert.equal(budget.expired, true);
    expired(result);
    assert.equal(trace.reads, 0);
    assert.deepEqual(trace.sql, []);
    assert.deepEqual(trace.late, []);
    assert.equal(trace.leakedDescriptors, 0);
    f.unchanged();
  });

  test('public usage ' + command.name + ' stops after the real ledger read expires its original context', async t => {
    const f = await fixture(t), budget = clock(), trace = observeReads(f, budget, 'ledger');
    let result;
    try { result = await f.call(command.args, budget.context); }
    finally { trace.restore(); }
    assert.equal(trace.reads, 1, 'A native read transaction must really commit.');
    assert.equal(trace.closedReads, 1, 'The native read connection must really close.');
    assert.equal(budget.expired, true);
    expired(result);
    assert.deepEqual(trace.late, []);
    assert.equal(trace.leakedDescriptors, 0);
    f.unchanged();
  });
}

for (const command of commands.filter(command => command.name !== 'status')) {
  test('public usage ' + command.name + ' does not continue into optional outcomes after ledger expiry', async t => {
    const f = await fixture(t), budget = clock(), trace = observeReads(f, budget, 'ledger');
    let result;
    try { result = await f.call([...command.args, '--outcomes', 'yes'], budget.context); }
    finally { trace.restore(); }
    assert.equal(trace.reads, 1);
    assert.equal(trace.closedReads, 1);
    assert.equal(budget.expired, true);
    expired(result);
    assert.deepEqual(trace.late, [], 'No later task-outcome or ledger I/O may begin.');
    assert.equal(trace.leakedDescriptors, 0);
    f.unchanged();
  });
}

test('public usage reads retain real imported values with a live original context', async t => {
  const f = await fixture(t), budget = clock();
  const status = successful(await f.call(['status'], budget.context));
  assert.equal(status.initialized, true);
  assert.equal(status.records, 2);
  const summary = successful(await f.call(['summary'], budget.context));
  assert.equal(summary.records, 2);
  assert.equal(summary.metrics.inputTokens.measured, '300');
  assert.equal(summary.metrics.outputTokens.measured, '30');
  const noOutcomes = successful(await f.call(['summary', '--outcomes', 'no'], budget.context));
  assert.deepEqual(noOutcomes, summary);
  const optional = successful(await f.call(['summary', '--outcomes', 'yes'], budget.context));
  assert.equal(optional.records, 2);
  assert.deepEqual(optional.metrics, summary.metrics);

  const first = successful(await f.call(['page'], budget.context));
  let assembled = first.chunk, next = first.nextOffset, pages = 1;
  while (next !== null) {
    assert.ok(pages++ < 100, 'Paging must terminate for this bounded fixture.');
    const page = successful(await f.call(['page', '--offset', String(next), '--snapshot', first.snapshot], budget.context));
    assert.equal(page.snapshot, first.snapshot);
    assert.equal(page.offset, next);
    assembled += page.chunk;
    next = page.nextOffset;
  }
  assert.equal(Buffer.byteLength(assembled), first.totalBytes);
  assert.equal(sha(assembled), first.snapshot);
  const report = JSON.parse(assembled);
  assert.equal(report.records, 2);
  assert.equal(report.totals.inputTokens.measured, '300');
  assert.equal(report.totals.outputTokens.measured, '30');

  const comparison = successful(await f.call(['compare', 'pair'], budget.context));
  assert.equal(comparison.id, 'pair');
  assert.equal(comparison.conditionsMatch, false);
  assert.equal(comparison.comparable, false);
  assert.equal(comparison.verifiedSavings, false);
  assert.equal(comparison.comparison.inputTokens.baseline, '100');
  assert.equal(comparison.comparison.inputTokens.candidate, '200');
  assert.equal(comparison.comparison.outputTokens.baseline, '10');
  assert.equal(comparison.comparison.outputTokens.candidate, '20');
  assert.equal(budget.expired, false);
  f.unchanged();
});

test('public usage help remains pure with an expired original context', async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-usage-read-help-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const budget = clock();
  budget.expire();
  const trace = observeReads({ root, profileFile: path.join(root, '.nomera-shift', 'profile.json') }, budget);
  let result;
  try { result = await runCLI(['usage', '--help'], { cwd: root, env: {}, operationContext: budget.context }); }
  finally { trace.restore(); }
  const value = successful(result);
  assert.ok(Array.isArray(value.usage));
  assert.deepEqual(trace.files, []);
  assert.deepEqual(trace.sql, []);
  assert.equal(trace.leakedDescriptors, 0);
  assert.deepEqual(fs.readdirSync(root), []);
});
