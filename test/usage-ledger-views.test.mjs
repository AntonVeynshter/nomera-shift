import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import * as ledger from '../src/usage-ledger.mjs';
import { usageSummary, readUsageReport, boundedUsagePage } from '../src/usage-service.mjs';
import { summarizeUsage } from '../src/usage-report.mjs';
import { createUsageExport } from '../src/usage-export.mjs';
import { emptyMetrics, metric } from '../src/usage-normalize.mjs';

const projectId = 'ledger-views-fixture';
const timestamp = '2026-12-06T10:00:00.000Z';
const epoch = Date.parse(timestamp) / 1000;
const roleA = 'Café lead';
const sha = value => createHash('sha256').update(value).digest('hex');
const nativeRow = (id, input = 100) => ({ id, model: 'view-fixture', created_at: epoch,
  usage: { input_tokens: input, output_tokens: 10, total_tokens: input + 10,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 } } });

function fixture(t, { initialize = true } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-ledger-views-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'data'));
  const sources = ['a', 'b'].map(id => ({ id, adapter: 'openai-api', path: 'data/' + id + '.jsonl',
    format: 'jsonl', scopeId: 'fixture-account', context: {
      taskId: 'task-' + id, attemptId: 'attempt-' + id, sessionId: 'session-' + id,
      role: id === 'a' ? roleA : 'tester', machineId: 'fixture-machine',
    } }));
  const profile = { root, privateRoot: path.join(root, '.nomera-shift'), projectId,
    usage: { schemaVersion: 1, allowedRoots: ['data'], sources, maxEvents: 32 } };
  for (const id of ['a', 'b']) {
    fs.writeFileSync(path.join(root, 'data', id + '.jsonl'), JSON.stringify(nativeRow(id + '-1')) + '\n');
    if (initialize) ledger.importUsage(profile, { sourceId: id });
  }
  return { root, profile, database: path.join(root, '.nomera-shift', 'usage', 'ledger.sqlite') };
}

function append(f, id, row) {
  fs.appendFileSync(path.join(f.root, 'data', id + '.jsonl'), JSON.stringify(row) + '\n');
  return ledger.importUsage(f.profile, { sourceId: id });
}

// Direct normalized fixtures isolate existing projection semantics; these are
// not a provider-adapter qualification or observations of a real workload.
function numericRecord(id, overrides = {}) {
  return { schemaVersion: 1, id: sha(id), projectId, provider: 'openai', model: 'view-fixture',
    client: 'projection-fixture', taskId: 'task-a', attemptId: 'attempt-extra', sessionId: 'session-extra',
    agentId: null, role: 'developer', runId: null, machineId: 'fixture-machine', phase: 'development',
    timestamp, observedAt: timestamp, status: 'final', granularity: 'request', overlapKey: null, revision: null,
    metrics: { ...emptyMetrics(), inputTokens: metric('7'), outputTokens: metric('2'), modelCalls: metric('1') },
    source: { adapter: 'openai-api', version: '1', scopeId: 'fixture-account', requestId: id, cumulative: false },
    rawUsage: { input_tokens: '7', output_tokens: '2' }, ...overrides };
}
function importProjectionFixtures(f, records) {
  const source = { id: 'projection', adapter: 'openai-api', path: 'data/projection.json', scopeId: 'fixture-account' };
  f.profile.usage.sources.push(source);
  fs.writeFileSync(path.join(f.root, source.path), JSON.stringify(records));
  return ledger.importUsage(f.profile, { sourceId: source.id }, { parse(text) {
    const events = JSON.parse(text);
    return { events, diagnostics: [], coverage: { complete: true, reasons: [], observedRecords: events.length,
      acceptedRecords: events.length }, consumedBytes: Buffer.byteLength(text), checkpoint: { schemaVersion: 1, ordinal: events.length } };
  } });
}
function tree(root) {
  const rows = [];
  function visit(dir, relative = '') {
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name), ref = relative ? relative + '/' + name : name;
      const stat = fs.statSync(full, { bigint: true });
      if (stat.isDirectory()) { rows.push([ref, 'directory']); visit(full, ref); }
      else rows.push([ref, String(stat.size), String(stat.mtimeNs), sha(fs.readFileSync(full))]);
    }
  }
  visit(root);
  return rows;
}
function withoutStorageAccess(f, action) {
  const lstat = fs.lstatSync, open = fs.openSync, prepare = DatabaseSync.prototype.prepare;
  let probes = 0;
  const guard = (original, target, args) => {
    if (typeof target === 'string' && target.startsWith(f.root)) { probes++; throw Error('UNEXPECTED_STORAGE_ACCESS'); }
    return original(target, ...args);
  };
  fs.lstatSync = (target, ...args) => guard(lstat, target, args);
  fs.openSync = (target, ...args) => guard(open, target, args);
  DatabaseSync.prototype.prepare = function () { probes++; throw Error('UNEXPECTED_SQLITE_ACCESS'); };
  try { action(); assert.equal(probes, 0); }
  finally { fs.lstatSync = lstat; fs.openSync = open; DatabaseSync.prototype.prepare = prepare; }
}
function inputTotal(view) {
  return view.records.reduce((sum, record) => sum + BigInt(record.metrics.inputTokens.value), 0n).toString();
}
function afterFirstClose(action, read) {
  const close = DatabaseSync.prototype.close;
  let fired = false;
  DatabaseSync.prototype.close = function (...args) {
    const result = close.apply(this, args);
    if (!fired) { fired = true; action(); }
    return result;
  };
  try { const result = read(); assert.equal(fired, true); return result; }
  finally { DatabaseSync.prototype.close = close; }
}
function twoOrdinaryImports(f) {
  assert.equal(append(f, 'a', nativeRow('a-2', 100)).inserted, 1);
  assert.equal(append(f, 'b', nativeRow('b-2', 50)).inserted, 1);
}

