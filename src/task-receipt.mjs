import { requireValue } from './errors.mjs';
import { formatBounded, MAX_OUTPUT_BYTES } from './format.mjs';

const scalarTypes = {
  status: 'text', state: 'text', assignmentId: 'text', assignmentGeneration: 'counter',
  renewalNumber: 'counter', expiresAt: 'utc', commentId: 'text', questionId: 'text',
  runId: 'runId', reviewRef: 'review', decision: 'text', policyRevision: 'revision',
  changedCount: 'counter', removedCount: 'counter', roleCount: 'counter', continued: 'boolean',
  preparation: 'boolean', grantId: 'text', commandDigest: 'digest', attemptId: 'text',
};
const nativeOperations = {
  'close-as-not-relevant': 'cancel', 'bind-resource': 'bind_resource',
  'question-read': 'question_read', 'question-resolve': 'question_resolve',
  'author-accept': 'author_acceptance', review: 'technical_review',
};
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const text = (value, maximum = 200) => typeof value === 'string' && value.trim().length > 0 &&
  value.length <= maximum && value.isWellFormed();
const utc = value => typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
  new Date(Date.parse(value)).toISOString() === value;
function data(value, key) {
  if (!record(value)) throw new Error('Invalid receipt record');
  return value[key];
}

/** Selected receipt facts only; never read current state or recreate original input. */
export function taskReceiptFacts(receipt, expected = {}) {
  try {
    const requestId = data(receipt, 'requestId'), eventSeq = data(receipt, 'eventSeq');
    let taskId, revision, result;
    if (Object.hasOwn(receipt, 'target')) {
      if (Object.hasOwn(receipt, 'task') || Object.hasOwn(receipt, 'request')) return null;
      const target = data(receipt, 'target'), operation = data(receipt, 'operation');
      taskId = data(target, 'id'); revision = data(receipt, 'revision');
      if (data(target, 'kind') !== 'task' || !text(requestId) || !text(taskId) ||
          !text(operation) || !positive(revision) ||
          (operation === 'renew' ? eventSeq !== null : !positive(eventSeq)) ||
          (operation === 'create' && revision !== 1) ||
          !/^[a-f0-9]{64}$/.test(data(receipt, 'digest')) ||
          !text(data(receipt, 'projectId')) || !text(data(receipt, 'actorId')) ||
          !utc(data(receipt, 'at')) || !utc(data(receipt, 'expiresAt'))) return null;
      for (const key of ['projectId', 'actorId']) {
        if (expected[key] !== undefined && data(receipt, key) !== expected[key]) return null;
      }
      if (expected.operation !== undefined && (expected.operation === 'role-join'
        ? !['claim', 'takeover'].includes(operation)
        : operation !== (nativeOperations[expected.operation] ?? expected.operation))) return null;
      const original = data(receipt, 'result');
      if (!record(original)) return null;
      result = {};
      for (const key of Object.keys(original)) {
        const type = scalarTypes[key], value = data(original, key);
        if (!Object.hasOwn(scalarTypes, key) || !(type === 'counter' ? Number.isSafeInteger(value) && value >= 0
          : type === 'revision' ? positive(value) : type === 'boolean' ? typeof value === 'boolean'
          : type === 'digest' ? typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
          : type === 'utc' ? utc(value)
          : type === 'runId' ? text(value, 1000)
          : type === 'review' ? typeof value === 'string' && value.startsWith('review:') && text(value.slice(7))
          : text(value))) return null;
        result[key] = value;
      }
    } else {
      const task = data(receipt, 'task');
      taskId = data(task, 'id'); revision = data(task, 'revision');
      if (!positive(revision) || !positive(eventSeq)) return null;
    }
    if (expected.requestId !== undefined && requestId !== expected.requestId) return null;
    if (expected.taskId !== undefined && taskId !== expected.taskId) return null;
    return { requestId, taskId, revision, eventSeq, ...(result === undefined ? {} : { result }) };
  } catch { return null; }
}

