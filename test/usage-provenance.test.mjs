import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { importUsage, readUsage } from '../src/usage-ledger.mjs';
import { usageSummary } from '../src/usage-service.mjs';
import { ADDITIONAL_METRIC_KEYS } from '../src/usage-normalize.mjs';
import { PILOT_SDK_FRAME_MEASUREMENT } from '../src/usage-pilot-receipts.mjs';

const MARKER = 'SYNTHETIC_PROVENANCE_RAW_BODY_MUST_NOT_BE_STORED';
const INVOCATION = '10000000-0000-4000-8000-000000000001';
const hash = value => createHash('sha256').update(value).digest('hex');
const canonical = value => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
  : value && typeof value === 'object' ? '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
    : JSON.stringify(value);
const ref = file => ({ file, pointer: '' });
function scenario() {
  const calls = { inspect: 2, snapshot: 3, input: 1, capture: 1, focus: 1 };
  return { ok: true, kind: 'scenario-evidence', schema: 'shift.scenario-evidence-index.v1',
    runId: 'native-scenario-run', scenarioId: 'native-scenario', sourceDigest: 'a'.repeat(64),
    history: { validation: 'reducer-validated', view: 'immutable-success' }, nativeAcceptance: 'not_claimed',
    offset: 0, nextOffset: null, exhausted: true, totalItems: 2, rawText: MARKER,
    items: [{ kind: 'accounting', cost: {
      scope: 'scenario-controller', basis: 'event-correlated-recorded-controller-adapter-calls',
      providerInternals: 'outside-this-counter', recordedTotalsComplete: true, unknownInvocations: 0,
      totalAdapterCalls: { ...calls } } },
    { kind: 'invocation', invocationId: INVOCATION, recordedState: 'result-recorded',
      costState: 'complete-controller-interval', costVerification: 'event-segment-correlated', recordedOutcome: 'passed',
      recordedAdapterCalls: { ...calls }, recordedControllerModelCalls: 0, controllerDurationMs: 100,
      controllerDurationBasis: 'recorded-utc-host-window', cumulativeElapsedNotSummed: true,
      intent: ref('invocations/' + INVOCATION + '.intent.json'),
      result: ref('invocations/' + INVOCATION + '.result.json'),
      ref: ref('invocations/' + INVOCATION + '.result.json'), content: MARKER }] };
}
function sdk() {
  return { schemaVersion: 1, status: 'passed', cleanClose: true, era: 'modern',
    version: '0.1.0-pilot.6', source: { revision: 'a'.repeat(40), tree: 'b'.repeat(40) },
    atUtc: '2026-12-06T10:00:00.000Z', inputSha256: 'c'.repeat(64),
    calls: 1, cliCount: 1, connections: 1, cataloguePages: 1, toolNames: ['shift_source_read'],
    frameMeasurement: PILOT_SDK_FRAME_MEASUREMENT, roleList: { content: MARKER },
    measurements: { toolResults: [{ session: 'fixture', name: 'shift_source_read', neutral: 50, result: 100, frame: 140 }],
      cliResults: [{ label: 'first', bytes: 42, exitCode: 0 }],
      maximumNeutralResultBytes: 50, maximumActualSdkResultBytes: 100, maximumCliBytes: 42,
      maximumActualCatalogueBytes: 120, maximumDecodedIncomingFrameBytes: 140, maximumDecodedOutgoingFrameBytes: 80 } };
}
function qualifier() {
  return { marker: 'closed-qualifier', startedAt: '2026-12-06T10:01:00.000Z', endedAt: '2026-12-06T10:01:00.112Z',
    durationMs: 111, status: 0, signal: null, stdoutBytes: 42, stderrBytes: 0, content: MARKER,
    result: { status: 'passed', runId: 'native-run' } };
}
function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-usage-provenance-')));
  fs.mkdirSync(path.join(root, 'data'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }));
  const profile = { projectId: 'provenance-fixture', root, privateRoot: path.join(root, '.nomera-shift'),
    usage: { schemaVersion: 1, allowedRoots: ['data'], sources: [] } };
  const database = path.join(root, '.nomera-shift', 'usage', 'ledger.sqlite');
  const add = (id, adapter, record, { pretty = false, mode } = {}) => {
    fs.writeFileSync(path.join(root, 'data', id + '.json'), JSON.stringify(record, null, pretty ? 2 : undefined));
    profile.usage.sources.push({ id, adapter, path: 'data/' + id + '.json', scopeId: 'explicit-observation',
      ...(mode ? { mode } : {}), context: {} });
    return id;
  };
  const row = () => {
    const db = new DatabaseSync(database, { readOnly: true });
    try { return db.prepare('SELECT json, fingerprint FROM records ORDER BY id').all(); }
    finally { db.close(); }
  };
  const privateValuesAbsent = () => {
    assert.equal(fs.readFileSync(database).includes(Buffer.from(MARKER)), false);
    assert.ok(!JSON.stringify(readUsage(profile)).includes(MARKER));
    assert.ok(!JSON.stringify(usageSummary(profile)).includes(MARKER));
  };
  return { profile, database, add, row, privateValuesAbsent };
}

