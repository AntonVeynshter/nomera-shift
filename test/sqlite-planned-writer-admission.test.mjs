import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { ADMISSION_KEY, observePlannedSqlite, assertPlannedSqliteTrace } from './support/sqlite-planned-admission-observer.mjs';

// Production opt-in belongs only to Store.commitPlanned's internal
// transaction(...,{plannedWrite:true}); these tests call the real public Store.
// The existing strict direct-client sqlite-history test remains unchanged.
function logicalState(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const schema = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name")
      .all().map(row => ({ ...row }));
    const tables = {};
    for (const { name } of schema.filter(row => row.type === 'table')) {
      tables[name] = db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '"')
        .all().map(row => ({ ...row })).sort((a, b) => {
          const x = JSON.stringify(a), y = JSON.stringify(b);
          return x < y ? -1 : x > y ? 1 : 0;
        });
    }
    return { schema, tables };
  } finally { db.close(); }
}

function fixture(t, ids = ['target']) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-planned-admission-'));
  const settings = { dbPath: join(directory, 'coordination.sqlite'), projectId: 'planned-admission-fixture' };
  const handles = [], workers = [];
  let completed = false;
  const actor = { sessionUuid: randomUUID(), name: 'Planned Store fixture', role: null };
  const open = extra => {
    const handle = openStore({ ...settings, ...extra });
    handles.push(handle);
    return handle;
  };
  t.after(async () => {
    const failures = [];
    for (const child of workers) {
      try { await child.stop(); } catch (cause) { failures.push(cause); }
    }
    for (const handle of handles.reverse()) {
      try { handle.close(); } catch (cause) { failures.push(cause); }
    }
    if (!completed || failures.length) t.diagnostic('RETAINED_PLANNED_FIXTURE ' + JSON.stringify({ directory }));
    if (failures.length) throw new AggregateError(failures, 'Owned planned-admission fixture did not close.');
    if (completed) rmSync(directory, { recursive: true, force: true });
  });
  const seed = open({ initialize: true });
  const tasks = {};
  for (const id of ids) {
    seed.createTask({
      id, title: 'Owned planned Store ' + id, acceptance: 'Preserve complete atomic state.',
    }, { actor, requestId: randomUUID() });
    tasks[id] = seed.getTask(id);
  }
  assert.equal(logicalState(settings.dbPath).tables.meta.some(row => row.key === ADMISSION_KEY), false);
  return { settings, actor, seed, tasks, open, workers, markComplete() { completed = true; } };
}

function comment(store, taskId, actor, requestId) {
  return store.commentTask(taskId, { text: 'One actual new comment.' }, {
    actor, requestId, expectedRevision: 1,
  }, { includeOutcome: true });
}
function commentDigest(f, taskId = 'target') {
  const request = {
    projectId: f.settings.projectId, operation: 'comment', targetId: taskId,
    actor: f.actor, expectedRevision: 1, assignmentId: null,
    input: { text: 'One actual new comment.' },
  };
  return createHash('sha256').update(canonicalJSON(request)).digest('hex');
}
function assertCommentReceipt(f, store, requestId, short) {
  const receipt = store.getRequest(requestId), task = store.getTask('target');
  assert.deepEqual(receipt.result, short);
  assert.equal(receipt.requestId, requestId);
  assert.equal(receipt.digest, commentDigest(f));
  assert.equal(short.digest, receipt.digest);
  assert.equal(short.operation, 'comment');
  assert.equal(short.projectId, f.settings.projectId);
  assert.equal(short.actorId, f.actor.sessionUuid);
  assert.deepEqual(short.target, { kind: 'task', id: 'target' });
  assert.equal(short.revision, 2);
  assert.equal(short.eventSeq, 2);
  assert.equal(task.revision, 2);
  assert.equal(task.comments.length, 1);
  assert.equal(short.result.commentId, task.comments[0].id);
  for (const record of [receipt, short]) {
    assert.equal(Object.hasOwn(record, 'request'), false);
    assert.equal(Object.hasOwn(record, 'task'), false);
  }
}
function thrown(work) {
  try { work(); } catch (cause) { return cause; }
  assert.fail('The disclosed fault must refuse the actual Store operation.');
}

