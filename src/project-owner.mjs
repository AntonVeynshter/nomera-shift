import { createPublicKey, verify } from 'node:crypto';
import { canonicalJson } from './canonical-json.mjs';
import { fail, requireValue } from './errors.mjs';

export const PROJECT_OWNER_SIGNATURE_DOMAIN = 'shift.project-owner';
export const PROJECT_OWNER_SIGNATURE_VERSION = 1;
export const PROJECT_OWNER_STATE_MAX_BYTES = 64 * 1024;

const MAX_PROOF_BYTES = PROJECT_OWNER_STATE_MAX_BYTES;
const MAX_GRANT_OPERATIONS = 32;
const ADMINISTRATIVE_OPERATIONS = new Set([
  'create', 'edit', 'cancel', 'reopen', 'reassign', 'release', 'role_policy_update',
]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TAG_FIELDS = ['domain', 'version', 'kind', 'notBeforeMs', 'expiresAtMs'];
const INTENT_FIELDS = ['projectId', 'actor', 'requestId', 'operation', 'expectedPolicyRevision', 'operands'];

/*
 * This module verifies signatures; it does not register an owner or grant.
 * ownerBinding and storedGrant must come from the current transaction-bound
 * authority, actor from the trusted bound caller under the existing provenance
 * contract, and nowMs from the host clock. A UUID/name or signed grant is not a
 * cryptographic login. Owner bootstrap still requires an external trusted
 * registrar to authenticate the person/key association. No function accepts a
 * private key.
 *
 * The Store must check retained committed-request evidence BEFORE fresh authorization,
 * then CAS the owner binding, grant state and policy revision in its existing
 * single writer, including validUntilMs at commit. This module has no ledger,
 * lease, capacity, persistence, registrar permission or acceptance override.
 * Execute the frozen full input bound to the verified immutable intent,
 * preserving the existing trusted provenance checks.
 */
function fields(value, required, label) {
  requireValue(value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === required.length &&
    required.every(key => Object.hasOwn(value, key)),
  'PROJECT_OWNER_INPUT_INVALID', label + ' must contain exactly the documented fields.');
}

function snapshot(value) {
  return JSON.parse(canonicalJson(value, { maxBytes: MAX_PROOF_BYTES }));
}

function freeze(value) {
  // Validated JSON may be deeply nested while remaining within its byte budget.
  const pending = [value];
  const objects = [];
  while (pending.length > 0) {
    const current = pending.pop();
    if (current !== null && typeof current === 'object') {
      objects.push(current);
      for (const item of Object.values(current)) pending.push(item);
    }
  }
  for (let index = objects.length - 1; index >= 0; index--) Object.freeze(objects[index]);
  return value;
}

// Match Store's existing text contract without trimming or rewriting signed data.
function storeText(value, label) {
  requireValue(typeof value === 'string' && value.trim().length > 0 && value.length <= 200,
    'PROJECT_OWNER_INPUT_INVALID', label + ' must be nonblank and at most 200 UTF-16 units.');
}

// Grant IDs are new owner metadata; preserve their existing normalized-ID contract.
function id(value, label) {
  storeText(value, label);
  requireValue(value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value),
    'PROJECT_OWNER_INPUT_INVALID', label + ' must be a bounded normalized identifier.');
}

function actorId(value, label) {
  requireValue(typeof value === 'string' && UUID.test(value),
    'PROJECT_OWNER_INPUT_INVALID', label + ' must be a canonical lowercase UUID.');
}

function revision(value, nullable = false) {
  requireValue((nullable && value === null) || (Number.isSafeInteger(value) && value >= 1),
    'PROJECT_OWNER_INPUT_INVALID', 'Use an original positive revision, or explicit null where supported.');
}

function equal(actual, expected, code = 'PROJECT_OWNER_PROOF_MISMATCH') {
  requireValue(canonicalJson(actual, { maxBytes: MAX_PROOF_BYTES }) ===
    canonicalJson(expected, { maxBytes: MAX_PROOF_BYTES }),
  code, 'The proof does not bind the exact current identity and original operands.');
}

