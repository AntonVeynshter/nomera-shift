import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store.mjs';

const ADMISSION_KEY = 'writerAdmission.v1';
function thrown(work) {
  try { work(); } catch (cause) { return cause; }
  assert.fail('The disclosed native-boundary fault must refuse the public operation.');
}
function logicalState(path) {
  const db = new DatabaseSync(path, { readOnly: true });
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
function withoutAdvisory(state) {
  const value = structuredClone(state);
  value.tables.meta = value.tables.meta.filter(row => row.key !== ADMISSION_KEY);
  return value;
}
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-planned-cancel-release-'));
  const settings = { dbPath: join(directory, 'authority.sqlite'), projectId: 'planned-cancel-release-fixture' };
  const handles = [], observers = [];
  const actor = { sessionUuid: randomUUID(), name: 'Cancellation fixture', role: null };
  const open = () => {
    const store = openStore({ ...settings, initialize: false });
    handles.push(store);
    return store;
  };
  const seed = openStore({ ...settings, initialize: true });
  handles.push(seed);
  const seedId = randomUUID();
  const created = seed.createTask({
    id: 'target', title: 'Owned cancellation target', acceptance: 'Preserve the previous receipt and every domain row.',
  }, { actor, requestId: seedId });
  assert.equal(Object.hasOwn(created, 'task'), false);
  assert.equal(created.target.id, 'target');
  const seeded = seed.getTask(created.target.id);
  assert.equal(seeded.revision, created.revision);
  t.after(() => {
    for (const observer of observers) observer.restore();
    const failures = [];
    for (const store of handles.reverse()) {
      try { store.close(); } catch (cause) { failures.push(cause); }
    }
    // Exact test-owned native handles only. This also makes an expected RED
    // safe if the old Store.close flag prevents a second explicit close.
    for (const observer of observers) {
      try { observer.closeOwnedIfOpen(); } catch (cause) { failures.push(cause); }
    }
    if (failures.length) throw new AggregateError(failures, 'Owned cancellation fixture did not close.');
    rmSync(directory, { recursive: true, force: true });
  });
  return { settings, actor, seed, seedId, seeded, open, observers };
}
function comment(store, actor, requestId) {
  return store.commentTask('target', { text: 'One real comment, refused before domain COMMIT.' }, {
    actor, requestId, expectedRevision: 1,
  }, { includeOutcome: true });
}

