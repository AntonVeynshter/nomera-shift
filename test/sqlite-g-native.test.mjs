import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { canonicalJson } from '../src/canonical-json.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { createAdmission } from '../src/sqlite-g/admission.mjs';
import { withProtocolNamespace } from '../src/sqlite-g/protocol.mjs';

// Trusted prepared native inputs are used; these cases establish no Store auth,
// benchmark, independent acceptance, public import-option or live-install claim.
const entry = fileURLToPath(new URL('../src/sqlite-g/dispatcher-entry.mjs', import.meta.url));
const PROJECT = 'g-native-owned';
const ACTOR = { sessionUuid: '22222222-2222-4222-8222-222222222222', name: 'G native fixture', role: null };
const START = Date.now();
const AT = new Date(START).toISOString();
const TTL = 24 * 60 * 60 * 1000;
const clone = value => structuredClone(value);
const hash = value => createHash('sha256').update(value).digest('hex');
const code = expected => error => error?.code === expected;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const waitWord = new Int32Array(new SharedArrayBuffer(4));

function context(ms = 5000) {
  return createExecutionContext({ deadlineMs: ms });
}
function options(ms = 5000) { return { operationContext: context(ms) }; }
async function until(predicate, ms, description) {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() >= end) throw new Error(description);
    await pause(10);
  }
}
function observeDuringNative(predicate, operationContext, description) {
  // Only an independently running Worker can publish this observation while
  // native synchronous work owns the main thread. This never pumps callbacks.
  while (!predicate()) {
    const remaining = operationContext.remainingMs();
    assert.ok(remaining > 0, description);
    Atomics.wait(waitWord, 0, 0, Math.min(10, remaining));
  }
}
function ownedChild(args) {
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const record = { child, pid: child.pid, stdout: '', stderr: '', messages: [], exit: null };
  let line = '';
  child.stdout.on('data', chunk => {
    const text = String(chunk); record.stdout += text; line += text;
    for (;;) {
      const split = line.indexOf('\n');
      if (split < 0) break;
      const value = line.slice(0, split); line = line.slice(split + 1);
      try { record.messages.push(JSON.parse(value)); } catch { /* preserve original stdout */ }
    }
  });
  child.stderr.on('data', chunk => { record.stderr += String(chunk); });
  child.on('error', error => { record.spawnError = String(error); });
  record.closed = new Promise(resolve => child.once('close', (exitCode, signal) => {
    record.exit = { code: exitCode, signal }; resolve(record.exit);
  }));
  return record;
}
async function stopOwned(record) {
  if (record.exit !== null) return;
  record.child.kill('SIGTERM'); // Only this retained child handle, never a discovered PID.
  try { await until(() => record.exit !== null, 3000, 'Owned dispatcher did not close'); }
  catch {
    record.child.kill('SIGKILL');
    await until(() => record.exit !== null, 3000, 'Owned dispatcher close remains unconfirmed');
  }
}
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(process.env.NOMERA_SHIFT_TEST_FIXTURE_ROOT || os.tmpdir(), 'shift-g-native-'));
  const clients = new Set(), closedClients = new Set(), handles = [], tokens = [], children = [], channels = new Map();
  let clock = START;
  t.diagnostic('owned fixture ' + directory);
  const f = {
    directory,
    filename(name = 'authority.sqlite') { return path.join(directory, name); },
    setClock(value) { clock = value; },
    config(name = 'authority.sqlite') {
      if (!channels.has(name)) {
        const id = randomUUID(), own = path.join(directory, 'transport-' + id);
        fs.mkdirSync(own);
        channels.set(name, withProtocolNamespace({
          endpoint: process.platform === 'win32' ? '\\\\.\\pipe\\shift-g-native-' + id : path.join(own, 'g.sock'),
          scope: 'owned-native:' + id,
          queueDirectory: path.join(own, 'tickets'), markerPath: path.join(own, 'launcher.json'), launch: false,
        }));
      }
      return channels.get(name);
    },
    open(name = 'authority.sqlite', { readOnly = false, current = false, cleanupDetails } = {}) {
      const client = createSqliteClient({
        dbPath: f.filename(name), projectId: PROJECT, readOnly, now: () => clock,
        ...(cleanupDetails ? { cleanupDetails } : {}),
        ...(current ? {} : { writeAdmission: { strategy: 'g', transport: f.config(name) } }),
      });
      clients.add(client);
      return client;
    },
    close(client) {
      if (!closedClients.has(client)) {
        client.close(options());
        closedClients.add(client);
      }
    },
    bridge(name = 'authority.sqlite') {
      const handle = createAdmission(f.config(name)); handles.push(handle); return handle;
    },
    acquire(handle, operationContext = context()) {
      const token = handle.acquire(operationContext); tokens.push(token); return token;
    },
    release(token) {
      // These explicit blockers themselves never execute native/domain writes.
      const outcome = token.release({ writerReleased: true, effect: 'not-committed' });
      assert.equal(outcome.writerReleased, true);
      assert.equal(outcome.localSettled, true, 'Owned blocker must settle locally');
      return outcome;
    },
    async dispatcher(name = 'authority.sqlite') {
      const config = f.config(name);
      const record = ownedChild([entry, config.endpoint, config.scope]); children.push(record);
      await until(() => record.messages.some(value => value?.event === 'ready') || record.exit !== null || record.spawnError,
        5000, 'Owned dispatcher did not bind: ' + record.stderr);
      const ready = record.messages.find(value => value?.event === 'ready');
      assert.ok(ready, 'Owned dispatcher failed to bind: ' + JSON.stringify(record.exit) + record.stderr);
      assert.equal(ready.endpoint, config.endpoint); assert.equal(ready.scope, config.scope);
      assert.equal(ready.pid, record.pid);
      return record;
    },
  };
  t.after(async () => {
    const failures = [];
    for (const token of tokens) {
      try { f.release(token); } catch (error) { failures.push(String(error)); }
    }
    for (const client of clients) {
      try {
        f.close(client);
        const state = client.writeAdmissionStatus();
        assert.equal(state.held, null, 'Native writer remains held after explicit close');
        if (state.transport?.workerStarted)
          await until(() => client.writeAdmissionStatus().transport.workerExitObserved,
            3000, 'Native client Worker exit was not observed');
      } catch (error) { failures.push(String(error)); }
    }
    for (const handle of handles) {
      try {
        const state = handle.close();
        assert.equal(state.closed, true);
        if (state.workerStarted)
          await until(() => handle.inspect().workerExitObserved, 3000, 'Owned blocker Worker exit was not observed');
      } catch (error) { failures.push(String(error)); }
    }
    for (const child of children) {
      try { await stopOwned(child); } catch (error) { failures.push(String(error)); }
      t.diagnostic(JSON.stringify({ ownedPid: child.pid, exit: child.exit, messages: child.messages,
        stdout: child.stdout, stderr: child.stderr, spawnError: child.spawnError }));
    }
    if (failures.length === 0) fs.rmSync(directory, { recursive: true, force: true });
    else t.diagnostic('Retained own fixture after incomplete cleanup: ' + directory);
    assert.deepEqual(failures, []);
    assert.equal(fs.existsSync(directory), false);
  });
  return f;
}
function task(id) {
  return {
    id, projectId: PROJECT, title: 'Native task ' + id, source: null, revision: 1, state: 'open',
    priority: 2, role: null, resource: null, dependencies: [],
    acceptance: { criterion: 'Verify the new native admission boundary', requiresAuthorAcceptance: false },
    assignment: null, assignmentGeneration: 0, comments: [], run: null, runHistory: [],
    blocker: null, nextAction: null, currentTechnicalReview: null, createdAt: AT, updatedAt: AT,
  };
}
function prepared(client, id, requestId = 'create-' + id) {
  const value = task(id);
  const view = client.call('snapshot', { projection: 'selected', fullTaskIds: [id] });
  const before = view.tasks.find(entry => entry.task.id === id);
  const requestCanonical = canonicalJson({
    projectId: PROJECT, operation: 'create', targetId: null, actor: clone(ACTOR),
    expectedRevision: null, assignmentId: null, input: {},
  });
  const event = {
    seq: view.ledger.seq + 1, id: 'event-' + requestId, projectId: PROJECT, taskId: id,
    action: 'create', at: AT, actor: clone(ACTOR), beforeRevision: before?.task.revision ?? 0,
    afterRevision: value.revision,
    details: { requestId, stateBefore: before?.task.state ?? null, stateAfter: value.state,
      assignmentBefore: before?.task.assignment?.id ?? null, assignmentAfter: null },
  };
  return {
    expectedLedger: clone(view.ledger),
    target: { id, task: value, expectedNativeRevision: before?.nativeRevision ?? null },
    readGuards: [], resourceChanges: [], event,
    receipt: { requestId, digest: hash(requestCanonical), operation: 'create', at: AT,
      requestCanonical, result: { requestId, eventSeq: event.seq, task: clone(value) } },
  };
}
function logicalState(filename) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const schema = db.prepare("SELECT name,type,sql FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' ORDER BY type,name")
      .all().map(row => JSON.parse(JSON.stringify(row)));
    const tables = {};
    for (const row of schema.filter(row => row.type === 'table')) {
      const quoted = '"' + row.name.replaceAll('"', '""') + '"';
      tables[row.name] = db.prepare('SELECT * FROM ' + quoted).all()
        .map(value => JSON.parse(JSON.stringify(value)))
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b), 'en'));
    }
    return { schema, tables };
  } finally { db.close(); }
}
function writerOracle(filename, expectedAvailable) {
  const db = new DatabaseSync(filename, { timeout: 0 });
  let began = false;
  try {
    if (expectedAvailable) {
      db.exec('BEGIN IMMEDIATE'); began = true;
    } else {
      assert.throws(() => db.exec('BEGIN IMMEDIATE'), error => error?.code === 'ERR_SQLITE_ERROR' &&
        [5, 6].includes(Number(error.errcode) & 255), 'A separate native connection must see the held writer');
    }
  } finally {
    if (began) db.exec('ROLLBACK');
    db.close();
  }
}
function journal(filename) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try { return db.prepare('PRAGMA journal_mode').get().journal_mode; }
  finally { db.close(); }
}
function setDeleteJournal(filename) {
  const db = new DatabaseSync(filename);
  try {
    assert.equal(db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
    assert.equal(db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode, 'delete');
  } finally { db.close(); }
}
function assertCommitted(client, evidence = 'commit-returned') {
  const state = client.writeAdmissionStatus();
  assert.equal(state.held, null);
  assert.equal(state.last.evidence.kind, evidence);
  assert.equal(state.last.settlement.effect, 'committed');
  assert.equal(state.last.settlement.writerReleased, true);
  return state;
}

test('G encloses actual initialization, direct and nested planned commits, and native close releases the physical writer', async t => {
  const f = fixture(t);
  await f.dispatcher();
  const client = f.open();
  assert.equal(client.writeAdmissionStatus().strategy, 'g');
  assert.equal(client.writeAdmissionStatus().transport.workerStarted, false);
  assert.equal(fs.existsSync(f.filename()), false);
  client.call('init', {}, options());
  assertCommitted(client);
  assert.equal(client.writeAdmissionStatus().last.kind, 'initialize/import');
  const first = prepared(client, 'direct');
  const direct = client.call('commit', first, options());
  assertCommitted(client);
  const operationContext = context();
  let ownedOperation;
  const nested = client.transaction(() => {
    ownedOperation = client.writeAdmissionStatus().held.operationId;
    const one = client.call('commit', prepared(client, 'nested-one'));
    assert.equal(client.writeAdmissionStatus().held.operationId, ownedOperation);
    const two = client.transaction(() => client.call('commit', prepared(client, 'nested-two')));
    assert.equal(client.writeAdmissionStatus().held.operationId, ownedOperation,
      'Nested native operations reuse the outer logical turn');
    writerOracle(f.filename(), false);
    return [one, two];
  }, { operationContext, plannedWrite: true });
  assertCommitted(client);
  assert.equal(client.call('events').events.length, 3);
  const expected = [direct.result, ...nested.map(result => result.result)];
  f.close(client);
  assert.equal(client.writeAdmissionStatus().last.evidence.kind, 'close-returned');
  writerOracle(f.filename(), true); // A genuine third native connection after close, not JS.isOpen.

  const reopened = f.open('authority.sqlite', { readOnly: true });
  for (const result of expected)
    assert.deepEqual(reopened.call('getRequest', { requestId: result.requestId }).receipt.result, result);
  assert.equal(reopened.call('snapshot').ledger.seq, 3);
  assert.equal(reopened.writeAdmissionStatus().transport.workerStarted, false);
  f.close(reopened);
  assert.equal(reopened.writeAdmissionStatus().transport.workerStarted, false);
});

test('queued G cancellation consumes the original native budget without writes, while read-only and omitted-selector paths remain available', async t => {
  const f = fixture(t);
  await f.dispatcher();
  const current = f.open('authority.sqlite', { current: true });
  assert.equal(current.writeAdmissionStatus().strategy, 'current');
  assert.equal(current.writeAdmissionStatus().transport, null);
  current.call('init');
  current.call('commit', prepared(current, 'seed'));
  const client = f.open();
  client.call('export', {}, options()); // Warm only its actual open/Worker before the queued deadline.
  const reader = f.open('authority.sqlite', { readOnly: true });
  const pending = prepared(reader, 'queued');
  const blocker = f.acquire(f.bridge());
  try {
    assert.equal(blocker.route, 'G');
    assert.equal(reader.call('getTask', { taskId: 'seed' }).task.id, 'seed');
    assert.equal(reader.writeAdmissionStatus().transport.workerStarted, false);
    const before = logicalState(f.filename()), original = clone(pending);
    const operationContext = context(180);
    assert.throws(() => client.call('commit', pending, { operationContext }), code('RUN_DEADLINE_EXCEEDED'));
    assert.ok(operationContext.remainingMs() <= 0, 'The original deadline, not a renewed allowance, ended the wait');
    assert.deepEqual(pending, original);
    assert.deepEqual(logicalState(f.filename()), before);
    assert.equal(reader.call('getRequest', { requestId: pending.receipt.requestId }).receipt, null);
    assert.equal(client.writeAdmissionStatus().last.kind, 'transaction');
    assert.equal(client.writeAdmissionStatus().last.phase, 'admission-refused');
    current.call('commit', prepared(reader, 'current-path'), options());
    assert.equal(reader.call('getTask', { taskId: 'current-path' }).task.id, 'current-path');
    assert.equal(current.writeAdmissionStatus().transport, null);
  } finally { f.release(blocker); }
  const fresh = prepared(reader, 'queued');
  const committed = client.call('commit', fresh, options());
  assert.deepEqual(reader.call('getRequest', { requestId: fresh.receipt.requestId }).receipt.result, committed.result);
  assert.equal(client.writeAdmissionStatus().held, null);
});

test('real receipt-trigger rollback and known COMMIT survive their distinct G terminal paths, including owned dispatcher loss', async t => {
  const f = fixture(t);
  const dispatcher = await f.dispatcher();
  const client = f.open();
  client.call('init');
  const bad = prepared(client, 'rollback', 'receipt-trigger-refusal');
  const raw = new DatabaseSync(f.filename());
  try {
    raw.exec("CREATE TRIGGER owned_receipt_failure AFTER INSERT ON receipts " +
      "WHEN NEW.request_id='receipt-trigger-refusal' BEGIN SELECT RAISE(ABORT,'owned insertion refusal'); END");
  } finally { raw.close(); }
  const before = logicalState(f.filename());
  assert.throws(() => client.call('commit', bad, options()), code('BACKEND_ERROR'));
  assert.deepEqual(logicalState(f.filename()), before, 'The real SQL abort leaves no task, event or receipt fragment');
  assert.equal(client.writeAdmissionStatus().last.evidence.kind, 'rollback-returned');
  assert.equal(client.writeAdmissionStatus().last.settlement.effect, 'not-committed');
  writerOracle(f.filename(), true);
  const cleanup = new DatabaseSync(f.filename());
  try { cleanup.exec('DROP TRIGGER owned_receipt_failure'); } finally { cleanup.close(); }

  const reader = f.open('authority.sqlite', { readOnly: true });
  const good = prepared(reader, 'transport-lost');
  const operationContext = context();
  const committed = client.transaction(() => {
    const result = client.call('commit', good);
    assert.equal(client.writeAdmissionStatus().held.writerReleased, false);
    assert.equal(dispatcher.child.kill('SIGTERM'), true);
    observeDuringNative(() => client.writeAdmissionStatus().transport.transportLost,
      operationContext, 'Owned dispatcher loss was not published before the original native deadline');
    return result;
  }, { operationContext, plannedWrite: true });
  const terminal = assertCommitted(client);
  assert.equal(terminal.last.settlement.transportLost, true);
  assert.equal(terminal.last.settlement.remoteAcknowledged, false);
  assert.deepEqual(reader.call('getRequest', { requestId: good.receipt.requestId }).receipt.result, committed.result);
  assert.equal(reader.call('getTask', { taskId: 'transport-lost' }).task.id, 'transport-lost');
  assert.equal(reader.call('getTask', { taskId: 'rollback' }).task, null);
  await until(() => dispatcher.exit !== null, 3000, 'Owned dispatcher termination was not observed');
  t.diagnostic(JSON.stringify({ nativeCommit: terminal, ownedDispatcherExit: dispatcher.exit }));
  f.close(reader);
  f.close(client);
  writerOracle(f.filename(), true);
  const reopened = f.open('authority.sqlite', { readOnly: true });
  assert.deepEqual(reopened.call('getRequest', { requestId: good.receipt.requestId }).receipt.result, committed.result);
});

test('native import and persistent opening PRAGMAs wait for G before creating or changing the destination', async t => {
  const f = fixture(t);
  await f.dispatcher('source.sqlite');
  const source = f.open('source.sqlite');
  source.call('init');
  source.call('commit', prepared(source, 'portable'));
  const document = source.call('export'), original = clone(document);
  f.close(source);
  const name = 'new-parent/imported.sqlite';
  await f.dispatcher(name);
  const destination = f.open(name), blocker = f.acquire(f.bridge(name));
  try {
    assert.throws(() => destination.call('import', { data: document }, options(180)), code('RUN_DEADLINE_EXCEEDED'));
    assert.equal(fs.existsSync(f.filename(name)), false);
    assert.equal(fs.existsSync(path.dirname(f.filename(name))), false);
    assert.deepEqual(document, original);
  } finally { f.release(blocker); }
  assert.deepEqual(destination.call('import', { data: document }, options()), { projectId: PROJECT, imported: true });
  assertCommitted(destination);
  assert.equal(destination.writeAdmissionStatus().last.kind, 'initialize/import');
  assert.deepEqual(destination.call('export'), original);
  f.close(destination);
  writerOracle(f.filename(name), true);
  setDeleteJournal(f.filename(name));
  assert.equal(journal(f.filename(name)), 'delete');

  const opening = f.open(name), secondBlocker = f.acquire(f.bridge(name));
  try {
    assert.throws(() => opening.call('export', {}, options(180)), code('RUN_DEADLINE_EXCEEDED'));
    assert.equal(journal(f.filename(name)), 'delete', 'Refused G admission precedes persistent journal mutation');
    assert.equal(opening.writeAdmissionStatus().last.kind, 'open');
  } finally { f.release(secondBlocker); }
  assert.deepEqual(opening.call('export', {}, options()), original);
  assert.equal(journal(f.filename(name)), 'wal');
  assert.equal(opening.writeAdmissionStatus().last.evidence.kind, 'opening-statements-returned');
  assert.deepEqual(document, original);
});

test('maintenance releases logical and physical ownership for details, and its separate checkpoint respects G and the same deadline', async t => {
  const f = fixture(t);
  async function seeded(name) {
    f.setClock(START);
    await f.dispatcher(name);
    const seed = f.open(name);
    seed.call('init');
    seed.call('commit', prepared(seed, 'expired-' + name.replaceAll('.', '-')));
    f.close(seed);
    f.setClock(START + TTL + 1);
  }
  await seeded('maintenance.sqlite');
  let client, detailsCalls = 0;
  const bridge = f.bridge('maintenance.sqlite');
  client = f.open('maintenance.sqlite', {
    cleanupDetails({ operationContext, batchSize }) {
      detailsCalls++;
      assert.equal(batchSize, 128);
      assert.equal(client.writeAdmissionStatus().held, null);
      const token = f.acquire(bridge, operationContext);
      try {
        assert.equal(token.route, 'G');
        writerOracle(f.filename('maintenance.sqlite'), true);
      } finally { f.release(token); }
      return { removed: 0, hasMore: false, remainingBytes: 0 };
    },
  });
  const complete = client.call('cleanupReceipts', {}, options());
  assert.equal(detailsCalls, 1);
  assert.equal(complete.due, true);
  assert.equal(complete.complete, true);
  assert.equal(complete.removedCount, 1);
  assert.equal(complete.detailsKnown, true);
  assert.equal(complete.checkpoint.busy, 0);
  assert.deepEqual(complete.details, { removed: 0, hasMore: false, remainingBytes: 0 });
  assert.ok(['claim', 'delete', 'reclaim', 'checkpoint', 'release']
    .every(kind => complete.writerTimings.some(row => row.kind === kind && row.committed)));
  assert.equal(logicalState(f.filename('maintenance.sqlite')).tables.receipts.length, 0);
  f.close(client);
  writerOracle(f.filename('maintenance.sqlite'), true);

  // A different owned authority isolates the changed checkpoint admission gate;
  // this is not a replay of the successful pass or a mutation-latency benchmark.
  await seeded('checkpoint-blocked.sqlite');
  const checkpointBridge = f.bridge('checkpoint-blocked.sqlite');
  let blocked, retainedToken, callbackCount = 0;
  const details = { removed: 0, hasMore: false, remainingBytes: 0 };
  blocked = f.open('checkpoint-blocked.sqlite', {
    cleanupDetails({ operationContext }) {
      callbackCount++;
      assert.equal(blocked.writeAdmissionStatus().held, null);
      retainedToken = f.acquire(checkpointBridge, operationContext);
      writerOracle(f.filename('checkpoint-blocked.sqlite'), true);
      return details; // Retain only the standalone logical blocker until the test's finally.
    },
  });
  try {
    const operationContext = context(1500);
    assert.throws(() => blocked.call('cleanupReceipts', {}, { operationContext }), code('RUN_DEADLINE_EXCEEDED'));
    assert.equal(callbackCount, 1);
    assert.ok(operationContext.remainingMs() <= 0);
    assert.equal(blocked.writeAdmissionStatus().last.kind, 'checkpoint');
    const observed = blocked.call('maintenanceStatus');
    assert.equal(observed.complete, false);
    assert.equal(observed.detailsKnown, true);
    assert.deepEqual(observed.details, details, 'The known details result survives later checkpoint refusal');
    assert.equal(observed.error.code, 'RUN_DEADLINE_EXCEEDED');
    assert.equal(observed.checkpoint, undefined);
    assert.equal(logicalState(f.filename('checkpoint-blocked.sqlite')).tables.receipts.length, 0);
  } finally { if (retainedToken) f.release(retainedToken); }
});

async function assertClosedWithCommittedState(f, client, committed, expectedTask, before) {
  const state = client.writeAdmissionStatus();
  assert.equal(state.held, null);
  assert.equal(state.transport.workerStarted, true, 'The case must close an already started Worker');
  assert.equal(state.transport.closed, true, 'A refused close still disposes its owned transport');
  await until(() => client.writeAdmissionStatus().transport.workerExitObserved,
    3000, 'The Worker did not exit after refused close cleanup');
  assert.throws(() => client.call('snapshot'), code('STORE_CLOSED'));
  writerOracle(f.filename(), true);
  // Changing out of WAL requires an exclusive native lock; an idle leaked
  // SQLite connection must not pass merely because no transaction is active.
  setDeleteJournal(f.filename());
  assert.deepEqual(logicalState(f.filename()), before, 'Close cleanup preserves the committed database');
  const reader = f.open('authority.sqlite', { readOnly: true });
  assert.deepEqual(reader.call('getRequest', { requestId: committed.result.requestId }).receipt.result,
    committed.result);
  assert.deepEqual(reader.call('getTask', { taskId: expectedTask.id }).task, expectedTask);
  f.close(reader);
  f.close(client); // Repeating cleanup on the already closed client is harmless.
}

test('G close disposes its native connection and Worker after queued admission refusal', async t => {
  const f = fixture(t);
  await f.dispatcher();
  const client = f.open();
  client.call('init', {}, options());
  const plan = prepared(client, 'close-refused'), expectedTask = clone(plan.target.task);
  const committed = client.call('commit', plan, options());
  assertCommitted(client);
  const before = logicalState(f.filename());
  const bridge = f.bridge(), blocker = f.acquire(bridge);
  try {
    assert.equal(blocker.route, 'G');
    const operationContext = context(180);
    assert.throws(() => client.close({ operationContext }), error =>
      error?.code === 'RUN_DEADLINE_EXCEEDED' && error.details?.access === 'write' &&
      error.details?.phase === 'close' && error.details?.admissionCode === 'G_DEADLINE');
    assert.ok(operationContext.remainingMs() <= 0, 'Close consumes only its original admission budget');
    assert.equal(bridge.inspect().pending, true, 'The other owned turn remains held during cleanup');
    await assertClosedWithCommittedState(f, client, committed, expectedTask, before);
  } finally { f.release(blocker); }
});

test('G close disposes its native connection and Worker with an already expired operation context', async t => {
  const f = fixture(t);
  await f.dispatcher();
  const client = f.open();
  client.call('init', {}, options());
  const plan = prepared(client, 'close-expired'), expectedTask = clone(plan.target.task);
  const committed = client.call('commit', plan, options());
  assertCommitted(client);
  const before = logicalState(f.filename());
  let clock = 0;
  const operationContext = createExecutionContext({ deadlineMs: 1 }, { now: () => clock });
  clock = 1;
  assert.equal(operationContext.remainingMs(), 0);
  assert.throws(() => client.close({ operationContext }), {
    code: 'RUN_DEADLINE_EXCEEDED',
    message: 'The operation budget is exhausted. Inspect the same operation before starting more work.',
  });
  await assertClosedWithCommittedState(f, client, committed, expectedTask, before);
});