function validityOf(payload) {
  requireValue(Number.isSafeInteger(payload.notBeforeMs) && payload.notBeforeMs >= 0 &&
    Number.isSafeInteger(payload.expiresAtMs) && payload.expiresAtMs > payload.notBeforeMs,
  'PROJECT_OWNER_INPUT_INVALID', 'Use an explicit finite validity interval.');
}

function windowOf(payload, nowMs, allowFuture = false) {
  requireValue(Number.isSafeInteger(nowMs) && nowMs >= 0,
    'PROJECT_OWNER_INPUT_INVALID', 'Use a host-clock observation.');
  validityOf(payload);
  requireValue(allowFuture || nowMs >= payload.notBeforeMs, 'PROJECT_OWNER_NOT_YET_VALID', 'The proof is not yet valid.');
  requireValue(nowMs < payload.expiresAtMs, 'PROJECT_OWNER_EXPIRED', 'The proof has expired.');
  return payload.expiresAtMs;
}

function decode(text, bytes, code) {
  requireValue(typeof text === 'string' && /^[A-Za-z0-9_-]+$/.test(text) &&
    text.length <= Math.ceil(bytes * 4 / 3),
  code, 'Use canonical unpadded base64url.');
  const result = Buffer.from(text, 'base64url');
  requireValue(result.length === bytes && result.toString('base64url') === text,
    code, 'Use canonical unpadded base64url of the required length.');
  return result;
}

function publicKeyOf(publicKey) {
  const der = decode(publicKey, 44, 'PROJECT_OWNER_KEY_INVALID');
  try {
    const key = createPublicKey({ key: der, format: 'der', type: 'spki' });
    requireValue(key.type === 'public' && key.asymmetricKeyType === 'ed25519' &&
      key.export({ format: 'der', type: 'spki' }).equals(der),
    'PROJECT_OWNER_KEY_INVALID', 'Use canonical Ed25519 SPKI DER.');
    return key;
  } catch {
    fail('PROJECT_OWNER_KEY_INVALID', 'Use canonical Ed25519 SPKI DER.');
  }
}

function proofOf(value, kind, payloadFields) {
  const proof = snapshot(value);
  fields(proof, ['payload', 'signature'], 'A detached proof');
  fields(proof.payload, [...TAG_FIELDS, ...payloadFields], 'The signed payload');
  requireValue(proof.payload.domain === PROJECT_OWNER_SIGNATURE_DOMAIN &&
    proof.payload.version === PROJECT_OWNER_SIGNATURE_VERSION && proof.payload.kind === kind,
  'PROJECT_OWNER_PROOF_MISMATCH', 'The signature domain, version and kind must match this operation.');
  const signature = decode(proof.signature, 64, 'PROJECT_OWNER_SIGNATURE_INVALID');
  const canonicalPayload = canonicalJson(proof.payload, { maxBytes: MAX_PROOF_BYTES });
  return { proof, payload: proof.payload, signature, canonicalPayload };
}

function verifySignature(signed, key) {
  requireValue(verify(null, Buffer.from(signed.canonicalPayload, 'utf8'), key, signed.signature),
    'PROJECT_OWNER_SIGNATURE_INVALID', 'The detached Ed25519 signature is invalid.');
}

function bindingShape(value) {
  const binding = snapshot(value);
  fields(binding, ['projectId', 'ownerId', 'publicKey', 'revision', 'status'], 'The current owner binding');
  storeText(binding.projectId, 'projectId');
  actorId(binding.ownerId, 'ownerId');
  revision(binding.revision);
  return { binding, key: publicKeyOf(binding.publicKey) };
}

function bindingOf(value) {
  const result = bindingShape(value);
  requireValue(result.binding.status === 'active', 'PROJECT_OWNER_BINDING_INACTIVE', 'The current owner binding is not active.');
  return result;
}

