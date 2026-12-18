import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { canonicalJson } from '../src/canonical-json.mjs';
import {
  PROJECT_OWNER_SIGNATURE_DOMAIN,
  PROJECT_OWNER_SIGNATURE_VERSION,
} from '../src/project-owner.mjs';
import {
  captureProjectOwnerRequest,
  authorizeProjectOwnerRequest,
  projectOwnerCommitDeadline,
} from '../src/project-owner-store.mjs';

// Synthetic normalized requests and ephemeral keys only. These tests cover the
// pure adapter, not enrollment, actor authentication, workflow/assignment
// admission, request replay, storage, or the Store's final transaction fences.
const OWNER_ID = '11111111-1111-4111-8111-111111111111';
const EXECUTOR_ID = '22222222-2222-4222-8222-222222222222';
const PROJECT_ID = 'synthetic-owner-adapter-project';
const GRANT_ID = 'synthetic-owner-adapter-grant';
const MAX_BYTES = 64 * 1024;
const copy = value => JSON.parse(JSON.stringify(value));
const canonical = value => canonicalJson(value, { maxBytes: MAX_BYTES });
const sha256 = value => createHash('sha256').update(canonical(value)).digest('hex');

function signed(payload, privateKey) {
  return {
    payload: copy(payload),
    signature: sign(null, Buffer.from(canonical(payload), 'utf8'), privateKey).toString('base64url'),
  };
}

function fixture({
  delegated = false,
  projectId = PROJECT_ID,
  requestId = 'synthetic-request:renew',
  actor,
  operation = 'task.renew',
  operands = {
    taskId: 'synthetic-task:alpha',
    expectedRevision: 11,
    leaseMs: 2400,
    detail: { note: null, flags: [false, 0, 'synthetic'] },
  },
  expectedPolicyRevision = 7,
  includePolicyRevision = false,
  notBeforeMs = 1000,
  expiresAtMs = 5000,
} = {}) {
  const keyPair = generateKeyPairSync('ed25519');
  const selectedActor = copy(actor ?? {
    sessionUuid: delegated ? EXECUTOR_ID : OWNER_ID,
    name: delegated ? 'Synthetic executor' : 'Synthetic owner',
    role: delegated ? 'synthetic.worker' : null,
  });
  const request = {
    projectId, operation, actor: copy(selectedActor), ...copy(operands),
    ...(includePolicyRevision ? { expectedPolicyRevision } : {}),
  };
  const intent = {
    projectId, actor: copy(selectedActor), requestId, operation,
    expectedPolicyRevision, operands: copy(operands),
  };
  const ownerBinding = {
    projectId,
    ownerId: OWNER_ID,
    publicKey: keyPair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    revision: 3,
    status: 'active',
  };
  const common = {
    domain: PROJECT_OWNER_SIGNATURE_DOMAIN,
    version: PROJECT_OWNER_SIGNATURE_VERSION,
    kind: delegated ? 'grant' : 'intent',
    notBeforeMs, expiresAtMs,
  };
  const payload = delegated ? {
    ...common, projectId, ownerId: OWNER_ID, ownerBindingRevision: ownerBinding.revision,
    grantId: GRANT_ID, granteeId: selectedActor.sessionUuid, operations: [copy(intent)],
  } : {
    ...common, ownerId: OWNER_ID, ownerBindingRevision: ownerBinding.revision,
    intent: copy(intent),
  };
  const proof = signed(payload, keyPair.privateKey);
  const storedGrant = delegated ? {
    projectId, grantId: GRANT_ID, revision: 4, status: 'active', proof: copy(proof),
  } : null;
  const policyHeader = expectedPolicyRevision === null ? null : {
    revision: expectedPolicyRevision, roleCount: 0,
    coordinatorSessionUuids: [], preparationClaimRoleIds: [],
  };
  return {
    request, requestId, expectedPolicyRevision, intent, proof, ownerBinding,
    storedGrant, policyHeader, nowMs: 2000, privateKey: keyPair.privateKey,
  };
}

function captureOf(f, overrides = {}) {
  return captureProjectOwnerRequest({
    request: f.request, requestId: f.requestId,
    expectedPolicyRevision: f.expectedPolicyRevision, proof: f.proof, ...overrides,
  });
}

