import { performance } from 'node:perf_hooks';
import { ShiftError, requireValue } from './errors.mjs';

const monotonicNow = () => performance.now();

function contextPort(context) {
  requireValue(context !== null && typeof context === 'object' && typeof context.remainingMs === 'function',
    'RUN_CONTEXT_INVALID', 'An operation context must provide remainingMs().');
  return context;
}

/** Capture a duration once, or pass the existing operation context unchanged. */
export function createExecutionContext(options = {}, { now = monotonicNow } = {}) {
  requireValue(options !== null && typeof options === 'object' && !Array.isArray(options),
    'RUN_DEADLINE_INVALID', 'Execution options must be an object.');
  const { deadlineMs, operationContext } = options;
  requireValue(deadlineMs === undefined || operationContext === undefined,
    'RUN_DEADLINE_INVALID', 'Supply a duration or an existing context, not both.');
  if (operationContext !== undefined) return contextPort(operationContext);
  const duration = deadlineMs === undefined ? 30000 : deadlineMs;
  requireValue(Number.isInteger(duration) && duration >= 1 && duration <= 60000,
    'RUN_DEADLINE_INVALID', 'deadlineMs must be an integer from 1 through 60000.');
  requireValue(typeof now === 'function', 'RUN_CONTEXT_INVALID', 'The execution clock must be a function.');
  const startedAt = now();
  requireValue(Number.isFinite(startedAt), 'RUN_CONTEXT_INVALID', 'The execution clock returned an invalid value.');
  const expiresAt = startedAt + duration;
  requireValue(Number.isFinite(expiresAt) && expiresAt > startedAt,
    'RUN_CONTEXT_INVALID', 'The execution deadline is outside the supported clock range.');
  let previous = duration;
  return Object.freeze({
    remainingMs() {
      const current = now();
      requireValue(Number.isFinite(current), 'RUN_CONTEXT_INVALID', 'The execution clock returned an invalid value.');
      previous = Math.min(previous, Math.max(0, Math.floor(expiresAt - current)));
      return previous;
    },
  });
}

/** Zero remains observable so callers can retain already confirmed results. */
export function remainingExecutionMs(context) {
  const remaining = contextPort(context).remainingMs();
  requireValue(Number.isInteger(remaining) && remaining >= 0 && remaining <= 60000,
    'RUN_CONTEXT_INVALID', 'The context returned an invalid remaining budget.');
  return remaining;
}

export function requireExecutionBudget(context) {
  const remaining = remainingExecutionMs(context);
  requireValue(remaining > 0, 'RUN_DEADLINE_EXCEEDED',
    'The operation budget is exhausted. Inspect the same operation before starting more work.');
  return remaining;
}

const CONTROL_ERROR_CODES = new Set(['RUN_DEADLINE_INVALID', 'RUN_CONTEXT_INVALID', 'RUN_DEADLINE_EXCEEDED']);

export function isExecutionControlError(error) {
  return error instanceof ShiftError && CONTROL_ERROR_CODES.has(error.code);
}

function annotateRejection(error, key, value) {
  try {
    if (error instanceof Error) error[key] = value;
  } catch {
    // Optional metadata must not replace the primary refusal or its receipt.
  }
}

function completedContextError(error, value) {
  try {
    error.result = value;
    if (Object.is(error.result, value)) return error;
  } catch {
    // A completed result must survive an unwritable field or a non-Error cause.
  }
  let carrier = new Error('The operation phase completed, but its context check failed.');
  try {
    if (error instanceof ShiftError) carrier = new ShiftError(error.code, error.message, error.details);
  } catch {
    // Unreadable error metadata cannot discard the completed result.
  }
  try {
    if (error instanceof Error) {
      for (const key of ['code', 'details', 'operation', 'effect', 'retryable', 'committed', 'requestId', 'receiptId', 'runId']) {
        try {
          const fact = error[key];
          if (fact !== undefined) carrier[key] = fact;
        } catch {
          // Retain only available facts; never derive an outcome from the result.
        }
      }
    }
  } catch {
    // Some thrown values cannot expose a usable Error prototype.
  }
  Object.defineProperty(carrier, 'cause', { value: error, writable: true, configurable: true });
  carrier.result = value;
  return carrier;
}

/** Await the actual phase; never abandon an uncertain effect in a timer race. */
export async function awaitExecutionPhase(invoke, operationContext, { allowExpiredResult = false } = {}) {
  requireValue(typeof invoke === 'function' && typeof allowExpiredResult === 'boolean',
    'RUN_CONTEXT_INVALID', 'Execution phase options are invalid.');
  const budget = requireExecutionBudget(operationContext);
  let value;
  try {
    value = await invoke(budget);
  } catch (error) {
    // Preserve the original refusal, receipt and known effect if a later clock check fails.
    try {
      if (remainingExecutionMs(operationContext) === 0) annotateRejection(error, 'deadlineExceeded', true);
    } catch (contextError) {
      annotateRejection(error, 'contextError', contextError);
    }
    throw error;
  }
  let remaining;
  try {
    remaining = remainingExecutionMs(operationContext);
  } catch (error) {
    throw completedContextError(error, value);
  }
  if (remaining === 0 && !allowExpiredResult) {
    const error = new ShiftError('RUN_DEADLINE_EXCEEDED', 'The operation phase completed after its control budget expired.',
      { effect: 'unknown' });
    error.result = value;
    throw error;
  }
  return value;
}
