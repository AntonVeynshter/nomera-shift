// Real temporary SQLite COMMIT acknowledgement and receipt-recovery faults.
// Historical displayed case identities are retained; no helper process is used.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore, StoreError } from '../src/store.mjs';

const PROJECT = 'beads-client-budget-fixture';
const REQUEST_ID = 'budget-fixture-create-01';
const ACTOR = { sessionUuid: 'a0000000-0000-4000-8000-000000000001', name: 'Budget fixture' };

for (const recovery of ['confirmed', 'absent', 'lookup-unavailable', 'conflicting-digest']) {
// Keep the established displayed identities while the fault bodies use SQLite.
  const legacyName = recovery === 'lookup-unavailable' ? 'lookup-too-large' : recovery;
  test('store uses one read-only receipt lookup after budget failure: ' + legacyName, () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-sqlite-recovery-'));
    const dbPath = path.join(root, 'coordination.sqlite');
    let commitAttempts = 0, recoveryLookups = 0, authorizationCalls = 0;
    let writerBegins = 0, domainStarts = 0, writerBeginsAfterLoss = 0, lostReply = false;
    const committedPhases = [];
    let phase;
    const store = openStore({
      dbPath, projectId: PROJECT, initialize: true,
      now: () => Date.parse('2026-12-09T12:00:00.000Z'),
      authorize() { authorizationCalls++; return true; },
    });
    const originalExec = DatabaseSync.prototype.exec;
    const originalPrepare = DatabaseSync.prototype.prepare;
    const transactions = new WeakMap();
    const restore = () => {
      DatabaseSync.prototype.exec = originalExec;
      DatabaseSync.prototype.prepare = originalPrepare;
    };
    try {
      // Each transaction really executes in SQLite. The acknowledgement fault
      // occurs after a real successful COMMIT, except the absent control, which
      // fails before COMMIT and permits the engine's real ROLLBACK.
      DatabaseSync.prototype.exec = function (sql) {
        if (sql === 'COMMIT' && transactions.get(this) === 'write'
            && originalPrepare.call(this, 'SELECT request_id FROM receipts WHERE request_id=?').get(REQUEST_ID)) {
          commitAttempts++;
          assert.equal(commitAttempts, 1, 'An uncertain commit must never be resubmitted.');
          if (recovery !== 'absent') {
            originalExec.call(this, sql);
            transactions.delete(this);
          }
          lostReply = true;
          throw new StoreError('FIXTURE_ACK_LOST', 'Synthetic lost SQLite commit acknowledgement.');
        }
        if (sql === 'BEGIN IMMEDIATE' && lostReply) writerBeginsAfterLoss++;
        const result = originalExec.call(this, sql);
        if (sql.startsWith('SAVEPOINT shift_writer_domain_')) domainStarts++;
        if (sql === 'COMMIT' && transactions.get(this) === 'write') committedPhases.push(phase);
        if (sql === 'BEGIN IMMEDIATE') { transactions.set(this, 'write'); writerBegins++; phase = 'registration'; }
        else if (sql === 'BEGIN') transactions.set(this, 'read');
        else if (sql === 'COMMIT' || sql === 'ROLLBACK') transactions.delete(this);
        return result;
      };
      DatabaseSync.prototype.prepare = function (sql) {
        const statement = originalPrepare.call(this, sql);
        // The first cold read performs receipt maintenance before writer registration.
        if (!domainStarts && transactions.get(this) === 'write') {
          if (sql.startsWith('INSERT INTO meta(key,value) ')) phase = 'claim';
          if (sql.startsWith('DELETE FROM receipts WHERE request_id IN (')) phase = 'delete';
          if (sql === 'PRAGMA freelist_count') phase = 'reclaim';
          if (sql === 'UPDATE meta SET value=? WHERE key=?') phase = 'release';
        }
        if (sql !== 'SELECT request_id,digest,expires_ms,json FROM receipts WHERE request_id=?') return statement;
        return {
          get(requestId) {
            const row = statement.get(requestId);
            if (commitAttempts === 0) return row;
            recoveryLookups++;
            assert.equal(requestId, REQUEST_ID);
            assert.equal(recoveryLookups, 1, 'Reconciliation is one read, not another mutation.');
            if (recovery === 'lookup-unavailable') {
              throw new StoreError('FIXTURE_RECEIPT_READ', 'Synthetic unavailable receipt observation.');
            }
            if (recovery !== 'conflicting-digest' || !row) return row;
            // Model a well-formed receipt for a different intent, not corrupt columns.
            const digest = '0'.repeat(64);
            return { ...row, digest, json: JSON.stringify({ ...JSON.parse(row.json), digest }) };
          },
        };
      };
      const create = () => store.createTask({
        id: 'vt-budget-fixture', title: 'SQLite receipt recovery',
        acceptance: 'Return the exact saved result without resubmitting a commit.',
      }, { actor: ACTOR, requestId: REQUEST_ID });
      let result;
      if (recovery === 'confirmed') result = create();
      else {
        assert.throws(create, error => {
          if (recovery === 'conflicting-digest') assert.equal(error.code, 'REQUEST_ID_CONFLICT');
          else {
            assert.equal(error.code, 'COMMIT_UNCONFIRMED');
            assert.deepEqual({ requestId: error.details.requestId, indeterminate: error.details.indeterminate },
              { requestId: REQUEST_ID, indeterminate: true });
            const failure = {
              name: 'StoreError', code: 'COMMIT_UNCONFIRMED',
              message: 'SQLite did not confirm the transaction; reconcile its original request ID.', errcode: null,
            };
            assert.deepEqual(error.details.failure, failure);
            assert.deepEqual(error.details.primaryFailure, failure);
            assert.strictEqual(error.primaryError, error.cause,
              'This unchanged client path retains its actual unconfirmed wrapper, not an invented raw ACK object.');
            assert.equal(error.cause.code, 'COMMIT_UNCONFIRMED');
            assert.deepEqual(error.cause.details, {
              indeterminate: true, causeCode: 'FIXTURE_ACK_LOST',
              rollbackCode: recovery === 'absent' ? null : 'ERR_SQLITE_ERROR',
            });
            assert.equal(Object.hasOwn(error.details, 'rollbackFailure'), false,
              'The existing domain-COMMIT path records a rollback code, not an invented native error reference.');
            if (recovery === 'lookup-unavailable') {
              assert.deepEqual(error.details.receiptLookupFailure, {
                name: 'StoreError', code: 'FIXTURE_RECEIPT_READ',
                message: 'Synthetic unavailable receipt observation.', errcode: null,
              });
              assert.equal(error.receiptLookupError.code, 'FIXTURE_RECEIPT_READ');
            } else {
              assert.equal(Object.hasOwn(error.details, 'receiptLookupFailure'), false);
              assert.equal(Object.hasOwn(error, 'receiptLookupError'), false);
            }
          }
          return true;
        });
      }
      assert.equal(commitAttempts, 1, 'Only the target domain COMMIT receives the acknowledgement fault.');
      assert.deepEqual(committedPhases, ['claim', 'delete', 'reclaim', 'release', 'registration']);
      assert.equal(writerBegins, 6, 'Four cold maintenance writers, one registration and one domain writer.');
      assert.equal(domainStarts, 1, 'The domain is attempted once under one retained writer.');
      assert.equal(writerBeginsAfterLoss, 0, 'Unknown domain COMMIT permits no new writer.');
      assert.equal(recoveryLookups, 1);
      assert.equal(authorizationCalls, 1, 'Receipt recovery must not repeat policy hooks.');
      restore();

      // Observe the real persisted outcome without the synthetic read fault.
      const saved = store.getRequest(REQUEST_ID);
      const events = store.events().items;
      if (recovery === 'absent') {
        assert.equal(saved, null);
        assert.deepEqual(events, []);
        assert.throws(() => store.getTask('vt-budget-fixture'), error => error.code === 'TASK_NOT_FOUND');
      } else {
        assert.equal(saved.requestId, REQUEST_ID);
        assert.equal(saved.result.target.id, 'vt-budget-fixture');
        assert.equal(saved.result.revision, 1);
        assert.equal(saved.result.operation, 'create');
        assert.equal(saved.result.digest, saved.digest);
        assert.equal(saved.result.result.state, 'open');
        assert.equal(Object.hasOwn(saved.result, 'task'), false);
        assert.equal(saved.result.eventSeq, 1);
        assert.equal(saved.result.requestId, REQUEST_ID);
        assert.equal(events.length, 1);
        assert.equal(events[0].details.requestId, REQUEST_ID);
        const task = store.getTask('vt-budget-fixture');
        assert.equal(task.id, saved.result.target.id);
        assert.equal(task.revision, saved.result.revision);
        assert.equal(task.state, saved.result.result.state);
        assert.equal(task.title, 'SQLite receipt recovery');
        assert.equal(task.acceptance.criterion, 'Return the exact saved result without resubmitting a commit.');
        assert.equal(events[0].seq, saved.result.eventSeq);
        assert.equal(events[0].taskId, task.id);
        assert.equal(events[0].afterRevision, task.revision);
        if (recovery === 'confirmed') assert.deepEqual(result, saved.result);
      }
    } finally {
      restore();
      store.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}
