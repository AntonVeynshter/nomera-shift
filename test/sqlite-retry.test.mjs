import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJSON, openStore, StoreError } from '../src/store.mjs';
import { encodeSqlString } from '../src/sqlite-utf8-strings.mjs';
import { createWriterTrace, phaseCounts } from './support/sqlite-writer-trace.mjs';

test('SQLite retries an unrelated ledger conflict without repeating the trusted hook or changing request identity', t => {
  const directory = mkdtempSync(join(tmpdir(), 'shift-sqlite-retry-'));
  const projectId = 'sqlite-retry-fixture';
  const settings = { dbPath: join(directory, 'coordination.sqlite'), projectId, adapter: 'sqlite' };
  const handles = [];
  t.after(() => {
    for (const handle of handles) handle.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const peer = openStore({ ...settings, initialize: true });
  handles.push(peer);
  const actor = { sessionUuid: randomUUID(), name: 'Primary fixture', role: null };
  const peerActor = { sessionUuid: randomUUID(), name: 'Peer fixture', role: null };
  const requestId = randomUUID();
  const peerRequestId = randomUUID();
  const input = { id: 'primary-task', title: 'Primary operation', acceptance: 'Keep one receipt.' };
  const context = { requestId, actor };
  let hookCalls = 0;
  let peerResult;
  const store = openStore({
    ...settings,
    authorize(observation) {
      hookCalls += 1;
      assert.equal(hookCalls, 1, 'A retry must reuse this external observation.');
      assert.equal(observation.action, 'create');
      assert.deepEqual(observation.input, input);
      // Store already selected its planning snapshot before calling this hook.
      // A real second connection advances the ledger without changing its task.
      peerResult = peer.createTask({
        id: 'peer-task', title: 'Unrelated peer operation', acceptance: 'Keep the peer event.',
      }, { requestId: peerRequestId, actor: peerActor });
      return undefined;
    },
  });
  handles.push(store);

  const first = store.createTask(input, context, { includeOutcome: true });
  assert.equal(first.replayed, false);
  assert.equal(first.result.requestId, requestId);
  assert.equal(first.result.eventSeq, 2);
  assert.equal(peerResult.eventSeq, 1);
  assert.equal(hookCalls, 1);
  for (const [id, result] of [['primary-task', first.result], ['peer-task', peerResult]]) {
    assert.equal(Object.hasOwn(result, 'task'), false);
    assert.equal(result.target.id, id);
    assert.equal(result.revision, 1);
    const task = store.getTask(id);
    assert.equal(task.revision, result.revision);
    assert.deepEqual(peer.getTask(id), task);
  }

  const expectedRequest = {
    projectId, operation: 'create', targetId: null, actor,
    expectedRevision: null, assignmentId: null, input,
  };
  const receipt = store.getRequest(requestId);
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.equal(receipt.digest, createHash('sha256').update(canonicalJSON(expectedRequest)).digest('hex'));
  assert.deepEqual(receipt.result, first.result);
  assert.deepEqual(store.getRequest(peerRequestId).result, peerResult);

  const page = store.events({});
  assert.deepEqual(page.items.map(event => [event.seq, event.taskId, event.details.requestId]), [
    [1, 'peer-task', peerRequestId],
    [2, 'primary-task', requestId],
  ]);
  assert.equal(page.nextSeq, 2);
  assert.equal(page.hasMore, false);

  const replay = store.createTask(input, context, { includeOutcome: true });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, first.result);
  assert.equal(hookCalls, 1);
  assert.deepEqual(store.getRequest(requestId), receipt);
  assert.deepEqual(store.events({}), page);
});

test('SQLite reconciles one lost outer commit acknowledgement after the cached-hook retry', t => {
  const directory = mkdtempSync(join(tmpdir(), 'shift-sqlite-retry-ack-'));
  const settings = { dbPath: join(directory, 'coordination.sqlite'), projectId: 'sqlite-retry-ack', adapter: 'sqlite' };
  const handles = [];
  t.after(() => {
    for (const handle of handles) handle.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const peer = openStore({ ...settings, initialize: true });
  handles.push(peer);
  const actor = { sessionUuid: randomUUID(), name: 'Acknowledgement fixture', role: null };
  const requestId = randomUUID();
  const peerRequestId = randomUUID();
  const input = { id: 'primary-task', title: 'Commit once', acceptance: 'Recover the original receipt.' };
  const context = { requestId, actor };
  let hookCalls = 0;
  const store = openStore({
    ...settings,
    authorize() {
      hookCalls += 1;
      assert.equal(hookCalls, 1, 'The writer-locked retry cannot call the external hook again.');
      peer.createTask({
        id: 'peer-task', title: 'Advance the shared ledger', acceptance: 'Keep the peer receipt.',
      }, { requestId: peerRequestId, actor });
      return true;
    },
  });
  handles.push(store);

  const originalExec = DatabaseSync.prototype.exec;
  const originalPrepare = DatabaseSync.prototype.prepare;
  const transactions = new WeakMap();
  const writerTrace = createWriterTrace();
  let writeRollbacks = 0;
  let primaryDatabase = null;
  let primaryCommits = 0;
  let lostAcknowledgement = false;
  let recoveryLookups = 0;
  let writerBeginsAfterLoss = 0;
  const restore = () => {
    DatabaseSync.prototype.exec = originalExec;
    DatabaseSync.prototype.prepare = originalPrepare;
  };

  try {
    DatabaseSync.prototype.exec = function (sql) {
      const write = transactions.get(this) === 'write';
      if (sql === 'BEGIN IMMEDIATE' && lostAcknowledgement) writerBeginsAfterLoss += 1;
      if (sql === 'COMMIT' && write) {
        // Identify this request in the actual transaction, not by an arbitrary
        // COMMIT call count. The peer's successful commit is left untouched.
        const row = originalPrepare.call(this, 'SELECT request_id FROM receipts WHERE request_id=?').get(encodeSqlString(requestId));
        if (row) {
          originalExec.call(this, sql);
          writerTrace.record(this, sql);
          transactions.delete(this);
          primaryCommits += 1;
          lostAcknowledgement = true;
          throw new StoreError('FIXTURE_ACK_LOST', 'The real outer SQLite COMMIT returned before this controlled acknowledgement fault.');
        }
      }
      const result = originalExec.call(this, sql);
      writerTrace.record(this, sql);
      if (sql === 'BEGIN IMMEDIATE') transactions.set(this, 'write');
      else if (sql === 'BEGIN') transactions.set(this, 'read');
      else if (sql === 'COMMIT' || sql === 'ROLLBACK') {
        if (sql === 'ROLLBACK' && write) writeRollbacks += 1;
        transactions.delete(this);
      }
      return result;
    };
    DatabaseSync.prototype.prepare = function (sql) {
      const statement = originalPrepare.call(this, sql);
      if (sql !== 'SELECT request_id,digest,expires_ms,json FROM receipts WHERE request_id=?') return statement;
      const database = this;
      return {
        get(id) {
          if (id === encodeSqlString(requestId) && primaryDatabase === null) primaryDatabase = database;
          const row = statement.get(id);
          if (lostAcknowledgement) {
            recoveryLookups += 1;
            assert.equal(id, encodeSqlString(requestId));
            assert.equal(recoveryLookups, 1, 'The outer acknowledgement failure gets one authoritative lookup.');
          }
          return row;
        },
      };
    };

    const recovered = store.createTask(input, context, { includeOutcome: true });
    assert.deepEqual(phaseCounts(writerTrace.counts(primaryDatabase)), {
      writerBegins: 2, writeRollbacks: 0, writeCommits: 2,
      domainStarts: 1, domainRollbacks: 0, domainCommits: 1,
      admissionCommits: 1, cancellationCommits: 0,
    },
      'Registration and one retained domain writer commit; acknowledgement loss adds no mutation.');
    assert.equal(writeRollbacks, 0, 'A definite pre-write CAS rejection does not discard the acquired writer.');
    assert.equal(primaryCommits, 1);
    assert.equal(lostAcknowledgement, true);
    assert.equal(recoveryLookups, 1);
    assert.equal(writerBeginsAfterLoss, 0, 'Receipt reconciliation must not open another mutation.');
    assert.equal(hookCalls, 1);
    assert.equal(recovered.replayed, true);
    assert.equal(recovered.result.requestId, requestId);
    assert.equal(recovered.result.eventSeq, 2);
    restore();

    const receipt = store.getRequest(requestId);
    assert.deepEqual(receipt.result, recovered.result);
    const expectedRequest = { projectId: settings.projectId, operation: 'create', targetId: null, actor,
      expectedRevision: null, assignmentId: null, input };
    assert.equal(Object.hasOwn(receipt, 'request'), false);
    assert.equal(receipt.digest, createHash('sha256').update(canonicalJSON(expectedRequest)).digest('hex'));
    assert.deepEqual(store.events().items.map(event => [event.seq, event.taskId, event.details.requestId]), [
      [1, 'peer-task', peerRequestId],
      [2, 'primary-task', requestId],
    ]);
    const replay = store.createTask(input, context, { includeOutcome: true });
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.result, recovered.result);
    assert.equal(hookCalls, 1);
    assert.deepEqual(store.getRequest(requestId), receipt);
    assert.equal(store.events().items.length, 2);
  } finally {
    restore();
  }
});
