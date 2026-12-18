import { createHash } from 'node:crypto';
import { requireValue } from './errors.mjs';
import { requireExecutionBudget } from './execution-context.mjs';
import { readUsage, readUsageViews, usageStatus } from './usage-ledger.mjs';
import { createTaskEvidenceView } from './usage-task-evidence.mjs';
import { summarizeUsage, briefUsage, usageReportPage, compareUsageReports, validateUsageFilters } from './usage-report.mjs';

export const usageDigest = value => createHash('sha256').update(JSON.stringify(value) + '\n').digest('hex');
export function usageSummary(profile, { filters = {}, groupBy = null, outcomes = null } = {}, runtime = {}) {
  if (runtime.operationContext !== undefined) requireExecutionBudget(runtime.operationContext);
  validateUsageFilters(filters);
  const view = readUsage(profile, filters, runtime);
  const result = summarizeUsage(view, { filters, groupBy, outcomes, prices: profile.usage?.prices || [], recoveryReceipts: profile.usage?.recoveryReceipts || [] });
  if (runtime.operationContext !== undefined) requireExecutionBudget(runtime.operationContext);
  return result;
}
export function usageComparison(profile, id, { outcomes = null } = {}, runtime = {}) {
  if (runtime.operationContext !== undefined) requireExecutionBudget(runtime.operationContext);
  requireValue(typeof id === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(id), 'USAGE_COMPARISON_INVALID', 'A stable comparison ID is required.');
  const matches = (profile.usage?.comparisons || []).filter(item => item?.id === id);
  requireValue(matches.length === 1, 'USAGE_COMPARISON_UNKNOWN', 'Select one explicitly configured comparison.');
  const contract = matches[0];
  const filters = [{ taskId: contract.left?.taskId }, { taskId: contract.right?.taskId }];
  for (const selected of filters) validateUsageFilters(selected);
  const views = readUsageViews(profile, filters, runtime);
  const [left, right] = views.map((view, index) => summarizeUsage(view, {
    filters: filters[index], outcomes, prices: profile.usage?.prices || [],
    recoveryReceipts: profile.usage?.recoveryReceipts || [],
  }));
  const evidence = createTaskEvidenceView(outcomes, { projectId: profile.projectId });
  const outcome = taskId => evidence.get(taskId);
  return { ...compareUsageReports(left, right, contract, { leftOutcome: outcome(contract.left.taskId), rightOutcome: outcome(contract.right.taskId),
      leftCapture: contract.captures?.baseline || null, rightCapture: contract.captures?.shift || null }),
    id, projectId: profile.projectId, variants: { baseline: { taskId: contract.left.taskId, records: left.records, coverage: left.coverage },
      shift: { taskId: contract.right.taskId, records: right.records, coverage: right.coverage } } };
}
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n');
export function boundedUsageBrief(summary, { maxBytes = 2048 } = {}) {
  const result = briefUsage(summary);
  result.snapshot = usageDigest(summary);
  result.omittedMetrics = Object.keys(summary.totals).length - Object.keys(result.metrics).length;
  for (const key of Object.keys(result.metrics).filter(key => !['inputTokens','outputTokens'].includes(key)).reverse()) {
    if (bytes(result) <= maxBytes) break;
    delete result.metrics[key]; result.omittedMetrics++;
  }
  if (bytes(result) > maxBytes) {
    result.coverage.omittedReasons += result.coverage.reasons.length;
    result.coverage.reasons = [];
    result.cost = { actual: summary.cost.actual.amount, unpricedRecords: summary.cost.unpricedRecords, detailsRequired: true };
  }
  requireValue(bytes(result) <= maxBytes, 'USAGE_OUTPUT_TOO_LARGE', 'Use a bounded usage report page.');
  return result;
}
export function boundedUsageStatus(profile, { maxBytes = 2048 } = {}, runtime = {}) {
  const status = usageStatus(profile, runtime);
  const result = { ok: true, schemaVersion: 1, projectId: status.projectId, initialized: status.initialized,
    records: status.totalRecords, observedRecords: status.observedRecords, conflicts: status.conflicts, excludedRecords: status.excludedRecords,
    coverage: { complete: status.coverage.complete, reasons: status.coverage.reasons.slice(0,8),
      omittedReasons: Math.max(0,status.coverage.reasons.length-8) },
    sources: status.sources.map(s=>({id:s.id,adapter:s.adapter,lastImportedAt:s.lastImportedAt,lastCheckedAt:s.lastCheckedAt||null,complete:s.coverage.complete})),
    details: 'usage page --report status', omittedSources: 0 };
  let resultBytes = bytes(result);
  while (resultBytes > maxBytes && result.sources.length) {
    const removed = result.sources.pop();
    resultBytes -= Buffer.byteLength(JSON.stringify(removed)) + (result.sources.length ? 1 : 0);
    const previousCountBytes = String(result.omittedSources).length;
    result.omittedSources++;
    resultBytes += String(result.omittedSources).length - previousCountBytes;
  }
  requireValue(bytes(result)<=maxBytes,'USAGE_OUTPUT_TOO_LARGE','Use a bounded usage status page.');
  return result;
}
export function boundedUsagePage(report, options = {}, { maxBytes = 2048, fits = value => bytes(value) <= maxBytes } = {}) {
  for (const limitBytes of [900, 450, 225, 112, 64]) {
    const page=usageReportPage(report,{...options,limitBytes});
    if (fits(page)) return page;
  }
  requireValue(false,'USAGE_OUTPUT_TOO_LARGE','A report page cannot fit the output budget.');
}
export function readUsageReport(profile, { report = 'summary', comparisonId, filters = {}, groupBy = null, outcomes = null } = {}, runtime = {}) {
  if (runtime.operationContext !== undefined) requireExecutionBudget(runtime.operationContext);
  if (report === 'status') return usageStatus(profile, runtime);
  if (report === 'compare') return usageComparison(profile, comparisonId, {outcomes}, runtime);
  requireValue(report === 'summary','USAGE_REPORT_INVALID','Select summary, status or compare.');
  return usageSummary(profile,{filters,groupBy,outcomes},runtime);
}
export function boundedComparison(result,{maxBytes=2048}={}) {
  if(bytes({ok:true,...result})<=maxBytes) return {ok:true,...result};
  const brief={ok:true,schemaVersion:1,id:result.id,projectId:result.projectId,comparable:result.comparable,conditionsMatch:result.conditionsMatch,verifiedSavings:result.verifiedSavings,
    comparisonBasis:result.comparisonBasis,
    reasons:result.reasons.slice(0,12),omittedReasons:Math.max(0,result.reasons.length-12),
    comparison:result.comparison,details:'usage page --report compare --comparison ID',snapshot:usageDigest(result)};
  if(bytes(brief)>maxBytes) { brief.comparison=null;brief.detailsRequired=true; }
  requireValue(bytes(brief)<=maxBytes,'USAGE_OUTPUT_TOO_LARGE','Use a bounded comparison page.');
  return brief;
}
