import { createHash } from 'node:crypto';
import { canonicalJson } from './canonical-json.mjs';
import { requireValue } from './errors.mjs';
import { assertRolePolicyRevision, normalizeRolePolicyHeader } from './role-policy.mjs';
import { normalizeProjectOwnerState, verifyProjectOwnerBootstrapProof, verifyProjectOwnerGrantProof } from './project-owner.mjs';
import { captureProjectOwnerRequest, authorizeProjectOwnerRequest } from './project-owner-store.mjs';

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const canonical = value => canonicalJson(value, { maxBytes: 64 * 1024 });
const snapshot = value => JSON.parse(canonical(value));
const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function freeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function fields(value, names, label) {
  requireValue(record(value) && Object.keys(value).length === names.length &&
    names.every(name => Object.hasOwn(value, name)),
  'PROJECT_OWNER_INPUT_INVALID', label + ' must contain exactly the documented fields.');
}

function same(actual, expected) {
  requireValue(canonical(actual) === canonical(expected), 'PROJECT_OWNER_PROOF_MISMATCH',
    'The owner operation must retain its exact original request.');
}

function commandOf(input) {
  fields(input, ['projectOwner'], 'An exclusive owner-policy input');
  const command = input.projectOwner;
  requireValue(record(command) && ['bootstrap', 'grant', 'revoke'].includes(command.action),
    'PROJECT_OWNER_INPUT_INVALID', 'Use an explicit bootstrap, grant or revoke owner operation.');
  fields(command, command.action === 'bootstrap' ? ['action']
    : command.action === 'grant' ? ['action', 'grantProof']
      : ['action', 'grantId', 'expectedGrantRevision'], 'The owner-policy operation');
  if (command.action === 'grant') {
    requireValue(record(command.grantProof), 'PROJECT_OWNER_INPUT_INVALID', 'A grant requires its detached owner proof.');
  }
  if (command.action === 'revoke') {
    requireValue(typeof command.grantId === 'string' && command.grantId.length > 0 &&
      command.grantId.length <= 200 && command.grantId === command.grantId.trim() &&
      !/[\u0000-\u001f\u007f]/.test(command.grantId) &&
      Number.isSafeInteger(command.expectedGrantRevision) && command.expectedGrantRevision > 0,
    'PROJECT_OWNER_INPUT_INVALID', 'Revocation requires a normalized grant ID and its observed positive revision.');
  }
  return command;
}

function normalizedActor(actor) {
  fields(actor, ['sessionUuid', 'name', 'role'], 'The original bound Store actor');
  const text = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 200;
  requireValue(typeof actor.sessionUuid === 'string' && UUID.test(actor.sessionUuid) &&
    text(actor.name) && (actor.role === null || text(actor.role)),
  'PROJECT_OWNER_INPUT_INVALID', 'Keep the original normalized Store actor.');
}

/**
 * Existing Store.updateRolePolicy input: {projectOwner:{action,...}}.
 * Proof comes from context.ownerProof; selected project and actor are Store-bound.
 * Capture is before permanent replay and contains no clock/authority decision.
 */
export function captureProjectOwnerPolicyRequest({
  projectId, input, actor, requestId, expectedPolicyRevision, proof,
} = {}) {
  const original = snapshot({ projectId, operation: 'role_policy_update', actor,
    expectedPolicyRevision, input });
  normalizedActor(original.actor);
  requireValue(typeof projectId === 'string' && projectId.trim().length > 0 && projectId.length <= 200 &&
    typeof requestId === 'string' && requestId.trim().length > 0 && requestId.length <= 200 &&
    (expectedPolicyRevision === null || (Number.isSafeInteger(expectedPolicyRevision) && expectedPolicyRevision > 0)),
  'PROJECT_OWNER_INPUT_INVALID', 'Keep the selected project, request ID and original observed policy revision.');
  const command = commandOf(original.input);
  requireValue(proof !== undefined, 'NOT_AUTHORIZED', 'An owner-policy operation requires signed owner evidence.');
  if (command.action !== 'bootstrap') {
    const authorizationCapture = captureProjectOwnerRequest({
      request: original, requestId, expectedPolicyRevision, proof,
    });
    return freeze({ action: command.action, requestId,
      canonicalRequest: authorizationCapture.canonicalRequest, authorizationCapture, bootstrapProof: null });
  }
  const bootstrapProof = snapshot(proof);
  fields(bootstrapProof, ['payload', 'signature'], 'A detached bootstrap proof');
  requireValue(record(bootstrapProof.payload) && bootstrapProof.payload.kind === 'bootstrap' &&
    typeof bootstrapProof.payload.ownerId === 'string',
  'PROJECT_OWNER_PROOF_MISMATCH', 'Bootstrap requires the original proof of possession.');
  return freeze({ action: 'bootstrap', requestId,
    canonicalRequest: { ...original, projectOwner: { proofDigest: digest(bootstrapProof),
      expectedPolicyRevision, ownerId: bootstrapProof.payload.ownerId,
      ownerBindingRevision: 1, grantId: null } },
    authorizationCapture: null, bootstrapProof });
}

