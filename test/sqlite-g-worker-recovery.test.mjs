// SOURCE-ONLY until root runs the pinned qualification. Functional custody
// recovery with real Worker exits and D files; not global transport acceptance.
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { Worker, MessageChannel } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { createTicketCustody, recoverTicketCustody } from '../src/sqlite-g/ticket-custody.mjs';
import { acquireTicket, hasPendingTickets } from '../src/sqlite-g/tickets.mjs';
import { CELL, STATE, ROUTE, CONTROL_BYTES } from '../src/sqlite-g/control.mjs';
import { withProtocolNamespace } from '../src/sqlite-g/protocol.mjs';

const productWorker = new URL('../src/sqlite-g/worker.mjs', import.meta.url);
const phaseWorker = new URL('./fixtures/custody-phase-worker.mjs', import.meta.url);
const identity = stat => [stat.dev, stat.ino, stat.birthtimeNs].map(String).join(':');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const deadline = ms => process.hrtime.bigint() + BigInt(ms) * 1_000_000n;
const expectedIdentity = (deadlineNs = deadline(15000)) => ({ pid: process.pid,
  generation: randomUUID(), operation: randomUUID(), owner: randomUUID(), deadlineNs });
function bounded(promise, milliseconds, label) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + ' did not finish')), milliseconds);
  })]).finally(() => clearTimeout(timer));
}
async function until(check, label, milliseconds = 6000) {
  const stop = deadline(milliseconds);
  while (process.hrtime.bigint() < stop) {
    const value = await check();
    if (value) return value;
    await delay(5);
  }
  throw new Error(label + ' was not observed');
}
async function fingerprint(file) {
  const stat = await fsp.lstat(file, { bigint: true });
  assert.equal(stat.isFile() && !stat.isSymbolicLink(), true);
  return { file, identity: identity(stat), text: await fsp.readFile(file, 'utf8') };
}
async function unchanged(before) { assert.deepEqual(await fingerprint(before.file), before); }
function trackWorker(f, worker, request, view, capsule, port = null) {
  const record = { worker, request, view, capsule, port, exitObserved: false, exitCode: null,
    error: null, readyForCleanup: false, termination: null };
  record.exit = new Promise(resolve => worker.once('exit', code => {
    record.exitObserved = true; record.exitCode = code; resolve(code);
  }));
  worker.on('error', error => { record.error = error; });
  record.stop = async () => {
    if (!record.exitObserved && !record.termination) {
      record.termination = worker.terminate();
      record.termination.catch(error => { record.terminationError = error; });
    }
    await bounded(record.exit, 5000, 'actual owned Worker exit');
    assert.equal(record.exitObserved, true);
    record.port?.close();
    return record.exitCode;
  };
  f.workers.push(record);
  return record;
}
async function ownedFixture(t) {
  const base = process.env.NOMERA_G_RECOVERY_TMP ? path.resolve(process.env.NOMERA_G_RECOVERY_TMP) : os.tmpdir();
  await fsp.mkdir(base, { recursive: true });
  const root = await fsp.mkdtemp(path.join(base, 'nomera-g-worker-recovery-'));
  const marker = randomUUID();
  await fsp.writeFile(path.join(root, 'OWNER.txt'), marker, { flag: 'wx' });
  const rootIdentity = identity(await fsp.lstat(root, { bigint: true }));
  const f = { root, queue: path.join(root, 'queue'), workers: [], dbs: [], handles: [], jobs: [], nativeConstructionUnknown: false };
  await fsp.mkdir(f.queue);
  f.openDb = file => {
    f.nativeConstructionUnknown = true;
    const db = new DatabaseSync(file, { timeout: 0, allowExtension: false });
    f.nativeConstructionUnknown = false;
    const record = { db, closed: false, attemptedClose: false };
    record.close = () => {
      if (record.closed) return;
      assert.equal(record.attemptedClose, false, 'do not replay an unconfirmed close');
      record.attemptedClose = true; db.close(); record.closed = true;
    };
    f.dbs.push(record); return record;
  };
  t.after(async () => {
    const failures = [];
    for (const record of f.workers) {
      try {
        await record.stop();
        const phase = Atomics.load(new Int32Array(record.capsule, 0, 2), 0);
        if (!record.readyForCleanup && ![0, 2, 4, 7].includes(phase))
          throw new Error('Own fixture has unconfirmed file I/O; retain ' + root);
      } catch (error) { failures.push(error); }
    }
    try { await bounded(Promise.allSettled(f.jobs), 5000, 'owned recovery cleanup'); }
    catch (error) { failures.push(error); }
    for (const record of [...f.dbs].reverse()) {
      try { record.close(); } catch (error) { failures.push(error); }
    }
    for (const handle of f.handles) {
      try { assert.equal((await handle.release()).released, true); }
      catch (error) { failures.push(error); }
    }
    if (f.nativeConstructionUnknown) failures.push(new Error('Native construction outcome unknown; retain ' + root));
    if (failures.length) throw new AggregateError(failures, 'Owned resources remain unconfirmed; fixture retained: ' + root);
    assert.equal(identity(await fsp.lstat(root, { bigint: true })), rootIdentity);
    assert.equal(await fsp.readFile(path.join(root, 'OWNER.txt'), 'utf8'), marker);
    await fsp.rm(root, { recursive: true });
    t.diagnostic('Removed only owned fixture after actual Worker exits and successful owned database closes: ' + root);
  });
  return f;
}
function startProduct(f, { workerUrl = productWorker, extraWorkerData = {}, durationMs = 15000 } = {}) {
  const request = expectedIdentity(deadline(durationMs)), capsule = createTicketCustody();
  const view = new Int32Array(new SharedArrayBuffer(CONTROL_BYTES));
  const lifecycle = new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT);
  const channel = new MessageChannel(), nonce = randomUUID();
  const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\nomera-g-recovery-' + nonce : path.join(f.root, 'g.sock');
  const config = { endpoint, scope: 'recovery-' + nonce, queueDirectory: f.queue,
    markerPath: path.join(f.root, 'launcher.json'), launch: false };
  const worker = new Worker(workerUrl, { workerData: { config, lifecycle, ...extraWorkerData, port: channel.port2 }, transferList: [channel.port2] });
  const record = trackWorker(f, worker, request, view, capsule, channel.port1);
  record.diagnostics = [];
  channel.port1.on('message', message => { record.lastDiagnostic = message; record.diagnostics.push(message); });
  const sampled = process.hrtime.bigint();
  channel.port1.postMessage({ type: 'acquire', operationId: request.operation,
    generation: request.generation, ticketOwner: request.owner, ticketCustody: capsule,
    control: view.buffer, deadlineNs: String(request.deadlineNs),
    channelDeadlineNs: String(request.deadlineNs < sampled + 1_000_000_000n
      ? request.deadlineNs : sampled + 1_000_000_000n) });
  return record;
}
async function ownSealedFile(f, record) {
  return await until(async () => {
    // Select the immutable post-close crash boundary, without altering product state.
    if (Atomics.load(new Int32Array(record.capsule, 0, 2), 0) !== 2) return false;
    for (const name of await fsp.readdir(f.queue)) {
      if (!/^[0-9]+-[0-9]+$/.test(name)) continue;
      let item;
      try { item = await fingerprint(path.join(f.queue, name)); } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      let body; try { body = JSON.parse(item.text); } catch { continue; }
      if (body.operation === record.request.operation && body.owner === record.request.owner) {
        assert.equal(body.pid, process.pid);
        assert.equal(body.generation, record.request.generation);
        record.readyForCleanup = true;
        return item;
      }
    }
    return false;
  }, 'actual sealed owned D file');
}
async function ownOffer(f, record) {
  const file = await ownSealedFile(f, record);
  await until(() => Atomics.load(record.view, CELL.STATE) === STATE.OFFERED, 'actual D offer');
  return file;
}
function cancelWithoutToken(record) {
  const state = Atomics.load(record.view, CELL.STATE);
  assert.ok([STATE.WAITING, STATE.OFFERED].includes(state));
  assert.equal(Atomics.compareExchange(record.view, CELL.STATE, state, STATE.CANCELLED), state);
}
function authority(record, callerGranted, nativeTerminal = null) {
  return { workerExitObserved: record.exitObserved, workerExitCode: record.exitCode,
    operationId: record.request.operation, callerGranted,
    state: Atomics.load(record.view, CELL.STATE), nativeTerminal };
}
async function recover(f, record, callerGranted, nativeTerminal = null) {
  const job = recoverTicketCustody({ capsule: record.capsule, directory: f.queue,
    expected: record.request, authority: authority(record, callerGranted, nativeTerminal) });
  f.jobs.push(job); return await job;
}
function writerBusy(db) {
  let cause;
  try { db.exec('BEGIN IMMEDIATE'); } catch (error) { cause = error; }
  if (!cause) { db.exec('ROLLBACK'); assert.fail('Independent SQLite connection unexpectedly acquired the writer'); }
  assert.equal(cause.code, 'ERR_SQLITE_ERROR');
  assert.ok([5, 6].includes(Number(cause.errcode) & 255), 'actual SQLite busy/locked result required');
}
async function startPhase(f, mode) {
  const request = expectedIdentity(), capsule = createTicketCustody();
  const view = new Int32Array(new SharedArrayBuffer(CONTROL_BYTES));
  const worker = new Worker(phaseWorker, { workerData: { directory: f.queue, capsule, expected: request, mode } });
  const record = trackWorker(f, worker, request, view, capsule);
  const ready = await bounded(new Promise(resolve => worker.on('message', message => {
    if (message?.type === 'ready') resolve(message);
  })), 5000, 'actual closed-file phase fixture');
  assert.equal(ready.pid, process.pid);
  assert.equal(ready.fileHandleCloseReturned, true);
  assert.equal(ready.unlinkInvoked, false);
  record.readyForCleanup = true;
  return { record, file: await fingerprint(path.join(f.queue, ready.name)), ready };
}
const options = { timeout: 20000, concurrency: false };