// All ordinary calls forward to real SQLite. Faults are disclosed throws at
// exact native boundaries; no SQLite response or isTransaction value is faked.
function observeCancellation(primary, { failurePoint = 'cancellation-commit', closeFailures = 0, nativeFailure = null } = {}) {
  const nativeExec = DatabaseSync.prototype.exec;
  const nativePrepare = DatabaseSync.prototype.prepare;
  const nativeClose = DatabaseSync.prototype.close;
  const transactions = new WeakMap();
  let enabled = true, target = null, rollbackProven = false, cancellationFailed = false;
  let releaseFailed = false;
  const cancellationError = Object.assign(new Error('Controlled cancellation failure.'), { code: 'FIXTURE_CANCEL_FAILURE' });
  const rollbackError = Object.assign(new Error('Controlled releasing ROLLBACK failure before native execution.'), { code: 'FIXTURE_RELEASE_FAILURE' });
  const closeError = Object.assign(new Error('Controlled close failure before native execution.'), { code: 'FIXTURE_CLOSE_FAILURE' });
  const trace = {
    registrationCommits: 0, domainStarts: 0, childWrites: 0,
    rollbackTos: 0, commentsAfterRollback: null, heldAfterRollback: null,
    cancellationCommitAttempts: 0, queueRemovalFailures: 0, domainCommitAttempts: 0,
    releasingRollbackAttempts: 0, heldAtReleaseFailure: null,
    closeAttempts: 0, closeFailures: 0, closeSuccesses: 0,
    heldBeforeSuccessfulClose: null, openAfterSuccessfulClose: null,
    sqlAfterReleaseFailure: [],
    nativePrimary: null, nativeFixtureCleanupError: null, nativeIteratorClosed: false,
  };
  function recordAfterRelease(db, kind, sql) {
    if (releaseFailed && db === target) trace.sqlAfterReleaseFailure.push({ kind, sql: String(sql) });
  }
  DatabaseSync.prototype.exec = function (sql, ...args) {
    if (!enabled) return Reflect.apply(nativeExec, this, [sql, ...args]);
    const command = String(sql).trim();
    const wasWrite = transactions.get(this) === 'write';
    recordAfterRelease(this, 'exec', command);
    if (this === target && command === 'ROLLBACK' && cancellationFailed) {
      trace.releasingRollbackAttempts++;
      trace.heldAtReleaseFailure = this.isTransaction;
      releaseFailed = true;
      throw rollbackError;
    }
    if (this === target && command === 'COMMIT' && rollbackProven && failurePoint === 'cancellation-commit') {
      trace.cancellationCommitAttempts++;
      cancellationFailed = true;
      throw cancellationError;
    }
    if (this === target && command === 'COMMIT' && !rollbackProven) trace.domainCommitAttempts++;
    const result = Reflect.apply(nativeExec, this, [sql, ...args]);
    if (command === 'BEGIN IMMEDIATE') transactions.set(this, 'write');
    else if (command === 'BEGIN') transactions.set(this, 'read');
    else if (command === 'COMMIT' || command === 'ROLLBACK') transactions.delete(this);
    if (command.startsWith('SAVEPOINT shift_writer_domain_')) {
      target = this;
      trace.domainStarts++;
    } else if (this === target && /^ROLLBACK\s+TO\b/i.test(command)) {
      rollbackProven = true;
      trace.rollbackTos++;
      trace.heldAfterRollback = this.isTransaction;
      trace.commentsAfterRollback = nativePrepare.call(this, 'SELECT COUNT(*) AS n FROM task_comments').get().n;
    } else if (command === 'COMMIT' && !target && wasWrite) {
      trace.registrationCommits++;
    }
    return result;
  };
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    if (!enabled) return Reflect.apply(nativePrepare, this, [sql, ...args]);
    const db = this;
    recordAfterRelease(db, 'prepare', sql);
    const statement = Reflect.apply(nativePrepare, db, [sql, ...args]);
    const childInsert = /\bINSERT\s+INTO\s+task_comments\b/i.test(sql);
    const queueRemove = /^\s*DELETE\s+FROM\s+meta\s+WHERE\s+key\s*=\s*\?\s*$/i.test(sql);
    if (!childInsert && !queueRemove) return statement;
    return new Proxy(statement, {
      get(object, property) {
        const member = Reflect.get(object, property, object);
        if (typeof member !== 'function') return member;
        return (...parameters) => {
          if (enabled && db === target && property === 'run' && queueRemove &&
              parameters[0] === ADMISSION_KEY && rollbackProven && failurePoint === 'queue-removal') {
            trace.queueRemovalFailures++;
            cancellationFailed = true;
            throw cancellationError;
          }
          const result = Reflect.apply(member, object, parameters);
          if (enabled && db === target && property === 'run' && childInsert) {
            trace.childWrites++;
            if (nativeFailure) {
              let cause = null, iterator = null;
              try {
                if (nativeFailure === 'ERROR') {
                  nativePrepare.call(db, 'SELECT * FROM missing_native_fixture_table').all();
                } else if (nativeFailure === 'LOCKED') {
                  iterator = nativePrepare.call(db, 'SELECT * FROM task_comments').iterate();
                  assert.equal(iterator.next().done, false, 'A real native iterator holds the inserted child row.');
                  Reflect.apply(nativeExec, db, ['DROP TABLE task_comments']);
                } else throw new Error('Unknown native fixture kind.');
              } catch (error) { cause = error; }
              finally {
                if (iterator) {
                  try { iterator.return(); trace.nativeIteratorClosed = true; }
                  catch (error) { trace.nativeFixtureCleanupError = error; }
                }
              }
              trace.nativePrimary = cause;
              if (cause === null) throw new Error('The disclosed native fixture did not fail.');
              throw cause; // The original native object, not a shaped replacement.
            }
            throw primary; // The INSERT above genuinely executed.
          }
          return result;
        };
      },
    });
  };
  DatabaseSync.prototype.close = function (...args) {
    if (!enabled || this !== target || !releaseFailed) return Reflect.apply(nativeClose, this, args);
    trace.closeAttempts++;
    if (trace.closeAttempts <= closeFailures) {
      trace.closeFailures++;
      throw closeError;
    }
    trace.heldBeforeSuccessfulClose = this.isTransaction;
    const result = Reflect.apply(nativeClose, this, args);
    trace.closeSuccesses++;
    trace.openAfterSuccessfulClose = this.isOpen;
    return result;
  };
  return {
    trace, cancellationError, rollbackError, closeError,
    restore() {
      enabled = false; // Retained wrapped statements become ordinary pass-through.
      DatabaseSync.prototype.exec = nativeExec;
      DatabaseSync.prototype.prepare = nativePrepare;
      DatabaseSync.prototype.close = nativeClose;
    },
    closeOwnedIfOpen() { if (target?.isOpen) Reflect.apply(nativeClose, target, []); },
  };
}
function verifyRefusal(trace) {
  assert.equal(trace.registrationCommits, 1);
  assert.equal(trace.domainStarts, 1);
  assert.equal(trace.childWrites, 1, 'Exercise an actual domain INSERT before refusal.');
  assert.equal(trace.rollbackTos, 1);
  assert.equal(trace.commentsAfterRollback, 0, 'The successful savepoint rollback removed the real child row.');
  assert.equal(trace.heldAfterRollback, true, 'Domain rollback does not itself release the writer.');
  assert.equal(trace.domainCommitAttempts, 0, 'No domain COMMIT has been attempted.');
  assert.equal(trace.releasingRollbackAttempts, 1);
  assert.equal(trace.heldAtReleaseFailure, true);
}
function verifyNoFurtherSql(trace) {
  assert.deepEqual(trace.sqlAfterReleaseFailure, [], 'No receipt recovery, new BEGIN, SQL cleanup or domain retry follows the proven refusal.');
}
function verifyPreservedAndIndependent(f, before, requestId) {
  const state = logicalState(f.settings.dbPath);
  assert.deepEqual(withoutAdvisory(state), before,
    'All schema, domain tables and non-admission metadata are unchanged.');
  const rows = state.tables.meta.filter(row => row.key === ADMISSION_KEY);
  assert.equal(rows.length, 1, 'Report the genuinely retained registration; do not claim whole-meta equality.');
  const oldQueue = JSON.parse(rows[0].value);
  assert.equal(oldQueue.tickets.length, 1);
  const independent = f.open();
  assert.equal(independent.getRequest(requestId), null);
  assert.deepEqual(independent.getRequest(f.seedId), f.seed.getRequest(f.seedId));
  assert.deepEqual(independent.getTask('target'), f.seeded);
  const newId = randomUUID();
  assert.notEqual(newId, requestId);
  const actual = comment(independent, f.actor, newId);
  assert.equal(actual.replayed, false);
  assert.equal(Object.hasOwn(actual.result, 'task'), false);
  assert.equal(actual.result.target.id, 'target');
  assert.equal(actual.result.revision, 2);
  const committed = independent.getTask(actual.result.target.id);
  assert.equal(committed.revision, actual.result.revision);
  assert.equal(committed.comments.length, 1);
  assert.equal(independent.events().items.length, 2, 'Only the seed and the distinct subsequent request commit.');
  assert.equal(independent.getRequest(requestId), null);
  assert.deepEqual(independent.getRequest(newId).result, actual.result);
  assert.equal(logicalState(f.settings.dbPath).tables.meta.some(row => row.key === ADMISSION_KEY), false,
    'The terminated caller nonce is inactive and a separate request can prune it.');
}

