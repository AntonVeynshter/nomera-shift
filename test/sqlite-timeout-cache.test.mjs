import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteClient } from '../src/sqlite-client.mjs';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-timeout-cache-'));
  const options = { dbPath: join(directory, 'coordination.sqlite'), projectId: 'timeout-cache-fixture',
    now: () => Date.UTC(2026, 0, 1) };
  const clients = [];
  const open = () => {
    const client = createSqliteClient(options);
    clients.push(client);
    return client;
  };
  t.after(() => {
    const errors = [];
    for (const client of clients.reverse()) {
      try { client.close(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Owned timeout-cache connections did not close.');
    rmSync(directory, { recursive: true, force: true });
  });
  const client = open();
  client.call('init');
  // Settle startup maintenance before warming the zero-timeout read cache.
  assert.equal(client.call('cleanupReceipts').passSettled, true);
  return { client, open };
}

function budget(remaining = 1000) {
  const state = { remaining, samples: 0 };
  state.context = { remainingMs() { state.samples += 1; return state.remaining; } };
  return state;
}

// Every intercepted native call executes once. PRAGMA readback observes the
// actual same connection, not a substituted timeout or synthesized query result.
function observe(afterExec = () => {}) {
  const exec = DatabaseSync.prototype.exec, prepare = DatabaseSync.prototype.prepare;
  const close = DatabaseSync.prototype.close;
  const identities = new WeakMap(), records = [];
  let nextId = 1, execCalls = 0, restored = false;
  const id = db => {
    if (!identities.has(db)) identities.set(db, nextId++);
    return identities.get(db);
  };
  DatabaseSync.prototype.exec = function (sql, ...args) {
    const result = Reflect.apply(exec, this, [sql, ...args]);
    execCalls += 1;
    const match = typeof sql === 'string' && /^\s*PRAGMA\s+busy_timeout\s*=\s*(\d+)\s*;?\s*$/i.exec(sql);
    if (match || ['BEGIN', 'BEGIN IMMEDIATE', 'COMMIT', 'ROLLBACK'].includes(sql)) {
      const actual = Reflect.apply(prepare, this, ['PRAGMA busy_timeout']).get().timeout;
      records.push({ connection: id(this), sql, kind: match ? 'set' : sql,
        requested: match ? Number(match[1]) : null, actual });
    }
    afterExec(sql, this);
    return result;
  };
  DatabaseSync.prototype.close = function (...args) {
    const result = Reflect.apply(close, this, args);
    records.push({ connection: id(this), kind: 'close' });
    return result;
  };
  return {
    records,
    get execCalls() { return execCalls; },
    restore() {
      if (restored) return;
      DatabaseSync.prototype.exec = exec;
      DatabaseSync.prototype.close = close;
      restored = true;
    },
  };
}

const deadline = error => error?.code === 'RUN_DEADLINE_EXCEEDED';
const settings = observed => observed.records.filter(record => record.kind === 'set');

test('SQLite omits repeated confirmed timeout settings while preserving nested and final budget checks', t => {
  const f = fixture(t), b = budget();
  f.client.call('getRequest', { requestId: 'warm' }, { operationContext: b.context });
  const observed = observe();
  let sampledWithin = 0;
  try {
    assert.throws(() => f.client.transaction(() => {
      for (const read of [
        () => f.client.call('snapshot'),
        () => f.client.call('getRequest', { requestId: 'absent' }),
        () => f.client.readTransaction(() => f.client.call('events')),
      ]) {
        const before = b.samples;
        read();
        assert.ok(b.samples > before, 'Nested reads must still sample their original operation context.');
        sampledWithin += b.samples - before;
      }
      // The final writer boundary must observe expiry even though its previous
      // confirmed native timeout still equals every earlier positive sample.
      b.remaining = 0;
      return 'completed reads';
    }, { operationContext: b.context }), deadline);
    assert.deepEqual(settings(observed).map(record => [record.requested, record.actual]), [[1000, 1000]]);
    assert.ok(sampledWithin > 3);
    assert.deepEqual(observed.records.filter(record => ['COMMIT', 'ROLLBACK'].includes(record.kind))
      .map(record => record.kind), ['ROLLBACK']);
    const callsAtExpiry = observed.execCalls, samplesAtExpiry = b.samples;
    assert.throws(() => f.client.call('snapshot', {}, { operationContext: b.context }), deadline);
    assert.equal(observed.execCalls, callsAtExpiry);
    assert.ok(b.samples > samplesAtExpiry);
  } finally { observed.restore(); }
  assert.equal(f.client.call('snapshot').ledger.seq, 0);
  t.diagnostic('TIMEOUT_CACHE ' + JSON.stringify({ setters: settings(observed).map(record => record.actual), sampledWithin }));
});

test('SQLite keeps actual admission, remaining-budget and late-read/recovery-zero timeout transitions', t => {
  const f = fixture(t), b = budget();
  f.client.call('getRequest', { requestId: 'warm' }, { operationContext: b.context });
  const observed = observe(sql => {
    if (sql === 'BEGIN IMMEDIATE') b.remaining = 37;
  });
  try {
    const value = f.client.transaction(() => {
      assert.equal(f.client.call('getRequest', { requestId: 'absent' }).receipt, null);
      b.remaining = 31;
      return f.client.call('events');
    }, { operationContext: b.context });
    assert.deepEqual(value.events, []);
    b.remaining = 29;
    const completedRead = f.client.readTransaction(() => {
      const read = f.client.call('getRequest', { requestId: 'absent' });
      b.remaining = 0;
      return read;
    }, { operationContext: b.context });
    assert.equal(completedRead.receipt, null, 'Completed read facts must survive its later exhausted budget.');
    const beforeRecovery = settings(observed).length;
    assert.equal(f.client.call('getRequest', { requestId: 'absent' },
      { operationContext: b.context, allowExpiredReceipt: true }).receipt, null);
    assert.equal(settings(observed).length, beforeRecovery, 'The already confirmed zero setting is reused for no-wait recovery.');
    assert.deepEqual(settings(observed).map(record => [record.requested, record.actual]),
      [[37, 37], [31, 31], [29, 29], [0, 0]]);
    assert.deepEqual(observed.records.filter(record => ['BEGIN IMMEDIATE', 'BEGIN', 'COMMIT'].includes(record.kind))
      .map(record => [record.kind, record.actual]),
    [['BEGIN IMMEDIATE', 0], ['COMMIT', 31], ['BEGIN', 29], ['COMMIT', 0], ['BEGIN', 0], ['COMMIT', 0]]);
    assert.equal(b.remaining, 0);
  } finally { observed.restore(); }
});

test('SQLite invalidates a timeout setting that took effect before its acknowledgement failed', t => {
  const f = fixture(t), b = budget();
  f.client.call('getRequest', { requestId: 'warm' }, { operationContext: b.context });
  const fault = new Error('Controlled failure after the actual PRAGMA setter returned.');
  let injected = false, workCalls = 0;
  const observed = observe(sql => {
    if (sql === 'PRAGMA busy_timeout = 1000' && !injected) {
      injected = true;
      throw fault;
    }
  });
  try {
    assert.throws(() => f.client.transaction(() => { workCalls += 1; }, { operationContext: b.context }),
      error => error === fault);
    assert.equal(injected, true);
    assert.equal(workCalls, 0);
    assert.deepEqual(settings(observed).map(record => record.actual), [1000]);
    assert.equal(observed.records.filter(record => record.kind === 'BEGIN IMMEDIATE').length, 1);
    assert.equal(observed.records.filter(record => record.kind === 'ROLLBACK').length, 1);
    assert.equal(observed.records.filter(record => record.kind === 'COMMIT').length, 0);
    b.remaining = 0;
    assert.equal(f.client.call('getRequest', { requestId: 'absent' },
      { operationContext: b.context, allowExpiredReceipt: true }).receipt, null);
    assert.deepEqual(settings(observed).map(record => [record.requested, record.actual]), [[1000, 1000], [0, 0]],
      'The old cached zero cannot survive an unconfirmed setter that really changed SQLite to one thousand.');
    assert.deepEqual(observed.records.filter(record => ['BEGIN', 'COMMIT'].includes(record.kind))
      .map(record => [record.kind, record.actual]), [['BEGIN', 0], ['COMMIT', 0]]);
  } finally { observed.restore(); }
  const fresh = f.open();
  assert.equal(fresh.call('snapshot').ledger.seq, 0);
  assert.deepEqual(fresh.call('events').events, []);
});

test('SQLite failed-open cleanup and a new physical connection do not reuse the old timeout cache', t => {
  const f = fixture(t), client = f.open(), b = budget(700);
  const fault = new Error('Controlled setup failure after the real session pragma.');
  let injected = false;
  const observed = observe(sql => {
    if (sql === 'PRAGMA foreign_keys = ON;' && !injected) {
      injected = true;
      throw fault;
    }
  });
  try {
    assert.throws(() => client.call('getRequest', { requestId: 'absent' }, { operationContext: b.context }),
      error => error === fault);
    assert.equal(injected, true);
    const failed = settings(observed)[0]?.connection;
    assert.notEqual(failed, undefined);
    assert.deepEqual(observed.records.filter(record => record.kind === 'close').map(record => record.connection), [failed]);
    assert.equal(client.call('getRequest', { requestId: 'absent' }, { operationContext: b.context }).receipt, null);
    const configured = settings(observed);
    // Both the ordinary read and the eligibility snapshot commit at zero.
    // The reopened handle restores the same budget before each read transaction.
    assert.deepEqual(configured.map(record => [record.requested, record.actual]),
      [[700, 700], [700, 700], [0, 0], [700, 700], [0, 0]]);
    const reopened = configured[1].connection;
    assert.notEqual(reopened, failed, 'The retry must own a new actual DatabaseSync connection.');
    assert.equal(configured[2].connection, reopened);
    assert.equal(configured[3].connection, reopened);
    assert.equal(configured[4].connection, reopened);
    assert.deepEqual(observed.records.filter(record => ['BEGIN', 'BEGIN IMMEDIATE', 'COMMIT', 'ROLLBACK'].includes(record.kind))
      .map(record => [record.connection, record.kind, record.actual]),
    [[reopened, 'BEGIN', 700], [reopened, 'COMMIT', 0], [reopened, 'BEGIN', 700], [reopened, 'COMMIT', 0]]);
    client.close();
    assert.deepEqual(observed.records.filter(record => record.kind === 'close').map(record => record.connection), [failed, reopened]);
    const callsAfterClose = observed.execCalls;
    assert.throws(() => client.call('getRequest', { requestId: 'absent' }, { operationContext: b.context }),
      error => error?.code === 'STORE_CLOSED');
    assert.equal(observed.execCalls, callsAfterClose);
  } finally { observed.restore(); }
});
