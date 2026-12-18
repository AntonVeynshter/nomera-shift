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
} from '../src/project-owner-store.mjs';

// Pure source-author cases with ephemeral keys and synthetic inputs. They do not
// execute Store, perform replay, enroll an owner, validate a runner's provenance,
// create a reservation, inspect a machine, or admit/spawn a native operation.
const OWNER = '11111111-1111-4111-8111-111111111111';
const EXECUTOR = '22222222-2222-4222-8222-222222222222';
const OTHER = '33333333-3333-4333-8333-333333333333';
const PROJECT = 'synthetic-owner-derived-project';
const TASK = 'synthetic-task:derived';
const RUN = 'synthetic-run:derived';
const ASSIGNMENT = 'synthetic-assignment:derived';
const GRANT = 'synthetic-owner-derived-grant';
const REF = '.nomera-shift/operations/synthetic-run/reservation.json';
const NEXT = 'Inspect the existing synthetic operation.';
const copy = value => JSON.parse(JSON.stringify(value));
const canonical = value => canonicalJson(value, { maxBytes: 64 * 1024 });
const digest = value => createHash('sha256').update(canonical(value)).digest('hex');

function signed(payload, privateKey) {
  return {
    payload: copy(payload),
    signature: sign(null, Buffer.from(canonical(payload), 'utf8'), privateKey).toString('base64url'),
  };
}

function fixture(operation, {
  delegated = false, publicInput, mutateBeforeSign, expiresAtMs = 5000,
} = {}) {
  const keys = generateKeyPairSync('ed25519');
  const actor = {
    sessionUuid: delegated ? EXECUTOR : OWNER,
    name: delegated ? 'Synthetic executor' : 'Synthetic owner',
    role: delegated ? 'synthetic.worker' : null,
  };
  const stable = {
    projectId: PROJECT, taskId: TASK, attemptId: 'synthetic-attempt:derived',
    resourceId: 'synthetic-resource:derived', taskRevision: 11,
    assignmentId: ASSIGNMENT, initiatingSessionId: actor.sessionUuid,
    shiftVersion: 'synthetic-release:1', commandRef: 'commands/synthetic.json',
    commandDigest: 'a'.repeat(64),
  };
  const inspection = {
    schemaVersion: 1, ...stable, runId: RUN, state: 'running', runnerState: 'running',
    createdAt: '2026-01-01T00:00:00.000Z', startedAt: '2026-01-01T00:00:01.000Z',
    finishedAt: null, observedAt: '2026-01-01T00:00:02.000Z', receiptRef: REF,
    instance: { runnerKind: 'local', runnerId: 'synthetic-runner',
      processId: 17, startFingerprint: 'synthetic-original-instance' },
    observationRef: 'details:synthetic-original', blocker: null,
  };
  const reservation = {
    schemaVersion: 1, ...stable, runId: RUN, requestDigest: digest(stable),
    state: 'reserved', createdAt: '2026-01-01T00:00:00.000Z',
    observedAt: '2026-01-01T00:00:00.001Z', startedAt: null, finishedAt: null,
    instance: {}, receiptRef: REF, snapshotRef: '.nomera-shift/operations/synthetic-run/receipt.json',
    logRef: '.nomera-shift/operations/synthetic-run/stdout.log',
    stderrRef: '.nomera-shift/operations/synthetic-run/stderr.log',
    detailsRef: REF, resultRef: 'results/synthetic.json', expectedArtifacts: [], outcome: null,
  };
  const run = {
    runId: RUN, attemptId: stable.attemptId, resourceId: stable.resourceId,
    receiptRef: REF, instance: copy(inspection.instance), shiftVersion: stable.shiftVersion,
  };
  const input = operation === 'launch' ? { reservation }
    : operation === 'wait' ? { run, nextAction: NEXT, release: false, inspection }
      : operation === 'resume' ? { inspection }
        : { title: ' \tExact synthetic title\n ', detail: { disabled: false, count: 0 } };
  const requestId = 'synthetic-owner-request:' + operation;
  const request = { projectId: PROJECT, operation, targetId: TASK, actor: copy(actor),
    expectedRevision: 11, assignmentId: ASSIGNMENT, assignmentGeneration: 3, input };
  if (mutateBeforeSign) mutateBeforeSign(request);
  const callerInput = operation === 'wait'
    ? copy(publicInput ?? { runId: RUN, next: NEXT }) : undefined;
  // The signer fixture states the ten-field contract explicitly; it does not use
  // the adapter to manufacture the expected signed projection.
  const r = request.input.reservation;
  const semanticInput = operation === 'launch' ? { reservation: {
    projectId: r.projectId, taskId: r.taskId, attemptId: r.attemptId,
    resourceId: r.resourceId, taskRevision: r.taskRevision,
    assignmentId: r.assignmentId, initiatingSessionId: r.initiatingSessionId,
    shiftVersion: r.shiftVersion, commandRef: r.commandRef, commandDigest: r.commandDigest,
  } } : operation === 'wait' ? copy(callerInput)
    : operation === 'resume' ? {} : copy(request.input);
  const { projectId, operation: requestOperation, actor: requestActor, ...operands } = request;
  const intent = {
    projectId, actor: copy(requestActor), requestId, operation: requestOperation,
    expectedPolicyRevision: 7, operands: { ...copy(operands), input: semanticInput },
  };
  const ownerBinding = {
    projectId: PROJECT, ownerId: OWNER,
    publicKey: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    revision: 3, status: 'active',
  };
  const common = {
    domain: PROJECT_OWNER_SIGNATURE_DOMAIN, version: PROJECT_OWNER_SIGNATURE_VERSION,
    kind: delegated ? 'grant' : 'intent', notBeforeMs: 1000, expiresAtMs,
  };
  const payload = delegated ? {
    ...common, projectId: PROJECT, ownerId: OWNER, ownerBindingRevision: 3,
    grantId: GRANT, granteeId: actor.sessionUuid, operations: [copy(intent)],
  } : { ...common, ownerId: OWNER, ownerBindingRevision: 3, intent: copy(intent) };
  const proof = signed(payload, keys.privateKey);
  return {
    request, requestId, intent, proof, ownerBinding, expectedPolicyRevision: 7,
    ...(callerInput === undefined ? {} : { publicInput: callerInput }),
    storedGrant: delegated
      ? { projectId: PROJECT, grantId: GRANT, revision: 4, status: 'active', proof: copy(proof) }
      : null,
    policyHeader: { revision: 7, roleCount: 0,
      coordinatorSessionUuids: [], preparationClaimRoleIds: [] },
    nowMs: 2000,
  };
}

