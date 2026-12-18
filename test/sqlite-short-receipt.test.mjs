import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import {
  buildShortReceipt, receiptExpiresAt, isShortReceiptLive,
  SHORT_RECEIPT_TTL_MS, SHORT_RECEIPT_COMMON_MAX_BYTES, SHORT_RECEIPT_MAX_BYTES,
} from '../src/sqlite-short-receipt.mjs';

const AT = '2026-12-12T03:00:00.000Z';
const DIGEST = 'a'.repeat(64);
const base = () => ({
  requestId: 'request-1', digest: DIGEST, operation: 'task.claim', actorId: 'actor-1',
  projectId: 'project-1', target: { kind: 'task', id: 'task-1' },
  at: AT, revision: 8, eventSeq: 0, result: { status: 'committed' },
});
const bytes = receipt => Buffer.byteLength(JSON.stringify(receipt), 'utf8');
const invalid = (fn, field) => assert.throws(fn, error =>
  error.code === 'INVALID_INPUT' && error.details.field === field);
const tooLarge = (fn, limit, size) => assert.throws(fn, error =>
  error.code === 'RECEIPT_TOO_LARGE' && error.details.limit === limit &&
  (size === undefined || error.details.bytes === size));

function boundaryInput(limit) {
  const count = limit === 2048 ? 64 : 200;
  const value = '◆'.repeat(count), input = base();
  for (const key of ['requestId', 'actorId', 'projectId']) input[key] = value;
  input.target.id = value;
  input.result = limit === 2048
    ? { status: 's', assignmentId: value, commentId: value, questionId: value, runId: value }
    : { status: 's', assignmentId: value, commentId: value };
  const current = bytes(buildShortReceipt(input));
  input.result.status = 's'.repeat(1 + limit - current);
  assert.ok(input.result.status.length <= 200);
  return input;
}

test('short receipt returns the explicit durable shape and preserves supplied identity/digest/time', () => {
  const input = base();
  input.result = {
    status: 'committed', state: 'in_progress', assignmentId: 'assignment-1',
    assignmentGeneration: 2, renewalNumber: 0, expiresAt: '2026-12-12T04:00:00.000Z',
  };
  assert.deepEqual(buildShortReceipt(input), {
    requestId: 'request-1', digest: DIGEST, operation: 'task.claim', actorId: 'actor-1',
    projectId: 'project-1', target: { kind: 'task', id: 'task-1' },
    at: AT, expiresAt: '2026-12-13T03:00:00.000Z', revision: 8, eventSeq: 0,
    result: input.result,
  });
  assert.equal(SHORT_RECEIPT_TTL_MS, 86400000);
  assert.equal(SHORT_RECEIPT_COMMON_MAX_BYTES, 2048);
  assert.equal(SHORT_RECEIPT_MAX_BYTES, 4096);
});

test('projection of an actual task-shaped record with 300 comments never stores task history', () => {
  const task = {
    id: 'task-300', title: 'Task with retained history', description: 'description-marker',
    state: 'open', revision: 301,
    comments: Array.from({ length: 300 }, (_, index) => ({
      id: 'comment-' + index, authorId: 'actor-' + index,
      text: 'comment-body-marker-' + 'x'.repeat(1024), createdAt: AT,
    })),
    runs: [{ runId: 'run-history-marker', output: 'run-body-marker' }],
  };
  const input = { ...base(), target: { kind: 'task', id: task.id }, revision: task.revision, result: { state: task.state } };
  const receipt = buildShortReceipt(input), json = JSON.stringify(receipt);
  assert.ok(Buffer.byteLength(JSON.stringify(task), 'utf8') > 300 * 1024);
  assert.ok(bytes(receipt) < 2048);
  assert.equal(json.includes('comment-body-marker'), false);
  assert.equal(json.includes('description-marker'), false);
  assert.equal(json.includes('run-history-marker'), false);
  invalid(() => buildShortReceipt({ ...input, task }), 'task');
  invalid(() => buildShortReceipt({ ...input, request: task }), 'request');
  invalid(() => buildShortReceipt({ ...input, requestCanonical: JSON.stringify(task) }), 'requestCanonical');
  invalid(() => buildShortReceipt({ ...input, result: task }), 'result.id');
  invalid(() => buildShortReceipt({ ...input, result: { state: task.state, task } }), 'result.task');
});

