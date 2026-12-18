import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { encodeSqlString, SQL_STRING_CODEC_KEY, SQL_STRING_CODEC_VERSION } from '../src/sqlite-utf8-strings.mjs';
import { encodeSqlString as encodeLegacySqlString, SQL_STRING_CODEC_VERSION as LEGACY_CODEC_VERSION } from '../src/sqlite-strings.mjs';
import { exportLegacySqlite } from '../src/sqlite-legacy-export.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

const PROJECT = 'identity-admission-fixture';
const AT = '2026-12-10T20:00:00.000Z';
const NOW = Date.parse(AT) + 1000;
const hash = value => createHash('sha256').update(value).digest('hex');
const META_SQL = 'SELECT value FROM meta WHERE key=?';
const EXISTS_SQL = "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='meta'";
const RECEIPT_SQL = 'SELECT request_id,digest,expires_ms,json FROM receipts WHERE request_id=?';
const code = value => error => error?.code === value;
const identityKeys = ['exists', 'codec', 'project', 'schema'];
const emptyIdentity = () => Object.fromEntries(identityKeys.map(key => [key, 0]));
const difference = (after, before) => Object.fromEntries(identityKeys.map(key => [key, after[key] - before[key]]));
const once = { exists: 1, codec: 1, project: 1, schema: 1 };