function authorize(f, capture = captureOf(f), overrides = {}) {
  return authorizeProjectOwnerRequest({
    capture, ownerBinding: f.ownerBinding, storedGrant: f.storedGrant,
    policyHeader: f.policyHeader, nowMs: f.nowMs, ...overrides,
  });
}

function refuses(action, code, label) {
  assert.throws(action, error => error?.code === code, label);
}

function assertFrozenTree(value) {
  if (value === null || typeof value !== 'object') return;
  assert.equal(Object.isFrozen(value), true);
  for (const child of Object.values(value)) assertFrozenTree(child);
}

function reverseKeys(value) {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reverseKeys(item)]));
}

function changedSignature(proof) {
  const result = copy(proof);
  const bytes = Buffer.from(result.signature, 'base64url');
  bytes[0] ^= 1;
  result.signature = bytes.toString('base64url');
  return result;
}

test('absent owner evidence preserves the legacy request and deadline path', () => {
  const request = { projectId: PROJECT_ID, untouched: { value: 1 } };
  const before = copy(request);
  assert.equal(captureProjectOwnerRequest({ request }), null);
  assert.equal(captureProjectOwnerRequest(), null);
  assert.deepEqual(request, before);
  assert.equal(Object.hasOwn(request, 'projectOwner'), false);
  assert.equal(authorizeProjectOwnerRequest(), null);
  assert.equal(authorizeProjectOwnerRequest({ capture: null }), null);
  assert.equal(projectOwnerCommitDeadline({ currentValidUntilMs: 3210 }), 3210);
  assert.equal(projectOwnerCommitDeadline({ authorization: null, currentValidUntilMs: 0 }), 0);
  assert.equal(projectOwnerCommitDeadline(), undefined);
});

test('capture maps every task and policy operand into exact canonical request evidence', () => {
  const cases = [
    fixture(),
    fixture({
      operation: 'role.policy.update',
      requestId: 'synthetic-request:policy',
      includePolicyRevision: true,
      operands: {
        delta: {
          upsert: [], remove: ['synthetic.retired'],
          coordinatorSessionUuids: [], preparationClaimRoleIds: [],
        },
        reason: 'Synthetic policy proposal',
        exactExtraOperand: { empty: '', zero: 0, disabled: false, absentValue: null },
      },
    }),
  ];
  for (const f of cases) {
    const captured = captureOf(f);
    assert.deepEqual(captured.intent, f.intent);
    assert.deepEqual(captured.canonicalRequest, {
      ...f.request,
      projectOwner: {
        proofDigest: sha256(f.proof),
        expectedPolicyRevision: f.expectedPolicyRevision,
        ownerId: OWNER_ID,
        ownerBindingRevision: 3,
        grantId: null,
      },
    });
    assert.equal(Object.hasOwn(captured.intent.operands, 'expectedPolicyRevision'), false);
    assert.deepEqual(authorize(f, captured).intent, f.intent);
  }
});

test('capture detaches and freezes inputs and proof identity is independent of JSON key order', () => {
  const f = fixture();
  const beforeRequest = copy(f.request);
  const beforeProof = copy(f.proof);
  const captured = captureOf(f);
  const reordered = captureOf(f, { request: reverseKeys(f.request), proof: reverseKeys(f.proof) });
  assert.equal(captured.proofDigest, sha256(f.proof));
  assert.equal(captured.proofDigest, reordered.proofDigest);
  assert.deepEqual(captured.canonicalRequest, reordered.canonicalRequest);
  assert.deepEqual(captured.intent, reordered.intent);
  assertFrozenTree(captured);
  assert.notEqual(captured.canonicalRequest.actor, f.request.actor);
  assert.notEqual(captured.proof.payload, f.proof.payload);
  f.request.actor.name = 'Changed caller object';
  f.request.detail.flags.push('Changed caller operand');
  f.proof.payload.intent.operands.leaseMs = 9999;
  assert.deepEqual(captured.canonicalRequest, {
    ...beforeRequest, projectOwner: reordered.canonicalRequest.projectOwner,
  });
  assert.deepEqual(captured.proof, beforeProof);
  assert.deepEqual(authorize(f, captured).intent, captured.intent);
  assert.throws(() => { captured.intent.operands.detail.flags.push('forbidden'); }, TypeError);
  assert.throws(() => { captured.canonicalRequest.projectOwner.ownerId = EXECUTOR_ID; }, TypeError);
});

