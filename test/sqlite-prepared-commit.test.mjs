import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { encodeSqlString } from '../src/sqlite-utf8-strings.mjs';
import { TASK_METADATA_LIMIT_BYTES } from '../src/sqlite-task-records.mjs';

const PROJECT = 'prepared-commit-fixture';
const FIXTURE_AT = '2026-12-10T21:00:00.000Z';
const ACTOR = { sessionUuid: '9093a2ea-1d1f-4149-82ff-43ccd3fbdd27', name: 'Prepared commit fixture', role: null };

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(FIXTURE_AT) });
  const directory = mkdtempSync(join(tmpdir(), 'shift-prepared-commit-'));
  const options = { dbPath: join(directory, 'coordination.sqlite'), projectId: PROJECT };
  const cleanup = [];
  function client(extra = {}) {
    const value = createSqliteClient({ ...options, ...extra });
    cleanup.push(() => value.close());
    return value;
  }
  function store(extra = {}) {
    const value = openStore({ ...options, ...extra });
    cleanup.push(() => value.close());
    return value;
  }
  function raw() {
    const db = new DatabaseSync(options.dbPath);
    cleanup.push(() => db.close());
    return db;
  }
  t.after(() => {
    const failures = [];
    for (const close of cleanup.reverse()) {
      try { close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Owned prepared-commit connections did not close.');
    rmSync(directory, { recursive: true, force: true });
  });
  const initialized = client();
  initialized.call('init');
  return { options, client, store, raw, initialized };
}

// Observe original native calls once; retain every actual transaction and SQL call.
function observePreparation(taskId, requestId) {
  const originalExec = DatabaseSync.prototype.exec;
  const originalPrepare = DatabaseSync.prototype.prepare;
  const originalStringify = JSON.stringify;
  const ids = new WeakMap(), active = new Map(), transactions = [], prepared = [], outsideCalls = [], wrapped = [];
  let nextId = 1, primaryConnection = null, execCalls = 0, prepareCalls = 0;
  const connectionId = db => {
    if (!ids.has(db)) ids.set(db, nextId++);
    return ids.get(db);
  };
  const normalize = sql => sql.trim().replace(/\s+/g, ' ').replace(/;$/, '');
  const observeCall = (db, method, sql, params, invoke) => {
    const transaction = active.get(db);
    const observation = { method, sql: normalize(sql), completed: false };
    {
      if (observation.sql === 'SELECT value FROM meta WHERE key=?' ||
          observation.sql.startsWith('INSERT INTO meta(key,value) VALUES (?,?)')) observation.key = params[0];
      if (observation.sql === 'UPDATE meta SET value=? WHERE key=?') observation.key = params[1];
      if (transaction) transaction.calls.push(observation);
      else { observation.connection = connectionId(db); outsideCalls.push(observation); }
    }
    const result = invoke();
    observation.completed = true;
    if (method === 'get' && sql === 'SELECT request_id,digest,expires_ms,json FROM receipts WHERE request_id=?' &&
        params[0] === encodeSqlString(requestId) && primaryConnection === null) {
      primaryConnection = connectionId(db);
    }
    return result;
  };
  DatabaseSync.prototype.exec = function (sql, ...args) {
    const result = observeCall(this, 'exec', sql, [], () => Reflect.apply(originalExec, this, [sql, ...args]));
    execCalls++;
    if (sql === 'BEGIN' || sql === 'BEGIN IMMEDIATE') {
      const record = { connection: connectionId(this), mode: sql === 'BEGIN' ? 'read' : 'write',
        domainStarts: 0, end: null, calls: [] };
      active.set(this, record);
      transactions.push(record);
    } else if (sql.startsWith('SAVEPOINT shift_writer_domain_')) {
      const record = active.get(this);
      assert.ok(record?.mode === 'write', 'A real domain savepoint belongs to its observed acquired writer.');
      record.domainStarts++;
    } else if (sql === 'COMMIT' || sql === 'ROLLBACK') {
      const record = active.get(this);
      if (record) { record.end = sql; active.delete(this); }
    }
    return result;
  };
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    const statement = Reflect.apply(originalPrepare, this, [sql, ...args]);
    prepareCalls++;
    for (const method of ['get', 'all', 'run']) {
      const original = statement[method], db = this;
      wrapped.push({ statement, method, original });
      statement[method] = function (...params) {
        return observeCall(db, method, sql, params, () => Reflect.apply(original, this, params));
      };
    }
    return statement;
  };
  JSON.stringify = function (value, ...args) {
    const json = Reflect.apply(originalStringify, this, [value, ...args]);
    let kind = null;
    if (value?.id === taskId && value.comments === null && value.runHistory === null) kind = 'core';
    else if (value?.target?.kind === 'task' && value.target.id === taskId &&
        value.requestId === requestId && typeof value.digest === 'string' &&
        Number.isSafeInteger(value.eventSeq) && value.eventSeq !== Number.MAX_SAFE_INTEGER) kind = 'result';
    if (kind) prepared.push({
      kind, json, eventSeq: kind === 'result' ? value.eventSeq : null,
      writers: [...active.values()].filter(record => record.mode === 'write').map(record => record.connection),
    });
    return json;
  };
  let restored = false;
  return {
    prepared, transactions, outsideCalls,
    get primaryConnection() { return primaryConnection; },
    get execCalls() { return execCalls; },
    get prepareCalls() { return prepareCalls; },
    restore() {
      if (restored) return;
      DatabaseSync.prototype.exec = originalExec;
      DatabaseSync.prototype.prepare = originalPrepare;
      JSON.stringify = originalStringify;
      for (const { statement, method, original } of wrapped) statement[method] = original;
      restored = true;
    },
  };
}

