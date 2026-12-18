import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createAdmission } from '../src/sqlite-g/admission.mjs';
import { withProtocolNamespace } from '../src/sqlite-g/protocol.mjs';

const self = fileURLToPath(import.meta.url);
const entry = fileURLToPath(new URL('../src/sqlite-g/dispatcher-entry.mjs', import.meta.url));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function context(ms) {
  const end = process.hrtime.bigint() + BigInt(ms) * 1000000n;
  return { remainingMs: () => Math.max(0, Number(end - process.hrtime.bigint()) / 1e6) };
}
async function until(predicate, ms, description) {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() >= end) throw new Error(description);
    await pause(10);
  }
}
function ownedChild(args, ipc = false) {
  const child = spawn(process.execPath, args, {
    stdio: ipc ? ['ignore', 'pipe', 'pipe', 'ipc'] : ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  });
  const record = { child, pid: child.pid, messages: [], stdout: '', stderr: '', exit: null };
  let line = '';
  child.stdout.on('data', chunk => {
    const text = String(chunk);
    record.stdout += text; line += text;
    for (;;) {
      const split = line.indexOf('\n');
      if (split < 0) break;
      const value = line.slice(0, split); line = line.slice(split + 1);
      try { record.messages.push(JSON.parse(value)); } catch { /* retain original stdout */ }
    }
  });
  child.stderr.on('data', chunk => { record.stderr += String(chunk); });
  child.on('message', message => record.messages.push(message));
  child.on('error', error => { record.spawnError = String(error); });
  record.closed = new Promise(resolve => child.once('close', (code, signal) => {
    record.exit = { code, signal }; resolve(record.exit);
  }));
  return record;
}
async function message(record, event, ms = 6000) {
  await until(() => record.messages.some(value => value?.event === event) || record.exit !== null,
    ms, 'Owned child did not report ' + event + ': ' + record.stderr);
  const value = record.messages.find(item => item?.event === event);
  assert.ok(value, 'Owned child exited before ' + event + ': ' + JSON.stringify(record.exit) + record.stderr);
  return value;
}
async function stop(record) {
  if (record.exit !== null) return record.exit;
  record.child.kill('SIGTERM'); // Only this retained, spawned fixture handle.
  try {
    await until(() => record.exit !== null, 3000, 'Owned child did not terminate');
  } catch {
    record.child.kill('SIGKILL');
    await until(() => record.exit !== null, 3000, 'Owned child termination remains unconfirmed');
  }
  return record.exit;
}
function tickets(directory) {
  let names;
  try { names = fs.readdirSync(directory); } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  return names.filter(name => /^\d+-\d+$/.test(name)).sort()
    .map(name => ({ name, bytes: fs.readFileSync(path.join(directory, name)).toString('base64') }));
}
function fixture(t) {
  const base = process.env.NOMERA_SHIFT_TEST_FIXTURE_ROOT || os.tmpdir();
  const directory = fs.mkdtempSync(path.join(base, 'shift-g-admission-'));
  const id = randomUUID();
  const config = withProtocolNamespace({
    endpoint: process.platform === 'win32' ? '\\\\.\\pipe\\shift-g-test-' + id : path.join(directory, 'g.sock'),
    scope: 'owned-g-test:' + id,
    queueDirectory: path.join(directory, 'tickets'),
    markerPath: path.join(directory, 'launcher.json'),
    launch: false
  });
  const handles = [], tokens = [], children = [], databases = [];
  t.diagnostic('owned fixture ' + directory);
  const f = {
    directory, config,
    handle() { const value = createAdmission(config); handles.push(value); return value; },
    acquire(handle, control) { const value = handle.acquire(control); tokens.push(value); return value; },
    database(file) {
      const value = new DatabaseSync(file, { timeout: 0, allowExtension: false });
      databases.push(value); return value;
    },
    async dispatcher() {
      const value = ownedChild([entry, config.endpoint, config.scope]); children.push(value);
      const ready = await message(value, 'ready');
      assert.equal(ready.endpoint, config.endpoint); assert.equal(ready.scope, config.scope);
      assert.equal(ready.pid, value.pid);
      return value;
    },
    async holder() {
      const value = ownedChild([self, '--owned-holder', JSON.stringify(config)], true); children.push(value);
      const held = await message(value, 'held');
      assert.equal(held.route, 'G'); assert.match(held.operationId, uuid);
      return value;
    }
  };
  t.after(async () => {
    const failures = [];
    // Retire actual SQLite writers before attesting terminal ownership, even
    // when the assertion that exercised them failed.
    for (const database of databases) {
      try {
        if (database.isTransaction) database.exec('ROLLBACK');
        database.close();
      } catch (error) { failures.push(String(error)); }
    }
    if (failures.length === 0)
      for (const token of tokens) token.release({ writerReleased: true, effect: 'not-committed' });
    for (const handle of handles) {
      try {
        const state = handle.close();
        assert.equal(state.closed, true, 'Fixture handle refused close');
        if (state.workerStarted)
          await until(() => handle.inspect().workerExitObserved, 3000, 'Owned Worker exit was not observed');
      } catch (error) { failures.push(String(error)); }
    }
    for (const child of children) {
      try { await stop(child); } catch (error) { failures.push(String(error)); }
      t.diagnostic(JSON.stringify({ ownedPid: child.pid, exit: child.exit, messages: child.messages,
        stdout: child.stdout, stderr: child.stderr, spawnError: child.spawnError }));
    }
    if (failures.length === 0) fs.rmSync(directory, { recursive: true, force: true });
    else t.diagnostic('Retained own fixture after incomplete cleanup: ' + directory);
    assert.deepEqual(failures, []);
  });
  return f;
}