test('capture binds claimed proof bytes before fresh signature, time and policy checks', () => {
  const f = fixture();
  assert.equal(authorize(f).authorityKind, 'project_owner');
  const invalidProof = changedSignature(f.proof);
  const capturedInvalid = captureOf(f, { proof: invalidProof });
  assert.equal(capturedInvalid.proofDigest, sha256(invalidProof));
  assert.notEqual(capturedInvalid.proofDigest, captureOf(f).proofDigest);
  refuses(() => authorize(f, capturedInvalid), 'PROJECT_OWNER_SIGNATURE_INVALID');

  const expired = fixture({ expiresAtMs: 1500 });
  const capturedExpired = captureOf(expired);
  assert.equal(capturedExpired.proofDigest, sha256(expired.proof));
  refuses(() => authorize(expired, capturedExpired), 'PROJECT_OWNER_EXPIRED');

  const captured = captureOf(f);
  refuses(() => authorize(f, captured, {
    policyHeader: { ...f.policyHeader, revision: 8 },
  }), 'ROLE_POLICY_REVISION_CONFLICT');
  assert.equal(authorize(f, captured).authorityKind, 'project_owner');
});

test('direct and registered delegated authorization preserve owner and real executor separately', () => {
  for (const delegated of [false, true]) {
    const f = fixture({ delegated });
    const captured = captureOf(f);
    const result = authorize(f, captured);
    const kind = delegated ? 'project_owner_delegation' : 'project_owner';
    assert.equal(captured.grantId, delegated ? GRANT_ID : null);
    assert.equal(captured.canonicalRequest.projectOwner.ownerId, OWNER_ID);
    assert.equal(captured.canonicalRequest.projectOwner.ownerBindingRevision, 3);
    assert.equal(captured.canonicalRequest.projectOwner.grantId, delegated ? GRANT_ID : null);
    assert.equal(captured.canonicalRequest.actor.sessionUuid, delegated ? EXECUTOR_ID : OWNER_ID);
    assert.deepEqual(result, {
      authorityKind: kind,
      intent: f.intent,
      executionInput: f.request.input,
      validUntilMs: 5000,
      audit: {
        authorityKind: kind, ownerId: OWNER_ID, ownerBindingRevision: 3,
        executorId: delegated ? EXECUTOR_ID : OWNER_ID,
        policyRevision: 7, proofDigest: sha256(f.proof), intentDigest: sha256(f.intent),
        ...(delegated ? { grantId: GRANT_ID, grantRevision: 4 } : {}),
      },
    });
    assertFrozenTree(result);
  }
  const directAsOtherActor = fixture({
    actor: { sessionUuid: EXECUTOR_ID, name: 'Synthetic other actor', role: null },
  });
  refuses(() => authorize(directAsOtherActor), 'PROJECT_OWNER_PROOF_MISMATCH');
});

test('a detached grant requires the exact current active stored proof', () => {
  const f = fixture({ delegated: true });
  const captured = captureOf(f);
  assert.equal(authorize(f, captured).authorityKind, 'project_owner_delegation');
  const cases = [
    [null, 'PROJECT_OWNER_INPUT_INVALID', 'no registered grant'],
    [{ ...f.storedGrant, status: 'revoked' }, 'PROJECT_OWNER_GRANT_INACTIVE', 'revoked grant'],
    [{ ...f.storedGrant, grantId: 'synthetic-other-grant' }, 'PROJECT_OWNER_GRANT_MISMATCH', 'wrong grant ID'],
    [{ ...f.storedGrant, projectId: 'synthetic-other-project' }, 'PROJECT_OWNER_GRANT_MISMATCH', 'wrong project'],
    [{
      ...f.storedGrant,
      proof: signed({ ...f.proof.payload, expiresAtMs: 6000 }, f.privateKey),
    }, 'PROJECT_OWNER_GRANT_MISMATCH', 'different valid signed proof'],
  ];
  for (const [storedGrant, code, label] of cases) {
    refuses(() => authorize(f, captured, { storedGrant }), code, label);
  }
});

