import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir, hostname } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store.mjs';
import { createAdvisoryTickClock } from '../src/sqlite-admission-clock.mjs';
import { assertPlannedSqliteTrace } from './support/sqlite-planned-admission-observer.mjs';

const KEY = 'writerAdmission.v1';
const T0 = 100_000_000_000n;
const NS_PER_MS = 1_000_000n;
const host = createHash('sha256').update(hostname()).digest('hex');
const currentDomain = createAdvisoryTickClock(host).fields(5000).clockDomain;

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
function queue(state) {
  const rows = state.tables.meta.filter(row => row.key === KEY);
  assert.ok(rows.length <= 1);
  return rows.length ? JSON.parse(rows[0].value) : null;
}
function withoutAdmission(state) {
  const result = structuredClone(state);
  result.tables.meta = result.tables.meta.filter(row => row.key !== KEY);
  return result;
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-durable-observation-'));
  const settings = { dbPath: join(directory, 'coordination.sqlite'), projectId: 'durable-observation-fixture' };
  const actor = { sessionUuid: randomUUID(), name: 'Durable observation fixture', role: null };
  const children = new Set();
  let completed = false;
  t.after(async () => {
    for (const child of [...children]) {
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await new Promise(resolve => child.once('close', resolve));
    }
    if (completed) rmSync(directory, { recursive: true, force: true });
    else t.diagnostic('RETAINED_DURABLE_FIXTURE ' + JSON.stringify({ directory }));
  });
  const seed = openStore({ ...settings, initialize: true });
  try {
    seed.createTask({ id: 'target', title: 'One owned target', acceptance: 'Preserve original history.' },
      { actor, requestId: randomUUID() });
  } finally { seed.close(); }
  const before = logicalState(settings.dbPath);
  assert.equal(queue(before), null);
  return { settings, actor, children, before, markComplete() { completed = true; } };
}

function insertSyntheticHead(f, ticket) {
  const db = new DatabaseSync(f.settings.dbPath);
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare('INSERT INTO meta(key,value) VALUES (?,?)')
      .run(KEY, JSON.stringify({ version: 1, tickets: [ticket] }));
    db.exec('COMMIT');
  } catch (cause) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw cause;
  } finally { db.close(); }
}

function invokeFreshProcess(f, { tick, expireAfterRegistration }) {
  const requestId = randomUUID();
  const executable = fileURLToPath(new URL('./support/sqlite-writer-durable-observation-child.mjs', import.meta.url));
  const child = spawn(process.execPath, [executable], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  f.children.add(child);
  return new Promise((resolve, reject) => {
    let response = null, messages = 0, exit = null, failure = null, stdout = '', stderr = '';
    const timeout = setTimeout(() => {
      failure = new Error('The owned fresh-client process did not finish within its test cleanup bound.');
      child.kill(); // This test's exact child handle only, never a foreign process.
    }, 15000);
    child.stdout.on('data', data => { stdout += data; });
    child.stderr.on('data', data => { stderr += data; });
    child.on('message', value => { messages++; response = value; });
    child.on('error', cause => { failure = cause; });
    child.once('exit', (code, signal) => { exit = { code, signal }; });
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      f.children.delete(child);
      if (failure) return reject(failure);
      try {
        assert.deepEqual(exit, { code: 0, signal: null }, stderr);
        assert.equal(code, 0, stderr);
        assert.equal(signal, null);
        assert.equal(messages, 1);
        assert.equal(response?.schema, 'test.durable-observation-child.v1');
        assert.equal(response?.fixtureFailure, undefined, JSON.stringify(response));
        assert.equal(response.pid, child.pid);
        assert.equal(response.requestId, requestId);
        assert.equal(response.controlledTick, tick.toString());
        assert.equal(response.originalDeadlineMs, 5000);
        assert.ok(response.trace.budgetSamples > 0);
        assert.equal(response.hooks, 1);
        assertPlannedSqliteTrace(response.trace);
        resolve({ ...response, actualProcess: { pid: child.pid, exit, close: { code, signal } }, stdout, stderr });
      } catch (cause) { reject(cause); }
    });
    child.send({
      kind: 'durable-observation-fixture', settings: f.settings, actor: f.actor,
      requestId, tick: tick.toString(), expireAfterRegistration,
    }, cause => { if (cause) failure = cause; });
  });
}

