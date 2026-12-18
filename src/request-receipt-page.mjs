import { createHash } from 'node:crypto';
import { requireValue } from './errors.mjs';
import { requireExecutionBudget } from './execution-context.mjs';
import { MAX_OUTPUT_BYTES } from './format.mjs';
import { projectCommittedRequest } from './task-receipt.mjs';

const PAYLOAD_BYTES = 512;
const encode = value => JSON.stringify(value) + '\n';
const fits = value => Buffer.byteLength(encode(value), 'utf8') <= MAX_OUTPUT_BYTES;
const has = (value, key) => Object.hasOwn(value, key);

function cleanupReserve(value) {
  return { ...value, ok: false, cleanupFailed: true, error: { code: 'A'.repeat(80) } };
}

function publicCode(error) {
  if ((error?.name === 'ShiftError' || error?.name === 'StoreError') &&
      typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code)) return error.code;
  if (['ENOENT', 'EACCES', 'EPERM', 'EEXIST', 'ENOTDIR', 'EISDIR'].includes(error?.code)) {
    return 'LOCAL_IO_' + error.code;
  }
  return 'INTERNAL_ERROR';
}

export function normalizeRequestPageCLI(args, { positional, flags }) {
  requireValue(Array.isArray(args) && args.every(value => typeof value === 'string'),
    'ARGUMENT_INVALID', 'CLI arguments must be strings.');
  requireValue(args.reduce((sum, value) => sum + Buffer.byteLength(value, 'utf8') + 1, 0) <= 65536,
    'ARGUMENT_TOO_LARGE', 'The complete request page command exceeds its input budget.');
  requireValue(positional.length === 3 && positional[0] === 'request' && positional[1] === 'show',
    'ARGUMENT_INVALID', 'Use request show REQUEST_ID with page options.');
  const requestId = positional[2];
  requireValue(typeof requestId === 'string' && requestId.trim().length > 0 && requestId.length <= 200,
    'ARGUMENT_INVALID', 'The request ID must be a nonblank string of at most 200 UTF-16 units.');
  const offsetText = has(flags, 'offset') ? flags.offset : '0';
  requireValue(typeof offsetText === 'string' && /^\d+$/.test(offsetText) &&
    Number.isSafeInteger(Number(offsetText)), 'REQUEST_OFFSET_INVALID',
  'The receipt offset must be a nonnegative safe integer.');
  const offset = Number(offsetText);
  let snapshot;
  if (has(flags, 'snapshot')) {
    requireValue(typeof flags.snapshot === 'string' && /^[0-9a-f]{64}$/i.test(flags.snapshot),
      'REQUEST_SNAPSHOT_INVALID', 'A receipt snapshot must be a SHA-256 digest.');
    snapshot = flags.snapshot.toLowerCase();
  }
  requireValue(offset === 0 || snapshot !== undefined, 'REQUEST_SNAPSHOT_REQUIRED',
    'A later receipt page requires the first page snapshot.');
  const input = { requestId, offset, ...(snapshot === undefined ? {} : { snapshot }) };
  // Serialization reserves only. These future coordinates are never reported as facts.
  const reserve = cleanupReserve({ ok: true, kind: 'request-receipt-page',
    projectId: 'P'.repeat(96), requestId, committed: true, snapshot: 'a'.repeat(64),
    offset: Number.MAX_SAFE_INTEGER, nextOffset: Number.MAX_SAFE_INTEGER,
    totalBytes: Number.MAX_SAFE_INTEGER, eof: false, chunk: '\u0000' });
  requireValue(fits(reserve), 'OUTPUT_ID_BUDGET_EXCEEDED',
    'The complete receipt page identity cannot fit its application reply.');
  return input;
}

function serializeReceipt(receipt) {
  const bytes = Buffer.from(JSON.stringify(receipt) + '\n', 'utf8');
  return { bytes, snapshot: createHash('sha256').update(bytes).digest('hex') };
}

function validateCursor(document, input) {
  requireValue(input.snapshot === undefined || input.snapshot === document.snapshot,
    'REQUEST_SNAPSHOT_MISMATCH', 'The selected receipt does not match this snapshot.');
  const { bytes } = document;
  requireValue(input.offset <= bytes.length && (input.offset === bytes.length ||
    (bytes[input.offset] & 0xc0) !== 0x80), 'REQUEST_OFFSET_INVALID',
  'The receipt offset must be inside the document at a UTF-8 character boundary.');
}

