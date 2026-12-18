import { Buffer } from 'node:buffer';
import { fail } from './errors.mjs';

export const SHORT_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000;
export const SHORT_RECEIPT_COMMON_MAX_BYTES = 2 * 1024;
export const SHORT_RECEIPT_MAX_BYTES = 4 * 1024;

const INPUT_FIELDS = new Set([
  'requestId', 'digest', 'operation', 'actorId', 'projectId', 'target',
  'at', 'revision', 'eventSeq', 'result', 'projectOwner',
]);
const RESULT_TYPES = {
  status: 'text', state: 'text', assignmentId: 'id', assignmentGeneration: 'counter',
  renewalNumber: 'counter', expiresAt: 'utc', commentId: 'id', questionId: 'id',
  runId: 'runId', reviewRef: 'reviewRef', decision: 'text', policyRevision: 'revision',
  changedCount: 'counter', removedCount: 'counter', roleCount: 'counter', continued: 'boolean',
  preparation: 'boolean', grantId: 'id', commandDigest: 'digest', attemptId: 'id',
};
const RESULT_FIELDS = new Set(Object.keys(RESULT_TYPES));
const TARGET_FIELDS = new Set(['kind', 'id']);
const OPTION_FIELDS = new Set(['reserveEventSequence']);
const SHA256 = /^[0-9a-f]{64}$/;
const PROJECT_OWNER_FIELDS = new Set([
  'proofDigest', 'expectedPolicyRevision', 'ownerId', 'ownerBindingRevision', 'grantId',
]);
const OWNER_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function invalid(field, reason) {
  fail('INVALID_INPUT', 'Invalid short receipt field ' + field + ': ' + reason + '.', { field, reason });
}

function object(value, field, allowed) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    invalid(field || 'receipt', 'expected an object');
  }
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) invalid(field ? field + '.' + key : key, 'unknown field');
  }
}

function text(value, field, maximum = 200) {
  if (typeof value !== 'string') invalid(field, 'expected a string');
  if (!value.isWellFormed()) invalid(field, 'unpaired UTF-16 surrogate');
  if (value.length === 0 || value.trim().length === 0) invalid(field, 'must be nonblank');
  if (value.length > maximum) invalid(field, 'exceeds ' + maximum + ' UTF-16 code units');
  return value;
}

function digest(value, field) {
  if (typeof value !== 'string' || !SHA256.test(value)) {
    invalid(field, 'expected the existing canonical SHA-256 hex digest');
  }
  return value;
}

function integer(value, field, minimum, nullable = false) {
  if (nullable && value === null) return value;
  if (!Number.isSafeInteger(value) || value < minimum) {
    invalid(field, 'expected a safe integer >= ' + minimum + (nullable ? ' or null' : ''));
  }
  return value;
}

/** Validate retained canonical evidence; Store authorization remains separate. */
export function normalizeProjectOwnerReceiptEvidence(value) {
  object(value, 'projectOwner', PROJECT_OWNER_FIELDS);
  for (const key of PROJECT_OWNER_FIELDS) {
    if (!Object.hasOwn(value, key)) invalid('projectOwner.' + key, 'missing field');
  }
  if (Object.keys(value).length !== PROJECT_OWNER_FIELDS.size) {
    invalid('projectOwner', 'expected exactly the documented fields');
  }
  const proofDigest = digest(value.proofDigest, 'projectOwner.proofDigest');
  const expectedPolicyRevision = integer(value.expectedPolicyRevision, 'projectOwner.expectedPolicyRevision', 1, true);
  const ownerId = text(value.ownerId, 'projectOwner.ownerId');
  if (!OWNER_UUID.test(ownerId)) invalid('projectOwner.ownerId', 'expected a canonical lowercase UUID');
  const ownerBindingRevision = integer(value.ownerBindingRevision, 'projectOwner.ownerBindingRevision', 1);
  let grantId = value.grantId;
  if (grantId !== null) {
    grantId = text(grantId, 'projectOwner.grantId');
    if (grantId !== grantId.trim() || /[\u0000-\u001f\u007f]/.test(grantId)) {
      invalid('projectOwner.grantId', 'expected a bounded normalized identifier');
    }
  }
  return { proofDigest, expectedPolicyRevision, ownerId, ownerBindingRevision, grantId };
}

function utcMilliseconds(value, field) {
  text(value, field, 27);
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds) || new Date(milliseconds).toISOString() !== value) {
    invalid(field, 'expected an exact ISO UTC timestamp');
  }
  return milliseconds;
}