function fixture(t, { initialize = true } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-identity-admission-'));
  const options = { dbPath: join(directory, 'coordination.sqlite'), projectId: PROJECT, now: () => NOW };
  const cleanup = [];
  function open(extra = {}) {
    const client = createSqliteClient({ ...options, ...extra });
    cleanup.push(() => client.close());
    return client;
  }
  function raw(dbPath = options.dbPath) {
    const db = new DatabaseSync(dbPath);
    let closed = false;
    const close = () => { if (!closed) { db.close(); closed = true; } };
    cleanup.push(close);
    return { db, close };
  }
  t.after(() => {
    const failures = [];
    for (const close of cleanup.reverse()) {
      try { close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Owned fixture connections did not close.');
    rmSync(directory, { recursive: true, force: true });
  });
  const client = open();
  if (initialize) client.call('init');
  return { directory, options, client, open, raw };
}

// Count actual identity SELECT results inside real acquired transactions.
// No query is answered by the observer; original SQLite methods execute once.
function observe(t) {
  const originalExec = DatabaseSync.prototype.exec;
  const originalPrepare = DatabaseSync.prototype.prepare;
  const records = [], active = new Map();
  let execCalls = 0, restored = false;
  DatabaseSync.prototype.exec = function (sql, ...args) {
    const result = Reflect.apply(originalExec, this, [sql, ...args]);
    execCalls++;
    if (sql === 'BEGIN' || sql === 'BEGIN IMMEDIATE') {
      assert.equal(active.has(this), false, 'The fixture observes one acquired transaction per connection.');
      const record = { mode: sql === 'BEGIN' ? 'read' : 'write', identity: emptyIdentity(), receiptReads: 0, end: null };
      active.set(this, record);
      records.push(record);
    } else if (sql === 'COMMIT' || sql === 'ROLLBACK') {
      const record = active.get(this);
      if (record) { record.end = sql; active.delete(this); }
    }
    return result;
  };
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    const statement = Reflect.apply(originalPrepare, this, [sql, ...args]);
    if (sql !== EXISTS_SQL && sql !== META_SQL && sql !== RECEIPT_SQL) return statement;
    const connection = this, originalGet = statement.get;
    statement.get = function (...params) {
      const result = Reflect.apply(originalGet, this, params);
      const record = active.get(connection);
      if (record) {
        if (sql === EXISTS_SQL) record.identity.exists++;
        else if (sql === RECEIPT_SQL) record.receiptReads++;
        else {
          const key = params[0] === SQL_STRING_CODEC_KEY ? 'codec'
            : params[0] === 'projectId' ? 'project'
              : params[0] === 'schemaVersion' ? 'schema' : null;
          if (key) record.identity[key]++;
        }
      }
      return result;
    };
    return statement;
  };
  const restore = () => {
    if (restored) return;
    DatabaseSync.prototype.exec = originalExec;
    DatabaseSync.prototype.prepare = originalPrepare;
    restored = true;
  };
  t.after(restore);
  const reset = () => {
    assert.equal(active.size, 0, 'Setup must leave no active transaction.');
    assert.ok(records.every(record => record.end === 'COMMIT' || record.end === 'ROLLBACK'));
    records.length = 0;
    execCalls = 0;
  };
  return { records, reset, restore, get execCalls() { return execCalls; } };
}

function command(snapshot) {
  const requestId = 'identity-admission-create';
  const at = AT;
  const actor = { sessionUuid: '9093a2ea-1d1f-4149-82ff-43ccd3fbdd27', name: 'Identity admission fixture', role: null };
  const task = {
    id: 'one-task', projectId: PROJECT, revision: 1, state: 'open', priority: 2,
    title: 'Identity admission', acceptance: { type: 'manual', description: 'Retain the exact result.' },
    source: 'fixture://identity-admission', role: null, resource: null, dependencies: [],
    assignmentGeneration: 0, assignment: null, comments: [], run: null, runHistory: [],
    lastConfirmed: null, lastVerified: null, evidence: null, authorAcceptance: null,
    blocker: null, nextAction: '', createdAt: at, updatedAt: at,
  };
  const requestCanonical = JSON.stringify({ projectId: PROJECT, operation: 'create', targetId: null,
    actor, expectedRevision: null, assignmentId: null, input: { id: task.id, title: task.title } });
  const eventSeq = snapshot.ledger.seq + 1;
  const result = { task, eventSeq, requestId };
  return {
    expectedLedger: snapshot.ledger,
    target: { id: task.id, expectedNativeRevision: null, task },
    readGuards: [], resourceChanges: [],
    event: { seq: eventSeq, id: 'fixture-event', projectId: PROJECT, taskId: task.id, action: 'create',
      at, actor, beforeRevision: 0, afterRevision: 1, details: { requestId } },
    receipt: { requestId, digest: createHash('sha256').update(requestCanonical).digest('hex'),
      operation: 'create', at, requestCanonical, result },
  };
}



// Opt-in only for the two controls whose outer operation schedules normal
// maintenance. Install before fixture setup so cached statements remain visible;
// reset after completed setup. No SQL is answered or retried by this observer.
function observeAdmissionWithMaintenance(t) {
  const originalExec = DatabaseSync.prototype.exec, originalPrepare = DatabaseSync.prototype.prepare;
  const ids = new WeakMap(), active = new Map(), records = [], trace = [], wrapped = [];
  let nextConnection = 1, restored = false;
  const connectionId = db => {
    if (!ids.has(db)) ids.set(db, nextConnection++);
    return ids.get(db);
  };
  const normalized = sql => sql.trim().replace(/\s+/g, ' ').replace(/;$/, '');
  const traceValue = value => {
    if (value === undefined) return { type: 'undefined' };
    if (typeof value === 'bigint') return { type: 'bigint', value: value.toString() };
    if (ArrayBuffer.isView(value)) return { type: 'bytes', base64: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') };
    if (Array.isArray(value)) return value.map(traceValue);
    if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, traceValue(item)]));
    return value;
  };
  function call(db, method, sql, params, invoke, opaqueResult = false) {
    const record = active.get(db);
    const item = {
      ordinal: trace.length, connection: connectionId(db), transaction: record?.id ?? null,
      method, rawSql: sql, sql: normalized(sql), parameters: traceValue(params), completed: false,
    };
    trace.push(item);
    if (record) record.calls.push(item);
    try {
      const value = invoke();
      item.completed = true;
      if (opaqueResult) item.returned = method === 'prepare' ? 'native statement' : 'native iterator';
      else { item.resultFound = value !== undefined; item.result = traceValue(value); }
      return { value, item };
    } catch (error) {
      item.error = { name: error?.name, code: error?.code, message: error?.message };
      throw error;
    }
  }
  DatabaseSync.prototype.exec = function (sql, ...args) {
    const { value, item } = call(this, 'exec', sql, [], () => Reflect.apply(originalExec, this, [sql, ...args]));
    if (item.sql === 'BEGIN' || item.sql === 'BEGIN IMMEDIATE') {
      assert.equal(active.has(this), false);
      const record = {
        id: records.length, connection: connectionId(this), mode: item.sql === 'BEGIN' ? 'read' : 'write',
        identity: emptyIdentity(), receiptReads: 0, end: null, calls: [item],
      };
      item.transaction = record.id;
      active.set(this, record);
      records.push(record);
    } else if (item.sql === 'COMMIT' || item.sql === 'ROLLBACK') {
      const record = active.get(this);
      if (record) { record.end = item.sql; active.delete(this); }
    }
    return value;
  };
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    const db = this;
    const { value: statement } = call(db, 'prepare', sql, [],
      () => Reflect.apply(originalPrepare, db, [sql, ...args]), true);
    for (const method of ['get', 'all', 'run', 'iterate']) {
      const original = statement[method];
      if (typeof original !== 'function') continue;
      wrapped.push({ statement, method, original });
      statement[method] = function (...params) {
        const { value } = call(db, method, sql, params,
          () => Reflect.apply(original, this, params), method === 'iterate');
        const record = active.get(db);
        if (record && method === 'get') {
          if (sql === EXISTS_SQL) record.identity.exists++;
          else if (sql === RECEIPT_SQL) record.receiptReads++;
          else if (sql === META_SQL) {
            const key = params[0] === SQL_STRING_CODEC_KEY ? 'codec'
              : params[0] === 'projectId' ? 'project'
                : params[0] === 'schemaVersion' ? 'schema' : null;
            if (key) record.identity[key]++;
          }
        }
        return value;
      };
    }
    return statement;
  };
  const restore = () => {
    if (restored) return;
    DatabaseSync.prototype.exec = originalExec;
    DatabaseSync.prototype.prepare = originalPrepare;
    for (const { statement, method, original } of wrapped) statement[method] = original;
    restored = true;
  };
  t.after(restore);
  const reset = () => {
    assert.equal(active.size, 0, 'Setup must leave no active transaction.');
    assert.ok(records.every(record => record.end === 'COMMIT' || record.end === 'ROLLBACK'));
    records.length = 0;
    trace.length = 0;
  };
  return { records, trace, reset, restore };
}