function startWorker(f, label, extra = {}) {
  const gates = new SharedArrayBuffer(5 * Int32Array.BYTES_PER_ELEMENT);
  const flags = new Int32Array(gates);
  const requestId = randomUUID();
  const worker = new Worker(new URL('./support/sqlite-planned-admission-worker.mjs', import.meta.url), {
    workerData: {
      settings: f.settings, actor: f.actor, taskId: label, label, requestId, gates, ...extra,
    },
  });
  const messages = [], listeners = new Set();
  let exited = false, failure = null, exitCode = null;
  const signal = () => { for (const listener of [...listeners]) listener(); };
  worker.on('message', message => { messages.push(message); signal(); });
  worker.on('error', cause => { failure = cause; signal(); });
  const exit = new Promise(resolve => worker.once('exit', code => {
    exited = true; exitCode = code; signal(); resolve(code);
  }));
  const release = index => { Atomics.store(flags, index, 1); Atomics.notify(flags, index); };
  const control = {
    requestId, messages, release,
    wait(kind) {
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          listeners.delete(check);
          reject(new Error('Missing owned worker phase: ' + label + '/' + kind));
        }, 12000);
        function finish(work) {
          clearTimeout(timer); listeners.delete(check); work();
        }
        function check() {
          const message = messages.find(item => item.kind === kind);
          if (message) return finish(() => resolve(message));
          if (failure) return finish(() => reject(failure));
          if (exited) return finish(() => reject(new Error('Worker exited before ' + kind + ': ' + exitCode)));
        }
        listeners.add(check);
        check();
      });
    },
    async closed() {
      const code = await exit;
      assert.equal(code, 0, 'The owned worker must close normally.');
    },
    async stop() {
      for (let i = 0; i < flags.length; i++) release(i);
      if (!exited) {
        let timer;
        await Promise.race([exit, new Promise(resolve => { timer = setTimeout(resolve, 1500); })]);
        clearTimeout(timer);
      }
      if (!exited) await worker.terminate(); // Only this test's own Worker object.
      await exit;
    },
  };
  f.workers.push(control);
  return control;
}

for (const primaryKind of ['frozen-error', 'null']) {
test('Planned Store child-write failure preserves every schema/meta row and the original ' + primaryKind, t => {
  const f = fixture(t);
  let hooks = 0;
  const store = f.open({ authorize() { hooks++; return undefined; } });
  const before = logicalState(f.settings.dbPath);
  const requestId = randomUUID();
  const fault = primaryKind === 'null' ? null :
    Object.freeze(Object.assign(new Error('Controlled fault after real child INSERT.'), { code: 'FIXTURE_CHILD_WRITE' }));
  const observer = observePlannedSqlite({
    requestId,
    onChildWrite({ childWrites }) { if (childWrites === 1) throw fault; },
  });
  let error;
  try { error = thrown(() => comment(store, 'target', f.actor, requestId)); }
  finally { observer.restore(); }

  assert.strictEqual(error, fault, 'Cleanup must preserve the exact frozen or null primary value.');
  assert.equal(hooks, 1);
  assert.equal(observer.trace.childWrites, 1);
  assert.equal(assertPlannedSqliteTrace(observer.trace).admissionWriters, 2,
    'One registration writer and one retained domain writer; actual maintenance is accounted separately.');
  assert.equal(observer.trace.registrationCommits, 1);
  assert.equal(observer.trace.cancellationCommits, 1);
  assert.equal(observer.trace.domainCommits, 0);
  assert.equal(observer.trace.rollbackTos, 1);
  assert.equal(observer.trace.fullRollbacks, 0, 'Cancellation must not release and reacquire the writer.');
  assert.deepEqual(logicalState(f.settings.dbPath), before,
    'Compare the actual schema and ALL tables, including advisory metadata, not the portable export.');
  assert.equal(store.getRequest(requestId), null);
  f.markComplete();
});
}