function assertDefiniteExpired(result) {
  assert.equal(result.failure?.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(result.outcome, null);
  assert.equal(result.trace.expiryDisclosed, true);
  assert.equal(result.contextExpired, true);
  assert.equal(result.remainingAfterCall, 0);
  assert.equal(result.trace.domainStarts, 0);
  assert.equal(result.trace.registrationCommits, 1, 'Expiry follows the one actual queue registration COMMIT.');
  assert.equal(result.trace.cancellationCommits, 1, 'The expired request removes only its own registered ticket.');
  assert.equal(result.trace.domainCommits, 0);
  const registration = result.trace.phases.find(phase => phase.phase === 'registration');
  assert.equal(result.trace.expiryRegistration.writer, registration.writer);
  assert.equal(result.trace.expiryRegistration.ownNonce, registration.queue.tickets.at(-1).id);
}
function assertFreshProcesses(results) {
  assert.equal(new Set(results.map(row => row.freshProcessNonce)).size, results.length);
  assert.equal(new Set(results.map(row => row.requestId)).size, results.length,
    'Each closed client has a distinct public request; there is no blind retry.');
  for (const result of results) {
    assert.equal(result.actualProcess.exit.code, 0);
    assert.equal(result.actualProcess.close.code, 0);
  }
}
function assertCompleted(f, result, refused) {
  assert.equal(result.failure, null);
  assert.equal(result.trace.expiryDisclosed, false);
  assert.equal(result.outcome.replayed, false);
  assert.equal(result.outcome.result.revision, 2);
  assert.deepEqual(result.outcome.result.target, { kind: 'task', id: 'target' });
  assert.equal(result.outcome.result.operation, 'comment');
  assert.equal(Object.hasOwn(result.outcome.result, 'task'), false);
  assert.equal(Object.hasOwn(result.outcome.result, 'request'), false);
  assert.equal(result.trace.registrationCommits, 1);
  assert.equal(result.trace.domainCommits, 1);
  assert.equal(result.trace.cancellationCommits, 0);
  assert.equal(result.outcome.result.eventSeq, 2);
  assert.equal(queue(logicalState(f.settings.dbPath)), null);
  const verify = openStore({ ...f.settings, initialize: false });
  try {
    const task = verify.getTask('target');
    assert.equal(task.revision, 2);
    assert.equal(task.comments.length, 1);
    assert.equal(result.outcome.result.result.commentId, task.comments[0].id);
    for (const old of refused) assert.equal(verify.getRequest(old.requestId), null);
    assert.deepEqual(verify.getRequest(result.requestId).result, result.outcome.result);
    assert.equal(verify.events().items.length, 2);
  } finally { verify.close(); }
}

for (const mismatch of ['foreign-domain', 'foreign-host', 'future-epoch']) {
  test('Durable ' + mismatch + ' head observation survives fresh processes without early pruning or budget renewal',
    { timeout: 45000 }, async t => {
      const f = fixture(t);
      const registered = mismatch === 'future-epoch'
        ? T0 + 120_000n * NS_PER_MS : T0 - 3_000n * NS_PER_MS;
      const ticket = {
        id: randomUUID(), owner: randomUUID(), host: mismatch === 'foreign-host' ? 'f'.repeat(64) : host,
        // The parent is actually alive; ESRCH and own-local nonce shortcuts cannot explain pruning.
        pid: process.pid, clockDomain: mismatch === 'foreign-domain' ? 'test/unshared-counter/ns-v1' : currentDomain,
        registeredTick: registered.toString(),
        expiryTick: (registered + 2n * NS_PER_MS).toString(),
      };
      if (ticket.clockDomain === null) {
        ticket.registeredTick = null;
        ticket.expiryTick = null;
      }
      insertSyntheticHead(f, ticket);
      const first = await invokeFreshProcess(f, { tick: T0, expireAfterRegistration: true });
      assertDefiniteExpired(first);
      const firstState = logicalState(f.settings.dbPath);
      assert.deepEqual(withoutAdmission(firstState), f.before);
      const firstHead = queue(firstState).tickets;
      assert.equal(firstHead.length, 1);
      assert.equal(firstHead[0].id, ticket.id);

      if (currentDomain === null) {
        // Unknown runtime families must not manufacture a trusted tick domain.
        // This branch is conservative behavior coverage, not persisted recovery.
        assert.equal(first.clockFields.clockDomain, null);
        assert.equal(firstHead[0].recoveryObservation, undefined);
        const later = await invokeFreshProcess(f, {
          tick: T0 + 60_001n * NS_PER_MS, expireAfterRegistration: true,
        });
        assertDefiniteExpired(later);
        assert.deepEqual(logicalState(f.settings.dbPath), firstState);
        assertFreshProcesses([first, later]);
        f.markComplete();
        return;
      }

      const marker = firstHead[0].recoveryObservation;
      assert.equal(marker.version, 1);
      assert.equal(marker.host, host);
      assert.equal(marker.clockDomain, currentDomain);
      assert.equal(marker.firstTick, T0.toString());
      assert.equal(marker.core, JSON.stringify([
        ticket.id, ticket.owner, ticket.host, ticket.pid, ticket.clockDomain,
        ticket.registeredTick, ticket.expiryTick,
      ]));
      const second = await invokeFreshProcess(f, {
        tick: T0 + 60_000n * NS_PER_MS, expireAfterRegistration: true,
      });
      assertDefiniteExpired(second);
      assert.deepEqual(logicalState(f.settings.dbPath), firstState,
        'A fresh process must retain the exact first durable observation and every SQLite row before 60,001 ms.');
      const third = await invokeFreshProcess(f, {
        tick: T0 + 60_001n * NS_PER_MS, expireAfterRegistration: false,
      });
      assertFreshProcesses([first, second, third]);
      assertCompleted(f, third, [first, second]);
      f.markComplete();
    });
}

test('Compatible unexpired head uses its original shared expiry without a durable recovery marker',
  { timeout: 45000 }, async t => {
    const f = fixture(t);
    const ticket = {
      id: randomUUID(), owner: randomUUID(), host, pid: process.pid, clockDomain: currentDomain,
      registeredTick: currentDomain === null ? null : T0.toString(),
      expiryTick: currentDomain === null ? null : (T0 + 60_001n * NS_PER_MS).toString(),
    };
    insertSyntheticHead(f, ticket);
    const initial = logicalState(f.settings.dbPath);
    const first = await invokeFreshProcess(f, { tick: T0, expireAfterRegistration: true });
    assertDefiniteExpired(first);
    assert.deepEqual(logicalState(f.settings.dbPath), initial);
    const second = await invokeFreshProcess(f, {
      tick: T0 + 60_000n * NS_PER_MS, expireAfterRegistration: true,
    });
    assertDefiniteExpired(second);
    assert.deepEqual(logicalState(f.settings.dbPath), initial,
      'No marker, no early pruning, and no changes to any domain or metadata row.');
    if (currentDomain === null) {
      assert.equal(first.clockFields.clockDomain, null);
      assert.equal(second.clockFields.clockDomain, null);
      assertFreshProcesses([first, second]);
      f.markComplete();
      return;
    }
    const third = await invokeFreshProcess(f, {
      tick: T0 + 60_001n * NS_PER_MS, expireAfterRegistration: false,
    });
    assertFreshProcesses([first, second, third]);
    assertCompleted(f, third, [first, second]);
    f.markComplete();
  });
