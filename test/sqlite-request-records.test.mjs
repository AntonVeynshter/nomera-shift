import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createRequestStorage, prepareRequestRecord, writePreparedRequest, readRequestEvidence,
  claimReceiptMaintenance, deleteExpiredReceiptBatch, reclaimReceiptPages,
  releaseReceiptMaintenance, readRequestEvent,
  RECEIPT_MAINTENANCE_INTERVAL_MS,
} from '../src/sqlite-request-records.mjs';

const AT = '2026-12-12T00:00:00.000Z';
const EXPIRED = '2026-12-13T00:00:00.000Z';
const digest = 'a'.repeat(64);
const later = milliseconds => new Date(Date.parse(AT) + milliseconds).toISOString();
function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = work(); db.exec('COMMIT'); return result; }
  catch (cause) { db.exec('ROLLBACK'); throw cause; }
}
function initialize(db) {
  db.exec('PRAGMA auto_vacuum=INCREMENTAL; PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL');
  db.exec('CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
  createRequestStorage(db);
}
function withDatabase(work) {
  const db = new DatabaseSync(':memory:');
  try { initialize(db); return work(db); }
  finally { db.close(); }
}
function prepared(index = 1, changes = {}) {
  const receipt = {
    requestId: 'request-' + index, digest, operation: 'edit', actorId: 'actor',
    projectId: 'project', target: { kind: 'task', id: 'task' }, at: AT,
    revision: index, eventSeq: index, result: { state: 'open' }, ...changes,
  };
  const event = receipt.eventSeq === null ? null : {
    seq: receipt.eventSeq, id: 'event-' + index, projectId: receipt.projectId,
    taskId: receipt.target.kind === 'task' ? receipt.target.id : null,
    subjectKind: receipt.target.kind, action: receipt.operation, at: receipt.at,
    actor: { id: receipt.actorId }, beforeRevision: receipt.revision - 1,
    afterRevision: receipt.revision, details: { requestId: receipt.requestId },
  };
  return prepareRequestRecord(receipt, event);
}
function read(db, requestId = 'request-1', nowUtc = AT, expectedDigest = digest) {
  return readRequestEvidence(db, { requestId, nowUtc, expectedDigest });
}
function claim(db, ownerId = 'cleaner', nowUtc = EXPIRED) {
  return transaction(db, () => claimReceiptMaintenance(db, { ownerId, nowUtc }));
}
function clean(db, held, nowUtc = EXPIRED, limit = 32) {
  return transaction(db, () => deleteExpiredReceiptBatch(db, { claim: held, nowUtc, limit }));
}

test('live replay contains only a bounded short receipt; journal survives its exact 24-hour expiry', () => withDatabase(db => {
  const item = prepared();
  transaction(db, () => writePreparedRequest(db, item));
  const live = read(db, 'request-1', later(86400000 - 1));
  assert.deepEqual(live, { receipt: item.receipt, committed: null, journalChecked: false });
  assert.equal(Object.hasOwn(live.receipt, 'task'), false);
  assert.equal(Object.hasOwn(live.receipt, 'request'), false);
  assert.deepEqual(db.prepare('PRAGMA table_info(receipts)').all().map(row => row.name),
    ['request_id', 'digest', 'expires_ms', 'json']);
  const expired = read(db, 'request-1', EXPIRED);
  assert.equal(expired.receipt, null);
  assert.equal(expired.committed.source, 'event');
  assert.equal(expired.committed.eventSeq, 1);
  assert.equal(expired.committed.revision, 1);
  assert.equal(Object.hasOwn(expired.committed, 'result'), false);
  const held = claim(db);
  assert.deepEqual(clean(db, held), { removedCount: 1, more: false });
  assert.deepEqual(read(db, 'request-1', EXPIRED), expired);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 1);
}));