function assertAdmissionMaintenance(observed) {
  const marker = 'receiptMaintenance';
  const putMeta = 'INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value';
  const updateMeta = 'UPDATE meta SET value=? WHERE key=?';
  const deleteBatch = 'DELETE FROM receipts WHERE request_id IN (SELECT request_id FROM receipts WHERE expires_ms<=? ORDER BY expires_ms,request_id LIMIT ?)';
  const moreReceipts = 'SELECT 1 AS found FROM receipts WHERE expires_ms<=? LIMIT 1';
  const preparedSQL = new Set([EXISTS_SQL, META_SQL, 'PRAGMA auto_vacuum', putMeta, updateMeta,
    deleteBatch, moreReceipts, 'PRAGMA freelist_count']);
  const ordinary = [], maintenance = [];
  for (const record of observed.records) {
    const markerRead = record.calls.some(call => call.completed && call.method === 'get' &&
      call.sql === META_SQL && call.parameters[0] === marker);
    if (!markerRead) { ordinary.push(record); continue; }
    if (record.mode === 'read') {
      assert.equal(record.end, 'COMMIT', 'The eligibility snapshot must actually commit.');
      assert.deepEqual(record.identity, once, 'The eligibility reader admits its own actual identity.');
      assert.equal(record.receiptReads, 0, 'Eligibility cannot stand in for a domain receipt observation.');
      let markerReads = 0, modeReads = 0;
      for (const call of record.calls) {
        assert.equal(call.completed, true, 'A failed native call cannot be hidden as eligibility.');
        const { method, sql, parameters: args } = call;
        if (method === 'prepare' && [EXISTS_SQL, META_SQL, 'PRAGMA auto_vacuum'].includes(sql)) continue;
        if (method === 'exec' && ['BEGIN', 'COMMIT'].includes(sql)) continue;
        if (method === 'exec' && /^PRAGMA busy_timeout = \d+$/.test(sql)) continue;
        if (method === 'get' && sql === EXISTS_SQL) continue;
        if (method === 'get' && sql === META_SQL && args.length === 1 &&
            ['schemaVersion', SQL_STRING_CODEC_KEY, 'projectId', marker].includes(args[0])) {
          if (args[0] === marker) markerReads++;
          continue;
        }
        if (method === 'get' && sql === 'PRAGMA auto_vacuum') {
          assert.deepEqual(args, []);
          assert.equal(call.result.auto_vacuum, 2);
          modeReads++;
          continue;
        }
        assert.fail('Unexpected SQL in the read-only eligibility snapshot: ' + method + ' ' + sql);
      }
      assert.equal(markerReads, 1, 'Eligibility reads exactly one durable maintenance state.');
      assert.equal(modeReads, 1, 'The same eligibility snapshot validates the native reclamation mode.');
      maintenance.push({ record, phase: 'eligibility', remainingPages: null });
      continue;
    }
    assert.equal(record.mode, 'write', 'Only a proven separate maintenance writer may be excluded.');
    assert.equal(record.end, 'COMMIT', 'An excluded maintenance transaction must actually commit.');
    assert.deepEqual(record.identity, once, 'Each separate maintenance writer admits its own actual identity.');
    assert.equal(record.receiptReads, 0, 'Maintenance cannot stand in for a domain receipt observation.');
    const phases = new Set(), freePages = [], vacuums = [];
    let removed = null, deleteCalls = 0, moreReads = 0, ownerWrites = 0;
    for (const call of record.calls) {
      assert.equal(call.completed, true, 'A failed native call cannot be hidden as completed maintenance.');
      const { method, sql, parameters: args, result } = call;
      if (method === 'prepare') {
        assert.ok(preparedSQL.has(sql), 'Unexpected preparation in maintenance: ' + sql);
        continue;
      }
      if (method === 'exec' && ['BEGIN IMMEDIATE', 'COMMIT'].includes(sql)) continue;
      if (method === 'exec' && /^PRAGMA busy_timeout = \d+$/.test(sql)) continue;
      if (method === 'get' && sql === EXISTS_SQL) continue;
      if (method === 'get' && sql === META_SQL &&
          ['schemaVersion', SQL_STRING_CODEC_KEY, 'projectId', marker].includes(args[0])) continue;
      if (method === 'get' && sql === 'PRAGMA auto_vacuum') {
        assert.equal(result.auto_vacuum, 2);
        continue;
      }
      if (method === 'run' && sql === putMeta && args[0] === marker) {
        const value = JSON.parse(args[1]);
        assert.equal(typeof value.ownerId, 'string');
        assert.ok(Number.isSafeInteger(value.generation) && value.generation > 0);
        assert.equal(value.startedAt, new Date(NOW).toISOString());
        assert.equal(value.nextAtMs, NOW + 15 * 60 * 1000);
        assert.equal(value.pending, true);
        assert.equal(value.detailsState, 'unbound');
        assert.equal(result.changes, 1);
        ownerWrites++;
        phases.add('claim');
        continue;
      }
      if (method === 'run' && sql === updateMeta && args[1] === marker) {
        const value = JSON.parse(args[0]);
        assert.equal(value.ownerId, null);
        assert.equal(typeof value.pending, 'boolean');
        assert.equal(value.detailsState, 'unbound');
        assert.equal(result.changes, 1);
        ownerWrites++;
        phases.add(value.pending ? 'handoff' : 'release');
        continue;
      }
      if (method === 'run' && sql === deleteBatch) {
        assert.deepEqual(args, [NOW, 32], 'The normal pass retains its actual bounded receipt batch.');
        assert.ok(Number.isSafeInteger(result.changes) && result.changes >= 0 && result.changes <= 32);
        assert.equal(result.changes, 0, 'These two empty admission fixtures have no receipt to delete.');
        removed = result.changes;
        deleteCalls++;
        phases.add('delete');
        continue;
      }
      if (method === 'get' && sql === moreReceipts) {
        assert.deepEqual(args, [NOW]);
        assert.equal(call.resultFound, false, 'The empty fixture cannot hide additional expired receipts.');
        moreReads++;
        continue;
      }
      if (method === 'get' && sql === 'PRAGMA freelist_count') {
        assert.ok(Number.isSafeInteger(result.freelist_count) && result.freelist_count >= 0);
        freePages.push(result.freelist_count);
        phases.add('reclaim');
        continue;
      }
      if (method === 'exec' && /^PRAGMA incremental_vacuum\(\d+\)$/.test(sql)) {
        const pages = Number(sql.match(/\((\d+)\)/)[1]);
        assert.equal(pages, 16, 'Only the bounded production reclaim step may be excluded.');
        vacuums.push(pages);
        phases.add('reclaim');
        continue;
      }
      assert.fail('Unexpected SQL in marker-bearing maintenance; domain work must never be filtered: ' + method + ' ' + sql);
    }
    assert.ok(phases.size <= 1, 'Owner changes, receipt deletion and page reclamation use separate actual writers.');
    const phase = [...phases][0] ?? 'claim-observation';
    if (['claim', 'release', 'handoff'].includes(phase)) assert.equal(ownerWrites, 1);
    else assert.equal(ownerWrites, 0);
    if (phase === 'delete') {
      assert.equal(removed, 0);
      assert.equal(deleteCalls, 1);
      assert.equal(moreReads, 1);
    } else { assert.equal(deleteCalls, 0); assert.equal(moreReads, 0); }
    if (phase === 'reclaim') {
      assert.equal(freePages.length, 2);
      assert.ok(freePages[1] <= freePages[0] && freePages[0] - freePages[1] <= 16);
      assert.equal(vacuums.length, freePages[0] > 0 ? 1 : 0);
    }
    maintenance.push({ record, phase, remainingPages: phase === 'reclaim' ? freePages[1] : null });
  }
  const ordinaryConnections = new Set(ordinary.map(record => record.connection));
  for (const connection of new Set(maintenance.map(item => item.record.connection))) {
    assert.ok(ordinaryConnections.has(connection), 'An unrelated maintenance-only connection cannot be filtered.');
    const phases = maintenance.filter(item => item.record.connection === connection).map(item => item.phase);
    assert.ok(JSON.stringify(phases) === JSON.stringify(['eligibility']) ||
      JSON.stringify(phases) === JSON.stringify(['eligibility', 'claim-observation']) ||
      JSON.stringify(phases) === JSON.stringify(['eligibility', 'claim', 'delete', 'reclaim', 'release']) ||
      JSON.stringify(phases) === JSON.stringify(['eligibility', 'claim', 'delete', 'reclaim', 'handoff']),
    'Account for one eligibility snapshot and bounded maintenance activity, not arbitrary extra views: ' + JSON.stringify(phases));
  }
  // Checkpoint runs outside the explicit writers and remains visible in the
  // complete trace. It is never counted as an ordinary read or hidden SQL.
  for (const call of observed.trace.filter(call => call.transaction === null)) {
    assert.equal(call.completed, true);
    if (call.method === 'exec' && /^PRAGMA busy_timeout = \d+$/.test(call.sql)) continue;
    if (['prepare', 'get'].includes(call.method) && call.sql === 'PRAGMA wal_checkpoint(TRUNCATE)') {
      assert.ok(ordinaryConnections.has(call.connection));
      if (call.method === 'get') {
        assert.deepEqual(call.parameters, []);
        assert.ok([0, 1].includes(call.result.busy));
      }
      continue;
    }
    assert.fail('Unaccounted SQL outside the acquired admission/maintenance views: ' + call.method + ' ' + call.sql);
  }
  const checkpoints = observed.trace.filter(call => call.method === 'get' && call.sql === 'PRAGMA wal_checkpoint(TRUNCATE)');
  assert.equal(checkpoints.length, maintenance.filter(item => item.phase === 'reclaim' && item.remainingPages === 0).length,
    'Each eligible bounded reclaim has one visible native checkpoint, without extra hidden calls.');
  assert.equal(observed.records.length, ordinary.length + maintenance.length);
  return { ordinary, maintenance };
}

