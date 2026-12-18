// Configured Census source reads use actual profiles/files and the native usage ledger.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { runCLI } from '../src/cli.mjs';
import { runAgentCensusCLI } from '../src/agent-census-cli.mjs';
import { ShiftError } from '../src/errors.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { importUsage, readUsage } from '../src/usage-ledger.mjs';

const PROJECT = 'census-cli-context', REF = 'evidence/observation.json';
const AS_OF = '2026-12-07T06:45:00.000Z', ACTOR = '11111111-1111-4111-8111-111111111111';
const NAME = 'Worker One 🧭';
const sha = value => createHash('sha256').update(value).digest('hex');
const key = file => typeof file !== 'string' ? undefined
  : process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);

function evidence() {
  return {
    schema: 'shift.agent-evidence.v1', projectId: PROJECT, asOf: AS_OF,
    timezone: 'Europe/Berlin', machines: ['host-a'],
    identities: [{ id: ACTOR, name: NAME, aliases: ['Worker1'], sessionType: 'mother', parentId: null,
      observedAt: '2026-12-07T06:00:00.000Z', evidenceRef: 'registration:one' }],
    events: [{ id: 'command-one', source: 'desktop-commander', sourceId: 'history-a', machineId: 'host-a',
      occurredAt: '2026-12-07T06:35:00.000Z', actorId: ACTOR, actorName: NAME,
      kind: 'agent_action', action: 'Inspect the existing artifact.', role: 'review',
      task: 'task-one', evidenceRef: 'history-a:12' }],
    coverage: ['git', 'files', 'desktop-commander'].map(source => ({
      machineId: 'host-a', source, from: '2026-12-07T05:45:00.000Z', to: AS_OF,
      status: 'complete', reason: null, evidenceRef: source + ':captured',
    })), roles: [],
  };
}

