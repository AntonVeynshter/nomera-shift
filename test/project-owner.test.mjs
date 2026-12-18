import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import { canonicalJson } from '../src/canonical-json.mjs';
import {
  PROJECT_OWNER_STATE_MAX_BYTES,
  normalizeProjectOwnerState,
  verifyProjectOwnerBootstrapProof,
  verifyProjectOwnerIntent,
  verifyProjectOwnerGrantProof,
  verifyProjectOwnerGrant,
  verifyProjectOwnerDelegatedIntent,
} from '../src/project-owner.mjs';

// All identities and keys below are ephemeral fixtures, never deployment owners.
const OWNER = '11111111-1111-4111-8111-111111111111';
const AGENT = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const NOW = 2000;
const actor = (sessionUuid, name = 'Fixture actor') => ({ sessionUuid, name, role: null });
const clone = value => structuredClone(value);
const refused = (fn, code) => assert.throws(fn, error => error.code === code);
function signed(payload, privateKey) {
  return { payload, signature: sign(null, Buffer.from(canonicalJson(payload), 'utf8'), privateKey).toString('base64url') };
}
function fixture() {
  const keys = generateKeyPairSync('ed25519');
  const publicKey = keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const ownerBinding = { projectId: 'fixture-project', ownerId: OWNER, publicKey, revision: 1, status: 'active' };
  const common = kind => ({
    domain: 'shift.project-owner', version: 1, kind, notBeforeMs: 1000, expiresAtMs: 3000,
  });
  const intent = {
    projectId: 'fixture-project', actor: actor(OWNER), requestId: 'fixture-policy-1',
    operation: 'role_policy_update', expectedPolicyRevision: 7,
    operands: { delta: { upsert: [{ id: 'fixture-work', capacity: 2 }], remove: [] } },
  };
  const ownerProof = signed({
    ...common('intent'), ownerId: OWNER, ownerBindingRevision: 1, intent: clone(intent),
  }, keys.privateKey);
  const delegated = { ...clone(intent), actor: actor(AGENT), requestId: 'fixture-delegated-1' };
  const grantProof = signed({
    ...common('grant'), projectId: 'fixture-project', ownerId: OWNER, ownerBindingRevision: 1,
    grantId: 'fixture-grant-1', granteeId: AGENT,
    operations: [clone(delegated), { ...clone(delegated), requestId: 'fixture-delegated-2', expectedPolicyRevision: 8 }],
  }, keys.privateKey);
  const storedGrant = {
    projectId: 'fixture-project', grantId: 'fixture-grant-1', revision: 4, status: 'active', proof: clone(grantProof),
  };
  const expected = {
    projectId: 'fixture-project', ownerId: OWNER, registrarActorId: OTHER,
    requestId: 'fixture-bootstrap-1', expectedPolicyRevision: null,
  };
  const bootstrapProof = signed({ ...common('bootstrap'), ...expected, publicKey }, keys.privateKey);
  const ownerOptions = () => ({ ownerBinding, proof: ownerProof, intent, nowMs: NOW });
  const grantOptions = () => ({ ownerBinding, proof: grantProof, storedGrant, nowMs: NOW });
  const delegatedOptions = () => ({ ...grantOptions(), intent: delegated });
  const bootstrapOptions = () => ({ publicKey, proof: bootstrapProof, expected, nowMs: NOW });
  const replaceGrant = payload => {
    const proof = signed(payload, keys.privateKey);
    return { ...grantOptions(), proof, storedGrant: { ...storedGrant, proof: clone(proof) } };
  };
  return { keys, publicKey, ownerBinding, common, intent, ownerProof, delegated, grantProof, storedGrant,
    expected, bootstrapProof, ownerOptions, grantOptions, delegatedOptions, bootstrapOptions, replaceGrant };
}

test('bootstrap verifies key possession for the exact registrar request without granting owner permission', () => {
  const f = fixture();
  const result = verifyProjectOwnerBootstrapProof(f.bootstrapOptions());
  assert.equal(result.kind, 'proof-of-possession');
  assert.equal(result.registrarActorId, OTHER);
  assert.equal(result.expectedPolicyRevision, null);
  assert.equal(result.requestId, f.expected.requestId);
  assert.equal(result.publicKey, f.publicKey);
  assert.equal(result.validUntilMs, 3000);
  assert.equal(Object.hasOwn(result, 'authorityKind'), false);
  assert.equal(Object.hasOwn(result, 'permission'), false);
  refused(() => verifyProjectOwnerIntent({ ...f.ownerOptions(), proof: f.bootstrapProof }), 'PROJECT_OWNER_INPUT_INVALID');
});

test('bootstrap binds project, owner, registrar, request and original policy revision', () => {
  const f = fixture();
  for (const delta of [
    { projectId: 'other-project' }, { ownerId: AGENT }, { registrarActorId: OWNER },
    { requestId: 'replacement-bootstrap' }, { expectedPolicyRevision: 1 },
  ]) {
    refused(() => verifyProjectOwnerBootstrapProof({ ...f.bootstrapOptions(), expected: { ...f.expected, ...delta } }),
      'PROJECT_OWNER_PROOF_MISMATCH');
  }
});

test('bootstrap rejects a different public key, a different signed key and expired proof', () => {
  const f = fixture(), different = fixture();
  refused(() => verifyProjectOwnerBootstrapProof({ ...f.bootstrapOptions(), publicKey: different.publicKey }),
    'PROJECT_OWNER_SIGNATURE_INVALID');
  const proof = signed({ ...f.bootstrapProof.payload, publicKey: different.publicKey }, f.keys.privateKey);
  refused(() => verifyProjectOwnerBootstrapProof({ ...f.bootstrapOptions(), proof }), 'PROJECT_OWNER_PROOF_MISMATCH');
  refused(() => verifyProjectOwnerBootstrapProof({ ...f.bootstrapOptions(), nowMs: 3000 }), 'PROJECT_OWNER_EXPIRED');
});

