import test from 'node:test';
import assert from 'node:assert/strict';
import process from 'node:process';
import { performance } from 'node:perf_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteWriterAdmission } from '../src/sqlite-writer-admission.mjs';
import { createAdvisoryTickClock } from '../src/sqlite-admission-clock.mjs';
import { createExecutionContext, requireExecutionBudget } from '../src/execution-context.mjs';

const KEY = 'writerAdmission.v1';
const T0 = 100_000_000_000n;
const NS_PER_MS = 1_000_000n;
const host = createHash('sha256').update(hostname()).digest('hex');
const originalParse = JSON.parse;

function fail(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details !== undefined) error.details = details;
  throw error;
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-writer-cache-'));
  const filename = join(directory, 'queue.sqlite');
  const realNow = performance.now.bind(performance);
  const time = { tick: T0, mono: 1000, sampledTicks: [], sampledMono: [] };
  let db, peer;
  const acquired = new Set();
  const f = { time, onRead: null, onExec: null, registeredText: null, sql: [], acquired };
  let complete = false;
  f.markComplete = () => { complete = true; };
  t.after(() => {
    f.onRead = null; f.onExec = null;
    const failures = [];
    function attempt(step, work) {
      try { work(); return true; }
      catch (error) { failures.push({ step, error }); return false; }
    }
    for (const ticket of acquired) attempt('forget-owned-ticket', () => f.admission?.forget(ticket));
    attempt('rollback-owned-transaction', () => {
      if (db?.isTransaction) db.exec('ROLLBACK');
    });
    // Each close is attempted independently, even if rollback or the other
    // close failed. A returned native close is the evidence for that handle.
    const peerClosed = peer === undefined || attempt('close-peer', () => peer.close());
    const dbClosed = db === undefined || attempt('close-owned-database', () => db.close());
    attempt('restore-test-mocks', () => t.mock.restoreAll());
    let removed = false;
    if (complete && peerClosed && dbClosed && failures.length === 0) {
      removed = attempt('remove-completed-owned-fixture', () =>
        rmSync(directory, { recursive: true, force: true }));
    }
    if (!removed) t.diagnostic('RETAINED_WRITER_CACHE_FIXTURE ' + directory);
    if (failures.length) {
      const error = new AggregateError(failures.map(item => item.error),
        'Writer-cache fixture teardown failed; retained ' + directory);
      error.fixtureDirectory = directory;
      error.steps = failures.map(item => item.step);
      throw error;
    }
  });
  t.mock.method(process.hrtime, 'bigint', () => {
    time.sampledTicks.push(time.tick);
    return time.tick;
  });
  t.mock.method(performance, 'now', () => {
    time.sampledMono.push(time.mono);
    return time.mono;
  });
  db = new DatabaseSync(filename);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA synchronous=FULL');
  db.exec('PRAGMA busy_timeout=0');
  db.exec('CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
  db.exec('CREATE TABLE domain_sentinel(id INTEGER PRIMARY KEY,value TEXT NOT NULL)');
  db.prepare('INSERT INTO domain_sentinel VALUES (?,?)').run(1, 'unchanged');
  peer = new DatabaseSync(filename);
  peer.exec('PRAGMA synchronous=FULL');
  peer.exec('PRAGMA busy_timeout=0');

  f.db = db; f.peer = peer;
  f.raw = () => db.prepare('SELECT value FROM meta WHERE key=?').get(KEY)?.value;
  f.replace = text => {
    peer.exec('BEGIN IMMEDIATE');
    try {
      peer.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(KEY, text);
      peer.exec('COMMIT');
    } catch (cause) {
      if (peer.isTransaction) peer.exec('ROLLBACK');
      throw cause;
    }
  };
  f.seed = tickets => {
    const text = JSON.stringify({ version: 1, tickets });
    f.replace(text);
    return text;
  };
  f.control = () => {
    const budget = createExecutionContext({ deadlineMs: 5000 }, { now: realNow });
    const state = { expired: false, samples: 0, identities: 0 };
    const operationContext = {
      remainingMs() {
        assert.strictEqual(this, operationContext);
        state.samples++;
        return state.expired ? 0 : budget.remainingMs();
      },
    };
    return {
      state, operationContext,
      beforeQuery() { requireExecutionBudget(operationContext); },
      checkIdentity() { state.identities++; },
    };
  };
  // This facade never fabricates a SQL result or intercepts an error. Hooks
  // observe successful native return values, on this one owned connection.
  const port = {
    get isTransaction() { return db.isTransaction; },
    exec(sql, ...args) {
      const result = Reflect.apply(db.exec, db, [sql, ...args]);
      f.sql.push(sql);
      if (sql === 'COMMIT' && f.registeredText === null) f.registeredText = f.raw();
      f.onExec?.(sql);
      return result;
    },
    prepare(sql) {
      const statement = db.prepare(sql);
      if (sql === 'SELECT value FROM meta WHERE key=?') {
        return {
          get(...args) {
            const result = Reflect.apply(statement.get, statement, args);
            if (args[0] === KEY) f.onRead?.(result?.value);
            return result;
          },
        };
      }
      return statement;
    },
  };
  f.admission = createSqliteWriterAdmission(port, {
    error: fail,
    setBusyTimeout(value) {
      assert.ok(Number.isInteger(value) && value >= 0);
      db.exec('PRAGMA busy_timeout=' + value);
    },
  });
  f.ticket = (remainingMs = 1000, extra = {}) => ({
    id: randomUUID(), owner: randomUUID(), host, pid: process.pid,
    ...createAdvisoryTickClock(host).fields(remainingMs), ...extra,
  });
  f.acquire = control => {
    const ticket = f.admission.acquire(control);
    acquired.add(ticket);
    return ticket;
  };
  f.commit = (ticket, control) => {
    f.admission.complete(ticket, control);
    db.exec('COMMIT');
    f.admission.forget(ticket);
    acquired.delete(ticket);
  };
  f.assertDomainUnchanged = () => {
    assert.deepEqual(db.prepare('SELECT id,value FROM domain_sentinel ORDER BY id').all().map(r => ({ ...r })),
      [{ id: 1, value: 'unchanged' }]);
  };
  return f;
}

