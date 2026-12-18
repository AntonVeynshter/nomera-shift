import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareGrowthImport } from '../src/sqlite-growth-import.mjs';

// Structural portable-import evidence only: no Store, SQL, key, signature,
// current authority/grant lookup or wall clock is needed for these fixtures.
const PROJECT = 'owner-import-2049';
const ACTOR = '11111111-1111-4111-8111-111111111111';
const OWNER = '22222222-2222-4222-8222-222222222222';
const OTHER_OWNER = '33333333-3333-4333-8333-333333333333';
const AT = '2026-12-13T00:00:00.000Z';
const LIVE = '2026-12-13T00:00:01.000Z';
const EXPIRES = '2026-12-14T00:00:00.000Z';
const DIGEST = '1'.repeat(64);
const PROOF = '2'.repeat(64);
const REQUEST = 'owner-request-2049';
const OWNER_MESSAGE = 'A short receipt owner projection differs from its permanent event audit.';
const LINK_MESSAGE = 'A short receipt differs from its permanent request event.';
const clone = value => structuredClone(value);
const prepare = (data, nowUtc = LIVE) => prepareGrowthImport(data, { projectId: PROJECT, nowUtc });

function projection({ expectedPolicyRevision = null, grantId = null } = {}) {
  return { proofDigest: PROOF, expectedPolicyRevision, ownerId: OWNER,
    ownerBindingRevision: 1, grantId };
}

function policyEvent(seq, requestId, audit) {
  const event = {
    id: 'policy-event-' + seq, seq, projectId: PROJECT,
    subjectKind: 'role_policy', taskId: null, action: 'role_policy_update',
    beforeRevision: seq === 1 ? null : seq - 1, afterRevision: seq, at: AT,
    actor: { sessionUuid: ACTOR, name: 'Import executor', role: null },
    details: { requestId },
  };
  if (audit !== undefined) event.details.projectOwner = audit;
  return event;
}

function fingerprint(event, operation = 'role_policy_update') {
  return { requestId: event.details.requestId, digest: DIGEST, operation,
    actorId: ACTOR, at: event.at, eventSeq: event.seq };
}

function eventful(options) {
  const owner = projection(options);
  const audit = {
    ownerId: owner.ownerId, ownerBindingRevision: owner.ownerBindingRevision,
    executorId: ACTOR, policyRevision: owner.expectedPolicyRevision,
    proofDigest: owner.proofDigest, intentDigest: '3'.repeat(64),
    ...(owner.grantId === null ? {} : { grantId: owner.grantId, grantRevision: 1 }),
  };
  // The positive-policy control retains its preceding policy event as well.
  const events = owner.expectedPolicyRevision === null ? []
    : [policyEvent(1, 'preceding-policy-2049')];
  const seq = events.length + 1;
  events.push(policyEvent(seq, REQUEST, audit));
  return {
    format: 'shift.sqlite-export.v5', projectId: PROJECT,
    tasks: [], resources: [], ledger: { seq, nativeRevision: String(seq) },
    rolePolicy: { projectId: PROJECT, header: { revision: seq, roleCount: 0,
      coordinatorSessionUuids: [], preparationClaimRoleIds: [] }, roles: [] },
    events, requestEvents: events.map(event => fingerprint(event)),
    receipts: [{
      requestId: REQUEST, digest: DIGEST, operation: 'role_policy_update',
      actorId: ACTOR, projectId: PROJECT, target: { kind: 'role_policy', id: PROJECT },
      at: AT, expiresAt: EXPIRES, revision: seq, eventSeq: seq,
      result: { policyRevision: seq, changedCount: 0, removedCount: 0, roleCount: 0 },
      projectOwner: owner,
    }],
  };
}

function rejectsOwner(data, label, nowUtc = LIVE) {
  const before = clone(data), receipt = data.receipts[0];
  assert.throws(() => prepare(data, nowUtc), error => {
    assert.equal(error.code, 'MIGRATION_EVIDENCE_MISSING', label);
    assert.equal(error.message, OWNER_MESSAGE, label);
    assert.deepEqual(error.details, { requestId: receipt.requestId, seq: receipt.eventSeq }, label);
    return true;
  }, label);
  assert.deepEqual(data, before, label + ': rejected input must remain unchanged');
}

test('v5 matching direct and delegated owner evidence is retained unchanged', () => {
  for (const options of [
    { expectedPolicyRevision: null, grantId: null },
    { expectedPolicyRevision: 1, grantId: 'owner-grant-2049' },
  ]) {
    const data = eventful(options), before = clone(data);
    const prepared = prepare(data);
    assert.deepEqual(prepared.receipts, data.receipts);
    assert.deepEqual(prepared.events.map(item => item.event), data.events);
    assert.deepEqual(data, before);
    assert.notStrictEqual(prepared.receipts[0].projectOwner, data.receipts[0].projectOwner);
    if (options.grantId === null) {
      assert.equal(prepared.receipts[0].projectOwner.grantId, null);
      assert.equal(Object.hasOwn(prepared.events.at(-1).event.details.projectOwner, 'grantId'), false);
      assert.equal(prepared.receipts[0].projectOwner.expectedPolicyRevision, null);
      assert.equal(prepared.events.at(-1).event.details.projectOwner.policyRevision, null);
    }
  }
});

