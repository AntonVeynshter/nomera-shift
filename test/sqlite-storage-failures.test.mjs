import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  closeSync, fsyncSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore, StoreError } from '../src/store.mjs';
import { encodeSqlString } from '../src/sqlite-utf8-strings.mjs';
import { buildShortReceipt, SHORT_RECEIPT_MAX_BYTES } from '../src/sqlite-short-receipt.mjs';
import { snapshotSqliteAuthority, snapshotSqliteTree } from './support/sqlite-readonly.mjs';

const RECEIPT_INSERT = 'INSERT INTO receipts(request_id,digest,expires_ms,json) VALUES (?,?,?,?)';
const SQLITE_FULL = 13;
const SQLITE_NOTADB = 26;

// These are valid bounded, nonblank, well-formed IDs. JSON must escape U+0001;
// the actual SQL TEXT key remains 200 UTF-8 bytes. No request body is padding.
const wideId = prefix => prefix + '\u0001'.repeat(200 - prefix.length);

function checkedShortReceipt(value, options) {
  const { expiresAt, ...input } = value;
  const checked = buildShortReceipt(input, options);
  assert.deepEqual(value, checked, 'The real receipt must satisfy the production short-receipt contract.');
  assert.equal(expiresAt, checked.expiresAt);
  assert.ok(Buffer.byteLength(JSON.stringify(value), 'utf8') <= SHORT_RECEIPT_MAX_BYTES);
  return checked;
}

