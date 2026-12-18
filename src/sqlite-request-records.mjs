import { fail } from './errors.mjs';
import { encodeSqlString } from './sqlite-utf8-strings.mjs';
import { buildShortReceipt, isShortReceiptLive } from './sqlite-short-receipt.mjs';

const NO_CHECK = () => {};
const MAINTENANCE_KEY = 'receiptMaintenance';
export const RECEIPT_MAINTENANCE_INTERVAL_MS = 15 * 60 * 1000;
export const RECEIPT_DELETE_BATCH_SIZE = 32;
export const RECEIPT_RECLAIM_BATCH_PAGES = 16;

/** New, empty supported destinations only. The caller owns the transaction. */
export const REQUEST_STORAGE_SCHEMA = [
  'CREATE TABLE events (' +
    'seq INTEGER PRIMARY KEY, task_id TEXT, request_id TEXT NOT NULL UNIQUE,' +
    "subject_kind TEXT NOT NULL CHECK(subject_kind IN ('task','role_policy'))," +
    'digest TEXT NOT NULL CHECK(length(digest)=64), operation TEXT NOT NULL,' +
    'actor_id TEXT NOT NULL, at TEXT NOT NULL, json TEXT NOT NULL,' +
    "CHECK((subject_kind='task' AND task_id IS NOT NULL) OR " +
    "(subject_kind='role_policy' AND task_id IS NULL)))",
  'CREATE INDEX events_task_seq ON events(task_id,seq)',
  'CREATE TABLE receipts (' +
    'request_id TEXT PRIMARY KEY NOT NULL, digest TEXT NOT NULL CHECK(length(digest)=64),' +
    'expires_ms INTEGER NOT NULL, json TEXT NOT NULL CHECK(length(CAST(json AS BLOB))<=4096))',
  'CREATE INDEX receipts_expiry ON receipts(expires_ms,request_id)',
].join(';\n') + ';';

function condition(ok, error, code, message, details = {}) {
  if (!ok) error(code, message, details);
}
function parse(text, field, error) {
  try { return JSON.parse(text); }
  catch { error('NATIVE_STATE_CONFLICT', 'Stored request evidence is not JSON.', { field }); }
}
function utcMs(value, field, error) {
  const ms = typeof value === 'string' ? Date.parse(value) : NaN;
  condition(Number.isFinite(ms) && new Date(ms).toISOString() === value, error,
    'INVALID_INPUT', 'Expected an exact ISO UTC timestamp.', { field });
  return ms;
}
function id(value, field, error) {
  condition(typeof value === 'string' && value.length > 0 && value.length <= 200 &&
    value.trim().length > 0, error, 'INVALID_INPUT', 'Expected a nonblank bounded ID.', { field });
  return encodeSqlString(value, { field, error });
}
function shortReceipt(value, options = {}) {
  const { expiresAt, ...input } = value;
  const receipt = buildShortReceipt(input, options);
  condition(expiresAt === undefined || expiresAt === receipt.expiresAt, fail,
    'INVALID_INPUT', 'Receipt expiry must be exactly 24 hours after commit time.', { field: 'expiresAt' });
  return receipt;
}

export function createRequestStorage(db, { beforeQuery = NO_CHECK } = {}) {
  beforeQuery();
  db.exec(REQUEST_STORAGE_SCHEMA);
}

/** Encode and size-check outside the writer. No original body or task survives. */
export function prepareRequestRecord(receiptValue, event, { reserveEventSequence = false } = {}) {
  const receipt = shortReceipt(receiptValue, { reserveEventSequence });
  if (event === null) {
    condition(receipt.eventSeq === null && receipt.operation === 'renew', fail,
      'INVALID_INPUT', 'Only a renewal may commit without a journal event.');
  } else {
    condition(event !== null && typeof event === 'object' && !Array.isArray(event) &&
      Number.isSafeInteger(event.seq) && event.seq > 0 &&
      event.projectId === receipt.projectId && event.seq === receipt.eventSeq &&
      event.details?.requestId === receipt.requestId && event.at === receipt.at &&
      event.afterRevision === receipt.revision, fail, 'INVALID_INPUT',
      'The journal event and short receipt identities disagree.');
    const kind = event.subjectKind ?? 'task';
    condition((kind === 'task' && receipt.target.kind === 'task' && event.taskId === receipt.target.id) ||
      (kind === 'role_policy' && receipt.target.kind === 'role_policy' &&
        receipt.target.id === receipt.projectId && event.taskId === null),
    fail, 'INVALID_INPUT', 'The journal subject and receipt target disagree.');
  }
  return {
    receipt, receiptJSON: JSON.stringify(receipt),
    event: event === null ? null : { ...event },
    eventJSON: event === null ? null : JSON.stringify(event),
  };
}

