import { validateTechnicalReviewEvent } from './technical-review-binding.mjs';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { canonicalJson } from './canonical-json.mjs';
import { captureProjectOwnerRequest } from './project-owner-store.mjs';
import { fail, requireValue } from './errors.mjs';
import { requireExecutionBudget } from './execution-context.mjs';
import { recommendRoleTask, roleJoinClaimInput } from './roles.mjs';

const INPUT_BYTES = 65536;
const has = (value, key) => Object.hasOwn(value, key);
const identity = {
  type: 'string', minLength: 1, maxLength: 200,
  'x-shift-maxUtf16Units': 200, pattern: '\\S',
  description: 'A nonblank string of at most 200 UTF-16 code units; preserve the supplied string.',
};

// Register this mutation only in caller-bound mode. The actor is a trusted binding.
export const ROLE_JOIN_MCP_DEFINITION = {
  name: 'shift_roles_join',
  description: 'Join the highest-priority eligible role work, continue an own live assignment, or conditionally take over expired work through the existing Store. Preserve the original request ID, optional owner proof and observed fences for historical replay; no role, task, project or actor override.',
  inputSchema: {
    type: 'object', additionalProperties: false, required: ['requestId'],
    properties: {
      requestId: identity,
      expectedRevision: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
      assignmentId: { anyOf: [identity, { type: 'null' }] },
      assignmentGeneration: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      ownerProof: { type: 'object', additionalProperties: true,
        description: 'Optional original owner proof for the selected native mutation. Store checks authority.' },
      expectedPolicyRevision: { anyOf: [
        { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, { type: 'null' },
      ], description: 'Original observed policy revision. Preserve it unchanged on retry.' },
    },
    'x-shift-maxEncodedBytes': INPUT_BYTES,
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
};

function invalid(field, message) {
  fail('TASK_OPERATION_INPUT_INVALID', message,
    { operation: 'role-join', field, retrySafe: false, effect: 'absent' });
}

/** Validate the original closed input without inventing absent observed fences. */
export function normalizeRoleJoinMCP(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    invalid('input', 'Role join requires an object.');
  }
  for (const key of Object.keys(input)) {
    if (!has(ROLE_JOIN_MCP_DEFINITION.inputSchema.properties, key)) {
      invalid('input.' + key, 'An unsupported field was supplied.');
    }
  }
  if (!has(input, 'requestId')) invalid('input.requestId', 'A request ID is required.');
  for (const key of ['requestId', 'assignmentId']) {
    if (!has(input, key)) continue;
    if (key === 'assignmentId' && input[key] === null) continue;
    if (typeof input[key] !== 'string' || !input[key].trim() || input[key].length > 200) {
      invalid('input.' + key, 'The identity must be nonblank and contain at most 200 UTF-16 code units.');
    }
  }
  for (const [key, minimum] of [['expectedRevision', 1], ['assignmentGeneration', 0]]) {
    if (has(input, key) && (!Number.isSafeInteger(input[key]) || input[key] < minimum)) {
      invalid('input.' + key, 'The fence must be a safe integer within its declared range.');
    }
  }
  if (has(input, 'expectedPolicyRevision') && !(input.expectedPolicyRevision === null ||
      (Number.isSafeInteger(input.expectedPolicyRevision) && input.expectedPolicyRevision > 0))) {
    invalid('input.expectedPolicyRevision', 'The policy revision must be null or a positive safe integer.');
  }
  const normalized = { ...input };
  if (has(input, 'ownerProof')) {
    if (input.ownerProof === null || typeof input.ownerProof !== 'object' || Array.isArray(input.ownerProof)) {
      invalid('input.ownerProof', 'The owner proof must be a JSON object.');
    }
    try { normalized.ownerProof = JSON.parse(canonicalJson(input.ownerProof, { maxBytes: INPUT_BYTES })); }
    catch { invalid('input.ownerProof', 'The owner proof must contain JSON data within the input budget.'); }
  }
  if (Buffer.byteLength(JSON.stringify(normalized), 'utf8') > INPUT_BYTES) {
    invalid('input', 'Encoded operation input exceeds the control-input budget.');
  }
  return normalized;
}


function unavailableReplay(history, field) {
  fail('REQUEST_REPLAY_UNAVAILABLE',
    'The original ' + field + ' is unavailable. Retain this request ID and supply its original operands; current task state cannot replace them.',
    { requestId: history.fingerprint?.requestId ?? history.legacy?.requestId,
      dispatched: false, indeterminate: true });
}

/** Read immutable request coordinates, never a replacement task snapshot. */
export function readTaskReplay(store, requestId, projectId) {
  if (typeof store.getRequestEvidence !== 'function') {
    const legacy = store.getRequest(requestId);
    if (!legacy) return null;
    requireValue(legacy.request && typeof legacy.request === 'object', 'REQUEST_REPLAY_UNAVAILABLE',
      'The original request context is unavailable.', { requestId, dispatched: false, indeterminate: true });
    return { legacy, context: legacy.request };
  }
  const evidence = store.getRequestEvidence(requestId);
  const fingerprint = evidence.receipt?.result ?? evidence.committed;
  if (!fingerprint) return null;
  requireValue(fingerprint.requestId === requestId && fingerprint.projectId === projectId &&
    fingerprint.target?.kind === 'task', 'REQUEST_ID_CONFLICT',
  'The request belongs to another project or subject.');
  let event = null;
  if (fingerprint.eventSeq !== null) {
    const seq = fingerprint.eventSeq;
    requireValue(Number.isSafeInteger(seq) && seq > 0, 'REQUEST_REPLAY_UNAVAILABLE',
      'The original event coordinate is unavailable.', { requestId, dispatched: false, indeterminate: true });
    event = store.events({ afterSeq: seq - 1, taskId: fingerprint.target.id, limit: 1 }).items[0];
    requireValue(event?.seq === seq && event.projectId === projectId &&
      event.taskId === fingerprint.target.id &&
      (event.action === fingerprint.operation ||
        (fingerprint.operation === 'finish' && event.action === 'technical_acceptance')) &&
      event.details?.requestId === requestId && event.afterRevision === fingerprint.revision &&
      event.actor?.sessionUuid === fingerprint.actorId, 'REQUEST_REPLAY_UNAVAILABLE',
    'The original event does not match the retained request.', { requestId, dispatched: false, indeterminate: true });
  }
  const details = event?.details;
  const result = evidence.receipt?.result?.result;
  const operation = fingerprint.operation;
  const context = {};
  let reviewGenerationOmitted = false;
  if (operation === 'technical_review' && details?.technicalReview?.bindingVersion === 1) {
    // The permanent review already binds the original request and optional-field presence.
    // Validate that record instead of borrowing the current assignment's generation.
    const review = validateTechnicalReviewEvent({ event, projectId, requestId, digest: fingerprint.digest });
    context.expectedRevision = review.reviewedRevision;
    context.assignmentId = review.assignmentId;
    if (review.requestAssignmentGeneration.present) {
      context.assignmentGeneration = review.requestAssignmentGeneration.value;
    } else reviewGenerationOmitted = true;
  } else if (operation === 'create') {
    context.expectedRevision = null;
    context.assignmentId = null;
  } else {
    if (event) context.expectedRevision = event.beforeRevision;
    else if (operation === 'renew') context.expectedRevision = fingerprint.revision;
    if (['comment', 'question_read', 'question_resolve', 'author_acceptance'].includes(operation) &&
        details && has(details, 'requestAssignmentId')) {
      context.assignmentId = details.requestAssignmentId;
    } else if (details && has(details, 'assignmentBefore')) context.assignmentId = details.assignmentBefore;
    else if (operation === 'renew' && result?.assignmentId !== undefined) context.assignmentId = result.assignmentId;
    if (Number.isSafeInteger(details?.assignmentGenerationBefore)) {
      context.assignmentGeneration = details.assignmentGenerationBefore;
    } else if (Number.isSafeInteger(details?.previousAssignment?.generation)) {
      context.assignmentGeneration = details.previousAssignment.generation;
    } else if (Number.isSafeInteger(result?.assignmentGeneration)) {
      if (operation === 'claim') context.assignmentGeneration =
        result.assignmentGeneration - (result.continued === true ? 0 : 1);
      else if (operation === 'renew') context.assignmentGeneration = result.assignmentGeneration;
    }
  }
  // Null is an explicitly recorded omission; an absent old field remains unknown.
  const generationOmitted = reviewGenerationOmitted || (
    ['comment', 'question_read', 'question_resolve', 'author_acceptance'].includes(operation) && details &&
    has(details, 'assignmentGenerationBefore') && details.assignmentGenerationBefore === null);
  return { fingerprint, event, context, receipt: evidence.receipt,
    committed: evidence.committed !== null, store, generationOmitted };
}

/** Match only finite historical defaults against the existing Store digest. */
export function matchTaskReplay(history, operation, targetId, inputs, context,
  { allowOmittedGeneration = false, allowUnfencedAssignment = false,
    conflictCode = 'REQUEST_ID_CONFLICT', checkCommitted = true, onReplayMatch } = {}) {
  const fingerprint = history.fingerprint;
  if (fingerprint.operation !== operation ||
      (operation !== 'create' && fingerprint.target.id !== targetId)) {
    fail(conflictCode, 'The request ID is already bound to another operation or target.');
  }
  const contexts = [context];
  if (allowOmittedGeneration && has(context, 'assignmentGeneration')) {
    const withoutGeneration = { ...context };
    delete withoutGeneration.assignmentGeneration;
    contexts.push(withoutGeneration);
  }
  if (allowUnfencedAssignment) {
    for (const candidate of [...contexts]) {
      if (candidate.assignmentId != null) contexts.push({ ...candidate, assignmentId: null });
    }
  }
  for (const originalContext of contexts) {
    for (const input of inputs) {
      const request = {
        projectId: fingerprint.projectId, operation, targetId,
        actor: { sessionUuid: originalContext.actor.sessionUuid.toLowerCase(),
          name: originalContext.actor.name, role: originalContext.actor.role ?? null },
        expectedRevision: originalContext.expectedRevision ?? null,
        assignmentId: originalContext.assignmentId ?? null,
        ...(has(originalContext, 'assignmentGeneration')
          ? { assignmentGeneration: originalContext.assignmentGeneration } : {}),
        ...(operation === 'renew' && originalContext.expectedRenewalNumber !== undefined
          ? { expectedRenewalNumber: originalContext.expectedRenewalNumber } : {}),
        input,
      };
      const owner = captureProjectOwnerRequest({ request, requestId: originalContext.requestId,
        expectedPolicyRevision: originalContext.expectedPolicyRevision, proof: originalContext.ownerProof,
        publicInput: originalContext.ownerPublicInput });
      const digest = createHash('sha256').update(canonicalJson(owner?.canonicalRequest ?? request)).digest('hex');
      if (digest !== fingerprint.digest) continue;
      if (checkCommitted) onReplayMatch?.({
        fingerprint, receipt: history.receipt, committed: history.committed,
      });
      if (checkCommitted && history.committed) {
        // The Store retains its ALREADY_COMMITTED envelope and display revision.
        history.store.getRequest(fingerprint.requestId, { expectedDigest: digest });
        fail('ALREADY_COMMITTED', 'This request already committed.', {
          effect: 'committed', committed: fingerprint, replayed: false,
        });
      }
      return { input, context: originalContext };
    }
  }
  if (operation !== 'create' && context.assignmentGeneration === undefined &&
      history.context.assignmentGeneration === undefined && !history.generationOmitted) {
    unavailableReplay(history, 'assignment generation');
  }
  fail(conflictCode, 'The request ID is already bound to different original operands.');
}

export function requireReplayOperands(history, field) {
  unavailableReplay(history, field);
}

function originalReplayObservation(event) {
  const retained = event?.details?.observation;
  if (!retained || typeof retained !== 'object' || Array.isArray(retained)) return undefined;
  const observation = {};
  for (const field of ['runId', 'state', 'runnerState', 'receiptRef', 'observedAt', 'observationRef']) {
    if (has(retained, field) && typeof retained[field] === 'string') observation[field] = retained[field];
  }
  return Object.keys(observation).length ? observation : undefined;
}

/** Compare only immutable owner evidence, without fresh authorization or time. */
function matchReplayOwnerContext(history, context) {
  const details = history.event?.details;
  const recorded = details !== null && typeof details === 'object' && has(details, 'projectOwner');
  const supplied = context.ownerProof !== undefined;
  const conflict = () => fail('REQUEST_ID_CONFLICT',
    'The request ID is already bound to different original owner proof or policy revision.');
  if (!recorded) {
    if (supplied) conflict();
    // M03 leaves canonical identity unchanged without a proof, even if a lone
    // policy fence was supplied. Never invent owner metadata for legacy replay.
    return;
  }
  const original = details.projectOwner;
  if (!original || typeof original !== 'object' || Array.isArray(original) ||
      !has(original, 'proofDigest') || typeof original.proofDigest !== 'string' ||
      original.proofDigest.length !== 64 || !/^[0-9a-f]{64}$/.test(original.proofDigest) ||
      !has(original, 'policyRevision') ||
      !(original.policyRevision === null || (Number.isSafeInteger(original.policyRevision) && original.policyRevision > 0))) {
    unavailableReplay(history, 'owner proof and policy revision');
  }
  if (!supplied || !has(context, 'expectedPolicyRevision') ||
      context.expectedPolicyRevision !== original.policyRevision) conflict();
  const suppliedDigest = createHash('sha256')
    .update(canonicalJson(context.ownerProof, { maxBytes: INPUT_BYTES }), 'utf8').digest('hex');
  if (suppliedDigest !== original.proofDigest) conflict();
}

/** Resume has no public input body: compare every original caller operand.
 * The inspection was server-derived; return its actual short receipt rather
 * than inventing an input, observing today's runner or dispatching again.
 */
export function replayResumeTask(history, targetId, context, { onReplayMatch } = {}) {
  const { fingerprint, event, context: original } = history;
  const conflict = () => fail('REQUEST_ID_CONFLICT',
    'The request ID is already bound to different original operands.');
  if (fingerprint.operation !== 'resume' || fingerprint.target.id !== targetId ||
      fingerprint.requestId !== context.requestId) conflict();
  if (!event || !has(original, 'expectedRevision') || !has(original, 'assignmentId')) {
    unavailableReplay(history, 'resume fences');
  }
  const actor = { sessionUuid: context.actor.sessionUuid.toLowerCase(),
    name: context.actor.name, role: context.actor.role ?? null };
  if (!isDeepStrictEqual(actor, event.actor) ||
      context.expectedRevision !== original.expectedRevision ||
      context.assignmentId !== original.assignmentId) conflict();
  // Fresh resume requires an explicit generation. Older events that did not
  // retain it cannot prove a match, even if today's assignment happens to agree.
  if (!has(original, 'assignmentGeneration')) unavailableReplay(history, 'resume assignment generation');
  if (!has(context, 'assignmentGeneration') ||
      context.assignmentGeneration !== original.assignmentGeneration) conflict();
  matchReplayOwnerContext(history, context);
  if (context.ownerProof !== undefined) {
    // Capture projects owner resume to {}. This replay candidate is never
    // dispatched and cannot stand in for a fresh execution inspection.
    matchTaskReplay(history, 'resume', targetId, [{}], context, { checkCommitted: false });
  }
  // Every public operand and the full original actor matched. Only the original
  // event's retained presentation facts are exposed; no inspection is reconstructed.
  onReplayMatch?.({ fingerprint, receipt: history.receipt, committed: history.committed,
    observation: originalReplayObservation(event) });
  if (history.committed) {
    // Preserve the Store's authoritative expiry envelope and display revision.
    history.store.getRequest(fingerprint.requestId, { expectedDigest: fingerprint.digest });
    unavailableReplay(history, 'expired resume outcome');
  }
  return { result: history.receipt.result, replayed: true };
}

/** Match public wait operands against their immutable event scalars. The
 * original inspection and internal run body are server-derived, not new input.
 */
export function replayWaitTask(history, targetId, input, context, { onReplayMatch } = {}) {
  const { fingerprint, event, context: original } = history;
  const conflict = () => fail('REQUEST_ID_CONFLICT',
    'The request ID is already bound to different original operands.');
  if (fingerprint.operation !== 'wait' || fingerprint.target.id !== targetId ||
      fingerprint.requestId !== context.requestId) conflict();
  if (!event || !has(original, 'expectedRevision') || !has(original, 'assignmentId')) {
    unavailableReplay(history, 'wait fences');
  }
  const actor = { sessionUuid: context.actor.sessionUuid.toLowerCase(),
    name: context.actor.name, role: context.actor.role ?? null };
  if (!isDeepStrictEqual(actor, event.actor) ||
      context.expectedRevision !== original.expectedRevision ||
      context.assignmentId !== original.assignmentId) conflict();
  if (!has(original, 'assignmentGeneration')) unavailableReplay(history, 'wait assignment generation');
  if (!has(context, 'assignmentGeneration') ||
      context.assignmentGeneration !== original.assignmentGeneration) conflict();
  if (context.ownerProof !== undefined) {
    matchReplayOwnerContext(history, context);
    const publicInput = { runId: input.runId, next: input.next };
    for (const key of ['receiptRef', 'release']) {
      if (has(input, key)) publicInput[key] = input[key];
    }
    // Only the actual public operands define owner wait identity. The empty
    // execution candidate is never dispatched or treated as an inspection.
    matchTaskReplay(history, 'wait', targetId, [{}], {
      ...context, ownerPublicInput: Object.freeze(publicInput),
    }, { checkCommitted: false });
  } else {
    const details = event.details;
    if (typeof details.nextAction !== 'string' ||
        typeof details.requestRunReceiptRefPresent !== 'boolean' ||
        !has(details, 'requestRunReceiptRef') ||
        typeof details.requestReleasePresent !== 'boolean' || !has(details, 'requestRelease')) {
      unavailableReplay(history, 'wait public input');
    }
    if (input.runId !== details.runId || input.next !== details.nextAction) conflict();
    // An omitted receipt option preserves the original native field. A present
    // non-string value was never representable by this public caller.
    if (details.requestRunReceiptRefPresent && typeof details.requestRunReceiptRef !== 'string') conflict();
    if (has(input, 'receiptRef') && (!details.requestRunReceiptRefPresent ||
        input.receiptRef !== details.requestRunReceiptRef)) conflict();
    // Existing callers preserve native omission only when release is omitted.
    // Native false accepts the ordinary false default; explicit false cannot
    // match a native omission, and non-boolean native values cannot match.
    const releasePresent = has(input, 'release') || details.requestReleasePresent;
    if (releasePresent !== details.requestReleasePresent ||
        (releasePresent && Boolean(input.release) !== details.requestRelease)) conflict();
    matchReplayOwnerContext(history, context);
  }
  // Public operands matched the retained identity. Presentation uses only the
  // original event's facts and never reconstructs inspection/run input.
  onReplayMatch?.({ fingerprint, receipt: history.receipt, committed: history.committed,
    observation: originalReplayObservation(event) });
  if (history.committed) {
    history.store.getRequest(fingerprint.requestId, { expectedDigest: fingerprint.digest });
    unavailableReplay(history, 'expired wait outcome');
  }
  return { result: history.receipt.result, replayed: true };
}

/**
 * The existing CLI join algorithm shared by trusted CLI/MCP callers.
 * Fences are already parsed; project, actor, Store policy and deadline stay bound
 * by the outer caller. beforeDispatch is synchronous and may admit the actual
 * target's recovery envelope. No work is a read result, never a synthetic receipt.
 */
export function joinRole(store, profile, request, actor, { operationContext, beforeDispatch, outcomeContext, onReplayMatch } = {}) {
  const requestId = request.requestId;
  const ownerContext = {};
  for (const key of ['ownerProof', 'expectedPolicyRevision']) {
    if (has(request, key)) ownerContext[key] = request[key];
  }
  const joinInput = roleJoinClaimInput();
  const observedContext = (task, retained) => {
    // Recheck after selection to retain a request committed during the read.
    const previous = retained ?? readTaskReplay(store, requestId, profile.projectId);
    const original = previous?.legacy?.request ?? previous?.context;
    const expectedRevision = request.expectedRevision !== undefined
      ? request.expectedRevision : original ? original.expectedRevision : task?.revision;
    const context = { requestId, actor, ...ownerContext };
    if (expectedRevision !== undefined && expectedRevision !== null) context.expectedRevision = expectedRevision;
    if (request.assignmentId !== undefined) context.assignmentId = request.assignmentId;
    else if (original && has(original, 'assignmentId')) context.assignmentId = original.assignmentId;
    else if (!previous && task) context.assignmentId = task.assignment?.id ?? null;
    if (request.assignmentGeneration !== undefined) context.assignmentGeneration = request.assignmentGeneration;
    else if (original && has(original, 'assignmentGeneration')) context.assignmentGeneration = original.assignmentGeneration;
    else if (!previous && task && has(task, 'assignmentGeneration')) context.assignmentGeneration = task.assignmentGeneration;
    return { context, previous };
  };
  const dispatch = (operation, taskId, input, context, presentation) => {
    requireExecutionBudget(operationContext);
    beforeDispatch?.({ operation, taskId, context });
    const outcome = operation === 'takeover'
      ? store.takeoverTask(taskId, input, context, { includeOutcome: true, ...(outcomeContext ? { outcomeContext } : {}) })
      : store.claimTask(taskId, input, context, { includeOutcome: true, ...(outcomeContext ? { outcomeContext } : {}) });
    // Return the actual receipt before any formatting or further deadline check.
    return { outcome, presentation: outcome.directives ? { ...presentation, directives: outcome.directives } : presentation };
  };
  const replayJoin = (history, retainedContext) => {
    const context = retainedContext ?? observedContext(null, history).context;
    if (!history.legacy) {
      const { fingerprint, event } = history;
      const operation = fingerprint.operation;
      requireValue(operation === 'claim' || operation === 'takeover', 'REQUEST_ID_REUSED',
        'This request ID belongs to a different operation.');
      const input = operation === 'claim' ? joinInput : {
        reason: event?.details?.reason, nextAction: event?.details?.nextAction,
        selection: { kind: 'role-join-v1' },
      };
      if (operation === 'takeover' &&
          (typeof input.reason !== 'string' || typeof input.nextAction !== 'string')) {
        requireReplayOperands(history, 'role takeover input');
      }
      matchReplayOwnerContext(history, context);
      // First prove that the original operation carried the role-join marker.
      // Then compare this caller's actor and explicit fences with that intent.
      matchTaskReplay(history, operation, fingerprint.target.id, [input], {
        requestId, actor: event.actor, ...history.context, ...ownerContext,
      }, { allowOmittedGeneration: true, conflictCode: 'REQUEST_ID_REUSED', checkCommitted: false });
      const matched = matchTaskReplay(history, operation, fingerprint.target.id, [input], context,
        { allowOmittedGeneration: request.assignmentGeneration === undefined, onReplayMatch });
      return dispatch(operation, fingerprint.target.id, matched.input, matched.context, { kind: 'role-assignment' });
    }
    const previous = history.legacy;
    const input = previous.request.input;
    const claim = previous.operation === 'claim' && isDeepStrictEqual(input, joinInput);
    const takeover = previous.operation === 'takeover' && input !== null && typeof input === 'object'
      && !Array.isArray(input) && typeof input.reason === 'string' && input.reason.trim()
      && input.reason.length <= 10000 && typeof input.nextAction === 'string' && input.nextAction.trim()
      && input.nextAction.length <= 10000 && isDeepStrictEqual(input, {
        reason: input.reason, nextAction: input.nextAction, selection: { kind: 'role-join-v1' },
      });
    requireValue(claim || takeover, 'REQUEST_ID_REUSED',
      'This request ID belongs to a different operation or role selection input.');
    return dispatch(previous.operation, previous.request.targetId, claim ? joinInput : input,
      context, { kind: 'role-assignment' });
  };

  const previous = readTaskReplay(store, requestId, profile.projectId);
  if (previous) return replayJoin(previous);

  const profileRoleRegistry = profile.roles || [];
  const candidateRoleIds = profile.storage?.adapter === 'sqlite' && profileRoleRegistry.length > 1000
    ? undefined : profileRoleRegistry.map(role => role.id);
  const filters = { ...(actor ? { actor, includeExpired: true } : {}), continuationInput: joinInput,
    ...(profile.storage?.adapter === 'sqlite' ? { useEffectiveRoleIds: true } : {}) };
  let roleContext;
  try { roleContext = store.getRoleContext(candidateRoleIds, filters); }
  catch (error) {
    if (profileRoleRegistry.length !== 0 || error.code !== 'NOT_INITIALIZED') throw error;
    fail('ROLE_NOT_CONFIGURED', 'No role registry is configured for this project.');
  }
  // A known-empty durable catalogue is authoritative, not a profile fallback.
  const roleRegistry = roleContext.rolePolicy?.header != null
    ? roleContext.rolePolicy.roles : profileRoleRegistry;
  requireValue(roleRegistry.length > 0, 'ROLE_NOT_CONFIGURED',
    'No role registry is configured for this project.');
  const recommendation = recommendRoleTask(roleContext.tasks, roleRegistry, {
    now: Date.parse(roleContext.observedAt), ...(actor ? { actor } : {}),
    candidates: roleContext.candidates, continuationAdmission: roleContext.continuationAdmission,
  });
  if (!recommendation) return { value: {
    ok: true, kind: 'role-next', configured: true,
    task: null, observedAt: roleContext.observedAt, requestId,
    requestRecorded: false, reason: 'No role has eligible work under the current coverage, resource and assignment policy.',
    next: 'Use role list to inspect coverage. Unknown sources do not imply vacancy.',
  } };

  const task = recommendation.task;
  const operation = recommendation.action === 'takeover' ? 'takeover' : 'claim';
  const selected = observedContext(task);
  if (selected.previous) return replayJoin(selected.previous, selected.context);
  const context = selected.context;
  if (context.assignmentId === undefined && task.assignment) context.assignmentId = task.assignment.id;
  const selectedDefinition = roleRegistry.find(role => role.id === recommendation.roleId);
  const selection = { roleId: recommendation.roleId, criticality: selectedDefinition?.criticality ?? null,
    scope: selectedDefinition?.scope ?? null, action: recommendation.action, reason: recommendation.reason };
  const input = operation === 'takeover' ? {
    reason: recommendation.reason,
    nextAction: typeof task.nextAction === 'string' && task.nextAction.trim() ? task.nextAction
      : 'Inspect the existing task and reconcile any retained operation before continuing.',
    selection: { kind: 'role-join-v1' },
  } : joinInput;
  return dispatch(operation, task.id, input, context, { kind: 'role-assignment', selection });
}