test('pre-token actual Worker exit recovers only its sealed waiter and preserves another same-PID ticket', options, async t => {
  const f = await ownedFixture(t);
  const blocker = await acquireTicket({ directory: f.queue, ...expectedIdentity(), deadlineNs: deadline(15000) });
  f.handles.push(blocker);
  const neighbor = await fingerprint(path.join(f.queue, blocker.ticket));
  const record = startProduct(f), file = await ownSealedFile(f, record);
  assert.equal(Atomics.load(record.view, CELL.STATE), STATE.WAITING);
  assert.equal((await recover(f, record, false)).status, 'recovery-not-authorized');
  await unchanged(file); await unchanged(neighbor);
  await record.stop();
  assert.equal(record.exitObserved, true); await unchanged(file);
  cancelWithoutToken(record);
  const wrongDeadlineJob = recoverTicketCustody({ capsule: record.capsule, directory: f.queue,
    expected: { ...record.request, deadlineNs: record.request.deadlineNs + 1n },
    authority: authority(record, false) });
  f.jobs.push(wrongDeadlineJob);
  assert.equal((await wrongDeadlineJob).status, 'invalid-custody');
  await unchanged(file);
  const settledBefore = Atomics.load(record.view, CELL.SETTLED);
  const result = await recover(f, record, false);
  assert.equal(result.removed, true); assert.equal(result.released, true);
  await assert.rejects(fsp.lstat(file.file), { code: 'ENOENT' });
  await unchanged(neighbor);
  assert.equal(Atomics.load(record.view, CELL.SETTLED), settledBefore);
  assert.equal((await blocker.release()).released, true);
  assert.deepEqual(await fsp.readdir(f.queue), []);
  t.diagnostic(JSON.stringify({ exitCode: record.exitCode, samePid: process.pid, recovery: result, neighborPreserved: true }));
});