function intentOf(value) {
  const intent = snapshot(value);
  fields(intent, INTENT_FIELDS, 'A normalized intent');
  storeText(intent.projectId, 'projectId');
  storeText(intent.requestId, 'requestId');
  requireValue(typeof intent.operation === 'string' && /^[a-z][a-z0-9_.:-]{0,127}$/.test(intent.operation),
    'PROJECT_OWNER_INPUT_INVALID', 'Use a bounded normalized operation name.');
  revision(intent.expectedPolicyRevision, true);
  fields(intent.actor, ['sessionUuid', 'name', 'role'], 'A normalized actor');
  actorId(intent.actor.sessionUuid, 'actor.sessionUuid');
  storeText(intent.actor.name, 'actor.name');
  if (intent.actor.role !== null) storeText(intent.actor.role, 'actor.role');
  requireValue(intent.operands !== null && typeof intent.operands === 'object' && !Array.isArray(intent.operands),
    'PROJECT_OWNER_INPUT_INVALID', 'Use exact normalized JSON object operands.');
  return intent;
}

/**
 * expected: {projectId, ownerId, registrarActorId, requestId, expectedPolicyRevision}.
 * The signed bootstrap payload adds publicKey and the common domain/version/kind/
 * notBeforeMs/expiresAtMs fields. requestId is its nonce; there is no session.
 *
 * This establishes ONLY possession of the supplied public key for these bytes.
 * An external trusted registrar must authenticate the person/key association
 * and its own permission. Even a successful result is not owner enrollment.
 */
export function verifyProjectOwnerBootstrapProof(options) {
  fields(options, ['publicKey', 'proof', 'expected', 'nowMs'], 'Bootstrap verification options');
  const expected = snapshot(options.expected);
  fields(expected, ['projectId', 'ownerId', 'registrarActorId', 'requestId', 'expectedPolicyRevision'], 'Bootstrap operands');
  storeText(expected.projectId, 'projectId');
  storeText(expected.requestId, 'requestId');
  actorId(expected.ownerId, 'ownerId');
  actorId(expected.registrarActorId, 'registrarActorId');
  revision(expected.expectedPolicyRevision, true);
  const key = publicKeyOf(options.publicKey);
  const signed = proofOf(options.proof, 'bootstrap',
    ['projectId', 'ownerId', 'registrarActorId', 'requestId', 'expectedPolicyRevision', 'publicKey']);
  verifySignature(signed, key);
  equal({
    projectId: signed.payload.projectId, ownerId: signed.payload.ownerId,
    registrarActorId: signed.payload.registrarActorId, requestId: signed.payload.requestId,
    expectedPolicyRevision: signed.payload.expectedPolicyRevision, publicKey: signed.payload.publicKey,
  }, { ...expected, publicKey: options.publicKey });
  const validUntilMs = windowOf(signed.payload, options.nowMs);
  return freeze({ kind: 'proof-of-possession', ...expected, publicKey: options.publicKey,
    canonicalPayload: signed.canonicalPayload, validUntilMs });
}

/**
 * ownerBinding: trusted {projectId, ownerId, publicKey, revision, status:'active'}.
 * Signed intent payload: common fields + {ownerId, ownerBindingRevision, intent}.
 * Both the signed and actual normalized actor must be the registered owner.
 */
export function verifyProjectOwnerIntent(options) {
  fields(options, ['ownerBinding', 'proof', 'intent', 'nowMs'], 'Owner intent verification options');
  const { binding, key } = bindingOf(options.ownerBinding);
  const intent = intentOf(options.intent);
  const signed = proofOf(options.proof, 'intent', ['ownerId', 'ownerBindingRevision', 'intent']);
  verifySignature(signed, key);
  equal([signed.payload.ownerId, signed.payload.ownerBindingRevision, intent.projectId],
    [binding.ownerId, binding.revision, binding.projectId]);
  const verifiedIntent = intentOf(signed.payload.intent);
  equal(verifiedIntent, intent);
  requireValue(verifiedIntent.actor.sessionUuid === binding.ownerId,
    'PROJECT_OWNER_PROOF_MISMATCH', 'A direct owner intent must execute as the registered owner.');
  const validUntilMs = windowOf(signed.payload, options.nowMs);
  return freeze({ authorityKind: 'project_owner', ownerId: binding.ownerId,
    ownerBindingRevision: binding.revision, intent: verifiedIntent,
    canonicalPayload: signed.canonicalPayload, validUntilMs });
}