// A key read alone cannot hide a domain writer. Every executed SQL call must
// also be an allowed identity/receipt-maintenance action, with no domain DML.
function maintenancePhase(writer) {
  const keyRead = writer.calls.some(call => call.completed && call.method === 'get' &&
    call.sql === 'SELECT value FROM meta WHERE key=?' && call.key === 'receiptMaintenance');
  if (!keyRead) return null;
  assert.equal(writer.domainStarts, 0, 'Maintenance cannot own a domain savepoint.');
  assert.equal(writer.end, 'COMMIT', 'Every observed maintenance writer must finish.');
  const phases = new Set();
  for (const call of writer.calls) {
    assert.equal(call.completed, true, 'The phase classifier only accepts actual completed calls.');
    const { method, sql, key } = call;
    if (method === 'exec' && (sql === 'COMMIT' || /^PRAGMA busy_timeout = \d+$/.test(sql))) continue;
    if (method === 'get' && sql === "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='meta'") continue;
    if (method === 'get' && sql === 'SELECT value FROM meta WHERE key=?' &&
        ['schemaVersion', 'stringCodecVersion', 'projectId', 'receiptMaintenance'].includes(key)) continue;
    if (method === 'get' && sql === 'PRAGMA auto_vacuum') continue;
    if (method === 'run' && sql ===
        'INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value' &&
        key === 'receiptMaintenance') { phases.add('claim'); continue; }
    if (method === 'run' && sql === 'UPDATE meta SET value=? WHERE key=?' &&
        key === 'receiptMaintenance') { phases.add('release'); continue; }
    if (method === 'run' && sql === 'DELETE FROM receipts WHERE request_id IN (' +
        'SELECT request_id FROM receipts WHERE expires_ms<=? ORDER BY expires_ms,request_id LIMIT ?)') {
      phases.add('delete'); continue;
    }
    if (method === 'get' && sql === 'SELECT 1 AS found FROM receipts WHERE expires_ms<=? LIMIT 1') continue;
    if ((method === 'get' && sql === 'PRAGMA freelist_count') ||
        (method === 'exec' && /^PRAGMA incremental_vacuum\(\d+\)$/.test(sql))) {
      phases.add('reclaim'); continue;
    }
    assert.fail('Unexpected SQL in claimed maintenance; domain work must never be filtered: ' + method + ' ' + sql);
  }
  assert.ok(phases.size <= 1, 'Deletion/reclamation and owner changes use separate actual writers.');
  return [...phases][0] ?? 'claim'; // A not-due claim only reads its actual owner row.
}

