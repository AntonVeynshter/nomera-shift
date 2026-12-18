import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const directory = path.resolve(process.argv[2] ?? '');
assert.ok(process.argv[2] && path.isAbsolute(process.argv[2]), 'An owned absolute fixture is required');
const require = createRequire(import.meta.url);
const workerThreads = require('node:worker_threads');
const OriginalWorker = workerThreads.Worker;
const ownedWorkers = [], nativeRecords = [], errors = [];
const result = { ok: false, workerExitObserved: false, nativeReleaseOracle: false,
  ticketRemovedAfterTerminal: false, cleanup: { errors } };
let handle = null, token = null, terminalSent = false, workerBindingRestored = false;

function serial(error) { return { code: error?.code ?? null, message: String(error?.message ?? error) }; }
function bounded(promise, ms, label) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), ms);
  })]).finally(() => clearTimeout(timer));
}
function context(ms) {
  const deadline = process.hrtime.bigint() + BigInt(ms) * 1000000n;
  return { remainingMs() {
    const left = deadline - process.hrtime.bigint();
    return left > 0n ? Number(left / 1000000n) : 0;
  } };
}
function openNative(label, file) {
  const record = { label, db: null, constructorAttempted: true, constructorReturned: false,
    constructorError: null, transactionOpen: false, rollbackAttempted: false,
    rollbackReturned: false, rollbackError: null, attemptedClose: false, closed: false, closeError: null };
  nativeRecords.push(record);
  try {
    record.db = new DatabaseSync(file, { timeout: 0 });
    record.constructorReturned = true;
    return record;
  } catch (error) { record.constructorError = serial(error); throw error; }
}
function beginNative(record) {
  record.db.exec('BEGIN IMMEDIATE');
  record.transactionOpen = true;
  record.rollbackAttempted = false; record.rollbackReturned = false; record.rollbackError = null;
}
function rollbackNative(record) {
  if (!record.transactionOpen) return;
  if (record.rollbackAttempted) throw new Error('Unconfirmed rollback is not reissued: ' + record.label);
  record.rollbackAttempted = true;
  try { record.db.exec('ROLLBACK'); record.transactionOpen = false; record.rollbackReturned = true; }
  catch (error) { record.rollbackError = serial(error); throw error; }
}
function closeNative(record) {
  if (record.closed) return;
  if (record.attemptedClose) throw new Error('Unconfirmed close is not reissued: ' + record.label);
  if (!record.constructorReturned) throw new Error('Native constructor outcome is unknown: ' + record.label);
  record.attemptedClose = true;
  try { record.db.close(); record.closed = true; record.db = null; record.transactionOpen = false; }
  catch (error) { record.closeError = serial(error); throw error; }
}
function nativeSettled() { return nativeRecords.every(record => record.closed); }
function nativeSummary(record) {
  const { db, ...summary } = record;
  return summary;
}
async function stopOwnedWorker(record) {
  if (!record.terminationRequested) {
    record.terminationRequested = true;
    try { record.termination = Promise.resolve(record.worker.terminate()); }
    catch (error) { record.termination = Promise.reject(error); }
    record.termination.then(code => {
      record.terminationSettled = true; record.terminationCode = code;
    }, error => {
      record.terminationSettled = true; record.terminationError = serial(error);
    });
  }
  // Both waits retain the original termination request; cleanup never calls
  // terminate again after a timeout or an unconfirmed outcome.
  const outcomes = await bounded(Promise.allSettled([record.exited, record.termination]),
    5000, 'Owned Worker exit/termination remains unknown');
  if (outcomes[1].status === 'rejected') throw outcomes[1].reason;
  return { exitCode: outcomes[0].value, terminateCode: outcomes[1].value };
}
async function waitForRecovery() {
  const stop = process.hrtime.bigint() + 6000000000n;
  let value;
  do {
    value = handle.inspect();
    if (value.ticketRecovery?.released === true) return value;
    await new Promise(resolve => setTimeout(resolve, 10));
  } while (process.hrtime.bigint() < stop);
  throw new Error('Actual admission recovery did not finish: ' + JSON.stringify(value));
}
function assertNativeBusy(record) {
  let entered = false;
  try {
    assert.throws(() => { beginNative(record); entered = true; },
      error => error.code === 'ERR_SQLITE_ERROR' && [5, 6].includes(Number(error.errcode) & 255),
      'An independent connection must observe the actual SQLite writer');
  } finally { if (entered) rollbackNative(record); }
}
function assertUnsettled(value) {
  assert.equal(value.workerExitObserved, true);
  assert.equal(value.retired, true);
  assert.equal(value.pending, true);
  assert.equal(value.localSettled, false);
  assert.equal(value.resourcesClosed, false);
  assert.equal(value.transportLost, true);
}
class CapturedWorker extends OriginalWorker {
  constructor(...args) {
    super(...args);
    const record = { worker: this, source: String(args[0]), observedExit: false,
      exitCode: null, errors: [], terminationRequested: false, termination: null,
      terminationSettled: false, terminationCode: null, terminationError: null };
    record.exited = new Promise(resolve => this.once('exit', code => {
      record.observedExit = true; record.exitCode = code; resolve(code);
    }));
    this.on('error', error => record.errors.push(serial(error)));
    ownedWorkers.push(record);
  }
}