test('registered owner signs and executes without a worker lease or capacity, returning detached immutable operands', () => {
  const f = fixture(), result = verifyProjectOwnerIntent(f.ownerOptions());
  assert.equal(result.authorityKind, 'project_owner');
  assert.equal(result.ownerId, OWNER);
  assert.equal(result.ownerBindingRevision, 1);
  assert.equal(result.validUntilMs, 3000);
  assert.deepEqual(result.intent, f.intent);
  assert.equal(result.canonicalPayload, canonicalJson(f.ownerProof.payload));
  f.intent.operands.delta.upsert[0].capacity = 99;
  f.ownerProof.payload.intent.actor.name = 'Changed after verification';
  assert.equal(result.intent.operands.delta.upsert[0].capacity, 2);
  assert.equal(result.intent.actor.name, 'Fixture actor');
  assert.throws(() => { result.intent.operands.delta.upsert[0].capacity = 99; }, TypeError);
});

test('canonical signatures tolerate key ordering but do not alter Unicode or normalized operands', () => {
  const f = fixture();
  f.intent.operands = { z: 'café', a: { y: 2, x: 1 } };
  const payload = { ...f.ownerProof.payload, intent: clone(f.intent) };
  const proof = signed(payload, f.keys.privateKey);
  const reordered = { ...clone(f.intent), operands: { a: { x: 1, y: 2 }, z: 'café' } };
  const result = verifyProjectOwnerIntent({ ...f.ownerOptions(), proof, intent: reordered });
  assert.equal(result.intent.operands.z, 'café');
  refused(() => verifyProjectOwnerIntent({
    ...f.ownerOptions(), proof, intent: { ...reordered, operands: { ...reordered.operands, z: 'cafe\u0301' } },
  }), 'PROJECT_OWNER_PROOF_MISMATCH');
});

test('a claimed UUID or owner flag cannot replace a signature by the registered key', () => {
  const f = fixture(), ordinary = fixture();
  const forged = signed(clone(f.ownerProof.payload), ordinary.keys.privateKey);
  refused(() => verifyProjectOwnerIntent({ ...f.ownerOptions(), proof: forged }), 'PROJECT_OWNER_SIGNATURE_INVALID');
  refused(() => verifyProjectOwnerIntent({ ...f.ownerOptions(), owner: true }), 'PROJECT_OWNER_INPUT_INVALID');
  refused(() => verifyProjectOwnerIntent({ ...f.ownerOptions(), ownerBinding: null }), 'PROJECT_OWNER_INPUT_INVALID');
});

test('owner intent rejects a changed signature or a changed signed operand', () => {
  const f = fixture(), corrupt = clone(f.ownerProof);
  const bytes = Buffer.from(corrupt.signature, 'base64url');
  bytes[0] ^= 1;
  corrupt.signature = bytes.toString('base64url');
  refused(() => verifyProjectOwnerIntent({ ...f.ownerOptions(), proof: corrupt }), 'PROJECT_OWNER_SIGNATURE_INVALID');
  const changed = clone(f.ownerProof);
  changed.payload.intent.operands.delta.upsert[0].capacity = 3;
  refused(() => verifyProjectOwnerIntent({ ...f.ownerOptions(), proof: changed }), 'PROJECT_OWNER_SIGNATURE_INVALID');
});

test('owner intent binds the actual project, entire actor, request, operation, policy revision and operands', () => {
  const f = fixture();
  for (const delta of [
    { projectId: 'another-project' }, { actor: actor(AGENT) }, { actor: actor(OWNER, 'Another display name') },
    { actor: { ...actor(OWNER), role: 'worker' } }, { requestId: 'fresh-request' }, { operation: 'task_finish' },
    { expectedPolicyRevision: 8 }, { expectedPolicyRevision: null },
    { operands: { delta: { upsert: [{ id: 'fixture-work', capacity: 3 }], remove: [] } } },
  ]) {
    refused(() => verifyProjectOwnerIntent({ ...f.ownerOptions(), intent: { ...f.intent, ...delta } }),
      'PROJECT_OWNER_PROOF_MISMATCH');
  }
});

test('even an owner-signed direct intent for another actor must use a persisted revocable grant instead', () => {
  const f = fixture(), intent = { ...clone(f.intent), actor: actor(AGENT) };
  const proof = signed({ ...f.ownerProof.payload, intent }, f.keys.privateKey);
  refused(() => verifyProjectOwnerIntent({ ...f.ownerOptions(), intent, proof }), 'PROJECT_OWNER_PROOF_MISMATCH');
});

test('owner binding status, project, revision and key are current authorization inputs', () => {
  const f = fixture(), other = fixture();
  refused(() => verifyProjectOwnerIntent({ ...f.ownerOptions(), ownerBinding: { ...f.ownerBinding, status: 'revoked' } }),
    'PROJECT_OWNER_BINDING_INACTIVE');
  for (const delta of [{ projectId: 'another-project' }, { revision: 2 }, { ownerId: AGENT }]) {
    refused(() => verifyProjectOwnerIntent({ ...f.ownerOptions(), ownerBinding: { ...f.ownerBinding, ...delta } }),
      'PROJECT_OWNER_PROOF_MISMATCH');
  }
  refused(() => verifyProjectOwnerIntent({ ...f.ownerOptions(), ownerBinding: { ...f.ownerBinding, publicKey: other.publicKey } }),
    'PROJECT_OWNER_SIGNATURE_INVALID');
});

test('signature domain, version and operation kind are separated even for correctly signed bytes', () => {
  const f = fixture();
  for (const delta of [{ domain: 'another.domain' }, { version: 2 }, { kind: 'bootstrap' }]) {
    const proof = signed({ ...f.ownerProof.payload, ...delta }, f.keys.privateKey);
    refused(() => verifyProjectOwnerIntent({ ...f.ownerOptions(), proof }), 'PROJECT_OWNER_PROOF_MISMATCH');
  }
});

test('validity includes notBefore, excludes expiry and rejects future or invalid host-clock observations', () => {
  const f = fixture();
  assert.equal(verifyProjectOwnerIntent({ ...f.ownerOptions(), nowMs: 1000 }).validUntilMs, 3000);
  assert.equal(verifyProjectOwnerIntent({ ...f.ownerOptions(), nowMs: 2999 }).validUntilMs, 3000);
  refused(() => verifyProjectOwnerIntent({ ...f.ownerOptions(), nowMs: 999 }), 'PROJECT_OWNER_NOT_YET_VALID');
  refused(() => verifyProjectOwnerIntent({ ...f.ownerOptions(), nowMs: 3000 }), 'PROJECT_OWNER_EXPIRED');
  for (const nowMs of [-1, 1.5, Infinity, NaN, '2000']) {
    refused(() => verifyProjectOwnerIntent({ ...f.ownerOptions(), nowMs }), 'PROJECT_OWNER_INPUT_INVALID');
  }
  const proof = signed({ ...f.ownerProof.payload, expiresAtMs: 1000 }, f.keys.privateKey);
  refused(() => verifyProjectOwnerIntent({ ...f.ownerOptions(), proof }), 'PROJECT_OWNER_INPUT_INVALID');
});