test('Original-context expiry removes only the waiting registration and never repeats a trusted hook', { timeout: 45000 }, async t => {
  const f = fixture(t, ['head', 'waiting']);
  const head = startWorker(f, 'head');
  const headRegistration = await head.wait('registered');
  const before = logicalState(f.settings.dbPath);
  let remaining = 10000, contextCalls = 0, hooks = 0;
  const operationContext = { remainingMs() { contextCalls++; return remaining; } };
  const store = f.open({ operationContext, authorize() { hooks++; return undefined; } });
  const requestId = randomUUID();
  const observer = observePlannedSqlite({
    requestId,
    // Disclosed context-port control after genuine durable registration. No
    // replacement context or fake SQLite response is supplied to production.
    onRegistered() { remaining = 0; },
  });
  let error;
  try { error = thrown(() => comment(store, 'waiting', f.actor, requestId)); }
  finally { observer.restore(); }

  assertPlannedSqliteTrace(observer.trace);
  assert.equal(error?.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(remaining, 0);
  assert.ok(contextCalls > 0);
  assert.equal(hooks, 1);
  assert.equal(observer.trace.childWrites, 0);
  assert.equal(observer.trace.registrationCommits, 1);
  assert.equal(observer.trace.cancellationCommits, 1);
  assert.equal(observer.trace.domainCommits, 0);
  assert.deepEqual(logicalState(f.settings.dbPath), before,
    'The earlier live ticket and every domain/meta row must remain exactly unchanged.');
  const currentQueue = before.tables.meta.find(row => row.key === ADMISSION_KEY);
  assert.equal(currentQueue.value, headRegistration.queueText);
  head.release(0);
  const completed = await head.wait('finished');
  assert.equal(completed.error, null);
  assert.equal(completed.hooks, 1);
  assertPlannedSqliteTrace(completed.trace);
  await head.closed();
  f.markComplete();
});

test('Lost planned domain COMMIT acknowledgement reconciles once without another writer BEGIN', t => {
  const f = fixture(t);
  let hooks = 0;
  const store = f.open({ authorize() { hooks++; return undefined; } });
  const requestId = randomUUID();
  const observer = observePlannedSqlite({ requestId, loseDomainAcknowledgement: true });
  let recovered;
  try { recovered = comment(store, 'target', f.actor, requestId); }
  finally { observer.restore(); }

  assertPlannedSqliteTrace(observer.trace);
  assert.equal(observer.trace.registrationCommits, 1);
  assert.equal(observer.trace.domainCommits, 1);
  assert.equal(observer.trace.cancellationCommits, 0);
  assert.equal(observer.trace.lostAcknowledgement, true);
  assert.equal(observer.trace.writerBeginsAfterLoss, 0);
  assert.equal(observer.trace.recoveryLookups, 1);
  assert.equal(hooks, 1);
  assert.equal(recovered.replayed, true);
  assertCommentReceipt(f, store, requestId, recovered.result);
  assert.equal(store.events().items.length, 2, 'One seed event and exactly one acknowledged domain effect.');
  const beforeReplay = logicalState(f.settings.dbPath);
  const replay = comment(store, 'target', f.actor, requestId);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, recovered.result);
  assert.equal(hooks, 1);
  assert.deepEqual(logicalState(f.settings.dbPath), beforeReplay);
  f.markComplete();
});