function reportAdmissionSQL(t, observed, details = {}) {
  t.diagnostic('IDENTITY_ADMISSION_SQL ' + JSON.stringify({
    ...details,
    transactions: observed.records.map(({ calls, ...record }) => ({
      ...record, callOrdinals: calls.map(call => call.ordinal),
    })),
    trace: observed.trace,
  }));
}

// Literal historical pre-policy layout shared by raw schema2 and encoded
// schema3. Each source is created separately; no current file is downgraded or
// old version marker retagged to make the current initializer accept it.
const LEGACY_PRE_POLICY_SCHEMA = [
  'CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);',
  'CREATE TABLE tasks(id TEXT PRIMARY KEY,native_revision TEXT NOT NULL,json TEXT NOT NULL,comments_count INTEGER,run_history_count INTEGER);',
  'CREATE TABLE resources(id TEXT PRIMARY KEY,native_revision TEXT NOT NULL,json TEXT NOT NULL);',
  'CREATE TABLE events(seq INTEGER PRIMARY KEY,task_id TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE,json TEXT NOT NULL);',
  'CREATE INDEX events_task_seq ON events(task_id,seq);',
  'CREATE TABLE receipts(request_id TEXT PRIMARY KEY,digest TEXT NOT NULL,operation TEXT NOT NULL,at TEXT NOT NULL,request_canonical TEXT NOT NULL,result_json TEXT NOT NULL);',
  'CREATE TABLE task_comments(task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,ordinal INTEGER NOT NULL,comment_id TEXT,created_at TEXT,created_ms INTEGER,json TEXT NOT NULL,json_bytes INTEGER NOT NULL,json_hash TEXT NOT NULL,PRIMARY KEY(task_id,ordinal));',
  'CREATE TABLE task_run_history(task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,ordinal INTEGER NOT NULL,run_id TEXT,archived_at TEXT,archived_ms INTEGER,json TEXT NOT NULL,json_bytes INTEGER NOT NULL,json_hash TEXT NOT NULL,PRIMARY KEY(task_id,ordinal));',
].join('\n');

