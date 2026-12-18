import { createHash } from 'node:crypto';
import { canonicalJson } from './canonical-json.mjs';
import { requireValue } from './errors.mjs';
import { assertRolePolicyRevision } from './role-policy.mjs';
import { verifyProjectOwnerIntent, verifyProjectOwnerDelegatedIntent } from './project-owner.mjs';

const MAX_BYTES = 64 * 1024;
const administrativeAuthorizations = new WeakSet();
const administrativeHookContexts = new WeakMap();
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const canonical = value => canonicalJson(value, { maxBytes: MAX_BYTES });
const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
const snapshot = value => JSON.parse(canonical(value));

function freeze(value) {
  if (record(value) || Array.isArray(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function fields(value, names, label) {
  requireValue(record(value) && Object.keys(value).length === names.length &&
    names.every(name => Object.hasOwn(value, name)),
  'PROJECT_OWNER_INPUT_INVALID', label + ' must contain the documented fields.');
}

function policyRevision(value) {
  requireValue(value === null || (Number.isSafeInteger(value) && value > 0),
    'ROLE_POLICY_REVISION_REQUIRED', 'Owner authorization requires the original observed policy revision.');
}

function intentFor(request, requestId, expectedPolicyRevision) {
  requireValue(record(request) && ['projectId', 'operation', 'actor'].every(key => Object.hasOwn(request, key)) &&
    !Object.hasOwn(request, 'projectOwner'),
  'PROJECT_OWNER_INPUT_INVALID', 'Use the original Store request before owner evidence is attached.');
  policyRevision(expectedPolicyRevision);
  if (Object.hasOwn(request, 'expectedPolicyRevision')) {
    requireValue(request.expectedPolicyRevision === expectedPolicyRevision,
      'PROJECT_OWNER_PROOF_MISMATCH', 'The policy request and signed intent must use the same observed revision.');
  }
  const { projectId, operation, actor, expectedPolicyRevision: ignored, ...operands } = request;
  return snapshot({ projectId, actor, requestId, operation, expectedPolicyRevision, operands });
}

const LAUNCH_FIELDS = [
  'projectId', 'taskId', 'attemptId', 'resourceId', 'taskRevision',
  'assignmentId', 'initiatingSessionId', 'shiftVersion', 'commandRef', 'commandDigest',
];

function closedFields(value, required, optional, label) {
  requireValue(record(value) && required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key)),
  'PROJECT_OWNER_INPUT_INVALID', label + ' must contain only its documented fields.');
}

function nonblank(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function waitPublicInput(value) {
  closedFields(value, ['runId', 'next'], ['receiptRef', 'release'], 'Owner wait input');
  requireValue(typeof value.runId === 'string' &&
    /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$(?![\s\S])/.test(value.runId) &&
    nonblank(value.next) &&
    (!Object.hasOwn(value, 'receiptRef') || nonblank(value.receiptRef)) &&
    (!Object.hasOwn(value, 'release') || typeof value.release === 'boolean'),
  'PROJECT_OWNER_INPUT_INVALID', 'Owner wait input must preserve the original public scalars.');
  return snapshot(value);
}

// Only the public semantic request contributes to these three owner identities.
// Full execution evidence is separately frozen and remains subject to Store hooks.
function semanticRequest(request, publicInput) {
  if (request?.operation === 'wait') {
    return { ...request, input: waitPublicInput(publicInput) };
  }
  requireValue(publicInput === undefined, 'PROJECT_OWNER_INPUT_INVALID',
    'Only owner wait accepts a separate original public input.');
  if (request?.operation === 'resume') return { ...request, input: {} };
  if (request?.operation !== 'launch') return request;
  const reservation = request.input?.reservation;
  requireValue(record(reservation) && LAUNCH_FIELDS.every(key => Object.hasOwn(reservation, key)),
    'PROJECT_OWNER_INPUT_INVALID', 'Owner launch needs the ten stable reservation fields.');
  return { ...request, input: {
    reservation: Object.fromEntries(LAUNCH_FIELDS.map(key => [key, reservation[key]])),
  } };
}

function binding(condition, message) {
  requireValue(condition, 'PROJECT_OWNER_PROOF_MISMATCH', message);
}

// Fresh execution binding only: capture and retained-request lookup do not call
// this function. These checks do not replace full verifyLaunch/verifyInspection.
function bindExecution(request, input) {
  const data = request.input;
  if (request.operation === 'launch') {
    fields(data, ['reservation'], 'Owner launch execution input');
    const reservation = data.reservation;
    requireValue(record(reservation) &&
      LAUNCH_FIELDS.filter(key => key !== 'taskRevision').every(key => nonblank(reservation[key])) &&
      Number.isSafeInteger(reservation.taskRevision) && reservation.taskRevision > 0 &&
      /^[a-f0-9]{64}$/.test(reservation.commandDigest) &&
      Buffer.byteLength(reservation.shiftVersion, 'utf8') <= 128,
    'PROJECT_OWNER_INPUT_INVALID', 'Owner launch must retain valid stable reservation fields.');
    binding(reservation.projectId === request.projectId && reservation.taskId === request.targetId &&
      reservation.taskRevision === request.expectedRevision &&
      reservation.assignmentId === request.assignmentId &&
      reservation.initiatingSessionId === request.actor?.sessionUuid,
    'The launch reservation must bind the original project, task and executor fences.');
    return;
  }
  if (request.operation === 'resume') {
    fields(data, ['inspection'], 'Owner resume execution input');
    requireValue(record(data.inspection), 'PROJECT_OWNER_INPUT_INVALID',
      'Owner resume requires the full inspection for the existing provenance check.');
    return;
  }
  if (request.operation !== 'wait') return;
  closedFields(data, ['run', 'nextAction', 'inspection'], ['release'], 'Owner wait execution input');
  closedFields(data.run, ['runId', 'receiptRef'],
    ['attemptId', 'resourceId', 'instance', 'shiftVersion'], 'Owner wait execution run');
  requireValue(record(data.inspection) && nonblank(data.run.receiptRef) &&
    ['attemptId', 'resourceId', 'shiftVersion'].every(key =>
      !Object.hasOwn(data.run, key) || nonblank(data.run[key])) &&
    (!Object.hasOwn(data.run, 'instance') || record(data.run.instance)) &&
    (!Object.hasOwn(data, 'release') || typeof data.release === 'boolean'),
  'PROJECT_OWNER_INPUT_INVALID', 'Owner wait requires its complete inspection and bounded run projection.');
  binding(data.run.runId === input.runId && data.nextAction === input.next &&
    (data.release === true) === (input.release === true),
  'Wait execution must preserve the original public selector, next action and release value.');
  if (Object.hasOwn(input, 'receiptRef')) {
    binding(data.run.receiptRef === input.receiptRef && data.inspection.receiptRef === input.receiptRef,
      'The supplied wait receipt reference must match the inspected operation.');
  }
  for (const key of Object.keys(data.run)) {
    binding(Object.hasOwn(data.inspection, key) &&
      canonical(data.run[key]) === canonical(data.inspection[key]),
    'Every retained wait run field must match the full inspection.');
  }
}

function grantLookupId(proof) {
  fields(proof, ['payload', 'signature'], 'A detached owner proof');
  requireValue(record(proof.payload) && ['intent', 'grant', 'delegated-intent'].includes(proof.payload.kind),
    'PROJECT_OWNER_PROOF_MISMATCH', 'Existing Store writes require an owner intent or a registered grant.');
  if (proof.payload.kind === 'intent') return null;
  const value = proof.payload.grantId;
  requireValue(typeof value === 'string' && value.length > 0 && value.length <= 200 &&
    value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value),
  'PROJECT_OWNER_INPUT_INVALID', 'Use a bounded grant identifier for the trusted snapshot lookup.');
  return value;
}

/**
 * Capture the semantic request and exact execution snapshot before hooks or a
 * receipt lookup. Derived observations are not signed public operands.
 * This does not verify a signature, inspect a clock, activate a grant or grant
 * permission. An absent proof returns null, leaving legacy request identity alone.
 * The caller uses canonicalRequest for its existing receipt digest, then checks
 * committed replay before calling authorizeProjectOwnerRequest. Capture binds
 * claimed owner metadata into the request digest; native retention does not keep
 * that canonical body. Durable attribution depends on the native receipt/event
 * projection. Only fresh verification below turns signed claims into authority.
 */
export function captureProjectOwnerRequest({ request, requestId, expectedPolicyRevision, proof, publicInput } = {}) {
  if (proof === undefined) return null;
  const original = snapshot(request);
  const signed = snapshot(proof);
  const semantic = semanticRequest(original, publicInput);
  const intent = intentFor(semantic, requestId, expectedPolicyRevision);
  const proofDigest = digest(signed);
  const grantId = grantLookupId(signed);
  return freeze({
    canonicalRequest: { ...semantic, projectOwner: {
      proofDigest, expectedPolicyRevision, ownerId: signed.payload.ownerId,
      ownerBindingRevision: signed.payload.ownerBindingRevision, grantId,
    } },
    executionRequest: original,
    intent, proof: signed, proofDigest, grantId,
  });
}

/**
 * Called only after historical replay misses. ownerBinding, storedGrant and
 * policyHeader are trusted current records from the same authority view; they
 * are never accepted as caller-supplied proof metadata. nowMs is the Store clock.
 * The Store executes the returned immutable executionInput, retains its complete
 * provenance checks, and fences these observations in its existing writer.
 * Semantic verification alone does not authenticate an unsigned observation.
 */
export function authorizeProjectOwnerRequest({ capture, ownerBinding, storedGrant, policyHeader, nowMs } = {}) {
  if (capture === null || capture === undefined) return null;
  fields(capture, ['canonicalRequest', 'executionRequest', 'intent', 'proof', 'proofDigest', 'grantId'], 'A captured owner request');
  const request = snapshot(capture.canonicalRequest);
  const executionRequest = snapshot(capture.executionRequest);
  const intent = snapshot(capture.intent);
  const proof = snapshot(capture.proof);
  const proofDigest = digest(proof);
  requireValue(proofDigest === capture.proofDigest && grantLookupId(proof) === capture.grantId,
    'PROJECT_OWNER_PROOF_MISMATCH', 'The captured proof or lookup identity changed.');
  fields(request.projectOwner, ['proofDigest', 'expectedPolicyRevision', 'ownerId', 'ownerBindingRevision', 'grantId'],
    'Owner request evidence');
  requireValue(request.projectOwner.proofDigest === proofDigest &&
    request.projectOwner.expectedPolicyRevision === intent.expectedPolicyRevision &&
    request.projectOwner.ownerId === proof.payload.ownerId &&
    request.projectOwner.ownerBindingRevision === proof.payload.ownerBindingRevision &&
    request.projectOwner.grantId === capture.grantId,
  'PROJECT_OWNER_PROOF_MISMATCH', 'Canonical request evidence must bind the original proof and revision.');
  const { projectOwner: evidence, ...original } = request;
  const semantic = semanticRequest(executionRequest,
    executionRequest?.operation === 'wait' ? intent.operands?.input : undefined);
  requireValue(canonical(semantic) === canonical(original),
    'PROJECT_OWNER_PROOF_MISMATCH', 'Execution must preserve the captured semantic Store request.');
  const expectedIntent = intentFor(original, intent.requestId, intent.expectedPolicyRevision);
  requireValue(canonical(expectedIntent) === canonical(intent),
    'PROJECT_OWNER_PROOF_MISMATCH', 'The captured intent must describe the exact canonical Store request.');
  assertRolePolicyRevision(policyHeader, intent.expectedPolicyRevision, { projectId: intent.projectId });
  const verified = proof.payload.kind === 'intent'
    ? verifyProjectOwnerIntent({ ownerBinding, proof, intent, nowMs })
    : verifyProjectOwnerDelegatedIntent({ ownerBinding, proof, storedGrant, intent, nowMs });
  bindExecution(executionRequest, verified.intent.operands.input);
  const audit = {
    authorityKind: verified.authorityKind,
    ownerId: verified.ownerId,
    ownerBindingRevision: verified.ownerBindingRevision,
    executorId: verified.intent.actor.sessionUuid,
    policyRevision: verified.intent.expectedPolicyRevision,
    proofDigest,
    intentDigest: digest(verified.intent),
    ...(verified.authorityKind === 'project_owner_delegation'
      ? { grantId: verified.grantId, grantRevision: verified.grantRevision } : {}),
  };
  const authorization = freeze({
    authorityKind: verified.authorityKind,
    intent: verified.intent,
    executionInput: executionRequest.input,
    validUntilMs: verified.validUntilMs,
    audit,
  });
  if (verified.mode === 'administrative') administrativeAuthorizations.add(authorization);
  return authorization;
}

/**
 * Internal Store-to-caller seam. The Store supplies a freshly verified authority
 * from its current view, never an input flag. Clones/JSON lose the closed binding.
 * A release's existing nested reassign check uses the same exact signed request.
 */
export function bindProjectOwnerAdministrativeContext(argument, authorization) {
  if (!administrativeAuthorizations.has(authorization) || argument.action !== 'reassign') return false;
  const intent = authorization.intent;
  if (!['reassign', 'release'].includes(intent.operation) ||
      argument.projectId !== intent.projectId ||
      canonical(argument.actor) !== canonical(intent.actor) ||
      canonical(argument.input) !== canonical(authorization.executionInput) ||
      argument.task?.id !== intent.operands.targetId ||
      argument.task?.revision !== intent.operands.expectedRevision) return false;
  administrativeHookContexts.set(argument, administrativeContextIdentity(argument));
  return true;
}

function administrativeContextIdentity(argument) {
  // Full task bodies can exceed the signed-input budget. Bind only the exact
  // request fields used by this predicate; Store retains all other domain checks.
  return canonical({ action: argument.action, projectId: argument.projectId,
    actor: argument.actor, targetId: argument.task?.id,
    expectedRevision: argument.task?.revision, input: argument.input });
}

/** The hook cannot retain authority after returning to the Store. */
export function clearProjectOwnerAdministrativeContext(argument) {
  administrativeHookContexts.delete(argument);
}

/** Used only by the standard public predicate; a custom false remains a veto. */
export function hasProjectOwnerAdministrativeContext(argument) {
  const captured = administrativeHookContexts.get(argument);
  return captured !== undefined && administrativeContextIdentity(argument) === captured;
}

/** Preserve every existing lease guard; an owner proof can only shorten it. */
export function projectOwnerCommitDeadline({ authorization, currentValidUntilMs } = {}) {
  if (authorization === null || authorization === undefined) return currentValidUntilMs;
  requireValue(Number.isSafeInteger(authorization.validUntilMs) && authorization.validUntilMs > 0 &&
    (currentValidUntilMs === undefined || (Number.isSafeInteger(currentValidUntilMs) && currentValidUntilMs >= 0)),
  'PROJECT_OWNER_INPUT_INVALID', 'Commit deadlines must preserve the original finite observations.');
  return currentValidUntilMs === undefined ? authorization.validUntilMs
    : Math.min(authorization.validUntilMs, currentValidUntilMs);
}
