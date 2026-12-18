import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { ShiftError, requireValue } from './errors.mjs';
import { createExecutionContext, requireExecutionBudget, awaitExecutionPhase } from './execution-context.mjs';
import { ensurePrivateDirectory, noSymlinkPath, checkPathIdentities } from './paths.mjs';
import { readUsage } from './usage-ledger.mjs';
import { readUsageReport } from './usage-service.mjs';
import { usageSummaryCsv } from './usage-report.mjs';

const MAX_BYTES = 16 * 1024 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^[A-Z][A-Z0-9_]{0,95}$/;
const MESSAGE = 'An export file was created, but its complete write could not be confirmed. Inspect that file before another export.';
const failureValue = details => ({ ok: false, error: { code: 'USAGE_EXPORT_INCOMPLETE', message: MESSAGE, details } });

// Only the closed native export receipt crosses the CLI/MCP error boundary.
export function usageExportFailureValue(error) {
  if (!(error instanceof ShiftError) || error.code !== 'USAGE_EXPORT_INCOMPLETE') return null;
  const d = error.details;
  if (!d || typeof d !== 'object' || Array.isArray(d) ||
      !['json', 'csv'].includes(d.format) ||
      typeof d.export !== 'string' || !/^\.nomera-shift\/usage\/exports\/[0-9a-f-]{36}\.(json|csv)$/.test(d.export) ||
      !d.export.endsWith('.' + d.format) || d.created !== true || d.retryOperation !== false ||
      !['writeCompleted', 'syncCompleted', 'pathVerified', 'closed'].every(key => typeof d[key] === 'boolean') ||
      typeof d.causeCode !== 'string' || !CODE.test(d.causeCode)) return null;
  const expected = ['export', 'format', 'created', 'writeCompleted', 'syncCompleted', 'pathVerified', 'closed', 'causeCode', 'retryOperation',
    ...(d.writeCompleted ? ['bytes', 'sha256'] : [])];
  if (Object.keys(d).length !== expected.length || !Object.keys(d).every(key => expected.includes(key)) ||
      (d.writeCompleted && (!Number.isSafeInteger(d.bytes) || d.bytes < 0 || d.bytes > MAX_BYTES ||
        typeof d.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(d.sha256)))) return null;
  return failureValue(Object.fromEntries(expected.map(key => [key, d[key]])));
}

/** Existing exclusive UUID-file writer; the three-argument synchronous API remains supported. */
export function exportUsageReport(profile, report, format, { operationContext, outputFits } = {}) {
  const context = createExecutionContext({ operationContext });
  const runtime = { operationContext: context };
  requireExecutionBudget(context);
  requireValue(['json', 'csv'].includes(format), 'USAGE_REPORT_INVALID', 'Export format must be json or csv.');
  requireValue(outputFits === undefined || typeof outputFits === 'function', 'USAGE_REPORT_INVALID', 'Use a trusted export receipt admission function.');
  const content = format === 'json' ? JSON.stringify(report, null, 2) + '\n' : usageSummaryCsv(report);
  const bytes = Buffer.byteLength(content);
  requireValue(bytes <= MAX_BYTES, 'USAGE_EXPORT_TOO_LARGE', 'Narrow the report before exporting.');
  const id = randomUUID(), reference = '.nomera-shift/usage/exports/' + id + '.' + format;
  const sha256 = createHash('sha256').update(content).digest('hex');
  const result = { ok: true, schemaVersion: 1, projectId: profile.projectId, export: reference, bytes, sha256, format };
  const facts = { export: reference, format, created: true,
    writeCompleted: false, syncCompleted: false, pathVerified: false, closed: false };
  if (outputFits) {
    // Reserve success and the longest possible complete failure before creating a directory or file.
    const reserved = failureValue({ ...facts, causeCode: 'X'.repeat(96), retryOperation: false, bytes, sha256 });
    requireValue(outputFits(result) === true && outputFits(reserved) === true,
      'USAGE_OUTPUT_TOO_LARGE', 'The complete export receipt cannot fit the output budget. No export file was created.');
  }
  requireExecutionBudget(context);
  const dir = ensurePrivateDirectory(profile.privateRoot, path.join('usage', 'exports'), runtime);
  const identities = noSymlinkPath(profile.root, dir, {}, runtime);
  const file = path.join(dir, id + '.' + format);
  requireExecutionBudget(context);
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
  let primary, failed = false;
  try {
    requireExecutionBudget(context);
    fs.writeFileSync(fd, content, 'utf8');
    facts.writeCompleted = true;
    requireExecutionBudget(context);
    fs.fsyncSync(fd);
    facts.syncCompleted = true;
    requireExecutionBudget(context);
    checkPathIdentities(identities, runtime);
    facts.pathVerified = true;
  } catch (error) { primary = error; failed = true; }
  finally {
    // Closing an acquired descriptor is required cleanup, even after expiry.
    try { fs.closeSync(fd); facts.closed = true; }
    catch (error) { if (!failed) { primary = error; failed = true; } }
  }
  if (failed) throw new ShiftError('USAGE_EXPORT_INCOMPLETE', MESSAGE, {
    ...facts, causeCode: typeof primary?.code === 'string' && CODE.test(primary.code) ? primary.code : 'IO_ERROR',
    retryOperation: false, ...(facts.writeCompleted ? { bytes, sha256 } : {}),
  });
  // All existing native phases, including close, returned successfully. No new
  // I/O or post-close deadline check may erase this completed result.
  return result;
}

/** Shared CLI/MCP orchestration; reports are built from the selected local ledger. */
export async function createUsageExport(profile, { filters = {}, groupBy = null, format = 'json', outcomes = false } = {},
  { actorId, operationContext, outputFits } = {}) {
  const context = createExecutionContext({ operationContext });
  const runtime = { operationContext: context };
  requireExecutionBudget(context);
  requireValue(typeof actorId === 'string' && UUID.test(actorId), 'AGENT_ID_REQUIRED', 'Provide your own session UUID.');
  requireValue(typeof outcomes === 'boolean', 'USAGE_REPORT_INVALID', 'Optional task outcomes must be selected explicitly.');
  let evidence = null;
  if (outcomes) {
    const { readUsageOutcomes } = await awaitExecutionPhase(() => import('./usage-outcomes.mjs'), context);
    const ids = [...new Set(readUsage(profile, {}, runtime).records.map(record => record.taskId).filter(Boolean))];
    evidence = readUsageOutcomes(profile, ids, runtime);
  }
  const report = readUsageReport(profile, { filters, groupBy, outcomes: evidence }, runtime);
  return exportUsageReport(profile, report, format, { operationContext: context, outputFits });
}