function assertPlannedWriterPhases(writers, primary, expectedConnections) {
  const maintenance = [], normal = [];
  for (const writer of writers) {
    const phase = maintenancePhase(writer);
    if (phase === null) normal.push(writer);
    else {
      writer.maintenancePhase = phase;
      maintenance.push({ connection: writer.connection, phase, writer });
    }
  }
  const connections = [...new Set(normal.map(record => record.connection))];
  assert.equal(connections.length, expectedConnections);
  assert.ok(connections.includes(primary));
  assert.equal(normal.length, 2 * expectedConnections,
    'Each planned Store operation still has exactly one registration and one domain writer.');
  for (const connection of connections) {
    assert.deepEqual(normal.filter(record => record.connection === connection)
      .map(({ connection, mode, domainStarts, end }) => ({ connection, mode, domainStarts, end })), [
      { connection, mode: 'write', domainStarts: 0, end: 'COMMIT' },
      { connection, mode: 'write', domainStarts: 1, end: 'COMMIT' },
    ], 'All original registration/domain writer and real savepoint/COMMIT checks remain.');
  }
  for (const connection of new Set(maintenance.map(record => record.connection))) {
    assert.ok(connections.includes(connection), 'No unaccounted maintenance-only connection may enter the trace.');
    const phases = maintenance.filter(record => record.connection === connection).map(record => record.phase);
    assert.ok(JSON.stringify(phases) === JSON.stringify(['claim']) ||
      JSON.stringify(phases) === JSON.stringify(['claim', 'delete', 'reclaim', 'release']),
    'Fixed-clock maintenance is one explicit claim-only observation or one completed activity pass: ' + JSON.stringify(phases));
  }
  assert.equal(writers.length, normal.length + maintenance.length, 'Every native writer remains accounted for.');
}

function command(snapshot, { taskId = 'direct-task', requestId = 'direct-request' } = {}) {
  const at = '2026-12-10T21:00:00.000Z';
  const task = {
    id: taskId, projectId: PROJECT, revision: 1, state: 'open', priority: 2,
    title: 'Prepared direct commit', acceptance: { type: 'manual', description: 'Keep the original result.' },
    source: 'fixture://prepared-commit', role: null, resource: null, dependencies: [],
    assignmentGeneration: 0, assignment: null, comments: [], run: null, runHistory: [],
    lastConfirmed: null, lastVerified: null, evidence: null, authorAcceptance: null,
    blocker: null, nextAction: '', createdAt: at, updatedAt: at,
  };
  const requestCanonical = canonicalJSON({
    projectId: PROJECT, operation: 'create', targetId: null, actor: ACTOR,
    expectedRevision: null, assignmentId: null, input: { id: task.id, title: task.title },
  });
  const seq = snapshot.ledger.seq + 1;
  return {
    expectedLedger: snapshot.ledger,
    target: { id: task.id, expectedNativeRevision: null, task },
    readGuards: [], resourceChanges: [],
    event: { seq, id: 'prepared-fixture-event', projectId: PROJECT, taskId: task.id,
      action: 'create', at, actor: ACTOR, beforeRevision: 0, afterRevision: 1, details: { requestId } },
    receipt: { requestId, digest: createHash('sha256').update(requestCanonical).digest('hex'),
      operation: 'create', at, requestCanonical, result: { task, eventSeq: seq, requestId } },
  };
}

function assertStoredShort(db, { requestId, taskId, operation, request, at, revision, eventSeq, result }) {
  const digest = createHash('sha256').update(canonicalJSON(request)).digest('hex');
  const expected = {
    requestId, digest, operation, actorId: ACTOR.sessionUuid, projectId: PROJECT,
    target: { kind: 'task', id: taskId }, at,
    expiresAt: new Date(Date.parse(at) + 86400000).toISOString(), revision, eventSeq, result,
  };
  const row = db.prepare('SELECT * FROM receipts WHERE request_id=?').get(encodeSqlString(requestId));
  assert.deepEqual({ ...row }, {
    request_id: requestId, digest, expires_ms: Date.parse(expected.expiresAt), json: JSON.stringify(expected),
  }, 'Persist only the exact short receipt and its index columns.');
  const event = db.prepare('SELECT request_id,digest,operation,actor_id,at,seq,json FROM events WHERE request_id=?')
    .get(encodeSqlString(requestId));
  const { json, ...fingerprint } = event;
  assert.deepEqual(fingerprint, {
    request_id: requestId, digest, operation, actor_id: ACTOR.sessionUuid, at, seq: eventSeq,
  }, 'The permanent event retains the original request digest after receipt expiry.');
  const originalEvent = JSON.parse(json);
  assert.equal(originalEvent.seq, eventSeq);
  assert.equal(originalEvent.details.requestId, requestId);
  assert.equal(originalEvent.projectId, PROJECT);
  assert.equal(originalEvent.taskId, taskId);
  assert.equal(originalEvent.afterRevision, revision);
  assert.equal(originalEvent.at, at);
  assert.deepEqual(originalEvent.actor, ACTOR);
  assert.ok(Buffer.byteLength(row.json, 'utf8') <= 2048);
  return { row, expected };
}