for (const terminalKind of ['rollback', 'close']) {
  test('post-OWNED exit retains a genuine SQLite writer until actual ' + terminalKind + ' terminal', options, async t => {
    const f = await ownedFixture(t), record = startProduct(f), file = await ownOffer(f, record);
    assert.equal(Atomics.compareExchange(record.view, CELL.STATE, STATE.OFFERED, STATE.OWNED), STATE.OFFERED);
    Atomics.notify(record.view, CELL.STATE);
    record.port.postMessage({ type: 'claim', operationId: record.request.operation });
    const databasePath = path.join(f.root, 'writer.sqlite'), owner = f.openDb(databasePath);
    owner.db.exec('PRAGMA journal_mode=WAL; CREATE TABLE probe(value INTEGER); BEGIN IMMEDIATE; INSERT INTO probe VALUES(1);');
    assert.equal(owner.db.isTransaction, true);
    const observer = f.openDb(databasePath);
    writerBusy(observer.db);
    await record.stop(); await unchanged(file);
    const denied = await recover(f, record, true);
    assert.equal(denied.status, 'recovery-not-authorized'); assert.equal(denied.released, false);
    await unchanged(file); writerBusy(observer.db);
    if (terminalKind === 'rollback') {
      owner.db.exec('ROLLBACK'); assert.equal(owner.db.isTransaction, false);
    } else {
      owner.close(); assert.equal(owner.closed, true);
    }
    // A separate actual native connection proves the writer lock has ended.
    observer.db.exec('BEGIN IMMEDIATE; ROLLBACK;');
    assert.equal(observer.db.prepare('SELECT COUNT(*) AS count FROM probe').get().count, 0);
    assert.equal(Atomics.compareExchange(record.view, CELL.STATE, STATE.OWNED, STATE.TERMINAL), STATE.OWNED);
    const nativeTerminal = { effect: 'not-committed', writerReleased: true, source: terminalKind + '-returned-with-independent-writer-oracle' };
    const settledBefore = Atomics.load(record.view, CELL.SETTLED);
    const result = await recover(f, record, true, nativeTerminal);
    assert.equal(result.removed, true); assert.equal(result.released, true);
    await assert.rejects(fsp.lstat(file.file), { code: 'ENOENT' });
    assert.equal(Atomics.load(record.view, CELL.SETTLED), settledBefore);
    t.diagnostic(JSON.stringify({ exitCode: record.exitCode, terminalKind, realWriterHeldThroughRefusal: true, recovery: result }));
  });
}