test('Unchanged committed queue text is parsed once across acquisition and completion', { concurrency: false }, t => {
  const f = fixture(t), control = f.control();
  let queueParses = 0, readsOfRegisteredText = 0;
  f.onRead = text => {
    if (f.registeredText !== null && text === f.registeredText) readsOfRegisteredText++;
  };
  t.mock.method(JSON, 'parse', function (...args) {
    if (f.registeredText !== null && args[0] === f.registeredText) queueParses++;
    return Reflect.apply(originalParse, this, args);
  });
  const ticket = f.acquire(control);
  assert.equal(dbQueue(f)[0].id, ticket.id);
  f.commit(ticket, control);
  assert.equal(f.raw(), undefined);
  assert.equal(f.db.isTransaction, false);
  assert.ok(readsOfRegisteredText >= 3, 'Each observation must still execute native SELECT.');
  assert.ok(control.state.samples > 0 && control.state.identities >= 2);
  f.assertDomainUnchanged();
  // The only intended failing assertion on the uncached baseline: it parses
  // three times. The baseline must satisfy all safety assertions above.
  assert.equal(queueParses, 1, 'QUEUE_CACHE_PARSE_ONCE');
  f.markComplete();
});

function dbQueue(f) {
  const text = f.raw();
  return text === undefined ? [] : Reflect.apply(originalParse, JSON, [text]).tickets;
}

test('Unchanged queue observations still age a head and refresh a process absence probe', { concurrency: false }, t => {
  const f = fixture(t), control = f.control();
  const probePid = 2_000_000_000;
  const head = f.ticket(2), next = f.ticket(5000, { pid: probePid });
  f.seed([head, next]);
  const realKill = process.kill;
  let probes = 0, absent = false, sameReads = 0, secondHeadReads = 0;
  // Controlled external signal-0 evidence, never a signal to an unrelated PID.
  t.mock.method(process, 'kill', function (pid, signal, ...args) {
    if (pid !== probePid || signal !== 0) return Reflect.apply(realKill, this, [pid, signal, ...args]);
    probes++;
    if (absent) { const error = new Error('Controlled process absence'); error.code = 'ESRCH'; throw error; }
    return true;
  });
  f.onRead = text => {
    if (text === f.registeredText && ++sameReads === 2) {
      f.time.tick = T0 + 4n * NS_PER_MS;
      f.time.mono = head.clockDomain === null ? 61_001 : 1001;
    }
    if (typeof text === 'string' && !text.includes(head.id) && text.includes(next.id) && ++secondHeadReads === 2) {
      f.time.mono += 11;
      absent = true;
    }
  };
  const ticket = f.acquire(control);
  assert.ok(sameReads >= 2, 'The clock advances after identical native row observations.');
  assert.ok(probes >= 2, 'An earlier live process observation must not remain cached.');
  assert.ok(absent);
  assert.deepEqual(dbQueue(f).map(x => x.id), [ticket.id]);
  f.commit(ticket, control);
  assert.equal(f.raw(), undefined);
  f.assertDomainUnchanged();
  f.markComplete();
});

