import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { METRIC_KEYS } from '../src/usage-normalize.mjs';
import { projectUsageMonitor, readUsageMonitorPanel, attachUsageMonitor, formatMonitorWithUsage } from '../src/usage-monitor.mjs';

const now = '2026-12-06T11:00:00.000Z';
const total = (measured = null, estimated = null, unknownRecords = 1) => ({
  measured, estimated, measuredRecords: measured === null ? 0 : 1,
  estimatedRecords: estimated === null ? 0 : 1, unknownRecords,
});
function summary(overrides = {}) {
  return { schemaVersion: 1, projectId: 'game', records: 1, filters: {},
    totals: { ...Object.fromEntries(METRIC_KEYS.map(key => [key, total()])),
      inputTokens: total('100', null, 0), outputTokens: total('20', null, 0) },
    coverage: { complete: true, reasons: [] },
    sources: [{ id: 'one', lastCheckedAt: now, lastImportedAt: now }], ...overrides };
}
const profile = (overrides = {}) => ({ projectId: 'game', usage: { schemaVersion: 1, allowedRoots: [], sources: [] }, ...overrides });
const record = () => ({ schema: 'shift.monitor-record.v1', projectId: 'game', actorId: 'actor',
  authoritySnapshot: { unchanged: true }, report: {
    schema: 'shift.monitor-report.v1', projectId: 'game', dataVersion: 'existing-monitor-version',
    filters: { executor: 'Named holder', state: 'blocked', from: '2026-01-01T00:00:00Z' },
    delta: { existing: true }, coverage: { scope: 'selected-project-configured-sources', expectedSources: 2,
      completeSources: 1, unavailableSources: 1, partialOrStaleSources: 0, unknownMachines: ['machine'] },
    sources: [{ status: 'ok', complete: true }, { status: 'unavailable', complete: false }],
  } });
const frozen = value => {
  if (value && typeof value === 'object') { Object.values(value).forEach(frozen); Object.freeze(value); }
  return value;
};
const formatter = (report, reference) => JSON.stringify({ ok: true, project: report.projectId, snapshot: reference,
  coverage: report.coverage, exceptionsOmitted: 1 }) + '\n';

test('pure projection preserves exact aggregate counters above the per-event bound, estimates and unknowns', () => {
  const aggregate = '1' + '0'.repeat(133);
  const input = summary({ records: 3 });
  input.totals = Object.fromEntries(METRIC_KEYS.map(key => [key, total(null, null, 3)]));
  input.totals.inputTokens = total(aggregate, '7', 1);
  input.totals.toolRequestBytes = { ...total('0', null, 2) };
  input.rawUsage = { privatePrompt: 'DO_NOT_COPY_THIS' };
  const result = projectUsageMonitor(input, { now });
  assert.equal(result.metrics.inputTokens.measured, aggregate);
  assert.equal(result.metrics.inputTokens.estimated, '7');
  assert.equal(result.metrics.inputTokens.unknownRecords, 1);
  assert.equal(result.metrics.outputTokens.measured, null);
  assert.equal(result.metrics.toolRequestBytes.measured, '0');
  assert.equal(JSON.stringify(result).includes('DO_NOT_COPY_THIS'), false);
  assert.equal(result.deltaSupported, false);
});

test('missing configuration does not invoke a reader or attach an invisible panel', () => {
  const result = readUsageMonitorPanel(profile({ usage: undefined }), {}, { readSummary() { throw Error('Must not read'); } });
  assert.equal(result.status, 'not-configured');
  assert.equal(result.records, null);
  assert.equal(result.metrics.inputTokens.unknownRecords, null);
  const original = record();
  assert.equal(attachUsageMonitor(original, result), original);
});

test('one read uses explicit usage filters and never inherits monitor task or holder filters', () => {
  let calls = 0;
  const usageFilters = { machineId: 'machine', from: '2026-12-01T00:00:00Z', to: '2026-12-07T00:00:00Z' };
  const result = readUsageMonitorPanel(profile({ monitoring: { filters: record().report.filters } }), { usageFilters, now },
    { readSummary(_, options) { calls++; assert.deepEqual(options, { filters: usageFilters }); return summary({ filters: usageFilters }); } });
  assert.equal(calls, 1);
  assert.equal(result.scope.monitorFiltersApplied, false);
  assert.equal(result.scope.atomicWithMonitor, false);
  assert.equal(result.scope.kind, 'usage-filtered-observed-events');
  assert.deepEqual(result.scope.usageFilters, usageFilters);
  const defaultScope = readUsageMonitorPanel(profile(), { now }, { readSummary: () => summary() });
  assert.equal(defaultScope.scope.kind, 'project-wide-observed-events');
  assert.deepEqual(defaultScope.scope.usageFilters, {});
});

