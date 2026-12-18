import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import {
  buildShortReceipt, normalizeProjectOwnerReceiptEvidence, isShortReceiptLive,
  SHORT_RECEIPT_COMMON_MAX_BYTES, SHORT_RECEIPT_MAX_BYTES, SHORT_RECEIPT_TTL_MS,
} from '../src/sqlite-short-receipt.mjs';

function input(overrides = {}) {
  return {
    requestId: 'request-1', digest: 'a'.repeat(64), operation: 'renew',
    actorId: 'executor-session', projectId: 'project-1',
    target: { kind: 'task', id: 'task-1' },
    at: '2026-12-13T00:00:00.000Z', revision: 7, eventSeq: null,
    result: { renewalNumber: 4 }, ...overrides,
  };
}

function owner(overrides = {}) {
  return {
    proofDigest: 'b'.repeat(64), expectedPolicyRevision: null,
    ownerId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
    ownerBindingRevision: 1, grantId: null, ...overrides,
  };
}

function invalid(run, field = 'projectOwner') {
  assert.throws(run, error => error?.code === 'INVALID_INPUT' && error.message.includes(field));
}

function largeResult(decision = 'é'.repeat(120)) {
  return { status: '◆'.repeat(200), state: '◆'.repeat(200), renewalNumber: 4, decision };
}

test('receipt without owner evidence preserves the exact existing JSON bytes', () => {
  const receipt = buildShortReceipt(input());
  const expected = '{"requestId":"request-1","digest":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","operation":"renew","actorId":"executor-session","projectId":"project-1","target":{"kind":"task","id":"task-1"},"at":"2026-12-13T00:00:00.000Z","expiresAt":"2026-12-14T00:00:00.000Z","revision":7,"eventSeq":null,"result":{"renewalNumber":4}}';
  assert.equal(JSON.stringify(receipt), expected);
  assert.equal(Object.hasOwn(receipt, 'projectOwner'), false);
  assert.equal(receipt.digest, 'a'.repeat(64));
});

test('direct evidence retains explicit nulls and the actual legacy executor ID', () => {
  const evidence = owner();
  const receipt = buildShortReceipt(input({ projectOwner: evidence }));
  assert.deepEqual(receipt.projectOwner, evidence);
  assert.notStrictEqual(receipt.projectOwner, evidence);
  assert.deepEqual(Object.keys(receipt.projectOwner),
    ['proofDigest', 'expectedPolicyRevision', 'ownerId', 'ownerBindingRevision', 'grantId']);
  assert.equal(receipt.actorId, 'executor-session');
  assert.notEqual(receipt.actorId, receipt.projectOwner.ownerId);
  assert.equal(receipt.projectOwner.expectedPolicyRevision, null);
  assert.equal(receipt.projectOwner.grantId, null);
  assert.equal(receipt.digest, 'a'.repeat(64));
});

test('delegated evidence preserves positive safe revisions and the original grant ID', () => {
  const evidence = owner({
    expectedPolicyRevision: Number.MAX_SAFE_INTEGER,
    ownerBindingRevision: Number.MAX_SAFE_INTEGER, grantId: 'grant-◆',
  });
  const normalized = normalizeProjectOwnerReceiptEvidence(evidence);
  assert.deepEqual(normalized, evidence);
  evidence.grantId = 'changed-after-normalization';
  assert.equal(normalized.grantId, 'grant-◆');
  assert.equal(normalizeProjectOwnerReceiptEvidence(owner({
    ownerId: 'ffffffff-ffff-ffff-ffff-ffffffffffff',
  })).ownerId, 'ffffffff-ffff-ffff-ffff-ffffffffffff');
});

test('owner evidence requires the closed five own enumerable fields', () => {
  for (const value of [null, undefined, [], 'owner', 1]) {
    invalid(() => buildShortReceipt(input({ projectOwner: value })));
  }
  for (const key of Object.keys(owner())) {
    const evidence = owner();
    delete evidence[key];
    invalid(() => normalizeProjectOwnerReceiptEvidence(evidence), 'projectOwner.' + key);
  }
  invalid(() => normalizeProjectOwnerReceiptEvidence({ ...owner(), executorId: 'other' }),
    'projectOwner.executorId');
  invalid(() => normalizeProjectOwnerReceiptEvidence(Object.create(owner())));
  const hidden = owner();
  Object.defineProperty(hidden, 'grantId', { value: null, enumerable: false });
  invalid(() => normalizeProjectOwnerReceiptEvidence(hidden));
});

test('owner proof digest and identity use the existing canonical shapes', () => {
  for (const proofDigest of ['B'.repeat(64), 'b'.repeat(63), 'g'.repeat(64), null, 1]) {
    invalid(() => normalizeProjectOwnerReceiptEvidence(owner({ proofDigest })),
      'projectOwner.proofDigest');
  }
  for (const ownerId of ['AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA', 'owner', '', null,
    ' aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa ']) {
    invalid(() => normalizeProjectOwnerReceiptEvidence(owner({ ownerId })), 'projectOwner.ownerId');
  }
});

