import { usageSummary, usageDigest } from './usage-service.mjs';
import { validateUsageFilters } from './usage-report.mjs';
import { METRIC_KEYS } from './usage-normalize.mjs';
import { normalizeUsageTime } from './usage-time.mjs';
import { usageObservationDigest } from './usage-capture.mjs';
import { requireValue } from './errors.mjs';

// This optional bridge does not import monitoring, task helpers, exporters or
// collectors. The host owns registration, storage and its existing projection.
export const USAGE_MONITOR_SCHEMA = 'shift.usage-monitor.v1';
export const USAGE_MONITOR_RESERVE_BYTES = 256;
const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const id = value => typeof value === 'string' && value.length > 0 && value.length <= 256 &&
  !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
const safeCode = value => typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(value) ? value : 'USAGE_MONITOR_UNAVAILABLE';
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const integer = value => Number.isSafeInteger(value) && value >= 0;
const unknownTotal = () => ({ measured: null, estimated: null, measuredRecords: null, estimatedRecords: null, unknownRecords: null });
const panelDigest = value => { const { projectionDigest, ...body } = value; return usageObservationDigest(body); };
const seal = value => ({ ...value, projectionDigest: panelDigest(value) });
const scope = filters => ({
  kind: Object.keys(filters).length ? 'usage-filtered-observed-events' : 'project-wide-observed-events',
  usageFilters: structuredClone(filters), monitorFiltersApplied: false, atomicWithMonitor: false,
});
function options(input = {}) {
  requireValue(object(input) && Object.keys(input).every(key => ['usageFilters', 'now', 'maxAgeMs'].includes(key)),
    'USAGE_MONITOR_OPTION_UNSUPPORTED', 'Use explicit usageFilters, now and maxAgeMs only.');
  const usageFilters = structuredClone(validateUsageFilters(input.usageFilters ?? {}));
  requireValue(input.now === undefined || normalizeUsageTime(input.now) !== null,
    'USAGE_MONITOR_CLOCK_INVALID', 'The observation clock needs an explicit timezone and millisecond precision.');
  requireValue(input.maxAgeMs === undefined || input.maxAgeMs === null ||
    (Number.isSafeInteger(input.maxAgeMs) && input.maxAgeMs > 0),
  'USAGE_MONITOR_FRESHNESS_INVALID', 'Freshness requires a positive explicit maxAgeMs.');
  return { usageFilters, now: input.now === undefined ? null : normalizeUsageTime(input.now), maxAgeMs: input.maxAgeMs ?? null };
}
function unavailable(projectId, status, reason, { usageFilters = {}, now = null, maxAgeMs = null } = {}) {
  return seal({
    schema: USAGE_MONITOR_SCHEMA, projectId: id(projectId), status, scope: scope(usageFilters),
    snapshot: null, deltaSupported: false, observedAt: now, records: null,
    coverage: { complete: false, reasons: [safeCode(reason)], omittedReasons: 0, unknownMetricFields: METRIC_KEYS.length },
    freshness: { status: 'unknown', reason: safeCode(reason), basis: 'source-lastCheckedAt', maxAgeMs, evaluatedAt: now,
      sources: null, knownClocks: null, unknownClocks: null, oldestCheckedAt: null, newestCheckedAt: null, latestImportedAt: null },
    metrics: Object.fromEntries(METRIC_KEYS.map(key => [key, unknownTotal()])),
    details: { tool: 'shift_usage_page', report: 'summary', filters: structuredClone(usageFilters) },
  });
}
function freshness(sources, now, maxAgeMs) {
  const checks = sources.map(source => normalizeUsageTime(source?.lastCheckedAt));
  const known = checks.filter(Boolean).sort(), imports = sources.map(source => normalizeUsageTime(source?.lastImportedAt)).filter(Boolean).sort();
  const result = { status: 'unknown', reason: null, basis: 'source-lastCheckedAt', maxAgeMs, evaluatedAt: now,
    sources: sources.length, knownClocks: known.length, unknownClocks: sources.length - known.length,
    oldestCheckedAt: known[0] ?? null, newestCheckedAt: known.at(-1) ?? null, latestImportedAt: imports.at(-1) ?? null };
  if (!now) result.reason = 'OBSERVATION_CLOCK_NOT_SUPPLIED';
  else if (!sources.length) result.reason = 'SOURCE_CLOCK_NOT_OBSERVED';
  else if (known.some(at => Date.parse(at) > Date.parse(now))) result.reason = 'SOURCE_CHECK_CLOCK_IN_FUTURE';
  else if (maxAgeMs === null) result.reason = 'FRESHNESS_THRESHOLD_NOT_CONFIGURED';
  else if (known.some(at => Date.parse(now) - Date.parse(at) > maxAgeMs)) {
    result.status = 'stale'; result.reason = 'SOURCE_CHECK_TOO_OLD';
  } else if (known.length !== sources.length) result.reason = 'SOURCE_CHECK_CLOCK_UNKNOWN';
  else result.status = 'fresh';
  return result;
}