// Candidate ledgers created before provenance comparison used this precise
// semantic fingerprint shape. It deliberately omits raw and nested provenance.
// Keep this historical fixture shape independent of the current production helper.
function preProvenanceFingerprint(event) {
  const { source, timestamp, observedAt, rawUsage, revision, metrics, ...rest } = event;
  const comparableMetrics = Object.fromEntries(Object.entries(metrics).filter(([key, item]) =>
    !ADDITIONAL_METRIC_KEYS.includes(key) || item?.value !== null && item?.value !== undefined));
  return hash(canonical({ ...rest, metrics: comparableMetrics, source: {
    scopeId: source.scopeId, requestId: source.requestId, cumulative: source.cumulative,
    ...(source.estimator ? { estimator: source.estimator } : {}),
  } }));
}

test('Scenario method redistribution with unchanged entry total conflicts across independently imported receipts', t => {
  const f = fixture(t), first = scenario(), changed = scenario();
  changed.sourceDigest = 'b'.repeat(64);
  changed.items[1].recordedAdapterCalls.inspect = changed.items[0].cost.totalAdapterCalls.inspect = 3;
  changed.items[1].recordedAdapterCalls.snapshot = changed.items[0].cost.totalAdapterCalls.snapshot = 2;
  importUsage(f.profile, { sourceId: f.add('first', 'shift-scenario-evidence', first) });
  const result = importUsage(f.profile, { sourceId: f.add('changed', 'shift-scenario-evidence', changed) });
  assert.equal(result.conflicts, 1);
  assert.equal(result.duplicates, 0);
  assert.equal(readUsage(f.profile).records.length, 0);
  const old = JSON.parse(f.row()[0].json);
  assert.equal(old.metrics.providerEntries.value, '8');
  assert.equal(old.rawUsage['providerCalls.inspect'], '2');
  f.privateValuesAbsent();
});

test('Scenario immutable outcome or foreign scenario identity cannot silently change behind equal totals', t => {
  for (const change of [record => { record.items[1].recordedOutcome = 'failed'; },
    record => { record.scenarioId = 'different-native-scenario'; }]) {
    const f = fixture(t), changed = scenario(); change(changed); changed.sourceDigest = 'b'.repeat(64);
    importUsage(f.profile, { sourceId: f.add('first', 'shift-scenario-evidence', scenario()) });
    const result = importUsage(f.profile, { sourceId: f.add('changed', 'shift-scenario-evidence', changed) });
    assert.equal(result.conflicts, 1);
    assert.equal(result.duplicates, 0);
    assert.equal(readUsage(f.profile).excludedRecords, 1);
  }
});