test('exports the bounded multi-view reader', () => {
  assert.equal(typeof ledger.readUsageViews, 'function');
});

test('a batch reuses one physical read and preserves stable singleton projections', t => {
  const f = fixture(t);
  const filters = [{}, { taskId: 'task-a' }, { taskId: 'task-b' }, { role: roleA },
    { from: timestamp, to: '2026-12-06T11:00:00.000Z' }, { limit: 1, offset: 1 }];
  const expected = filters.map(filter => ledger.readUsage(f.profile, filter));
  const prepare = DatabaseSync.prototype.prepare, exec = DatabaseSync.prototype.exec;
  const queries = new Map(); let begins = 0, commits = 0;
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    queries.set(sql, (queries.get(sql) || 0) + 1);
    return prepare.call(this, sql, ...args);
  };
  DatabaseSync.prototype.exec = function (sql, ...args) {
    if (sql === 'BEGIN') begins++;
    if (sql === 'COMMIT') commits++;
    return exec.call(this, sql, ...args);
  };
  let views;
  try { views = ledger.readUsageViews(f.profile, filters); }
  finally { DatabaseSync.prototype.prepare = prepare; DatabaseSync.prototype.exec = exec; }
  assert.deepEqual(views, expected);
  for (const sql of ['SELECT COUNT(*) AS n FROM records', 'SELECT json FROM records ORDER BY id',
    'SELECT json FROM sources ORDER BY id', 'SELECT DISTINCT event_id FROM conflicts']) assert.equal(queries.get(sql), 1, sql);
  assert.equal(begins, 1); assert.equal(commits, 1);
  const maximum = ledger.readUsageViews(f.profile, Array.from({ length: 16 }, () => ({ taskId: 'task-a' })));
  assert.equal(maximum.length, 16);
  for (const view of maximum) assert.deepEqual(view, expected[1]);
  console.log('VIEW_READ_COUNTS ' + JSON.stringify({ views: views.length, readTransactions: begins, commits }));
});

test('invalid or sparse batches fail before storage observation', t => {
  const f = fixture(t);
  const sparse = new Array(2); sparse[0] = {};
  for (const batch of [undefined, null, {}, [], 'views', Array.from({ length: 17 }, () => ({})), sparse]) {
    withoutStorageAccess(f, () => assert.throws(() => ledger.readUsageViews(f.profile, batch),
      { code: 'USAGE_VIEW_BATCH_INVALID' }));
  }
});