test('an active registered grant authorizes only its exact agent intents and returns both identities plus CAS facts', () => {
  const f = fixture(), grant = verifyProjectOwnerGrant(f.grantOptions());
  assert.equal(grant.kind, 'verified-registered-grant');
  assert.equal(grant.operations.length, 2);
  for (const intent of grant.operations) {
    const result = verifyProjectOwnerDelegatedIntent({ ...f.delegatedOptions(), intent });
    assert.equal(result.authorityKind, 'project_owner_delegation');
    assert.equal(result.ownerId, OWNER);
    assert.equal(result.intent.actor.sessionUuid, AGENT);
    assert.equal(result.ownerBindingRevision, 1);
    assert.equal(result.grantRevision, 4);
    assert.equal(result.grantId, 'fixture-grant-1');
    assert.equal(result.validUntilMs, 3000);
    assert.deepEqual(result.intent, intent);
    assert.equal(result.canonicalPayload, canonicalJson(f.grantProof.payload));
  }
});

test('delegation cannot mint a fresh request, widen operation/operands/revision or switch project or actor', () => {
  const f = fixture();
  for (const delta of [
    { requestId: 'not-enumerated' }, { operation: 'role_policy_seed' }, { expectedPolicyRevision: 8 },
    { projectId: 'another-project' }, { actor: actor(OTHER) }, { actor: actor(OWNER) },
    { actor: actor(AGENT, 'Replacement name') }, { operands: { delta: { remove: ['protected-role'] } } },
  ]) {
    refused(() => verifyProjectOwnerDelegatedIntent({ ...f.delegatedOptions(), intent: { ...f.delegated, ...delta } }),
      'PROJECT_OWNER_PROOF_MISMATCH');
  }
});

test('grant possession is insufficient without the current registered grant, including after revocation', () => {
  const f = fixture();
  refused(() => verifyProjectOwnerDelegatedIntent({ ...f.delegatedOptions(), storedGrant: null }),
    'PROJECT_OWNER_INPUT_INVALID');
  refused(() => verifyProjectOwnerDelegatedIntent({
    ...f.delegatedOptions(), storedGrant: { ...f.storedGrant, status: 'revoked', revision: 5 },
  }), 'PROJECT_OWNER_GRANT_INACTIVE');
});

test('a different stored project, grant ID or signed grant cannot be substituted by the caller', () => {
  const f = fixture();
  const changedProof = signed({ ...f.grantProof.payload, expiresAtMs: 2500 }, f.keys.privateKey);
  for (const delta of [
    { projectId: 'other-project' }, { grantId: 'other-grant' }, { proof: changedProof },
    { proof: { ...f.grantProof, signature: fixture().grantProof.signature } },
  ]) {
    refused(() => verifyProjectOwnerDelegatedIntent({
      ...f.delegatedOptions(), storedGrant: { ...f.storedGrant, ...delta },
    }), 'PROJECT_OWNER_GRANT_MISMATCH');
  }
});

test('grant expiry, notBefore and owner binding revocation remain effective for each delegated request', () => {
  const f = fixture();
  refused(() => verifyProjectOwnerDelegatedIntent({ ...f.delegatedOptions(), nowMs: 3000 }), 'PROJECT_OWNER_EXPIRED');
  refused(() => verifyProjectOwnerDelegatedIntent({ ...f.delegatedOptions(), nowMs: 999 }), 'PROJECT_OWNER_NOT_YET_VALID');
  refused(() => verifyProjectOwnerDelegatedIntent({
    ...f.delegatedOptions(), ownerBinding: { ...f.ownerBinding, status: 'revoked' },
  }), 'PROJECT_OWNER_BINDING_INACTIVE');
  refused(() => verifyProjectOwnerDelegatedIntent({
    ...f.delegatedOptions(), ownerBinding: { ...f.ownerBinding, revision: 2 },
  }), 'PROJECT_OWNER_PROOF_MISMATCH');
});

test('grant request IDs are unique even when their exact operands or revisions differ', () => {
  const f = fixture(), payload = clone(f.grantProof.payload);
  payload.operations[1].requestId = payload.operations[0].requestId;
  refused(() => verifyProjectOwnerGrant(f.replaceGrant(payload)), 'PROJECT_OWNER_INPUT_INVALID');
});

test('grants enumerate a bounded nonempty set and cannot include another project or grantee', () => {
  const f = fixture();
  for (const operations of [
    [], Array.from({ length: 33 }, (_, i) => ({ ...f.delegated, requestId: 'request-' + i })),
  ]) {
    refused(() => verifyProjectOwnerGrant(f.replaceGrant({ ...f.grantProof.payload, operations })),
      'PROJECT_OWNER_INPUT_INVALID');
  }
  for (const delta of [{ projectId: 'other-project' }, { actor: actor(OTHER) }]) {
    const operations = [{ ...clone(f.delegated), ...delta }];
    refused(() => verifyProjectOwnerGrant(f.replaceGrant({ ...f.grantProof.payload, operations })),
      'PROJECT_OWNER_PROOF_MISMATCH');
  }
});

test('a grant signed by another key is invalid even if the supplied stored record repeats it', () => {
  const f = fixture(), wrong = fixture();
  const proof = signed(clone(f.grantProof.payload), wrong.keys.privateKey);
  refused(() => verifyProjectOwnerGrant({
    ...f.grantOptions(), proof, storedGrant: { ...f.storedGrant, proof },
  }), 'PROJECT_OWNER_SIGNATURE_INVALID');
});

test('a registered grant cannot become a direct owner proof or a new grant by changing its kind', () => {
  const f = fixture();
  refused(() => verifyProjectOwnerIntent({ ...f.ownerOptions(), proof: f.grantProof }), 'PROJECT_OWNER_INPUT_INVALID');
  refused(() => verifyProjectOwnerGrant({ ...f.grantOptions(), proof: f.ownerProof }), 'PROJECT_OWNER_INPUT_INVALID');
  const proof = { ...clone(f.ownerProof), payload: { ...clone(f.ownerProof.payload), kind: 'grant' } };
  refused(() => verifyProjectOwnerIntent({ ...f.ownerOptions(), proof }), 'PROJECT_OWNER_PROOF_MISMATCH');
});