test('v5 syntactically valid but different owner, binding, proof, policy or grant is refused', () => {
  for (const [field, value] of [
    ['ownerId', OTHER_OWNER],
    ['ownerBindingRevision', 2],
    ['proofDigest', '4'.repeat(64)],
    ['expectedPolicyRevision', 1],
    ['grantId', 'unrecorded-owner-grant-2049'],
  ]) {
    const data = eventful();
    data.receipts[0].projectOwner[field] = value;
    rejectsOwner(data, field);
  }
  for (const grantId of [null, 'different-owner-grant-2049']) {
    const data = eventful({ expectedPolicyRevision: 1, grantId: 'owner-grant-2049' });
    data.receipts[0].projectOwner.grantId = grantId;
    rejectsOwner(data, 'delegated grant ' + String(grantId));
  }
});

test('v5 supplied owner projection requires an actual audit and an explicit nullable policy', () => {
  for (const [label, change] of [
    ['missing audit', event => { delete event.details.projectOwner; }],
    ['null audit', event => { event.details.projectOwner = null; }],
    ['array audit', event => { event.details.projectOwner = []; }],
    ['missing policy is not null', event => { delete event.details.projectOwner.policyRevision; }],
  ]) {
    const data = eventful();
    change(data.events.at(-1));
    rejectsOwner(data, label);
  }
});

test('v5 owner/event consistency is checked before receipt expiry filtering', () => {
  const corrupt = eventful();
  corrupt.receipts[0].projectOwner.ownerId = OTHER_OWNER;
  rejectsOwner(corrupt, 'expired contradictory owner evidence', EXPIRES);
  const valid = eventful(), before = clone(valid);
  const prepared = prepare(valid, EXPIRES);
  assert.deepEqual(prepared.receipts, []);
  assert.deepEqual(prepared.events.map(item => item.event), valid.events);
  assert.deepEqual(valid, before);
});

test('legacy absent projection stays absent while original event linkage remains required', () => {
  for (const format of ['shift.sqlite-export.v4', 'shift.sqlite-export.v5']) {
    for (const keepAudit of [true, false]) {
      const data = eventful();
      data.format = format;
      delete data.receipts[0].projectOwner;
      if (!keepAudit) delete data.events[0].details.projectOwner;
      const before = clone(data), prepared = prepare(data);
      assert.deepEqual(prepared.receipts, data.receipts);
      assert.equal(Object.hasOwn(prepared.receipts[0], 'projectOwner'), false);
      assert.deepEqual(prepared.events.map(item => item.event), data.events);
      assert.deepEqual(data, before);

      data.receipts[0].actorId = OTHER_OWNER;
      assert.throws(() => prepare(data), error => {
        assert.equal(error.code, 'MIGRATION_EVIDENCE_MISSING');
        assert.equal(error.message, LINK_MESSAGE);
        assert.deepEqual(error.details, { requestId: REQUEST, seq: 1 });
        return true;
      });
    }
  }
});

function eventlessRenewal() {
  const taskId = 'task-owner-import-2049', createRequest = 'create-task-2049';
  const event = {
    id: 'task-event-1', seq: 1, projectId: PROJECT,
    subjectKind: 'task', taskId, action: 'create',
    beforeRevision: null, afterRevision: 1, at: AT,
    actor: { sessionUuid: ACTOR, name: 'Import executor', role: null },
    details: { requestId: createRequest },
  };
  return {
    format: 'shift.sqlite-export.v5', projectId: PROJECT,
    tasks: [{ task: { id: taskId, projectId: PROJECT, revision: 1,
      assignmentGeneration: 0, assignment: null, currentTechnicalReview: null },
    nativeRevision: '1' }],
    resources: [], ledger: { seq: 1, nativeRevision: '1' },
    rolePolicy: { projectId: PROJECT, header: null, roles: [] },
    events: [event], requestEvents: [fingerprint(event, 'create')],
    receipts: [{
      requestId: 'eventless-renew-2049', digest: DIGEST, operation: 'renew',
      actorId: ACTOR, projectId: PROJECT, target: { kind: 'task', id: taskId },
      at: AT, expiresAt: EXPIRES, revision: 1, eventSeq: null,
      result: {}, projectOwner: projection(),
    }],
  };
}

test('v5 eventless renewal keeps its existing owner projection and expiry behavior without an audit', () => {
  const data = eventlessRenewal(), before = clone(data);
  assert.equal(data.events.some(event => event.details.requestId === data.receipts[0].requestId), false);
  const live = prepare(data);
  assert.deepEqual(live.receipts, data.receipts);
  assert.deepEqual(live.events.map(item => item.event), data.events);
  assert.equal(Object.hasOwn(live.events[0].event.details, 'projectOwner'), false);
  const expired = prepare(data, EXPIRES);
  assert.deepEqual(expired.receipts, []);
  assert.deepEqual(expired.events.map(item => item.event), data.events);
  assert.deepEqual(data, before);
});