test('every view filter including pagination validates before the first read', t => {
  const f = fixture(t);
  const invalid = [
    [null, 'USAGE_FILTER_INVALID'], [[], 'USAGE_FILTER_INVALID'], [{ unsupported: 'x' }, 'USAGE_FILTER_INVALID'],
    [{ taskId: null }, 'USAGE_EVENT_INVALID'], [{ role: '' }, 'USAGE_ROLE_INVALID'],
    [{ from: '2026-02-30T00:00:00Z' }, 'USAGE_FILTER_INVALID'],
    [{ from: timestamp, to: timestamp }, 'USAGE_FILTER_INVALID'],
    [{ projectId: 'different-project' }, 'USAGE_PROJECT_MISMATCH'],
    [{ limit: 0 }, 'USAGE_PROFILE_INVALID'], [{ limit: 33 }, 'USAGE_PROFILE_INVALID'],
    [{ offset: -1 }, 'USAGE_PROFILE_INVALID'], [{ offset: Number.MAX_SAFE_INTEGER + 1 }, 'USAGE_PROFILE_INVALID'],
  ];
  for (const [filter, code] of invalid) withoutStorageAccess(f, () =>
    assert.throws(() => ledger.readUsageViews(f.profile, [{ taskId: 'task-a' }, filter]), { code }));
});

test('unconfigured and uninitialized batches preserve unavailable coverage without creating storage', t => {
  const f = fixture(t, { initialize: false }), before = tree(f.root);
  const filters = [{}, { taskId: 'task-a', limit: 1 }];
  for (const profile of [f.profile, { root: f.root, privateRoot: f.profile.privateRoot, projectId }]) {
    const expected = filters.map(filter => ledger.readUsage(profile, filter));
    assert.deepEqual(ledger.readUsageViews(profile, filters), expected);
    for (const view of expected) { assert.equal(view.initialized, false); assert.equal(view.coverage.complete, false); }
  }
  assert.deepEqual(tree(f.root), before);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift')), false);
});

test('unknown attribution clocks and partial status preserve each view coverage exactly', t => {
  const f = fixture(t);
  importProjectionFixtures(f, [numericRecord('unassigned', { taskId: null }),
    numericRecord('unknown-time', { timestamp: null, observedAt: null }),
    numericRecord('partial-b', { taskId: 'task-b', status: 'partial' })]);
  const filters = [{ taskId: 'task-a' }, { taskId: 'task-b' },
    { taskId: 'task-a', from: timestamp, to: '2026-12-06T11:00:00.000Z' }, { limit: 1, offset: 1 }];
  const views = ledger.readUsageViews(f.profile, filters);
  assert.deepEqual(views, filters.map(filter => ledger.readUsage(f.profile, filter)));
  assert.equal(views[0].unknownFilterRecords, 1);
  assert.equal(views[2].unknownFilterRecords, 2);
  assert.ok(!views[0].coverage.reasons.includes('PARTIAL_USAGE_RECORDS'));
  assert.ok(views[1].coverage.reasons.includes('PARTIAL_USAGE_RECORDS'));
  assert.ok(views[2].coverage.reasons.includes('FILTER_ATTRIBUTION_UNKNOWN'));
  assert.ok(views[3].coverage.reasons.includes('PAGINATED_RESULT'));
});