test('verification remains pure; Store journal replay and transactional CAS are still required', () => {
  const f = fixture(), before = canonicalJson(f.storedGrant);
  const first = verifyProjectOwnerDelegatedIntent(f.delegatedOptions());
  const second = verifyProjectOwnerDelegatedIntent(f.delegatedOptions());
  assert.deepEqual(second, first);
  assert.equal(canonicalJson(f.storedGrant), before);
  f.delegated.operands.delta.upsert[0].capacity = 10;
  assert.equal(first.intent.operands.delta.upsert[0].capacity, 2);
  assert.equal(Object.isFrozen(first.intent.operands.delta.upsert[0]), true);
});

test('only canonical Ed25519 SPKI and detached base64url signatures are accepted', () => {
  const f = fixture();
  const foreignKey = generateKeyPairSync('x25519').publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  for (const publicKey of [f.publicKey + '=', foreignKey, 'not-a-key']) {
    refused(() => verifyProjectOwnerIntent({ ...f.ownerOptions(), ownerBinding: { ...f.ownerBinding, publicKey } }),
      'PROJECT_OWNER_KEY_INVALID');
  }
  for (const signature of [f.ownerProof.signature + '=', f.ownerProof.signature.slice(1), 'bad-signature']) {
    refused(() => verifyProjectOwnerIntent({ ...f.ownerOptions(), proof: { ...f.ownerProof, signature } }),
      'PROJECT_OWNER_SIGNATURE_INVALID');
  }
});

test('unnormalized JSON values are refused rather than silently omitted from the executed intent', () => {
  const f = fixture(), intent = clone(f.intent);
  intent.operands.unexpected = undefined;
  refused(() => verifyProjectOwnerIntent({ ...f.ownerOptions(), intent }), 'CANONICAL_JSON_INVALID');
  const changed = clone(f.intent);
  changed.expectedPolicyRevision = 0;
  refused(() => verifyProjectOwnerIntent({ ...f.ownerOptions(), intent: changed }), 'PROJECT_OWNER_INPUT_INVALID');
});

test('a new signed grant definition can be checked before registration but cannot execute without a stored grant', () => {
  const f = fixture();
  const proof = verifyProjectOwnerGrantProof({ ownerBinding: f.ownerBinding, proof: f.grantProof, nowMs: NOW });
  assert.equal(proof.kind, 'proof-of-owner-grant');
  assert.equal(proof.ownerId, OWNER);
  assert.equal(proof.granteeId, AGENT);
  assert.equal(proof.projectId, 'fixture-project');
  assert.equal(proof.ownerBindingRevision, 1);
  assert.equal(proof.grantId, 'fixture-grant-1');
  assert.equal(proof.notBeforeMs, 1000);
  assert.equal(proof.validUntilMs, 3000);
  assert.deepEqual(proof.operations, f.grantProof.payload.operations);
  assert.equal(proof.canonicalPayload, canonicalJson(f.grantProof.payload));
  assert.equal(Object.hasOwn(proof, 'authorityKind'), false);
  assert.equal(Object.hasOwn(proof, 'grantRevision'), false);
  refused(() => verifyProjectOwnerDelegatedIntent({ ...f.delegatedOptions(), storedGrant: null }),
    'PROJECT_OWNER_INPUT_INVALID');
});

test('future grant definition is suitable for registration but execution waits for its signed start', () => {
  const f = fixture();
  const options = f.replaceGrant({ ...f.grantProof.payload, notBeforeMs: 2500, expiresAtMs: 3500 });
  const result = verifyProjectOwnerGrantProof({ ownerBinding: options.ownerBinding, proof: options.proof, nowMs: NOW });
  assert.equal(result.notBeforeMs, 2500);
  assert.equal(result.validUntilMs, 3500);
  refused(() => verifyProjectOwnerDelegatedIntent({ ...options, intent: f.delegated }), 'PROJECT_OWNER_NOT_YET_VALID');
  const active = verifyProjectOwnerDelegatedIntent({ ...options, intent: f.delegated, nowMs: 2500 });
  assert.equal(active.validUntilMs, 3500);
  assert.deepEqual(active.intent, f.delegated);
});

test('grant definition verification still rejects forged, malformed, expired and inactive-binding proofs', () => {
  const f = fixture(), wrong = fixture();
  const options = { ownerBinding: f.ownerBinding, proof: f.grantProof, nowMs: NOW };
  refused(() => verifyProjectOwnerGrantProof({
    ...options, proof: signed(clone(f.grantProof.payload), wrong.keys.privateKey),
  }), 'PROJECT_OWNER_SIGNATURE_INVALID');
  const malformed = { ...clone(f.grantProof.payload), operations: [clone(f.delegated), clone(f.delegated)] };
  refused(() => verifyProjectOwnerGrantProof({ ...options, proof: signed(malformed, f.keys.privateKey) }),
    'PROJECT_OWNER_INPUT_INVALID');
  refused(() => verifyProjectOwnerGrantProof({ ...options, nowMs: 3000 }), 'PROJECT_OWNER_EXPIRED');
  refused(() => verifyProjectOwnerGrantProof({
    ...options, ownerBinding: { ...f.ownerBinding, status: 'revoked' },
  }), 'PROJECT_OWNER_BINDING_INACTIVE');
});

test('durable owner state preserves absent/null as unconfigured and an empty configured grant list', () => {
  const f = fixture(), options = { projectId: 'fixture-project' };
  assert.equal(normalizeProjectOwnerState(undefined, options), null);
  assert.equal(normalizeProjectOwnerState(null, options), null);
  const state = { version: 1, binding: f.ownerBinding, grants: [] };
  assert.deepEqual(normalizeProjectOwnerState(state, options), state);
  refused(() => normalizeProjectOwnerState({ version: 1, binding: {}, grants: [] }, options),
    'PROJECT_OWNER_STATE_INVALID');
});