/**
 * Signed grant payload: common fields + {projectId, ownerId, ownerBindingRevision,
 * grantId, granteeId, operations:[exact normalized intents]} (1..32 entries).
 * This verifies a grant definition for possible registration; it does not grant
 * registrar permission or register/activate anything. Future notBeforeMs is
 * allowed, but an expired definition is refused. No stored record is required.
 */
export function verifyProjectOwnerGrantProof(options) {
  fields(options, ['ownerBinding', 'proof', 'nowMs'], 'Grant proof verification options');
  const { binding, key } = bindingOf(options.ownerBinding);
  const { signed, operations, administrative } = grantDefinitionOf(options.proof);
  verifySignature(signed, key);
  equal([signed.payload.projectId, signed.payload.ownerId, signed.payload.ownerBindingRevision],
    [binding.projectId, binding.ownerId, binding.revision]);
  const validUntilMs = windowOf(signed.payload, options.nowMs, true);
  return freeze({ kind: 'proof-of-owner-grant', projectId: binding.projectId,
    ownerId: binding.ownerId, ownerBindingRevision: binding.revision,
    grantId: signed.payload.grantId, granteeId: signed.payload.granteeId, operations,
    ...(administrative ? { mode: 'administrative', granteePublicKey: signed.payload.granteePublicKey } : {}),
    canonicalPayload: signed.canonicalPayload, notBeforeMs: signed.payload.notBeforeMs, validUntilMs });
}

function grantDefinitionOf(proof) {
  const administrative = proof?.payload?.kind === 'administrative-grant';
  const signed = proofOf(proof, administrative ? 'administrative-grant' : 'grant',
    ['projectId', 'ownerId', 'ownerBindingRevision', 'grantId', 'granteeId', 'operations',
      ...(administrative ? ['granteePublicKey'] : [])]);
  storeText(signed.payload.projectId, 'projectId');
  actorId(signed.payload.ownerId, 'ownerId');
  revision(signed.payload.ownerBindingRevision);
  id(signed.payload.grantId, 'grantId');
  actorId(signed.payload.granteeId, 'granteeId');
  validityOf(signed.payload);
  requireValue(Array.isArray(signed.payload.operations) && signed.payload.operations.length >= 1 &&
    signed.payload.operations.length <= MAX_GRANT_OPERATIONS,
  'PROJECT_OWNER_INPUT_INVALID', 'A grant must enumerate one to 32 exact intents or supported administrative operations.');
  if (administrative) {
    publicKeyOf(signed.payload.granteePublicKey);
    const operations = signed.payload.operations;
    requireValue(operations.every(operation => ADMINISTRATIVE_OPERATIONS.has(operation)) &&
      new Set(operations).size === operations.length,
    'PROJECT_OWNER_INPUT_INVALID', 'Administrative grants require distinct supported operation names, without wildcards.');
    return { signed, operations, administrative };
  }
  const seen = new Set();
  const operations = signed.payload.operations.map(value => {
    const intent = intentOf(value);
    equal([intent.projectId, intent.actor.sessionUuid], [signed.payload.projectId, signed.payload.granteeId]);
    requireValue(!seen.has(intent.requestId), 'PROJECT_OWNER_INPUT_INVALID', 'Grant request IDs must be unique.');
    seen.add(intent.requestId);
    return intent;
  });
  return { signed, operations, administrative };
}