/** Project only a nominal Store journal/expired-receipt result, never an Error.code claim. */
export function projectCommittedRequest(error, expected = {}, StoreError) {
  if (typeof StoreError !== 'function' || !(error instanceof StoreError) || error.code !== 'ALREADY_COMMITTED') return null;
  try { return projectCommittedDetails(data(error, 'details'), expected); }
  catch { return null; }
}

function projectCommittedDetails(details, expected) {
  try {
    const committed = data(details, 'committed');
    const requestId = data(details, 'requestId'), target = data(committed, 'target');
    const kind = data(target, 'kind'), targetId = data(target, 'id');
    const operation = data(committed, 'operation'), eventSeq = data(committed, 'eventSeq');
    const projectId = data(committed, 'projectId'), actorId = data(committed, 'actorId');
    const revision = data(committed, 'revision'), source = data(committed, 'source');
    const currentRevision = data(details, 'currentRevision');
    if (data(details, 'effect') !== 'committed' || data(details, 'replayed') !== false ||
        data(details, 'retryable') !== false || Object.hasOwn(details, 'indeterminate') ||
        data(committed, 'requestId') !== requestId ||
        !text(requestId) || !text(targetId) || !text(projectId) || !text(actorId) ||
        !text(operation) || !positive(revision) || !utc(data(committed, 'at')) ||
        !/^[a-f0-9]{64}$/.test(data(committed, 'digest')) ||
        !['task', 'role_policy'].includes(kind) ||
        (expected.targetKind !== undefined && kind !== expected.targetKind) ||
        (kind === 'role_policy' && targetId !== projectId) ||
        !['event', 'expired_receipt'].includes(source) ||
        (source === 'event' ? !positive(eventSeq)
          : !(positive(eventSeq) || kind === 'task' && operation === 'renew' && eventSeq === null)) ||
        !(currentRevision === null || positive(currentRevision)) ||
        Object.hasOwn(committed, 'result') || Object.hasOwn(committed, 'task')) return null;
    for (const [key, actual] of Object.entries({ requestId, targetId, projectId, actorId })) {
      if (expected[key] !== undefined && actual !== expected[key]) return null;
    }
    if (expected.operation !== undefined && (expected.operation === 'role-join'
      ? !['claim', 'takeover'].includes(operation)
      : operation !== (nativeOperations[expected.operation] ?? expected.operation))) return null;
    let currentRevisionError;
    if (Object.hasOwn(details, 'currentRevisionError')) {
      const code = data(data(details, 'currentRevisionError'), 'code');
      if (code === null || typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(code))
        currentRevisionError = { code };
    }
    return { requestId, committed: { requestId, digest: data(committed, 'digest'),
      operation, actorId, projectId, target: { kind, id: targetId },
      at: data(committed, 'at'), revision, eventSeq, source },
      currentRevision, replayed: false, effect: 'committed', retryable: false,
      ...(currentRevisionError === undefined ? {} : { currentRevisionError }) };
  } catch { return null; }
}

/**
 * Transient caller state, only after the replay matcher compared this caller's
 * actual operands. A lookup/marker alone must never call this projection.
 * Keep the real native fingerprint; no result body or current revision exists.
 */
export function projectMatchedTaskCommit(fingerprint, expected = {}) {
  try {
    return projectCommittedDetails({
      requestId: data(fingerprint, 'requestId'), committed: fingerprint,
      currentRevision: null, replayed: false, effect: 'committed', retryable: false,
    }, { ...expected, targetKind: 'task' });
  } catch { return null; }
}

/** Retain only the native policy fingerprint after the complete seed intent match. */
export function projectMatchedPolicyCommit(fingerprint, expected = {}) {
  try {
    return projectCommittedDetails({
      requestId: data(fingerprint, 'requestId'), committed: fingerprint,
      currentRevision: null, replayed: false, effect: 'committed', retryable: false,
    }, { ...expected, targetKind: 'role_policy', operation: 'role_policy_update' });
  } catch { return null; }
}