for (const mode of ['partial', 'unlink-intent']) {
  test('actual exited fixture leaves ' + mode + ' custody unconfirmed without deleting its real file', options, async t => {
    const f = await ownedFixture(t), { record, file, ready } = await startPhase(f, mode);
    await record.stop(); cancelWithoutToken(record);
    const result = await recover(f, record, false);
    assert.equal(result.status, 'custody-unconfirmed');
    assert.equal(result.released, false); assert.equal(result.removed, false);
    await unchanged(file);
    t.diagnostic(JSON.stringify({ exitCode: record.exitCode, phaseFixture: ready, recovery: result,
      fixtureCleanupIsSeparateFromProductRecovery: true }));
  });
}

test('sealed old custody refuses a real replacement ticket from another same-PID handle', options, async t => {
  const f = await ownedFixture(t), record = startProduct(f), old = await ownOffer(f, record);
  await record.stop(); cancelWithoutToken(record);
  await unchanged(old);
  await fsp.unlink(old.file); // Explicit replacement of this test's exact owned fixture generation.
  const replacement = await acquireTicket({ directory: f.queue, ...expectedIdentity(), deadlineNs: deadline(15000) });
  f.handles.push(replacement);
  assert.equal(replacement.ticket, path.basename(old.file));
  const next = await fingerprint(path.join(f.queue, replacement.ticket));
  assert.notEqual(next.text, old.text);
  const result = await recover(f, record, false);
  assert.equal(result.status, 'ticket-ownership-mismatch'); assert.equal(result.removed, false);
  await unchanged(next);
  assert.equal((await replacement.release()).released, true);
  t.diagnostic(JSON.stringify({ exitCode: record.exitCode, samePid: process.pid, replacementPreserved: true,
    filesystemIdentityChanged: old.identity !== next.identity, recovery: result }));
});

test('rejected reuse of a live sealed capsule preserves its original ticket and later exact recovery', options, async t => {
  const f = await ownedFixture(t), record = startProduct(f), original = await ownOffer(f, record);
  const header = new Int32Array(record.capsule, 0, 2), phaseBefore = Atomics.load(header, 0);
  assert.equal(phaseBefore, 2);
  const otherOperation = expectedIdentity();
  await assert.rejects(acquireTicket({ directory: f.queue, ...otherOperation,
    deadlineNs: deadline(15000), custody: record.capsule }), { code: 'G_TICKET_CUSTODY' });
  assert.equal(Atomics.load(header, 0), phaseBefore, 'rejected begin must not publish RELEASED for older custody');
  await unchanged(original);
  assert.equal(record.exitObserved, false, 'the original owner is still a live Worker');
  await record.stop(); cancelWithoutToken(record);
  const result = await recover(f, record, false);
  assert.equal(result.removed, true); assert.equal(result.released, true);
  await assert.rejects(fsp.lstat(original.file), { code: 'ENOENT' });
  t.diagnostic(JSON.stringify({ rejectedDistinctOperation: otherOperation.operation,
    originalOperation: record.request.operation, exitCode: record.exitCode, recovery: result }));
});

function faultProduct(f, mode, options = {}) {
  const fault = new Int32Array(new SharedArrayBuffer(5 * Int32Array.BYTES_PER_ELEMENT));
  Atomics.store(fault, 0, mode);
  const record = startProduct(f, {
    ...options,
    workerUrl: new URL('./fixtures/g-ticket-cleanup-worker.mjs', import.meta.url),
    extraWorkerData: { fault: fault.buffer },
  });
  return { record, fault };
}
function stopFault(fault) { Atomics.store(fault, 0, 0); Atomics.notify(fault, 0); }
async function closedProduct(record) {
  record.port.postMessage({ type: 'close' });
  assert.equal(await bounded(record.exit, 3000, 'normal cleanup Worker exit'), 0);
  record.port.close();
}
async function failedTicketAttempt(record) {
  await until(() => record.diagnostics.some(message =>
    message.phase === 'unsettled-ticket'
    || (message.phase === 'ticket-settlement' && message.outcome?.retryable === true)),
  'settled retryable ticket failure');
}