const scopedUnknownCases = [
  ['unrelated-task-with-unknown-time',
    { taskId: 'task-b', timestamp: null, observedAt: null },
    { from: timestamp, to: '2026-12-06T11:00:00.000Z' }, 0],
  ['unknown-role-before-known-task-mismatch',
    { role: null, taskId: 'task-b' }, { role: roleA }, 0],
  ['known-role-mismatch-before-unknown-task',
    { role: 'another-role', taskId: null }, { role: roleA }, 0],
  ['unknown-task-before-period',
    { taskId: null, timestamp: '2026-12-06T09:59:59.999Z' },
    { from: timestamp, to: '2026-12-06T11:00:00.000Z' }, 0],
  ['unknown-task-at-excluded-upper-bound',
    { taskId: null, timestamp: '2026-12-06T11:00:00.000Z' },
    { from: timestamp, to: '2026-12-06T11:00:00.000Z' }, 0],
  ['unknown-task-with-different-measurement-quality',
    { taskId: null, metrics: { ...emptyMetrics(),
      inputTokens: metric('7', 'estimated'), outputTokens: metric('2', 'estimated') } },
    { quality: 'measured' }, 0],
  ['unknown-time-with-different-measurement-quality',
    { timestamp: null, observedAt: null, metrics: { ...emptyMetrics(),
      inputTokens: metric('7', 'estimated'), outputTokens: metric('2', 'estimated') } },
    { quality: 'measured', from: timestamp, to: '2026-12-06T11:00:00.000Z' }, 0],
  ['compatible-task-with-unknown-time',
    { timestamp: null, observedAt: null },
    { from: timestamp, to: '2026-12-06T11:00:00.000Z' }, 1],
  ['unknown-task-at-included-lower-bound',
    { taskId: null }, { from: timestamp, to: '2026-12-06T11:00:00.000Z' }, 1],
  ['unknown-role-with-compatible-task',
    { role: null }, { role: roleA }, 1],
  ['multiple-unknown-fields-count-one-record',
    { taskId: null, timestamp: null, observedAt: null },
    { from: timestamp, to: '2026-12-06T11:00:00.000Z' }, 1],
];

for (const granularity of ['session', 'turn']) {
  const aggregate = { granularity, timestamp: '2026-12-06T12:00:00.000Z',
    observedAt: '2026-12-06T12:00:00.000Z' };
  const interval = { from: timestamp, to: '2026-12-06T11:00:00.000Z' };
  scopedUnknownCases.push(
    [granularity + '-unknown-task-outside-period', { ...aggregate, taskId: null }, interval, 1],
    [granularity + '-known-other-task-with-unknown-role',
      { ...aggregate, taskId: 'task-b', role: null }, { ...interval, role: roleA }, 0],
    [granularity + '-unknown-task-with-different-quality',
      { ...aggregate, taskId: null, metrics: { ...emptyMetrics(),
        inputTokens: metric('7', 'estimated'), outputTokens: metric('2', 'estimated') } },
      { ...interval, quality: 'measured' }, 0],
  );
}

for (const [label, overrides, scope, expectedUnknown] of scopedUnknownCases) {
  test('conjunctive usage coverage: ' + label, t => {
    const f = fixture(t), filters = { taskId: 'task-a', ...scope };
    const original = ledger.readUsage(f.profile, filters);
    assert.equal(original.coverage.complete, true);
    assert.equal(inputTotal(original), '100');
    importProjectionFixtures(f, [numericRecord('scope-' + label, overrides)]);
    const beforeReads = tree(f.root);
    const selected = ledger.readUsage(f.profile, filters);
    assert.deepEqual(selected.records, original.records, 'unselected records cannot change the selected facts');
    assert.equal(inputTotal(selected), '100');
    assert.equal(selected.totalRecords, original.totalRecords + 1);
    assert.equal(selected.matchedRecords, original.matchedRecords);
    assert.equal(selected.excludedRecords, 0, 'scope mismatch is not a ledger conflict or overlap');
    assert.equal(selected.unknownFilterRecords, expectedUnknown);
    assert.equal(selected.coverage.complete, expectedUnknown === 0);
    assert.equal(selected.coverage.reasons.includes('FILTER_ATTRIBUTION_UNKNOWN'), expectedUnknown !== 0);
    assert.deepEqual(ledger.readUsageViews(f.profile, [filters, {}])[0], selected);
    const summary = usageSummary(f.profile, { filters });
    assert.equal(summary.records, original.records.length);
    assert.equal(summary.totals.inputTokens.measured, '100');
    assert.equal(summary.coverage.complete, expectedUnknown === 0);
    assert.equal(summary.coverage.reasons.includes('FILTER_ATTRIBUTION_UNKNOWN'), expectedUnknown !== 0);
    const expectedUnplaced = ['compatible-task-with-unknown-time',
      'multiple-unknown-fields-count-one-record'].includes(label) ? 1 : 0;
    assert.equal(summary.coverage.unplacedTimeRecords, expectedUnplaced);
    assert.equal(summary.coverage.reasons.includes('UNPLACED_TIME_RECORDS'), expectedUnplaced !== 0);
    assert.deepEqual(tree(f.root), beforeReads, 'single, batch and report reads leave source and ledger files unchanged');
  });
}