function capture(f, overrides = {}) {
  return captureProjectOwnerRequest({
    request: f.request, requestId: f.requestId,
    expectedPolicyRevision: f.expectedPolicyRevision, proof: f.proof,
    ...(Object.hasOwn(f, 'publicInput') ? { publicInput: f.publicInput } : {}),
    ...overrides,
  });
}

function authorize(f, captured = capture(f), overrides = {}) {
  return authorizeProjectOwnerRequest({
    capture: captured, ownerBinding: f.ownerBinding, storedGrant: f.storedGrant,
    policyHeader: f.policyHeader, nowMs: f.nowMs, ...overrides,
  });
}

function refuses(action, code, label) {
  assert.throws(action, error => error?.code === code, label);
}

function frozenTree(value) {
  if (value === null || typeof value !== 'object') return;
  assert.equal(Object.isFrozen(value), true);
  for (const child of Object.values(value)) frozenTree(child);
}

test('direct and registered delegated derived intents return full frozen execution separately', () => {
  for (const operation of ['launch', 'wait', 'resume']) {
    for (const delegated of [false, true]) {
      const f = fixture(operation, { delegated });
      const captured = capture(f);
      const result = authorize(f, captured);
      assert.deepEqual(Object.keys(captured).sort(), [
        'canonicalRequest', 'executionRequest', 'grantId', 'intent', 'proof', 'proofDigest',
      ]);
      assert.deepEqual(captured.intent, f.intent);
      assert.deepEqual(captured.executionRequest, f.request);
      assert.deepEqual(captured.canonicalRequest.input, f.intent.operands.input);
      assert.deepEqual(result.executionInput, f.request.input);
      assert.notDeepEqual(result.executionInput, result.intent.operands.input);
      assert.equal(result.authorityKind, delegated ? 'project_owner_delegation' : 'project_owner');
      assert.equal(result.audit.ownerId, OWNER);
      assert.equal(result.audit.executorId, delegated ? EXECUTOR : OWNER);
      assert.equal(result.audit.proofDigest, digest(f.proof));
      assert.equal(result.audit.intentDigest, digest(f.intent));
      assert.equal(result.validUntilMs, 5000);
      frozenTree(captured);
      frozenTree(result);
    }
  }
});

test('no-proof requests bypass semantic projection and keep the caller object unchanged', () => {
  const request = { operation: 'wait', input: { arbitraryLegacyValue: true } };
  const before = copy(request);
  assert.equal(captureProjectOwnerRequest({
    request, publicInput: { malformedOwnerOnlyMetadata: true },
  }), null);
  assert.equal(captureProjectOwnerRequest({ publicInput: null }), null);
  assert.deepEqual(request, before);
  assert.equal(authorizeProjectOwnerRequest({ capture: null }), null);
});