function receiptPage(document, input, projectId) {
  const { bytes, snapshot } = document;
  let end = Math.min(input.offset + PAYLOAD_BYTES, bytes.length);
  while (end < bytes.length && end > input.offset && (bytes[end] & 0xc0) === 0x80) end--;
  const text = bytes.subarray(input.offset, end).toString('utf8');
  const page = chunk => {
    const next = input.offset + Buffer.byteLength(chunk, 'utf8');
    return { ok: true, kind: 'request-receipt-page', projectId, requestId: input.requestId,
      committed: true, snapshot, offset: input.offset,
      nextOffset: next < bytes.length ? next : null, totalBytes: bytes.length,
      eof: next === bytes.length, chunk };
  };
  const complete = page(text);
  if (fits(cleanupReserve(complete))) return complete;
  // The full EOF candidate was checked first. Every proper prefix continues,
  // so encoded size is monotonic, including the next byte offset.
  const points = Array.from(text);
  let lower = 0, upper = points.length - 1;
  while (lower < upper) {
    const middle = Math.ceil((lower + upper) / 2);
    if (fits(cleanupReserve(page(points.slice(0, middle).join(''))))) lower = middle;
    else upper = middle - 1;
  }
  requireValue(lower > 0 || input.offset === bytes.length, 'OUTPUT_ID_BUDGET_EXCEEDED',
    'The admitted receipt page could not make UTF-8 progress.');
  return page(points.slice(0, lower).join(''));
}

// Caller supplies only projectCommittedRequest's nominal, scope-checked result.
// A read status is not a replay/dispatch and an expired body cannot be paged.
function requestJournalFailure(journal, { kind, cleanupFailed }) {
  const original = journal.committed;
  const facts = { projectId: original.projectId, requestId: journal.requestId,
    actorId: original.actorId, target: original.target, operation: original.operation,
    asOf: original.at, revision: original.revision, eventSeq: original.eventSeq,
    currentRevision: journal.currentRevision, committed: true,
    replayed: false, effect: 'committed', retryable: false };
  const value = { ok: false, kind, ...facts,
    ...(cleanupFailed ? { cleanupFailed: true } : {}),
    error: { code: 'ALREADY_COMMITTED', details: journal } };
  if (fits(value)) return { output: encode(value), exitCode: 1 };
  // Keep every actual target/coordinate when duplicated fingerprint diagnostics
  // do not fit. No replacement receipt, scalar body or detail is manufactured.
  const compact = { ok: false, kind, ...facts,
    ...(cleanupFailed ? { cleanupFailed: true } : {}),
    ...(journal.currentRevisionError ? { currentRevisionError: journal.currentRevisionError } : {}),
    evidenceOmitted: true, error: { code: 'ALREADY_COMMITTED' } };
  requireValue(fits(compact), 'OUTPUT_ID_BUDGET_EXCEEDED',
    'The complete recorded request and target identities exceed the recovery frame.');
  return { output: encode(compact), exitCode: 1 };
}

export function requestPageFailure(error, {
  input, profile, document, receiptAvailable = false, cleanupFailed = false,
  journal, kind = 'request-receipt-error',
} = {}) {
  if (journal) return requestJournalFailure(journal, { kind, cleanupFailed });
  const value = { ok: false, kind,
    ...(profile ? { projectId: profile.projectId } : {}),
    ...(input ? { requestId: input.requestId } : {}),
    ...(receiptAvailable ? { committed: true } : {}),
    ...(document ? { snapshot: document.snapshot, totalBytes: document.bytes.length } : {}),
    ...(cleanupFailed ? { cleanupFailed: true } : {}),
    error: { code: publicCode(error) } };
  const output = encode(value);
  requireValue(Buffer.byteLength(output, 'utf8') <= MAX_OUTPUT_BYTES,
    'OUTPUT_ID_BUDGET_EXCEEDED', 'The complete receipt error exceeds its admitted frame.');
  return { output, exitCode: 1 };
}

export async function readRequestReceiptPage(profile, input, {
  operationContext, openStore, storeOptions,
}) {
  let connection, document, page, primary, StoreError, journal;
  let receiptAvailable = false, primaryFailed = false, cleanupFailed = false;
  try {
    requireExecutionBudget(operationContext);
    connection = await openStore({ ...storeOptions, initialize: false, readOnly: true, operationContext });
    requireExecutionBudget(operationContext);
    ({ StoreError } = await import('./store.mjs'));
    requireExecutionBudget(operationContext);
    // The native handle owns this same context; getRequest has no runtime argument.
    let receipt;
    try { receipt = connection.getRequest(input.requestId); }
    catch (error) {
      journal = projectCommittedRequest(error,
        { requestId: input.requestId, projectId: profile.projectId }, StoreError);
      throw error;
    }
    requireValue(Boolean(receipt), 'REQUEST_NOT_FOUND',
      'No committed request with this ID was found; this does not authorize repeating an action.');
    receiptAvailable = true;
    // The owning read has completed. Serialization, cursor validation and framing
    // are pure; no clock check here may erase the known receipt.
    document = serializeReceipt(receipt);
    validateCursor(document, input);
    page = receiptPage(document, input, profile.projectId);
  } catch (error) { primaryFailed = true; primary = error; }
  finally {
    try { connection?.close(); } catch { cleanupFailed = true; }
  }
  if (primaryFailed) return requestPageFailure(primary, {
    input, profile, document, receiptAvailable, cleanupFailed, journal,
  });
  if (cleanupFailed) page = { ...page, ok: false,
    cleanupFailed: true, error: { code: 'STORE_CLOSE_FAILED' } };
  // Every page was measured with a larger cleanup reserve before close.
  return { output: encode(page), exitCode: cleanupFailed ? 1 : 0 };
}