test('A regressing clock remains uncertain despite a later large tick and cached valid text', { concurrency: false }, t => {
  const f = fixture(t), control = f.control(), head = f.ticket(1000);
  const before = f.seed([head]);
  let reads = 0;
  f.onRead = text => {
    if (text !== f.registeredText) return;
    reads++;
    if (reads === 2) { f.time.tick = T0 - 1n; f.time.mono = 999; }
    if (reads === 3) { f.time.tick = T0 + 10_000n * NS_PER_MS; f.time.mono = 1001; }
    if (reads === 4) control.state.expired = true;
  };
  assert.throws(() => f.acquire(control), { code: 'RUN_DEADLINE_EXCEEDED' });
  assert.ok(reads >= 4);
  if (head.clockDomain !== null) {
    assert.ok(f.time.sampledTicks.includes(T0 - 1n));
    // A detected regression disables shared reads; it must not become healthy again.
    assert.equal(f.time.tick, T0 + 10_000n * NS_PER_MS);
  }
  assert.ok(f.time.sampledMono.includes(999) && f.time.sampledMono.includes(1001));
  assert.equal(f.raw(), before, 'Only the refused caller ticket is cleaned; the uncertain head stays byte-exact.');
  assert.equal(f.db.isTransaction, false);
  assert.equal(f.sql.some(sql => sql.startsWith('SAVEPOINT shift_writer_domain_')), false);
  f.assertDomainUnchanged();
  f.markComplete();
});

test('Changed corrupt native text is refused and a later valid value is independently accepted', { concurrency: false }, t => {
  const f = fixture(t), control = f.control(), head = f.ticket(1000);
  const before = f.seed([head]), corrupt = '{"version":1,"tickets":[null]}';
  let reads = 0, changed = false;
  f.onRead = text => {
    if (text === f.registeredText && ++reads === 2) {
      assert.equal(f.db.isTransaction, false);
      f.replace(corrupt); // A separate genuine SQLite writer commits different bytes.
      changed = true;
    }
  };
  assert.throws(() => f.acquire(control), error => error.code === 'BACKEND_ERROR');
  assert.ok(changed);
  assert.equal(f.raw(), corrupt, 'Refusal cannot replace independently committed corrupt metadata.');
  assert.equal(f.db.isTransaction, false);
  assert.equal(f.sql.some(sql => sql.startsWith('SAVEPOINT shift_writer_domain_')), false);
  f.assertDomainUnchanged();

  f.onRead = null;
  f.replace(before);
  f.time.tick = T0 + 10_000n * NS_PER_MS;
  if (head.clockDomain === null) f.time.mono = 61_001;
  const freshControl = f.control(), ticket = f.acquire(freshControl);
  assert.deepEqual(dbQueue(f).map(x => x.id), [ticket.id]);
  f.commit(ticket, freshControl);
  assert.equal(f.raw(), undefined);
  f.assertDomainUnchanged();
  f.markComplete();
});

test('A full-queue rollback cannot publish a phantom durable observation into later cached reads', { concurrency: false }, t => {
  const f = fixture(t);
  const tickets = Array.from({ length: 1024 }, () => f.ticket(5000, { host: 'f'.repeat(64) }));
  const before = f.seed(tickets);
  const first = f.control();
  assert.throws(() => f.acquire(first), { code: 'STORE_BUSY' });
  assert.equal(f.raw(), before);
  assert.equal(f.db.isTransaction, false);
  assert.equal(dbQueue(f)[0].recoveryObservation, undefined);

  // Shared time can age an incorrectly retained tentative marker, while local
  // observation age remains zero. A correct fresh copy only attempts a new
  // marker, still refuses full capacity, and rolls that tentative change back.
  f.time.tick = T0 + 60_001n * NS_PER_MS;
  const second = f.control();
  f.onExec = sql => { if (sql === 'COMMIT') second.state.expired = true; };
  assert.throws(() => f.acquire(second), { code: 'STORE_BUSY' });
  assert.equal(f.raw(), before);
  assert.equal(f.db.isTransaction, false);
  assert.ok(f.sql.filter(sql => sql === 'ROLLBACK').length >= 2);
  assert.equal(f.sql.some(sql => sql.startsWith('SAVEPOINT shift_writer_domain_')), false);
  assert.equal(f.sql.some(sql => sql === 'COMMIT'), false);
  f.assertDomainUnchanged();
  if (tickets[0].clockDomain === null) {
    t.diagnostic('Unknown runtime counter: full-queue rollback covered; shared-clock marker branch is unavailable.');
  }
  f.markComplete();
});
