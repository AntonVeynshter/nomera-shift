import { ShiftError, requireValue } from './errors.mjs';
import { createExecutionContext, requireExecutionBudget } from './execution-context.mjs';
import { importUsage, USAGE_IMPORT_CLOSE_MESSAGE } from './usage-ledger.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CODE = /^[A-Z][A-Z0-9_]{0,95}$/;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const failureValue = (result, causeCode) => ({
  ok: false, error: { code: 'USAGE_IMPORT_CLOSE_FAILED', message: USAGE_IMPORT_CLOSE_MESSAGE,
    details: { committed: true, closed: false, result, causeCode, retryOperation: false } },
});
function nativeCloseFacts(error) {
  if (!(error instanceof ShiftError) || error.code !== 'USAGE_IMPORT_CLOSE_FAILED') return null;
  const d = error.details;
  if (!record(d) || d.committed !== true || d.closed !== false || d.retryOperation !== false ||
      typeof d.causeCode !== 'string' || !CODE.test(d.causeCode) ||
      !record(d.result) || d.result.ok !== true || typeof d.result.sourceId !== 'string' ||
      Object.keys(d).length !== 5 ||
      !Object.keys(d).every(key => ['committed', 'closed', 'result', 'causeCode', 'retryOperation'].includes(key))) return null;
  return d;
}

// The complete result is the native producer's already admitted value. It is
// preserved without a new report, ledger readback, truncation or interpretation.
export function usageImportFailureValue(error) {
  const facts = nativeCloseFacts(error);
  if (!facts || typeof facts.result.collectedBy !== 'string' || !UUID.test(facts.result.collectedBy)) return null;
  return failureValue(facts.result, facts.causeCode);
}

/** One synchronous native transaction; CLI and MCP share caller attribution and admission. */
export function createUsageImport(profile, { sourceId } = {}, { actorId, operationContext, outputFits } = {}) {
  const context = createExecutionContext({ operationContext });
  requireExecutionBudget(context);
  requireValue(typeof actorId === 'string' && UUID.test(actorId), 'AGENT_ID_REQUIRED', 'Provide your own session UUID.');
  requireValue(typeof sourceId === 'string' && sourceId.length > 0, 'ARGUMENT_MISSING', 'Import requires a configured source ID.');
  requireValue(outputFits === undefined || typeof outputFits === 'function', 'USAGE_IMPORT_INVALID', 'Use a trusted import receipt admission function.');
  const collectedBy = actorId.toLowerCase();
  const complete = value => ({ ...value, collectedBy });
  const fits = outputFits ?? (value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8') <= 2048);
  try {
    const result = importUsage(profile, { sourceId }, {
      operationContext: context,
      outputFits(value) {
        const full = complete(value);
        return fits(full) === true && fits(failureValue(full, 'X'.repeat(96))) === true;
      },
    });
    return complete(result);
  } catch (error) {
    const facts = nativeCloseFacts(error);
    if (facts && facts.result.sourceId === sourceId) {
      throw new ShiftError('USAGE_IMPORT_CLOSE_FAILED', USAGE_IMPORT_CLOSE_MESSAGE,
        { ...facts, result: complete(facts.result) });
    }
    throw error;
  }
}