test('owner revisions reject coercion, unsafe values and unsupported nulls', () => {
  for (const value of [undefined, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, '1']) {
    invalid(() => normalizeProjectOwnerReceiptEvidence(owner({ expectedPolicyRevision: value })),
      'projectOwner.expectedPolicyRevision');
    invalid(() => normalizeProjectOwnerReceiptEvidence(owner({ ownerBindingRevision: value })),
      'projectOwner.ownerBindingRevision');
  }
  invalid(() => normalizeProjectOwnerReceiptEvidence(owner({ ownerBindingRevision: null })),
    'projectOwner.ownerBindingRevision');
});

test('owner grant IDs are bounded and well formed without trimming signed data', () => {
  for (const grantId of ['', ' ', ' leading', 'trailing ', 'a\u0000b', 'a\u001fb', 'a\u007fb',
    '\ud800', 'g'.repeat(201), undefined, 1]) {
    invalid(() => normalizeProjectOwnerReceiptEvidence(owner({ grantId })), 'projectOwner.grantId');
  }
  assert.equal(normalizeProjectOwnerReceiptEvidence(owner({ grantId: '◆'.repeat(200) })).grantId,
    '◆'.repeat(200));
});

test('the full owner projection participates in the exact 2KiB UTF-8 boundary', () => {
  const result = largeResult('é'.repeat(126));
  const legacy = buildShortReceipt(input({ result }));
  const receipt = buildShortReceipt(input({ result, projectOwner: owner() }));
  assert.equal(SHORT_RECEIPT_COMMON_MAX_BYTES, 2048);
  assert.equal(Buffer.byteLength(JSON.stringify(receipt), 'utf8'), 2048);
  assert.ok(Buffer.byteLength(JSON.stringify(legacy), 'utf8') < 2048);
  assert.ok(JSON.stringify(receipt).length < 2048);
  const over = { ...result, decision: result.decision + 'x' };
  assert.throws(() => buildShortReceipt(input({ result: over, projectOwner: owner() })),
    { code: 'RECEIPT_TOO_LARGE' });
  assert.ok(Buffer.byteLength(JSON.stringify(buildShortReceipt(input({ result: over }))), 'utf8') < 2048);
});

test('a non-null owner grant ID participates in the existing 64-character tier', () => {
  const result = largeResult();
  assert.throws(() => buildShortReceipt(input({
    result, projectOwner: owner({ grantId: 'g'.repeat(64) }),
  })), { code: 'RECEIPT_TOO_LARGE' });
  const receipt = buildShortReceipt(input({
    result, projectOwner: owner({ grantId: 'g'.repeat(65) }),
  }));
  const bytes = Buffer.byteLength(JSON.stringify(receipt), 'utf8');
  assert.equal(bytes, 2099);
  assert.ok(bytes > SHORT_RECEIPT_COMMON_MAX_BYTES && bytes <= SHORT_RECEIPT_MAX_BYTES);
});

test('the extended 4KiB ceiling still counts all non-ASCII owner and result bytes', () => {
  const result = {
    status: '◆'.repeat(200), state: '◆'.repeat(200), renewalNumber: 4,
    commentId: '◆'.repeat(200), questionId: '◆'.repeat(157), decision: '◆'.repeat(200),
  };
  const projectOwner = owner({ grantId: '◆'.repeat(200) });
  const receipt = buildShortReceipt(input({ result, projectOwner }));
  assert.equal(SHORT_RECEIPT_MAX_BYTES, 4096);
  assert.equal(Buffer.byteLength(JSON.stringify(receipt), 'utf8'), 4096);
  assert.ok(JSON.stringify(receipt).length < 4096);
  assert.throws(() => buildShortReceipt(input({
    projectOwner, result: { ...result, questionId: result.questionId + 'x' },
  })), { code: 'RECEIPT_TOO_LARGE' });
});

test('optional owner evidence does not change event sequence rules or open other fields', () => {
  const receipt = buildShortReceipt(input({
    operation: 'claim', eventSeq: 1, projectOwner: owner(),
  }), { reserveEventSequence: true });
  assert.equal(receipt.eventSeq, 1);
  assert.deepEqual(receipt.projectOwner, owner());
  invalid(() => buildShortReceipt(input({ projectOwner: owner() }),
    { reserveEventSequence: true }), 'eventSeq');
  invalid(() => buildShortReceipt(input({ projectOwner: owner(), executorId: 'forged' })), 'executorId');
});

test('owner evidence leaves the exact 24-hour receipt boundary unchanged', () => {
  const receipt = buildShortReceipt(input({ projectOwner: owner() }));
  assert.equal(SHORT_RECEIPT_TTL_MS, 24 * 60 * 60 * 1000);
  assert.equal(receipt.expiresAt, '2026-12-14T00:00:00.000Z');
  assert.equal(isShortReceiptLive(receipt, '2026-12-13T23:59:59.999Z'), true);
  assert.equal(isShortReceiptLive(receipt, '2026-12-14T00:00:00.000Z'), false);
});