test('changed original intent conflicts both before and after receipt deletion', () => withDatabase(db => {
  transaction(db, () => writePreparedRequest(db, prepared()));
  assert.throws(() => read(db, 'request-1', AT, 'b'.repeat(64)), { code: 'REQUEST_ID_CONFLICT' });
  clean(db, claim(db));
  assert.throws(() => read(db, 'request-1', EXPIRED, 'b'.repeat(64)), { code: 'REQUEST_ID_CONFLICT' });
  assert.deepEqual(read(db, 'never-seen', EXPIRED), { receipt: null, committed: null, journalChecked: true });
}));

test('an eventless renewal becomes unknown after cleanup, never a fabricated old outcome', () => withDatabase(db => {
  const item = prepared(1, {
    operation: 'renew', eventSeq: null,
    result: { assignmentId: 'lease', assignmentGeneration: 4, renewalNumber: 7,
      expiresAt: '2026-12-12T01:00:00.000Z' },
  });
  transaction(db, () => writePreparedRequest(db, item));
  assert.equal(read(db).receipt.result.renewalNumber, 7);
  const expired = read(db, 'request-1', EXPIRED);
  assert.equal(expired.receipt, null);
  assert.equal(expired.committed.source, 'expired_receipt');
  assert.equal(expired.committed.eventSeq, null);
  clean(db, claim(db));
  assert.deepEqual(read(db, 'request-1', EXPIRED), { receipt: null, committed: null, journalChecked: true });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 0);
}));

test('500 eventless records keep no journal entries; expiry ignores task state and supports UTC jumps', () => withDatabase(db => {
  transaction(db, () => {
    for (let index = 1; index <= 500; index++) writePreparedRequest(db, prepared(index, {
      operation: 'renew', eventSeq: null, revision: 1,
      result: { state: index % 2 ? 'done' : 'in_progress', renewalNumber: index },
    }));
  });
  assert.equal(read(db, 'request-500', later(22 * 3600000)).receipt.result.renewalNumber, 500);
  assert.equal(read(db, 'request-500', later(26 * 3600000)).receipt, null);
  assert.equal(read(db, 'request-500', later(20 * 3600000)).receipt.result.renewalNumber, 500);
  const held = claim(db);
  let total = 0;
  for (;;) {
    const result = clean(db, held);
    assert.ok(result.removedCount <= 32);
    total += result.removedCount;
    if (!result.more) break;
  }
  assert.equal(total, 500);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM receipts').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 0);
}));

