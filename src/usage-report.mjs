import { createHash } from 'node:crypto';
import { requireValue } from './errors.mjs';
import { summarizeCost } from './usage-cost.mjs';
import { METRIC_KEYS } from './usage-normalize.mjs';
import { normalizeUsageTime } from './usage-time.mjs';
import { normalizeUsageRole } from './usage-role.mjs';
import { matchesUsageQuality, validateUsageQuality } from './usage-filters.mjs';
import { deriveEfficiency } from './usage-efficiency.mjs';
import { createTaskEvidenceView, normalizeVerificationRef } from './usage-task-evidence.mjs';
import { usageObservationDigest, verifyUsageCapture } from './usage-capture.mjs';

// Decimal strings preserve exact counters beyond Number.MAX_SAFE_INTEGER.
export const USAGE_METRICS = METRIC_KEYS;
export const USAGE_DIMENSIONS = Object.freeze([
  'provider', 'model', 'client', 'agentId', 'sessionId', 'role', 'taskId',
  'runId', 'attemptId', 'machineId', 'phase',
]);
const decimal = /^(0|[1-9][0-9]*)$/;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const str = value => value === undefined || value === null ? null : String(value);
// Escape separators, escape characters and the missing-value marker.
// Ordinary provider:model labels stay unchanged; missing components use ?.
function tokenSystemIdentity(provider, model) {
  const component = value => value ? String(value).replace(/[\\:?]/g, '\\$&') : '?';
  return component(provider) + ':' + component(model);
}
function count(value) {
  requireValue(typeof value === 'string' && decimal.test(value) && value.length <= 134,
    'USAGE_RECORD_INVALID', 'A usage count must be an unsigned decimal string.');
  return BigInt(value);
}
function timestamp(value) {
  const normalized=normalizeUsageTime(value);
  requireValue(normalized!==null,'USAGE_FILTER_INVALID','Use a real ISO timestamp with explicit timezone and at most millisecond precision.');
  return Date.parse(normalized);
}
export function validateUsageFilters(filters = {}) {
  requireValue(filters && typeof filters === 'object' && !Array.isArray(filters),
    'USAGE_FILTER_INVALID', 'Usage filters must be an object.');
  for (const [key, value] of Object.entries(filters)) {
    requireValue([...USAGE_DIMENSIONS, 'from', 'to', 'quality'].includes(key),
      'USAGE_FILTER_INVALID', 'Unsupported usage filter.');
    if (key === 'role') requireValue(normalizeUsageRole(value) !== null,
      'USAGE_ROLE_INVALID', 'A usage role filter must match the native role ID domain.');
    else requireValue(typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000-\u001f]/.test(value),
      'USAGE_FILTER_INVALID', 'Usage filter values must be bounded strings.');
    if (key === 'from' || key === 'to') timestamp(value);
    if (key === 'quality') validateUsageQuality(value);
  }
  if (filters.from && filters.to) requireValue(timestamp(filters.from) < timestamp(filters.to),
    'USAGE_FILTER_INVALID', 'The usage interval must have a positive width.');
  return filters;
}
function matchesUsageScope(record, filters) {
  for (const key of USAGE_DIMENSIONS) if (filters[key] !== undefined && str(record[key]) !== filters[key]) return false;
  return matchesUsageQuality(record, filters.quality);
}
export function filterUsageRecords(records, filters = {}) {
  validateUsageFilters(filters);
  return records.filter(record => {
    if (!matchesUsageScope(record, filters)) return false;
    if (filters.from || filters.to) {
      if (!record.timestamp || !Number.isFinite(Date.parse(record.timestamp))) return false;
      const at = Date.parse(record.timestamp);
      if (filters.from && at < timestamp(filters.from)) return false;
      if (filters.to && at >= timestamp(filters.to)) return false;
    }
    return true;
  });
}
function totals(records) {
  const result = {};
  for (const key of USAGE_METRICS) {
    let measured = 0n, estimated = 0n, m = 0, e = 0, u = 0;
    for (const record of records) {
      const field = record.metrics?.[key];
      if (field?.value == null || !['measured', 'estimated'].includes(field?.quality)) { u++; continue; }
      if (field.quality === 'measured') { measured += count(field.value); m++; }
      else { estimated += count(field.value); e++; }
    }
    result[key] = { measured: m ? String(measured) : null, estimated: e ? String(estimated) : null,
      measuredRecords: m, estimatedRecords: e, unknownRecords: u };
  }
  return result;
}
function outcomeSummary(records, outcomes, projectId) {
  const taskIds = [...new Set(records.map(r => r.taskId).filter(Boolean))].sort();
  const checked = createTaskEvidenceView(outcomes, { projectId });
  const relevant = taskIds.map(id => checked.get(id));
  const uncertain = relevant.find(task => task.accepted === null);
  const reason = checked.reason || uncertain?.reason || null;
  const completed = relevant.filter(task => task.accepted === true);
  return { authority: checked.authority, projectId: checked.projectId,
    snapshotComplete: checked.snapshotComplete, snapshotId: checked.snapshotId,
    acceptedTasks: reason ? null : completed.length,
    technicalTasks: checked.reason || relevant.some(task => task.technical === null)
      ? null : relevant.filter(task => task.technical).length,
    taskIds: taskIds.length, unassignedRecords: records.filter(r => !r.taskId).length,
    reason, evidence: completed.map(task => ({ id: task.taskId, revision: task.revision,
      evidence: task.evidence, acceptedAt: task.acceptedAt })),
  };
}
export function summarizeUsage(view, { filters = {}, groupBy = null, outcomes = null, prices = [], billing = null, recoveryReceipts = [], maxGroups = 100 } = {}) {
  requireValue(view && Array.isArray(view.records), 'USAGE_RECORD_INVALID', 'A ledger view is required.');
  requireValue(groupBy === null || [...USAGE_DIMENSIONS, 'day'].includes(groupBy),
    'USAGE_FILTER_INVALID', 'Unsupported grouping dimension.');
  requireValue(Number.isSafeInteger(maxGroups) && maxGroups >= 1 && maxGroups <= 1000,
    'USAGE_FILTER_INVALID', 'Group limit must be between 1 and 1000.');
  const records = filterUsageRecords(view.records, filters);
  const reasons = new Set(view.coverage?.reasons || []);
  if (!view.initialized) reasons.add('LEDGER_NOT_INITIALIZED');
  if (view.nextOffset !== undefined && view.nextOffset !== null) reasons.add('LEDGER_VIEW_PAGINATED');
  const unknownTime = records.filter(r => !r.timestamp).length;
  const coarse = records.filter(r => ['session', 'turn'].includes(r.granularity)).length;
  // An aggregate timestamp cannot place its component requests in a window.
  // Keep that uncertainty even when the timestamp excludes the aggregate row,
  // but only for records matching the other dimensions and quality filter.
  const timeScope = (filters.from || filters.to)
    ? view.records.filter(record => matchesUsageScope(record, filters)) : records;
  if (unknownTime) reasons.add('EVENT_TIME_UNKNOWN');
  if ((filters.from || filters.to || groupBy === 'day') &&
      timeScope.some(r => ['session', 'turn'].includes(r.granularity))) reasons.add('AGGREGATE_TIME_NOT_REQUEST_TIME');
  // Preserve time-unknown records already excluded by the ledger's time filter.
  const unplacedTime = (filters.from || filters.to)
    ? (view.unplacedTimeRecords ?? 0) + timeScope.filter(r => !r.timestamp).length : 0;
  if (unplacedTime) reasons.add('UNPLACED_TIME_RECORDS');
  const tasks = outcomeSummary(records, outcomes, view.projectId);
  const groups = new Map();
  if (groupBy) for (const record of records) {
    const key = groupBy === 'day' ? (record.timestamp ? new Date(record.timestamp).toISOString().slice(0, 10) : null) : str(record[groupBy]);
    const encoded = JSON.stringify(key);
    if (!groups.has(encoded)) groups.set(encoded, { key, records: [] });
    groups.get(encoded).records.push(record);
  }
  const sorted = [...groups.values()].sort((a, b) => String(a.key).localeCompare(String(b.key), 'en'));
  const allMetrics = totals(records);
  const denominator = tasks.acceptedTasks;
  const ratioReasons = [];
  if (view.coverage?.complete !== true || reasons.size) ratioReasons.push('INCOMPLETE_OBSERVATION');
  if (tasks.unassignedRecords) ratioReasons.push('UNASSIGNED_USAGE');
  if (Object.keys(filters).some(key => key !== 'taskId')) ratioReasons.push('NARROWED_TASK_SCOPE');
  if (!(denominator > 0) || tasks.reason) ratioReasons.push('ACCEPTED_OUTCOME_REQUIRED');
  const tokenSystems = [...new Set(records.map(r => tokenSystemIdentity(r.provider, r.model)))].sort();
  if (tokenSystems.length !== 1 || records.some(record => !record.provider || !record.model))
    ratioReasons.push('MIXED_OR_UNKNOWN_TOKEN_SYSTEMS');
  const ratios = {};
  for (const key of ['inputTokens', 'outputTokens', 'durationMs']) {
    const metric = allMetrics[key];
    ratios[key] = ratioReasons.length === 0 && denominator > 0 && metric.unknownRecords === 0 && metric.estimatedRecords === 0 && metric.measured !== null
      ? { numerator: metric.measured, denominator: String(denominator), unit: key + '/accepted-task' } : null;
  }
  const sortedRecords = [...records].sort((a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const valuesHash=createHash('sha256');
  // Hash the stable persisted normalized record representation, streaming one
  // record at a time; recursive capture-metadata validation is unnecessary here.
  for(const record of sortedRecords) valuesHash.update(JSON.stringify(record)+'\n');
  const times=records.map(record=>record.timestamp).filter(Boolean).map(value=>new Date(value).toISOString()).sort();
  let observation={schemaVersion:1,projectId:view.projectId,records:records.length,
    taskIds:[...new Set(records.map(r=>r.taskId).filter(Boolean))].sort(),
    attemptIds:[...new Set(records.map(r=>r.attemptId).filter(Boolean))].sort(),
    recordIdsDigest:createHash('sha256').update(sortedRecords.map(r=>r.id).join('\n')).digest('hex'),
    recordValuesDigest:valuesHash.digest('hex'),totalsDigest:usageObservationDigest({totals:allMetrics}),
    minTimestamp:times[0]||null,maxTimestamp:times.at(-1)||null,unknownTimeRecords:unknownTime,
    partialRecords:records.filter(r=>r.status==='partial').length,aggregateRecords:coarse,
    unassignedAttemptRecords:records.filter(r=>!r.attemptId).length,
    sourceSnapshots:(view.sources||[]).map(s=>({id:s.id,sha256:s.checkpoint?.sha256||null,observedBytes:s.observedBytes??null}))
      .sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0)};
  try { observation.digest=usageObservationDigest(observation); }
  catch { observation={schemaVersion:1,projectId:view.projectId,records:records.length,available:false,reason:'CAPTURE_METADATA_LIMIT'}; }
  return { schemaVersion: 1, projectId: view.projectId, records: records.length, filters, groupBy, observation,
    coverage: { complete: view.coverage?.complete === true && reasons.size === 0, reasons: [...reasons].sort(),
      unknownTimeRecords: unknownTime, unplacedTimeRecords: unplacedTime, aggregateRecords: coarse,
      excludedRecords: view.excludedRecords || 0, conflicts: view.conflicts || 0 },
    totals: allMetrics, outcomes: tasks, perAcceptedTask: ratios, perAcceptedTaskReasons: ratioReasons,
    cost: summarizeCost(records, prices, billing),
    efficiency: deriveEfficiency(records,{outcomes,recoveryReceipts}),
    // Source paths, input/output text and numeric raw payloads are intentionally absent.
    sources: (view.sources || []).map(s => ({ id: s.id, adapter: s.adapter, lastImportedAt: s.lastImportedAt || null, lastCheckedAt: s.lastCheckedAt || null, coverage: s.coverage })),
    groups: sorted.slice(0, maxGroups).map(g => ({ key: g.key, records: g.records.length, totals: totals(g.records) })),
    omittedGroups: Math.max(0, sorted.length - maxGroups),
    tokenSystems,
    scope: 'Observed source events; project-wide completeness and billing are not inferred.',
  };
}
export function briefUsage(summary) {
  const fields = {};
  const priority=['inputTokens','outputTokens','modelCalls','toolCalls','serviceRequests','backendDispatches','workloadStarts',
    'providerEntries','cliCalls','cliOutputBytes','mcpSdkResultBytes',
    'toolRequestBytes','toolResponseBytes','durationMs','cacheReadTokens','cacheWriteTokens','reasoningTokens'];
  const remaining=priority.slice(2);
  const known=key=>summary.totals[key].measured!==null||summary.totals[key].estimated!==null;
  const keys=[...priority.slice(0,2),...remaining.filter(known),...remaining.filter(key=>!known(key))].slice(0,9);
  for(const key of keys) fields[key]={measured:summary.totals[key].measured,estimated:summary.totals[key].estimated,unknown:summary.totals[key].unknownRecords};
  return { ok: true, schemaVersion: 1, projectId: summary.projectId, records: summary.records,
    coverage: { complete: summary.coverage.complete, reasons: summary.coverage.reasons.slice(0, 8),
      omittedReasons: Math.max(0, summary.coverage.reasons.length - 8), conflicts: summary.coverage.conflicts,
      excluded: summary.coverage.excludedRecords },
    metrics: fields, acceptedTasks: summary.outcomes.acceptedTasks,
    cost: { actual: summary.cost.actual.amount, currency: summary.cost.actual.currency,
      apiEquivalent: summary.cost.apiEquivalent.slice(0, 3).map(({ currency, amount, assumptions }) => ({
        currency, amount, assumptions: Array.isArray(assumptions) ? assumptions : null })),
      omittedCurrencies: Math.max(0, summary.cost.apiEquivalent.length - 3),
      unpricedRecords: summary.cost.unpricedRecords, reason: summary.cost.actual.reason || null },
    tokenSystems: summary.tokenSystems.length, groups: summary.groups.length, omittedGroups: summary.omittedGroups,
    details: 'usage export or usage page; decimal strings preserve exact counts',
    snapshot: hash(summary) };
}
// Used by both CLI and MCP. Page snapshots are recomputed from read-only data;
// no private cache/detail writer or background process is created.
export function usageReportPage(report, { offset = 0, snapshot = null, limitBytes = 900, format = 'json' } = {}) {
  requireValue(Number.isSafeInteger(offset) && offset >= 0, 'USAGE_PAGE_INVALID', 'The offset must be a nonnegative byte count.');
  requireValue(Number.isSafeInteger(limitBytes) && limitBytes >= 64 && limitBytes <= 1200, 'USAGE_PAGE_INVALID', 'Invalid page byte budget.');
  requireValue(['json', 'csv'].includes(format), 'USAGE_PAGE_INVALID', 'Supported report formats are JSON and CSV.');
  const bytes = Buffer.from(format === 'json' ? JSON.stringify(report) + '\n' : usageSummaryCsv(report), 'utf8');
  const digest = createHash('sha256').update(bytes).digest('hex');
  requireValue(offset === 0 || snapshot === digest, 'USAGE_SNAPSHOT_MISMATCH', 'The report changed; restart from offset zero.');
  if (snapshot !== null) requireValue(snapshot === digest, 'USAGE_SNAPSHOT_MISMATCH', 'The report changed; restart from offset zero.');
  requireValue(offset <= bytes.length && (offset === bytes.length || (bytes[offset] & 0xC0) !== 0x80),
    'USAGE_PAGE_INVALID', 'The byte offset must lie on a UTF-8 character boundary.');
  let end = Math.min(bytes.length, offset + limitBytes);
  while (end < bytes.length && (bytes[end] & 0xC0) === 0x80) end--;
  return { ok: true, schemaVersion: 1, format, snapshot: digest, offset,
    nextOffset: end < bytes.length ? end : null, totalBytes: bytes.length, chunk: bytes.subarray(offset, end).toString('utf8') };
}
const csvCell = value => '"' + String(value ?? '').replaceAll('"', '""') + '"';
export function usageSummaryCsv(summary) {
  const rows = [['kind','projectId','groupBy','group','metric','unit','measured','estimated','unknownRecords','records','coverageComplete','coverageReasons','scope','groupKind','omittedGroups']];
  const unit = key => /Bytes$/.test(key) ? 'UTF-8-bytes' : key === 'durationMs' ? 'ms-summed-events' : /Tokens$/.test(key) ? 'provider-native-tokens' : 'count';
  const suffix=[summary.coverage.complete,summary.coverage.reasons.join('|'),summary.scope];
  const costSuffix = assumptions => [suffix[0], suffix[1], summary.scope + ' Tariff assumptions: ' +
    (Array.isArray(assumptions) ? assumptions.join('|') || '(none declared)' : '(unknown)')];
  const add = (name, totals, recordCount, groupKind) => {
    for (const key of USAGE_METRICS) rows.push(['usage',summary.projectId,groupKind === 'aggregate' ? '' : summary.groupBy || 'requested',name,key,unit(key),
      totals[key].measured,totals[key].estimated,totals[key].unknownRecords,recordCount,...suffix,groupKind,summary.omittedGroups]);
  };
  add('all',summary.totals,summary.records,'aggregate');
  for(const group of summary.groups)add(group.key===null?'(unknown)':group.key,group.totals,group.records,group.key===null?'unknown':'value');
  for(const item of summary.cost.apiEquivalent)rows.push(['cost',summary.projectId,'','all','apiEquivalent',item.currency,'',item.amount,
    summary.cost.unpricedRecords,item.records,...costSuffix(item.assumptions),'aggregate',summary.omittedGroups]);
  rows.push(['cost',summary.projectId,'','all','actualAttributed',summary.cost.actual.currency||'',summary.cost.actual.amount,'',
    summary.cost.actual.amount===null?summary.records:0,summary.records,...suffix,'aggregate',summary.omittedGroups]);
  // Quoting alone does not prevent spreadsheet formula evaluation.
  return rows.map(row=>row.map(value=>csvCell(typeof value==='string'&&/^[=+\-@\t\r]/.test(value)?"'"+value:value)).join(',')).join('\r\n')+'\r\n';
}
export const COMPARISON_KEYS = Object.freeze(['provider', 'model', 'modelVersion', 'settingsDigest', 'cacheCondition',
  'workloadDigest', 'acceptanceDigest', 'environmentDigest', 'measurementScopeDigest']);
function outcomeBindingReason(report, outcome, taskId) {
  const observed = report.outcomes;
  if (!observed || observed.authority !== 'shift-task-store' || observed.projectId !== report.projectId ||
      observed.snapshotComplete !== true || observed.reason != null || observed.acceptedTasks !== 1 ||
      observed.technicalTasks !== 1 || observed.taskIds !== 1 || !Array.isArray(observed.evidence) ||
      observed.evidence.length !== 1 || observed.evidence[0]?.id !== taskId ||
      !normalizeVerificationRef(observed.evidence[0]?.evidence)) return 'REPORT_OUTCOME_UNVERIFIED';
  if (outcome?.accepted !== true || outcome.authority !== 'shift-task-store') return 'VERIFIED_OUTCOMES_REQUIRED';
  const expected = normalizeVerificationRef(observed.evidence[0].evidence);
  const supplied = normalizeVerificationRef(outcome.verificationRef !== undefined ? outcome.verificationRef : outcome.evidence);
  const boundedId = value => typeof value === 'string' && value.length > 0 && value.length <= 256 &&
    !/[\u0000-\u001f]/.test(value);
  const observedSnapshot = observed.snapshotId ?? null, suppliedSnapshot = outcome.snapshotId ?? null;
  if (outcome.taskId !== taskId || (outcome.projectId !== undefined && outcome.projectId !== report.projectId) ||
      supplied !== expected || (outcome.evidence !== undefined && normalizeVerificationRef(outcome.evidence) !== expected) ||
      observedSnapshot !== suppliedSnapshot || (observedSnapshot !== null && !boundedId(observedSnapshot)))
    return 'OUTCOME_REPORT_BINDING_MISMATCH';
  return null;
}
export function compareUsageReports(left, right, contract, { leftOutcome = null, rightOutcome = null, leftCapture = null, rightCapture = null } = {}) {
  const reasons = [];
  if (!contract || contract.schemaVersion !== 1) reasons.push('COMPARISON_CONTRACT_REQUIRED');
  for (const key of COMPARISON_KEYS) {
    const a = contract?.left?.[key], b = contract?.right?.[key];
    if (typeof a !== 'string' || a.length < 1 || typeof b !== 'string' || b.length < 1) reasons.push('MISSING_' + key);
    else if (a !== b) reasons.push('MISMATCH_' + key);
  }
  if (!left.coverage.complete || !right.coverage.complete) reasons.push('INCOMPLETE_OBSERVATION');
  if (!left.records || !right.records) reasons.push('EMPTY_VARIANT');
  if (left.outcomes.unassignedRecords || right.outcomes.unassignedRecords) reasons.push('UNASSIGNED_USAGE');
  if ([left, right].some(report => !Array.isArray(report.perAcceptedTaskReasons) ||
      report.perAcceptedTaskReasons.includes('MIXED_OR_UNKNOWN_TOKEN_SYSTEMS')) ||
      left.tokenSystems.length !== 1 || right.tokenSystems.length !== 1 ||
      left.tokenSystems[0] !== right.tokenSystems[0] ||
      left.tokenSystems[0] !== tokenSystemIdentity(contract?.left?.provider, contract?.left?.model)) reasons.push('OBSERVED_MODEL_MISMATCH');
  for (const [report, outcome, taskId] of [[left, leftOutcome, contract?.left?.taskId], [right, rightOutcome, contract?.right?.taskId]]) {
    const reason = outcomeBindingReason(report, outcome, taskId);
    if (reason) reasons.push(reason);
  }
  if (leftOutcome?.taskId === rightOutcome?.taskId) reasons.push('DISTINCT_VARIANT_TASKS_REQUIRED');
  if (!contract?.left?.taskId || !contract?.right?.taskId ||
      leftOutcome?.taskId !== contract?.left?.taskId || rightOutcome?.taskId !== contract?.right?.taskId) reasons.push('OUTCOME_TASK_MISMATCH');
  if (left.filters?.taskId !== contract?.left?.taskId || right.filters?.taskId !== contract?.right?.taskId) reasons.push('ALL_TASK_ATTEMPTS_REQUIRED');
  if (Object.keys(left.filters || {}).some(k => k !== 'taskId') || Object.keys(right.filters || {}).some(k => k !== 'taskId')) reasons.push('NARROWED_COST_WINDOW');
  for (const report of [left, right]) for (const key of ['inputTokens', 'outputTokens']) {
    const metric = report.totals[key];
    if (metric.measured === null || metric.unknownRecords || metric.estimatedRecords) reasons.push('TOKEN_COVERAGE_INCOMPLETE');
  }
  const conditionsMatch = reasons.length === 0;
  const capture = { baseline: verifyUsageCapture(left, leftCapture, { side: 'baseline', outcome: leftOutcome }),
    shift: verifyUsageCapture(right, rightCapture, { side: 'shift', outcome: rightOutcome }) };
  const capturesBound = capture.baseline.valid && capture.shift.valid;
  if (!capturesBound) reasons.push('CLOSED_CAPTURE_NOT_BOUND');
  const comparable = conditionsMatch && capturesBound;
  const comparison = {};
  for (const key of ['inputTokens', 'outputTokens', 'modelCalls', 'durationMs']) {
    const a = left.totals[key], b = right.totals[key];
    const supported = conditionsMatch && a.measured !== null && b.measured !== null && !a.unknownRecords && !b.unknownRecords && !a.estimatedRecords && !b.estimatedRecords;
    const baseline = supported ? count(a.measured) : null, candidate = supported ? count(b.measured) : null;
    comparison[key] = { baseline: a.measured, candidate: b.measured, delta: supported ? String(candidate - baseline) : null,
      // Exact rational percentage: signed numerator / denominator. No float overflow or zero division.
      // A scoped measured reduction is not a causal project-wide savings claim.
      savingPercent: null,
      measuredReductionWithinCapturePercent: comparable && supported && baseline > 0n ? { numerator: String((baseline - candidate) * 100n), denominator: String(baseline) } : null,
      conditionalObservedReductionPercent: supported && baseline > 0n ? { numerator: String((baseline - candidate) * 100n), denominator: String(baseline) } : null };
  }
  return { schemaVersion: 1, comparable, conditionsMatch, verifiedSavings: false,
    capture, comparisonBasis: comparable ? 'closed recorded scope under declared equivalence' : 'operator-declared conditions / observed records only', reasons: [...new Set(reasons)].sort(), comparison,
    declaration: 'Workload/settings equality is operator-declared. Accepted outcomes and imported model coverage are checked; exhaustive task capture is unverified. Conditional observed reduction is not proven savings.' };
}