function seedLiteralLegacy(f, dbPath, schemaVersion, input = null) {
  assert.ok(schemaVersion === '2' || schemaVersion === '3');
  assert.equal(existsSync(dbPath), false, 'A historical fixture must be a separate new owned file.');
  const keeper = f.raw(dbPath), db = keeper.db;
  assert.equal(db.prepare('PRAGMA journal_mode = WAL').get().journal_mode, 'wal');
  db.exec(LEGACY_PRE_POLICY_SCHEMA);
  const encoded = schemaVersion === '3' ? encodeLegacySqlString : value => value;
  const meta = db.prepare('INSERT INTO meta(key,value) VALUES (?,?)');
  meta.run('schemaVersion', schemaVersion);
  meta.run('projectId', encoded(PROJECT));
  if (schemaVersion === '3') meta.run(SQL_STRING_CODEC_KEY, LEGACY_CODEC_VERSION);
  meta.run('ledger', JSON.stringify({ seq: input ? input.event.seq : 0, nativeRevision: input ? '2' : '1' }));
  meta.run('importDigest', hash('historical imported identity for schema' + schemaVersion));
  if (input !== null) {
    const task = input.target.task, event = input.event, receipt = input.receipt;
    assert.deepEqual(task.comments, []);
    assert.deepEqual(task.runHistory, []);
    db.prepare('INSERT INTO tasks(id,native_revision,json,comments_count,run_history_count) VALUES (?,?,?,?,?)')
      .run(encoded(task.id), '1', JSON.stringify({ ...task, comments: null, runHistory: null }), 0, 0);
    db.prepare('INSERT INTO events(seq,task_id,request_id,json) VALUES (?,?,?,?)')
      .run(event.seq, encoded(event.taskId), encoded(receipt.requestId), JSON.stringify(event));
    db.prepare('INSERT INTO receipts(request_id,digest,operation,at,request_canonical,result_json) VALUES (?,?,?,?,?,?)')
      .run(encoded(receipt.requestId), receipt.digest, receipt.operation, receipt.at,
        receipt.requestCanonical, JSON.stringify(receipt.result));
  }
  // Keep this native connection open so the real committed WAL remains present
  // throughout refusal/export/import checks. Its cleanup is owned by fixture().
  return keeper;
}

function originalFileEvidence(dbPath) {
  return [dbPath, dbPath + '-wal'].map(path => {
    const identity = statSync(path, { bigint: true }), bytes = readFileSync(path);
    assert.equal(identity.isFile(), true);
    assert.ok(bytes.length > 0, 'Both original database and committed WAL must actually exist.');
    return { path, bytes, dev: identity.dev, ino: identity.ino, sha256: hash(bytes) };
  });
}

function assertOriginalFiles(evidence) {
  for (const file of evidence) {
    const identity = statSync(file.path, { bigint: true });
    assert.deepEqual(readFileSync(file.path), file.bytes, 'Original DB/WAL bytes changed: ' + basename(file.path));
    assert.equal(identity.dev, file.dev);
    assert.equal(identity.ino, file.ino, 'The original authority/WAL must not be replaced.');
  }
}

function evidenceSummary(evidence) {
  return evidence.map(file => ({
    path: basename(file.path), bytes: file.bytes.length, sha256: file.sha256,
    dev: file.dev.toString(), ino: file.ino.toString(),
  }));
}

test('SQLite ordinary admission is reused only within one acquired read transaction', t => {
  const observed = observeAdmissionWithMaintenance(t), f = fixture(t);
  observed.reset();
  const first = f.client.readTransaction(() => {
    const snapshot = f.client.call('snapshot');
    assert.equal(f.client.call('getTask', { taskId: 'absent' }).task, null);
    assert.deepEqual(f.client.call('getTasks', { taskIds: ['absent'] }).tasks, []);
    assert.deepEqual(f.client.readTransaction(() => f.client.call('events')).events, []);
    assert.equal(f.client.call('getRequest', { requestId: 'absent-request' }).receipt, null);
    return snapshot;
  });
  const second = f.client.readTransaction(() => f.client.call('snapshot'));
  assert.deepEqual(second, first);
  observed.restore();
  reportAdmissionSQL(t, observed);
  const { ordinary } = assertAdmissionMaintenance(observed);
  assert.equal(ordinary.length, 2);
  assert.ok(ordinary.every(record => record.mode === 'read' && record.end === 'COMMIT'));
  assert.deepEqual(ordinary[0].identity, once, 'Nested ports must not repeat the same acquired-view admission.');
  assert.deepEqual(ordinary[1].identity, once, 'A new transaction must perform fresh admission.');
});