test('nonderived owner requests retain their exact canonical input and actual context', () => {
  const f = fixture('edit');
  const captured = capture(f);
  assert.deepEqual(captured.canonicalRequest, {
    ...f.request, projectOwner: {
      proofDigest: digest(f.proof), expectedPolicyRevision: 7,
      ownerId: OWNER, ownerBindingRevision: 3, grantId: null,
    },
  });
  assert.deepEqual(captured.intent, f.intent);
  assert.deepEqual(authorize(f, captured).executionInput, f.request.input);
  assert.equal(captured.canonicalRequest.input.title, ' \tExact synthetic title\n ');
});

test('launch proof binds exact command bytes, release and stable launch selectors', () => {
  const f = fixture('launch');
  const mutations = [
    ['command bytes', r => { r.input.reservation.commandDigest = 'b'.repeat(64); }],
    ['release', r => { r.input.reservation.shiftVersion = 'synthetic-release:2'; }],
    ['command reference', r => { r.input.reservation.commandRef = 'commands/other.json'; }],
    ['attempt', r => { r.input.reservation.attemptId = 'synthetic-attempt:other'; }],
    ['resource', r => { r.input.reservation.resourceId = 'synthetic-resource:other'; }],
  ];
  for (const [label, mutate] of mutations) {
    const changed = copy(f.request);
    mutate(changed);
    refuses(() => authorize(f, capture(f, { request: changed })),
      'PROJECT_OWNER_PROOF_MISMATCH', label);
  }
});

test('a valid launch signature cannot authorize reservation pins from another request', () => {
  const mutations = [
    ['project', r => { r.input.reservation.projectId = 'synthetic-other-project'; }],
    ['task', r => { r.input.reservation.taskId = 'synthetic-task:other'; }],
    ['revision', r => { r.input.reservation.taskRevision = 12; }],
    ['assignment', r => { r.input.reservation.assignmentId = 'synthetic-assignment:other'; }],
    ['actual initiator', r => { r.input.reservation.initiatingSessionId = OTHER; }],
  ];
  for (const [label, mutateBeforeSign] of mutations) {
    // This proof genuinely signs the inconsistent reservation. The adapter must
    // still bind its stable identity to the actual surrounding Store request.
    const f = fixture('launch', { mutateBeforeSign });
    const captured = capture(f);
    refuses(() => authorize(f, captured), 'PROJECT_OWNER_PROOF_MISMATCH', label);
  }
});

test('capture precedes fresh signature, clock and execution binding validation', () => {
  const f = fixture('wait');
  const changed = copy(f.request);
  changed.input.nextAction = 'Different unsigned execution action';
  const captured = capture(f, { request: changed });
  assert.deepEqual(captured.intent, f.intent);
  refuses(() => authorize(f, captured), 'PROJECT_OWNER_PROOF_MISMATCH');

  const expired = fixture('resume', { expiresAtMs: 1500 });
  assert.deepEqual(capture(expired).intent, expired.intent);
  refuses(() => authorize(expired), 'PROJECT_OWNER_EXPIRED');

  const invalidProof = copy(f.proof);
  const bytes = Buffer.from(invalidProof.signature, 'base64url');
  bytes[0] ^= 1;
  invalidProof.signature = bytes.toString('base64url');
  const invalid = capture(f, { proof: invalidProof });
  assert.equal(invalid.proofDigest, digest(invalidProof));
  refuses(() => authorize(f, invalid), 'PROJECT_OWNER_SIGNATURE_INVALID');
});

test('observation-only changes preserve semantic identity and retain their full snapshots', () => {
  for (const operation of ['launch', 'wait', 'resume']) {
    const f = fixture(operation);
    const changed = copy(f.request);
    const observed = operation === 'launch' ? changed.input.reservation : changed.input.inspection;
    observed.observedAt = '2026-01-01T00:09:00.000Z';
    if (operation === 'launch') observed.createdAt = '2026-01-01T00:08:59.000Z';
    else observed.observationRef = 'details:synthetic-later';
    const original = capture(f);
    const later = capture(f, { request: changed });
    assert.equal(canonical(later.canonicalRequest), canonical(original.canonicalRequest));
    assert.deepEqual(later.intent, original.intent);
    assert.notDeepEqual(later.executionRequest, original.executionRequest);
    assert.deepEqual(authorize(f, later).executionInput, changed.input);
    assert.deepEqual(authorize(f, original).executionInput, f.request.input);
    // This checks only pure semantic identity. Store must still validate the
    // complete trusted evidence and choose its retained historical result.
  }
});