test('SQLite prepares the initial task and exact receipt bytes before acquiring its writer', t => {
  const f = fixture(t), store = f.store();
  const taskId = 'initial-task', requestId = 'initial-request';
  const observed = observePreparation(taskId, requestId);
  let outcome;
  try {
    outcome = store.createTask({ id: taskId, title: 'Prepare before writer', acceptance: 'Keep exact serialized bytes.' },
      { requestId, actor: ACTOR }, { includeOutcome: true });
  } finally { observed.restore(); }
  const cores = observed.prepared.filter(record => record.kind === 'core');
  const results = observed.prepared.filter(record => record.kind === 'result');
  assert.equal(cores.length, 1);
  assert.ok(results.length >= 1);
  assert.deepEqual(cores[0].writers, [], 'Physical task preparation must precede the initial acquired writer.');
  assert.deepEqual(results[0].writers, [], 'Receipt serialization must precede the initial acquired writer.');
  const writers = observed.transactions.filter(record => record.mode === 'write');
  assertPlannedWriterPhases(writers, observed.primaryConnection, 1);
  const db = f.raw();
  assert.equal(db.prepare('SELECT json FROM tasks WHERE id=?').get(encodeSqlString(taskId)).json, cores[0].json);
  const expectedRequest = { projectId: PROJECT, operation: 'create', targetId: null, actor: ACTOR,
    expectedRevision: null, assignmentId: null,
    input: { id: taskId, title: 'Prepare before writer', acceptance: 'Keep exact serialized bytes.' } };
  const saved = assertStoredShort(db, {
    requestId, taskId, operation: 'create', request: expectedRequest, at: FIXTURE_AT,
    revision: 1, eventSeq: 1, result: { state: 'open' },
  });
  assert.equal(saved.row.json, results[0].json);
  assert.deepEqual(outcome.result, saved.expected);
  assert.equal(outcome.replayed, false);
  const selected = store.getTask(taskId);
  assert.deepEqual({ ...selected, comments: null, runHistory: null }, JSON.parse(cores[0].json));
  assert.deepEqual(selected.comments, []);
  assert.deepEqual(selected.runHistory, []);
  assert.deepEqual(store.events().items.map(event => [event.seq, event.details.requestId]), [[1, requestId]]);
});

test('SQLite prepares a disjoint task once before its writer and binds the committed receipt sequence', t => {
  const f = fixture(t), peer = f.store();
  const taskId = 'primary-task', requestId = 'primary-request', peerRequestId = 'peer-request';
  const input = { id: taskId, title: 'One prepared task', acceptance: 'Bind the actual sequence without preparing again.' };
  let hookCalls = 0, peerResult;
  const store = f.store({
    authorize(observation) {
      hookCalls += 1;
      assert.equal(hookCalls, 1);
      assert.equal(observation.action, 'create');
      assert.deepEqual(observation.input, input);
      peerResult = peer.createTask({ id: 'peer-task', title: 'Unrelated ledger advance', acceptance: 'Retain peer effect.' },
        { requestId: peerRequestId, actor: ACTOR });
      return true;
    },
  });
  const observed = observePreparation(taskId, requestId);
  let outcome;
  try {
    outcome = store.createTask(input, { requestId, actor: ACTOR }, { includeOutcome: true });
  } finally { observed.restore(); }
  const primary = observed.primaryConnection;
  assert.notEqual(primary, null);
  const cores = observed.prepared.filter(record => record.kind === 'core');
  const results = observed.prepared.filter(record => record.kind === 'result');
  assert.equal(cores.length, 1, 'A disjoint peer write must not trigger another task preparation.');
  assert.deepEqual(cores[0].writers, [], 'Task serialization remains outside the writer.');
  const initialResult = results.find(record => record.eventSeq === 1);
  assert.ok(initialResult);
  assert.deepEqual(initialResult.writers, [], 'The initial short receipt is serialized before the writer.');
  const writers = observed.transactions.filter(record => record.mode === 'write');
  assertPlannedWriterPhases(writers, primary, 2);
  assert.equal(hookCalls, 1);
  assert.equal(peerResult.eventSeq, 1);
  assert.equal(outcome.replayed, false);
  assert.equal(outcome.result.eventSeq, 2);
  const db = f.raw();
  assert.equal(db.prepare('SELECT json FROM tasks WHERE id=?').get(encodeSqlString(taskId)).json, cores[0].json);
  const expectedRequest = { projectId: PROJECT, operation: 'create', targetId: null, actor: ACTOR,
    expectedRevision: null, assignmentId: null, input };
  const saved = assertStoredShort(db, {
    requestId, taskId, operation: 'create', request: expectedRequest, at: FIXTURE_AT,
    revision: 1, eventSeq: 2, result: { state: 'open' },
  });
  // Bind only the top-level short receipt sequence; never serialize a task snapshot here.
  assert.equal(saved.row.json, JSON.stringify(outcome.result));
  assert.deepEqual(JSON.parse(saved.row.json), { ...JSON.parse(initialResult.json), eventSeq: 2 });
  assert.deepEqual(store.events().items.map(event => [event.seq, event.taskId, event.details.requestId]),
    [[1, 'peer-task', peerRequestId], [2, taskId, requestId]]);
  const receipt = store.getRequest(requestId), events = store.events();
  const replay = store.createTask(input, { requestId, actor: ACTOR }, { includeOutcome: true });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, outcome.result);
  assert.deepEqual(store.getRequest(requestId), receipt);
  assert.deepEqual(store.events(), events);
  assert.equal(hookCalls, 1);
  t.diagnostic('PREPARED_COMMIT_DISJOINT ' + JSON.stringify({
    taskPreparations: cores.map(({ writers }) => ({ writers })),
    initialSequence: JSON.parse(initialResult.json).eventSeq,
    committedSequence: outcome.result.eventSeq, transactions: writers, outsideCalls: observed.outsideCalls,
  }));
});