test('Lost registration COMMIT acknowledgement leaves domain absent and allows one later independent registration', t => {
  const f = fixture(t);
  let hooks = 0;
  const store = f.open({ authorize() { hooks++; return undefined; } });
  const before = logicalState(f.settings.dbPath);
  const requestId = randomUUID();
  const observer = observePlannedSqlite({ requestId, loseRegistrationAcknowledgement: true });
  let error;
  try { error = thrown(() => comment(store, 'target', f.actor, requestId)); }
  finally { observer.restore(); }

  assert.equal(error?.code, 'COMMIT_UNCONFIRMED');
  assert.deepEqual(error.details, {
    requestId, digest: commentDigest(f), operation: 'comment', indeterminate: true, effect: 'unknown',
    failure: { name: 'StoreError', code: 'COMMIT_UNCONFIRMED',
      message: 'Writer registration or cleanup was not confirmed.', errcode: null },
    primaryFailure: { name: 'Error', code: 'FIXTURE_ACK_LOST',
      message: 'Controlled lost acknowledgement after a real registration COMMIT.', errcode: null },
    rollbackFailure: { name: error.rollbackError.name, code: error.rollbackError.code,
      message: error.rollbackError.message, errcode: error.rollbackError.errcode },
  });
  assert.equal(error.rollbackError.code, 'ERR_SQLITE_ERROR');
  assert.equal(Number(error.rollbackError.errcode) & 255, 1);
  assert.strictEqual(error.cause.primaryError, error.primaryError);
  assert.strictEqual(error.cause.rollbackError, error.rollbackError);
  assert.equal(observer.trace.lostAcknowledgement, true);
  assert.equal(observer.trace.lostAcknowledgementPhase, 'registration');
  assert.equal(observer.trace.registrationCommits, 1, 'Registration really committed before its reply was lost.');
  assert.equal(assertPlannedSqliteTrace(observer.trace).admissionWriters, 1);
  assert.equal(observer.trace.writerBeginsAfterLoss, 0, 'The unknown outcome must not trigger another writer attempt.');
  assert.equal(observer.trace.domainStarts, 0);
  assert.equal(observer.trace.domainCommits, 0);
  assert.equal(observer.trace.cancellationCommits, 0);
  assert.equal(observer.trace.childWrites, 0);
  assert.equal(observer.trace.recoveryLookups, 1, 'The original request receives one authoritative absent observation.');
  assert.equal(hooks, 1);

  const afterLoss = logicalState(f.settings.dbPath);
  const advisoryRows = afterLoss.tables.meta.filter(row => row.key === ADMISSION_KEY);
  assert.equal(advisoryRows.length, 1, 'Retain the genuinely committed, unconfirmed registration honestly.');
  const residual = JSON.parse(advisoryRows[0].value);
  assert.equal(residual.tickets.length, 1);
  const oldNonce = residual.tickets[0].id;
  assert.equal(oldNonce, observer.trace.phases.find(phase => phase.phase === 'registration').queue.tickets[0].id);
  const withoutAdvisory = structuredClone(afterLoss);
  withoutAdvisory.tables.meta = withoutAdvisory.tables.meta.filter(row => row.key !== ADMISSION_KEY);
  assert.deepEqual(withoutAdvisory, before, 'Every schema/domain/other-meta row must remain unchanged.');
  assert.equal(store.getRequest(requestId), null);
  assert.deepEqual(store.getTask('target'), f.tasks.target);
  assert.equal(store.events().items.length, 1, 'Only the original seed event exists.');

  // A distinct public request, after the first call has terminated, may prune
  // this process's now-inactive nonce. This is not an automatic retry of it.
  const independentId = randomUUID();
  let registrationQueue = null;
  const nextObserver = observePlannedSqlite({
    requestId: independentId,
    onRegistered({ queue }) { registrationQueue = structuredClone(queue.value); },
  });
  let completed;
  try { completed = comment(store, 'target', f.actor, independentId); }
  finally { nextObserver.restore(); }
  assert.notEqual(independentId, requestId);
  assert.equal(registrationQueue.tickets.length, 1);
  assert.notEqual(registrationQueue.tickets[0].id, oldNonce,
    'The inactive old nonce must be pruned before the new durable registration completes.');
  assert.equal(nextObserver.trace.registrationCommits, 1);
  assert.equal(nextObserver.trace.domainCommits, 1);
  assert.equal(nextObserver.trace.cancellationCommits, 0);
  assert.equal(assertPlannedSqliteTrace(nextObserver.trace).admissionWriters, 2);
  assert.equal(completed.replayed, false);
  assert.equal(completed.result.requestId, independentId);
  assertCommentReceipt(f, store, independentId, completed.result);
  assert.equal(hooks, 2, 'Each independent public request observes its own policy once.');
  assert.equal(store.getRequest(requestId), null);
  assert.deepEqual(store.getRequest(independentId).result, completed.result);
  assert.equal(store.events().items.length, 2);
  assert.equal(logicalState(f.settings.dbPath).tables.meta.some(row => row.key === ADMISSION_KEY), false);
  f.markComplete();
});