function fixture(t, { wideIds = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-sqlite-storage-failure-'));
  const settings = {
    dbPath: join(directory, 'coordination.sqlite'),
    projectId: wideIds ? wideId('P') : 'storage-failure-fixture',
  };
  const handles = [];
  const open = (extra = {}) => {
    const handle = openStore({ ...settings, ...extra });
    handles.push(handle);
    return handle;
  };
  t.after(() => {
    const failures = [];
    for (const handle of handles.reverse()) {
      try { handle.close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Owned storage-fault fixture did not close.');
    rmSync(directory, { recursive: true, force: true });
  });
  const actor = { sessionUuid: randomUUID(), name: 'Storage fault fixture', role: null };
  const store = open({ initialize: true });
  const input = {
    id: wideIds ? wideId('T') : 'retained-task', title: 'Keep the original task and receipts',
    acceptance: 'A failed write must not reset the authority.', resource: 'retained-resource',
  };
  const createContext = { actor, requestId: 'original-create' };
  const original = store.createTask(input, createContext);
  const originalTask = store.getTask(input.id);
  const prior = store.commentTask(input.id, { text: 'A previously committed comment.' }, {
    actor, requestId: 'original-comment', expectedRevision: originalTask.revision,
  });
  // Historical task snapshots are not part of short mutation results. Read the
  // current task explicitly, retaining the public getRequest/replay assertions.
  const priorTask = store.getTask(input.id);
  const receipt = store.getRequest(createContext.requestId);
  assert.equal(receipt.requestId, createContext.requestId);
  checkedShortReceipt(receipt.result);
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.equal(Object.hasOwn(receipt.result, 'task'), false);
  assert.deepEqual(receipt.result, original);
  assert.equal(store.events({}).items.length, 2);
  return { directory, settings, open, store, actor, input, createContext, original, prior, priorTask, receipt };
}

function observeError(work) {
  try { work(); } catch (error) { return error; }
  assert.fail('The real storage fault must refuse the operation.');
}

function errorData(error) {
  return { name: error?.name, code: error?.code, details: error?.details ?? null };
}

function assertBackendCode(error, sqliteCode) {
  assert.ok(error instanceof StoreError, 'Public Store failures must have an explicit StoreError.');
  assert.equal(error.code, 'BACKEND_ERROR');
  assert.equal(error.details.sqliteCode, sqliteCode, 'The actual SQLite storage error must remain identifiable.');
}

function writeHeader(dbPath, bytes) {
  assert.equal(bytes.length, 16);
  const fd = openSync(dbPath, 'r+');
  try {
    assert.equal(writeSync(fd, bytes, 0, bytes.length, 0), bytes.length);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}

test('SQLite FULL during receipt insertion preserves every prior record and the original receipt', t => {
  const prepare = DatabaseSync.prototype.prepare;
  const requestId = wideId('full-');
  let armed = false, attempts = 0, nativeFailure = null, limitedDatabase = null, originalLimit = null;
  let staged = null, pageLimit = null, capAttempted = false;
  // This forwarding observer is installed before Store construction so retained
  // statements remain observable. It never supplies a SQL answer or an error.
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    const statement = Reflect.apply(prepare, this, [sql, ...args]);
    if (sql !== RECEIPT_INSERT) return statement;
    const database = this, run = statement.run;
    statement.run = function (...parameters) {
      if (!armed || parameters[0] !== encodeSqlString(requestId)) {
        return Reflect.apply(run, this, parameters);
      }
      attempts++;
      limitedDatabase = database;
      const query = (text, ...values) => Reflect.apply(prepare, database, [text]).get(...values);
      originalLimit = query('PRAGMA max_page_count').max_page_count;
      const receipt = checkedShortReceipt(JSON.parse(parameters[3]), { reserveEventSequence: true });
      assert.equal(receipt.operation, 'claim');
      assert.equal(receipt.requestId, requestId);
      assert.equal(receipt.projectId, wideId('P'));
      assert.deepEqual(receipt.target, { kind: 'task', id: wideId('T') });
      assert.equal(receipt.result.state, 'in_progress');
      assert.equal(receipt.result.assignmentGeneration, 1);
      assert.equal(receipt.actorId, f.actor.sessionUuid);
      assert.match(receipt.result.assignmentId, /^[0-9a-f-]{36}$/i);
      const claimFields = new Set(['state', 'assignmentId', 'assignmentGeneration', 'renewalNumber', 'expiresAt']);
      assert.ok(Object.keys(receipt.result).every(key => claimFields.has(key)),
        'Only the real operation-specific claim result may contribute to receipt size.');
      assert.equal(parameters.length, 4);
      assert.equal(parameters[1], receipt.digest);
      assert.equal(parameters[2], Date.parse(receipt.expiresAt));
      assert.equal(parameters[3], JSON.stringify(receipt));
      // These are real writes already staged by this public Store mutation.
      // The original ledger is published only after its receipt is durable.
      const stagedTask = JSON.parse(query('SELECT json FROM tasks WHERE id=?', encodeSqlString(receipt.target.id)).json);
      assert.equal(receipt.revision, stagedTask.revision);
      assert.equal(receipt.result.assignmentId, stagedTask.assignment.id);
      assert.equal(receipt.result.assignmentGeneration, stagedTask.assignmentGeneration);
      assert.equal(receipt.result.expiresAt, stagedTask.assignment.expiresAt);
      staged = {
        taskRevision: stagedTask.revision,
        resourceRevision: query('SELECT native_revision FROM resources WHERE id=?', encodeSqlString('retained-resource')).native_revision,
        eventSeq: query('SELECT seq FROM events WHERE request_id=?', encodeSqlString(requestId)).seq,
      };
      const pages = query('PRAGMA page_count').page_count;
      const freePages = query('PRAGMA freelist_count').freelist_count;
      const pageSize = query('PRAGMA page_size').page_size;
      const receiptBytes = Buffer.byteLength(parameters[3], 'utf8');
      // This lower bound excludes the record header, rowid and integer expiry.
      // A payload greater than a page cannot fit in a table B-tree cell locally.
      const payloadLowerBoundBytes = receiptBytes + Buffer.byteLength(parameters[0], 'utf8') +
        Buffer.byteLength(parameters[1], 'utf8');
      pageLimit = {
        pages, freePages, pageSize, originalLimit, actualLimit: null,
        transactionBefore: database.isTransaction, receiptBytes, payloadLowerBoundBytes,
        reservedReceiptBytes: Buffer.byteLength(JSON.stringify({ ...receipt, eventSeq: Number.MAX_SAFE_INTEGER }), 'utf8'),
      };
      assert.ok(receiptBytes <= SHORT_RECEIPT_MAX_BYTES);
      assert.equal(freePages, 0, 'This exact owned fixture must have no reusable pages; do not skip or fake a different layout.');
      assert.ok(payloadLowerBoundBytes > pageSize,
        'The actual bounded receipt must require a new native overflow page on this SQLite build.');
      capAttempted = true;
      pageLimit.actualLimit = query('PRAGMA max_page_count = ' + pages).max_page_count;
      assert.equal(pageLimit.actualLimit, pages);
      // Constrain only this owned database. SQLite itself refuses the growth;
      // the machine disk is never filled and the native call is not replaced.
      try { return Reflect.apply(run, this, parameters); }
      catch (error) {
        let transactionAfter = null, transactionStateError = null;
        try { transactionAfter = database.isTransaction; }
        catch (observationError) { transactionStateError = errorData(observationError); }
        nativeFailure = {
          code: error.code, sqliteCode: error.errcode, message: error.message,
          transactionAfter, transactionStateError,
        };
        throw error;
      }
    };
    return statement;
  };
  const restoreObserver = () => {
    armed = false;
    DatabaseSync.prototype.prepare = prepare;
  };
  t.after(restoreObserver);

  const f = fixture(t, { wideIds: true });
  const before = snapshotSqliteAuthority(f.settings.dbPath, f.settings.projectId);
  const identity = statSync(f.settings.dbPath, { bigint: true });
  let failure = null, pageLimitRestore = { attempted: false };
  try {
    armed = true;
    try {
      f.store.claimTask(f.input.id, {}, {
        actor: f.actor, requestId, expectedRevision: f.priorTask.revision,
        assignmentId: null, assignmentGeneration: f.priorTask.assignmentGeneration,
      });
    } catch (error) { failure = error; }
  } finally {
    restoreObserver();
    if (capAttempted && limitedDatabase !== null && originalLimit !== null) {
      let database = limitedDatabase, temporary = null;
      pageLimitRestore = { attempted: true, mode: 'original_connection', actualLimit: null, error: null, closeError: null };
      try {
        if (database.isOpen === false) {
          // A real cancellation may quarantine/close its native connection.
          // Verify the existing authority before opening a fixture-only handle.
          const current = statSync(f.settings.dbPath, { bigint: true });
          assert.equal(current.dev, identity.dev);
          assert.equal(current.ino, identity.ino);
          temporary = new DatabaseSync(f.settings.dbPath);
          database = temporary;
          pageLimitRestore.mode = 'owned_connection_after_native_close';
        }
        pageLimitRestore.actualLimit = Reflect.apply(prepare, database,
          ['PRAGMA max_page_count = ' + originalLimit]).get().max_page_count;
      } catch (error) {
        // A restore failure is separate evidence; it must not replace the
        // original native SQLITE_FULL classification captured above.
        pageLimitRestore.error = { ...errorData(error), message: error.message };
      } finally {
        if (temporary !== null) {
          try { temporary.close(); }
          catch (error) { pageLimitRestore.closeError = { ...errorData(error), message: error.message }; }
        }
      }
    }
  }

  t.diagnostic('SQLITE_FULL_EVIDENCE ' + JSON.stringify({
    attempts, nativeFailure, publicFailure: errorData(failure), staged, pageLimit, pageLimitRestore,
  }));
  assert.equal(attempts, 1, 'No retry may repeat the failed native receipt insert.');
  assert.deepEqual({ code: nativeFailure?.code, sqliteCode: nativeFailure?.sqliteCode },
    { code: 'ERR_SQLITE_ERROR', sqliteCode: SQLITE_FULL });
  assertBackendCode(failure, SQLITE_FULL);
  assert.equal(pageLimit.actualLimit, pageLimit.pages);
  assert.equal(pageLimit.transactionBefore, true);
  assert.equal(nativeFailure.transactionAfter, false, 'Native SQLITE_FULL ended the transaction before COMMIT.');
  assert.equal(nativeFailure.transactionStateError, null);
  assert.equal(pageLimit.freePages, 0);
  assert.ok(pageLimit.receiptBytes <= SHORT_RECEIPT_MAX_BYTES);
  assert.ok(pageLimit.reservedReceiptBytes <= SHORT_RECEIPT_MAX_BYTES);
  assert.ok(pageLimit.payloadLowerBoundBytes > pageLimit.pageSize);
  assert.equal(pageLimitRestore.attempted, true);
  assert.equal(pageLimitRestore.error, null);
  assert.equal(pageLimitRestore.closeError, null);
  assert.equal(pageLimitRestore.actualLimit, originalLimit);
  assert.equal(staged.taskRevision, f.priorTask.revision + 1);
  assert.equal(staged.resourceRevision, String(BigInt(before.resources[0].nativeRevision) + 1n));
  assert.equal(staged.eventSeq, before.ledger.seq + 1);
  assert.deepEqual(snapshotSqliteAuthority(f.settings.dbPath, f.settings.projectId), before,
    'Task, resource, event, receipt, request fingerprint, role policy and ledger must all roll back.');
  assert.deepEqual(f.store.getTask(f.input.id), f.priorTask);
  assert.deepEqual(f.store.getRequest(f.createContext.requestId), f.receipt);
  assert.equal(f.store.getRequest(requestId), null);
  const afterIdentity = statSync(f.settings.dbPath, { bigint: true });
  assert.equal(afterIdentity.dev, identity.dev);
  assert.equal(afterIdentity.ino, identity.ino, 'Failure must not replace the authority file.');
  f.store.close();
  const reopened = f.open();
  assert.deepEqual(snapshotSqliteAuthority(f.settings.dbPath, f.settings.projectId), before);
  assert.deepEqual(reopened.getTask(f.input.id), f.priorTask);
  assert.deepEqual(reopened.getRequest(f.createContext.requestId), f.receipt);
  assert.equal(reopened.getRequest(requestId), null);

  // The failed request is never retried. A fresh request with the same original
  // observed fences proves the authority can still make one legitimate commit.
  const recoveryRequestId = 'recovered-claim';
  const recovered = reopened.claimTask(f.input.id, {}, {
    actor: f.actor, requestId: recoveryRequestId, expectedRevision: f.priorTask.revision,
    assignmentId: null, assignmentGeneration: f.priorTask.assignmentGeneration,
  });
  const recoveredTask = reopened.getTask(f.input.id);
  const recoveredReceipt = reopened.getRequest(recoveryRequestId);
  checkedShortReceipt(recoveredReceipt.result);
  assert.deepEqual(recoveredReceipt.result, recovered);
  assert.equal(recoveredTask.revision, f.priorTask.revision + 1);
  assert.equal(recoveredTask.state, 'in_progress');
  assert.equal(recoveredTask.assignment.holder.sessionUuid, f.actor.sessionUuid);
  assert.equal(recoveredTask.assignmentGeneration, f.priorTask.assignmentGeneration + 1);
  assert.deepEqual(recoveredTask.comments, f.priorTask.comments);
  assert.deepEqual(recoveredTask.runHistory, f.priorTask.runHistory);
  const afterRecovery = snapshotSqliteAuthority(f.settings.dbPath, f.settings.projectId);
  assert.equal(afterRecovery.ledger.seq, before.ledger.seq + 1);
  assert.equal(afterRecovery.events.length, before.events.length + 1);
  assert.equal(afterRecovery.receipts.length, before.receipts.length + 1);
  assert.equal(afterRecovery.resources[0].nativeRevision, String(BigInt(before.resources[0].nativeRevision) + 1n));
  assert.deepEqual(reopened.getRequest(f.createContext.requestId), f.receipt);
  assert.equal(reopened.getRequest(requestId), null);
  const recoveredIdentity = statSync(f.settings.dbPath, { bigint: true });
  assert.equal(recoveredIdentity.dev, identity.dev);
  assert.equal(recoveredIdentity.ino, identity.ino);
  t.diagnostic('SQLITE_FULL_PRESERVATION ' + JSON.stringify({
    originalReceiptPreserved: true, fullAuthorityUnchangedBeforeRecovery: true,
    reopened: true, distinctRequestRecovery: true, failedRequestRetried: false,
  }));
});

test('SQLite corrupt non-SQLite header is refused without reset and preserves the original receipt bytes', t => {
  const f = fixture(t);
  const before = snapshotSqliteAuthority(f.settings.dbPath, f.settings.projectId);
  f.store.close();
  const healthyTree = snapshotSqliteTree(f.directory);
  assert.deepEqual(healthyTree.map(entry => entry.path), ['coordination.sqlite'],
    'Close and checkpoint the owned fixture before corrupting its file.');
  const healthy = readFileSync(f.settings.dbPath);
  assert.equal(healthy.subarray(0, 16).toString('ascii'), 'SQLite format 3\u0000');
  const damagedHeader = Buffer.alloc(16, 0x58);
  writeHeader(f.settings.dbPath, damagedHeader);
  const damagedBytes = readFileSync(f.settings.dbPath);
  const damagedTree = snapshotSqliteTree(f.directory);
  const identity = statSync(f.settings.dbPath, { bigint: true });
  assert.deepEqual(damagedBytes.subarray(16), healthy.subarray(16));

  const failures = [];
  for (const initialize of [false, true]) {
    const failure = observeError(() => f.open({ initialize }));
    failures.push({ initialize, error: failure });
    assert.deepEqual(snapshotSqliteTree(f.directory), damagedTree,
      'Neither ordinary open nor explicit initialization may reset corrupt bytes or create a replacement.');
    assert.deepEqual(readFileSync(f.settings.dbPath), damagedBytes);
    const current = statSync(f.settings.dbPath, { bigint: true });
    assert.equal(current.dev, identity.dev);
    assert.equal(current.ino, identity.ino);
  }

  // Repair only the deliberately injected header bytes in the test fixture.
  // Replacing the whole file from a saved copy could conceal product data loss.
  writeHeader(f.settings.dbPath, healthy.subarray(0, 16));
  assert.deepEqual(readFileSync(f.settings.dbPath), healthy);
  assert.deepEqual(snapshotSqliteTree(f.directory), healthyTree);
  const reopened = f.open();
  assert.deepEqual(snapshotSqliteAuthority(f.settings.dbPath, f.settings.projectId), before);
  assert.deepEqual(reopened.getTask(f.input.id), f.priorTask);
  assert.deepEqual(reopened.getRequest(f.createContext.requestId), f.receipt);
  assert.deepEqual(reopened.createTask(f.input, f.createContext, { includeOutcome: true }),
    { result: f.original, replayed: true });
  assert.deepEqual(snapshotSqliteAuthority(f.settings.dbPath, f.settings.projectId), before);
  t.diagnostic('SQLITE_CORRUPT_HEADER_EVIDENCE ' + JSON.stringify({
    failures: failures.map(({ initialize, error }) => ({ initialize, ...errorData(error) })),
    damagedTreeUnchanged: true, onlyInjectedHeaderRestored: true, originalReceiptPreserved: true,
  }));
  for (const { error } of failures) assertBackendCode(error, SQLITE_NOTADB);
});
