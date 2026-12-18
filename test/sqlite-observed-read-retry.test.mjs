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

// Current task reads are used only immediately after a known fresh commit.
// Historical replay assertions below compare the actual short receipts unchanged.
function taskAfterFreshCommit(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.id, receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  assert.equal(task.state, receipt.result.state);
  return task;
}

test('SQLite cached replan refuses a changed task observed inside its trusted authorization hook', t => {
  const directory = mkdtempSync(join(tmpdir(), 'shift-sqlite-observed-read-'));
  const settings = {
    dbPath: join(directory, 'coordination.sqlite'),
    projectId: 'observed-read-retry', adapter: 'sqlite',
  };
  const handles = [];
  t.after(() => {
    const failures = [];
    for (const handle of handles) {
      try { handle.close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Owned SQLite connections did not close.');
    rmSync(directory, { recursive: true, force: true });
  });
  const actor = { sessionUuid: randomUUID(), name: 'Observed-read primary', role: null };
  const peerActor = { sessionUuid: randomUUID(), name: 'Observed-read peer', role: null };
  const peer = openStore({ ...settings, initialize: true });
  handles.push(peer);
  const seedRequestId = randomUUID();
  const policy = taskAfterFreshCommit(peer, peer.createTask({
    id: 'policy-card', title: 'A mutable authorization observation',
    acceptance: 'Retain the original read revision.',
  }, { requestId: seedRequestId, actor: peerActor }));
  const requestId = randomUUID(), peerRequestId = randomUUID();
  const input = { id: 'guarded-target', title: 'Requires the observed empty policy card', acceptance: 'Do not authorize stale observations.' };
  const context = { requestId, actor };
  const originalInput = structuredClone(input), originalContext = structuredClone(context);
  let hookCalls = 0, observedPolicy, peerComment, peerCommentTask;
  const primary = openStore({
    ...settings,
    authorize(observation) {
      hookCalls++;
      assert.equal(hookCalls, 1, 'A cached replan must not repeat the external authorization callback.');
      assert.equal(observation.action, 'create');
      assert.equal(observation.task, null);
      assert.equal(observation.projectId, settings.projectId);
      assert.deepEqual(observation.actor, actor);
      assert.deepEqual(observation.input, originalInput);

      // This is the primary Store's public read, in its current planning view.
      // Its recorded native-revision guard must survive reuse of this answer.
      observedPolicy = primary.getTask(policy.id);
      const permitted = observedPolicy.comments.length === 0;
      assert.equal(permitted, true);
      // WAL permits this real peer mutation while the primary's read view is
      // retained. The target is unrelated and remains absent.
      peerComment = peer.commentTask(policy.id, { text: 'Deny the proposed creation after this observation.' }, {
        requestId: peerRequestId, actor: peerActor, expectedRevision: observedPolicy.revision,
      });
      peerCommentTask = taskAfterFreshCommit(peer, peerComment);
      return permitted;
    },
  });
  handles.push(primary);

  const originalExec = DatabaseSync.prototype.exec;
  const originalPrepare = DatabaseSync.prototype.prepare;
  const transactions = new WeakMap();
  const writerTrace = createWriterTrace();
  let primaryDatabase = null;
  const receiptIds = [];
  const trace = writerTrace.emptyCounts();
  let failure, returned;
  try {
    DatabaseSync.prototype.prepare = function (sql, ...arguments_) {
      const statement = Reflect.apply(originalPrepare, this, [sql, ...arguments_]);
      if (sql !== 'SELECT request_id,digest,expires_ms,json FROM receipts WHERE request_id=?') return statement;
      const database = this;
      return new Proxy(statement, {
        get(target, property) {
          const member = Reflect.get(target, property, target);
          if (property === 'get') return (...parameters) => {
            if (parameters[0] === encodeSqlString(requestId)) {
              if (primaryDatabase === null) primaryDatabase = database;
              assert.equal(database, primaryDatabase);
              receiptIds.push(parameters[0]);
            }
            return Reflect.apply(member, target, parameters);
          };
          return typeof member === 'function' ? member.bind(target) : member;
        },
      });
    };
    DatabaseSync.prototype.exec = function (sql, ...arguments_) {
      const result = Reflect.apply(originalExec, this, [sql, ...arguments_]);
      writerTrace.record(this, sql);
      if (this === primaryDatabase) Object.assign(trace, writerTrace.counts(this));
      if (sql === 'BEGIN IMMEDIATE') transactions.set(this, 'write');
      else if (sql === 'BEGIN') transactions.set(this, 'read');
      else if (sql === 'COMMIT' || sql === 'ROLLBACK') transactions.delete(this);
      return result;
    };
    try { returned = primary.createTask(input, context, { includeOutcome: true }); }
    catch (error) { failure = error; }
  } finally {
    DatabaseSync.prototype.exec = originalExec;
    DatabaseSync.prototype.prepare = originalPrepare;
  }

  let target = null;
  try { target = primary.getTask(input.id); }
  catch (error) { if (error.code !== 'TASK_NOT_FOUND') throw error; }
  const primaryReceipt = primary.getRequest(requestId);
  const targetEvents = primary.events({ taskId: input.id }).items;
  const retainedPolicy = peer.getTask(policy.id);
  // A different connection must obtain a new writer after the primary's
  // cleanup, without reopening it, replaying the hook or relaxing any fence.
  const afterCleanupRequestId = randomUUID();
  const afterCleanup = peer.createTask({
    id: 'after-cleanup', title: 'A peer writer after refusal', acceptance: 'Observe actual writer release.',
  }, { requestId: afterCleanupRequestId, actor: peerActor });

  t.diagnostic(JSON.stringify({
    primaryCode: failure?.code ?? null, retryable: failure?.details?.retryable ?? null,
    returned: returned !== undefined, hookCalls, trace,
    targetPresent: target !== null, receiptPresent: primaryReceipt !== null,
    targetEvents: targetEvents.length, peerRevision: retainedPolicy.revision,
    afterCleanupEventSeq: afterCleanup.eventSeq,
  }));
  assert.equal(failure?.code, 'STORE_BUSY', 'A changed observed read must refuse instead of committing a cached stale answer.');
  assert.equal(failure.details?.retryable, false, 'This call cannot retry the stale observation internally.');
  assert.equal(returned, undefined);
  assert.equal(hookCalls, 1);
  assert.deepEqual(input, originalInput);
  assert.deepEqual(context, originalContext);
  assert.ok(primaryDatabase, 'The primary connection was identified by its real original request lookup.');
  assert.ok(receiptIds.length >= 1);
  assert.deepEqual([...new Set(receiptIds)], [encodeSqlString(requestId)]);
  assert.deepEqual(trace, {
    writerBegins: 2, writeRollbacks: 0, writeCommits: 2,
    domainStarts: 1, domainRollbacks: 1, domainCommits: 0,
    admissionCommits: 1, cancellationCommits: 1,
  },
    'The proven conflict rolls back one domain savepoint and commits only registration and cancellation.');
  assert.equal(target, null);
  assert.equal(primaryReceipt, null);
  assert.deepEqual(targetEvents, []);
  assert.deepEqual(observedPolicy, policy);
  assert.equal(peerComment.revision, policy.revision + 1);
  assert.deepEqual(retainedPolicy, peerCommentTask);
  assert.equal(retainedPolicy.comments[0].text, 'Deny the proposed creation after this observation.');
  assert.deepEqual(peer.getRequest(peerRequestId).result, peerComment);
  assert.equal(afterCleanup.target.id, 'after-cleanup');
  assert.deepEqual(peer.getRequest(afterCleanupRequestId).result, afterCleanup);
  assert.deepEqual(peer.events().items.map(event => [event.taskId, event.details.requestId]), [
    [policy.id, seedRequestId],
    [policy.id, peerRequestId],
    ['after-cleanup', afterCleanupRequestId],
  ]);
});


function assertCachedAbsenceRefusal(t, kind) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-sqlite-absence-read-'));
  const settings = {
    dbPath: join(directory, 'coordination.sqlite'),
    projectId: 'observed-absence-' + kind, adapter: 'sqlite',
  };
  const handles = [];
  t.after(() => {
    const failures = [];
    for (const handle of handles) {
      try { handle.close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Owned SQLite connections did not close.');
    rmSync(directory, { recursive: true, force: true });
  });
  const actor = { sessionUuid: randomUUID(), name: 'Absence observer', role: null };
  const peerActor = { sessionUuid: randomUUID(), name: 'Insertion peer', role: null };
  const peer = openStore({ ...settings, initialize: true });
  handles.push(peer);
  const requestId = randomUUID(), peerRequestId = randomUUID();
  const observedId = 'new-policy-card-' + kind;
  const input = {
    id: 'guarded-absence-target-' + kind,
    title: 'Requires the original absent observation',
    acceptance: 'Do not reuse a cached answer after peer insertion.',
  };
  const context = { requestId, actor };
  const originalInput = structuredClone(input), originalContext = structuredClone(context);
  let hookCalls = 0, observedValue, peerInserted, peerInsertedTask;
  const primary = openStore({
    ...settings,
    authorize(observation) {
      hookCalls++;
      assert.equal(hookCalls, 1, 'The original authorization callback executes once.');
      assert.equal(observation.action, 'create');
      assert.equal(observation.task, null);
      assert.equal(observation.projectId, settings.projectId);
      assert.deepEqual(observation.actor, actor);
      assert.deepEqual(observation.input, originalInput);
      if (kind === 'missing-card') {
        let absent;
        try { primary.getTask(observedId); } catch (error) { absent = error; }
        assert.equal(absent?.code, 'TASK_NOT_FOUND');
        assert.equal(absent.details.taskId, observedId);
        observedValue = { code: absent.code, taskId: absent.details.taskId };
      } else {
        // No candidates exist yet, so no positive task guard can protect this
        // answer from the first matching insertion.
        observedValue = primary.nextTask({ role: 'observed-role' });
        assert.equal(observedValue, null);
      }
      // Same real authority, different already-open connection. This commit
      // occurs after the primary observed absence in its retained read view.
      peerInserted = peer.createTask({
        id: observedId, title: 'A real peer insertion after observation',
        role: 'observed-role', acceptance: 'Retain this independent commit.',
      }, { requestId: peerRequestId, actor: peerActor });
      peerInsertedTask = taskAfterFreshCommit(peer, peerInserted);
      return true;
    },
  });
  handles.push(primary);

  const originalExec = DatabaseSync.prototype.exec;
  const originalPrepare = DatabaseSync.prototype.prepare;
  const transactions = new WeakMap();
  const writerTrace = createWriterTrace();
  let primaryDatabase = null;
  const receiptIds = [];
  const trace = writerTrace.emptyCounts();
  let failure, returned;
  try {
    DatabaseSync.prototype.prepare = function (sql, ...arguments_) {
      const statement = Reflect.apply(originalPrepare, this, [sql, ...arguments_]);
      if (sql !== 'SELECT request_id,digest,expires_ms,json FROM receipts WHERE request_id=?') return statement;
      const database = this;
      return new Proxy(statement, {
        get(target, property) {
          const member = Reflect.get(target, property, target);
          if (property === 'get') return (...parameters) => {
            if (parameters[0] === encodeSqlString(requestId)) {
              if (primaryDatabase === null) primaryDatabase = database;
              assert.equal(database, primaryDatabase);
            }
            if (database === primaryDatabase) receiptIds.push(parameters[0]);
            return Reflect.apply(member, target, parameters);
          };
          return typeof member === 'function' ? member.bind(target) : member;
        },
      });
    };
    DatabaseSync.prototype.exec = function (sql, ...arguments_) {
      const result = Reflect.apply(originalExec, this, [sql, ...arguments_]);
      writerTrace.record(this, sql);
      if (this === primaryDatabase) Object.assign(trace, writerTrace.counts(this));
      if (sql === 'BEGIN IMMEDIATE') transactions.set(this, 'write');
      else if (sql === 'BEGIN') transactions.set(this, 'read');
      else if (sql === 'COMMIT' || sql === 'ROLLBACK') transactions.delete(this);
      return result;
    };
    try { returned = primary.createTask(input, context, { includeOutcome: true }); }
    catch (error) { failure = error; }
  } finally {
    DatabaseSync.prototype.exec = originalExec;
    DatabaseSync.prototype.prepare = originalPrepare;
  }

  let target = null;
  try { target = primary.getTask(input.id); }
  catch (error) { if (error.code !== 'TASK_NOT_FOUND') throw error; }
  const primaryReceipt = primary.getRequest(requestId);
  const targetEvents = primary.events({ taskId: input.id }).items;
  const retainedPeer = peer.getTask(observedId);
  const afterCleanupRequestId = randomUUID();
  const afterCleanup = peer.createTask({
    id: 'after-absence-cleanup', title: 'A peer write after the refused cached plan',
    acceptance: 'The same peer connection can acquire a writer after cleanup.',
  }, { requestId: afterCleanupRequestId, actor: peerActor });

  t.diagnostic(JSON.stringify({
    observation: kind, observedValue, hookCalls,
    primaryCode: failure?.code ?? null, retryable: failure?.details?.retryable ?? null,
    returned: returned !== undefined, trace,
    targetPresent: target !== null, receiptPresent: primaryReceipt !== null,
    targetEvents: targetEvents.length, peerEventSeq: peerInserted?.eventSeq ?? null,
    afterCleanupEventSeq: afterCleanup.eventSeq,
  }));
  assert.equal(failure?.code, 'STORE_BUSY', 'Peer insertion must invalidate the cached absent observation.');
  assert.equal(failure.details?.retryable, false);
  assert.equal(returned, undefined);
  assert.equal(hookCalls, 1);
  assert.deepEqual(input, originalInput);
  assert.deepEqual(context, originalContext);
  assert.ok(primaryDatabase, 'A real original request lookup identified the primary connection.');
  assert.ok(receiptIds.length >= 1);
  assert.deepEqual([...new Set(receiptIds)], [encodeSqlString(requestId)]);
  assert.deepEqual(trace, {
    writerBegins: 2, writeRollbacks: 0, writeCommits: 2,
    domainStarts: 1, domainRollbacks: 1, domainCommits: 0,
    admissionCommits: 1, cancellationCommits: 1,
  });
  assert.equal(target, null);
  assert.equal(primaryReceipt, null);
  assert.deepEqual(targetEvents, []);
  assert.equal(peerInserted.target.id, observedId);
  assert.equal(peerInserted.revision, 1);
  assert.deepEqual(retainedPeer, peerInsertedTask);
  assert.deepEqual(peer.getRequest(peerRequestId).result, peerInserted);
  assert.deepEqual(peer.getRequest(afterCleanupRequestId).result, afterCleanup);
  assert.deepEqual(peer.events().items.map(event => [event.taskId, event.details.requestId]), [
    [observedId, peerRequestId],
    ['after-absence-cleanup', afterCleanupRequestId],
  ]);
}

test('SQLite cached replan refuses peer creation after a caught missing-card read', t => {
  assertCachedAbsenceRefusal(t, 'missing-card');
});

test('SQLite cached replan refuses peer insertion after an empty nextTask observation', t => {
  assertCachedAbsenceRefusal(t, 'empty-next-task');
});


function traceObservedPrimaryWrite(requestId, work, observedMetadataId = null, selectedFullTaskId = null) {
  const originalExec = DatabaseSync.prototype.exec;
  const originalPrepare = DatabaseSync.prototype.prepare;
  const transactions = new WeakMap();
  const writerTrace = createWriterTrace();
  const requestKey = encodeSqlString(requestId);
  const observedKey = observedMetadataId === null ? null : encodeSqlString(observedMetadataId);
  const selectedFullKey = selectedFullTaskId === null ? null : encodeSqlString(selectedFullTaskId);
  let primaryDatabase = null, value, failure;
  const trace = {
    ...writerTrace.emptyCounts(),
    metadataQueries: 0, metadataRows: 0, metadataTextBytes: 0,
    metadataKeys: [], originalObservedMetadataBytes: null, receiptIds: [],
    metadataRowsByKey: Object.create(null), metadataBytesByKey: Object.create(null),
    writerSelectedTaskReads: 0,
  };
  function recordMetadata(database, row) {
    if (database !== primaryDatabase || !row || typeof row.metadata_json !== 'string') return;
    const bytes = Object.values(row).reduce((total, item) =>
      total + (typeof item === 'string' ? Buffer.byteLength(item, 'utf8') : 0), 0);
    if (transactions.get(database) === 'read' && row.task_id === observedKey) {
      trace.originalObservedMetadataBytes ??= bytes;
    }
    if (transactions.get(database) === 'write') {
      trace.metadataRows++;
      trace.metadataTextBytes += bytes;
      trace.metadataKeys.push(row.task_id);
      trace.metadataRowsByKey[row.task_id] = (trace.metadataRowsByKey[row.task_id] ?? 0) + 1;
      trace.metadataBytesByKey[row.task_id] = (trace.metadataBytesByKey[row.task_id] ?? 0) + bytes;
    }
  }
  try {
    DatabaseSync.prototype.exec = function (sql, ...arguments_) {
      const result = Reflect.apply(originalExec, this, [sql, ...arguments_]);
      writerTrace.record(this, sql);
      if (this === primaryDatabase) Object.assign(trace, writerTrace.counts(this));
      if (sql === 'BEGIN IMMEDIATE') transactions.set(this, 'write');
      else if (sql === 'BEGIN') transactions.set(this, 'read');
      else if (sql === 'COMMIT' || sql === 'ROLLBACK') transactions.delete(this);
      return result;
    };
    DatabaseSync.prototype.prepare = function (sql, ...arguments_) {
      const statement = Reflect.apply(originalPrepare, this, [sql, ...arguments_]);
      const receiptQuery = sql === 'SELECT request_id,digest,expires_ms,json FROM receipts WHERE request_id=?';
      const metadataQuery = /\bFROM\s+task_meta\b/i.test(sql) && /\bmetadata_json\b/i.test(sql);
      const selectedTaskQuery = selectedFullKey !== null &&
        /^SELECT id,native_revision,json,comments_count,run_history_count FROM tasks WHERE id IN \([?,]+\)$/.test(sql.replace(/\s+/g, ' ').trim());
      if (!receiptQuery && !metadataQuery && !selectedTaskQuery) return statement;
      const database = this;
      return new Proxy(statement, {
        get(target, property) {
          const member = Reflect.get(target, property, target);
          if (!['get', 'all', 'iterate'].includes(property)) {
            return typeof member === 'function' ? member.bind(target) : member;
          }
          return (...parameters) => {
            const result = Reflect.apply(member, target, parameters);
            if (receiptQuery && property === 'get') {
              if (parameters[0] === requestKey) {
                if (primaryDatabase === null) primaryDatabase = database;
                assert.equal(database, primaryDatabase);
              }
              if (database === primaryDatabase) trace.receiptIds.push(parameters[0]);
            }
            if (selectedTaskQuery && property === 'all' && database === primaryDatabase &&
                transactions.get(database) === 'write') {
              trace.writerSelectedTaskReads += result.filter(row => row.id === selectedFullKey).length;
            }
            if (metadataQuery) {
              if (database === primaryDatabase && transactions.get(database) === 'write') trace.metadataQueries++;
              if (property === 'iterate') return (function* () {
                for (const row of result) {
                  recordMetadata(database, row);
                  yield row;
                }
              })();
              if (property === 'all') for (const row of result) recordMetadata(database, row);
              else recordMetadata(database, result);
            }
            return result;
          };
        },
      });
    };
    try { value = work(); } catch (error) { failure = error; }
  } finally {
    DatabaseSync.prototype.exec = originalExec;
    DatabaseSync.prototype.prepare = originalPrepare;
  }
  return { value, failure, primarySeen: primaryDatabase !== null, trace };
}

function selectedClassifierFixture(t, suffix, overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-sqlite-selected-cas-'));
  const settings = {
    dbPath: join(directory, 'coordination.sqlite'),
    projectId: 'selected-cas-' + suffix, adapter: 'sqlite', ...overrides,
  };
  const handles = [];
  t.after(() => {
    const failures = [];
    for (const handle of handles) {
      try { handle.close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Owned SQLite connections did not close.');
    rmSync(directory, { recursive: true, force: true });
  });
  const peer = openStore({ ...settings, initialize: true });
  handles.push(peer);
  return { settings, handles, peer };
}

test('SQLite disjoint observed-task guards commit without retained metadata reads or a cached replan', t => {
  const { settings, handles, peer } = selectedClassifierFixture(t, 'unchanged-observations');
  const actor = { sessionUuid: randomUUID(), name: 'Selected primary', role: null };
  const peerActor = { sessionUuid: randomUUID(), name: 'Selected peer', role: null };
  const seedEvents = [];
  function seed(id) {
    const requestId = randomUUID();
    const result = peer.createTask({ id, title: 'Existing ' + id, acceptance: 'Preserve this task.' },
      { requestId, actor: peerActor });
    seedEvents.push([result.target.id, requestId]);
    return taskAfterFreshCommit(peer, result);
  }
  const observedCard = seed('unchanged-observed-card');
  // A small fixed fixture is enough to distinguish a point projection from
  // the old all-task classifier. This is returned SQL work, not a load test.
  for (let i = 0; i < 8; i++) seed('unobserved-card-' + i);
  const absentId = 'still-absent-card';
  const requestId = randomUUID(), peerRequestId = randomUUID();
  const input = { id: 'selected-safe-target', title: 'Reuse unchanged observations',
    acceptance: 'One cached plan and one writer preserve both observed fences.' };
  const context = { requestId, actor };
  const originalInput = structuredClone(input), originalContext = structuredClone(context);
  let hookCalls = 0, observedPositive, caughtAbsence, peerResult;
  const primary = openStore({
    ...settings,
    authorize(observation) {
      hookCalls++;
      assert.equal(hookCalls, 1);
      assert.equal(observation.action, 'create');
      assert.equal(observation.task, null);
      assert.equal(observation.projectId, settings.projectId);
      assert.deepEqual(observation.input, originalInput);
      assert.deepEqual(observation.actor, actor);
      observedPositive = primary.getTask(observedCard.id);
      assert.deepEqual(observedPositive, observedCard);
      try { primary.getTask(absentId); } catch (error) { caughtAbsence = error; }
      assert.equal(caughtAbsence?.code, 'TASK_NOT_FOUND');
      assert.equal(caughtAbsence.details.taskId, absentId);
      peerResult = peer.createTask({
        id: 'unrelated-insertion', title: 'Advance only the unrelated ledger',
        acceptance: 'Do not alter either registered observation.',
      }, { requestId: peerRequestId, actor: peerActor });
      return true;
    },
  });
  handles.push(primary);
  const observed = traceObservedPrimaryWrite(requestId,
    () => primary.createTask(input, context, { includeOutcome: true }), observedCard.id);
  t.diagnostic(JSON.stringify({
    code: observed.failure?.code ?? null, hookCalls,
    ...phaseCounts(observed.trace), metadataQueries: observed.trace.metadataQueries,
    metadataRows: observed.trace.metadataRows, metadataTextBytes: observed.trace.metadataTextBytes,
    originalObservedMetadataBytes: observed.trace.originalObservedMetadataBytes,
  }));

  assert.ifError(observed.failure);
  assert.equal(observed.value.replayed, false);
  assert.equal(observed.value.result.target.id, input.id);
  assert.equal(observed.value.result.requestId, requestId);
  assert.equal(observed.value.result.eventSeq, seedEvents.length + 2);
  assert.equal(hookCalls, 1);
  assert.deepEqual(input, originalInput);
  assert.deepEqual(context, originalContext);
  assert.equal(observed.primarySeen, true);
  assert.ok(observed.trace.receiptIds.length >= 1);
  assert.deepEqual([...new Set(observed.trace.receiptIds)], [encodeSqlString(requestId)]);
  assert.deepEqual(phaseCounts(observed.trace), {
    writerBegins: 2, writeRollbacks: 0, writeCommits: 2,
    domainStarts: 1, domainRollbacks: 0, domainCommits: 1,
    admissionCommits: 1, cancellationCommits: 0,
  });
  assert.deepEqual(primary.getTask(observedCard.id), observedCard);
  assert.throws(() => primary.getTask(absentId), error => error?.code === 'TASK_NOT_FOUND');
  assert.deepEqual(primary.getRequest(requestId).result, observed.value.result);
  assert.deepEqual(peer.getRequest(peerRequestId).result, peerResult);
  const afterRequestId = randomUUID();
  const after = peer.createTask({
    id: 'after-selected-cleanup', title: 'A writer after the cached commit',
    acceptance: 'The same peer connection remains usable.',
  }, { requestId: afterRequestId, actor: peerActor });
  assert.deepEqual(peer.getRequest(afterRequestId).result, after);
  const replay = primary.createTask(input, context, { includeOutcome: true });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, observed.value.result);
  assert.equal(hookCalls, 1);
  assert.deepEqual(peer.events().items.map(event => [event.taskId, event.details.requestId]), [
    ...seedEvents, ['unrelated-insertion', peerRequestId], [input.id, requestId],
    ['after-selected-cleanup', afterRequestId],
  ]);

  // Unchanged point guards now commit directly after a disjoint ledger advance.
  // Preserve the original observed body and prove no retained classifier read it.
  assert.ok(observed.trace.originalObservedMetadataBytes > 0);
  assert.equal(observed.trace.metadataQueries, 0);
  assert.equal(observed.trace.metadataRows, 0);
  assert.deepEqual(observed.trace.metadataKeys, []);
  assert.equal(observed.trace.metadataTextBytes, 0);
});

test('SQLite retained role CAS classification reads only target and unchanged observed metadata while retrying once', t => {
  const { settings, handles, peer } = selectedClassifierFixture(t, 'guarded-unchanged-observations', {
    rolePolicies: { 'metadata-retry-role': { capacity: 1 } },
  });
  const actor = { sessionUuid: randomUUID(), name: 'Selected primary', role: null };
  const peerActor = { sessionUuid: randomUUID(), name: 'Selected peer', role: null };
  const seedEvents = [];
  function seed(id, role = null) {
    const requestId = randomUUID();
    const result = peer.createTask({ id, title: 'Existing ' + id, acceptance: 'Preserve this task.', role },
      { requestId, actor: peerActor });
    seedEvents.push([result.target.id, requestId]);
    return taskAfterFreshCommit(peer, result);
  }
  const observedCard = seed('unchanged-observed-card');
  // A small fixed fixture is enough to distinguish a point projection from
  // the old all-task classifier. This is returned SQL work, not a load test.
  for (let i = 0; i < 8; i++) seed('unobserved-card-' + i);
  const targetCard = seed('selected-safe-claim', 'metadata-retry-role');
  const absentId = 'still-absent-card';
  const requestId = randomUUID(), peerRequestId = randomUUID();
  const input = {};
  const context = { requestId, actor, expectedRevision: targetCard.revision,
    assignmentId: null, assignmentGeneration: targetCard.assignmentGeneration };
  const originalInput = structuredClone(input), originalContext = structuredClone(context);
  let hookCalls = 0, observedPositive, caughtAbsence, peerResult;
  const primary = openStore({
    ...settings,
    authorize(observation) {
      hookCalls++;
      assert.equal(hookCalls, 1);
      assert.equal(observation.action, 'claim');
      assert.deepEqual(observation.task, targetCard);
      assert.equal(observation.projectId, settings.projectId);
      assert.deepEqual(observation.input, originalInput);
      assert.deepEqual(observation.actor, actor);
      observedPositive = primary.getTask(observedCard.id);
      assert.deepEqual(observedPositive, observedCard);
      try { primary.getTask(absentId); } catch (error) { caughtAbsence = error; }
      assert.equal(caughtAbsence?.code, 'TASK_NOT_FOUND');
      assert.equal(caughtAbsence.details.taskId, absentId);
      peerResult = peer.createTask({
        id: 'unrelated-insertion', title: 'Advance only the unrelated ledger',
        acceptance: 'Do not alter either registered observation.',
      }, { requestId: peerRequestId, actor: peerActor });
      return true;
    },
  });
  handles.push(primary);
  const observed = traceObservedPrimaryWrite(requestId,
    () => primary.claimTask(targetCard.id, input, context, { includeOutcome: true }),
    observedCard.id, targetCard.id);
  t.diagnostic(JSON.stringify({
    code: observed.failure?.code ?? null, hookCalls,
    ...phaseCounts(observed.trace), metadataQueries: observed.trace.metadataQueries,
    metadataRows: observed.trace.metadataRows, metadataTextBytes: observed.trace.metadataTextBytes,
    originalObservedMetadataBytes: observed.trace.originalObservedMetadataBytes,
  }));

  assert.ifError(observed.failure);
  assert.equal(observed.value.replayed, false);
  assert.equal(observed.value.result.target.id, targetCard.id);
  const claimed = taskAfterFreshCommit(primary, observed.value.result);
  assert.equal(observed.value.result.revision, targetCard.revision + 1);
  assert.equal(observed.value.result.result.assignmentId, claimed.assignment.id);
  assert.equal(observed.value.result.result.assignmentGeneration, claimed.assignment.generation);
  assert.equal(observed.value.result.result.assignmentGeneration, targetCard.assignmentGeneration + 1);
  assert.equal(claimed.assignment.holder.sessionUuid, actor.sessionUuid);
  assert.equal(observed.value.result.requestId, requestId);
  assert.equal(observed.value.result.eventSeq, seedEvents.length + 2);
  assert.equal(hookCalls, 1);
  assert.deepEqual(input, originalInput);
  assert.deepEqual(context, originalContext);
  assert.equal(observed.primarySeen, true);
  assert.ok(observed.trace.receiptIds.length >= 1);
  assert.deepEqual([...new Set(observed.trace.receiptIds)], [encodeSqlString(requestId)]);
  assert.deepEqual(phaseCounts(observed.trace), {
    writerBegins: 2, writeRollbacks: 0, writeCommits: 2,
    domainStarts: 1, domainRollbacks: 0, domainCommits: 1,
    admissionCommits: 1, cancellationCommits: 0,
  });
  assert.deepEqual(primary.getTask(observedCard.id), observedCard);
  assert.throws(() => primary.getTask(absentId), error => error?.code === 'TASK_NOT_FOUND');
  assert.deepEqual(primary.getRequest(requestId).result, observed.value.result);
  assert.deepEqual(peer.getRequest(peerRequestId).result, peerResult);
  const afterRequestId = randomUUID();
  const after = peer.createTask({
    id: 'after-selected-cleanup', title: 'A writer after the cached commit',
    acceptance: 'The same peer connection remains usable.',
  }, { requestId: afterRequestId, actor: peerActor });
  assert.deepEqual(peer.getRequest(afterRequestId).result, after);
  const replay = primary.claimTask(targetCard.id, input, context, { includeOutcome: true });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, observed.value.result);
  assert.equal(hookCalls, 1);
  assert.deepEqual(peer.events().items.map(event => [event.taskId, event.details.requestId]), [
    ...seedEvents, ['unrelated-insertion', peerRequestId], [targetCard.id, requestId],
    ['after-selected-cleanup', afterRequestId],
  ]);

  // The real capacity predicate retains its ledger fence. Classification reads
  // the selected target and the one positive external observation; the eight
  // unrelated cards never appear in returned metadata. A null guard has no row.
  const targetKey = encodeSqlString(targetCard.id), observedKey = encodeSqlString(observedCard.id);
  assert.ok(observed.trace.metadataQueries >= 1);
  assert.ok(observed.trace.originalObservedMetadataBytes > 0);
  assert.equal(observed.trace.metadataRows, 2);
  assert.deepEqual(observed.trace.metadataKeys, [targetKey, observedKey]);
  assert.equal(observed.trace.metadataRowsByKey[targetKey], 1);
  assert.equal(observed.trace.metadataRowsByKey[observedKey], 1);
  assert.ok(observed.trace.metadataBytesByKey[targetKey] > 0);
  assert.equal(observed.trace.metadataBytesByKey[observedKey], observed.trace.originalObservedMetadataBytes);
  assert.equal(observed.trace.metadataTextBytes,
    observed.trace.originalObservedMetadataBytes + observed.trace.metadataBytesByKey[targetKey]);
  assert.equal(observed.trace.writerSelectedTaskReads, 1,
    'The retained cached plan hydrates its real selected target once under the same writer.');
});

test('SQLite retained CAS classification keeps same-target TASK_EXISTS ahead of changed collection observations', t => {
  const { settings, handles, peer } = selectedClassifierFixture(t, 'same-target-precedence');
  const actor = { sessionUuid: randomUUID(), name: 'Same-target primary', role: null };
  const peerActor = { sessionUuid: randomUUID(), name: 'Same-target peer', role: null };
  const requestId = randomUUID(), peerRequestId = randomUUID();
  const input = { id: 'same-target', title: 'Primary attempted task', role: 'competing-role',
    acceptance: 'Preserve the specific target conflict.' };
  const context = { requestId, actor };
  const originalInput = structuredClone(input), originalContext = structuredClone(context);
  let hookCalls = 0, observedEmpty, peerResult, peerTask;
  const primary = openStore({
    ...settings,
    authorize(observation) {
      hookCalls++;
      assert.equal(hookCalls, 1);
      assert.equal(observation.action, 'create');
      assert.equal(observation.task, null);
      assert.equal(observation.projectId, settings.projectId);
      assert.deepEqual(observation.input, originalInput);
      assert.deepEqual(observation.actor, actor);
      observedEmpty = primary.nextTask({ role: 'competing-role' });
      assert.equal(observedEmpty, null, 'The original hook registers an empty collection.');
      peerResult = peer.createTask({
        id: input.id, title: 'The peer wins this same target', role: 'competing-role',
        acceptance: 'Keep the actual peer task and receipt.',
      }, { requestId: peerRequestId, actor: peerActor });
      peerTask = taskAfterFreshCommit(peer, peerResult);
      return true;
    },
  });
  handles.push(primary);
  const observed = traceObservedPrimaryWrite(requestId,
    () => primary.createTask(input, context, { includeOutcome: true }));
  const target = primary.getTask(input.id);
  const receipt = primary.getRequest(requestId);
  const targetEvents = primary.events({ taskId: input.id }).items;
  const afterRequestId = randomUUID();
  const after = peer.createTask({
    id: 'after-target-refusal', title: 'The peer acquires the next writer',
    acceptance: 'Observe rollback cleanup before returning the refusal.',
  }, { requestId: afterRequestId, actor: peerActor });
  t.diagnostic(JSON.stringify({
    code: observed.failure?.code ?? null, hookCalls, originalEmpty: observedEmpty === null,
    ...phaseCounts(observed.trace), metadataRows: observed.trace.metadataRows,
    targetEvents: targetEvents.length, originalReceiptPresent: receipt !== null,
  }));

  assert.equal(observed.failure?.code, 'TASK_EXISTS',
    'Specific same-target refusal must precede the changed-collection STORE_BUSY fallback.');
  assert.equal(observed.value, undefined);
  assert.equal(hookCalls, 1);
  assert.deepEqual(input, originalInput);
  assert.deepEqual(context, originalContext);
  assert.equal(observed.primarySeen, true);
  assert.ok(observed.trace.receiptIds.length >= 1);
  assert.deepEqual([...new Set(observed.trace.receiptIds)], [encodeSqlString(requestId)]);
  assert.deepEqual(phaseCounts(observed.trace), {
    writerBegins: 2, writeRollbacks: 0, writeCommits: 2,
    domainStarts: 1, domainRollbacks: 1, domainCommits: 0,
    admissionCommits: 1, cancellationCommits: 1,
  });
  assert.deepEqual(target, peerTask);
  assert.equal(receipt, null);
  assert.equal(targetEvents.length, 1);
  assert.equal(targetEvents[0].details.requestId, peerRequestId);
  assert.deepEqual(peer.getRequest(peerRequestId).result, peerResult);
  assert.deepEqual(peer.getRequest(afterRequestId).result, after);
  assert.deepEqual(peer.events().items.map(event => [event.taskId, event.details.requestId]), [
    [input.id, peerRequestId], ['after-target-refusal', afterRequestId],
  ]);
});