/** Apply the already prepared record under the caller's acquired writer. */
export function writePreparedRequest(db, prepared, {
  beforeQuery = NO_CHECK,
} = {}) {
  const receipt = prepared.receipt;
  if (prepared.event !== null) {
    const event = prepared.event;
    condition(Number.isSafeInteger(event.seq) && event.seq > 0 && event.seq === receipt.eventSeq,
      fail, 'INVALID_INPUT', 'A committed journal event requires its explicit positive sequence.');
    beforeQuery();
    db.prepare('INSERT INTO events(seq,task_id,request_id,subject_kind,digest,operation,actor_id,at,json)' +
      ' VALUES (?,?,?,?,?,?,?,?,?)').run(event.seq,
      encodeSqlString(event.taskId), receipt.requestId, event.subjectKind ?? 'task',
      receipt.digest, receipt.operation, receipt.actorId, receipt.at, prepared.eventJSON);
  }
  beforeQuery();
  db.prepare('INSERT INTO receipts(request_id,digest,expires_ms,json) VALUES (?,?,?,?)')
    .run(receipt.requestId, receipt.digest, Date.parse(receipt.expiresAt), prepared.receiptJSON);
}

function receiptFromRow(row, error, allowProjectOwnerEvidence = false) {
  if (!row) return null;
  const receipt = parse(row.json, 'receipt', error);
  condition(allowProjectOwnerEvidence === true || receipt === null ||
    typeof receipt !== 'object' || !Object.hasOwn(receipt, 'projectOwner'), error,
  'NATIVE_STATE_CONFLICT', 'This SQLite receipt format cannot contain project-owner evidence.',
  { requestId: row.request_id, field: 'receipt.projectOwner' });
  let checked;
  try { checked = shortReceipt(receipt); }
  catch (cause) {
    error('NATIVE_STATE_CONFLICT', 'Stored short receipt is invalid.',
      { requestId: row.request_id, causeCode: cause?.code, field: cause?.details?.field });
  }
  condition(checked.requestId === row.request_id && checked.digest === row.digest &&
    Date.parse(checked.expiresAt) === row.expires_ms, error, 'NATIVE_STATE_CONFLICT',
  'Stored receipt columns disagree with its identity.', { requestId: row.request_id });
  return checked;
}
function eventEvidence(row, error) {
  if (!row) return null;
  const event = parse(row.json, 'event', error);
  condition(event !== null && typeof event === 'object' && !Array.isArray(event), error,
    'NATIVE_STATE_CONFLICT', 'Stored journal evidence requires an object.', { requestId: row.request_id });
  condition(event.seq === row.seq && event.details?.requestId === row.request_id &&
    event.at === row.at && event.taskId === row.task_id &&
    (event.subjectKind ?? 'task') === row.subject_kind, error,
  'NATIVE_STATE_CONFLICT', 'Stored journal columns disagree with their event.',
  { requestId: row.request_id, eventSeq: row.seq });
  return {
    requestId: row.request_id, digest: row.digest, operation: row.operation,
    actorId: row.actor_id, projectId: event.projectId,
    target: { kind: row.subject_kind, id: row.task_id ?? event.projectId },
    at: row.at, revision: event.afterRevision, eventSeq: row.seq, source: 'event',
  };
}
function expiredEvidence(receipt) {
  return {
    requestId: receipt.requestId, digest: receipt.digest, operation: receipt.operation,
    actorId: receipt.actorId, projectId: receipt.projectId, target: receipt.target,
    at: receipt.at, revision: receipt.revision, eventSeq: receipt.eventSeq, source: 'expired_receipt',
  };
}