test('durable state is a detached immutable snapshot of the existing binding and stored-grant DTOs', () => {
  const f = fixture(), state = { version: 1, binding: clone(f.ownerBinding), grants: [clone(f.storedGrant)] };
  const normalized = normalizeProjectOwnerState(state, { projectId: f.ownerBinding.projectId });
  assert.deepEqual(normalized, state);
  assert.equal(canonicalJson(normalized), canonicalJson(state));
  state.binding.status = 'revoked';
  state.grants[0].proof.payload.operations[0].operands.delta.upsert[0].capacity = 9;
  assert.equal(normalized.binding.status, 'active');
  assert.equal(normalized.grants[0].proof.payload.operations[0].operands.delta.upsert[0].capacity, 2);
  assert.throws(() => { normalized.grants[0].status = 'revoked'; }, TypeError);
});

test('historical revoked/expired grants survive owner and key rotation without becoming executable', () => {
  const f = fixture(), rotated = fixture();
  const oldPayload = { ...f.grantProof.payload, notBeforeMs: 100, expiresAtMs: 200 };
  const oldProof = signed(oldPayload, f.keys.privateKey);
  const oldGrant = { ...f.storedGrant, status: 'revoked', proof: oldProof };
  const binding = { ...f.ownerBinding, ownerId: OTHER, publicKey: rotated.publicKey, revision: 3, status: 'revoked' };
  const state = { version: 1, binding, grants: [oldGrant] };
  const normalized = normalizeProjectOwnerState(state, { projectId: 'fixture-project' });
  assert.deepEqual(normalized, state);
  assert.equal(normalized.grants[0].proof.payload.ownerId, OWNER);
  assert.equal(normalized.grants[0].proof.payload.ownerBindingRevision, 1);
  refused(() => verifyProjectOwnerDelegatedIntent({
    ownerBinding: normalized.binding, storedGrant: normalized.grants[0],
    proof: oldProof, intent: f.delegated, nowMs: NOW,
  }), 'PROJECT_OWNER_BINDING_INACTIVE');
  refused(() => verifyProjectOwnerGrantProof({
    ownerBinding: { ...binding, status: 'active' }, proof: oldProof, nowMs: 150,
  }), 'PROJECT_OWNER_SIGNATURE_INVALID');
});

test('structural state preserves future grants but execution still enforces the signed start', () => {
  const f = fixture();
  const future = f.replaceGrant({ ...f.grantProof.payload, notBeforeMs: 2500, expiresAtMs: 3500 });
  const state = { version: 1, binding: f.ownerBinding, grants: [future.storedGrant] };
  const normalized = normalizeProjectOwnerState(state, { projectId: 'fixture-project' });
  assert.deepEqual(normalized, state);
  refused(() => verifyProjectOwnerDelegatedIntent({ ...future, intent: f.delegated, nowMs: NOW }),
    'PROJECT_OWNER_NOT_YET_VALID');
});

test('durable owner-state consistency rejects cross-project grants, duplicate IDs and malformed records', () => {
  const f = fixture(), original = { version: 1, binding: f.ownerBinding, grants: [f.storedGrant] };
  const mutations = [
    state => { state.version = 2; },
    state => { state.extra = 'unknown'; },
    state => { state.binding.projectId = 'another-project'; },
    state => { state.binding.status = 'pending'; },
    state => { state.binding.publicKey = 'not-a-key'; },
    state => { state.grants.push(clone(state.grants[0])); },
    state => { state.grants[0].projectId = 'another-project'; },
    state => { state.grants[0].grantId = 'different-id'; },
    state => { state.grants[0].status = 'pending'; },
    state => { state.grants[0].revision = 0; },
    state => { state.grants[0].proof.signature = 'bad-signature'; },
    state => { state.grants[0].proof.payload.projectId = 'another-project'; },
    state => { state.grants[0].proof.payload.ownerId = 'not-an-id'; },
    state => { state.grants[0].proof.payload.ownerBindingRevision = 0; },
    state => { state.grants[0].proof.payload.operations[0].actor.sessionUuid = OTHER; },
    state => { state.grants[0].proof.payload.operations[1].requestId = state.grants[0].proof.payload.operations[0].requestId; },
    state => { state.grants[0].proof.payload.expiresAtMs = state.grants[0].proof.payload.notBeforeMs; },
  ];
  for (const change of mutations) {
    const state = clone(original);
    change(state);
    assert.throws(() => normalizeProjectOwnerState(state, { projectId: 'fixture-project' }), error => {
      assert.equal(error.code, 'PROJECT_OWNER_STATE_INVALID');
      assert.equal(Object.hasOwn(error, 'details'), false);
      return true;
    });
  }
});

test('owner-state limit measures canonical UTF-8 bytes including metadata and all stored proofs', () => {
  const f = fixture();
  const state = { version: 1, binding: f.ownerBinding, grants: [clone(f.storedGrant)] };
  state.grants[0].proof.payload.operations[0].operands.padding = '';
  const room = PROJECT_OWNER_STATE_MAX_BYTES - Buffer.byteLength(canonicalJson(state), 'utf8');
  state.grants[0].proof.payload.operations[0].operands.padding =
    '€'.repeat(Math.floor(room / 3)) + 'a'.repeat(room % 3);
  assert.equal(Buffer.byteLength(canonicalJson(state), 'utf8'), 65536);
  assert.equal(PROJECT_OWNER_STATE_MAX_BYTES, 65536);
  const normalized = normalizeProjectOwnerState(state, { projectId: 'fixture-project' });
  assert.deepEqual(normalized, state);
  state.grants[0].proof.payload.operations[0].operands.padding += 'a';
  refused(() => normalizeProjectOwnerState(state, { projectId: 'fixture-project' }), 'PROJECT_OWNER_STATE_INVALID');
});

test('structural normalization does not turn a canonical but forged historical signature into authority', () => {
  const f = fixture(), wrong = fixture();
  const proof = signed(clone(f.grantProof.payload), wrong.keys.privateKey);
  const storedGrant = { ...f.storedGrant, proof };
  const state = { version: 1, binding: f.ownerBinding, grants: [storedGrant] };
  const normalized = normalizeProjectOwnerState(state, { projectId: 'fixture-project' });
  assert.deepEqual(normalized, state);
  refused(() => verifyProjectOwnerDelegatedIntent({
    ownerBinding: normalized.binding, storedGrant: normalized.grants[0],
    proof, intent: f.delegated, nowMs: NOW,
  }), 'PROJECT_OWNER_SIGNATURE_INVALID');
});