test('result and target are independent copies, with no mutation of caller values', () => {
  const input = base(), before = structuredClone(input);
  const receipt = buildShortReceipt(input);
  assert.deepEqual(input, before);
  assert.notEqual(receipt.target, input.target);
  assert.notEqual(receipt.result, input.result);
  receipt.target.id = 'other';
  receipt.result.status = 'other';
  assert.deepEqual(input, before);
});

test('all supported result scalar fields retain their types and values', () => {
  const input = base();
  input.result = {
    status: 'committed', state: 'finished', assignmentId: 'assignment-1',
    assignmentGeneration: 1, renewalNumber: 500, expiresAt: '2026-12-12T04:00:00.000Z',
    commentId: 'comment-1', questionId: 'question-1', runId: 'run-1',
    reviewRef: 'review:original-request', decision: 'accepted', policyRevision: 2,
    changedCount: 1, removedCount: 0, continued: false, preparation: true,
    grantId: 'grant-1', commandDigest: 'b'.repeat(64), attemptId: 'attempt-1',
  };
  assert.deepEqual(buildShortReceipt(input).result, input.result);
});

test('64 UTF-16 unit multibyte and astral IDs round trip without normalization', () => {
  for (const value of ['◆'.repeat(64), '🌍'.repeat(32)]) {
    const input = base();
    input.requestId = value; input.actorId = value; input.projectId = value; input.target.id = value;
    const receipt = buildShortReceipt(input);
    assert.equal(value.length, 64);
    assert.ok(bytes(receipt) <= 2048);
    assert.equal(JSON.parse(JSON.stringify(receipt)).requestId, value);
  }
  const input = base();
  input.requestId = ' e\u0301 ';
  input.result.state = 'é';
  assert.equal(buildShortReceipt(input).requestId, ' e\u0301 ');
  assert.equal(buildShortReceipt(input).result.state, 'é');
});

test('identifier length is UTF-16 units, max 200, without trimming', () => {
  const input = base();
  input.requestId = '🌍'.repeat(100);
  assert.equal(buildShortReceipt(input).requestId.length, 200);
  invalid(() => buildShortReceipt({ ...input, requestId: input.requestId + 'x' }), 'requestId');
  invalid(() => buildShortReceipt({ ...base(), requestId: '   ' }), 'requestId');
  assert.equal(buildShortReceipt({ ...base(), requestId: ' request ' }).requestId, ' request ');
});

test('unpaired surrogates fail with the exact field, never replacement or escaping', () => {
  for (const bad of ['\ud800', '\udc00', 'left\ud800right']) {
    for (const key of ['requestId', 'operation', 'actorId', 'projectId']) {
      invalid(() => buildShortReceipt({ ...base(), [key]: bad }), key);
    }
    invalid(() => buildShortReceipt({ ...base(), target: { kind: 'task', id: bad } }), 'target.id');
    invalid(() => buildShortReceipt({ ...base(), target: { kind: bad, id: 'id' } }), 'target.kind');
    invalid(() => buildShortReceipt({ ...base(), result: { state: bad } }), 'result.state');
    invalid(() => buildShortReceipt({ ...base(), result: { reviewRef: 'review:' + bad } }), 'result.reviewRef');
  }
});