export function committedTaskFacts(details) {
  return { requestId: details.requestId, taskId: details.committed.target.id,
    revision: details.committed.revision, eventSeq: details.committed.eventSeq,
    currentRevision: details.currentRevision, committed: true, replayed: false,
    effect: 'committed', retryable: false };
}

/**
 * A known commit needs no new publication to survive an output/cleanup failure.
 * Call only after the complete error value failed the caller's real reply bound.
 */
export function compactTaskFailure(value, { receipt, committed } = {}) {
  const facts = committed ? committedTaskFacts(committed) : taskReceiptFacts(receipt);
  requireValue(facts, 'TASK_OPERATION_RESULT_INVALID', 'Known task recovery requires an actual validated result.');
  const { result, ...coordinates } = facts;
  return { ok: false, ...coordinates, committed: true,
    ...(Object.hasOwn(value, 'replayed') ? { replayed: value.replayed } : {}),
    ...(result === undefined ? {} : { resultOmitted: true }),
    ...(committed ? { evidenceOmitted: true } : {}),
    ...Object.fromEntries(['cleanupFailed', 'observationOnly', 'runId', 'runState', 'runnerState',
      'receiptRef', 'observationRef', 'observedAt', 'next']
      .filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]])),
    error: { code: value.error.code,
      ...(value.error.causeCode === undefined ? {} : { causeCode: value.error.causeCode }) } };
}

/** Keep native scalars through projection; their large value has one lossless address. */
export function formatTaskReceipt(value, { receipt, committed, ...options } = {}) {
  const facts = committed ? committedTaskFacts(committed)
    : receipt && Object.hasOwn(receipt, 'target') ? taskReceiptFacts(receipt) : null;
  if (!facts) return formatBounded(value, options);
  const maxBytes = options.maxBytes ?? MAX_OUTPUT_BYTES;
  const encode = object => JSON.stringify(object) + '\n';
  const fits = object => Buffer.byteLength(encode(object), 'utf8') <= maxBytes;
  let detail;
  const writeDetail = typeof options.writeDetail === 'function' ? original => {
    if (detail === undefined) detail = options.writeDetail(original);
    return detail;
  } : undefined;
  let projected;
  try { projected = JSON.parse(formatBounded(value, { ...options, writeDetail })); }
  catch (error) {
    if (error?.code !== 'OUTPUT_ID_BUDGET_EXCEEDED' || detail === undefined) throw error;
    projected = { error: value.error };
  }
  let retained = { ...projected, ...facts, committed: true,
    ...(Object.hasOwn(value, 'replayed') ? { replayed: value.replayed } : {}),
    ...(committed ? { error: { ...projected.error, details: committed } } : {}) };
  if (fits(retained)) return encode(retained);
  requireValue(typeof writeDetail === 'function', 'DETAIL_WRITER_REQUIRED',
    'A detail writer is required before shortening an answer.');
  detail = writeDetail(value);
  retained = { ok: value.ok !== false, ...facts, committed: true,
    ...(Object.hasOwn(value, 'replayed') ? { replayed: value.replayed } : {}),
    ...(value.kind ? { kind: value.kind } : {}),
    ...(value.directives && { directives: { stopped: value.directives.stopped, see: 'brief --task' } }),
    ...(projected.error ? { error: { ...projected.error,
      ...(committed ? { details: committed } : {}) } } : {}),
    ...Object.fromEntries(['cleanupFailed', 'observationOnly', 'runId', 'runState', 'runnerState',
      'receiptRef', 'observationRef', 'observedAt', 'next']
      .filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]])),
    shortened: true, detail };
  if (!fits(retained)) {
    if (committed) retained.error.details = { detailRef: detail, jsonPointer: '/error/details' };
    else retained.result = { detailRef: detail, jsonPointer: '/result' };
  }
  requireValue(fits(retained), 'OUTPUT_ID_BUDGET_EXCEEDED',
    'The complete task receipt identities exceed the output budget.');
  return encode(retained);
}
