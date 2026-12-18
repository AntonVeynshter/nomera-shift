import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { canonicalJson } from '../src/canonical-json.mjs';
import { captureProjectOwnerPolicyRequest, planProjectOwnerPolicyUpdate } from '../src/project-owner-policy.mjs';
import { verifyProjectOwnerDelegatedIntent } from '../src/project-owner.mjs';
import { buildShortReceipt, normalizeProjectOwnerReceiptEvidence } from '../src/sqlite-short-receipt.mjs';

const PROJECT = 'owner-policy-author-tests';
const NOW = 2_000_000_000_000;
const OWNER = { sessionUuid: 'a1111111-1111-4111-8111-11111111111a', name: 'Synthetic owner', role: null };
const REGISTRAR = { sessionUuid: 'b2222222-2222-4222-8222-22222222222b', name: 'Synthetic registrar', role: null };
const EXECUTOR = { sessionUuid: 'c3333333-3333-4333-8333-33333333333c', name: 'Actual synthetic executor', role: null };
const clone = value => JSON.parse(JSON.stringify(value));
const fails = (work, code) => assert.throws(work, error => error?.code === code);
const frozen = value => {
  if (value !== null && typeof value === 'object') {
    assert.equal(Object.isFrozen(value), true);
    for (const item of Object.values(value)) frozen(item);
  }
};

function legacyHeader(revision = 7) {
  return { revision, roleCount: 3, coordinatorSessionUuids: [REGISTRAR.sessionUuid],
    preparationClaimRoleIds: ['shift.developer'] };
}

function fixture() {
  const keys = generateKeyPairSync('ed25519');
  const publicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  const binding = { projectId: PROJECT, ownerId: OWNER.sessionUuid,
    publicKey, revision: 2, status: 'active' };
  return { privateKey: keys.privateKey, publicKey, binding,
    header: { ...legacyHeader(), projectOwner: { version: 1, binding, grants: [] } } };
}

function proof(f, kind, values, window = {}) {
  const payload = { domain: 'shift.project-owner', version: 1, kind,
    notBeforeMs: NOW - 100, expiresAtMs: NOW + 10_000, ...window, ...clone(values) };
  return { payload,
    signature: sign(null, Buffer.from(canonicalJson(payload, { maxBytes: 65_536 })), f.privateKey).toString('base64url') };
}

function policyIntent(f, input, { actor = OWNER, requestId = 'owner-control',
  expectedPolicyRevision = f.header.revision } = {}) {
  return { projectId: PROJECT, actor: clone(actor), requestId, operation: 'role_policy_update',
    expectedPolicyRevision, operands: { input: clone(input) } };
}

function directProof(f, intent, window = {}) {
  return proof(f, 'intent', { ownerId: f.binding.ownerId,
    ownerBindingRevision: f.binding.revision, intent }, window);
}

function taskIntent(f, { requestId = 'delegated-action', expectedPolicyRevision = f.header.revision + 1,
  message = 'synthetic player-independent task action' } = {}) {
  return { projectId: PROJECT, actor: clone(EXECUTOR), requestId, operation: 'comment',
    expectedPolicyRevision, operands: { targetId: 'synthetic-task', expectedRevision: 3,
      assignmentId: null, input: { text: message } } };
}

function grantProof(f, grantId, operations, window = {}, bindingRevision = f.binding.revision) {
  return proof(f, 'grant', { projectId: PROJECT, ownerId: f.binding.ownerId,
    ownerBindingRevision: bindingRevision, grantId,
    granteeId: operations[0].actor.sessionUuid, operations }, window);
}

function stored(f, signed, { revision = 1, status = 'active' } = {}) {
  return { projectId: PROJECT, grantId: signed.payload.grantId, revision, status, proof: clone(signed) };
}