function storedGrantShape(value) {
  const stored = snapshot(value);
  fields(stored, ['projectId', 'grantId', 'revision', 'status', 'proof'], 'The current registered grant');
  revision(stored.revision);
  return stored;
}

/**
 * storedGrant: trusted current {projectId, grantId, revision, status, proof}.
 * Execution requires this exact active record and the current validity window.
 * A tool-supplied record cannot substitute for the transaction-bound view.
 */
export function verifyProjectOwnerGrant(options) {
  fields(options, ['ownerBinding', 'proof', 'storedGrant', 'nowMs'], 'Grant verification options');
  const proof = snapshot(options.proof);
  const grant = verifyProjectOwnerGrantProof({
    ownerBinding: options.ownerBinding, proof, nowMs: options.nowMs,
  });
  const stored = storedGrantShape(options.storedGrant);
  requireValue(stored.status === 'active', 'PROJECT_OWNER_GRANT_INACTIVE', 'The current registered grant is not active.');
  equal([stored.projectId, stored.grantId, stored.proof],
    [grant.projectId, grant.grantId, proof], 'PROJECT_OWNER_GRANT_MISMATCH');
  windowOf({ notBeforeMs: grant.notBeforeMs, expiresAtMs: grant.validUntilMs }, options.nowMs);
  return freeze({ kind: 'verified-registered-grant', projectId: grant.projectId,
    ownerId: grant.ownerId, ownerBindingRevision: grant.ownerBindingRevision,
    grantId: grant.grantId, grantRevision: stored.revision, granteeId: grant.granteeId,
    operations: grant.operations, canonicalPayload: grant.canonicalPayload, validUntilMs: grant.validUntilMs,
    ...(grant.mode === 'administrative' ? { mode: grant.mode, granteePublicKey: grant.granteePublicKey } : {}) });
}

/**
 * Exact grants retain their enumerated-request semantics. Administrative grants
 * authorize future intents only when the registered grantee key signs each exact
 * request. Registration/revocation, policy CAS and replay remain the Store's job.
 */
export function verifyProjectOwnerDelegatedIntent(options) {
  fields(options, ['ownerBinding', 'proof', 'storedGrant', 'intent', 'nowMs'], 'Delegated intent verification options');
  if (options.proof?.payload?.kind === 'delegated-intent') return administrativeIntent(options);
  const grant = verifyProjectOwnerGrant({
    ownerBinding: options.ownerBinding, proof: options.proof,
    storedGrant: options.storedGrant, nowMs: options.nowMs,
  });
  requireValue(grant.mode !== 'administrative', 'PROJECT_OWNER_PROOF_MISMATCH',
    'An administrative grant definition is not an executor signature.');
  const intent = intentOf(options.intent);
  const selected = grant.operations.find(operation => operation.requestId === intent.requestId);
  requireValue(selected !== undefined, 'PROJECT_OWNER_PROOF_MISMATCH', 'This request ID is not enumerated in the grant.');
  equal(selected, intent);
  return freeze({ authorityKind: 'project_owner_delegation', ownerId: grant.ownerId,
    ownerBindingRevision: grant.ownerBindingRevision, grantId: grant.grantId,
    grantRevision: grant.grantRevision, intent: selected,
    canonicalPayload: grant.canonicalPayload, validUntilMs: grant.validUntilMs });
}

