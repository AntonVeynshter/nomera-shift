import { runGameCommand } from './game.mjs';
import { requireValue } from './errors.mjs';
import { createExecutionContext, isExecutionControlError, requireExecutionBudget } from './execution-context.mjs';

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const CODE = /^[A-Z][A-Z0-9_]{0,95}$/;
const plain = value => value !== null && typeof value === 'object' &&
  !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const sessionIdValid = value => typeof value === 'string' && value.trim().length > 0 &&
  Buffer.byteLength(value) <= 128 && !value.includes('\0');
const textValid = (value, limit) => typeof value === 'string' && value.trim().length > 0 &&
  Buffer.byteLength(value) <= limit && !/[\x00-\x1f\x7f]/.test(value);
const optionalText = (value, limit) => value == null || textValid(value, limit);
const optionalBoolean = value => value == null || typeof value === 'boolean';
const optionalPid = value => value == null ||
  (Number.isInteger(value) && value >= 1 && value <= 2147483647);
const safeCode = value => typeof value === 'string' && CODE.test(value) ? value : null;

function observation(sessionId, observedFrom) {
  return {
    kind: 'game-session-observation', sessionId, observedFrom,
    observedTo: new Date().toISOString(),
    availability: 'unavailable', selection: 'unavailable', source: null,
    coverage: 'bounded-or-unreported', identity: null, recordedStatus: null,
    processIdentityVerified: null, errorCode: null,
    freshConnectionVerified: false, gameReadiness: 'unobserved',
    nativeControlGranted: false, runtimeBuildVerified: false,
  };
}

function selectedIdentity(row, source) {
  const toolbox = source === 'toolbox';
  const profileId = toolbox ? row.profile : row.profileId;
  // Toolbox agentId is the recorded session attachment/controller. It is not
  // proof of the original launcher, current owner or this observer's permission.
  const recordedAgentId = toolbox ? row.agentId : row.recordedAgentId;
  const recordedStatus = toolbox ? row.status : row.recordedStatus;
  const processVerified = toolbox ? row.processAlive : row.processIdentityVerified;
  let runtime = row.runtime;
  if (toolbox) {
    runtime = null;
    if (row.runtimeBinding != null) {
      if (!plain(row.runtimeBinding) || !optionalText(row.runtimeBinding.runtime, 64)) return null;
      runtime = row.runtimeBinding.runtime;
    }
  }
  if (!optionalPid(row.pid) || !optionalText(row.birth, 128) ||
      !optionalText(profileId, 128) || !optionalText(row.targetId, 256) ||
      !optionalText(runtime, 64) || !optionalText(recordedStatus, 64) ||
      !optionalBoolean(processVerified) ||
      (recordedAgentId != null && (typeof recordedAgentId !== 'string' || !UUID.test(recordedAgentId)))) {
    return null;
  }
  const pid = row.pid ?? null;
  const birth = row.birth ?? null;
  return {
    identity: {
      sessionId: row.sessionId, pid, birth, profileId: profileId ?? null,
      recordedAgentId: recordedAgentId?.toLowerCase() ?? null,
      targetId: row.targetId ?? null, runtime: runtime ?? null,
    },
    recordedStatus: recordedStatus ?? null,
    // A false assertion means identity was not verified, not that a process
    // stopped. A partial PID/birth pair cannot substantiate either assertion.
    processIdentityVerified: pid !== null && birth !== null ? processVerified ?? null : null,
  };
}

/**
 * Inspect one recorded session through one currently permitted status request.
 * This is a bounded observation, not a connection, owner grant or build check.
 * The caller supplies its own actor; no recorded agent is reused as that actor.
 * Invalid input and execution-control refusals remain errors. Provider failures
 * become a safe unavailable observation. This function never retries or writes state.
 */
export async function observeGameSession(project, sessionId, { actor, operationContext } = {}) {
  const context = createExecutionContext({ operationContext });
  requireExecutionBudget(context);
  requireValue(sessionIdValid(sessionId), 'GAME_SESSION_ID_INVALID',
    'Use a nonempty session ID of at most 128 UTF-8 bytes without NUL.');
  requireValue(plain(actor) && typeof actor.sessionUuid === 'string' && UUID.test(actor.sessionUuid),
    'AGENT_ID_REQUIRED', 'Provide your own current session UUID for this observation.');
  const observedFrom = new Date().toISOString();
  let completed;
  try {
    completed = await runGameCommand(project, 'status', { view: 'sessions', offset: 0, limit: 8 },
      { actor, operationContext: context });
  } catch (error) {
    if (isExecutionControlError(error)) throw error;
    return { ...observation(sessionId, observedFrom),
      errorCode: safeCode(error?.code) ?? 'GAME_STATUS_UNAVAILABLE' };
  }

  const result = observation(sessionId, observedFrom);
  const envelope = completed?.value;
  result.source = ['toolbox', 'module'].includes(envelope?.provider) ? envelope.provider : null;
  // runGameCommand exposes only the provider's structuredContent as value.result.
  // Never recover identity from text or from a potentially shortened cliSummary.
  const data = envelope?.result;
  if (completed?.exitCode !== 0 || envelope?.ok !== true) {
    result.errorCode = safeCode(data?.error?.code) ?? safeCode(data?.code) ?? 'GAME_STATUS_UNAVAILABLE';
    return result;
  }
  const schema = result.source === 'toolbox' ? 'nomera.game-observation.v2' :
    result.source === 'module' ? 'shift.game-status.v1' : null;
  if (!schema || !plain(data) || data.schema !== schema || !Array.isArray(data.sessions) ||
      data.sessions.length > (result.source === 'toolbox' ? 64 : 4096) ||
      data.sessions.some(row => !plain(row) || !sessionIdValid(row.sessionId))) {
    return { ...result, selection: 'invalid', errorCode: 'GAME_STATUS_INVALID' };
  }

  const matches = data.sessions.filter(row => row.sessionId === sessionId);
  if (matches.length === 0) {
    // Even an empty successful list can be an archive window or unavailable
    // archive. Missing here never means exited, abandoned, free or transferable.
    return { ...result, availability: 'observed', selection: 'missing' };
  }
  if (matches.length > 1) {
    return { ...result, availability: 'observed', selection: 'ambiguous',
      errorCode: 'GAME_STATUS_AMBIGUOUS' };
  }
  const selected = selectedIdentity(matches[0], result.source);
  if (!selected) return { ...result, selection: 'invalid', errorCode: 'GAME_STATUS_INVALID' };
  return { ...result, availability: 'observed', selection: 'found', ...selected };
}