test('filtered usage reports retain unplaced time through JSON pages and export', async t => {
  const f = fixture(t);
  append(f, 'a', nativeRow('a-2', 50));
  importProjectionFixtures(f, [
    numericRecord('unplaced-one', { role: roleA, timestamp: null, observedAt: null }),
    numericRecord('unplaced-two', { role: roleA, timestamp: null, observedAt: null }),
    numericRecord('unknown-task-known-time', { role: roleA, taskId: null }),
    numericRecord('unknown-role-known-time', { role: null }),
    numericRecord('foreign-task-no-time', { role: roleA, taskId: 'task-b', timestamp: null, observedAt: null }),
  ]);
  const filters = { taskId: 'task-a', role: roleA, from: timestamp, to: '2026-12-06T11:00:00.000Z' };
  const beforeReads = tree(f.root);
  const selected = ledger.readUsage(f.profile, filters);
  assert.equal(selected.records.length, 2);
  assert.equal(inputTotal(selected), '150');
  assert.equal(selected.unknownFilterRecords, 4, 'unknown metadata is distinct from unknown time');
  const summary = usageSummary(f.profile, { filters });
  const report = readUsageReport(f.profile, { filters });
  assert.deepEqual(report, summary);
  assert.equal(report.records, 2);
  assert.equal(report.totals.inputTokens.measured, '150');
  assert.equal(report.coverage.unknownTimeRecords, 0);
  assert.equal(report.coverage.unplacedTimeRecords, 2);
  assert.ok(report.coverage.reasons.includes('UNPLACED_TIME_RECORDS'));
  assert.ok(report.coverage.reasons.includes('FILTER_ATTRIBUTION_UNKNOWN'));

  // The direct summarizer must still count records in an unfiltered ledger view.
  const direct = summarizeUsage(ledger.readUsage(f.profile), { filters });
  assert.equal(direct.coverage.unplacedTimeRecords, 2);
  assert.equal(direct.totals.inputTokens.measured, '150');
  const withoutWindow = usageSummary(f.profile, { filters: { taskId: 'task-a', role: roleA } });
  assert.equal(withoutWindow.coverage.unplacedTimeRecords, 0);
  assert.equal(withoutWindow.coverage.unknownTimeRecords, 2);
  assert.equal(withoutWindow.records, 4);
  assert.equal(withoutWindow.totals.inputTokens.measured, '164');
  const [whole, pageView] = ledger.readUsageViews(f.profile, [filters, { ...filters, offset: 1, limit: 1 }]);
  assert.equal(whole.unplacedTimeRecords, 2);
  assert.equal(pageView.unplacedTimeRecords, 2, 'ledger pagination does not erase coverage');
  assert.deepEqual(pageView.records, whole.records.slice(1, 2));

  let offset = 0, snapshot = null, text = '', pages = 0;
  do {
    const page = boundedUsagePage(report, { format: 'json', offset, snapshot });
    assert.ok(Buffer.byteLength(JSON.stringify(page) + '\n') <= 2048);
    assert.ok(page.nextOffset === null || page.nextOffset > offset);
    text += page.chunk;
    snapshot = page.snapshot;
    offset = page.nextOffset;
    pages++;
  } while (offset !== null);
  assert.ok(pages > 1);
  assert.deepEqual(JSON.parse(text), report);
  assert.deepEqual(tree(f.root), beforeReads, 'summary and JSON pages do not mutate the ledger');

  const exported = await createUsageExport(f.profile, { filters, format: 'json' },
    { actorId: '11111111-1111-4111-8111-111111111111' });
  const content = fs.readFileSync(path.join(f.root, exported.export), 'utf8');
  assert.equal(exported.bytes, Buffer.byteLength(content));
  assert.deepEqual(JSON.parse(content), report);
});