test('digest is supplied, not recomputed, and malformed canonical digests fail', () => {
  const input = { ...base(), digest: '0123456789abcdef'.repeat(4) };
  assert.equal(buildShortReceipt(input).digest, input.digest);
  invalid(() => buildShortReceipt({ ...input, digest: input.digest.slice(1) }), 'digest');
  invalid(() => buildShortReceipt({ ...input, digest: 'g'.repeat(64) }), 'digest');
  invalid(() => buildShortReceipt({ ...input, result: { commandDigest: 'not-a-digest' } }), 'result.commandDigest');
});

test('exact 2048-byte UTF-8 receipt succeeds and the next byte fails at the common limit', () => {
  const input = boundaryInput(2048);
  assert.equal(bytes(buildShortReceipt(input)), 2048);
  input.result.status += 's';
  tooLarge(() => buildShortReceipt(input), 2048, 2049);
});

test('exact 4096-byte UTF-8 receipt succeeds and the next byte fails at the absolute limit', () => {
  const input = boundaryInput(4096);
  assert.equal(bytes(buildShortReceipt(input)), 4096);
  input.result.status += 's';
  tooLarge(() => buildShortReceipt(input), 4096, 4097);
});

test('reviewRef size eligibility uses only its original request ID, not the review: prefix', () => {
  const input = boundaryInput(2048);
  input.result.reviewRef = 'review:' + input.result.runId;
  delete input.result.runId;
  input.result.status = input.result.status.slice(0, -11);
  assert.equal(bytes(buildShortReceipt(input)), 2048);
  input.result.status += 's';
  tooLarge(() => buildShortReceipt(input), 2048, 2049);
  invalid(() => buildShortReceipt({ ...base(), result: { reviewRef: 'review:' } }), 'result.reviewRef');
  invalid(() => buildShortReceipt({ ...base(), result: { reviewRef: 'other:request' } }), 'result.reviewRef');
  assert.equal(buildShortReceipt({ ...base(), result: { reviewRef: 'review:' + 'x'.repeat(200) } }).result.reviewRef.length, 207);
  invalid(() => buildShortReceipt({ ...base(), result: { reviewRef: 'review:' + 'x'.repeat(201) } }), 'result.reviewRef');
});

test('sequence reservation bounds the later top-level integer while retaining the supplied sequence', () => {
  const input = boundaryInput(2048);
  input.result.status = input.result.status.slice(0, -15);
  const receipt = buildShortReceipt(input, { reserveEventSequence: true });
  assert.equal(receipt.eventSeq, 0);
  assert.equal(bytes(receipt), 2033);
  assert.equal(bytes({ ...receipt, eventSeq: Number.MAX_SAFE_INTEGER }), 2048);
  input.result.status += 's';
  tooLarge(() => buildShortReceipt(input, { reserveEventSequence: true }), 2048, 2049);
  assert.equal(buildShortReceipt(input).eventSeq, 0);
  invalid(() => buildShortReceipt({ ...base(), eventSeq: null }, { reserveEventSequence: true }), 'eventSeq');
  assert.equal(buildShortReceipt({ ...base(), eventSeq: null }).eventSeq, null);
});

test('UTC expiration is exactly 24 hours and independent of open/closed task state', () => {
  assert.equal(receiptExpiresAt(AT), '2026-12-13T03:00:00.000Z');
  for (const state of ['open', 'closed']) {
    const receipt = buildShortReceipt({ ...base(), result: { state } });
    assert.equal(isShortReceiptLive(receipt, '2026-12-13T02:59:59.999Z'), true);
    assert.equal(isShortReceiptLive(receipt, '2026-12-13T03:00:00.000Z'), false);
    assert.equal(isShortReceiptLive(receipt, '2026-12-13T03:00:00.001Z'), false);
  }
});

test('explicit machine UTC forward/backward two-hour jumps alter age without changing receipt time', () => {
  const receipt = buildShortReceipt(base());
  const before = structuredClone(receipt);
  assert.equal(isShortReceiptLive(receipt, '2026-12-13T02:00:00.000Z'), true);
  assert.equal(isShortReceiptLive(receipt, '2026-12-13T04:00:00.000Z'), false);
  assert.equal(isShortReceiptLive(receipt, '2026-12-13T00:00:00.000Z'), true);
  assert.equal(isShortReceiptLive(receipt, '2026-12-12T01:00:00.000Z'), true);
  assert.deepEqual(receipt, before);
});