test('fresh authorization rejects stale, revoked or mismatched current owner bindings', () => {
  const f = fixture();
  const captured = captureOf(f);
  assert.equal(authorize(f, captured).authorityKind, 'project_owner');
  const cases = [
    [{ ...f.ownerBinding, revision: 4 }, 'PROJECT_OWNER_PROOF_MISMATCH', 'binding revision changed'],
    [{ ...f.ownerBinding, status: 'revoked' }, 'PROJECT_OWNER_BINDING_INACTIVE', 'binding revoked'],
    [{ ...f.ownerBinding, projectId: 'synthetic-other-project' }, 'PROJECT_OWNER_PROOF_MISMATCH', 'wrong project'],
    [{ ...f.ownerBinding, ownerId: EXECUTOR_ID }, 'PROJECT_OWNER_PROOF_MISMATCH', 'owner identity changed'],
  ];
  for (const [ownerBinding, code, label] of cases) {
    refuses(() => authorize(f, captured, { ownerBinding }), code, label);
  }
});

test('fresh policy comparison uses the observed revision and the exact selected project', () => {
  const f = fixture();
  const captured = captureOf(f);
  const configuredHeader = {
    ...f.policyHeader,
    projectOwner: { version: 1, binding: copy(f.ownerBinding), grants: [] },
  };
  assert.equal(authorize(f, captured, { policyHeader: configuredHeader }).authorityKind, 'project_owner');
  const foreignHeader = copy(configuredHeader);
  foreignHeader.projectOwner.binding.projectId = 'synthetic-other-project';
  refuses(() => authorize(f, captured, { policyHeader: foreignHeader }), 'PROJECT_OWNER_STATE_INVALID');
  refuses(() => authorize(f, captured, {
    policyHeader: { ...configuredHeader, revision: 8 },
  }), 'ROLE_POLICY_REVISION_CONFLICT');
  refuses(() => authorize(f, captured, { policyHeader: null }), 'ROLE_POLICY_REVISION_CONFLICT');

  const absentPolicy = fixture({ expectedPolicyRevision: null, includePolicyRevision: true });
  assert.equal(authorize(absentPolicy).audit.policyRevision, null);
  refuses(() => authorize(absentPolicy, captureOf(absentPolicy), {
    policyHeader: f.policyHeader,
  }), 'ROLE_POLICY_REVISION_CONFLICT');
});

test('direct and delegated windows include notBefore and exclude expiresAt', () => {
  for (const delegated of [false, true]) {
    const f = fixture({ delegated });
    const captured = captureOf(f);
    assert.equal(authorize(f, captured, { nowMs: 1000 }).validUntilMs, 5000);
    assert.equal(authorize(f, captured, { nowMs: 4999 }).validUntilMs, 5000);
    refuses(() => authorize(f, captured, { nowMs: 999 }), 'PROJECT_OWNER_NOT_YET_VALID');
    refuses(() => authorize(f, captured, { nowMs: 5000 }), 'PROJECT_OWNER_EXPIRED');
  }
});

test('authorization refuses canonical request, intent, proof and capture identity tampering', () => {
  const f = fixture();
  const original = captureOf(f);
  assert.equal(authorize(f, original).authorityKind, 'project_owner');
  const cases = [
    ['canonical operand', value => { value.canonicalRequest.leaseMs += 1; }],
    ['intent operand', value => { value.intent.operands.leaseMs += 1; }],
    ['request ID', value => { value.intent.requestId = 'synthetic-other-request'; }],
    ['proof bytes', value => { value.proof.signature = changedSignature(value.proof).signature; }],
    ['proof digest', value => { value.proofDigest = '0'.repeat(64); }],
    ['lookup identity', value => { value.grantId = GRANT_ID; }],
    ['new unsigned operand', value => { value.canonicalRequest.extraOperand = true; }],
    ['both visible actors', value => {
      value.canonicalRequest.actor.sessionUuid = EXECUTOR_ID;
      value.intent.actor.sessionUuid = EXECUTOR_ID;
    }],
  ];
  for (const [label, mutate] of cases) {
    const tampered = copy(original);
    mutate(tampered);
    refuses(() => authorize(f, tampered), 'PROJECT_OWNER_PROOF_MISMATCH', label);
  }
  refuses(() => authorize(f, { ...copy(original), ignoredExtra: true }), 'PROJECT_OWNER_INPUT_INVALID');
});