/**
 * Call inside one read snapshot or acquired writer. Absence is UNKNOWN, never
 * permission to refresh the original revision, assignment or renewal number.
 * A live receipt is replayable; older evidence proves commit without old state.
 */
export function readRequestEvidence(db, { requestId, nowUtc, expectedDigest }, {
  error = fail, beforeQuery = NO_CHECK, allowProjectOwnerEvidence = false,
} = {}) {
  const key = id(requestId, 'requestId', error);
  utcMs(nowUtc, 'nowUtc', error);
  beforeQuery();
  const receipt = receiptFromRow(db.prepare(
    'SELECT request_id,digest,expires_ms,json FROM receipts WHERE request_id=?').get(key),
  error, allowProjectOwnerEvidence);
  if (receipt && expectedDigest !== undefined && receipt.digest !== expectedDigest) {
    error('REQUEST_ID_CONFLICT', 'This request ID has a different original intent.', { requestId });
  }
  if (receipt && isShortReceiptLive(receipt, nowUtc)) {
    return { receipt, committed: null, journalChecked: false };
  }
  beforeQuery();
  const event = eventEvidence(db.prepare(
    'SELECT seq,task_id,request_id,subject_kind,digest,operation,actor_id,at,json' +
    ' FROM events WHERE request_id=?').get(key), error);
  if (event && expectedDigest !== undefined && event.digest !== expectedDigest) {
    error('REQUEST_ID_CONFLICT', 'The journal records a different original intent.', { requestId });
  }
  condition(!event || !receipt || (event.digest === receipt.digest &&
    event.eventSeq === receipt.eventSeq && event.operation === receipt.operation), error,
  'NATIVE_STATE_CONFLICT', 'The expired receipt and journal evidence disagree.', { requestId });
  return {
    receipt: null, committed: event ?? (receipt ? expiredEvidence(receipt) : null),
    journalChecked: true,
  };
}

const DETAIL_MAINTENANCE_STATES = new Set(['unbound', 'pending', 'complete', 'deferred']);

function maintenanceState(value, error) {
  if (value === undefined) return null;
  condition(value !== null && typeof value === 'object' && !Array.isArray(value), error,
    'NATIVE_STATE_CONFLICT', 'Stored receipt maintenance state requires an object.');
  condition(Number.isSafeInteger(value.nextAtMs) &&
    Number.isSafeInteger(value.generation) && value.generation > 0 &&
    typeof value.startedAt === 'string' && Number.isFinite(Date.parse(value.startedAt)) &&
    (value.ownerId === null || typeof value.ownerId === 'string'), error,
  'NATIVE_STATE_CONFLICT', 'Stored receipt maintenance state is invalid.');
  // Earlier schema5 candidates had only one non-resumable ownership record.
  // A released record completed M01 only; it never proves M13 cleanup.
  const state = {
    ...value,
    cycle: Object.hasOwn(value, 'cycle') ? value.cycle : value.generation,
    pending: Object.hasOwn(value, 'pending') ? value.pending : value.ownerId !== null,
    detailsState: Object.hasOwn(value, 'detailsState') ? value.detailsState : 'unbound',
  };
  condition(Number.isSafeInteger(state.cycle) && state.cycle > 0 && state.cycle <= state.generation &&
    typeof state.pending === 'boolean' && DETAIL_MAINTENANCE_STATES.has(state.detailsState), error,
  'NATIVE_STATE_CONFLICT', 'Stored receipt maintenance phases are invalid.');
  return state;
}

function readMaintenanceState(db, error, beforeQuery) {
  beforeQuery();
  const row = db.prepare('SELECT value FROM meta WHERE key=?').get(MAINTENANCE_KEY);
  return maintenanceState(row ? parse(row.value, 'receiptMaintenance', error) : undefined, error);
}