try {
  workerThreads.Worker = CapturedWorker;
  syncBuiltinESMExports();
  // Dynamic import sees the synchronized named builtin binding. The subclass
  // forwards the real constructor arguments and does not replace any events.
  const { createAdmission } = await import('../../src/sqlite-g/admission.mjs');
  const id = randomUUID();
  const queueDirectory = path.join(directory, 'tickets');
  const endpoint = process.platform === 'win32'
    ? '\\\\.\\pipe\\shift-g-admission-exit-' + id
    : path.join(directory, 'missing-dispatcher.sock');
  handle = createAdmission({ endpoint, scope: 'owned-admission-exit-' + id,
    queueDirectory, markerPath: path.join(directory, 'never-launched.marker'), launch: false });
  assert.equal(handle.inspect().workerStarted, false);
  token = handle.acquire(context(5000));
  assert.equal(token.route, 'D', 'An actual missing channel must reach the addressed D fallback');
  assert.equal(ownedWorkers.length, 1);
  const record = ownedWorkers[0];
  assert.ok(record.source.endsWith('/src/sqlite-g/worker.mjs'));
  assert.equal(record.observedExit, false);
  const names = (await fs.readdir(queueDirectory)).filter(name => /^[1-9][0-9]*-[1-9][0-9]*$/.test(name));
  assert.equal(names.length, 1);
  const ticketPath = path.join(queueDirectory, names[0]);
  const ticketBytes = await fs.readFile(ticketPath);
  const ticketRecord = JSON.parse(ticketBytes.toString('utf8'));
  assert.equal(ticketRecord.pid, process.pid);
  assert.equal(ticketRecord.operation, token.operationId);
  result.ticket = { name: names[0], operationId: token.operationId,
    sha256: createHash('sha256').update(ticketBytes).digest('hex') };

  const databasePath = path.join(directory, 'owned.sqlite');
  const writer = openNative('writer', databasePath);
  writer.db.exec('CREATE TABLE proof (value INTEGER NOT NULL)');
  const oracle = openNative('busy-oracle', databasePath);
  beginNative(writer);
  writer.db.exec('INSERT INTO proof VALUES (73)');
  assertNativeBusy(oracle);

  const actualTermination = await stopOwnedWorker(record);
  assert.equal(actualTermination.terminateCode, actualTermination.exitCode);
  result.workerExitObserved = record.observedExit;
  result.workerExitCode = actualTermination.exitCode;
  result.workerErrors = record.errors;
  let stopped = handle.inspect();
  assertUnsettled(stopped);
  assert.equal(stopped.workerExitCode, actualTermination.exitCode);
  assert.equal(stopped.ticketRecovery.status, 'awaiting-native-terminal');
  assert.equal(stopped.ticketRecovery.released, false);
  assert.equal(handle.close().errorCode, 'WRITER_NOT_RELEASED');
  const refused = token.release({ writerReleased: false, effect: 'uncertain' });
  assert.equal(refused.errorCode, 'WRITER_RELEASE_UNCONFIRMED');
  assert.equal(refused.localSettled, false);
  assert.equal(refused.remoteAcknowledged, null);
  // Let the main event loop run after the actual exit. Neither that event nor
  // false terminal evidence may reclaim a ticket while native work is owned.
  await new Promise(resolve => setTimeout(resolve, 40));
  stopped = handle.inspect();
  assertUnsettled(stopped);
  assert.equal(stopped.ticketRecovery.status, 'awaiting-native-terminal');
  assert.deepEqual(await fs.readFile(ticketPath), ticketBytes);
  assertNativeBusy(oracle);
  result.beforeNativeTerminal = stopped;

  rollbackNative(writer);
  closeNative(writer);
  closeNative(oracle);
  const after = openNative('post-close-oracle', databasePath);
  try {
    beginNative(after);
    try { assert.equal(after.db.prepare('SELECT count(*) AS count FROM proof').get().count, 0); }
    finally { rollbackNative(after); }
  } finally { closeNative(after); }
  assert.equal(nativeSettled(), true);
  result.nativeReleaseOracle = true;
  assert.deepEqual(await fs.readFile(ticketPath), ticketBytes,
    'Physical DB release alone does not invoke logical ticket settlement');

  const release = token.release({ writerReleased: true, effect: 'not-committed' });
  terminalSent = true;
  assert.equal(release.writerReleased, true);
  assert.equal(release.effect, 'not-committed');
  assert.equal(release.localSettled, false);
  assert.equal(release.remoteAcknowledged, null);
  assert.equal(release.retired, true);
  result.release = release;
  const recovered = await waitForRecovery();
  assertUnsettled(recovered);
  assert.equal(recovered.ticketRecovery.status, 'removed');
  assert.equal(recovered.ticketRecovery.removed, true);
  assert.equal(recovered.ticketRecovery.ticket, names[0]);
  await assert.rejects(fs.stat(ticketPath), error => error.code === 'ENOENT');
  assert.deepEqual(await fs.readdir(queueDirectory), []);
  result.ticketRemovedAfterTerminal = true;
  result.afterRecovery = recovered;
  const repeated = token.release({ writerReleased: true, effect: 'not-committed' });
  assert.equal(repeated.ticketRecovery.released, true);
  assert.equal(repeated.localSettled, false);
  assert.equal(repeated.remoteAcknowledged, null);
  const closed = handle.close();
  assert.equal(closed.closed, true);
  assertUnsettled(closed);
  result.closed = closed;
  result.ok = true;
} catch (error) {
  result.failure = { ...serial(error), stack: error?.stack ?? null };
} finally {
  // Cleanup touches only captured real resources, and retains unknown outcomes.
  for (const record of ownedWorkers) {
    if (!record.observedExit || (record.terminationRequested && !record.terminationSettled)) {
      try { await stopOwnedWorker(record); }
      catch (error) { errors.push({ step: 'owned-worker', ...serial(error) }); }
    }
  }
  for (const record of nativeRecords) {
    if (record.closed || record.attemptedClose || !record.constructorReturned) continue;
    if (record.transactionOpen && !record.rollbackAttempted) {
      try { rollbackNative(record); }
      catch (error) { errors.push({ step: record.label + '-rollback', ...serial(error) }); }
    }
    try { closeNative(record); }
    catch (error) { errors.push({ step: record.label + '-close', ...serial(error) }); }
  }
  if (!nativeSettled()) errors.push({ step: 'native-lifetime-unconfirmed',
    records: nativeRecords.filter(record => !record.closed).map(nativeSummary) });
  if (token && nativeSettled()) {
    if (!terminalSent) {
      result.cleanup.release = token.release({ writerReleased: true, effect: 'not-committed' });
      terminalSent = true;
    }
    try { result.cleanup.recovery = await waitForRecovery(); }
    catch (error) { errors.push({ step: 'own-ticket-recovery', ...serial(error) }); }
  }
  if (handle) {
    try { result.cleanup.close = handle.inspect().closed ? handle.inspect() : handle.close(); }
    catch (error) { errors.push({ step: 'admission-close', ...serial(error) }); }
  }
  workerThreads.Worker = OriginalWorker;
  syncBuiltinESMExports();
  workerBindingRestored = workerThreads.Worker === OriginalWorker;
  result.cleanup.workerBindingRestored = workerBindingRestored;
  result.cleanup.nativeRecords = nativeRecords.map(nativeSummary);
  result.cleanup.workerExits = ownedWorkers.map(({ observedExit, exitCode, terminationRequested,
    terminationSettled, terminationCode, terminationError }) => ({ observedExit, exitCode,
    terminationRequested, terminationSettled, terminationCode, terminationError }));
}
if (!workerBindingRestored || errors.length) result.ok = false;
await fs.writeFile(path.join(directory, 'CHILD_RESULT.json'), JSON.stringify(result, null, 2) + '\n');
process.stdout.write('ADMISSION_EXIT_RESULT ' + JSON.stringify(result) + '\n');
if (!result.ok) process.exitCode = 1;