test('SQLite prepares a guarded role replan inside the same retained writer with one trusted hook', t => {
  const f = fixture(t), options = {
    now: () => 2000000000000, leaseMs: 60000,
    rolePolicies: { reviewer: { capacity: 1 } },
  };
  const peer = f.store(options);
  const taskId = 'guarded-primary', requestId = 'guarded-claim', peerRequestId = 'guarded-peer';
  peer.createTask({
    id: taskId, title: 'Guarded role preparation', role: 'reviewer',
    acceptance: 'Keep internal collection protection.',
  }, { requestId: 'guarded-seed', actor: ACTOR });
  const task = peer.getTask(taskId); // Fresh original observation for this new claim, never replay reconstruction.
  const context = { requestId, actor: ACTOR, expectedRevision: task.revision,
    assignmentId: null, assignmentGeneration: task.assignmentGeneration };
  let hookCalls = 0, peerResult;
  const store = f.store({
    ...options,
    authorize(observation) {
      hookCalls++;
      assert.equal(hookCalls, 1, 'The cached role replan must not call this hook twice.');
      assert.equal(observation.action, 'claim');
      peerResult = peer.createTask({
        id: 'guarded-peer-task', title: 'Peer outside guarded role', acceptance: 'Keep the peer event.',
      }, { requestId: peerRequestId, actor: ACTOR });
      return true;
    },
  });
  const observed = observePreparation(taskId, requestId);
  let outcome;
  try {
    outcome = store.claimTask(taskId, {}, context, { includeOutcome: true });
  } finally { observed.restore(); }
  const primary = observed.primaryConnection;
  assert.notEqual(primary, null);
  const cores = observed.prepared.filter(record => record.kind === 'core');
  const results = observed.prepared.filter(record => record.kind === 'result');
  assert.equal(cores.length, 2, 'A guarded role observation must really rebuild its stale task plan.');
  assert.deepEqual(cores.map(record => record.writers), [[], [primary]]);
  const initialResult = results.find(record => record.eventSeq === 2);
  const refreshedResult = results.find(record => record.eventSeq === 3);
  assert.ok(initialResult && refreshedResult);
  assert.deepEqual([initialResult, refreshedResult].map(record => [record.eventSeq, record.writers]),
    [[2, []], [3, [primary]]]);
  const writers = observed.transactions.filter(record => record.mode === 'write');
  assertPlannedWriterPhases(writers, primary, 2);
  assert.equal(hookCalls, 1);
  assert.equal(peerResult.eventSeq, 2);
  assert.equal(outcome.result.eventSeq, 3);
  assert.equal(outcome.replayed, false);
  const db = f.raw();
  assert.equal(db.prepare('SELECT json FROM tasks WHERE id=?').get(encodeSqlString(taskId)).json, cores[1].json);
  const planned = JSON.parse(cores[1].json);
  assert.equal(planned.state, 'in_progress');
  assert.equal(planned.assignment.generation, task.assignmentGeneration + 1);
  assert.equal(planned.assignment.holder.sessionUuid, ACTOR.sessionUuid);
  const expectedRequest = { projectId: PROJECT, operation: 'claim', targetId: taskId, actor: ACTOR,
    expectedRevision: task.revision, assignmentId: null,
    assignmentGeneration: task.assignmentGeneration, input: {} };
  const saved = assertStoredShort(db, {
    requestId, taskId, operation: 'claim', request: expectedRequest,
    at: new Date(options.now()).toISOString(), revision: task.revision + 1, eventSeq: 3,
    result: {
      state: 'in_progress', assignmentId: planned.assignment.id,
      assignmentGeneration: task.assignmentGeneration + 1,
      ...(Object.hasOwn(planned.assignment, 'renewalNumber') ? { renewalNumber: planned.assignment.renewalNumber } : {}),
      expiresAt: new Date(options.now() + options.leaseMs).toISOString(),
    },
  });
  assert.equal(saved.row.json, refreshedResult.json);
  assert.deepEqual(outcome.result, saved.expected);
  const receipt = store.getRequest(requestId), events = store.events({ limit: 1000 }).items;
  const replay = store.claimTask(taskId, {}, context, { includeOutcome: true });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, outcome.result);
  assert.deepEqual(store.getRequest(requestId), receipt);
  assert.deepEqual(store.events({ limit: 1000 }).items, events);
  assert.equal(hookCalls, 1);
});