test('conflicts and mixed granularities remain globally excluded in every view', t => {
  const f = fixture(t);
  const original = ledger.readUsage(f.profile, { taskId: 'task-a' }).records[0];
  const overlap = sha('shared-overlap');
  importProjectionFixtures(f, [
    { ...original, metrics: { ...original.metrics, inputTokens: metric('999') } },
    numericRecord('overlap-request', { taskId: 'task-b', overlapKey: overlap }),
    numericRecord('overlap-session', { taskId: 'task-b', overlapKey: overlap, granularity: 'session',
      source: { adapter: 'openai-api', version: '1', scopeId: 'fixture-account',
        requestId: 'overlap-session', cumulative: true } }),
  ]);
  const filters = [{ taskId: 'task-a' }, { taskId: 'task-b' }, {}];
  const views = ledger.readUsageViews(f.profile, filters);
  assert.deepEqual(views, filters.map(filter => ledger.readUsage(f.profile, filter)));
  for (const view of views) {
    assert.equal(view.excludedRecords, 3); assert.equal(view.conflicts, 1);
    assert.equal(view.coverage.complete, false);
    assert.ok(view.coverage.reasons.includes('CONFLICTING_USAGE_RECORDS'));
    assert.ok(view.coverage.reasons.includes('OVERLAPPING_USAGE_GRANULARITIES'));
  }
});

test('batch reads leave all fixture bytes timestamps and members unchanged', t => {
  const f = fixture(t), before = tree(f.root);
  const filters = [{ taskId: 'task-a' }, { taskId: 'task-b' }];
  const first = ledger.readUsageViews(f.profile, filters);
  assert.deepEqual(ledger.readUsageViews(f.profile, filters), first);
  assert.deepEqual(tree(f.root), before);
});

test('separate singleton reads can observe the controlled two-import change', t => {
  const f = fixture(t);
  const views = afterFirstClose(() => twoOrdinaryImports(f), () =>
    [ledger.readUsage(f.profile, { taskId: 'task-a' }), ledger.readUsage(f.profile, { taskId: 'task-b' })]);
  assert.deepEqual(views.map(inputTotal), ['100', '150']);
  console.log('VIEW_SNAPSHOT_CONTROL ' + JSON.stringify({ reader: 'separate-singletons', input: views.map(inputTotal) }));
});

test('one materialized state survives two ordinary imports at reader close', t => {
  const f = fixture(t), filters = [{ taskId: 'task-a' }, { taskId: 'task-b' }];
  const expected = filters.map(filter => ledger.readUsage(f.profile, filter));
  const views = afterFirstClose(() => twoOrdinaryImports(f), () => ledger.readUsageViews(f.profile, filters));
  assert.deepEqual(views, expected);
  assert.deepEqual(views.map(inputTotal), ['100', '100']);
  const later = filters.map(filter => ledger.readUsage(f.profile, filter));
  assert.deepEqual(later.map(inputTotal), ['200', '150']);
  console.log('VIEW_SNAPSHOT_CONTROL ' + JSON.stringify({ reader: 'one-materialized-state',
    input: views.map(inputTotal), later: later.map(inputTotal), concurrencyClaim: false }));
});

test('a batch read failure releases the transaction and preserves its error', t => {
  const f = fixture(t), failure = new Error('SYNTHETIC_BATCH_READ_FAILURE');
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    const statement = prepare.call(this, sql, ...args);
    if (sql === 'SELECT json FROM sources ORDER BY id') return { all() { throw failure; } };
    return statement;
  };
  try { assert.throws(() => ledger.readUsageViews(f.profile, [{}, { taskId: 'task-a' }]), error => error === failure); }
  finally { DatabaseSync.prototype.prepare = prepare; }
  assert.equal(append(f, 'a', nativeRow('after-failure', 1)).inserted, 1);
  assert.equal(inputTotal(ledger.readUsage(f.profile, { taskId: 'task-a' })), '101');
});

test('batch reads keep the existing sidecar refusal and do not recover storage', t => {
  const f = fixture(t), sidecar = f.database + '-journal';
  fs.writeFileSync(sidecar, 'SYNTHETIC_NOT_A_RECOVERY_JOURNAL', { flag: 'wx' });
  const before = tree(f.root);
  assert.throws(() => ledger.readUsageViews(f.profile, [{}, { taskId: 'task-a' }]), { code: 'USAGE_STORAGE_BUSY' });
  assert.deepEqual(tree(f.root), before);
});