test('Durably registered Store order survives head cancellation with a genuinely blocked registrar', { timeout: 60000 }, async t => {
  const f = fixture(t, ['head', 'follower', 'registrar']);
  const baseEvents = f.seed.events().items.length;
  const head = startWorker(f, 'head', { failChild: true });
  const a = await head.wait('registered');
  const follower = startWorker(f, 'follower');
  const b = await follower.wait('registered');
  assert.deepEqual(b.queue.tickets.map(ticket => ticket.id), [a.ownNonce, b.ownNonce]);

  // Observe one real constructor before the head holds its domain writer.
  // The first public operation is released only after the actual child DML.
  const registrar = startWorker(f, 'registrar', { holdFirstWriter: true, holdOperationStart: true });
  const ready = await registrar.wait('ready');
  assert.equal(ready.operationStarted, false);
  assert.equal(ready.hooks, 0);
  assert.equal(ready.trace.registrationCommits, 0);
  assert.equal(ready.trace.domainStarts, 0);
  assert.equal(ready.trace.childWrites, 0);
  assert.equal(assertPlannedSqliteTrace(ready.trace).admissionWriters, 0,
    'The observed constructor may maintain receipts but cannot register or mutate a task.');

  head.release(0);
  await head.wait('child-written'); // Real DML, writer still held.
  registrar.release(4); // Admit its FIRST public call, with its ordinary original context.
  const contention = await registrar.wait('native-busy');
  assert.equal(contention.phase, 'operation');
  assert.equal(contention.registrationConfirmed, false);
  head.release(1); // Inject the failure after the real child write.

  const acquired = await registrar.wait('writer-acquired');
  assert.equal(acquired.phase, 'admission-queue-read');
  const expected = structuredClone(b.queue);
  expected.tickets = expected.tickets.filter(ticket => ticket.id !== a.ownNonce);
  assert.equal(acquired.queueText, JSON.stringify(expected),
    'The next actually acquired writer must see the failed head absent and the follower bytes preserved.');
  const failed = await head.wait('finished');
  assert.equal(failed.error?.code, 'FIXTURE_CHILD_WRITE');
  assert.equal(failed.hooks, 1);
  assert.equal(failed.trace.childWrites, 1);
  assert.equal(assertPlannedSqliteTrace(failed.trace).admissionWriters, 2);
  assert.equal(failed.trace.registrationCommits, 1);
  assert.equal(failed.trace.cancellationCommits, 1);
  assert.equal(failed.trace.domainCommits, 0);
  assert.equal(failed.trace.fullRollbacks, 0);
  await head.closed();

  registrar.release(2);
  const c = await registrar.wait('registered');
  assert.deepEqual(c.queue.tickets.map(ticket => ticket.id), [b.ownNonce, c.ownNonce]);
  registrar.release(0);
  const waiting = await registrar.wait('waiting-behind');
  assert.equal(waiting.head, b.ownNonce);
  follower.release(0);
  const [doneB, doneC] = await Promise.all([follower.wait('finished'), registrar.wait('finished')]);
  for (const done of [doneB, doneC]) {
    assertPlannedSqliteTrace(done.trace);
    assert.equal(done.error, null);
    assert.equal(done.hooks, 1);
    assert.equal(done.trace.registrationCommits, 1);
    assert.equal(done.trace.domainCommits, 1);
    assert.equal(done.trace.cancellationCommits, 0);
  }
  assert.equal(doneB.result.result.eventSeq, baseEvents + 1);
  assert.equal(doneC.result.result.eventSeq, baseEvents + 2);
  await Promise.all([follower.closed(), registrar.closed()]);
  assert.deepEqual(f.seed.getTask('head'), f.tasks.head);
  assert.equal(f.seed.getRequest(head.requestId), null);
  assert.equal(logicalState(f.settings.dbPath).tables.meta.some(row => row.key === ADMISSION_KEY), false);
  assert.deepEqual(f.seed.events().items.slice(baseEvents).map(event => event.details.requestId),
    [follower.requestId, registrar.requestId]);
  f.markComplete();
});