test('live Worker late cleanup releases persistent EPERM after one real native commit', options, async t => {
  const f = await ownedFixture(t), { record, fault } = faultProduct(f, 1);
  try {
    const file = await ownOffer(f, record);
    assert.equal(Atomics.compareExchange(record.view, CELL.STATE, STATE.OFFERED, STATE.OWNED), STATE.OFFERED);
    Atomics.notify(record.view, CELL.STATE);
    const databasePath = path.join(f.root, 'late.sqlite'), first = f.openDb(databasePath);
    first.db.exec('CREATE TABLE writes(id INTEGER PRIMARY KEY); BEGIN IMMEDIATE; INSERT INTO writes VALUES(1); COMMIT;');
    assert.equal(first.db.isTransaction, false);
    assert.equal(Atomics.compareExchange(record.view, CELL.STATE, STATE.OWNED, STATE.TERMINAL), STATE.OWNED);
    Atomics.notify(record.view, CELL.STATE);
    record.port.postMessage({ type: 'terminal', operationId: record.request.operation,
      effect: 'committed', writerReleased: true });
    await failedTicketAttempt(record);
    await delay(300); // Exceed the caller's existing soft settlement wait with the fault still active.
    assert.equal(Atomics.load(record.view, CELL.SETTLED), 0);
    assert.equal(record.exitObserved, false);
    await unchanged(file);

    let nextAcquired = false;
    const nextJob = acquireTicket({ directory: f.queue, ...expectedIdentity(), deadlineNs: deadline(4000) })
      .then(handle => { nextAcquired = true; f.handles.push(handle); return handle; });
    f.jobs.push(nextJob); nextJob.catch(() => {});
    await delay(80);
    assert.equal(nextAcquired, false, 'next writer still waits behind the actual live-process ticket');
    const before = Atomics.load(fault, 1);
    stopFault(fault);
    await until(() => Atomics.load(record.view, CELL.SETTLED) === 1, 'real late Worker settlement', 1800);
    assert.equal(record.exitObserved, false, 'late release must happen while the original Worker is live');
    assert.ok(Atomics.load(fault, 1) > before);
    assert.equal(Atomics.load(fault, 4), 1);
    assert.equal(Atomics.load(fault, 3), 1);
    await assert.rejects(fsp.lstat(file.file), { code: 'ENOENT' });
    const next = await bounded(nextJob, 2000, 'next writer admission after late cleanup');
    const second = f.openDb(databasePath);
    second.db.exec('BEGIN IMMEDIATE; INSERT INTO writes VALUES(2); COMMIT;');
    assert.deepEqual(second.db.prepare('SELECT id FROM writes ORDER BY id').all().map(row => row.id), [1, 2]);
    assert.equal((await next.release()).released, true);
    assert.deepEqual(await fsp.readdir(f.queue), []);
    await closedProduct(record);
    t.diagnostic(JSON.stringify({ actualWorkerExit: record.exitCode, unlinkAttempts: Atomics.load(fault, 1),
      successfulUnlinks: Atomics.load(fault, 4), originalCommitCount: 1, nextWriterCommitted: true }));
  } finally {
    stopFault(fault);
    await until(() => Atomics.load(fault, 2) === 0, 'injected unlink completion');
  }
});

test('live Worker late cleanup retries cancelled pre-token custody without a new admission', options, async t => {
  const f = await ownedFixture(t);
  const blocker = await acquireTicket({ directory: f.queue, ...expectedIdentity(), deadlineNs: deadline(10000) });
  f.handles.push(blocker);
  const neighbor = await fingerprint(path.join(f.queue, blocker.ticket));
  const { record, fault } = faultProduct(f, 1);
  try {
    const own = await ownSealedFile(f, record);
    cancelWithoutToken(record); Atomics.notify(record.view, CELL.STATE);
    record.port.postMessage({ type: 'cancel', operationId: record.request.operation });
    await failedTicketAttempt(record);
    assert.equal(Atomics.load(record.view, CELL.SETTLED), 0);
    assert.equal(Atomics.load(record.view, CELL.STATE), STATE.CANCELLED);
    const before = Atomics.load(fault, 1);
    stopFault(fault);
    await until(() => Atomics.load(record.view, CELL.SETTLED) === 1, 'pre-token late cleanup', 1800);
    assert.equal(record.exitObserved, false);
    assert.equal(Atomics.load(record.view, CELL.STATE), STATE.CANCELLED);
    assert.ok(Atomics.load(fault, 1) > before);
    assert.equal(Atomics.load(fault, 4), 1);
    await assert.rejects(fsp.lstat(own.file), { code: 'ENOENT' });
    await unchanged(neighbor);
    assert.equal((await blocker.release()).released, true);
    assert.deepEqual(await fsp.readdir(f.queue), []);
    await closedProduct(record);
  } finally {
    stopFault(fault);
    await until(() => Atomics.load(fault, 2) === 0, 'pre-token unlink completion');
  }
});


