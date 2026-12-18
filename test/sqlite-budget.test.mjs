import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { encodeSqlString } from '../src/sqlite-utf8-strings.mjs';

const PROJECT = 'sqlite-operation-budget-fixture';
const ACTOR = { sessionUuid: randomUUID(), name: 'SQLite budget fixture' };
const deadline = error => error?.code === 'RUN_DEADLINE_EXCEEDED';
const taskInput = id => ({
  id, title: 'Preserve the original operation budget',
  acceptance: 'One request keeps its real saved result without another write.',
});

function committedTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function fixture(t) {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'shift-sqlite-budget-'));
  const options = { dbPath: join(root, 'coordination.sqlite'), projectId: PROJECT };
  const stores = [];
  const open = extra => {
    const store = openStore({ ...options, ...extra });
    stores.push(store);
    return store;
  };
  t.after(() => {
    const errors = [];
    for (const store of stores) {
      try { store.close(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Budget fixture stores did not close.');
    rmSync(root, { recursive: true, force: true });
  });
  return { root, options, open };
}

test('SQLite zero operation budget refuses initialization before creating a database or parent', t => {
  const f = fixture(t);
  const dbPath = join(f.root, 'absent-parent', 'coordination.sqlite');
  let budgetSamples = 0, policyCalls = 0;
  const operationContext = {
    remainingMs() { budgetSamples++; return 0; },
  };
  assert.throws(() => {
    const store = f.open({
      dbPath, initialize: true, operationContext,
      authorize() { policyCalls++; return true; },
    });
    store.createTask(taskInput('zero-budget-task'), { actor: ACTOR, requestId: 'zero-budget-create' });
  }, deadline);
  assert.ok(budgetSamples > 0, 'The supplied context must actually be observed.');
  assert.equal(policyCalls, 0);
  assert.equal(existsSync(dbPath), false);
  assert.equal(existsSync(join(f.root, 'absent-parent')), false);
  assert.deepEqual(readdirSync(f.root), [], 'No database, sidecar or namespace may be created.');
});

test('SQLite writer admission exhausts the original budget after real busy retries without effects', t => {
  const f = fixture(t);
  const setup = f.open({ initialize: true, deadlineMs: 2000 });
  const created = committedTask(setup, setup.createTask(taskInput('admission-budget-task'), {
    actor: ACTOR, requestId: 'admission-budget-setup',
  }));
  const beforeTask = setup.getTask(created.id);
  const beforeEvents = setup.events().items;
  const requestId = 'admission-budget-claim';

  const boundedBudget = createExecutionContext({ deadlineMs: 2000 });
  let exhausted = false, budgetSamples = 0, policyCalls = 0;
  let busyFailures = 0, safetyRelease = false;
  const operationContext = {
    remainingMs() {
      budgetSamples++;
      return exhausted ? 0 : boundedBudget.remainingMs();
    },
  };
  const writer = f.open({
    initialize: false, operationContext,
    authorize({ action }) {
      assert.equal(action, 'claim');
      policyCalls++;
      return true;
    },
  });
  // Open this connection before the peer holds the writer.
  assert.deepEqual(writer.getTask(created.id), beforeTask);

  const peer = new DatabaseSync(f.options.dbPath);
  const originalExec = DatabaseSync.prototype.exec;
  let peerHeld = false;
  try {
    peer.exec('BEGIN IMMEDIATE');
    peerHeld = true;
    DatabaseSync.prototype.exec = function (...args) {
      try {
        return Reflect.apply(originalExec, this, args);
      } catch (error) {
        if (this !== peer && args[0] === 'BEGIN IMMEDIATE'
          && error?.code === 'ERR_SQLITE_ERROR'
          && [5, 6].includes(Number(error.errcode) & 255)) {
          busyFailures++;
          if (busyFailures === 2) exhausted = true;
          if (busyFailures === 3) {
            // A regression ignoring the exhausted context must fail without
            // retaining this fixture's peer lock indefinitely.
            Reflect.apply(originalExec, peer, ['ROLLBACK']);
            peerHeld = false;
            safetyRelease = true;
          }
        }
        throw error;
      }
    };

    assert.throws(() => writer.claimTask(created.id, {}, {
      actor: ACTOR, requestId,
      expectedRevision: created.revision, assignmentId: null,
      assignmentGeneration: created.assignmentGeneration,
    }), error => deadline(error)
      && error.details?.access === 'write'
      && error.details?.phase === 'begin');
    assert.equal(busyFailures, 2, 'The original SQLite calls must actually retry admission.');
    assert.equal(exhausted, true);
    assert.equal(safetyRelease, false, 'No third admission attempt may follow budget exhaustion.');
    assert.ok(budgetSamples > 0, 'The supplied context must actually be observed.');
    assert.equal(policyCalls, 1, 'Admission retries must not repeat trusted policy.');
  } finally {
    DatabaseSync.prototype.exec = originalExec;
    try {
      if (peerHeld) peer.exec('ROLLBACK');
    } finally {
      peer.close();
    }
  }

  // Verification uses a separate budget; the original context stays exhausted.
  const reader = f.open({ initialize: false, deadlineMs: 2000 });
  assert.deepEqual(reader.getTask(created.id), beforeTask);
  assert.deepEqual(reader.events().items, beforeEvents);
  assert.equal(reader.getRequest(requestId), null);
});

for (const expireAfterAdmission of [false, true]) {
  const name = expireAfterAdmission
    ? 'SQLite late writer admission refuses work after the original budget expires'
    : 'SQLite writer admission succeeds after real busy retries with one exact receipt';
  test(name, t => {
    const f = fixture(t);
    const setup = f.open({ initialize: true, deadlineMs: 2000 });
    const created = committedTask(setup, setup.createTask(taskInput('released-admission-task'), {
      actor: ACTOR, requestId: 'released-admission-setup',
    }));
    const beforeTask = setup.getTask(created.id);
    const beforeEvents = setup.events().items;
    const input = {};
    const context = {
      actor: ACTOR, requestId: 'released-admission-claim',
      expectedRevision: created.revision, assignmentId: null,
      assignmentGeneration: created.assignmentGeneration,
    };
    const originalIntent = structuredClone({ input, context });
    const boundedBudget = createExecutionContext({ deadlineMs: 2000 });
    let exhausted = false, budgetSamples = 0, policyCalls = 0;
    const operationContext = {
      remainingMs() {
        assert.equal(this, operationContext, 'Admission must keep the original context object.');
        budgetSamples++;
        return exhausted ? 0 : boundedBudget.remainingMs();
      },
    };
    const peer = new DatabaseSync(f.options.dbPath);
    const originalExec = DatabaseSync.prototype.exec;
    const originalPrepare = DatabaseSync.prototype.prepare;
    const transactions = new WeakMap();
    let peerHeld = false, writerDatabase = null;
    let beginAttempts = 0, busyFailures = 0, writerLedgerReads = 0;
    let writeStarts = 0, writeCommits = 0, writeRollbacks = 0;
    let domainStarts = 0, domainCommits = 0, admissionCommits = 0;
    const domainTransactions = new WeakSet();
    let confirmed, claimedTask, receipt;
    try {
      DatabaseSync.prototype.prepare = function (sql, ...args) {
        const statement = Reflect.apply(originalPrepare, this, [sql, ...args]);
        if (sql !== 'SELECT value FROM meta WHERE key=?') return statement;
        const database = this;
        return {
          get(...parameters) {
            const row = Reflect.apply(statement.get, statement, parameters);
            if (parameters[0] === 'ledger' && transactions.get(database) === 'write') writerLedgerReads++;
            return row;
          },
        };
      };
      // Install statement observation before the writer opens its connection.
      // Keep constructor transactions outside the admission counters below.
      const writer = f.open({
        initialize: false, operationContext,
        authorize({ action }) {
          assert.equal(action, 'claim');
          policyCalls++;
          return true;
        },
      });
      DatabaseSync.prototype.exec = function (sql, ...args) {
        const prior = transactions.get(this);
        if (this !== peer && sql === 'BEGIN IMMEDIATE') beginAttempts++;
        let result;
        try {
          result = Reflect.apply(originalExec, this, [sql, ...args]);
        } catch (error) {
          if (this !== peer && sql === 'BEGIN IMMEDIATE'
            && error?.code === 'ERR_SQLITE_ERROR'
            && [5, 6].includes(Number(error.errcode) & 255)) {
            busyFailures++;
            if (busyFailures === 2) {
              // Release only after two actual native failures. The original
              // BUSY error still returns to the ordinary admission loop.
              Reflect.apply(originalExec, peer, ['ROLLBACK']);
              peerHeld = false;
            }
          }
          throw error;
        }
        if (sql.startsWith('SAVEPOINT shift_writer_domain_')) {
          domainTransactions.add(this);
          domainStarts++;
        }
        if (sql === 'BEGIN IMMEDIATE' || sql === 'BEGIN') {
          transactions.set(this, sql === 'BEGIN IMMEDIATE' ? 'write' : 'read');
          if (this !== peer && sql === 'BEGIN IMMEDIATE') {
            writerDatabase = this;
            writeStarts++;
            // The first native writer is registration. Expiry immediately after
            // its real BEGIN must prevent registration and all domain work.
            if (expireAfterAdmission) exhausted = true;
          }
        } else if (sql === 'COMMIT' || sql === 'ROLLBACK') {
          transactions.delete(this);
          if (this !== peer && prior === 'write') {
            if (sql === 'COMMIT') {
              writeCommits++;
              if (domainTransactions.has(this)) domainCommits++;
              else admissionCommits++;
            } else writeRollbacks++;
            domainTransactions.delete(this);
          }
        }
        return result;
      };

      // Warm the real writer connection before the peer holds admission.
      assert.deepEqual(writer.getTask(created.id), beforeTask);
      Reflect.apply(originalExec, peer, ['BEGIN IMMEDIATE']);
      peerHeld = true;
      if (expireAfterAdmission) {
        assert.throws(() => writer.claimTask(created.id, input, context), error => deadline(error)
          && error.details?.access === 'write'
          && error.details?.phase === 'begin');
        assert.equal(exhausted, true);
        assert.equal(writerLedgerReads, 0, 'No ledger work may start in the expired acquired writer.');
        assert.equal(writeCommits, 0);
        assert.equal(writeRollbacks, 1);
        assert.equal(writer.getRequest(context.requestId), null);
        assert.throws(() => writer.claimTask(created.id, input, context), deadline);
      } else {
        confirmed = writer.claimTask(created.id, input, context);
        assert.equal(confirmed.requestId, context.requestId);
        assert.equal(confirmed.revision, beforeTask.revision + 1);
        claimedTask = committedTask(writer, confirmed);
        assert.ok(writerLedgerReads > 0, 'The live acquired writer must exercise the observed ledger read.');
        assert.equal(writeCommits, 2, 'Registration and domain COMMITs are both counted.');
        assert.equal(writeRollbacks, 0);
        receipt = writer.getRequest(context.requestId);
        assert.deepEqual(receipt.result, confirmed);
        assert.deepEqual(writer.claimTask(created.id, input, context), confirmed);
        assert.deepEqual(writer.getRequest(context.requestId), receipt, 'Exact replay preserves the saved request and digest.');
      }
      assert.equal(beginAttempts, expireAfterAdmission ? 3 : 4);
      assert.equal(busyFailures, 2, 'Both failures must come from the actual SQLite BEGIN calls.');
      assert.equal(peerHeld, false);
      assert.equal(writeStarts, expireAfterAdmission ? 1 : 2);
      assert.equal(writeCommits, expireAfterAdmission ? 0 : 2);
      assert.equal(writeRollbacks, expireAfterAdmission ? 1 : 0);
      assert.deepEqual({ domainStarts, domainCommits, admissionCommits }, expireAfterAdmission
        ? { domainStarts: 0, domainCommits: 0, admissionCommits: 0 }
        : { domainStarts: 1, domainCommits: 1, admissionCommits: 1 });
      assert.equal(transactions.has(writerDatabase), false);
      assert.equal(policyCalls, 1, 'Admission retries and receipt replay must reuse the trusted observation.');
      assert.ok(budgetSamples > 0);
      assert.deepEqual({ input, context }, originalIntent);
    } finally {
      DatabaseSync.prototype.exec = originalExec;
      DatabaseSync.prototype.prepare = originalPrepare;
      try {
        if (peerHeld) peer.exec('ROLLBACK');
      } finally {
        peer.close();
      }
    }

    // Verify effects with a separate budget; never renew the original one.
    const reader = f.open({ initialize: false, deadlineMs: 2000 });
    if (expireAfterAdmission) {
      assert.deepEqual(reader.getTask(created.id), beforeTask);
      assert.deepEqual(reader.events().items, beforeEvents);
      assert.equal(reader.getRequest(context.requestId), null);
    } else {
      assert.deepEqual(reader.getTask(created.id), claimedTask);
      assert.deepEqual(reader.getRequest(context.requestId), receipt);
      const events = reader.events().items;
      assert.deepEqual(events.slice(0, beforeEvents.length), beforeEvents);
      assert.equal(events.length, beforeEvents.length + 1);
      assert.equal(events.at(-1).details.requestId, context.requestId);
      assert.equal(events.at(-1).seq, confirmed.eventSeq);
    }
  });
}

test('SQLite policy exhaustion prevents commit without repeating the callback or changing history', t => {
  const f = fixture(t);
  const setup = f.open({ initialize: true, deadlineMs: 2000 });
  const created = committedTask(setup, setup.createTask(taskInput('policy-budget-task'), {
    actor: ACTOR, requestId: 'policy-budget-setup',
  }));
  const beforeTask = setup.getTask(created.id);
  const beforeEvents = setup.events({ taskId: created.id }).items;
  let remaining = 2000, policyCalls = 0, budgetSamples = 0;
  const operationContext = {
    remainingMs() { budgetSamples++; return remaining; },
  };
  const writer = f.open({
    initialize: false, operationContext,
    authorize({ action }) {
      assert.equal(action, 'claim');
      policyCalls++;
      remaining = 0;
      return true;
    },
  });
  const requestId = 'policy-budget-claim';
  assert.throws(() => writer.claimTask(created.id, {}, {
    actor: ACTOR, requestId, expectedRevision: created.revision, assignmentId: null, assignmentGeneration: created.assignmentGeneration,
  }), deadline);
  assert.equal(remaining, 0);
  assert.equal(policyCalls, 1, 'An expired operation must not replay the trusted policy callback.');
  assert.ok(budgetSamples >= 2, 'Admission and the post-policy boundary use the supplied context.');

  // Do not renew or borrow the exhausted writer's budget for verification.
  const reader = f.open({ initialize: false, deadlineMs: 2000 });
  assert.deepEqual(reader.getTask(created.id), beforeTask);
  assert.deepEqual(reader.events({ taskId: created.id }).items, beforeEvents);
  assert.equal(reader.getRequest(requestId), null);
});

test('SQLite keeps a confirmed receipt and exact replay after the shared budget expires', t => {
  const f = fixture(t);
  let remaining = 2000, policyCalls = 0;
  const operationContext = { remainingMs() { return remaining; } };
  const writer = f.open({
    initialize: true, operationContext,
    authorize() { policyCalls++; return true; },
  });
  const input = taskInput('confirmed-budget-task');
  const context = { actor: ACTOR, requestId: 'confirmed-budget-create' };
  // Complete lazy schema and maintenance work before observing this mutation.
  assert.equal(writer.getRequest(context.requestId), null);
  const originalExec = DatabaseSync.prototype.exec;
  const originalPrepare = DatabaseSync.prototype.prepare;
  const expiredReceiptReads = [];
  const transactions = new WeakMap();
  let writeStarts = 0, writeCommits = 0, domainStarts = 0, domainCommits = 0, admissionCommits = 0;
  let confirmed;
  try {
    DatabaseSync.prototype.prepare = function (sql) {
      const statement = originalPrepare.call(this, sql);
      if (sql !== 'SELECT request_id,digest,expires_ms,json FROM receipts WHERE request_id=?') return statement;
      return {
        get(id) {
          const result = statement.get(id);
          if (remaining === 0) expiredReceiptReads.push(id);
          return result;
        },
      };
    };
    DatabaseSync.prototype.exec = function (sql) {
      const write = transactions.get(this) === 'write';
      const targetCommit = sql === 'COMMIT' && write
        && originalPrepare.call(this, 'SELECT request_id FROM receipts WHERE request_id=?').get(encodeSqlString(context.requestId));
      const result = originalExec.call(this, sql);
      if (sql.startsWith('SAVEPOINT shift_writer_domain_')) domainStarts++;
      if (sql === 'BEGIN IMMEDIATE') {
        transactions.set(this, 'write');
        writeStarts++;
      } else if (sql === 'BEGIN') transactions.set(this, 'read');
      else if (sql === 'COMMIT' || sql === 'ROLLBACK') {
        transactions.delete(this);
        if (sql === 'COMMIT' && write) {
          writeCommits++;
          if (targetCommit) {
            // The target receipt and its domain effect really committed. The
            // original budget expires now, without altering SQLite's response.
            domainCommits++;
            remaining = 0;
          } else admissionCommits++;
        }
      }
      return result;
    };

    confirmed = writer.createTask(input, context);
    assert.equal(remaining, 0);
    assert.equal(confirmed.requestId, context.requestId);
    assert.equal(confirmed.eventSeq, 1);
    assert.equal(confirmed.revision, 1);
    assert.equal(policyCalls, 1);
    assert.deepEqual(expiredReceiptReads, [], 'Known COMMIT success needs no exhausted-budget reconciliation.');

    // The SAME open handle and SAME exhausted context may observe its exact
    // known receipt once without waiting; it cannot admit a new effect.
    assert.deepEqual(writer.createTask(input, context), confirmed);
    assert.deepEqual(expiredReceiptReads, [encodeSqlString(context.requestId)], 'Exact replay observes its receipt once.');
    assert.throws(() => writer.createTask(taskInput('refused-budget-task'), {
      actor: ACTOR, requestId: 'refused-budget-create',
    }), deadline);
    assert.equal(policyCalls, 1, 'Replay and a refused new request must not repeat policy.');
    assert.equal(writeStarts, 2, 'Both registration and domain writers are observed.');
    assert.equal(writeCommits, 2);
    assert.deepEqual({ domainStarts, domainCommits, admissionCommits },
      { domainStarts: 1, domainCommits: 1, admissionCommits: 1 });
    assert.equal(expiredReceiptReads.filter(id => id === encodeSqlString(context.requestId)).length, 1);
    assert.ok(expiredReceiptReads.filter(id => id === encodeSqlString('refused-budget-create')).length <= 1);
  } finally {
    DatabaseSync.prototype.exec = originalExec;
    DatabaseSync.prototype.prepare = originalPrepare;
  }

  const reader = f.open({ initialize: false, deadlineMs: 2000 });
  assert.equal(confirmed.target.id, input.id);
  const committed = committedTask(reader, confirmed);
  assert.equal(committed.title, input.title);
  assert.equal(committed.assignment, null);
  const receipt = reader.getRequest(context.requestId);
  assert.deepEqual(receipt.result, confirmed);
  assert.equal(receipt.requestId, context.requestId);
  const events = reader.events().items;
  assert.equal(events.length, 1);
  assert.equal(events[0].details.requestId, context.requestId);
  assert.equal(reader.getRequest('refused-budget-create'), null);
  assert.throws(() => reader.getTask('refused-budget-task'), error => error?.code === 'TASK_NOT_FOUND');
});