test('two clients serialize cleanup claims and release the writer between batches', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-request-records-'));
  const filename = path.join(directory, 'state.sqlite');
  let first, second;
  try {
    first = new DatabaseSync(filename);
    initialize(first);
    first.exec('PRAGMA journal_mode=WAL');
    second = new DatabaseSync(filename);
    second.exec('PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');
    transaction(first, () => {
      for (let index = 1; index <= 4; index++) writePreparedRequest(first, prepared(index));
    });
    const held = claim(first, 'first');
    assert.equal(claim(second, 'second'), null);
    assert.deepEqual(clean(first, held, EXPIRED, 2), { removedCount: 2, more: true });
    transaction(second, () => second.prepare('INSERT INTO meta(key,value) VALUES (?,?)').run('other-writer', 'progress'));
    assert.deepEqual(clean(first, held, EXPIRED, 2), { removedCount: 2, more: false });
    transaction(first, () => releaseReceiptMaintenance(first, { claim: held, nowUtc: EXPIRED }));
    assert.equal(claim(second, 'second'), null);
    const next = new Date(Date.parse(EXPIRED) + RECEIPT_MAINTENANCE_INTERVAL_MS).toISOString();
    const replacement = claim(second, 'second', next);
    assert.equal(replacement.ownerId, 'second');
    assert.throws(() => clean(first, held, next), { code: 'MAINTENANCE_CLAIM_EXPIRED' });
    assert.equal(first.prepare('SELECT value FROM meta WHERE key=?').get('other-writer').value, 'progress');
    assert.equal(first.prepare('SELECT COUNT(*) AS n FROM events').get().n, 4);
  } finally {
    if (second) second.close();
    if (first) first.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('incremental reclaim uses bounded separate transactions and preserves durable events', () => withDatabase(db => {
  const largeResult = {
    state: 's'.repeat(200), status: 't'.repeat(200), decision: 'd'.repeat(200),
    assignmentId: 'a'.repeat(200), commentId: 'c'.repeat(200), questionId: 'q'.repeat(200),
    runId: 'r'.repeat(200), grantId: 'g'.repeat(200), attemptId: 'i'.repeat(200),
  };
  transaction(db, () => {
    for (let index = 1; index <= 96; index++) writePreparedRequest(db,
      prepared(index, { actorId: 'a'.repeat(200), result: largeResult }));
  });
  const held = claim(db);
  for (;;) if (!clean(db, held).more) break;
  const freeBefore = db.prepare('PRAGMA freelist_count').get().freelist_count;
  const pagesBefore = db.prepare('PRAGMA page_count').get().page_count;
  assert.ok(freeBefore > 16);
  const result = transaction(db, () => reclaimReceiptPages(db, { claim: held, nowUtc: EXPIRED, pages: 4 }));
  assert.ok(result.reclaimedPages > 0 && result.reclaimedPages <= 4);
  assert.equal(result.remainingPages, freeBefore - result.reclaimedPages);
  assert.ok(db.prepare('PRAGMA page_count').get().page_count < pagesBefore);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 96);
  assert.equal(read(db, 'request-96', EXPIRED).committed.eventSeq, 96);
  assert.throws(() => transaction(db, () => reclaimReceiptPages(db,
    { claim: held, nowUtc: EXPIRED, pages: 0 })), { code: 'INVALID_INPUT' });
}));

test('the permanent review event remains the sole source after receipt cleanup', () => withDatabase(db => {
  const original = prepared(1, { operation: 'technical_review',
    result: { reviewRef: 'review:request-1', decision: 'accepted' } });
  const record = { ref: 'review:request-1', committedRevision: 1, requestDigest: digest };
  const event = { ...original.event, details: { ...original.event.details, technicalReview: record } };
  transaction(db, () => writePreparedRequest(db, prepareRequestRecord(original.receipt, event)));
  clean(db, claim(db));
  const found = readRequestEvent(db, 'request-1');
  assert.deepEqual(found.event, event);
  assert.equal(found.fingerprint.digest, digest);
  assert.equal(found.fingerprint.eventSeq, 1);
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='technical_review_bindings'").get(), undefined);
  assert.equal(read(db, 'request-1', EXPIRED).committed.operation, 'technical_review');
}));

test('old renewal events are retained while new renewal records remain eventless', () => withDatabase(db => {
  transaction(db, () => {
    writePreparedRequest(db, prepared(1, { operation: 'renew', result: { renewalNumber: 3 } }));
    writePreparedRequest(db, prepared(2, { operation: 'renew', revision: 1, eventSeq: null,
      result: { renewalNumber: 4 } }));
  });
  clean(db, claim(db));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 1);
  assert.equal(read(db, 'request-1', EXPIRED).committed.eventSeq, 1);
  assert.equal(read(db, 'request-2', EXPIRED).committed, null);
}));

test('native hard size guard and corrupt-column detection prevent replaying invalid evidence', () => withDatabase(db => {
  assert.throws(() => db.prepare('INSERT INTO receipts(request_id,digest,expires_ms,json) VALUES (?,?,?,?)')
    .run('bad', digest, Date.parse(EXPIRED), 'x'.repeat(4097)));
  transaction(db, () => writePreparedRequest(db, prepared()));
  db.prepare('UPDATE receipts SET expires_ms=expires_ms+1 WHERE request_id=?').run('request-1');
  assert.throws(() => read(db), { code: 'NATIVE_STATE_CONFLICT' });
}));