test('durable grant count is bounded by total bytes, without reusing the per-grant operation count as a new cap', () => {
  const f = fixture();
  const grants = Array.from({ length: 33 }, (_, i) => {
    const grantId = 'fixture-state-grant-' + i;
    const intent = { ...clone(f.delegated), requestId: 'fixture-state-request-' + i };
    const proof = signed({ ...f.grantProof.payload, grantId, operations: [intent] }, f.keys.privateKey);
    return { ...f.storedGrant, grantId, proof };
  });
  const state = { version: 1, binding: f.ownerBinding, grants };
  assert.ok(Buffer.byteLength(canonicalJson(state), 'utf8') < PROJECT_OWNER_STATE_MAX_BYTES);
  assert.equal(normalizeProjectOwnerState(state, { projectId: 'fixture-project' }).grants.length, 33);
});

test('owner intents preserve raw whitespace and embedded controls in existing request and actor text fields', () => {
  const f = fixture();
  for (const raw of [
    { requestId: ' request-1 ', name: ' Fixture owner ', role: ' owner role ' },
    { requestId: 'request\t1', name: 'Fixture\towner\nname', role: 'owner\u0001role' },
    { requestId: 'request\u0000key\u007f', name: 'Fixture\u0000owner\u007f', role: '\towner role\n' },
  ]) {
    const intent = { ...clone(f.intent), requestId: raw.requestId, actor: { sessionUuid: OWNER, name: raw.name, role: raw.role } };
    const payload = { ...f.ownerProof.payload, intent: clone(intent) };
    const proof = signed(payload, f.keys.privateKey);
    const result = verifyProjectOwnerIntent({ ...f.ownerOptions(), intent, proof });
    assert.deepEqual(result.intent, intent);
    assert.equal(result.canonicalPayload, canonicalJson(payload));
    assert.deepEqual(Buffer.from(result.intent.requestId, 'utf8'), Buffer.from(raw.requestId, 'utf8'));
    assert.deepEqual(Buffer.from(result.intent.actor.name, 'utf8'), Buffer.from(raw.name, 'utf8'));
    const rewritten = { ...intent, requestId: raw.requestId.trim().replace(/[\u0000-\u001f\u007f]/g, '') };
    refused(() => verifyProjectOwnerIntent({ ...f.ownerOptions(), intent: rewritten, proof }), 'PROJECT_OWNER_PROOF_MISMATCH');
  }
});

test('delegated intents and durable state preserve low-level Store project/request/actor strings exactly', () => {
  const f = fixture(), projectId = ' fixture\tproject ';
  const binding = { ...f.ownerBinding, projectId };
  const intent = {
    ...clone(f.delegated), projectId, requestId: ' delegated\trequest\u0000 ',
    actor: { sessionUuid: AGENT, name: ' Fixture\tdelegate ', role: ' role\u0001value ' },
  };
  const proof = signed({ ...f.grantProof.payload, projectId, operations: [clone(intent)] }, f.keys.privateKey);
  const storedGrant = { ...f.storedGrant, projectId, proof };
  const state = normalizeProjectOwnerState({ version: 1, binding, grants: [storedGrant] }, { projectId });
  assert.equal(state.binding.projectId, projectId);
  assert.deepEqual(state.grants[0].proof.payload.operations[0], intent);
  const result = verifyProjectOwnerDelegatedIntent({
    ownerBinding: state.binding, storedGrant: state.grants[0], proof, intent, nowMs: NOW,
  });
  assert.deepEqual(result.intent, intent);
  assert.equal(result.canonicalPayload, canonicalJson(proof.payload));
  refused(() => verifyProjectOwnerDelegatedIntent({
    ownerBinding: binding, storedGrant, proof, intent: { ...intent, requestId: intent.requestId.trim() }, nowMs: NOW,
  }), 'PROJECT_OWNER_PROOF_MISMATCH');
});

test('bootstrap request identity preserves its original raw key and project bytes', () => {
  const f = fixture();
  const expected = { ...f.expected, projectId: ' fixture\tproject ', requestId: ' bootstrap\u0001request ' };
  const proof = signed({ ...f.bootstrapProof.payload, ...expected }, f.keys.privateKey);
  const result = verifyProjectOwnerBootstrapProof({ ...f.bootstrapOptions(), expected, proof });
  assert.equal(result.projectId, expected.projectId);
  assert.equal(result.requestId, expected.requestId);
  assert.equal(result.canonicalPayload, canonicalJson(proof.payload));
  refused(() => verifyProjectOwnerBootstrapProof({
    ...f.bootstrapOptions(), proof, expected: { ...expected, requestId: expected.requestId.trim() },
  }), 'PROJECT_OWNER_PROOF_MISMATCH');
});

test('raw Store text remains nonblank and limited to 200 UTF-16 units while grant IDs stay normalized', () => {
  const f = fixture();
  const withField = (field, value) => {
    const intent = clone(f.intent);
    if (field === 'requestId' || field === 'projectId') intent[field] = value;
    else intent.actor[field] = value;
    const ownerBinding = { ...f.ownerBinding, projectId: intent.projectId };
    const proof = signed({ ...f.ownerProof.payload, intent: clone(intent) }, f.keys.privateKey);
    return { ownerBinding, proof, intent, nowMs: NOW };
  };
  for (const field of ['requestId', 'projectId', 'name', 'role']) {
    for (const value of [' ' + 'x'.repeat(198) + '\t', '🙂'.repeat(100)]) {
      const options = withField(field, value);
      assert.deepEqual(verifyProjectOwnerIntent(options).intent, options.intent);
    }
    for (const value of ['', ' \t\r\n ', 'x'.repeat(201), '🙂'.repeat(101)]) {
      refused(() => verifyProjectOwnerIntent(withField(field, value)), 'PROJECT_OWNER_INPUT_INVALID');
    }
  }
  const grant = f.replaceGrant({ ...f.grantProof.payload, grantId: ' grant-id ' });
  refused(() => verifyProjectOwnerGrantProof({
    ownerBinding: grant.ownerBinding, proof: grant.proof, nowMs: NOW,
  }), 'PROJECT_OWNER_INPUT_INVALID');
});


function deepOwnerOperand(depth) {
  const leaf = { value: 'retained value' };
  let value = leaf;
  for (let i = 0; i < depth; i++) value = { n: value };
  return { value, leaf };
}