test('unsupported options and invalid/inconsistent periods are explicit gaps without reading', () => {
  for (const options of [{ monitorFilters: { state: 'blocked' } },
    { usageFilters: { from: now, to: now } }, { usageFilters: { state: 'blocked' } },
    { maxAgeMs: 0 }, { now: '2026-12-06T11:00:00' }]) {
    const result = readUsageMonitorPanel(profile(), options, { readSummary() { throw Error('Unexpected read'); } });
    assert.equal(result.status, 'unavailable');
    assert.equal(result.records, null);
    assert.equal(result.coverage.complete, false);
  }
  assert.throws(() => projectUsageMonitor(summary({ filters: { taskId: 'a' } }), { now }),
    { code: 'USAGE_MONITOR_FILTER_MISMATCH' });
});

test('freshness has no arbitrary threshold and distinguishes unknown, stale and future source clocks', () => {
  assert.equal(projectUsageMonitor(summary(), { now }).freshness.reason, 'FRESHNESS_THRESHOLD_NOT_CONFIGURED');
  assert.equal(projectUsageMonitor(summary()).freshness.reason, 'OBSERVATION_CLOCK_NOT_SUPPLIED');
  assert.equal(projectUsageMonitor(summary(), { now, maxAgeMs: 1000 }).freshness.status, 'fresh');
  const stale = summary({ sources: [{ lastCheckedAt: '2026-12-06T10:59:58Z', lastImportedAt: now }, { lastCheckedAt: null }] });
  const result = projectUsageMonitor(stale, { now, maxAgeMs: 1000 });
  assert.equal(result.freshness.status, 'stale');
  assert.equal(result.freshness.unknownClocks, 1);
  assert.equal(result.freshness.basis, 'source-lastCheckedAt');
  assert.equal(projectUsageMonitor(summary({ sources: [{ lastCheckedAt: null, lastImportedAt: now }] }), { now, maxAgeMs: 1000 }).freshness.status, 'unknown');
  assert.equal(projectUsageMonitor(summary({ sources: [{ lastCheckedAt: '2026-12-06T11:00:01Z' }] }), { now, maxAgeMs: 1000 }).freshness.reason, 'SOURCE_CHECK_CLOCK_IN_FUTURE');
});

test('a fresh explicit check does not rewrite the last changed import timestamp', () => {
  const result = projectUsageMonitor(summary({ sources: [{ lastCheckedAt: now, lastImportedAt: '2026-01-01T00:00:00Z' }] }),
    { now, maxAgeMs: 1000 });
  assert.equal(result.freshness.status, 'fresh');
  assert.equal(result.freshness.latestImportedAt, '2026-01-01T00:00:00.000Z');
  assert.equal(result.scope.atomicWithMonitor, false);
});

test('failed reads or foreign project results remain unknown and do not expose raw error paths', () => {
  const failed = readUsageMonitorPanel(profile(), { now }, { readSummary() {
    throw Object.assign(Error('SECRET_PATH/source.json'), { code: 'EACCES' });
  } });
  assert.equal(failed.records, null);
  assert.equal(failed.metrics.inputTokens.measured, null);
  assert.equal(JSON.stringify(failed).includes('SECRET_PATH'), false);
  const foreign = readUsageMonitorPanel(profile(), { now }, { readSummary: () => summary({ projectId: 'other' }) });
  assert.deepEqual(foreign.coverage.reasons, ['USAGE_MONITOR_PROJECT_MISMATCH']);
  assert.equal(foreign.records, null);
});