function maintenanceEligibility(state, milliseconds, includeDetails) {
  const sameCycle = state !== null && milliseconds >= Date.parse(state.startedAt) && milliseconds < state.nextAtMs;
  const availableWork = state !== null && (state.pending ||
    (includeDetails && ['unbound', 'pending'].includes(state.detailsState)));
  return {
    sameCycle,
    canClaim: !sameCycle || (state.ownerId === null && availableWork),
    nextAtMs: availableWork ? 0 : (state?.nextAtMs ?? 0),
  };
}

/** Read inside a snapshot; eligibility never grants maintenance ownership. */
export function readReceiptMaintenanceEligibility(db, { nowUtc, includeDetails = false }, {
  error = fail, beforeQuery = NO_CHECK,
} = {}) {
  condition(typeof includeDetails === 'boolean', error, 'INVALID_INPUT',
    'The detail cleanup capability must be explicit.', { field: 'includeDetails' });
  const milliseconds = utcMs(nowUtc, 'nowUtc', error);
  return maintenanceEligibility(readMaintenanceState(db, error, beforeQuery), milliseconds, includeDetails);
}

/**
 * One durable pass can span ordinary short clients. A successful bounded call
 * explicitly yields ownership; a crashed owner is not guessed dead and is
 * fenced only when the scheduled interval expires (or the UTC clock rolls back).
 */
export function claimReceiptMaintenance(db, { ownerId, nowUtc, includeDetails = false }, {
  error = fail, beforeQuery = NO_CHECK,
} = {}) {
  id(ownerId, 'maintenance.ownerId', error);
  condition(typeof includeDetails === 'boolean', error, 'INVALID_INPUT',
    'The detail cleanup capability must be explicit.', { field: 'includeDetails' });
  const milliseconds = utcMs(nowUtc, 'nowUtc', error);
  const old = readMaintenanceState(db, error, beforeQuery);
  const { sameCycle, canClaim } = maintenanceEligibility(old, milliseconds, includeDetails);
  if (!canClaim) return null;
  const generation = (old?.generation ?? 0) + 1;
  condition(Number.isSafeInteger(generation), error, 'NATIVE_STATE_CONFLICT', 'Maintenance generation exhausted.');
  const claim = sameCycle ? {
    ...old, ownerId, generation,
    detailsState: includeDetails && old.detailsState === 'unbound' ? 'pending' : old.detailsState,
  } : {
    ownerId, generation, cycle: generation, startedAt: nowUtc,
    nextAtMs: milliseconds + RECEIPT_MAINTENANCE_INTERVAL_MS,
    pending: true, detailsState: includeDetails ? 'pending' : 'unbound',
  };
  condition(Number.isSafeInteger(claim.nextAtMs), error, 'NATIVE_STATE_CONFLICT',
    'Maintenance schedule exceeded the safe time range.');
  beforeQuery();
  db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(MAINTENANCE_KEY, JSON.stringify(claim));
  return claim;
}

function requireMaintenanceOwner(db, claim, nowUtc, options) {
  const { error, beforeQuery } = options;
  const milliseconds = utcMs(nowUtc, 'nowUtc', error);
  beforeQuery();
  const row = db.prepare('SELECT value FROM meta WHERE key=?').get(MAINTENANCE_KEY);
  const current = maintenanceState(row ? parse(row.value, 'receiptMaintenance', error) : undefined, error);
  condition(current !== null && current.ownerId !== null && current.ownerId === claim?.ownerId &&
    current.generation === claim?.generation && current.startedAt === claim?.startedAt && current.nextAtMs === claim?.nextAtMs &&
    milliseconds < current.nextAtMs, error, 'MAINTENANCE_CLAIM_EXPIRED',
  'Receipt maintenance ownership changed or expired.');
  return current;
}