function assertFrozenOwnerOperand(actual, original, depth) {
  for (let i = 0; i < depth; i++) {
    assert.notEqual(actual, original);
    assert.equal(Object.isFrozen(actual), true);
    assert.equal(Object.isFrozen(original), false);
    assert.equal(Object.keys(actual).length, 1);
    assert.equal(Object.hasOwn(actual, 'n'), true);
    actual = actual.n;
    original = original.n;
  }
  assert.notEqual(actual, original);
  assert.equal(Object.isFrozen(actual), true);
  assert.equal(Object.isFrozen(original), false);
  assert.equal(actual.value, 'retained value');
  assert.equal(original.value, 'retained value');
  assert.throws(() => { actual.value = 'changed result'; }, TypeError);
  original.value = 'changed input';
  assert.equal(actual.value, 'retained value');
}

test('durable owner state preserves and freezes 6000-level JSON within the canonical byte contract', () => {
  const f = fixture(), nested = deepOwnerOperand(6000);
  const intent = { ...f.delegated, operands: nested.value };
  const proof = signed({ ...f.grantProof.payload, operations: [intent] }, f.keys.privateKey);
  const state = { version: 1, binding: f.ownerBinding, grants: [{ ...f.storedGrant, proof }] };
  const before = canonicalJson(state, { maxBytes: PROJECT_OWNER_STATE_MAX_BYTES });
  assert.ok(Buffer.byteLength(before, 'utf8') < PROJECT_OWNER_STATE_MAX_BYTES);
  const result = normalizeProjectOwnerState(state, { projectId: f.ownerBinding.projectId });
  assert.equal(canonicalJson(result, { maxBytes: PROJECT_OWNER_STATE_MAX_BYTES }), before);
  assert.equal(canonicalJson(state, { maxBytes: PROJECT_OWNER_STATE_MAX_BYTES }), before);
  for (const value of [result, result.binding, result.grants, result.grants[0],
    result.grants[0].proof, result.grants[0].proof.payload,
    result.grants[0].proof.payload.operations, result.grants[0].proof.payload.operations[0]]) {
    assert.equal(Object.isFrozen(value), true);
  }
  assertFrozenOwnerOperand(result.grants[0].proof.payload.operations[0].operands, nested.value, 6000);
  assert.equal(nested.leaf.value, 'changed input');
});

test('owner verification returns the complete frozen 6000-level signed intent without changing inputs', () => {
  const f = fixture(), nested = deepOwnerOperand(6000);
  const intent = { ...f.intent, operands: nested.value };
  const proof = signed({ ...f.ownerProof.payload, intent }, f.keys.privateKey);
  const beforeIntent = canonicalJson(intent, { maxBytes: PROJECT_OWNER_STATE_MAX_BYTES });
  const beforeProof = canonicalJson(proof, { maxBytes: PROJECT_OWNER_STATE_MAX_BYTES });
  const beforePayload = canonicalJson(proof.payload, { maxBytes: PROJECT_OWNER_STATE_MAX_BYTES });
  assert.ok(Buffer.byteLength(beforeProof, 'utf8') < PROJECT_OWNER_STATE_MAX_BYTES);
  const result = verifyProjectOwnerIntent({ ...f.ownerOptions(), intent, proof });
  assert.equal(result.authorityKind, 'project_owner');
  assert.equal(result.ownerId, OWNER);
  assert.equal(result.validUntilMs, 3000);
  assert.equal(result.canonicalPayload, beforePayload);
  assert.equal(canonicalJson(result.intent, { maxBytes: PROJECT_OWNER_STATE_MAX_BYTES }), beforeIntent);
  assert.equal(canonicalJson(intent, { maxBytes: PROJECT_OWNER_STATE_MAX_BYTES }), beforeIntent);
  assert.equal(canonicalJson(proof, { maxBytes: PROJECT_OWNER_STATE_MAX_BYTES }), beforeProof);
  for (const value of [result, result.intent, result.intent.actor]) assert.equal(Object.isFrozen(value), true);
  assertFrozenOwnerOperand(result.intent.operands, nested.value, 6000);
  assert.equal(nested.leaf.value, 'changed input');
  assert.equal(result.canonicalPayload, beforePayload);
});

function administrativeFixture() {
  const f = fixture(), granteeKeys = generateKeyPairSync('ed25519');
  const granteePublicKey = granteeKeys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const grantProof = signed({ ...f.common('administrative-grant'),
    projectId: f.ownerBinding.projectId, ownerId: OWNER, ownerBindingRevision: 1,
    grantId: 'fixture-administrative-grant', granteeId: AGENT, granteePublicKey,
    operations: ['edit', 'reassign', 'release', 'role_policy_update'] }, f.keys.privateKey);
  const storedGrant = { projectId: f.ownerBinding.projectId, grantId: grantProof.payload.grantId,
    revision: 4, status: 'active', proof: grantProof };
  const intent = { ...clone(f.delegated), operation: 'edit', requestId: 'future-admin-request',
    operands: { targetId: 'future-task', expectedRevision: 19, assignmentId: 'assignment-19',
      assignmentGeneration: 3, input: { nextAction: 'Future exact work' } } };
  const execution = (value = intent, fields = {}, key = granteeKeys.privateKey) => signed({
    ...f.common('delegated-intent'), ownerId: OWNER, ownerBindingRevision: 1,
    grantId: storedGrant.grantId, grantRevision: storedGrant.revision,
    intent: clone(value), ...fields,
  }, key);
  const options = (value = intent) => ({ ownerBinding: f.ownerBinding, storedGrant,
    proof: execution(value), intent: value, nowMs: NOW });
  return { ...f, granteeKeys, granteePublicKey, grantProof, storedGrant, intent, execution, options };
}