test('completed non-retryable EIO after COMMIT stops blocking later writes only after ticket expiry', options, async t => {
  const f = await ownedFixture(t), { record, fault } = faultProduct(f, 3, { durationMs: 4000 });
  try {
    const file = await ownOffer(f, record);
    assert.equal(BigInt(JSON.parse(file.text).deadlineNs), record.request.deadlineNs);
    assert.equal(Atomics.compareExchange(record.view, CELL.STATE, STATE.OFFERED, STATE.OWNED), STATE.OFFERED);
    Atomics.notify(record.view, CELL.STATE);
    const databasePath = path.join(f.root, 'eio.sqlite'), first = f.openDb(databasePath);
    first.db.exec('CREATE TABLE writes(id INTEGER PRIMARY KEY); BEGIN IMMEDIATE; INSERT INTO writes VALUES(1); COMMIT;');
    assert.equal(first.db.isTransaction, false);
    assert.equal(Atomics.compareExchange(record.view, CELL.STATE, STATE.OWNED, STATE.TERMINAL), STATE.OWNED);
    Atomics.notify(record.view, CELL.STATE);
    record.port.postMessage({ type: 'terminal', operationId: record.request.operation,
      effect: 'committed', writerReleased: true });
    await until(() => record.diagnostics.some(message => message.phase === 'unsettled-ticket'),
      'completed non-retryable cleanup failure');
    assert.equal(Atomics.load(fault, 1), 1);
    assert.equal(Atomics.load(fault, 2), 0, 'the EIO attempt has actually returned');
    assert.equal(Atomics.load(record.view, CELL.SETTLED), 0);
    await unchanged(file);

    let nextAcquired = false;
    const nextJob = acquireTicket({ directory: f.queue, ...expectedIdentity(), deadlineNs: deadline(6000) })
      .then(handle => { nextAcquired = true; f.handles.push(handle); return handle; });
    f.jobs.push(nextJob); nextJob.catch(() => {});
    await delay(80);
    assert.equal(nextAcquired, false, 'the original unexpired ticket still orders new writers');
    const next = await bounded(nextJob, 6000, 'next writer after completed EIO and original deadline');
    assert.ok(BigInt(next.acquiredNs) >= record.request.deadlineNs + 200_000_000n);
    assert.equal(record.exitObserved, false);
    assert.equal(Atomics.load(record.view, CELL.SETTLED), 0, 'expiry must not confirm old cleanup');
    await unchanged(file);
    const second = f.openDb(databasePath);
    second.db.exec('BEGIN IMMEDIATE; INSERT INTO writes VALUES(2); COMMIT;');
    assert.deepEqual(second.db.prepare('SELECT id FROM writes ORDER BY id').all().map(row => row.id), [1, 2]);
    assert.equal(first.db.prepare('SELECT COUNT(*) AS count FROM writes WHERE id=1').get().count, 1);
    assert.equal((await next.release()).released, true);
    assert.equal(await hasPendingTickets({ directory: f.queue }), false);
    await unchanged(file);
    await record.stop();
    t.diagnostic(JSON.stringify({ originalCommitCount: 1, nextWriterCommitted: true,
      originalCleanupStillUnconfirmed: true, actualWorkerExit: record.exitCode }));
  } finally {
    stopFault(fault);
    await until(() => Atomics.load(fault, 2) === 0, 'non-retryable fixture unlink completion');
  }
});

test('expired advisory ticket does not release a genuine SQLite writer', options, async t => {
  const f = await ownedFixture(t), record = startProduct(f, { durationMs: 2000 });
  const file = await ownOffer(f, record);
  assert.equal(Atomics.compareExchange(record.view, CELL.STATE, STATE.OFFERED, STATE.OWNED), STATE.OFFERED);
  Atomics.notify(record.view, CELL.STATE);
  const databasePath = path.join(f.root, 'expired-writer.sqlite'), owner = f.openDb(databasePath);
  owner.db.exec('CREATE TABLE writes(id INTEGER PRIMARY KEY); BEGIN IMMEDIATE; INSERT INTO writes VALUES(1);');
  const observer = f.openDb(databasePath);
  writerBusy(observer.db);
  const remaining = record.request.deadlineNs + 200_000_000n - process.hrtime.bigint();
  if (remaining > 0n) await delay(Number((remaining + 999_999n) / 1_000_000n));
  const next = await acquireTicket({ directory: f.queue, ...expectedIdentity(), deadlineNs: deadline(4000) });
  f.handles.push(next);
  assert.equal(owner.db.isTransaction, true);
  writerBusy(observer.db);
  await unchanged(file);
  assert.equal(Atomics.load(record.view, CELL.STATE), STATE.OWNED);
  assert.equal(Atomics.load(record.view, CELL.SETTLED), 0);
  owner.db.exec('ROLLBACK');
  assert.equal(owner.db.isTransaction, false);
  observer.db.exec('BEGIN IMMEDIATE; INSERT INTO writes VALUES(2); COMMIT;');
  assert.deepEqual(observer.db.prepare('SELECT id FROM writes').all().map(row => row.id), [2]);
  assert.equal(Atomics.compareExchange(record.view, CELL.STATE, STATE.OWNED, STATE.TERMINAL), STATE.OWNED);
  Atomics.notify(record.view, CELL.STATE);
  record.port.postMessage({ type: 'terminal', operationId: record.request.operation,
    effect: 'not-committed', writerReleased: true });
  await until(() => Atomics.load(record.view, CELL.SETTLED) === 1, 'cleanup after actual rollback');
  assert.equal((await next.release()).released, true);
  assert.deepEqual(await fsp.readdir(f.queue), []);
  await closedProduct(record);
});