function administrativeIntent(options) {
  const stored = storedGrantShape(options.storedGrant);
  const grant = verifyProjectOwnerGrant({
    ownerBinding: options.ownerBinding, proof: stored.proof,
    storedGrant: stored, nowMs: options.nowMs,
  });
  requireValue(grant.mode === 'administrative', 'PROJECT_OWNER_PROOF_MISMATCH',
    'A grantee-signed request requires a registered administrative grant.');
  const signed = proofOf(options.proof, 'delegated-intent',
    ['ownerId', 'ownerBindingRevision', 'grantId', 'grantRevision', 'intent']);
  verifySignature(signed, publicKeyOf(grant.granteePublicKey));
  equal([signed.payload.ownerId, signed.payload.ownerBindingRevision,
    signed.payload.grantId, signed.payload.grantRevision],
  [grant.ownerId, grant.ownerBindingRevision, grant.grantId, grant.grantRevision]);
  const intent = intentOf(options.intent), verifiedIntent = intentOf(signed.payload.intent);
  equal(verifiedIntent, intent);
  equal([intent.projectId, intent.actor.sessionUuid], [grant.projectId, grant.granteeId]);
  requireValue(grant.operations.includes(intent.operation), 'PROJECT_OWNER_PROOF_MISMATCH',
    'This administrative operation is not in the registered grant.');
  // Worker administration cannot mint/revoke owner grants or leave an unsigned
  // coordinator bypass. Those authority changes still need the owner route.
  if (intent.operation === 'role_policy_update') {
    const input = intent.operands.input;
    requireValue(input !== null && typeof input === 'object' && !Array.isArray(input) &&
      !Object.hasOwn(input, 'projectOwner') && !Object.hasOwn(input, 'coordinatorSessionUuids'),
    'PROJECT_OWNER_PROOF_MISMATCH', 'Administrative delegation cannot change owner or coordinator authority.');
  }
  const validUntilMs = Math.min(grant.validUntilMs, windowOf(signed.payload, options.nowMs));
  return freeze({ authorityKind: 'project_owner_delegation', mode: 'administrative',
    ownerId: grant.ownerId, ownerBindingRevision: grant.ownerBindingRevision,
    grantId: grant.grantId, grantRevision: grant.grantRevision, intent: verifiedIntent,
    canonicalPayload: signed.canonicalPayload, validUntilMs });
}

/**
 * Durable DTO only: null or {version:1, binding:ownerBinding, grants:[storedGrant]}.
 * Absence/null means unconfigured, not permission to clear a configured owner.
 * Header callers must preserve a genuinely absent legacy property themselves.
 * This detached snapshot preserves active/revoked and historical/future grants.
 * It checks shapes and consistency, not signatures, current authority or time;
 * old grants must remain readable after owner/key rotation. Execution must use
 * the verification functions and the current transaction-bound records above.
 * The entire canonical state is bounded by PROJECT_OWNER_STATE_MAX_BYTES.
 */
export function normalizeProjectOwnerState(value, options) {
  try {
    fields(options, ['projectId'], 'Owner state normalization options');
    storeText(options.projectId, 'projectId');
    if (value === undefined || value === null) return null;
    const state = snapshot(value);
    fields(state, ['version', 'binding', 'grants'], 'The durable owner state');
    requireValue(state.version === 1 && Array.isArray(state.grants),
      'PROJECT_OWNER_STATE_INVALID', 'Use owner-state version 1 and a grant array.');
    const { binding } = bindingShape(state.binding);
    requireValue(binding.projectId === options.projectId && ['active', 'revoked'].includes(binding.status),
      'PROJECT_OWNER_STATE_INVALID', 'The owner binding must have the current project and a supported status.');
    const seen = new Set();
    for (const value of state.grants) {
      const stored = storedGrantShape(value);
      id(stored.grantId, 'grantId');
      const { signed } = grantDefinitionOf(stored.proof);
      requireValue(stored.projectId === options.projectId && signed.payload.projectId === options.projectId &&
        stored.grantId === signed.payload.grantId && ['active', 'revoked'].includes(stored.status) &&
        !seen.has(stored.grantId),
      'PROJECT_OWNER_STATE_INVALID', 'Stored grants must have consistent project/identity/status and distinct IDs.');
      seen.add(stored.grantId);
    }
    return freeze(state);
  } catch (error) {
    if (typeof error?.code === 'string' &&
        (error.code.startsWith('PROJECT_OWNER_') || error.code === 'CANONICAL_JSON_INVALID')) {
      fail('PROJECT_OWNER_STATE_INVALID', 'Use a bounded version-1 project owner state with consistent records.');
    }
    throw error;
  }
}