/**
 * Called only after replay misses. header is the current M01 authority snapshot.
 * trustedBootstrap is supplied by the selected trusted M12 setup context:
 * {projectId,ownerId,publicKey,registrarActorId}; never CLI/MCP operands or a flag.
 * The result uses the existing commitRolePolicy delta, policy CAS and deadline.
 * No grant is activated and no registration/revocation is written here.
 */
export function planProjectOwnerPolicyUpdate({ capture, header, trustedBootstrap, nowMs } = {}) {
  fields(capture, ['action', 'requestId', 'canonicalRequest', 'authorizationCapture', 'bootstrapProof'],
    'A captured owner-policy request');
  const request = snapshot(capture.canonicalRequest);
  fields(request, ['projectId', 'operation', 'actor', 'expectedPolicyRevision', 'input', 'projectOwner'],
    'The canonical owner-policy request');
  normalizedActor(request.actor);
  requireValue(request.operation === 'role_policy_update', 'PROJECT_OWNER_PROOF_MISMATCH',
    'Owner policy uses the existing role-policy write.');
  const command = commandOf(request.input);
  requireValue(command.action === capture.action, 'PROJECT_OWNER_PROOF_MISMATCH',
    'The owner operation changed after capture.');
  const current = assertRolePolicyRevision(header, request.expectedPolicyRevision,
    { projectId: request.projectId });
  const revision = (current?.revision ?? 0) + 1;
  requireValue(Number.isSafeInteger(revision) && revision > 0, 'REVISION_EXHAUSTED',
    'The policy revision exceeded the safe range.');
  let state = current?.projectOwner ?? null, audit, validUntilMs;
  if (command.action === 'bootstrap') {
    requireValue(capture.authorizationCapture === null, 'PROJECT_OWNER_PROOF_MISMATCH',
      'Bootstrap cannot substitute an existing execution grant.');
    const recaptured = captureProjectOwnerPolicyRequest({ ...request, requestId: capture.requestId,
      proof: capture.bootstrapProof });
    same(recaptured.canonicalRequest, request);
    requireValue(state === null, 'PROJECT_OWNER_ALREADY_CONFIGURED',
      'A configured or revoked owner cannot be replaced by bootstrap.');
    requireValue(record(trustedBootstrap), 'PROJECT_OWNER_BOOTSTRAP_NOT_CONFIGURED',
      'The selected installation has no trusted owner setup context.');
    fields(trustedBootstrap, ['projectId', 'ownerId', 'publicKey', 'registrarActorId'],
      'The trusted setup context');
    requireValue(trustedBootstrap.projectId === request.projectId &&
      trustedBootstrap.registrarActorId === request.actor.sessionUuid,
    'NOT_AUTHORIZED', 'The selected trusted setup must authorize this actual registrar.');
    const verified = verifyProjectOwnerBootstrapProof({
      publicKey: trustedBootstrap.publicKey, proof: capture.bootstrapProof, nowMs,
      expected: { projectId: request.projectId, ownerId: trustedBootstrap.ownerId,
        registrarActorId: request.actor.sessionUuid, requestId: capture.requestId,
        expectedPolicyRevision: request.expectedPolicyRevision },
    });
    state = { version: 1, binding: { projectId: request.projectId, ownerId: verified.ownerId,
      publicKey: verified.publicKey, revision: 1, status: 'active' }, grants: [] };
    audit = { authorityKind: 'project_owner_bootstrap', ownerId: verified.ownerId,
      ownerBindingRevision: 1, executorId: request.actor.sessionUuid,
      policyRevision: request.expectedPolicyRevision, proofDigest: digest(capture.bootstrapProof) };
    validUntilMs = verified.validUntilMs;
  } else {
    requireValue(capture.bootstrapProof === null && record(capture.authorizationCapture),
      'PROJECT_OWNER_PROOF_MISMATCH', 'An owner change requires its captured execution intent.');
    const authorizationCapture = capture.authorizationCapture;
    same(authorizationCapture.canonicalRequest, request);
    requireValue(authorizationCapture.intent?.requestId === capture.requestId,
      'PROJECT_OWNER_PROOF_MISMATCH', 'Keep the original execution request ID.');
    requireValue(state !== null, 'PROJECT_OWNER_NOT_CONFIGURED', 'The selected project has no registered owner.');
    const authorization = authorizeProjectOwnerRequest({
      capture: authorizationCapture, ownerBinding: state.binding,
      storedGrant: state.grants.find(grant => grant.grantId === authorizationCapture.grantId),
      policyHeader: current, nowMs,
    });
    audit = { ...authorization.audit };
    validUntilMs = authorization.validUntilMs;
    if (command.action === 'grant') {
      const definition = verifyProjectOwnerGrantProof({
        ownerBinding: state.binding, proof: command.grantProof, nowMs,
      });
      requireValue(!state.grants.some(grant => grant.grantId === definition.grantId),
        'PROJECT_OWNER_GRANT_EXISTS', 'An existing or revoked grant ID cannot be registered again.');
      const grant = { projectId: request.projectId, grantId: definition.grantId,
        revision: 1, status: 'active', proof: snapshot(command.grantProof) };
      state = { ...state, grants: [...state.grants, grant] };
      audit.targetGrantId = grant.grantId;
      audit.targetGrantRevision = grant.revision;
      validUntilMs = Math.min(validUntilMs, definition.validUntilMs);
    } else {
      const grant = state.grants.find(value => value.grantId === command.grantId);
      requireValue(grant !== undefined, 'PROJECT_OWNER_GRANT_NOT_FOUND', 'The registered grant was not found.');
      requireValue(grant.revision === command.expectedGrantRevision, 'PROJECT_OWNER_GRANT_REVISION_CONFLICT',
        'The grant changed since it was observed.',
        { expectedGrantRevision: command.expectedGrantRevision, actualGrantRevision: grant.revision });
      requireValue(grant.status === 'active', 'PROJECT_OWNER_GRANT_INACTIVE', 'The grant is already revoked.');
      const nextRevision = grant.revision + 1;
      requireValue(Number.isSafeInteger(nextRevision), 'REVISION_EXHAUSTED',
        'The grant revision exceeded the safe range.');
      const revoked = { ...grant, revision: nextRevision, status: 'revoked' };
      state = { ...state, grants: state.grants.map(value => value.grantId === grant.grantId ? revoked : value) };
      audit.targetGrantId = revoked.grantId;
      audit.targetGrantRevision = revoked.revision;
    }
  }
  // Every owner change advances the same policy fence. A new grant's enumerated
  // execution intents must observe this resulting revision (or a later one).
  state = normalizeProjectOwnerState(state, { projectId: request.projectId });
  const nextHeader = normalizeRolePolicyHeader({
    revision, roleCount: current?.roleCount ?? 0,
    coordinatorSessionUuids: current?.coordinatorSessionUuids ?? [],
    preparationClaimRoleIds: current?.preparationClaimRoleIds ?? [], projectOwner: state,
  }, { projectId: request.projectId });
  return freeze({ header: nextHeader, upsert: [], remove: [], removedRoleIds: [],
    affectedRoleIds: [], audit: { ...audit, ownerOperation: command.action }, validUntilMs });
}