for (const primaryKind of ['error', 'frozen-error', 'frozen-deadline', 'null']) {
  test('Proven Store rollback survives failed cancellation COMMIT/release and preserves ' + primaryKind, t => {
    const f = fixture(t), store = f.open();
    const before = logicalState(f.settings.dbPath), requestId = randomUUID();
    // The deadline-shaped fault is explicitly injected after the real INSERT;
    // no execution clock/context is replaced or extended by this control.
    const error = Object.assign(new Error('Known child-write refusal.'), {
      code: primaryKind === 'frozen-deadline' ? 'RUN_DEADLINE_EXCEEDED' : 'FIXTURE_DOMAIN_REFUSAL',
      ...(primaryKind === 'frozen-deadline' ? { details: Object.freeze({ fixture: 'frozen-deadline-primary' }) } : {}),
    });
    const primary = primaryKind === 'null' ? null
      : primaryKind.startsWith('frozen-') ? Object.freeze(error) : error;
    const observer = observeCancellation(primary);
    f.observers.push(observer);
    const received = thrown(() => comment(store, f.actor, requestId));
    verifyRefusal(observer.trace); // Prove the real native phase before the regression assertion.
    assert.strictEqual(received, primary, 'A proven rolled-back refusal is not COMMIT_UNCONFIRMED.');
    verifyNoFurtherSql(observer.trace);
    if (primaryKind === 'frozen-deadline') {
      assert.equal(received.code, 'RUN_DEADLINE_EXCEEDED');
      assert.deepEqual(received.details, { fixture: 'frozen-deadline-primary' });
      assert.equal(Object.isFrozen(received), true);
      assert.equal(Object.isFrozen(received.details), true);
    }
    assert.equal(observer.trace.cancellationCommitAttempts, 1);
    assert.equal(observer.trace.closeAttempts, 1);
    assert.equal(observer.trace.closeSuccesses, 1);
    assert.equal(observer.trace.heldBeforeSuccessfulClose, true);
    assert.equal(observer.trace.openAfterSuccessfulClose, false);
    const blocked = thrown(() => store.getTask('target'));
    assert.equal(blocked.code, 'STORE_CLOSED');
    assert.equal(blocked.details.admissionCleanup.domainRolledBack, true);
    assert.equal(blocked.details.admissionCleanup.connectionDiscard.closed, true);
    assert.deepEqual(observer.trace.sqlAfterReleaseFailure, []);
    if (primaryKind === 'error') {
      assert.strictEqual(received.admissionCleanup.error, observer.cancellationError);
      assert.strictEqual(received.admissionCleanup.rollbackError, observer.rollbackError);
      assert.equal(received.admissionCleanup.domainRolledBack, true);
      assert.equal(received.admissionCleanup.connectionDiscard.closed, true);
    }
    observer.restore();
    verifyPreservedAndIndependent(f, before, requestId);
  });
}