function fixture(t, { usage = false } = {}) {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-census-context-')));
  const privateRoot = path.join(root, '.nomera-shift'), profileFile = path.join(privateRoot, 'profile.json');
  fs.mkdirSync(privateRoot);
  fs.mkdirSync(path.join(root, 'evidence'));
  const config = {
    schemaVersion: 1, projectId: PROJECT,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper.exe') },
    artifactRoots: ['deliberately-absent-artifacts'],
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: { allowWaitRelease: false }, sourceRead: { roots: ['evidence'] },
    ...(usage ? { usage: { schemaVersion: 1, allowedRoots: ['data'], sources: [
      { id: 'sdk', adapter: 'openai-api', path: 'data/sdk.json', scopeId: 'census-fixture-account',
        context: { agentId: ACTOR, machineId: 'host-a', sessionId: 'census-fixture-session',
          taskId: 'task-one', role: 'review', phase: 'development' } },
    ] } } : {}),
  };
  const profileBytes = Buffer.from(JSON.stringify(config));
  fs.writeFileSync(profileFile, profileBytes);
  const file = path.join(root, REF), data = evidence(), bytes = Buffer.from(JSON.stringify(data));
  fs.writeFileSync(file, bytes);
  const profile = { ...config, root, privateRoot };
  const f = { root, privateRoot, profileFile, profileBytes, file, data, bytes, profile,
    ledger: path.join(privateRoot, 'usage', 'ledger.sqlite'),
    writeEvidence(next) { this.data = next; this.bytes = Buffer.from(JSON.stringify(next)); fs.writeFileSync(file, this.bytes); },
  };
  t.after(() => {
    try {
      assert.deepEqual(fs.readFileSync(profileFile), profileBytes);
      assert.deepEqual(fs.readFileSync(file), f.bytes);
      for (const ref of ['coordination.sqlite', 'details', 'operations', 'tasks.sqlite', 'tasks.sqlite-wal', 'tasks.sqlite-shm'])
        assert.equal(fs.existsSync(path.join(privateRoot, ref)), false, 'Census must not create task/detail state.');
      assert.equal(fs.existsSync(path.join(root, 'deliberately-absent-artifacts')), false);
      if (!usage) assert.deepEqual(fs.readdirSync(privateRoot), ['profile.json']);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  if (usage) {
    fs.mkdirSync(path.join(root, 'data'));
    fs.writeFileSync(path.join(root, 'data', 'sdk.json'), JSON.stringify({
      id: 'census-response-one', model: 'fixture-model',
      created_at: Math.floor(Date.parse('2026-12-07T06:35:00.000Z') / 1000),
      usage: { input_tokens: '9007199254740993', output_tokens: '20' },
    }));
    assert.equal(importUsage(profile, { sourceId: 'sdk' }).inserted, 1, 'Seed one actual native ledger record.');
    const view = readUsage(profile);
    assert.equal(view.records.length, 1);
    assert.equal(view.records[0].metrics.inputTokens.value, '9007199254740993');
    assert.equal(view.records[0].agentId, ACTOR);
    assert.equal(view.records[0].machineId, 'host-a');
  }
  return f;
}

function clock() {
  let now = 0, expiredChecks = 0;
  const context = createExecutionContext({ deadlineMs: 100 }, {
    now() { if (now >= 100) expiredChecks++; return now; },
  });
  return { context, set(value) { now = value; }, get now() { return now; },
    get expiredChecks() { return expiredChecks; } };
}

function monitor(f, c, hook = () => {}, { sql = false } = {}) {
  const undo = [], descriptors = new Map(), events = [], sqlEvents = [];
  const rootKey = key(f.root);
  const fileOf = value => typeof value === 'number' ? descriptors.get(value) : key(value);
  const note = (kind, file) => {
    if (file === rootKey || file?.startsWith(rootKey + path.sep))
      events.push({ kind, file, expired: c.now >= 100 });
  };
  const replace = (object, name, make) => {
    const original = object[name];
    object[name] = make(original);
    undo.unshift(() => { object[name] = original; });
  };
  for (const name of ['openSync', 'closeSync', 'fstatSync', 'readSync', 'lstatSync', 'statSync',
    'existsSync', 'readFileSync', 'writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync',
    'unlinkSync', 'readdirSync']) replace(fs, name, original => function (...args) {
    const file = fileOf(args[name === 'renameSync' ? 1 : 0]);
    note(name, file);
    const result = original.apply(this, args);
    if (name === 'openSync' && file) descriptors.set(result, file);
    if (name === 'closeSync') descriptors.delete(args[0]);
    hook(name, file, result);
    return result;
  });
  replace(fs.realpathSync, 'native', original => function (...args) {
    const file = fileOf(args[0]);
    note('realpathSync.native', file);
    const result = original.apply(this, args);
    hook('realpathSync.native', file, result);
    return result;
  });
  if (sql) for (const name of ['exec', 'prepare']) replace(DatabaseSync.prototype, name, original => function (...args) {
    sqlEvents.push({ kind: 'sqlite.' + name, expired: c.now >= 100 });
    return original.apply(this, args);
  });
  return { events, sqlEvents, descriptors,
    get late() { return events.filter(e => e.expired && e.kind !== 'closeSync'); },
    count(kind, file = f.file) { return events.filter(e => e.kind === kind && e.file === key(file)).length; },
    restore() { for (const restore of undo.splice(0)) restore(); },
  };
}

async function invoke(f, action, c, options = {}) {
  const args = ['agents', action, '--source', REF, '--project', f.root, '--as-of', AS_OF,
    '--sha256', options.sha256 ?? sha(f.bytes)];
  for (const [name, value] of Object.entries(options)) if (name !== 'sha256') args.push('--' + name, String(value));
  const result = await runCLI(args, {
    cwd: f.root, env: {}, operationContext: c.context,
    openStore() { assert.fail('Census must not open task authority.'); },
  });
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  return { ...result, value: JSON.parse(result.output) };
}
const windows = value => value.windows.map(w => [w.minutes, w.mothers, w.daughters, w.unknown, w.total]);
function assertCompleteSummary(value) {
  assert.equal(value.ok, true);
  assert.equal(value.schema, 'shift.agent-census.v1');
  assert.equal(value.projectId, PROJECT);
  assert.equal(value.asOf, AS_OF);
  assert.match(value.snapshot, /^[0-9a-f]{64}$/);
  assert.deepEqual(windows(value), [[60, 1, 0, 0, 1], [30, 1, 0, 0, 1], [15, 1, 0, 0, 1]]);
}

for (const action of ['summary', 'page']) {
  test('Census CLI ' + action + ' closes an actual source descriptor when the original budget expires at open', async t => {
    const f = fixture(t), c = clock();
    const trace = monitor(f, c, (kind, file) => {
      if (kind === 'closeSync' && file === key(f.profileFile) && c.now === 0) c.set(30);
      if (kind === 'openSync' && file === key(f.file)) {
        assert.equal(c.now, 30, 'The same budget already includes actual profile work.');
        c.set(100);
      }
    });
    let result;
    try { result = await invoke(f, action, c, action === 'page' ? { section: 'names' } : {}); }
    finally { trace.restore(); }
    t.diagnostic(JSON.stringify({ action, exitCode: result.exitCode, code: result.value.error?.code ?? null,
      sourceReads: trace.count('readSync'), lateIO: trace.late.length }));
    assert.equal(result.exitCode, 1);
    assert.equal(result.value.error.code, 'RUN_DEADLINE_EXCEEDED');
    assert.equal(trace.count('openSync'), 1);
    assert.equal(trace.count('fstatSync'), 0);
    assert.equal(trace.count('readSync'), 0);
    assert.equal(trace.count('closeSync'), 1);
    assert.deepEqual(trace.late, []);
    assert.equal(trace.descriptors.size, 0);
    assert.ok(c.expiredChecks > 0);
  });
}

test('Census CLI stops after an actual source read consumes its original budget', async t => {
  const f = fixture(t), c = clock();
  let bytesRead = 0;
  const trace = monitor(f, c, (kind, file, value) => {
    if (kind === 'readSync' && file === key(f.file) && value > 0) { bytesRead += value; c.set(100); }
  });
  let result;
  try { result = await invoke(f, 'summary', c); } finally { trace.restore(); }
  assert.ok(bytesRead > 0);
  assert.equal(result.exitCode, 1);
  assert.equal(result.value.error.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(trace.count('readSync'), 1, 'No EOF read or identity recheck follows the expired read.');
  assert.equal(trace.count('closeSync'), 1);
  assert.deepEqual(trace.late, []);
  assert.equal(trace.descriptors.size, 0);
  assert.ok(c.expiredChecks > 0);
});

for (const action of ['summary', 'page']) {
  test('Census CLI ' + action + ' keeps a complete observation when its final source close consumes the budget', async t => {
    const f = fixture(t), expected = await invoke(f, action, clock(), action === 'page' ? { section: 'names' } : {});
    assert.equal(expected.exitCode, 0, expected.output);
    const c = clock();
    let bytesRead = 0;
    const trace = monitor(f, c, (kind, file, value) => {
      if (kind === 'readSync' && file === key(f.file)) bytesRead += value;
      if (kind === 'closeSync' && file === key(f.file)) c.set(100);
    });
    let result;
    try { result = await invoke(f, action, c, action === 'page' ? { section: 'names' } : {}); }
    finally { trace.restore(); }
    assert.equal(bytesRead, f.bytes.length);
    assert.equal(c.now, 100);
    assert.equal(result.exitCode, 0, result.output);
    assert.deepEqual(result.value, expected.value, 'A new late guard must not erase the complete native observation.');
    assert.equal(trace.count('openSync'), 1);
    assert.equal(trace.count('closeSync'), 1);
    assert.deepEqual(trace.late, []);
    assert.equal(trace.descriptors.size, 0);
  });
}

async function section(f, name, request, { limit = 128 } = {}) {
  let offset = 0, snapshot, reportSnapshot, text = '', pages = 0;
  for (; pages < 100; pages++) {
    const result = await request({ section: name, offset, 'limit-bytes': limit, ...(snapshot ? { snapshot } : {}) });
    assert.equal(result.exitCode, 0, result.output);
    const page = result.value;
    assert.equal(page.schema, 'shift.agent-census-page.v1');
    assert.equal(page.projectId, PROJECT);
    assert.equal(page.asOf, AS_OF);
    assert.equal(page.offset, offset);
    assert.equal(page.offsetUnit, 'UTF-8-bytes');
    assert.match(page.snapshot, /^[0-9a-f]{64}$/);
    snapshot ??= page.snapshot; reportSnapshot ??= page.reportSnapshot;
    assert.equal(page.snapshot, snapshot);
    assert.equal(page.reportSnapshot, reportSnapshot);
    assert.ok(Buffer.byteLength(page.chunk) <= limit);
    text += page.chunk;
    if (page.nextOffset === null) return { document: JSON.parse(text), pages: pages + 1, snapshot, reportSnapshot };
    assert.equal(page.nextOffset, offset + Buffer.byteLength(page.chunk));
    assert.ok(page.nextOffset > offset);
    offset = page.nextOffset;
  }
  assert.fail('The actual census section did not make bounded progress.');
}

test('Census configured source retains SHA pinning, native windows and Unicode snapshot pagination', async t => {
  const f = fixture(t);
  const summary = await invoke(f, 'summary', clock());
  assert.equal(summary.exitCode, 0, summary.output);
  assertCompleteSummary(summary.value);
  const names = await section(f, 'names', opts => invoke(f, 'page', clock(), opts));
  assert.ok(names.pages > 1);
  assert.equal(names.reportSnapshot, summary.value.snapshot);
  assert.equal(names.document.fullEvidenceSection, 'roster');
  assert.equal(names.document.names.length, 1);
  assert.equal(names.document.names[0].id, ACTOR);
  assert.equal(names.document.names[0].name, NAME);
  assert.equal(names.document.names[0].sessionType, 'mother');
  assert.deepEqual(names.document.names[0].windows, [60, 30, 15]);

  const oldSha = sha(f.bytes), changed = structuredClone(f.data);
  changed.identities[0].name = 'Changed worker';
  changed.events[0].actorName = 'Changed worker';
  f.writeEvidence(changed);
  const staleBytes = await invoke(f, 'summary', clock(), { sha256: oldSha });
  assert.equal(staleBytes.exitCode, 1);
  assert.equal(staleBytes.value.error.code, 'SOURCE_READ_SHA256_MISMATCH');
  const stalePage = await invoke(f, 'page', clock(), { section: 'names', offset: 1, snapshot: names.snapshot });
  assert.equal(stalePage.exitCode, 1);
  assert.equal(stalePage.value.error.code, 'USAGE_SNAPSHOT_MISMATCH');
});

test('Census completed source refuses new usage I/O after expiry and retains the existing unavailable-hint fallback', async t => {
  const f = fixture(t, { usage: true });
  const baseline = await invoke(f, 'summary', clock());
  assert.equal(baseline.exitCode, 0, baseline.output);
  assertCompleteSummary(baseline.value);
  const observations = [];
  const request = async opts => {
    const c = clock();
    const trace = monitor(f, c, (kind, file) => {
      if (kind === 'closeSync' && file === key(f.file)) c.set(100);
    }, { sql: true });
    let result;
    try { result = await invoke(f, 'page', c, { ...opts, usage: 'yes' }); }
    finally { trace.restore(); }
    observations.push({ lateIO: trace.late, sql: trace.sqlEvents, expiredChecks: c.expiredChecks });
    assert.equal(c.now, 100);
    assert.equal(trace.count('openSync'), 1);
    assert.equal(trace.count('closeSync'), 1);
    assert.equal(trace.descriptors.size, 0);
    return result;
  };
  const coverage = await section(f, 'coverage', request, { limit: 1200 });
  t.diagnostic(JSON.stringify({ pages: coverage.pages, lateIO: observations.reduce((n, row) => n + row.lateIO.length, 0),
    sqlitePhases: observations.reduce((n, row) => n + row.sql.length, 0) }));
  assert.equal(coverage.document.coverage.auxiliary.length, 1);
  assert.equal(coverage.document.coverage.auxiliary[0].source, 'usage');
  assert.equal(coverage.document.coverage.auxiliary[0].status, 'unavailable');
  assert.equal(coverage.document.coverage.auxiliary[0].reason, 'USAGE_READ_UNAVAILABLE:RUN_DEADLINE_EXCEEDED');
  for (const observed of observations) {
    assert.deepEqual(observed.lateIO, []);
    assert.deepEqual(observed.sql, []);
    assert.ok(observed.expiredChecks > 0);
  }
  const summaryClock = clock();
  const trace = monitor(f, summaryClock, (kind, file) => {
    if (kind === 'closeSync' && file === key(f.file)) summaryClock.set(100);
  }, { sql: true });
  let summary;
  try { summary = await invoke(f, 'summary', summaryClock, { usage: 'yes' }); } finally { trace.restore(); }
  assert.equal(summary.exitCode, 0, summary.output);
  assert.deepEqual(windows(summary.value), windows(baseline.value), 'Usage remains optional attribution, not activity proof.');
  assert.deepEqual(trace.late, []);
  assert.deepEqual(trace.sqlEvents, []);
  const retained = readUsage(f.profile);
  assert.equal(retained.records.length, 1);
  assert.equal(retained.records[0].metrics.inputTokens.value, '9007199254740993');
});


// Stdin uses the same public caller budget without opening a project or storage.
async function invokeStdin(action, { context, readInput } = {}) {
  const result = await runAgentCensusCLI({
    positional: ['agents', action],
    flags: { input: '-', 'project-id': PROJECT, 'as-of': AS_OF,
      ...(action === 'page' ? { section: 'names' } : {}) },
  }, {
    ...(context === undefined ? {} : { operationContext: context }),
    ...(readInput === undefined ? {} : { readInput }),
    loadProfile() { assert.fail('Stdin census must not discover or open a project.'); },
    readSource() { assert.fail('Stdin census must not read a configured source.'); },
  });
  assert.ok(result.output.endsWith('\n'));
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
  return { ...result, value: JSON.parse(result.output) };
}

for (const action of ['summary', 'page']) {
  test('Census stdin ' + action + ' refuses an exhausted original budget before input',
    { concurrency: false }, async () => {
      const c = clock();
      c.set(100);
      let reads = 0;
      const result = await invokeStdin(action, {
        context: c.context,
        async readInput() { reads++; return Buffer.from(JSON.stringify(evidence())); },
      });
      assert.equal(reads, 0, 'No stdin read may begin after the original budget expires.');
      assert.equal(result.exitCode, 1, result.output);
      assert.equal(result.value.error?.code, 'RUN_DEADLINE_EXCEEDED', result.output);
      assert.ok(c.expiredChecks > 0);
    });
}

for (const supplied of [true, false]) {
  test('Census stdin passes its ' + (supplied ? 'original live' : 'default') + ' context to the reader',
    { concurrency: false }, async () => {
      const c = supplied ? clock() : null;
      let received, reads = 0;
      const result = await invokeStdin('summary', {
        ...(c ? { context: c.context } : {}),
        async readInput(options) {
          reads++;
          received = options?.operationContext;
          return Buffer.from(JSON.stringify(evidence()));
        },
      });
      assert.equal(result.exitCode, 0, result.output);
      assertCompleteSummary(result.value);
      assert.equal(reads, 1);
      assert.equal(typeof received?.remainingMs, 'function', 'The existing reader receives an operation context.');
      if (c) assert.equal(received, c.context, 'The caller budget is passed unchanged, not restarted.');
      else {
        const remaining = received.remainingMs();
        assert.ok(Number.isInteger(remaining) && remaining > 0 && remaining <= 30000);
      }
    });
}

for (const action of ['summary', 'page']) {
  test('Census stdin ' + action + ' retains fully returned input when its read exhausts the budget',
    { concurrency: false }, async () => {
      const bytes = Buffer.from(JSON.stringify(evidence()));
      const expected = await invokeStdin(action, { readInput: async () => bytes });
      assert.equal(expected.exitCode, 0, expected.output);
      const c = clock();
      let reads = 0;
      const result = await invokeStdin(action, {
        context: c.context,
        async readInput() { reads++; c.set(100); return bytes; },
      });
      assert.equal(reads, 1);
      assert.equal(c.context.remainingMs(), 0);
      assert.equal(result.exitCode, 0, result.output);
      assert.deepEqual(result.value, expected.value, 'Known completed input must not be discarded by a late budget check.');
    });
}

test('Census stdin retains the original input refusal when the read also exhausts its budget',
  { concurrency: false }, async () => {
    const c = clock();
    let reads = 0;
    const result = await invokeStdin('summary', {
      context: c.context,
      async readInput() {
        reads++;
        c.set(100);
        throw new ShiftError('CENSUS_INPUT_UNAVAILABLE', 'The selected input could not be read.');
      },
    });
    assert.equal(reads, 1);
    assert.equal(result.exitCode, 1, result.output);
    assert.equal(result.value.error?.code, 'CENSUS_INPUT_UNAVAILABLE', result.output);
  });

// Exercise the actual default reader with controlled chunk/EOF delivery.
async function withStdin(input, invoke) {
  const original = Object.getOwnPropertyDescriptor(process, 'stdin');
  Object.defineProperty(process, 'stdin', { configurable: true, value: input });
  try { return await invoke(); }
  finally { Object.defineProperty(process, 'stdin', original); }
}

test('Census default stdin reader stops before the next chunk when its original budget expires',
  { concurrency: false }, async () => {
    const c = clock(), bytes = Buffer.from(JSON.stringify(evidence()));
    let nextCalls = 0, closed = 0;
    const input = {
      isTTY: false,
      [Symbol.asyncIterator]() {
        return {
          async next() {
            nextCalls++;
            if (nextCalls === 1) { c.set(100); return { done: false, value: bytes.subarray(0, 20) }; }
            if (nextCalls === 2) return { done: false, value: bytes.subarray(20) };
            return { done: true };
          },
          async return() { closed++; return { done: true }; },
        };
      },
    };
    const raw = await withStdin(input, () => runCLI([
      'agents', 'summary', '--input', '-', '--project-id', PROJECT, '--as-of', AS_OF,
    ], { env: {}, operationContext: c.context }));
    const result = { ...raw, value: JSON.parse(raw.output) };
    assert.equal(result.exitCode, 1, result.output);
    assert.equal(result.value.error?.code, 'RUN_DEADLINE_EXCEEDED', result.output);
    assert.equal(nextCalls, 1, 'Expiry after a chunk must prevent requesting another chunk.');
    assert.equal(closed, 1, 'The active iterator is closed once after the read is refused.');
  });

test('Census default stdin reader retains complete bytes when receiving EOF exhausts its budget',
  { concurrency: false }, async () => {
    const c = clock(), bytes = Buffer.from(JSON.stringify(evidence()));
    const expected = await invokeStdin('summary', { readInput: async () => bytes });
    assert.equal(expected.exitCode, 0, expected.output);
    let nextCalls = 0;
    const input = {
      isTTY: false,
      [Symbol.asyncIterator]() {
        return {
          async next() {
            nextCalls++;
            if (nextCalls === 1) return { done: false, value: bytes };
            c.set(100);
            return { done: true };
          },
        };
      },
    };
    const raw = await withStdin(input, () => runCLI([
      'agents', 'summary', '--input', '-', '--project-id', PROJECT, '--as-of', AS_OF,
    ], { env: {}, operationContext: c.context }));
    const result = { ...raw, value: JSON.parse(raw.output) };
    assert.equal(nextCalls, 2);
    assert.equal(c.context.remainingMs(), 0);
    assert.equal(result.exitCode, 0, result.output);
    assert.deepEqual(result.value, expected.value, 'Verified EOF leaves a complete observation available to render.');
  });