function control(f, input, { actor = OWNER, requestId = 'owner-control', header = f.header,
  signed, window = {} } = {}) {
  const intent = policyIntent(f, input, { actor, requestId, expectedPolicyRevision: header?.revision ?? null });
  const executionProof = signed ?? directProof(f, intent, window);
  return { intent, proof: executionProof, capture: captureProjectOwnerPolicyRequest({
    projectId: PROJECT, input, actor, requestId, expectedPolicyRevision: intent.expectedPolicyRevision,
    proof: executionProof,
  }) };
}

function bootstrap(f, { header = legacyHeader(), requestId = 'owner-bootstrap', window = {} } = {}) {
  const expectedPolicyRevision = header?.revision ?? null;
  const signed = proof(f, 'bootstrap', { projectId: PROJECT, ownerId: OWNER.sessionUuid,
    publicKey: f.publicKey, registrarActorId: REGISTRAR.sessionUuid, requestId, expectedPolicyRevision }, window);
  const args = { projectId: PROJECT, input: { projectOwner: { action: 'bootstrap' } },
    actor: REGISTRAR, requestId, expectedPolicyRevision, proof: signed };
  return { header, proof: signed, args, capture: captureProjectOwnerPolicyRequest(args),
    trustedBootstrap: { projectId: PROJECT, ownerId: OWNER.sessionUuid,
      publicKey: f.publicKey, registrarActorId: REGISTRAR.sessionUuid } };
}

function planBoot(b, changes = {}) {
  return planProjectOwnerPolicyUpdate({ capture: b.capture, header: b.header,
    trustedBootstrap: b.trustedBootstrap, nowMs: NOW, ...changes });
}

function plan(f, captured, changes = {}) {
  return planProjectOwnerPolicyUpdate({ capture: captured.capture, header: f.header, nowMs: NOW, ...changes });
}

function noWorkerDelta(result, before) {
  assert.equal(result.header.roleCount, before?.roleCount ?? 0);
  assert.deepEqual(result.header.coordinatorSessionUuids, before?.coordinatorSessionUuids ?? []);
  assert.deepEqual(result.header.preparationClaimRoleIds, before?.preparationClaimRoleIds ?? []);
  for (const name of ['upsert', 'remove', 'removedRoleIds', 'affectedRoleIds']) assert.deepEqual(result[name], []);
}

test('bootstrap capture builds a receipt with its original owner evidence and actual registrar', () => {
  for (const header of [null, legacyHeader(7)]) {
    const b = bootstrap(fixture(), { header }), result = planBoot(b);
    const request = b.capture.canonicalRequest, expectedPolicyRevision = header?.revision ?? null;
    const evidence = normalizeProjectOwnerReceiptEvidence(request.projectOwner);
    assert.deepEqual(evidence, request.projectOwner);
    assert.equal(evidence.expectedPolicyRevision, expectedPolicyRevision);
    assert.equal(evidence.ownerId, OWNER.sessionUuid);
    assert.equal(evidence.ownerBindingRevision, 1);
    assert.equal(evidence.grantId, null);
    assert.equal(evidence.proofDigest, result.audit.proofDigest);
    assert.equal(result.audit.ownerBindingRevision, evidence.ownerBindingRevision);
    assert.equal(result.audit.policyRevision, expectedPolicyRevision);
    const requestDigest = createHash('sha256')
      .update(canonicalJson(request, { maxBytes: 65_536 })).digest('hex');
    const fixtureEventSeq = 1;
    const receipt = buildShortReceipt({
      requestId: b.capture.requestId, digest: requestDigest, operation: request.operation,
      actorId: request.actor.sessionUuid, projectId: request.projectId,
      target: { kind: 'role_policy', id: request.projectId }, at: new Date(NOW).toISOString(),
      revision: result.header.revision, eventSeq: fixtureEventSeq,
      result: { policyRevision: result.header.revision },
      projectOwner: request.projectOwner,
    }, { reserveEventSequence: true });
    assert.deepEqual(receipt.projectOwner, evidence);
    assert.equal(receipt.requestId, b.capture.requestId);
    assert.equal(receipt.digest, requestDigest);
    assert.deepEqual(request.actor, REGISTRAR);
    assert.equal(receipt.actorId, REGISTRAR.sessionUuid);
    assert.equal(receipt.actorId, result.audit.executorId);
    assert.notEqual(receipt.actorId, receipt.projectOwner.ownerId);
    assert.equal(receipt.eventSeq, fixtureEventSeq);
    assert.equal(receipt.revision, result.header.revision);
    assert.equal(receipt.result.policyRevision, (expectedPolicyRevision ?? 0) + 1);
    frozen(b.capture);
    for (const change of [{ ownerBindingRevision: 2 }, { grantId: 'substituted-bootstrap-grant' }]) {
      const changed = clone(b.capture);
      Object.assign(changed.canonicalRequest.projectOwner, change);
      fails(() => planBoot(b, { capture: changed }), 'PROJECT_OWNER_PROOF_MISMATCH');
    }
  }
});