async function runOwnedHolder(config) {
  const handle = createAdmission(config);
  const token = handle.acquire(context(10000));
  let finished = false, timer;
  const send = value => { if (process.connected) process.send(value); };
  async function finish() {
    if (finished) return;
    finished = true; clearTimeout(timer); clearTimeout(guard);
    const release = token.release({ writerReleased: true, effect: 'not-committed' });
    const close = handle.close();
    await until(() => handle.inspect().workerExitObserved, 3000, 'Holder Worker exit was not observed');
    send({ event: 'terminal', release, close, observed: handle.inspect() });
    if (process.connected) process.disconnect();
  }
  const guard = setTimeout(() => { void finish().catch(fail); }, 12000);
  function fail(error) {
    console.error(error.stack || error); process.exitCode = 1;
    clearTimeout(timer); clearTimeout(guard);
    handle.close();
    if (process.connected) process.disconnect();
  }
  process.on('message', value => {
    if (value?.event !== 'release' || finished) return;
    clearTimeout(timer);
    timer = setTimeout(() => { void finish().catch(fail); }, value.afterMs || 0);
  });
  send({ event: 'held', pid: process.pid, operationId: token.operationId, route: token.route });
}

if (process.argv[2] === '--owned-holder') {
  try { await runOwnedHolder(JSON.parse(process.argv[3])); }
  catch (error) { console.error(error.stack || error); process.exitCode = 1; if (process.connected) process.disconnect(); }
} else {
  test('construction and exhausted contexts create no transport work', async t => {
    const f = fixture(t), handle = f.handle();
    assert.equal(handle.inspect().workerStarted, false);
    assert.deepEqual(fs.readdirSync(f.directory), []);
    assert.throws(() => handle.acquire({ remainingMs: () => 0 }), { code: 'G_DEADLINE' });
    assert.throws(() => handle.acquire({}), { code: 'G_INVALID_CONTEXT' });
    assert.equal(handle.inspect().workerStarted, false);
    assert.deepEqual(fs.readdirSync(f.directory), []);
    assert.equal(handle.close().closed, true);
    assert.throws(() => handle.acquire(context(1000)), { code: 'G_CLOSED' });
  });

  test('real synchronous G requires explicit writer retirement and preserves the supplied effect', { timeout: 20000 }, async t => {
    const f = fixture(t); await f.dispatcher();
    const handle = f.handle();
    const first = f.acquire(handle, context(5000));
    assert.equal(typeof first?.then, 'undefined');
    assert.match(first.operationId, uuid); assert.equal(first.route, 'G');
    assert.equal(handle.inspect().pending, true);
    const refused = first.release({ writerReleased: false, effect: 'committed' });
    assert.equal(refused.errorCode, 'WRITER_RELEASE_UNCONFIRMED');
    assert.equal(refused.writerReleased, false);
    assert.equal(handle.close().errorCode, 'WRITER_NOT_RELEASED');
    assert.throws(() => handle.acquire(context(1000)), { code: 'G_ACQUISITION_ACTIVE' });
    const committed = first.release({ writerReleased: true, effect: 'committed' });
    assert.equal(committed.effect, 'committed'); assert.equal(committed.writerReleased, true);
    assert.equal(committed.localSettled, true); assert.equal(committed.remoteAcknowledged, true);
    assert.equal(handle.inspect().pending, false);
    assert.equal(first.release({ writerReleased: true, effect: 'not-committed' }).effect, 'committed');
    const ids = new Set([first.operationId]);
    for (const effect of ['not-committed', 'uncertain']) {
      const token = f.acquire(handle, context(5000));
      assert.equal(ids.has(token.operationId), false); ids.add(token.operationId);
      const settled = token.release({ writerReleased: true, effect });
      assert.equal(settled.effect, effect); assert.equal(settled.localSettled, true);
      assert.equal(settled.remoteAcknowledged, true);
    }
    // This proves the explicit bridge handoff only, not an actual SQLite COMMIT.
  });

  test('a warm G queue survives one second and an expired waiter does not retire its holder', { timeout: 25000 }, async t => {
    const f = fixture(t); await f.dispatcher();
    const handle = f.handle();
    const warm = f.acquire(handle, context(5000));
    assert.equal(warm.release({ writerReleased: true, effect: 'not-committed' }).localSettled, true);
    const holder = await f.holder();
    holder.child.send({ event: 'release', afterMs: 1500 });
    const began = process.hrtime.bigint();
    const waited = f.acquire(handle, context(5000));
    const elapsedMs = Number(process.hrtime.bigint() - began) / 1e6;
    assert.equal(waited.route, 'G', 'An established G queue must not cut over to D at one second');
    assert.ok(elapsedMs >= 1000, 'This fixture must actually cover a wait beyond one second');
    assert.equal(waited.release({ writerReleased: true, effect: 'not-committed' }).localSettled, true);
    const firstTerminal = await message(holder, 'terminal');
    assert.equal(firstTerminal.release.localSettled, true);
    await holder.closed;
    assert.equal(holder.exit.code, 0);

    const remainingHolder = await f.holder();
    assert.throws(() => f.acquire(handle, context(150)), { code: 'G_DEADLINE' });
    assert.equal(handle.inspect().pending, false);
    assert.equal(remainingHolder.messages.some(value => value.event === 'terminal'), false);
    // Terminate only the retained fixture process. Its real socket loss, not a
    // fabricated done message, must retire the advisory holder; no DB existed.
    await stop(remainingHolder);
    assert.notEqual(remainingHolder.exit, null);
    const next = f.acquire(handle, context(5000));
    assert.equal(next.route, 'G');
    assert.equal(next.release({ writerReleased: true, effect: 'not-committed' }).localSettled, true);
    t.diagnostic(JSON.stringify({ establishedQueueWaitMs: elapsedMs }));
  });

  test('real addressed fallback remains owned through expiry and recovered G respects its ticket', { timeout: 20000 }, async t => {
    const f = fixture(t), firstHandle = f.handle(), control = context(6000);
    const first = f.acquire(firstHandle, control);
    assert.equal(first.route, 'D');
    const held = tickets(f.config.queueDirectory);
    assert.equal(held.length, 1, 'A real addressed ticket must remain while the caller owns the turn');
    const originalDeadline = BigInt(JSON.parse(Buffer.from(held[0].bytes, 'base64')).deadlineNs);
    const databasePath = path.join(f.directory, 'owned-writer.sqlite');
    const owner = f.database(databasePath), observer = f.database(databasePath);
    owner.exec('CREATE TABLE writes(id INTEGER PRIMARY KEY); BEGIN IMMEDIATE; INSERT INTO writes VALUES(1);');

    await f.dispatcher();
    const secondHandle = f.handle();
    assert.ok(control.remainingMs() > 2000, 'Pre-expiry setup must retain a margin beyond the waiter budget');
    assert.throws(() => f.acquire(secondHandle, context(300)), { code: 'G_DEADLINE' });
    assert.ok(control.remainingMs() > 0, 'This waiter must expire before the original owner');
    assert.deepEqual(tickets(f.config.queueDirectory), held, 'Only the expired waiter may remove its ticket');

    // The lease expires advisory ordering, not writer custody.
    // Wait well past its 200 ms grace using the original captured deadline.
    await until(() => process.hrtime.bigint() >= originalDeadline + 1000000000n,
      10000, 'Original ticket deadline and advisory grace did not elapse');
    assert.equal(control.remainingMs(), 0);
    const recoveredControl = context(5000);
    const admitted = f.acquire(secondHandle, recoveredControl);
    assert.equal(admitted.route, 'G');
    assert.equal(owner.isTransaction, true);
    assert.equal(firstHandle.inspect().pending, true);
    assert.equal(firstHandle.inspect().localSettled, false);
    assert.deepEqual(tickets(f.config.queueDirectory), held, 'Advisory expiry must not delete the original ticket');
    assert.throws(() => observer.exec('BEGIN IMMEDIATE; INSERT INTO writes VALUES(2); COMMIT;'),
      error => error.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(Number(error.errcode) & 255),
      'The real SQLite writer must still refuse another COMMIT after advisory admission');
    assert.equal(observer.isTransaction, false);
    assert.deepEqual(observer.prepare('SELECT id FROM writes').all().map(row => row.id), []);

    const refused = first.release({ writerReleased: false, effect: 'uncertain' });
    assert.equal(refused.errorCode, 'WRITER_RELEASE_UNCONFIRMED');
    assert.deepEqual(tickets(f.config.queueDirectory), held);
    owner.exec('ROLLBACK');
    assert.equal(owner.isTransaction, false);
    const release = first.release({ writerReleased: true, effect: 'uncertain' });
    assert.equal(release.effect, 'uncertain'); assert.equal(release.localSettled, true);
    assert.notEqual(release.remoteAcknowledged, true, 'D has no remote dispatcher acknowledgement');
    assert.deepEqual(tickets(f.config.queueDirectory), []);
    assert.ok(recoveredControl.remainingMs() > 0, 'Use the same admitted writer budget after the real rollback');
    observer.exec('BEGIN IMMEDIATE; INSERT INTO writes VALUES(2); COMMIT;');
    assert.deepEqual(observer.prepare('SELECT id FROM writes').all().map(row => row.id), [2]);
    assert.equal(admitted.release({ writerReleased: true, effect: 'committed' }).localSettled, true);

    const recovered = f.acquire(firstHandle, context(5000));
    assert.equal(recovered.route, 'G');
    assert.equal(recovered.release({ writerReleased: true, effect: 'not-committed' }).localSettled, true);
  });

  test('owned dispatcher loss cannot overwrite an explicitly committed bridge result', { timeout: 15000 }, async t => {
    const f = fixture(t), dispatcher = await f.dispatcher(), handle = f.handle();
    const token = f.acquire(handle, context(5000));
    assert.equal(token.route, 'G');
    await stop(dispatcher);
    await until(() => handle.inspect().transportLost, 3000, 'Owned transport loss was not published');
    assert.deepEqual(tickets(f.config.queueDirectory), [], 'An owned G token must not reacquire through D');
    let result;
    assert.doesNotThrow(() => { result = token.release({ writerReleased: true, effect: 'committed' }); });
    assert.equal(result.effect, 'committed'); assert.equal(result.writerReleased, true);
    assert.equal(result.transportLost, true);
    assert.notEqual(result.remoteAcknowledged, true);
    t.diagnostic(JSON.stringify({ explicitCallerResult: result }));
  });
}
