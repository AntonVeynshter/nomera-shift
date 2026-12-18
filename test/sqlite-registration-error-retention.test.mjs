import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store.mjs';
import { encodeSqlString } from '../src/sqlite-utf8-strings.mjs';

const KEY = 'writerAdmission.v1';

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

function capture(work) {
  try { work(); } catch (cause) { return cause; }
  assert.fail('The real registration refusal must reach the public Store caller.');
}

function summary(error) {
  return {
    name: error?.name ?? null, code: error?.code ?? null,
    message: error?.message ?? null, errcode: error?.errcode ?? null,
  };
}

for (const lookup of ['absent', 'failed-acknowledgement']) {
test('Public Store retains registration and rollback causes when receipt lookup is ' + lookup, t => {
  const directory = mkdtempSync(join(tmpdir(), 'shift-registration-cause-'));
  const dbPath = join(directory, 'authority.sqlite');
  const actor = { sessionUuid: randomUUID(), name: 'Registration cause fixture', role: null };
  const requestId = randomUUID();
  const encodedRequestId = encodeSqlString(requestId);
  const handles = [];
  let restore = () => {};
  t.after(() => {
    restore();
    const failures = [];
    for (const handle of handles.reverse()) {
      try { handle.close(); } catch (cause) { failures.push(cause); }
    }
    if (failures.length) throw new AggregateError(failures, 'Owned registration fixture did not close.');
    rmSync(directory, { recursive: true, force: true });
  });
  const settings = { dbPath, projectId: 'registration-cause-fixture' };
  const seed = openStore({ ...settings, initialize: true });
  handles.push(seed);
  const created = seed.createTask({
    id: 'target', title: 'Retain primary error evidence', acceptance: 'No partial domain or metadata change.',
  }, { actor, requestId: randomUUID() });
  assert.equal(created.target.id, 'target');
  const originalTask = seed.getTask(created.target.id);
  assert.equal(originalTask.revision, created.revision);
  let hooks = 0;
  const store = openStore({ ...settings, initialize: false, authorize() { hooks++; } });
  handles.push(store);
  // Complete first-use maintenance on the real writer before measuring registration.
  assert.deepEqual(store.getTask('target'), originalTask);
  const setup = new DatabaseSync(dbPath);
  try {
    // The production registration INSERT itself receives a genuine native
    // constraint error. No fabricated SQLITE_* error is thrown by this test.
    setup.exec("CREATE TRIGGER registration_refusal BEFORE INSERT ON meta " +
      "WHEN NEW.key='writerAdmission.v1' BEGIN SELECT RAISE(ABORT,'real registration write refused'); END");
  } finally { setup.close(); }
  const before = logicalState(dbPath);

  const originalExec = DatabaseSync.prototype.exec;
  const originalPrepare = DatabaseSync.prototype.prepare;
  const rollbackAck = Object.freeze(Object.assign(new Error('Disclosed lost acknowledgement after actual ROLLBACK.'), {
    code: 'FIXTURE_ROLLBACK_ACK_LOST',
  }));
  const trace = { writerBegins: 0, beginsAfterFailure: 0, commits: 0,
    rollbackCalls: 0, rollbacksReturned: 0, readRollbacks: 0, domainStarts: 0,
    registrationAttempts: 0, recoveryReads: 0, receiptAbsent: false };
  let active = true, primary, nativeLookupFailure, rollbackReplyLost = false;
  const writers = new WeakSet();
  DatabaseSync.prototype.exec = function (sql, ...args) {
    if (!active) return Reflect.apply(originalExec, this, [sql, ...args]);
    const command = sql.trim();
    if (command === 'BEGIN IMMEDIATE') {
      if (primary !== undefined) trace.beginsAfterFailure++;
      const result = Reflect.apply(originalExec, this, [sql, ...args]);
      trace.writerBegins++;
      writers.add(this);
      return result;
    }
    if (command === 'ROLLBACK' && primary !== undefined) {
      const writerHeld = writers.has(this);
      if (writerHeld) trace.rollbackCalls++;
      else trace.readRollbacks++;
      const result = Reflect.apply(originalExec, this, [sql, ...args]);
      if (writerHeld) {
        trace.rollbacksReturned++;
        writers.delete(this);
        if (!rollbackReplyLost) {
          rollbackReplyLost = true;
          throw rollbackAck;
        }
      }
      return result;
    }
    const result = Reflect.apply(originalExec, this, [sql, ...args]);
    if (command === 'COMMIT' && writers.has(this)) trace.commits++;
    if (command === 'COMMIT' || command === 'ROLLBACK') writers.delete(this);
    if (command.startsWith('SAVEPOINT shift_writer_domain_')) trace.domainStarts++;
    return result;
  };
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    const db = this;
    const statement = Reflect.apply(originalPrepare, this, [sql, ...args]);
    const queueWrite = /^\s*INSERT INTO meta\(key,value\) VALUES \(\?,\?\)/i.test(sql);
    const receiptRead = /^\s*SELECT request_id,digest,expires_ms,json FROM receipts WHERE request_id=\?\s*$/i.test(sql);
    if (!queueWrite && !receiptRead) return statement;
    return new Proxy(statement, {
      get(target, property) {
        const member = Reflect.get(target, property, target);
        if (typeof member !== 'function') return member;
        return (...parameters) => {
          if (active && property === 'run' && queueWrite && parameters[0] === KEY) {
            trace.registrationAttempts++;
            try { return Reflect.apply(member, target, parameters); }
            catch (cause) { primary = cause; throw cause; }
          }
          const result = Reflect.apply(member, target, parameters);
          if (active && property === 'get' && receiptRead && rollbackReplyLost) {
            trace.recoveryReads++;
            assert.equal(parameters[0], encodedRequestId);
            trace.receiptAbsent = result === undefined;
            if (lookup === 'failed-acknowledgement') {
              // The real receipt read returned absent, then this disclosed
              // reply failure is produced by a genuine failing SQLite query.
              try { originalPrepare.call(db, 'SELECT missing_recovery_column FROM receipts').get(); }
              catch (cause) { nativeLookupFailure = cause; throw cause; }
              assert.fail('The invalid native lookup query must fail.');
            }
          }
          return result;
        };
      },
    });
  };
  restore = () => {
    active = false; // Cached wrapped statements become pass-through as well.
    DatabaseSync.prototype.exec = originalExec;
    DatabaseSync.prototype.prepare = originalPrepare;
  };

  let error;
  try {
    error = capture(() => store.commentTask('target', { text: 'Must not be committed.' }, {
      actor, requestId, expectedRevision: originalTask.revision,
    }, { includeOutcome: true }));
  } finally { restore(); }

  // Assert actual phase/control facts before the new retention expectations,
  // so a RED result proves the intended real-SQL failure was reached.
  assert.equal(primary?.code, 'ERR_SQLITE_ERROR');
  assert.equal(Number(primary.errcode) & 255, 19);
  assert.equal(primary.message, 'real registration write refused');
  assert.equal(trace.registrationAttempts, 1);
  assert.equal(trace.writerBegins, 1);
  assert.equal(trace.beginsAfterFailure, 0);
  assert.equal(trace.commits, 0);
  assert.equal(trace.rollbackCalls, 1);
  assert.equal(trace.rollbacksReturned, 1);
  assert.equal(trace.readRollbacks, lookup === 'failed-acknowledgement' ? 1 : 0,
    'A failed receipt read rolls back its read transaction, not another writer.');
  assert.equal(trace.domainStarts, 0);
  assert.equal(trace.recoveryReads, 1, 'One original-request receipt lookup, with no retry.');
  assert.equal(trace.receiptAbsent, true);
  assert.equal(hooks, 1);
  assert.deepEqual(logicalState(dbPath), before, 'Compare every schema, domain and advisory metadata row.');
  assert.deepEqual(store.getTask('target'), originalTask);
  assert.equal(store.getRequest(requestId), null);
  assert.equal(store.events().items.length, 1);

  assert.equal(error?.code, 'COMMIT_UNCONFIRMED');
  assert.equal(error.details.requestId, requestId);
  assert.equal(error.details.indeterminate, true);
  assert.strictEqual(error.primaryError, primary);
  assert.strictEqual(error.rollbackError, rollbackAck);
  assert.strictEqual(error.cause.primaryError, primary);
  assert.strictEqual(error.cause.rollbackError, rollbackAck);
  assert.deepEqual(error.details.primaryFailure, summary(primary));
  assert.deepEqual(error.details.rollbackFailure, summary(rollbackAck));
  assert.equal(error.details.failure.code, 'COMMIT_UNCONFIRMED');
  assert.equal(error.details.failure.message, 'Writer registration or cleanup was not confirmed.');
  const transported = JSON.parse(JSON.stringify({
    code: error.code, message: error.message, details: error.details,
  }));
  assert.deepEqual(transported.details.primaryFailure, summary(primary));
  assert.deepEqual(transported.details.rollbackFailure, summary(rollbackAck));
  assert.equal(transported.code, 'COMMIT_UNCONFIRMED');
  assert.equal(transported.details.requestId, requestId);
  assert.equal(transported.details.indeterminate, true);
  if (lookup === 'failed-acknowledgement') {
    assert.equal(nativeLookupFailure?.code, 'ERR_SQLITE_ERROR');
    assert.equal(error.receiptLookupError?.code, 'BACKEND_ERROR');
    assert.equal(error.receiptLookupError.details.sqliteCode, nativeLookupFailure.errcode);
    assert.deepEqual(error.details.receiptLookupFailure, summary(error.receiptLookupError));
    assert.deepEqual(transported.details.receiptLookupFailure, summary(error.receiptLookupError));
  } else {
    assert.equal(Object.hasOwn(error, 'receiptLookupError'), false);
    assert.equal(Object.hasOwn(error.details, 'receiptLookupFailure'), false);
  }
});
}