test('bootstrap from absent policy returns one owner binding with the actual registrar audit', () => {
  const f = fixture(), b = bootstrap(f, { header: null }), result = planBoot(b);
  assert.equal(result.header.revision, 1);
  assert.deepEqual(result.header.projectOwner, { version: 1, binding: { projectId: PROJECT,
    ownerId: OWNER.sessionUuid, publicKey: f.publicKey, revision: 1, status: 'active' }, grants: [] });
  assert.equal(result.audit.authorityKind, 'project_owner_bootstrap');
  assert.equal(result.audit.ownerId, OWNER.sessionUuid);
  assert.equal(result.audit.executorId, REGISTRAR.sessionUuid);
  assert.notEqual(result.audit.executorId, result.audit.ownerId);
  assert.equal(result.audit.ownerOperation, 'bootstrap');
  assert.equal(result.validUntilMs, b.proof.payload.expiresAtMs);
  noWorkerDelta(result, null);
  frozen(result);
});

test('bootstrap extends a legacy header without rewriting worker catalogue metadata', () => {
  const f = fixture(), b = bootstrap(f), before = clone(b.header), result = planBoot(b);
  assert.equal(result.header.revision, before.revision + 1);
  noWorkerDelta(result, before);
  assert.deepEqual(b.header, before);
  assert.equal(Object.hasOwn(b.header, 'projectOwner'), false);
  assert.notEqual(result.header.coordinatorSessionUuids, b.header.coordinatorSessionUuids);
});

test('bootstrap refuses missing setup and ordinary operands cannot carry a trust anchor or verified flag', () => {
  const b = bootstrap(fixture());
  assert.equal(planBoot(b).audit.ownerId, OWNER.sessionUuid);
  fails(() => planBoot(b, { trustedBootstrap: undefined }), 'PROJECT_OWNER_BOOTSTRAP_NOT_CONFIGURED');
  fails(() => planBoot(b, { trustedBootstrap: { ...b.trustedBootstrap, verified: true } }),
    'PROJECT_OWNER_INPUT_INVALID');
  fails(() => captureProjectOwnerPolicyRequest({ ...b.args,
    input: { projectOwner: { action: 'bootstrap', trustedBootstrap: b.trustedBootstrap } } }),
  'PROJECT_OWNER_INPUT_INVALID');
});

test('bootstrap verifies the selected trusted project, real registrar, owner identity and key', () => {
  const b = bootstrap(fixture()), other = fixture();
  assert.equal(planBoot(b).header.projectOwner.binding.status, 'active');
  for (const change of [{ projectId: 'different-project' }, { registrarActorId: EXECUTOR.sessionUuid }]) {
    fails(() => planBoot(b, { trustedBootstrap: { ...b.trustedBootstrap, ...change } }), 'NOT_AUTHORIZED');
  }
  fails(() => planBoot(b, { trustedBootstrap: { ...b.trustedBootstrap, publicKey: other.publicKey } }),
    'PROJECT_OWNER_SIGNATURE_INVALID');
  fails(() => planBoot(b, { trustedBootstrap: { ...b.trustedBootstrap, ownerId: EXECUTOR.sessionUuid } }),
    'PROJECT_OWNER_PROOF_MISMATCH');
});