test('closed pilot numeric observer facts and native provenance conflict even when additive metrics are unknown', t => {
  for (const change of [record => { record.durationMs = 112; },
    record => { record.result.runId = 'different-native-run'; },
    record => { record.status = 1; }]) {
    const f = fixture(t), changed = qualifier(); change(changed);
    importUsage(f.profile, { sourceId: f.add('first', 'shift-pilot-receipt', qualifier()) });
    const result = importUsage(f.profile, { sourceId: f.add('changed', 'shift-pilot-receipt', changed) });
    assert.equal(result.conflicts, 1);
    assert.equal(result.duplicates, 0);
    assert.equal(readUsage(f.profile).records.length, 0);
    f.privateValuesAbsent();
  }
});

test('pilot wrapper formatting and raw file hash changes retain one observation without overwriting original provenance', t => {
  const f = fixture(t), record = sdk();
  const original = f.add('first', 'shift-pilot-receipt', record);
  assert.equal(importUsage(f.profile, { sourceId: original }).inserted, 2);
  const before = f.row();
  const result = importUsage(f.profile, { sourceId: f.add('pretty-copy', 'shift-pilot-receipt', record, { pretty: true }) });
  assert.equal(result.duplicates, 2);
  assert.equal(result.conflicts, 0);
  assert.deepEqual(f.row(), before);
  assert.equal(readUsage(f.profile).records.length, 2);
  assert.equal(usageSummary(f.profile).totals.serviceRequests.measured, '1');
  f.privateValuesAbsent();
});

test('pre-fix new-adapter candidate fingerprints replay without migration writes or false conflicts', t => {
  for (const [adapter, record] of [['shift-scenario-evidence', scenario()], ['shift-pilot-receipt', sdk()]]) {
    const f = fixture(t);
    const imported = importUsage(f.profile, { sourceId: f.add('first', adapter, record) });
    const db = new DatabaseSync(f.database);
    try {
      for (const row of db.prepare('SELECT id,json FROM records').all()) {
        const old = preProvenanceFingerprint(JSON.parse(row.json));
        db.prepare('UPDATE records SET fingerprint=? WHERE id=?').run(old, row.id);
      }
    } finally { db.close(); }
    const before = f.row();
    const result = importUsage(f.profile, { sourceId: f.add('copy', adapter, record, { pretty: true }) });
    assert.equal(result.duplicates, imported.inserted);
    assert.equal(result.conflicts, 0);
    assert.deepEqual(f.row(), before, 'Migration compatibility must not rewrite historical facts or their saved fingerprint');
    assert.equal(readUsage(f.profile).records.length, imported.inserted);
  }
});

test('new provenance comparison retains the documented partial-to-final upgrade for Scenario details', t => {
  const f = fixture(t), partial = scenario();
  partial.items[1] = { kind: 'invocation', invocationId: INVOCATION, detailsOmitted: true,
    ref: ref('invocations/' + INVOCATION + '.result.json') };
  importUsage(f.profile, { sourceId: f.add('partial', 'shift-scenario-evidence', partial) });
  const final = importUsage(f.profile, { sourceId: f.add('final', 'shift-scenario-evidence', scenario()) });
  assert.equal(final.updated, 1);
  assert.equal(final.conflicts, 0);
  assert.equal(readUsage(f.profile).records.length, 1);
  assert.equal(readUsage(f.profile).records[0].metrics.providerEntries.value, '8');
  assert.equal(readUsage(f.profile).records[0].source.scenario.recordedOutcome, 'passed');
});

test('distinct pilot observations remain additive under their actual observation identities', t => {
  const f = fixture(t), other = sdk(); other.atUtc = '2026-12-06T10:02:00.000Z';
  assert.equal(importUsage(f.profile, { sourceId: f.add('first', 'shift-pilot-receipt', sdk()) }).inserted, 2);
  assert.equal(importUsage(f.profile, { sourceId: f.add('other', 'shift-pilot-receipt', other) }).inserted, 2);
  const summary = usageSummary(f.profile);
  assert.equal(summary.records, 4);
  assert.equal(summary.totals.serviceRequests.measured, '2');
  assert.equal(summary.totals.mcpSdkResultBytes.measured, '200');
  assert.equal(summary.totals.cliCalls.measured, '2');
  assert.equal(summary.totals.modelCalls.measured, null);
});