export function deleteExpiredReceiptBatch(db, { claim, nowUtc, limit = RECEIPT_DELETE_BATCH_SIZE }, {
  error = fail, beforeQuery = NO_CHECK,
} = {}) {
  condition(Number.isSafeInteger(limit) && limit > 0 && limit <= 256, error,
    'INVALID_INPUT', 'A receipt delete batch requires 1 to 256 rows.', { field: 'limit' });
  requireMaintenanceOwner(db, claim, nowUtc, { error, beforeQuery });
  const milliseconds = utcMs(nowUtc, 'nowUtc', error);
  beforeQuery();
  const result = db.prepare('DELETE FROM receipts WHERE request_id IN (' +
    'SELECT request_id FROM receipts WHERE expires_ms<=? ORDER BY expires_ms,request_id LIMIT ?)')
    .run(milliseconds, limit);
  beforeQuery();
  const more = db.prepare('SELECT 1 AS found FROM receipts WHERE expires_ms<=? LIMIT 1')
    .get(milliseconds) !== undefined;
  return { removedCount: Number(result.changes), more };
}

/** A separate short transaction from deletion; never full VACUUM. */
export function reclaimReceiptPages(db, {
  claim, nowUtc, pages = RECEIPT_RECLAIM_BATCH_PAGES,
}, { error = fail, beforeQuery = NO_CHECK } = {}) {
  condition(Number.isSafeInteger(pages) && pages > 0 && pages <= 128, error,
    'INVALID_INPUT', 'A reclaim batch requires 1 to 128 pages.', { field: 'pages' });
  requireMaintenanceOwner(db, claim, nowUtc, { error, beforeQuery });
  beforeQuery();
  condition(db.prepare('PRAGMA auto_vacuum').get().auto_vacuum === 2, error,
    'NATIVE_STATE_CONFLICT', 'Receipt reclamation requires incremental auto-vacuum.');
  beforeQuery();
  const before = db.prepare('PRAGMA freelist_count').get().freelist_count;
  if (before > 0) {
    beforeQuery();
    db.exec('PRAGMA incremental_vacuum(' + pages + ')');
  }
  beforeQuery();
  const after = db.prepare('PRAGMA freelist_count').get().freelist_count;
  return { reclaimedPages: before - after, remainingPages: after };
}

/** Release the active token while retaining the unfinished pass and phases. */
export function handoffReceiptMaintenance(db, {
  claim, nowUtc, pending = true, detailsState,
}, { error = fail, beforeQuery = NO_CHECK } = {}) {
  const current = requireMaintenanceOwner(db, claim, nowUtc, { error, beforeQuery });
  condition(typeof pending === 'boolean', error, 'INVALID_INPUT',
    'The receipt continuation state must be explicit.', { field: 'pending' });
  const phase = detailsState === undefined ? current.detailsState : detailsState;
  condition(DETAIL_MAINTENANCE_STATES.has(phase), error, 'INVALID_INPUT',
    'Unknown detail cleanup phase.', { field: 'detailsState' });
  condition(phase === current.detailsState || (current.detailsState === 'pending' &&
    ['complete', 'deferred'].includes(phase)), error, 'INVALID_INPUT',
  'A completed or unbound detail phase cannot be restarted inside the same pass.', { field: 'detailsState' });
  const handedOff = { ...current, ownerId: null, pending, detailsState: phase };
  beforeQuery();
  db.prepare('UPDATE meta SET value=? WHERE key=?')
    .run(JSON.stringify(handedOff), MAINTENANCE_KEY);
  return handedOff;
}

export function releaseReceiptMaintenance(db, { claim, nowUtc, detailsState }, {
  error = fail, beforeQuery = NO_CHECK,
} = {}) {
  return handoffReceiptMaintenance(db, { claim, nowUtc, pending: false, detailsState }, { error, beforeQuery });
}

/** Read the actual permanent event and its indexed fingerprint in one view. */
export function readRequestEvent(db, requestId, {
  error = fail, beforeQuery = NO_CHECK,
} = {}) {
  const key = id(requestId, 'requestId', error);
  beforeQuery();
  const row = db.prepare('SELECT seq,task_id,request_id,subject_kind,digest,operation,actor_id,at,json' +
    ' FROM events WHERE request_id=?').get(key);
  if (!row) return { event: null, fingerprint: null };
  const fingerprint = eventEvidence(row, error);
  return { event: parse(row.json, 'event', error), fingerprint };
}