test('request ID reuse rolls back atomically and budget expiry occurs before cleanup writes', () => withDatabase(db => {
  transaction(db, () => writePreparedRequest(db, prepared()));
  assert.throws(() => transaction(db, () => writePreparedRequest(db,
    prepared(2, { requestId: 'request-1' }))));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM receipts').get().n, 1);
  const held = claim(db);
  const deadline = Object.assign(new Error('original deadline'), { code: 'OPERATION_TIMEOUT' });
  assert.throws(() => transaction(db, () => deleteExpiredReceiptBatch(db,
    { claim: held, nowUtc: EXPIRED }, { beforeQuery() { throw deadline; } })), error => error === deadline);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM receipts').get().n, 1);
  assert.equal(read(db, 'request-1', EXPIRED).committed.eventSeq, 1);
}));

test('role-policy events retain a global target and cannot masquerade as task events', () => withDatabase(db => {
  const item = prepared(1, {
    operation: 'role_policy_update', target: { kind: 'role_policy', id: 'project' },
    result: { policyRevision: 1, changedCount: 2, removedCount: 0 },
  });
  transaction(db, () => writePreparedRequest(db, item));
  clean(db, claim(db));
  assert.deepEqual(read(db, 'request-1', EXPIRED).committed.target, { kind: 'role_policy', id: 'project' });
  assert.throws(() => prepareRequestRecord(item.receipt, { ...item.event, taskId: 'task' }),
    { code: 'INVALID_INPUT' });
}));

test('a journal event never accepts NULL or zero automatic rowid allocation', () => withDatabase(db => {
  const item = prepared();
  assert.throws(() => prepareRequestRecord({ ...item.receipt, eventSeq: null },
    { ...item.event, seq: null }), { code: 'INVALID_INPUT' });
  assert.throws(() => prepareRequestRecord({ ...item.receipt, eventSeq: 0 },
    { ...item.event, seq: 0 }), { code: 'INVALID_INPUT' });
  assert.throws(() => transaction(db, () => writePreparedRequest(db, {
    ...item, event: { ...item.event, seq: null }, receipt: { ...item.receipt, eventSeq: null },
  })), { code: 'INVALID_INPUT' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 0);
}));

test('a backward UTC jump reissues maintenance and fences the old generation', () => withDatabase(db => {
  transaction(db, () => writePreparedRequest(db, prepared()));
  const held = claim(db, 'same-owner', EXPIRED);
  const back = later(22 * 3600000);
  const replacement = claim(db, 'same-owner', back);
  assert.equal(replacement.generation, held.generation + 1);
  assert.equal(replacement.nextAtMs, Date.parse(back) + RECEIPT_MAINTENANCE_INTERVAL_MS);
  assert.throws(() => clean(db, held, back), { code: 'MAINTENANCE_CLAIM_EXPIRED' });
  assert.deepEqual(clean(db, replacement, back), { removedCount: 0, more: false });
  assert.equal(read(db, 'request-1', back).receipt.requestId, 'request-1');
}));

test('global target mismatch and stored non-object evidence have stable refusals', () => withDatabase(db => {
  const global = prepared(1, { operation: 'role_policy_update',
    target: { kind: 'role_policy', id: 'project' }, result: { policyRevision: 1 } });
  assert.throws(() => prepareRequestRecord({ ...global.receipt,
    target: { kind: 'role_policy', id: 'other' } }, global.event), { code: 'INVALID_INPUT' });
  transaction(db, () => writePreparedRequest(db, prepared()));
  clean(db, claim(db));
  db.prepare('UPDATE events SET json=? WHERE request_id=?').run('null', 'request-1');
  assert.throws(() => read(db, 'request-1', EXPIRED), { code: 'NATIVE_STATE_CONFLICT' });
  assert.throws(() => readRequestEvent(db, 'request-1'), { code: 'NATIVE_STATE_CONFLICT' });
  db.prepare('UPDATE events SET json=? WHERE request_id=?').run('[]', 'request-1');
  assert.throws(() => readRequestEvent(db, 'request-1'), { code: 'NATIVE_STATE_CONFLICT' });
}));