test('wait preserves omitted versus explicit false and receipt selector presence', () => {
  const f = fixture('wait');
  const original = capture(f);
  assert.equal(Object.hasOwn(original.intent.operands.input, 'release'), false);
  assert.equal(Object.hasOwn(original.intent.operands.input, 'receiptRef'), false);
  for (const publicInput of [
    { runId: RUN, next: NEXT, release: false },
    { runId: RUN, next: NEXT, receiptRef: REF },
  ]) {
    const changed = capture(f, { publicInput });
    assert.notEqual(canonical(changed.canonicalRequest), canonical(original.canonicalRequest));
    refuses(() => authorize(f, changed), 'PROJECT_OWNER_PROOF_MISMATCH');
    const explicitlySigned = fixture('wait', { publicInput });
    assert.deepEqual(authorize(explicitlySigned).intent.operands.input, publicInput);
  }
});

test('wait public selectors and effects cannot change under the original owner proof', () => {
  const f = fixture('wait', { publicInput: { runId: RUN, next: NEXT, receiptRef: REF, release: false } });
  const mutations = [
    ['run', value => { value.runId = 'synthetic-run:other'; }],
    ['next action', value => { value.next = 'Change the selected next action'; }],
    ['receipt', value => { value.receiptRef = '.nomera-shift/operations/other/receipt.json'; }],
    ['release', value => { value.release = true; }],
  ];
  for (const [label, mutate] of mutations) {
    const publicInput = copy(f.publicInput);
    mutate(publicInput);
    refuses(() => authorize(f, capture(f, { publicInput })), 'PROJECT_OWNER_PROOF_MISMATCH', label);
  }
});

test('fresh wait execution must match signed selectors and the complete selected run pins', () => {
  const f = fixture('wait', { publicInput: { runId: RUN, next: NEXT, receiptRef: REF, release: false } });
  const mutations = [
    ['run', r => { r.input.run.runId = 'synthetic-run:other'; }],
    ['next', r => { r.input.nextAction = 'Different next action'; }],
    ['release', r => { r.input.release = true; }],
    ['supplied receipt', r => {
      r.input.run.receiptRef = '.nomera-shift/operations/other/receipt.json';
      r.input.inspection.receiptRef = r.input.run.receiptRef;
    }],
    ['resolved receipt', r => { r.input.inspection.receiptRef = '.nomera-shift/operations/other/receipt.json'; }],
    ['instance', r => { r.input.run.instance.startFingerprint = 'synthetic-other-instance'; }],
    ['version', r => { r.input.run.shiftVersion = 'synthetic-release:2'; }],
    ['resource', r => { r.input.run.resourceId = 'synthetic-resource:other'; }],
    ['attempt', r => { r.input.run.attemptId = 'synthetic-attempt:other'; }],
  ];
  for (const [label, mutate] of mutations) {
    const changed = copy(f.request);
    mutate(changed);
    const captured = capture(f, { request: changed });
    assert.deepEqual(captured.intent, f.intent);
    refuses(() => authorize(f, captured), 'PROJECT_OWNER_PROOF_MISMATCH', label);
  }
  const omitted = fixture('wait');
  const changed = copy(omitted.request);
  changed.input.run.receiptRef = '.nomera-shift/operations/unmatched/receipt.json';
  refuses(() => authorize(omitted, capture(omitted, { request: changed })),
    'PROJECT_OWNER_PROOF_MISMATCH', 'omitted selector still requires matching resolved evidence');
});

test('fresh wait does not silently discard extra execution fields or a missing inspection', () => {
  const f = fixture('wait');
  const mutations = [
    r => { r.input.extraAuthority = true; },
    r => { r.input.run.extraOperand = true; },
    r => { delete r.input.inspection; },
    r => { r.input.inspection = null; },
    r => { r.input.release = 'true'; },
  ];
  for (const mutate of mutations) {
    const changed = copy(f.request);
    mutate(changed);
    const captured = capture(f, { request: changed });
    assert.deepEqual(captured.intent, f.intent);
    refuses(() => authorize(f, captured), 'PROJECT_OWNER_INPUT_INVALID');
  }
});

test('owner public input is closed, required for wait and forbidden for other operations', () => {
  const wait = fixture('wait');
  for (const publicInput of [
    undefined, null, { runId: RUN }, { runId: RUN, next: NEXT, extra: true },
    { runId: RUN, next: NEXT, release: 'false' },
  ]) {
    refuses(() => capture(wait, { publicInput }), 'PROJECT_OWNER_INPUT_INVALID');
  }
  for (const operation of ['launch', 'resume', 'edit']) {
    const f = fixture(operation);
    refuses(() => capture(f, { publicInput: {} }), 'PROJECT_OWNER_INPUT_INVALID', operation);
  }
});