test('invalid or silently-normalizable UTC values and impossible expiry fail explicitly', () => {
  for (const at of ['2026-12-12T04:00:00+01:00', '2026-12-12T03:00:00Z', '2026-02-30T03:00:00.000Z', 'not-a-time']) {
    invalid(() => buildShortReceipt({ ...base(), at }), 'at');
  }
  invalid(() => receiptExpiresAt('+275760-09-13T00:00:00.000Z'), 'at');
  invalid(() => isShortReceiptLive(buildShortReceipt(base()), 'not-a-time'), 'nowUtc');
  invalid(() => isShortReceiptLive({ ...buildShortReceipt(base()), expiresAt: '2026-12-14T03:00:00.000Z' }, AT), 'expiresAt');
});

test('safe revision/sequence and result scalar domains reject mistakes before storage', () => {
  for (const revision of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, '1', undefined]) {
    invalid(() => buildShortReceipt({ ...base(), revision }), 'revision');
  }
  assert.equal(buildShortReceipt({ ...base(), revision: null }).revision, null);
  for (const eventSeq of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, '1', undefined]) {
    invalid(() => buildShortReceipt({ ...base(), eventSeq }), 'eventSeq');
  }
  assert.equal(buildShortReceipt({ ...base(), eventSeq: Number.MAX_SAFE_INTEGER }).eventSeq, Number.MAX_SAFE_INTEGER);
  for (const key of ['assignmentGeneration', 'renewalNumber', 'changedCount', 'removedCount']) {
    invalid(() => buildShortReceipt({ ...base(), result: { [key]: -1 } }), 'result.' + key);
    invalid(() => buildShortReceipt({ ...base(), result: { [key]: 1.5 } }), 'result.' + key);
  }
  invalid(() => buildShortReceipt({ ...base(), result: { policyRevision: 0 } }), 'result.policyRevision');
  invalid(() => buildShortReceipt({ ...base(), result: { continued: 'true' } }), 'result.continued');
  invalid(() => buildShortReceipt({ ...base(), result: { preparation: 1 } }), 'result.preparation');
  invalid(() => buildShortReceipt({ ...base(), result: { status: ['committed'] } }), 'result.status');
  invalid(() => buildShortReceipt({ ...base(), result: { state: { nested: 'open' } } }), 'result.state');
});

test('unknown fields are explicit errors at every supported object boundary', () => {
  invalid(() => buildShortReceipt({ ...base(), expiresAt: '2026-12-14T03:00:00.000Z' }), 'expiresAt');
  invalid(() => buildShortReceipt({ ...base(), target: { kind: 'task', id: 'task-1', title: 'full task' } }), 'target.title');
  invalid(() => buildShortReceipt({ ...base(), result: { generation: 1 } }), 'result.generation');
  invalid(() => buildShortReceipt(base(), { ignored: true }), 'options.ignored');
  invalid(() => buildShortReceipt(base(), { reserveEventSequence: 1 }), 'options.reserveEventSequence');
  invalid(() => buildShortReceipt(null), 'receipt');
  invalid(() => buildShortReceipt({ ...base(), target: [] }), 'target');
  invalid(() => buildShortReceipt({ ...base(), result: null }), 'result');
});


test('committed role count is retained as a bounded nonnegative scalar', () => {
  const input = base();
  input.result = { roleCount: 0, changedCount: 2, removedCount: 1 };
  assert.deepEqual(buildShortReceipt(input).result, { changedCount: 2, removedCount: 1, roleCount: 0 });
  invalid(() => buildShortReceipt({ ...input, result: { roleCount: -1 } }), 'result.roleCount');
});