test('SQLite retained writer reuses admission while receipt observations remain distinct and durable', t => {
  const observed = observe(t), f = fixture(t);
  const input = command(f.client.call('snapshot'));
  observed.reset();
  let callbacks = 0, updatedLedger;
  const outcome = f.client.transaction(() => {
    callbacks++;
    assert.equal(f.client.call('getRequest', { requestId: input.receipt.requestId }).receipt, null);
    assert.equal(f.client.call('snapshot').ledger.seq, 0);
    const committed = f.client.call('commit', input);
    assert.equal(committed.replayed, false);
    updatedLedger = f.client.call('snapshot').ledger;
    assert.equal(updatedLedger.seq, input.event.seq);
    assert.notEqual(updatedLedger.nativeRevision, input.expectedLedger.nativeRevision);
    const after = f.client.call('getRequest', { requestId: input.receipt.requestId }).receipt;
    const again = f.client.call('getRequest', { requestId: input.receipt.requestId }).receipt;
    assert.deepEqual(after, committed.receipt);
    assert.deepEqual(again, after);
    assert.deepEqual(f.client.call('getTask', { taskId: input.target.id }).task, input.target.task);
    return committed;
  });
  const independent = f.open({ readOnly: true });
  assert.deepEqual(independent.call('getRequest', { requestId: input.receipt.requestId }).receipt, outcome.receipt);
  assert.deepEqual(independent.call('snapshot').ledger, updatedLedger);
  assert.equal(callbacks, 1);
  const writer = observed.records.find(record => record.mode === 'write');
  assert.equal(observed.records.filter(record => record.mode === 'write').length, 1);
  assert.equal(writer.end, 'COMMIT');
  assert.equal(writer.receiptReads, 4, 'Before, commit replay check and both later observations must still query their real view.');
  t.diagnostic('IDENTITY_ADMISSION ' + JSON.stringify(observed.records));
  assert.deepEqual(writer.identity, once);
  assert.deepEqual(observed.records.at(-1).identity, once, 'The independent reader must admit its own view.');
});

test('SQLite fresh identity checks survive rollback and unsuccessful admission on the same connection', t => {
  const observed = observe(t), f = fixture(t);
  observed.reset();
  const sentinel = new Error('Original outer policy refusal');
  assert.throws(() => f.client.transaction(() => {
    f.client.call('snapshot');
    throw sentinel;
  }), error => error === sentinel);
  assert.equal(observed.records.at(-1).end, 'ROLLBACK');
  const peer = f.raw();
  peer.db.prepare('UPDATE meta SET value=? WHERE key=?').run(encodeSqlString('foreign-project'), 'projectId');
  assert.throws(() => f.client.call('getRequest', { requestId: 'absent' }), code('PROJECT_MISMATCH'));
  const refusedProject = observed.records.at(-1);
  assert.equal(refusedProject.end, 'ROLLBACK');
  assert.equal(refusedProject.receiptReads, 0);
  peer.db.prepare('UPDATE meta SET value=? WHERE key=?').run(encodeSqlString(PROJECT), 'projectId');
  assert.equal(f.client.call('snapshot').ledger.seq, 0);
  assert.deepEqual(observed.records.at(-1).identity, once);
  peer.db.prepare('UPDATE meta SET value=? WHERE key=?').run('future-codec', SQL_STRING_CODEC_KEY);
  assert.throws(() => f.client.call('getTask', { taskId: 'absent' }), code('NATIVE_STATE_CONFLICT'));
  assert.equal(observed.records.at(-1).end, 'ROLLBACK');
  peer.db.prepare('UPDATE meta SET value=? WHERE key=?').run(SQL_STRING_CODEC_VERSION, SQL_STRING_CODEC_KEY);
  assert.equal(f.client.call('getTask', { taskId: 'absent' }).task, null);
  assert.deepEqual(observed.records.at(-1).identity, once, 'A partial failed admission must not populate a reusable flag.');
  t.diagnostic('IDENTITY_ADMISSION ' + JSON.stringify(observed.records));
});

test('SQLite explicit initialization invalidates ordinary admission even inside an acquired writer', t => {
  const observed = observeAdmissionWithMaintenance(t), f = fixture(t);
  observed.reset();
  let afterInitialize, afterFirstRead, afterSecondRead;
  f.client.transaction(() => {
    assert.equal(f.client.call('getTask', { taskId: 'absent' }).task, null);
    assert.deepEqual(f.client.call('init'), { projectId: PROJECT, initialized: false });
    afterInitialize = { ...observed.records.at(-1).identity };
    assert.equal(f.client.call('getRequest', { requestId: 'absent' }).receipt, null);
    afterFirstRead = { ...observed.records.at(-1).identity };
    assert.equal(f.client.call('getTask', { taskId: 'absent' }).task, null);
    afterSecondRead = { ...observed.records.at(-1).identity };
  });
  observed.restore();
  reportAdmissionSQL(t, observed, { afterInitialize, afterFirstRead, afterSecondRead });
  const { ordinary } = assertAdmissionMaintenance(observed);
  assert.equal(ordinary.length, 1);
  assert.equal(ordinary[0].mode, 'write');
  assert.equal(ordinary[0].end, 'COMMIT');
  assert.deepEqual(difference(afterFirstRead, afterInitialize), once,
    'Explicit initialization must not stand in for subsequent ordinary admission.');
  assert.deepEqual(difference(afterSecondRead, afterFirstRead), emptyIdentity(),
    'Only the new successful ordinary admission may be reused.');
});