test('panel attachment preserves monitor version/delta and refuses foreign or tampered counts', () => {
  const input = frozen(record()), panel = frozen(projectUsageMonitor(summary(), { now }));
  const before = JSON.stringify({ input, panel });
  const attached = attachUsageMonitor(input, panel);
  assert.equal(attached.report.dataVersion, input.report.dataVersion);
  assert.deepEqual(attached.report.delta, input.report.delta);
  assert.deepEqual(attached.authoritySnapshot, input.authoritySnapshot);
  assert.equal(attached.report.usage.metrics.inputTokens.measured, '100');
  assert.equal(JSON.stringify({ input, panel }), before);
  const other = attachUsageMonitor(input, projectUsageMonitor(summary({ projectId: 'other' }), { now }));
  assert.equal(other.report.usage.metrics.inputTokens.measured, null);
  const altered = structuredClone(panel); altered.metrics.inputTokens.measured = '999';
  assert.deepEqual(attachUsageMonitor(input, altered).report.usage.coverage.reasons, ['USAGE_MONITOR_PANEL_BINDING_INVALID']);
});

test('usage snapshot binds usage data independently of observation-clock projection and monitor delta', () => {
  const a = projectUsageMonitor(summary(), { now });
  const b = projectUsageMonitor(summary(), { now: '2026-12-06T11:00:01Z' });
  assert.equal(a.snapshot, b.snapshot);
  assert.notEqual(a.projectionDigest, b.projectionDigest);
  const changed = summary(); changed.totals.inputTokens.measured = '101';
  assert.notEqual(projectUsageMonitor(changed, { now }).snapshot, a.snapshot);
});

test('formatting without a usage attachment delegates unchanged', () => {
  const value = record().report;
  assert.equal(formatMonitorWithUsage(value, 'monitor:reference', { formatMonitor: formatter }), formatter(value, 'monitor:reference'));
});

test('combined formatting preserves monitor coverage/reference and always advertises retained usage details', () => {
  const report = attachUsageMonitor(record(), projectUsageMonitor(summary(), { now })).report;
  for (const maxBytes of [1280, 1536, 1792, 2048]) {
    const text = formatMonitorWithUsage(report, 'monitor:reference', { formatMonitor: formatter, maxBytes });
    const parsed = JSON.parse(text);
    assert.ok(Buffer.byteLength(text) <= maxBytes);
    assert.equal(parsed.snapshot, 'monitor:reference');
    assert.deepEqual(parsed.coverage, report.coverage);
    assert.ok(parsed.usage?.detailsRequired || parsed.usageDetails === true);
    if (parsed.usage?.inputTokens) assert.equal(parsed.usage.inputTokens.measured, '100');
  }
});

test('extreme owner summary budget falls back to explicit usage pointer and retained monitor coverage', () => {
  const report = attachUsageMonitor(record(), projectUsageMonitor(summary(), { now })).report;
  const result = JSON.parse(formatMonitorWithUsage(report, 'monitor:reference', {
    maxBytes: 1280, formatMonitor() { throw Object.assign(Error('budget'), { code: 'MONITOR_OUTPUT_BUDGET' }); },
  }));
  assert.equal(result.error.code, 'MONITOR_OUTPUT_BUDGET');
  assert.equal(result.snapshot, 'monitor:reference');
  assert.equal(result.usage.snapshot, report.usage.snapshot);
  assert.equal(result.usage.detailsRequired, true);
  assert.equal(result.coverage.expectedSources, 2);
  assert.equal(result.coverage.unknownMachineCount, 1);
  assert.equal(result.exceptionsOmitted, 1);
});

test('actual configured read with absent ledger neither creates storage nor opens the missing task helper', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-usage-monitor-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const result = readUsageMonitorPanel(profile({ root, privateRoot: path.join(root, '.nomera-shift'),
    dbPath: path.join(root, '.nomera-shift', 'coordination.sqlite'),
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper'), helperSha256: '0'.repeat(64) } }), { now });
  assert.equal(result.status, 'unavailable');
  assert.ok(result.coverage.reasons.includes('LEDGER_NOT_INITIALIZED'));
  assert.deepEqual(fs.readdirSync(root), []);
});

test('numeric token amounts and inconsistent known/unknown counts are refused rather than rounded', () => {
  const invalid = summary(); invalid.totals.inputTokens.measured = 9007199254740992;
  assert.throws(() => projectUsageMonitor(invalid, { now }), { code: 'USAGE_MONITOR_METRIC_INVALID' });
  const missing = summary(); missing.totals.inputTokens.unknownRecords = 1;
  assert.throws(() => projectUsageMonitor(missing, { now }), { code: 'USAGE_MONITOR_METRIC_INVALID' });
});