test('Proven Store rollback also survives queue-row cleanup failure without a cancellation COMMIT', t => {
  const f = fixture(t), store = f.open(), requestId = randomUUID();
  const before = logicalState(f.settings.dbPath);
  const primary = Object.assign(new Error('Known child refusal before queue cancellation.'), { code: 'FIXTURE_DOMAIN_REFUSAL' });
  const observer = observeCancellation(primary, { failurePoint: 'queue-removal' });
  f.observers.push(observer);
  const received = thrown(() => comment(store, f.actor, requestId));
  verifyRefusal(observer.trace); // Prove the real native phase before the regression assertion.
  assert.strictEqual(received, primary);
  verifyNoFurtherSql(observer.trace);
  assert.equal(observer.trace.queueRemovalFailures, 1);
  assert.equal(observer.trace.cancellationCommitAttempts, 0);
  assert.equal(observer.trace.closeSuccesses, 1);
  assert.equal(primary.admissionCleanup.domainRolledBack, true);
  assert.strictEqual(primary.admissionCleanup.error, observer.cancellationError);
  observer.restore();
  verifyPreservedAndIndependent(f, before, requestId);
});

test('Failed disposal quarantines Store SQL and only explicit close may retry without hiding another close failure', t => {
  const f = fixture(t), store = f.open(), requestId = randomUUID();
  const before = logicalState(f.settings.dbPath);
  const primary = Object.assign(new Error('Known child refusal with failed disposal.'), { code: 'FIXTURE_DOMAIN_REFUSAL' });
  const observer = observeCancellation(primary, { closeFailures: 2 });
  f.observers.push(observer);
  const received = thrown(() => comment(store, f.actor, requestId));
  verifyRefusal(observer.trace); // Prove the real native phase before the regression assertion.
  assert.strictEqual(received, primary);
  verifyNoFurtherSql(observer.trace);
  assert.equal(observer.trace.closeAttempts, 1);
  assert.equal(observer.trace.closeSuccesses, 0);
  assert.equal(primary.admissionCleanup.domainRolledBack, true);
  assert.equal(primary.admissionCleanup.connectionDiscard.closed, false);
  assert.strictEqual(primary.admissionCleanup.connectionDiscard.error, observer.closeError);
  assert.equal(primary.admissionCleanup.connectionDiscard.nativeTransactionAfter, true);
  assert.equal(thrown(() => store.getTask('target')).code, 'STORE_CLOSED');
  assert.equal(observer.trace.closeAttempts, 1, 'An ordinary call must not implicitly retry native close.');
  assert.strictEqual(thrown(() => store.close()), observer.closeError,
    'An explicit failed close must remain visible and must not mark Store closed.');
  assert.equal(observer.trace.closeAttempts, 2);
  assert.equal(thrown(() => store.getTask('target')).code, 'STORE_CLOSED');
  store.close(); // A second, explicit caller action after the injected close failure.
  assert.equal(observer.trace.closeAttempts, 3);
  assert.equal(observer.trace.closeSuccesses, 1);
  assert.equal(observer.trace.openAfterSuccessfulClose, false);
  assert.deepEqual(observer.trace.sqlAfterReleaseFailure, []);
  observer.restore();
  verifyPreservedAndIndependent(f, before, requestId);
});