test('SQLite raw schema2 refuses in-place migration; a separate schema3 source imports into a new file with fresh admission', t => {
  const observed = observe(t);
  const f = fixture(t, { initialize: false });
  seedLiteralLegacy(f, f.options.dbPath, '2');
  const rawV2Before = originalFileEvidence(f.options.dbPath);
  const rawV2Refusal = error => error?.code === 'MIGRATION_REQUIRED' && error.details?.schemaVersion === '2';
  assert.throws(() => f.client.call('snapshot'), rawV2Refusal);
  assertOriginalFiles(rawV2Before);
  assert.throws(() => f.client.call('init'), rawV2Refusal);
  assertOriginalFiles(rawV2Before);
  const rawV2Reader = f.open({ readOnly: true });
  assert.throws(() => rawV2Reader.call('snapshot'), rawV2Refusal);
  rawV2Reader.close();
  assertOriginalFiles(rawV2Before);
  assert.throws(() => exportLegacySqlite({
    ...f.options, operationContext: createExecutionContext(),
  }), rawV2Refusal);
  assertOriginalFiles(rawV2Before);

  // Schema2 export is unsupported; do not relabel or guess that original.
  // Preserve the old positive admission-after-migration control using a
  // DIFFERENT supported literal schema3 source and a NEW schema7 destination.
  const sourcePath = join(f.directory, 'separate-schema3.sqlite');
  const input = command({ ledger: { seq: 0, nativeRevision: '1' } });
  seedLiteralLegacy(f, sourcePath, '3', input);
  const schema3Before = originalFileEvidence(sourcePath);
  const sourceClient = f.open({ dbPath: sourcePath });
  const schema3Refusal = error => error?.code === 'MIGRATION_REQUIRED' && error.details?.schemaVersion === '3';
  assert.throws(() => sourceClient.call('snapshot'), schema3Refusal);
  assert.throws(() => sourceClient.call('init'), schema3Refusal);
  assertOriginalFiles(schema3Before);

  const operationContext = createExecutionContext();
  const data = exportLegacySqlite({ dbPath: sourcePath, projectId: PROJECT, operationContext });
  const originalPortableJSON = JSON.stringify(data);
  assert.equal(data.format, 'shift.sqlite-export.v2', 'The original portable format must not be relabeled.');
  assert.deepEqual(data.tasks, [{ nativeRevision: '1', task: input.target.task }]);
  assert.deepEqual(data.events, [input.event]);
  assert.equal(data.receipts[0].requestCanonical, input.receipt.requestCanonical);
  assert.equal(data.receipts[0].digest, input.receipt.digest);
  assert.deepEqual(data.receipts[0].result, input.receipt.result);
  assert.deepEqual(data.rolePolicy, { projectId: PROJECT, header: null, roles: [] });
  assertOriginalFiles(schema3Before);

  const destinationPath = join(f.directory, 'new-schema5.sqlite');
  assert.equal(existsSync(destinationPath), false);
  const current = f.open({ dbPath: destinationPath });
  assert.deepEqual(current.call('import', { data }, { operationContext }),
    { projectId: PROJECT, imported: true });
  assert.equal(JSON.stringify(data), originalPortableJSON, 'Import must not mutate its original document.');
  assert.deepEqual(current.call('getTask', { taskId: input.target.id }).task, input.target.task);
  assert.deepEqual(current.call('events').events, [input.event]);
  assert.deepEqual(current.call('getRolePolicy'), { projectId: PROJECT, header: null, roles: [] });
  const receipt = current.call('getRequest', { requestId: input.receipt.requestId }).receipt;
  assert.equal(receipt.digest, input.receipt.digest);
  assert.equal(receipt.result.requestId, input.receipt.requestId);
  assert.equal(receipt.result.eventSeq, input.event.seq);
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.equal(Object.hasOwn(receipt.result, 'task'), false);

  const verify = f.raw(destinationPath);
  assert.equal(verify.db.prepare('SELECT value FROM meta WHERE key=?').get('schemaVersion').value, '7');
  assert.equal(verify.db.prepare('SELECT value FROM meta WHERE key=?').get(SQL_STRING_CODEC_KEY).value, SQL_STRING_CODEC_VERSION);
  assert.equal(verify.db.prepare('SELECT value FROM meta WHERE key=?').get('projectId').value, encodeSqlString(PROJECT));
  assert.equal(verify.db.prepare('SELECT value FROM meta WHERE key=?').get('importDigest').value, hash(originalPortableJSON));
  verify.close();
  const stable = current.call('export');
  assert.deepEqual(current.call('import', { data }), { projectId: PROJECT, imported: false });
  const changed = structuredClone(data);
  changed.ledger.nativeRevision = '3';
  assert.throws(() => current.call('import', { data: changed }), code('IMPORT_CONFLICT'));
  assert.deepEqual(current.call('export'), stable, 'A changed import cannot alter the existing destination.');
  assert.equal(JSON.stringify(data), originalPortableJSON);
  assertOriginalFiles(rawV2Before);
  assertOriginalFiles(schema3Before);

  observed.reset();
  assert.equal(current.call('snapshot').ledger.seq, input.event.seq);
  assert.deepEqual(current.call('getRequest', { requestId: input.receipt.requestId }).receipt, receipt);
  assert.equal(observed.records.length, 2);
  assert.ok(observed.records.every(record => record.end === 'COMMIT'));
  assert.deepEqual(observed.records.map(record => record.identity), [once, once],
    'Each new ordinary read after explicit new-file import must admit its own view.');
  assertOriginalFiles(rawV2Before);
  assertOriginalFiles(schema3Before);
  t.diagnostic('IDENTITY_ADMISSION_EXPLICIT_MIGRATION ' + JSON.stringify({
    rawSchema2: { migrationSupported: false, ordinaryAndInitRefused: true, exporterRefused: true,
      retainedFiles: evidenceSummary(rawV2Before) },
    separateSchema3: { explicitNewDestination: true, originalDigestPreserved: true,
      importDigestPreserved: true, conflictingImportRefused: true, unknownPolicyPreserved: true,
      retainedFiles: evidenceSummary(schema3Before) },
    admission: observed.records,
  }));
});

