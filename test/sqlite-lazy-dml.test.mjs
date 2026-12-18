import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { canonicalJSON } from '../src/store.mjs';
import { encodeSqlString, decodeSqlString } from '../src/sqlite-utf8-strings.mjs';

const PROJECT = 'lazy-dml-fixture';
const AT = '2026-12-10T22:00:00.000Z';
const ACTOR = { sessionUuid: '9093a2ea-1d1f-4149-82ff-43ccd3fbdd27', name: 'Lazy DML fixture', role: null };
const SIDE_TABLES = ['task_comments', 'task_run_history', 'task_run_membership', 'task_dependencies'];
const clone = value => JSON.parse(JSON.stringify(value));

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-lazy-dml-'));
  const options = { dbPath: join(directory, 'coordination.sqlite'), projectId: PROJECT,
    now: () => Date.parse(AT) };
  const closers = [];
  function newClient() {
    const client = createSqliteClient(options);
    closers.push(() => client.close());
    return client;
  }
  const client = newClient();
  t.after(() => {
    const errors = [];
    for (const close of closers.reverse()) {
      try { close(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Owned lazy-DML fixture connections did not close.');
    rmSync(directory, { recursive: true, force: true });
  });
  client.call('init');
  return {
    client, newClient,
    raw() {
      const db = new DatabaseSync(options.dbPath, { readOnly: true });
      closers.push(() => db.close());
      return db;
    },
  };
}

function task(extra = {}) {
  return {
    id: 'task', projectId: PROJECT, revision: 1, state: 'open', title: 'Lazy statement preparation',
    priority: 2, role: null, resource: null, dependencies: [], assignment: null, assignmentGeneration: 0,
    acceptance: { criterion: 'Keep exact durable data.', requiresAuthorAcceptance: false },
    comments: [], run: null, runHistory: [], nextAction: '', blocker: null,
    createdAt: AT, updatedAt: AT, ...extra,
  };
}

function inputFor(client, next) {
  const view = client.call('snapshot'), old = view.tasks.find(entry => entry.task.id === next.id);
  const value = clone(next), seq = view.ledger.seq + 1, requestId = 'lazy-request-' + seq;
  value.revision = old ? old.task.revision + 1 : 1;
  const operation = old ? 'fixture_update' : 'create';
  const requestCanonical = canonicalJSON({ projectId: PROJECT, operation,
    targetId: old ? value.id : null, actor: ACTOR, task: value });
  return {
    expectedLedger: view.ledger,
    target: { id: value.id, expectedNativeRevision: old?.nativeRevision ?? null, task: value },
    readGuards: [], resourceChanges: [],
    event: { seq, id: 'lazy-event-' + seq, projectId: PROJECT, taskId: value.id,
      action: operation, at: AT, actor: ACTOR, beforeRevision: old?.task.revision ?? 0,
      afterRevision: value.revision, details: { requestId } },
    receipt: { requestId, operation, at: AT, requestCanonical,
      digest: createHash('sha256').update(requestCanonical).digest('hex'),
      result: { task: value, eventSeq: seq, requestId } },
  };
}

// Observe real statement construction/execution. The optional fault control
// changes only the trusted fixture budget after the original prepare returned.
function observe(afterPrepare = () => {}) {
  const prepare = DatabaseSync.prototype.prepare, exec = DatabaseSync.prototype.exec;
  const prepared = [], runs = [], reads = [], ends = [];
  let parentWrites = 0, restored = false;
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    const statement = Reflect.apply(prepare, this, [sql, ...args]);
    const normalized = String(sql).trim().replace(/\s+/g, ' ');
    const side = /^(INSERT INTO|DELETE FROM) (task_comments|task_run_history|task_run_membership|task_dependencies)\b/.exec(normalized);
    const info = side ? { table: side[2], kind: side[1] === 'INSERT INTO' ? 'put' : 'delete' } : null;
    if (info) prepared.push(info);
    if (info || /^INSERT INTO tasks\b/.test(normalized)) {
      const run = statement.run;
      statement.run = function (...params) {
        const result = Reflect.apply(run, this, params);
        if (info) runs.push(info); else parentWrites += 1;
        return result;
      };
    }
    const selected = /^SELECT\b.* FROM (task_comments|task_run_history|task_run_membership|task_dependencies) WHERE task_id=\?/.exec(normalized);
    if (selected) {
      const all = statement.all;
      statement.all = function (...params) {
        const result = Reflect.apply(all, this, params);
        reads.push(selected[1]);
        return result;
      };
    }
    if (info) afterPrepare(info);
    return statement;
  };
  DatabaseSync.prototype.exec = function (sql, ...args) {
    const result = Reflect.apply(exec, this, [sql, ...args]);
    if (sql === 'COMMIT' || sql === 'ROLLBACK') ends.push(sql);
    return result;
  };
  return {
    prepared, runs, reads, ends,
    get parentWrites() { return parentWrites; },
    restore() {
      if (restored) return;
      DatabaseSync.prototype.prepare = prepare;
      DatabaseSync.prototype.exec = exec;
      restored = true;
    },
  };
}

// Derive the compact oracle only from this original prepared intent.
function shortResult(input) {
  return {
    requestId: input.receipt.requestId, digest: input.receipt.digest,
    operation: input.receipt.operation, actorId: ACTOR.sessionUuid, projectId: PROJECT,
    target: { kind: 'task', id: input.target.id }, at: AT,
    expiresAt: '2026-12-11T22:00:00.000Z', revision: input.target.task.revision,
    eventSeq: input.event.seq, result: { state: input.target.task.state },
  };
}

function observedCommit(client, input, observer) {
  const inputBefore = JSON.stringify(input);
  const start = {
    prepared: observer.prepared.length, runs: observer.runs.length,
    reads: observer.reads.length, ends: observer.ends.length,
    parentWrites: observer.parentWrites,
  };
  const outcome = client.call('commit', input);
  const observed = {
    prepared: observer.prepared.slice(start.prepared), runs: observer.runs.slice(start.runs),
    reads: observer.reads.slice(start.reads), ends: observer.ends.slice(start.ends),
    parentWrites: observer.parentWrites - start.parentWrites,
  };
  assert.equal(observed.parentWrites, 1);
  assert.deepEqual(observed.reads.slice().sort(), SIDE_TABLES.slice().sort(), 'Keep all four prior-state reads.');
  assert.deepEqual(observed.ends, ['COMMIT']);
  assert.deepEqual(outcome.result, shortResult(input));
  assert.equal(JSON.stringify(input), inputBefore, 'The original prepared intent and digest remain unchanged.');
  assert.equal(outcome.replayed, false);
  const receipt = client.call('getRequest', { requestId: input.receipt.requestId }).receipt;
  assert.deepEqual(receipt.result, outcome.result);
  assert.equal(receipt.digest, input.receipt.digest);
  const storedTask = client.call('getTask', { taskId: input.target.id }).task;
  assert.deepEqual(storedTask, input.target.task, 'Full task and detached history remain in task storage.');
  const exported = client.call('export');
  assert.equal(exported.format, 'shift.sqlite-export.v5');
  assert.deepEqual(exported.receipts.find(row => row.requestId === input.receipt.requestId), shortResult(input));
  assert.deepEqual(exported.requestEvents.at(-1), {
    requestId: input.receipt.requestId, digest: createHash('sha256').update(input.receipt.requestCanonical).digest('hex'),
    operation: input.receipt.operation, actorId: ACTOR.sessionUuid, at: AT, eventSeq: input.event.seq,
  }, 'Permanent event evidence keeps the original fingerprint without a durable request body.');
  assert.deepEqual(exported.events.at(-1), input.event);
  return { observed, outcome, task: storedTask };
}

function physical(db) {
  return Object.fromEntries(['tasks', 'meta', 'receipts', 'events', 'task_meta', ...SIDE_TABLES]
    .map(table => [table, db.prepare('SELECT rowid,* FROM ' + table + ' ORDER BY rowid').all()]));
}

test('SQLite lazy DML avoids unused statements and reuses appended child statements on its connection', t => {
  const f = fixture(t), observer = observe();
  try {
    f.client.call('commit', inputFor(f.client, task()));
    let current = f.client.call('getTask', { taskId: 'task' }).task;
    const unchanged = observedCommit(f.client, inputFor(f.client, { ...current, title: 'Metadata-only change' }), observer);
    assert.deepEqual(unchanged.observed.prepared, []);
    assert.deepEqual(unchanged.observed.runs, []);
    current = unchanged.task;
    for (const [index, id] of ['comment-one', 'comment-two'].entries()) {
      const next = { ...current, comments: [...current.comments, { id, text: id, createdAt: AT }] };
      const appended = observedCommit(f.client, inputFor(f.client, next), observer);
      assert.deepEqual(appended.observed.prepared, index === 0 ? [{ table: 'task_comments', kind: 'put' }] : []);
      assert.deepEqual(appended.observed.runs, [{ table: 'task_comments', kind: 'put' }]);
      current = appended.task;
    }
    assert.equal(f.client.call('events').events.length, 4);
    t.diagnostic('LAZY_DML ' + JSON.stringify({ unchangedPrepares: 0, firstAppendPrepares: 1,
      laterAppendPrepares: 0, priorStateReadsPerWrite: 4 }));
  } finally { observer.restore(); }
});

test('SQLite lazy DML retains real history changes, deletion, run membership and dependency maintenance', t => {
  const f = fixture(t), observer = observe();
  try {
    const seed = task({
      comments: [{ id: 'c1', text: 'old', createdAt: AT }, { id: 'c2', text: 'remove', createdAt: AT }],
      runHistory: [{ runId: 'old-run', archivedAt: AT }, { runId: 'shared-run', archivedAt: AT }],
      run: { runId: 'shared-run', state: 'running' }, dependencies: ['dep-a', 'dep-b'],
    });
    f.client.call('commit', inputFor(f.client, seed));
    const changed = { ...seed,
      comments: [{ id: 'c1', text: 'changed', createdAt: AT }],
      runHistory: [{ runId: 'new-run', archivedAt: AT }],
      run: { runId: 'new-run', state: 'running' }, dependencies: ['dep-b', 'dep-c'],
    };
    const updated = observedCommit(f.client, inputFor(f.client, changed), observer);
    assert.equal(updated.observed.prepared.length, 6);
    for (const table of SIDE_TABLES) {
      const expected = ['task_comments', 'task_run_history'].includes(table) ? ['delete'] : ['put', 'delete'];
      assert.deepEqual(updated.observed.prepared.filter(row => row.table === table).map(row => row.kind), expected);
    }
    const db = f.raw(), key = encodeSqlString('task');
    assert.deepEqual(db.prepare('SELECT json FROM task_comments WHERE task_id=? ORDER BY ordinal').all(key).map(row => JSON.parse(row.json)), changed.comments);
    assert.deepEqual(db.prepare('SELECT json FROM task_run_history WHERE task_id=? ORDER BY ordinal').all(key).map(row => JSON.parse(row.json)), changed.runHistory);
    assert.deepEqual(db.prepare('SELECT run_id,current_member,history_member FROM task_run_membership WHERE task_id=? ORDER BY run_id').all(key)
      .map(row => [decodeSqlString(row.run_id), row.current_member, row.history_member]), [['new-run', 1, 1]]);
    assert.deepEqual(db.prepare('SELECT dependency_id FROM task_dependencies WHERE task_id=? ORDER BY dependency_id').all(key)
      .map(row => decodeSqlString(row.dependency_id)), ['dep-b', 'dep-c']);
    const cleared = observedCommit(f.client, inputFor(f.client, { ...updated.task,
      comments: [], runHistory: [], run: null, dependencies: [],
    }), observer);
    assert.deepEqual(cleared.observed.prepared.map(row => row.kind), ['delete', 'delete']);
    assert.deepEqual(cleared.observed.prepared.map(row => row.table), ['task_run_membership', 'task_dependencies']);
    for (const table of SIDE_TABLES) {
      assert.ok(cleared.observed.runs.some(row => row.table === table && row.kind === 'delete'),
        'Clearing ' + table + ' must execute its actual delete, even when the statement is reused.');
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ' + table + ' WHERE task_id=?').get(key).n, 0);
    }
  } finally { observer.restore(); }
});

test('SQLite lazy DML checks the original budget after each real first prepare and rolls back earlier effects', async t => {
  for (const table of SIDE_TABLES) {
    for (const kind of ['put', 'delete']) {
      await t.test(table + ' ' + kind, t => {
        const f = fixture(t);
        const seed = task({
          comments: [{ id: 'old-comment', text: 'old', createdAt: AT }],
          runHistory: [{ runId: 'old-run', archivedAt: AT }],
          run: { runId: 'old-run', state: 'running' }, dependencies: ['old-dependency'],
        });
        f.client.call('commit', inputFor(f.client, seed));
        const next = kind === 'put' ? { ...seed,
          comments: [{ id: 'new-comment', text: 'new', createdAt: AT }],
          runHistory: [{ runId: 'new-run', archivedAt: AT }],
          run: { runId: 'new-run', state: 'running' }, dependencies: ['new-dependency'],
        } : { ...seed, comments: [], runHistory: [], run: null, dependencies: [] };
        const input = inputFor(f.client, next), before = f.client.call('export'), db = f.raw(), rowsBefore = physical(db);
        // A new connection keeps this specifically a first-native-prepare boundary.
        const client = f.newClient();
        let remaining = 1000, injected = false;
        const operationContext = { remainingMs() { return remaining; } };
        const observed = observe(info => {
          if (!injected && info.table === table && info.kind === kind) {
            injected = true;
            remaining = 0;
          }
        });
        try {
          assert.throws(() => client.call('commit', input, { operationContext }),
            error => error?.code === 'RUN_DEADLINE_EXCEEDED' && error.details?.phase === 'work');
          assert.equal(injected, true, 'The actual target native prepare must have returned.');
          assert.equal(observed.parentWrites, 1, 'A real authoritative task write preceded the controlled expiry.');
          assert.equal(observed.runs.filter(row => row.table === table && row.kind === kind).length, 0,
            'No target DML may run after its preparation exhausted the original budget.');
          assert.deepEqual(observed.ends, ['ROLLBACK']);
        } finally { observed.restore(); }
        assert.deepEqual(f.client.call('export'), before);
        assert.deepEqual(physical(db), rowsBefore);
        assert.equal(f.client.call('getRequest', { requestId: input.receipt.requestId }).receipt, null);
        assert.equal(remaining, 0);
      });
    }
  }
});