// The exact ERROR1/LOCKED6 mechanisms were validated once in a separate owned
// native-only probe. They preserve the real native object, message and errcode.
for (const [nativeFailure, baseCode, publicCode] of [
  ['ERROR', 1, 'BACKEND_ERROR'], ['LOCKED', 6, 'STORE_BUSY'],
]) {
  test('Proven cancellation preserves the actual native ' + nativeFailure + ' primary behind ' + publicCode, t => {
    const f = fixture(t), store = f.open(), requestId = randomUUID();
    const before = logicalState(f.settings.dbPath);
    const observer = observeCancellation(null, { nativeFailure });
    f.observers.push(observer);
    const received = thrown(() => comment(store, f.actor, requestId));
    verifyRefusal(observer.trace); // Genuine INSERT and successful domain rollback precede classification checks.
    const primary = observer.trace.nativePrimary;
    assert.equal(primary?.code, 'ERR_SQLITE_ERROR');
    assert.equal(Number(primary.errcode) & 255, baseCode);
    assert.equal(typeof primary.message, 'string');
    assert.ok(primary.message.length > 0);
    assert.equal(observer.trace.nativeFixtureCleanupError, null);
    assert.equal(observer.trace.nativeIteratorClosed, nativeFailure === 'LOCKED');
    assert.equal(received.code, publicCode, 'The established public SQLite classification is unchanged.');
    assert.notStrictEqual(received, primary, 'The public wrapper and actual native cause are distinct facts.');
    assert.strictEqual(received.cause, primary);
    assert.strictEqual(received.primaryError, primary);
    assert.deepEqual(received.details.primaryFailure, {
      name: primary.name, code: primary.code, message: primary.message, errcode: primary.errcode,
    });
    if (publicCode === 'BACKEND_ERROR') assert.equal(received.details.sqliteCode, primary.errcode);
    else {
      assert.equal(received.details.access, 'write');
      assert.equal(received.details.phase, 'work');
    }
    assert.notEqual(received.details.indeterminate, true, 'The domain refusal is proven, despite release failures.');
    assert.strictEqual(received.admissionCleanup.error, observer.cancellationError);
    assert.strictEqual(received.admissionCleanup.rollbackError, observer.rollbackError);
    assert.equal(received.admissionCleanup.domainRolledBack, true);
    assert.equal(received.admissionCleanup.connectionDiscard.closed, true);
    verifyNoFurtherSql(observer.trace);
    assert.equal(observer.trace.cancellationCommitAttempts, 1);
    assert.equal(observer.trace.closeAttempts, 1);
    assert.equal(observer.trace.closeSuccesses, 1);
    assert.equal(observer.trace.openAfterSuccessfulClose, false);
    assert.equal(thrown(() => store.getTask('target')).code, 'STORE_CLOSED');
    verifyNoFurtherSql(observer.trace);
    observer.restore();
    verifyPreservedAndIndependent(f, before, requestId);
  });
}