test('all five captured owner evidence fields are exact and checked against the proof', () => {
  for (const delegated of [false, true]) {
    const f = fixture({ delegated });
    const original = captureOf(f);
    assert.equal(authorize(f, original).intent.actor.sessionUuid, f.request.actor.sessionUuid);
    const changes = {
      proofDigest: '0'.repeat(64),
      expectedPolicyRevision: 8,
      ownerId: EXECUTOR_ID,
      ownerBindingRevision: 4,
      grantId: delegated ? null : GRANT_ID,
    };
    for (const [field, replacement] of Object.entries(changes)) {
      const tampered = copy(original);
      tampered.canonicalRequest.projectOwner[field] = replacement;
      refuses(() => authorize(f, tampered), 'PROJECT_OWNER_PROOF_MISMATCH', field);
    }
    const extra = copy(original);
    extra.canonicalRequest.projectOwner.ignoredExtra = true;
    refuses(() => authorize(f, extra), 'PROJECT_OWNER_INPUT_INVALID');
    const missing = copy(original);
    delete missing.canonicalRequest.projectOwner.ownerId;
    refuses(() => authorize(f, missing), 'PROJECT_OWNER_INPUT_INVALID');
  }
});

test('exact input fields are retained or refused instead of silently rewritten or dropped', () => {
  const f = fixture({ includePolicyRevision: true });
  assert.equal(authorize(f).authorityKind, 'project_owner');
  refuses(() => captureOf(f, {
    request: { ...f.request, expectedPolicyRevision: 8 },
  }), 'PROJECT_OWNER_PROOF_MISMATCH');
  refuses(() => captureOf(f, { expectedPolicyRevision: 0 }), 'ROLE_POLICY_REVISION_REQUIRED');
  refuses(() => captureOf(f, {
    request: { ...f.request, projectOwner: {} },
  }), 'PROJECT_OWNER_INPUT_INVALID');
  refuses(() => captureOf(f, {
    request: { ...f.request, undefinedOperand: undefined },
  }), 'CANONICAL_JSON_INVALID');

  const extraPayloadProof = signed({ ...f.proof.payload, ignoredExtra: true }, f.privateKey);
  const extraPayloadCapture = captureOf(f, { proof: extraPayloadProof });
  refuses(() => authorize(f, extraPayloadCapture), 'PROJECT_OWNER_INPUT_INVALID');
  const extraActor = fixture({
    actor: { sessionUuid: OWNER_ID, name: 'Synthetic owner', role: null, ignoredExtra: true },
  });
  refuses(() => authorize(extraActor), 'PROJECT_OWNER_INPUT_INVALID');
});

test('faef raw Store project, request and actor text survive capture and authorization exactly', () => {
  const projectId = ' \tSynthetic project\nwith raw text \u0001 ';
  const requestId = ' \tSynthetic request\nwith raw text ';
  const actor = {
    sessionUuid: OWNER_ID,
    name: ' \tSynthetic owner\nname ',
    role: ' \tSynthetic role\n ',
  };
  const f = fixture({ projectId, requestId, actor });
  const captured = captureOf(f);
  const header = {
    ...f.policyHeader,
    projectOwner: { version: 1, binding: copy(f.ownerBinding), grants: [] },
  };
  const result = authorize(f, captured, { policyHeader: header });
  assert.equal(captured.canonicalRequest.projectId, projectId);
  assert.equal(captured.intent.requestId, requestId);
  assert.deepEqual(captured.canonicalRequest.actor, actor);
  assert.equal(result.intent.projectId, projectId);
  assert.equal(result.intent.requestId, requestId);
  assert.deepEqual(result.intent.actor, actor);
});

test('the finite commit deadline is a minimum and cannot extend an existing lease', () => {
  const authorization = authorize(fixture());
  for (const [currentValidUntilMs, expected] of [
    [undefined, 5000], [6000, 5000], [5000, 5000], [4000, 4000], [0, 0],
  ]) {
    assert.equal(projectOwnerCommitDeadline({ authorization, currentValidUntilMs }), expected);
  }
  for (const validUntilMs of [undefined, 0, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    refuses(() => projectOwnerCommitDeadline({
      authorization: { validUntilMs }, currentValidUntilMs: 4000,
    }), 'PROJECT_OWNER_INPUT_INVALID');
  }
  for (const currentValidUntilMs of [null, -1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    refuses(() => projectOwnerCommitDeadline({ authorization, currentValidUntilMs }), 'PROJECT_OWNER_INPUT_INVALID');
  }
});