test('bootstrap cannot replace an active or revoked existing owner under a fresh request ID', () => {
  const f = fixture(), b = bootstrap(f, { header: f.header, requestId: 'replacement-attempt' });
  for (const status of ['active', 'revoked']) {
    const header = clone(f.header);
    header.projectOwner.binding.status = status;
    fails(() => planBoot(b, { header }), 'PROJECT_OWNER_ALREADY_CONFIGURED');
  }
});

test('capture remains clock-free for historical lookup but expired bootstrap grants no fresh authority', () => {
  const b = bootstrap(fixture(), { window: { notBeforeMs: NOW - 200, expiresAtMs: NOW - 1 } });
  assert.equal(b.capture.bootstrapProof.payload.expiresAtMs, NOW - 1);
  frozen(b.capture);
  fails(() => planBoot(b), 'PROJECT_OWNER_EXPIRED');
});

test('grant registration advances policy once and the enumerated execution observes that resulting revision', () => {
  const f = fixture(), execution = taskIntent(f);
  const signed = grantProof(f, 'new-grant', [execution], { expiresAtMs: NOW + 3_000 });
  const input = { projectOwner: { action: 'grant', grantProof: signed } };
  const captured = control(f, input, { window: { expiresAtMs: NOW + 9_000 } });
  const before = clone(f.header), result = plan(f, captured);
  assert.equal(result.header.revision, before.revision + 1);
  assert.deepEqual(result.header.projectOwner.binding, before.projectOwner.binding);
  assert.deepEqual(result.header.projectOwner.grants, [stored(f, signed)]);
  assert.equal(result.audit.ownerId, OWNER.sessionUuid);
  assert.equal(result.audit.executorId, OWNER.sessionUuid);
  assert.equal(result.audit.targetGrantId, 'new-grant');
  assert.equal(result.audit.targetGrantRevision, 1);
  assert.equal(result.validUntilMs, NOW + 3_000);
  assert.deepEqual(f.header, before);
  noWorkerDelta(result, before);
  const verified = verifyProjectOwnerDelegatedIntent({ ownerBinding: result.header.projectOwner.binding,
    proof: signed, storedGrant: result.header.projectOwner.grants[0], intent: execution, nowMs: NOW });
  assert.equal(verified.intent.expectedPolicyRevision, result.header.revision);
  assert.equal(verified.intent.actor.sessionUuid, EXECUTOR.sessionUuid);
  frozen(result);
});

test('grant commit deadline cannot outlive either execution authority or the registered definition', () => {
  for (const [authorityMs, grantMs] of [[1_000, 4_000], [4_000, 1_000]]) {
    const f = fixture(), signed = grantProof(f, 'deadline-grant', [taskIntent(f)],
      { expiresAtMs: NOW + grantMs });
    const captured = control(f, { projectOwner: { action: 'grant', grantProof: signed } },
      { window: { expiresAtMs: NOW + authorityMs } });
    assert.equal(plan(f, captured).validUntilMs, NOW + Math.min(authorityMs, grantMs));
  }
});

test('a future grant can be registered but cannot execute before its signed start', () => {
  const f = fixture(), execution = taskIntent(f);
  const signed = grantProof(f, 'future-grant', [execution],
    { notBeforeMs: NOW + 1_000, expiresAtMs: NOW + 4_000 });
  const result = plan(f, control(f, { projectOwner: { action: 'grant', grantProof: signed } }));
  const options = { ownerBinding: result.header.projectOwner.binding, proof: signed,
    storedGrant: result.header.projectOwner.grants[0], intent: execution };
  fails(() => verifyProjectOwnerDelegatedIntent({ ...options, nowMs: NOW }), 'PROJECT_OWNER_NOT_YET_VALID');
  assert.equal(verifyProjectOwnerDelegatedIntent({ ...options, nowMs: NOW + 1_000 }).grantId, 'future-grant');
});