/** Commit time is supplied by the caller; no wall clock is read here. */
export function receiptExpiresAt(at) {
  const expiry = utcMilliseconds(at, 'at') + SHORT_RECEIPT_TTL_MS;
  if (!Number.isFinite(new Date(expiry).getTime())) invalid('at', '24-hour expiry is outside the UTC range');
  return new Date(expiry).toISOString();
}

/** UTC clock jumps affect age; task state never changes the retention window. */
export function isShortReceiptLive(receipt, nowUtc) {
  if (receipt === null || typeof receipt !== 'object' || Array.isArray(receipt)) {
    invalid('receipt', 'expected an object');
  }
  const expected = receiptExpiresAt(receipt.at);
  if (receipt.expiresAt !== expected) invalid('expiresAt', 'must be exactly 24 hours after at');
  return utcMilliseconds(nowUtc, 'nowUtc') < utcMilliseconds(expected, 'expiresAt');
}

/**
 * Build only the durable short receipt before writer admission.
 * The digest is supplied by the existing canonical-intent path, never recomputed.
 * Reserve a numeric eventSeq's largest encoding before sequenceJSONParts binds it.
 * A null eventSeq is an eventless receipt and cannot reserve a sequence slot.
 */
export function buildShortReceipt(input, options = {}) {
  object(input, '', INPUT_FIELDS);
  object(options, 'options', OPTION_FIELDS);
  const reserve = options.reserveEventSequence === undefined ? false : options.reserveEventSequence;
  if (typeof reserve !== 'boolean') invalid('options.reserveEventSequence', 'expected a boolean');
  const idLengths = [];
  const id = (value, field, maximum = 200) => {
    text(value, field, maximum);
    idLengths.push(value.length);
    return value;
  };

  const requestId = id(input.requestId, 'requestId');
  const requestDigest = digest(input.digest, 'digest');
  const operation = text(input.operation, 'operation');
  const actorId = id(input.actorId, 'actorId');
  const projectId = id(input.projectId, 'projectId');
  object(input.target, 'target', TARGET_FIELDS);
  const target = { kind: text(input.target.kind, 'target.kind'), id: id(input.target.id, 'target.id') };
  const expiresAt = receiptExpiresAt(input.at);
  const revision = integer(input.revision, 'revision', 1, true);
  const eventSeq = integer(input.eventSeq, 'eventSeq', 0, true);
  if (reserve && eventSeq === null) invalid('eventSeq', 'eventless receipts cannot reserve an event sequence');
  object(input.result, 'result', RESULT_FIELDS);
  const result = {};
  for (const [key, type] of Object.entries(RESULT_TYPES)) {
    if (!Object.hasOwn(input.result, key)) continue;
    const value = input.result[key], field = 'result.' + key;
    if (type === 'id') result[key] = id(value, field);
    // Retained launch IDs use the Store's 1000-unit domain, not the wait-input domain.
    else if (type === 'runId') result[key] = id(value, field, 1000);
    else if (type === 'text') result[key] = text(value, field);
    else if (type === 'digest') result[key] = digest(value, field);
    else if (type === 'utc') { utcMilliseconds(value, field); result[key] = value; }
    else if (type === 'counter' || type === 'revision') result[key] = integer(value, field, type === 'revision' ? 1 : 0);
    else if (type === 'boolean') {
      if (typeof value !== 'boolean') invalid(field, 'expected a boolean');
      result[key] = value;
    } else {
      if (typeof value !== 'string' || !value.startsWith('review:')) invalid(field, 'expected review: followed by a request ID');
      id(value.slice(7), field);
      result[key] = value;
    }
  }
  const projectOwner = Object.hasOwn(input, 'projectOwner')
    ? normalizeProjectOwnerReceiptEvidence(input.projectOwner) : undefined;
  if (projectOwner !== undefined) {
    id(projectOwner.ownerId, 'projectOwner.ownerId');
    if (projectOwner.grantId !== null) id(projectOwner.grantId, 'projectOwner.grantId');
  }
  const receipt = {
    requestId, digest: requestDigest, operation, actorId, projectId, target,
    at: input.at, expiresAt, revision, eventSeq, result,
    ...(projectOwner === undefined ? {} : { projectOwner }),
  };
  const limit = idLengths.every(length => length <= 64)
    ? SHORT_RECEIPT_COMMON_MAX_BYTES : SHORT_RECEIPT_MAX_BYTES;
  const bytes = Buffer.byteLength(JSON.stringify(reserve ? { ...receipt, eventSeq: Number.MAX_SAFE_INTEGER } : receipt), 'utf8');
  if (bytes > limit) {
    fail('RECEIPT_TOO_LARGE', 'Short receipt exceeds ' + limit + ' UTF-8 bytes.', {
      bytes, limit, reserveEventSequence: reserve,
    });
  }
  return receipt;
}
