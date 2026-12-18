import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store.mjs';
import { encodeSqlString } from '../src/sqlite-utf8-strings.mjs';
import { createWriterTrace, phaseCounts } from './support/sqlite-writer-trace.mjs';

test('SQLite retained-writer receipt reads preserve deadline refusal through CAS and cached replan expiry', t => {
  const refusals = [];
  for (const expiryRead of [1, 2]) {
    const directory = mkdtempSync(join(tmpdir(), 'shift-sqlite-writer-expiry-'));
    const settings = { dbPath: join(directory, 'coordination.sqlite'),
      projectId: 'writer-expiry-' + expiryRead };
    const handles = [];
    t.after(() => {
      for (const handle of handles) handle.close();
      rmSync(directory, { recursive: true, force: true });
    });
    const peer = openStore({ ...settings, initialize: true });
    handles.push(peer);
    const actor = { sessionUuid: randomUUID(), name: 'Writer expiry fixture', role: null };
    const requestId = 'original-request-' + expiryRead;
    const peerRequestId = 'peer-request-' + expiryRead;
    const input = { id: 'primary-task', title: 'Refuse after the original deadline',
      acceptance: 'Leave only the committed peer effect.', resource: 'writer-expiry-resource' };
    const context = { actor, requestId };
    const originalIntent = structuredClone({ input, context });
    let remaining = 2000, budgetSamples = 0, hookCalls = 0, peerResult, peerTask;
    const operationContext = {
      remainingMs() {
        assert.equal(this, operationContext, 'Every budget sample must use the original context object.');
        budgetSamples++;
        return remaining;
      },
    };
    let writer;

    const originalExec = DatabaseSync.prototype.exec;
    const originalPrepare = DatabaseSync.prototype.prepare;
    const writerTrace = createWriterTrace();
    const transactions = new WeakMap();
    let primaryDatabase = null, writerLedgerReads = 0, expiryTransitions = 0;
    let writerBegins = 0, writerCommits = 0, writerRollbacks = 0;
    const observedRequestIds = [];
    let failure;
    try {
      // Observe cached statements from their first preparation during openStore.
      DatabaseSync.prototype.prepare = function (sql) {
        const statement = originalPrepare.call(this, sql);
        const database = this;
        if (sql === 'SELECT request_id,digest,expires_ms,json FROM receipts WHERE request_id=?') return {
          get(id) {
            if (id === encodeSqlString(requestId) && primaryDatabase === null) primaryDatabase = database;
            if (database === primaryDatabase) observedRequestIds.push(id);
            return statement.get(id);
          },
        };
        if (sql === 'SELECT value FROM meta WHERE key=?') return {
          get(key) {
            const row = statement.get(key);
            if (database === primaryDatabase && transactions.get(database) === 'write' && key === 'ledger') {
              writerLedgerReads++;
              if (writerLedgerReads === expiryRead) {
                assert.equal(JSON.parse(row.value).seq, 1, 'The real peer commit made the initial resource observation stale.');
                expiryTransitions++;
                // Expire only after the actual SQLite observation. Read 1 is
                // the rejected commit; read 2 is its classification snapshot.
                remaining = 0;
              }
            }
            return row;
          },
        };
        return statement;
      };
      writer = openStore({
        ...settings, operationContext,
        authorize(observation) {
          hookCalls++;
          assert.equal(hookCalls, 1, 'The same external observation must never be repeated.');
          assert.equal(observation.action, 'create');
          assert.deepEqual(observation.input, input);
          // An unassigned peer preserves availability but changes the real named-resource CAS.
          peerResult = peer.createTask({ id: 'peer-task', title: 'Advance the real resource guard',
            acceptance: 'Keep this independent receipt.', resource: input.resource }, { actor, requestId: peerRequestId });
          assert.equal(Object.hasOwn(peerResult, 'task'), false);
          peerTask = peer.getTask(peerResult.target.id);
          assert.equal(peerTask.revision, peerResult.revision);
          return true;
        },
      });
      handles.push(writer);

      // Keep connection setup outside the operation transaction trace.
      DatabaseSync.prototype.exec = function (sql) {
        const prior = transactions.get(this);
        const result = originalExec.call(this, sql);
        writerTrace.record(this, sql);
        if (sql === 'BEGIN IMMEDIATE' || sql === 'BEGIN') {
          transactions.set(this, sql === 'BEGIN IMMEDIATE' ? 'write' : 'read');
          if (this === primaryDatabase && sql === 'BEGIN IMMEDIATE') writerBegins++;
        } else if (sql === 'COMMIT' || sql === 'ROLLBACK') {
          transactions.delete(this);
          if (this === primaryDatabase && prior === 'write') {
            if (sql === 'COMMIT') writerCommits++;
            else writerRollbacks++;
          }
        }
        return result;
      };
      try { writer.createTask(input, context); } catch (error) { failure = error; }
      assert.equal(expiryTransitions, 1);
      assert.equal(writerLedgerReads, expiryRead);
      assert.equal(remaining, 0);
      assert.ok(budgetSamples > 1);
      assert.equal(hookCalls, 1);
      assert.equal(writerBegins, 2, 'Registration and domain acquisition are both actual native writers.');
      assert.equal(writerCommits, 2, 'Registration and definite cancellation both actually commit.');
      assert.equal(writerRollbacks, 0, 'Cancellation keeps the acquired writer through rollback to its domain savepoint.');
      assert.deepEqual(phaseCounts(writerTrace.counts(primaryDatabase)), {
        writerBegins: 2, writeRollbacks: 0, writeCommits: 2,
        domainStarts: 1, domainRollbacks: 1, domainCommits: 0,
        admissionCommits: 1, cancellationCommits: 1,
      }, 'The domain rolls back before the refusal returns, without a release/reacquisition gap.');
      assert.ok(observedRequestIds.length >= 3);
      assert.ok(observedRequestIds.every(id => id === encodeSqlString(requestId)), 'All primary receipt reads keep the original request identity.');
      assert.deepEqual({ input, context }, originalIntent);
      assert.equal(transactions.has(primaryDatabase), false);

      // After cleanup, the same exhausted handle may inspect one receipt miss.
      // It still cannot admit the original effect or repeat its policy hook.
      assert.equal(writer.getRequest(requestId), null);
      assert.throws(() => writer.createTask(input, context), error => error?.code === 'RUN_DEADLINE_EXCEEDED');
      assert.equal(writerBegins, 2, 'The exhausted handle must not acquire another writer.');
      assert.equal(hookCalls, 1);
      refusals.push({ expiryRead, code: failure?.code });
      t.diagnostic(JSON.stringify({ expiryRead, code: failure?.code, writerBegins,
        writerCommits, writerRollbacks, phases: phaseCounts(writerTrace.counts(primaryDatabase)), hookCalls, requestId }));
    } finally {
      DatabaseSync.prototype.exec = originalExec;
      DatabaseSync.prototype.prepare = originalPrepare;
    }

    assert.deepEqual(peer.getTask('peer-task'), peerTask);
    assert.deepEqual(peer.getRequest(peerRequestId).result, peerResult);
    assert.equal(peer.getRequest(requestId), null);
    assert.throws(() => peer.getTask(input.id), error => error?.code === 'TASK_NOT_FOUND');
    assert.deepEqual(peer.events().items.map(event => [event.seq, event.taskId, event.details.requestId]),
      [[1, 'peer-task', peerRequestId]]);
    const probe = new DatabaseSync(settings.dbPath);
    try {
      probe.exec('PRAGMA busy_timeout = 0');
      probe.exec('BEGIN IMMEDIATE');
      for (const [table, expected] of [['tasks', 1], ['resources', 1], ['events', 1], ['receipts', 1]]) {
        assert.equal(probe.prepare('SELECT count(*) AS count FROM ' + table).get().count, expected);
      }
      probe.exec('ROLLBACK');
    } finally { probe.close(); }
  }
  assert.deepEqual(refusals, [
    { expiryRead: 1, code: 'RUN_DEADLINE_EXCEEDED' },
    { expiryRead: 2, code: 'RUN_DEADLINE_EXCEEDED' },
  ], 'Both retained-writer receipt paths must keep ordinary deadline semantics.');
});