test('a signed definition alone is not registration authority and an unregistered execution grant is refused', () => {
  const f = fixture(), definition = grantProof(f, 'target-definition', [taskIntent(f)]);
  const input = { projectOwner: { action: 'grant', grantProof: definition } };
  fails(() => captureProjectOwnerPolicyRequest({ projectId: PROJECT, input, actor: OWNER,
    requestId: 'missing-authority', expectedPolicyRevision: f.header.revision }), 'NOT_AUTHORIZED');
  const intent = policyIntent(f, input, { actor: EXECUTOR, requestId: 'delegated-registration' });
  const authority = grantProof(f, 'registration-authority', [intent]);
  const captured = control(f, input, { actor: EXECUTOR, requestId: intent.requestId, signed: authority });
  const registeredHeader = clone(f.header);
  registeredHeader.projectOwner.grants.push(stored(f, authority));
  assert.equal(plan(f, captured, { header: registeredHeader }).audit.executorId, EXECUTOR.sessionUuid);
  assert.throws(() => plan(f, captured), error =>
    ['CANONICAL_JSON_INVALID', 'PROJECT_OWNER_GRANT_NOT_FOUND', 'PROJECT_OWNER_GRANT_MISMATCH'].includes(error?.code));
});

test('fresh registration cannot reuse active or revoked grant IDs even with the original valid proof', () => {
  const f = fixture(), definition = grantProof(f, 'never-reuse', [taskIntent(f)]);
  const captured = control(f, { projectOwner: { action: 'grant', grantProof: definition } },
    { requestId: 'new-registration-request' });
  assert.equal(plan(f, captured).audit.targetGrantId, 'never-reuse');
  for (const status of ['active', 'revoked']) {
    const header = clone(f.header);
    header.projectOwner.grants.push(stored(f, definition, { revision: 3, status }));
    fails(() => plan(f, captured, { header }), 'PROJECT_OWNER_GRANT_EXISTS');
  }
});

test('revocation retains exact signed history and other grants while incrementing only the targeted grant', () => {
  const f = fixture();
  const active = grantProof(f, 'target', [taskIntent(f)]);
  const history = grantProof(f, 'historical', [taskIntent(f, { requestId: 'old-use' })],
    { notBeforeMs: NOW - 3_000, expiresAtMs: NOW - 2_000 }, 1);
  f.header.projectOwner.grants = [stored(f, active, { revision: 4 }),
    stored(f, history, { revision: 7, status: 'revoked' })];
  const before = clone(f.header), captured = control(f,
    { projectOwner: { action: 'revoke', grantId: 'target', expectedGrantRevision: 4 } });
  const result = plan(f, captured);
  assert.equal(result.header.revision, before.revision + 1);
  assert.deepEqual(result.header.projectOwner.grants[0],
    { ...before.projectOwner.grants[0], revision: 5, status: 'revoked' });
  assert.deepEqual(result.header.projectOwner.grants[1], before.projectOwner.grants[1]);
  assert.equal(result.audit.targetGrantRevision, 5);
  assert.equal(result.audit.targetGrantId, 'target');
  assert.deepEqual(f.header, before);
  noWorkerDelta(result, before);
});

test('revocation requires an existing active target and its exact observed grant revision', () => {
  const f = fixture(), signed = grantProof(f, 'target', [taskIntent(f)]);
  f.header.projectOwner.grants.push(stored(f, signed, { revision: 4 }));
  const valid = { projectOwner: { action: 'revoke', grantId: 'target', expectedGrantRevision: 4 } };
  assert.equal(plan(f, control(f, valid)).audit.targetGrantRevision, 5);
  fails(() => plan(f, control(f, { projectOwner: { ...valid.projectOwner, expectedGrantRevision: 3 } })),
    'PROJECT_OWNER_GRANT_REVISION_CONFLICT');
  fails(() => plan(f, control(f, { projectOwner: { ...valid.projectOwner, grantId: 'missing' } })),
    'PROJECT_OWNER_GRANT_NOT_FOUND');
  const revoked = clone(f.header);
  revoked.projectOwner.grants[0].status = 'revoked';
  fails(() => plan(f, control(f, valid), { header: revoked }), 'PROJECT_OWNER_GRANT_INACTIVE');
});