test('SQLite cached ordinary admission does not renew an exhausted original operation budget', t => {
  const observed = observe(t), f = fixture(t);
  observed.reset();
  let remaining = 5000, budgetReads = 0;
  const operationContext = { remainingMs() { budgetReads++; return remaining; } };
  let callsAtExpiry;
  assert.throws(() => f.client.transaction(() => {
    assert.equal(f.client.call('snapshot').ledger.seq, 0);
    remaining = 0;
    callsAtExpiry = observed.execCalls;
    assert.throws(() => f.client.call('getTask', { taskId: 'absent' }), code('RUN_DEADLINE_EXCEEDED'));
    assert.equal(observed.execCalls, callsAtExpiry, 'Expired nested work must not issue a fresh SQL call.');
  }, { operationContext }), code('RUN_DEADLINE_EXCEEDED'));
  assert.ok(budgetReads > 1);
  assert.equal(observed.records.length, 1);
  assert.equal(observed.records[0].end, 'ROLLBACK');
  assert.equal(f.client.call('snapshot').ledger.seq, 0, 'A new independent call still has its own original context.');
});

test('SQLite fresh writer admission sees changed schema, markers and reclamation mode', t => {
  const f = fixture(t);
  assert.equal(f.client.call('snapshot').ledger.seq, 0);
  const peer = f.raw();
  const originalSchema = peer.db.prepare('SELECT value FROM meta WHERE key=?').get('schemaVersion').value;
  const refused = (readError, writeError = readError) => {
    assert.throws(() => f.client.call('snapshot'), code(readError));
    let callbacks = 0;
    assert.throws(() => f.client.transaction(() => { callbacks++; }, { plannedWrite: true }), code(writeError));
    assert.equal(callbacks, 0, 'Invalid identity must refuse before domain work begins.');
  };
  const recovered = () => {
    assert.equal(f.client.call('snapshot').ledger.seq, 0);
    let callbacks = 0;
    f.client.transaction(() => { callbacks++; }, { plannedWrite: true });
    assert.equal(callbacks, 1, 'The same connection must recover after the real identity is restored.');
  };

  peer.db.prepare('UPDATE meta SET value=? WHERE key=?').run('future-schema', 'schemaVersion');
  refused('NATIVE_STATE_CONFLICT');
  peer.db.prepare('UPDATE meta SET value=? WHERE key=?').run(originalSchema, 'schemaVersion');
  recovered();

  peer.db.exec('ALTER TABLE meta RENAME TO displaced_meta');
  // Planned admission reads its existing queue before registration identity.
  // A missing meta table preserves that native failure classification.
  refused('UNRELATED_DIRECTORY', 'BACKEND_ERROR');
  peer.db.exec('ALTER TABLE displaced_meta RENAME TO meta');
  recovered();

  peer.db.exec('PRAGMA auto_vacuum = FULL');
  assert.equal(peer.db.prepare('PRAGMA auto_vacuum').get().auto_vacuum, 1);
  refused('NATIVE_STATE_CONFLICT');
  peer.db.exec('PRAGMA auto_vacuum = INCREMENTAL');
  assert.equal(peer.db.prepare('PRAGMA auto_vacuum').get().auto_vacuum, 2);
  recovered();
});

test('SQLite pre-WAL identity refusal remains outside the transaction-scoped cache', t => {
  const f = fixture(t);
  f.client.close();
  const raw = f.raw();
  raw.db.prepare('UPDATE meta SET value=? WHERE key=?').run(encodeSqlString('foreign-project'), 'projectId');
  assert.equal(raw.db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete');
  raw.close();
  const wrong = f.open();
  assert.throws(() => wrong.call('snapshot'), code('PROJECT_MISMATCH'));
  const verify = f.raw();
  assert.equal(verify.db.prepare('PRAGMA journal_mode').get().journal_mode, 'delete',
    'Ordinary writable open must reject before changing persistent journal mode.');
  assert.equal(verify.db.prepare('SELECT value FROM meta WHERE key=?').get('projectId').value, encodeSqlString('foreign-project'));
  verify.db.prepare('UPDATE meta SET value=? WHERE key=?').run(encodeSqlString(PROJECT), 'projectId');
  verify.close();
  assert.equal(wrong.call('snapshot').ledger.seq, 0,
    'The same client must reopen with statements owned by its new native connection.');
});