/** Pure projection: no observation clock is invented when called directly. */
export function projectUsageMonitor(summary, input = {}) {
  const selected = options(input);
  requireValue(object(summary) && summary.schemaVersion === 1 && id(summary.projectId) &&
    integer(summary.records) && summary.records <= 100000 && object(summary.totals) &&
    object(summary.coverage) && typeof summary.coverage.complete === 'boolean' &&
    Array.isArray(summary.coverage.reasons) && Array.isArray(summary.sources) && summary.sources.length <= 128,
  'USAGE_MONITOR_SUMMARY_INVALID', 'A bounded canonical usage summary is required.');
  requireValue(JSON.stringify(Object.entries(summary.filters ?? {}).sort()) === JSON.stringify(Object.entries(selected.usageFilters).sort()),
    'USAGE_MONITOR_FILTER_MISMATCH', 'The projection filters must match the observed usage summary.');
  const metrics = {};
  for (const key of METRIC_KEYS) {
    const total = summary.totals[key];
    requireValue(object(total) && ['measured', 'estimated'].every(name => total[name] === null ||
      (typeof total[name] === 'string' && /^(0|[1-9][0-9]{0,133})$/.test(total[name]))) &&
      ['measuredRecords', 'estimatedRecords', 'unknownRecords'].every(name => integer(total[name])) &&
      total.measuredRecords + total.estimatedRecords + total.unknownRecords === summary.records &&
      (total.measuredRecords === 0) === (total.measured === null) &&
      (total.estimatedRecords === 0) === (total.estimated === null),
    'USAGE_MONITOR_METRIC_INVALID', 'Usage counters and their known/unknown record counts must agree.');
    metrics[key] = { measured: total.measured, estimated: total.estimated,
      measuredRecords: total.measuredRecords, estimatedRecords: total.estimatedRecords, unknownRecords: total.unknownRecords };
  }
  const reasons = [...new Set(summary.coverage.reasons.map(safeCode))].sort();
  const complete = summary.coverage.complete && reasons.length === 0;
  return seal({
    schema: USAGE_MONITOR_SCHEMA, projectId: summary.projectId,
    status: reasons.includes('LEDGER_NOT_INITIALIZED') ? 'unavailable' : complete ? (summary.records ? 'observed' : 'empty') : 'partial',
    scope: scope(selected.usageFilters), snapshot: usageDigest(summary), deltaSupported: false,
    observedAt: selected.now, records: summary.records,
    coverage: { complete, reasons: reasons.slice(0, 8), omittedReasons: Math.max(0, reasons.length - 8),
      unknownMetricFields: METRIC_KEYS.filter(key => metrics[key].unknownRecords > 0 ||
        (metrics[key].measured === null && metrics[key].estimated === null)).length },
    freshness: freshness(summary.sources, selected.now, selected.maxAgeMs), metrics,
    details: { tool: 'shift_usage_page', report: 'summary', filters: structuredClone(selected.usageFilters) },
  });
}

/** Read one existing usage summary. Missing configuration performs no read. */
export function readUsageMonitorPanel(profile, input = {}, { readSummary = usageSummary } = {}) {
  let selected = { usageFilters: {}, now: null, maxAgeMs: null };
  try {
    selected = options(input);
    requireValue(object(profile) && id(profile.projectId), 'USAGE_MONITOR_PROJECT_INVALID', 'A bound project profile is required.');
    if (profile.usage === undefined) return unavailable(profile.projectId, 'not-configured', 'USAGE_NOT_CONFIGURED', selected);
    requireValue(typeof readSummary === 'function', 'USAGE_MONITOR_READER_INVALID', 'A summary reader is required.');
    // No status reread and no task-store read: this projection uses one ledger
    // observation, and leaves authoritative outcomes unavailable.
    const summary = readSummary(profile, { filters: selected.usageFilters });
    requireValue(summary?.projectId === profile.projectId, 'USAGE_MONITOR_PROJECT_MISMATCH', 'Usage belongs to a different project.');
    return projectUsageMonitor(summary, { usageFilters: selected.usageFilters,
      now: selected.now ?? new Date().toISOString(), maxAgeMs: selected.maxAgeMs });
  } catch (error) {
    return unavailable(profile?.projectId, 'unavailable', safeCode(error?.code), selected);
  }
}