test('delegated revocation records the owner, actual executor, authority grant and target separately', () => {
  const f = fixture(), target = grantProof(f, 'target', [taskIntent(f)]);
  const input = { projectOwner: { action: 'revoke', grantId: 'target', expectedGrantRevision: 2 } };
  const intent = policyIntent(f, input, { actor: EXECUTOR, requestId: 'delegated-revoke' });
  const authority = grantProof(f, 'may-revoke-target', [intent]);
  f.header.projectOwner.grants = [stored(f, authority, { revision: 3 }), stored(f, target, { revision: 2 })];
  const captured = control(f, input, { actor: EXECUTOR, requestId: intent.requestId, signed: authority });
  const result = plan(f, captured);
  assert.equal(result.audit.authorityKind, 'project_owner_delegation');
  assert.equal(result.audit.ownerId, OWNER.sessionUuid);
  assert.equal(result.audit.executorId, EXECUTOR.sessionUuid);
  assert.equal(result.audit.grantId, 'may-revoke-target');
  assert.equal(result.audit.grantRevision, 3);
  assert.equal(result.audit.targetGrantId, 'target');
  assert.equal(result.header.projectOwner.grants[0].status, 'active');
  assert.equal(result.header.projectOwner.grants[1].status, 'revoked');
  const revokedAuthority = clone(f.header);
  revokedAuthority.projectOwner.grants[0].status = 'revoked';
  fails(() => plan(f, captured, { header: revokedAuthority }), 'PROJECT_OWNER_GRANT_INACTIVE');
});

test('fresh changes refuse stale policy, inactive binding and an obsolete binding revision', () => {
  const f = fixture(), signed = grantProof(f, 'target', [taskIntent(f)]);
  const captured = control(f, { projectOwner: { action: 'grant', grantProof: signed } });
  assert.equal(plan(f, captured).header.revision, f.header.revision + 1);
  fails(() => plan(f, captured, { header: { ...f.header, revision: f.header.revision + 1 } }),
    'ROLE_POLICY_REVISION_CONFLICT');
  const revoked = clone(f.header);
  revoked.projectOwner.binding.status = 'revoked';
  fails(() => plan(f, captured, { header: revoked }), 'PROJECT_OWNER_BINDING_INACTIVE');
  const changed = clone(f.header);
  changed.projectOwner.binding.revision++;
  fails(() => plan(f, captured, { header: changed }), 'PROJECT_OWNER_PROOF_MISMATCH');
});

test('capturing a request does not authorize expired or not-yet-valid owner execution', () => {
  for (const [window, error] of [
    [{ notBeforeMs: NOW - 200, expiresAtMs: NOW - 1 }, 'PROJECT_OWNER_EXPIRED'],
    [{ notBeforeMs: NOW + 1, expiresAtMs: NOW + 200 }, 'PROJECT_OWNER_NOT_YET_VALID'],
  ]) {
    const f = fixture(), definition = grantProof(f, 'target', [taskIntent(f)]);
    const captured = control(f, { projectOwner: { action: 'grant', grantProof: definition } }, { window });
    assert.equal(captured.capture.action, 'grant');
    fails(() => plan(f, captured), error);
  }
});