test('live Worker pending unlink is not retried before the original I/O settles', options, async t => {
  const f = await ownedFixture(t), { record, fault } = faultProduct(f, 2);
  try {
    const file = await ownOffer(f, record);
    cancelWithoutToken(record); Atomics.notify(record.view, CELL.STATE);
    record.port.postMessage({ type: 'cancel', operationId: record.request.operation });
    await until(() => Atomics.load(fault, 2) === 1, 'one pending unlink');
    await delay(300);
    assert.equal(Atomics.load(fault, 1), 1, 'pending I/O is not a settled rejection');
    assert.equal(Atomics.load(record.view, CELL.SETTLED), 0);
    await unchanged(file);
    stopFault(fault);
    await until(() => Atomics.load(record.view, CELL.SETTLED) === 1, 'original unlink settlement', 1800);
    assert.equal(Atomics.load(fault, 1), 1);
    assert.equal(Atomics.load(fault, 4), 1);
    assert.equal(Atomics.load(fault, 3), 1);
    await assert.rejects(fsp.lstat(file.file), { code: 'ENOENT' });
    await closedProduct(record);
  } finally {
    stopFault(fault);
    await until(() => Atomics.load(fault, 2) === 0, 'pending fixture unlink completion');
  }
});

test('live Worker bounds persistent cleanup diagnostics while preserving periodic and final reports', options, async t => {
  const f = await ownedFixture(t), { record, fault } = faultProduct(f, 1);
  const reports = () => record.diagnostics.filter(message =>
    message.type === 'diagnostic' && message.operationId === record.request.operation
    && message.phase === 'ticket-settlement');
  try {
    const file = await ownOffer(f, record);
    const started = process.hrtime.bigint();
    cancelWithoutToken(record); Atomics.notify(record.view, CELL.STATE);
    record.port.postMessage({ type: 'cancel', operationId: record.request.operation });
    await until(() => reports().filter(message => message.outcome?.retryable === true).length >= 2,
      'first and periodic retry diagnostics', 7000);
    const retryReports = reports().filter(message => message.outcome?.retryable === true);
    const observedMs = Number(process.hrtime.bigint() - started) / 1e6;
    const attempts = Atomics.load(fault, 1);
    assert.equal(Atomics.load(record.view, CELL.SETTLED), 0);
    assert.equal(record.exitObserved, false);
    await unchanged(file);

    stopFault(fault);
    await until(() => Atomics.load(record.view, CELL.SETTLED) === 1, 'real diagnostic-case settlement', 1800);
    await until(() => reports().some(message => message.outcome?.released === true),
      'final successful cleanup diagnostic');
    assert.equal(Atomics.load(fault, 4), 1);
    assert.equal(Atomics.load(fault, 3), 1);
    await assert.rejects(fsp.lstat(file.file), { code: 'ENOENT' });
    await closedProduct(record);

    // Check the message bound after closing owned resources, including on RED.
    assert.ok(attempts > retryReports.length, 'actual cleanup attempts must continue between reports');
    assert.ok(retryReports.length <= 1 + Math.floor(observedMs / 5000),
      'persistent failure reports must be bounded to one initial report plus one per five seconds');
    assert.equal(reports().filter(message => message.outcome?.released === true).length, 1,
      'terminal cleanup must be reported even within the throttle interval');
    t.diagnostic(JSON.stringify({ observedMs, retryReports: retryReports.length,
      unlinkAttempts: attempts, finalReports: 1, actualWorkerExit: record.exitCode }));
  } finally {
    stopFault(fault);
    await until(() => Atomics.load(fault, 2) === 0, 'diagnostic fixture unlink completion');
  }
});