/** Attach only the independent usage section; preserve monitor chronology/delta. */
export function attachUsageMonitor(record, panel) {
  requireValue(object(record) && record.schema === 'shift.monitor-record.v1' && id(record.projectId) &&
    object(record.report) && record.report.projectId === record.projectId,
  'USAGE_MONITOR_RECORD_INVALID', 'A monitor record bound to one project is required.');
  if (panel?.status === 'not-configured') return record;
  const matching = panel?.schema === USAGE_MONITOR_SCHEMA && panel.projectId === record.projectId &&
    typeof panel.projectionDigest === 'string' && panel.projectionDigest === panelDigest(panel);
  const section = matching ? structuredClone(panel) :
    unavailable(record.projectId, 'unavailable', 'USAGE_MONITOR_PANEL_BINDING_INVALID');
  return { ...record, report: { ...record.report, usage: section } };
}

function compact(panel) {
  const metric = key => ({ measured: panel.metrics?.[key]?.measured ?? null, estimated: panel.metrics?.[key]?.estimated ?? null,
    unknownRecords: panel.metrics?.[key]?.unknownRecords ?? null });
  return { status: panel.status, snapshot: panel.snapshot, complete: panel.coverage?.complete === true,
    freshness: panel.freshness?.status ?? 'unknown', inputTokens: metric('inputTokens'), outputTokens: metric('outputTokens'),
    detailsRequired: true };
}
const budgetError = error => ['MONITOR_OUTPUT_BUDGET', 'OUTPUT_ID_BUDGET_EXCEEDED', 'DETAIL_WRITER_REQUIRED'].includes(error?.code);

/**
 * Format through the owner's existing formatter, reserving room for usage.
 * An attached section always has a compact view or an explicit detail flag.
 * No monitor policy, task state or owner chronology is recomputed here.
 */
export function formatMonitorWithUsage(report, reference, { formatMonitor, maxBytes = 2048 } = {}) {
  requireValue(typeof formatMonitor === 'function', 'USAGE_MONITOR_FORMATTER_INVALID', 'The owner formatter is required.');
  if (!object(report?.usage)) return formatMonitor(report, reference, { maxBytes });
  requireValue(Number.isInteger(maxBytes) && maxBytes >= 1024 && maxBytes <= 2048,
    'MONITOR_OUTPUT_BUDGET', 'The combined summary needs a supported byte budget.');
  const panel = report.usage;
  requireValue(panel.schema === USAGE_MONITOR_SCHEMA && panel.projectId === report.projectId &&
    panel.projectionDigest === panelDigest(panel),
  'USAGE_MONITOR_PANEL_BINDING_INVALID', 'An attached usage section must retain its independent binding.');
  for (const reserve of [USAGE_MONITOR_RESERVE_BYTES, 96, 24]) {
    if (maxBytes - reserve < 1024) continue;
    let view;
    try {
      view = JSON.parse(formatMonitor(report, reference, { maxBytes: maxBytes - reserve }));
      requireValue(object(view), 'USAGE_MONITOR_FORMATTER_INVALID', 'The owner formatter must return one JSON object.');
    } catch (error) { if (budgetError(error)) continue; throw error; }
    for (const extra of [
      { usage: compact(panel) },
      { usage: { status: panel.status, detailsRequired: true } },
      { usageDetails: true },
    ]) {
      const result = { ...view, ...extra };
      if (bytes(result) <= maxBytes) return JSON.stringify(result) + '\n';
    }
  }
  // An extremely large mandatory monitor projection may not leave even room for
  // a flag. Keep the retained reference and coverage/exception counts explicit.
  const coverage = structuredClone(report.coverage ?? {});
  if (Array.isArray(coverage.unknownMachines)) {
    coverage.unknownMachineCount = coverage.unknownMachines.length;
    delete coverage.unknownMachines;
  }
  const result = { ok: false, kind: 'monitor-error', project: report.projectId, snapshot: reference,
    coverage, exceptions: [], exceptionsOmitted: Array.isArray(report.sources)
      ? report.sources.filter(source => source.status !== 'ok' || source.complete !== true).length : null,
    monitorDetailsRequired: true, usage: { status: panel.status, snapshot: panel.snapshot, detailsRequired: true },
    error: { code: 'MONITOR_OUTPUT_BUDGET', message: 'The observation, including usage, is retained. Read its snapshot for complete details.' } };
  requireValue(bytes(result) <= maxBytes, 'MONITOR_OUTPUT_BUDGET', 'The complete retained reference and usage pointer exceed the byte budget.');
  return JSON.stringify(result) + '\n';
}