test('post-capture request, request ID and claimed owner substitutions cannot change a signed operation', () => {
  const f = fixture(), definition = grantProof(f, 'target', [taskIntent(f)]);
  const valid = control(f, { projectOwner: { action: 'grant', grantProof: definition } });
  assert.equal(plan(f, valid).audit.targetGrantId, 'target');
  const differentInput = clone(valid.capture);
  differentInput.canonicalRequest.input.projectOwner.grantProof.payload.grantId = 'substituted';
  fails(() => planProjectOwnerPolicyUpdate({ capture: differentInput, header: f.header, nowMs: NOW }),
    'PROJECT_OWNER_PROOF_MISMATCH');
  const differentRequest = clone(valid.capture);
  differentRequest.requestId = 'different-request';
  fails(() => planProjectOwnerPolicyUpdate({ capture: differentRequest, header: f.header, nowMs: NOW }),
    'PROJECT_OWNER_PROOF_MISMATCH');
  const differentOwner = clone(valid.capture);
  differentOwner.canonicalRequest.projectOwner.ownerId = EXECUTOR.sessionUuid;
  differentOwner.authorizationCapture.canonicalRequest.projectOwner.ownerId = EXECUTOR.sessionUuid;
  fails(() => planProjectOwnerPolicyUpdate({ capture: differentOwner, header: f.header, nowMs: NOW }),
    'PROJECT_OWNER_PROOF_MISMATCH');
});

test('capture detaches caller input and proofs and the resulting plan is deeply immutable', () => {
  const f = fixture(), definition = grantProof(f, 'immutable', [taskIntent(f)]);
  const input = { projectOwner: { action: 'grant', grantProof: definition } };
  const originalProof = clone(definition), captured = control(f, input);
  input.projectOwner.grantProof.payload.operations[0].operands.input.text = 'changed after capture';
  captured.proof.payload.expiresAtMs = NOW - 1;
  frozen(captured.capture);
  const result = plan(f, captured);
  assert.deepEqual(result.header.projectOwner.grants[0].proof, originalProof);
  frozen(result);
  assert.throws(() => result.header.projectOwner.grants.push({}), TypeError);
});

test('owner operations reject mixed worker deltas, caller-owned durable state and malformed revoke selectors', () => {
  const f = fixture(), b = bootstrap(f);
  for (const input of [
    { projectOwner: { action: 'bootstrap' }, upsert: [] },
    { projectOwner: { action: 'bootstrap', binding: f.binding } },
    { projectOwner: { action: 'grant' } },
    { projectOwner: { action: 'revoke', grantId: ' target ', expectedGrantRevision: 1 } },
    { projectOwner: { action: 'revoke', grantId: 'target', expectedGrantRevision: 0 } },
  ]) {
    fails(() => captureProjectOwnerPolicyRequest({ ...b.args, input }), 'PROJECT_OWNER_INPUT_INVALID');
  }
});

test('registration refuses whole-state overflow without dropping historical grants to make space', () => {
  const f = fixture();
  let overflowing;
  for (let index = 0; index < 40; index++) {
    const id = 'bounded-' + String(index).padStart(2, '0');
    const signed = grantProof(f, id, [taskIntent(f, { requestId: 'request-' + index, message: 'x'.repeat(4_096) })]);
    const candidate = { ...f.header.projectOwner, grants: [...f.header.projectOwner.grants, stored(f, signed)] };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') > 65_536) {
      overflowing = signed;
      break;
    }
    f.header.projectOwner = candidate;
  }
  assert.ok(overflowing);
  assert.ok(f.header.projectOwner.grants.length > 0);
  const before = clone(f.header);
  const captured = control(f, { projectOwner: { action: 'grant', grantProof: overflowing } });
  fails(() => plan(f, captured), 'PROJECT_OWNER_STATE_INVALID');
  assert.deepEqual(f.header, before);
});

test('safe-integer exhaustion refuses policy and grant revision advances before producing a plan', () => {
  const f = fixture();
  const b = bootstrap(f, { header: legacyHeader(Number.MAX_SAFE_INTEGER) });
  fails(() => planBoot(b), 'REVISION_EXHAUSTED');
  const signed = grantProof(f, 'exhausted-target', [taskIntent(f)]);
  f.header.projectOwner.grants.push(stored(f, signed, { revision: Number.MAX_SAFE_INTEGER }));
  const captured = control(f, { projectOwner: { action: 'revoke', grantId: 'exhausted-target',
    expectedGrantRevision: Number.MAX_SAFE_INTEGER } });
  fails(() => plan(f, captured), 'REVISION_EXHAUSTED');
});