for (const launch of [false, true]) {
  test('explicit absent channel does not repeat probes with ' +
      (launch ? 'a settled refused launcher' : 'launch disabled'), options, async t => {
    const f = await ownedFixture(t), nonce = randomUUID();
    const config = withProtocolNamespace({
      endpoint: process.platform === 'win32' ? '\\\\.\\pipe\\no-channel-' + nonce : path.join(f.root, 'absent.sock'),
      scope: 'no-channel:' + nonce, queueDirectory: f.queue,
      markerPath: path.join(f.root, 'launcher.json'), launch,
    });
    let marker;
    if (launch) {
      await fsp.writeFile(config.markerPath, '{"foreign":"owned fixture, not a launcher record"}\n', { flag: 'wx' });
      marker = await fingerprint(config.markerPath);
    }
    const record = startProduct(f, { extraWorkerData: { config } });
    const own = await ownOffer(f, record);
    const reports = () => record.diagnostics.filter(message =>
      message.type === 'diagnostic' && message.operationId === record.request.operation);
    await until(() => reports().some(message => message.phase === 'fallback-started'),
      'actual fallback after an absent-channel refusal');
    assert.equal(Atomics.load(record.view, CELL.ROUTE), ROUTE.D);

    cancelWithoutToken(record);
    Atomics.notify(record.view, CELL.STATE);
    record.port.postMessage({ type: 'cancel', operationId: record.request.operation });
    await until(() => Atomics.load(record.view, CELL.SETTLED) === 1, 'own absent-channel ticket settlement');
    await until(() => reports().some(message => message.phase === 'locally-settled'),
      'own absent-channel local settlement');
    await assert.rejects(fsp.lstat(own.file), { code: 'ENOENT' });
    if (marker) await unchanged(marker);
    record.port.postMessage({ type: 'close' });
    assert.equal(await bounded(record.exit, 5000, 'actual absent-channel Worker exit'), 0);

    const diagnostics = reports();
    const fallbackIndex = diagnostics.findIndex(message => message.phase === 'fallback-started');
    const beforeFallback = diagnostics.slice(0, fallbackIndex);
    const refusals = beforeFallback.filter(message => message.phase === 'channel-error');
    assert.ok(refusals.length > 0, 'The actual product Worker must make a fresh connection attempt');
    assert.ok(refusals.every(message => ['ENOENT', 'ECONNREFUSED'].includes(message.code)));
    if (!launch) {
      assert.equal(refusals.length, 1, 'Disabled launch needs one fresh refusal, not a channel retry interval');
    } else {
      const launcherIndex = beforeFallback.findIndex(message => message.phase === 'launcher');
      assert.ok(launcherIndex >= 0, 'The actual launcher must finish before fallback');
      const result = beforeFallback[launcherIndex].result;
      assert.equal(result.status, 'uncertain');
      assert.equal(result.launched, false);
      assert.equal(result.localSettled, true);
      assert.equal(result.reason, 'marker-unreadable-or-foreign');
      const lateRefusals = beforeFallback.slice(launcherIndex + 1)
        .filter(message => message.phase === 'channel-error');
      assert.ok(lateRefusals.length <= 1,
        'Only a probe already in flight may refuse after the settled launcher: ' + lateRefusals.length);
    }
  });
}

test('live Worker reports one cancelled fallback attempt without a D grant', options, async t => {
  const f = await ownedFixture(t);
  const blocker = await acquireTicket({ directory: f.queue, ...expectedIdentity(), deadlineNs: deadline(15000) });
  f.handles.push(blocker);
  const neighbor = await fingerprint(path.join(f.queue, blocker.ticket));
  const record = startProduct(f);
  const reports = () => record.diagnostics.filter(message =>
    message.type === 'diagnostic' && message.operationId === record.request.operation
    && message.phase === 'fallback-started');

  // A real live head ticket prevents the actual Worker's fallback from offering D.
  const own = await ownSealedFile(f, record);
  assert.equal(Atomics.load(record.view, CELL.STATE), STATE.WAITING);
  assert.equal(Atomics.load(record.view, CELL.ROUTE), ROUTE.NONE);
  await until(() => reports().length > 0, 'actual fallback entry diagnostic');
  assert.equal(reports().length, 1);
  await unchanged(neighbor);

  cancelWithoutToken(record);
  Atomics.notify(record.view, CELL.STATE);
  record.port.postMessage({ type: 'cancel', operationId: record.request.operation });
  record.port.postMessage({ type: 'cancel', operationId: record.request.operation });
  await until(() => Atomics.load(record.view, CELL.SETTLED) === 1,
    'cancelled fallback custody settlement');
  await until(() => record.diagnostics.some(message =>
    message.operationId === record.request.operation && message.phase === 'locally-settled'),
  'actual local settlement diagnostic');
  assert.equal(Atomics.load(record.view, CELL.STATE), STATE.CANCELLED);
  assert.equal(Atomics.load(record.view, CELL.ROUTE), ROUTE.NONE,
    'a fallback attempt must remain observable without any D offer or grant');
  await assert.rejects(fsp.lstat(own.file), { code: 'ENOENT' });
  await unchanged(neighbor);
  await closedProduct(record);
  assert.equal(reports().length, 1, 'repeated cancellation must not duplicate the fallback entry');
  assert.equal((await blocker.release()).released, true);
  assert.deepEqual(await fsp.readdir(f.queue), []);
  t.diagnostic(JSON.stringify({ fallbackReports: reports().length,
    routeAfterCancellation: Atomics.load(record.view, CELL.ROUTE),
    cancelledBeforeGrant: true, actualWorkerExit: record.exitCode }));
});