test('SQLite prepared historical replay still precedes the unused metadata size refusal', t => {
  const f = fixture(t), client = f.initialized;
  const input = command(client.call('snapshot'));
  const original = client.call('commit', input);
  const before = client.call('export');
  const oversized = { ...input, target: { ...input.target,
    task: { ...input.target.task, title: 'x'.repeat(TASK_METADATA_LIMIT_BYTES + 1) } } };
  const observed = observePreparation(input.target.id, input.receipt.requestId);
  let replay;
  try {
    const invoke = client.prepareCommit(oversized);
    assert.equal(typeof invoke, 'function', 'Only this unused metadata refusal is deferred until receipt lookup.');
    assert.equal(observed.execCalls, 0, 'Preparing an already known intent does not acquire storage.');
    assert.equal(observed.prepareCalls, 0);
    replay = invoke();
  } finally { observed.restore(); }
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, original.result);
  assert.deepEqual(replay.receipt, original.receipt);
  assert.deepEqual(client.call('export'), before);
  assert.equal(observed.transactions.filter(record => record.mode === 'write').length, 1);
  assert.ok(observed.transactions.every(record => record.domainStarts === 0),
    'The direct-client primitive does not acquire a planned Store domain.');
  assert.ok(observed.transactions.every(record => record.end === 'COMMIT'));
});

test('SQLite prepared invocation retains its exhausted original context without acquiring a writer', t => {
  const f = fixture(t), client = f.initialized;
  const input = command(client.call('snapshot'), { taskId: 'expired-task', requestId: 'expired-request' });
  let remaining = 10000;
  const operationContext = { remainingMs() { return remaining; } };
  const observed = observePreparation(input.target.id, input.receipt.requestId);
  try {
    const invoke = client.prepareCommit(input, { operationContext });
    assert.equal(typeof invoke, 'function');
    assert.equal(observed.execCalls, 0);
    assert.equal(observed.prepareCalls, 0);
    remaining = 0;
    assert.throws(invoke, error => error?.code === 'RUN_DEADLINE_EXCEEDED');
    assert.equal(observed.execCalls, 0, 'Expiry must refuse before any BEGIN or other SQLite execution.');
    assert.equal(observed.prepareCalls, 0);
    assert.deepEqual(observed.transactions, []);
  } finally { observed.restore(); }
  const independent = f.client({ readOnly: true });
  assert.equal(independent.call('getTask', { taskId: input.target.id }).task, null);
  assert.equal(independent.call('getRequest', { requestId: input.receipt.requestId }).receipt, null);
  assert.equal(independent.call('snapshot').ledger.seq, 0);
  assert.deepEqual(independent.call('events').events, []);
  assert.equal(remaining, 0);
});