test('administrative grants retain the project and grantee key while authorizing future signed requests', () => {
  const f = administrativeFixture();
  const definition = verifyProjectOwnerGrantProof({
    ownerBinding: f.ownerBinding, proof: f.grantProof, nowMs: NOW,
  });
  assert.equal(definition.mode, 'administrative');
  assert.equal(definition.granteePublicKey, f.granteePublicKey);
  assert.deepEqual(definition.operations, f.grantProof.payload.operations);
  const state = { version: 1, binding: f.ownerBinding, grants: [f.storedGrant] };
  assert.deepEqual(normalizeProjectOwnerState(state, { projectId: f.intent.projectId }), state);
  for (const requestId of ['future-one', 'future-two']) {
    const intent = { ...clone(f.intent), requestId, expectedPolicyRevision: 20,
      operands: { ...clone(f.intent.operands), input: { nextAction: requestId } } };
    const result = verifyProjectOwnerDelegatedIntent(f.options(intent));
    assert.equal(result.authorityKind, 'project_owner_delegation');
    assert.equal(result.mode, 'administrative');
    assert.equal(result.ownerId, OWNER);
    assert.equal(result.grantRevision, 4);
    assert.deepEqual(result.intent, intent);
    assert.equal(result.canonicalPayload, canonicalJson(f.execution(intent).payload));
    assert.throws(() => { result.intent.operands.input.nextAction = 'tamper'; }, TypeError);
  }
});

test('an administrative grant is not a bearer token and same UUID or name cannot replace the grantee signature', () => {
  const f = administrativeFixture();
  refused(() => verifyProjectOwnerDelegatedIntent({ ...f.options(), proof: f.grantProof }),
    'PROJECT_OWNER_PROOF_MISMATCH');
  refused(() => verifyProjectOwnerDelegatedIntent({
    ...f.options(), proof: f.execution(f.intent, {}, f.keys.privateKey),
  }), 'PROJECT_OWNER_SIGNATURE_INVALID');
  for (const change of [
    { actor: actor(OTHER, f.intent.actor.name) },
    { projectId: 'different-project' },
    { requestId: 'substituted-request' },
    { operation: 'release' },
    { expectedPolicyRevision: 8 },
    { operands: { ...clone(f.intent.operands), expectedRevision: 20 } },
  ]) {
    const intent = { ...clone(f.intent), ...change };
    refused(() => verifyProjectOwnerDelegatedIntent({ ...f.options(), intent }),
      'PROJECT_OWNER_PROOF_MISMATCH');
  }
  for (const intent of [
    { ...clone(f.intent), actor: actor(OTHER, f.intent.actor.name) },
    { ...clone(f.intent), projectId: 'different-project' },
  ]) refused(() => verifyProjectOwnerDelegatedIntent(f.options(intent)), 'PROJECT_OWNER_PROOF_MISMATCH');
});

test('administrative definitions reject wildcards, unknown operations, duplicate names and invalid keys', () => {
  const f = administrativeFixture();
  for (const operations of [[], ['*'], ['edit', 'edit'], ['technical_review'],
    ['author_acceptance'], ['finish'], ['launch'], ['delete'], [clone(f.intent)]]) {
    const proof = signed({ ...clone(f.grantProof.payload), operations }, f.keys.privateKey);
    refused(() => verifyProjectOwnerGrantProof({ ownerBinding: f.ownerBinding, proof, nowMs: NOW }),
      'PROJECT_OWNER_INPUT_INVALID');
  }
  const proof = signed({ ...clone(f.grantProof.payload), granteePublicKey: 'copied-uuid' }, f.keys.privateKey);
  refused(() => verifyProjectOwnerGrantProof({ ownerBinding: f.ownerBinding, proof, nowMs: NOW }),
    'PROJECT_OWNER_KEY_INVALID');
});

test('administrative execution binds current owner, registered grant revision, exact request and finite deadlines', () => {
  const f = administrativeFixture();
  for (const fields of [{ grantId: 'other' }, { grantRevision: 5 }, { ownerId: OTHER },
    { ownerBindingRevision: 2 }]) {
    refused(() => verifyProjectOwnerDelegatedIntent({ ...f.options(), proof: f.execution(f.intent, fields) }),
      'PROJECT_OWNER_PROOF_MISMATCH');
  }
  refused(() => verifyProjectOwnerDelegatedIntent({ ...f.options(),
    storedGrant: { ...f.storedGrant, status: 'revoked', revision: 5 } }), 'PROJECT_OWNER_GRANT_INACTIVE');
  refused(() => verifyProjectOwnerDelegatedIntent({ ...f.options(),
    ownerBinding: { ...f.ownerBinding, status: 'revoked' } }), 'PROJECT_OWNER_BINDING_INACTIVE');
  refused(() => verifyProjectOwnerDelegatedIntent({ ...f.options(), nowMs: 3000 }), 'PROJECT_OWNER_EXPIRED');
  refused(() => verifyProjectOwnerDelegatedIntent({ ...f.options(), nowMs: 999 }), 'PROJECT_OWNER_NOT_YET_VALID');
  const proof = f.execution(f.intent, { expiresAtMs: 2500 });
  assert.equal(verifyProjectOwnerDelegatedIntent({ ...f.options(), proof }).validUntilMs, 2500);
  refused(() => verifyProjectOwnerDelegatedIntent({ ...f.options(), proof, nowMs: 2500 }), 'PROJECT_OWNER_EXPIRED');
  const long = f.execution(f.intent, { expiresAtMs: 9000 });
  assert.equal(verifyProjectOwnerDelegatedIntent({ ...f.options(), proof: long }).validUntilMs, 3000);
});

test('administrative role changes cannot change owner control or install an unsigned coordinator bypass', () => {
  const f = administrativeFixture();
  for (const input of [{ projectOwner: { action: 'revoke', grantId: f.storedGrant.grantId, expectedGrantRevision: 4 } },
    { upsert: [], remove: [], coordinatorSessionUuids: [AGENT] }]) {
    const intent = { ...clone(f.intent), operation: 'role_policy_update', operands: { input } };
    refused(() => verifyProjectOwnerDelegatedIntent(f.options(intent)), 'PROJECT_OWNER_PROOF_MISMATCH');
  }
  const intent = { ...clone(f.intent), operation: 'role_policy_update',
    operands: { input: { upsert: [{ id: 'work', capacity: 2 }], remove: [] } } };
  assert.deepEqual(verifyProjectOwnerDelegatedIntent(f.options(intent)).intent, intent);
});

test('exact-intent grants keep their old contract and do not acquire autonomous grantee-key semantics', () => {
  const f = administrativeFixture(), old = fixture();
  const result = verifyProjectOwnerDelegatedIntent(old.delegatedOptions());
  assert.equal(Object.hasOwn(result, 'mode'), false);
  refused(() => verifyProjectOwnerDelegatedIntent({ ...f.options(),
    storedGrant: old.storedGrant, ownerBinding: old.ownerBinding }), 'PROJECT_OWNER_PROOF_MISMATCH');
});