for (const granularity of ['session', 'turn']) {
  test('aggregate time coverage survives ledger and service filtering for ' + granularity, t => {
    const f = fixture(t);
    importProjectionFixtures(f, [numericRecord('aggregate-outside', {
      granularity, timestamp: '2026-12-06T12:00:00.000Z',
      observedAt: '2026-12-06T12:00:00.000Z',
    })]);
    const filters = { taskId: 'task-a', from: timestamp, to: '2026-12-06T11:00:00.000Z' };
    const before = tree(f.root);
    const selected = ledger.readUsage(f.profile, filters);
    assert.equal(selected.records.length, 1);
    assert.equal(inputTotal(selected), '100');
    assert.equal(selected.coverage.complete, false);
    assert.ok(selected.coverage.reasons.includes('AGGREGATE_TIME_NOT_REQUEST_TIME'));
    const summary = usageSummary(f.profile, { filters });
    assert.equal(summary.records, 1);
    assert.equal(summary.totals.inputTokens.measured, '100');
    assert.equal(summary.coverage.complete, false);
    assert.ok(summary.coverage.reasons.includes('AGGREGATE_TIME_NOT_REQUEST_TIME'));
    const other = usageSummary(f.profile, { filters: { ...filters, taskId: 'task-b' } });
    assert.equal(other.records, 1);
    assert.equal(other.coverage.complete, true, 'another task does not inherit aggregate timing uncertainty');
    assert.equal(other.coverage.reasons.includes('AGGREGATE_TIME_NOT_REQUEST_TIME'), false);
    const all = usageSummary(f.profile, { filters: { taskId: 'task-a' } });
    assert.equal(all.totals.inputTokens.measured, '107');
    assert.equal(all.coverage.complete, true);
    assert.deepEqual(tree(f.root), before, 'reads preserve source and ledger files');
  });
}

test('aggregate time coverage does not cross the public measurement-quality filter', t => {
  const f = fixture(t);
  importProjectionFixtures(f, [numericRecord('estimated-aggregate', {
    granularity: 'session', timestamp: '2026-12-06T12:00:00.000Z',
    metrics: { ...emptyMetrics(), inputTokens: metric('7', 'estimated'), outputTokens: metric('2', 'estimated') },
  })]);
  const filters = { taskId: 'task-a', quality: 'measured', from: timestamp, to: '2026-12-06T11:00:00.000Z' };
  const direct = ledger.readUsage(f.profile, filters);
  assert.equal(direct.records.length, 1);
  assert.equal(direct.coverage.complete, true);
  const measured = usageSummary(f.profile, { filters });
  assert.equal(measured.records, 1);
  assert.equal(measured.totals.inputTokens.measured, '100');
  assert.equal(measured.totals.inputTokens.estimated, null);
  assert.equal(measured.coverage.complete, true);
  const estimated = usageSummary(f.profile, { filters: { ...filters, quality: 'estimated' } });
  assert.equal(estimated.records, 0);
  assert.equal(estimated.totals.inputTokens.estimated, null);
  assert.equal(estimated.coverage.complete, false);
  assert.ok(estimated.coverage.reasons.includes('AGGREGATE_TIME_NOT_REQUEST_TIME'));
  const unknownFilters = { ...filters, quality: 'unknown' };
  assert.equal(ledger.readUsage(f.profile, unknownFilters).records.length, 1);
  const unknown = usageSummary(f.profile, { filters: unknownFilters });
  assert.equal(unknown.records, 1);
  assert.equal(unknown.totals.inputTokens.measured, '100', 'matching unknown fields do not relabel measured fields');
  assert.equal(unknown.coverage.complete, false);
  assert.ok(unknown.coverage.reasons.includes('AGGREGATE_TIME_NOT_REQUEST_TIME'));
});

test('aggregate time filter support keeps quality validation explicit before storage access', t => {
  const f = fixture(t);
  for (const quality of ['', ' ', 'Measured', 'other', null, undefined, {}, true]) {
    const filters = { quality };
    withoutStorageAccess(f, () => {
      assert.throws(() => ledger.readUsage(f.profile, filters), { code: 'USAGE_FILTER_INVALID' });
      assert.throws(() => usageSummary(f.profile, { filters }), { code: 'USAGE_FILTER_INVALID' });
    });
  }
  withoutStorageAccess(f, () => assert.throws(() => ledger.readUsage(f.profile, { quality: 'measured', extra: 'x' }),
    { code: 'USAGE_FILTER_INVALID' }));
});