test('resume signs no observation operands but fresh execution remains a closed inspection input', () => {
  const f = fixture('resume');
  assert.deepEqual(capture(f).intent.operands.input, {});
  assert.deepEqual(authorize(f).executionInput, f.request.input);
  for (const input of [
    {}, { inspection: null }, { inspection: copy(f.request.input.inspection), release: true },
  ]) {
    const changed = { ...copy(f.request), input };
    const captured = capture(f, { request: changed });
    assert.deepEqual(captured.intent.operands.input, {});
    refuses(() => authorize(f, captured), 'PROJECT_OWNER_INPUT_INVALID');
  }
});

test('capture and authorization detach and freeze semantic and full execution data', () => {
  const f = fixture('wait');
  const originalRequest = copy(f.request);
  const originalPublic = copy(f.publicInput);
  const captured = capture(f);
  f.request.input.run.instance.processId = 999;
  f.request.input.inspection.observedAt = '2026-01-01T01:00:00.000Z';
  f.publicInput.next = 'Mutated after capture';
  f.proof.payload.intent.operands.input.next = 'Mutated proof after capture';
  assert.deepEqual(captured.executionRequest, originalRequest);
  assert.deepEqual(captured.intent.operands.input, originalPublic);
  const result = authorize(f, captured);
  assert.deepEqual(result.executionInput, originalRequest.input);
  assert.notEqual(result.executionInput, originalRequest.input);
  frozenTree(captured);
  frozenTree(result);
  assert.throws(() => { captured.executionRequest.input.run.instance.processId = 999; }, TypeError);
  assert.throws(() => { result.executionInput.inspection.observedAt = 'changed'; }, TypeError);
});

test('reconstructed captures cannot change semantic request, actor, fences or full binding', () => {
  const f = fixture('launch');
  const original = capture(f);
  const mutations = [
    c => { c.executionRequest.actor.name = 'Other executor label'; },
    c => { c.executionRequest.expectedRevision = 12; },
    c => { c.executionRequest.input.reservation.commandDigest = 'b'.repeat(64); },
    c => { c.canonicalRequest.input.reservation.commandRef = 'commands/other.json'; },
    c => { c.intent.operands.input.reservation.shiftVersion = 'synthetic-release:2'; },
  ];
  for (const mutate of mutations) {
    const changed = copy(original);
    mutate(changed);
    refuses(() => authorize(f, changed), 'PROJECT_OWNER_PROOF_MISMATCH');
  }
  const missing = copy(original);
  delete missing.executionRequest;
  refuses(() => authorize(f, missing), 'PROJECT_OWNER_INPUT_INVALID');
  refuses(() => authorize(f, { ...copy(original), trusted: true }), 'PROJECT_OWNER_INPUT_INVALID');

  const wait = fixture('wait');
  const changed = copy(capture(wait));
  changed.executionRequest.input.nextAction = 'Unbound reconstructed action';
  refuses(() => authorize(wait, changed), 'PROJECT_OWNER_PROOF_MISMATCH');
  // A changed unsigned observation alone is not a signature mismatch. The Store
  // provenance validator must decide whether that full observation is trusted.
});

test('derived execution does not bypass current grant policy or original resume context fences', () => {
  const delegated = fixture('wait', { delegated: true });
  const captured = capture(delegated);
  refuses(() => authorize(delegated, captured, { storedGrant: null }), 'PROJECT_OWNER_INPUT_INVALID');
  refuses(() => authorize(delegated, captured, {
    storedGrant: { ...delegated.storedGrant, status: 'revoked' },
  }), 'PROJECT_OWNER_GRANT_INACTIVE');
  refuses(() => authorize(delegated, captured, {
    policyHeader: { ...delegated.policyHeader, revision: 8 },
  }), 'ROLE_POLICY_REVISION_CONFLICT');

  const f = fixture('resume');
  const mutations = [
    r => { r.targetId = 'synthetic-task:other'; },
    r => { r.actor.sessionUuid = OTHER; },
    r => { r.expectedRevision = 12; },
    r => { r.assignmentId = 'synthetic-assignment:other'; },
    r => { r.assignmentGeneration = 4; },
  ];
  for (const mutate of mutations) {
    const changed = copy(f.request);
    mutate(changed);
    refuses(() => authorize(f, capture(f, { request: changed })), 'PROJECT_OWNER_PROOF_MISMATCH');
  }
});
