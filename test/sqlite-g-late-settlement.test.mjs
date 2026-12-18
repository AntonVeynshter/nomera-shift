import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createAdmission } from '../src/sqlite-g/admission.mjs';
import { acquireTicket } from '../src/sqlite-g/tickets.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

const self = fileURLToPath(import.meta.url);
const hook = new URL('./support/g-late-unlink-hook.mjs', import.meta.url).href;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const budget = (deadlineMs = 5000) => createExecutionContext({ deadlineMs });
async function until(predicate, description, milliseconds = 4000) {
  const stop = Date.now() + milliseconds;
  while (!predicate()) {
    if (Date.now() >= stop) throw new Error(description);
    await pause(10);
  }
}
function ownFixture() {
  const root = fs.mkdtempSync(path.join(process.env.NOMERA_SHIFT_TEST_FIXTURE_ROOT || os.tmpdir(), 'shift-g-late-'));
  console.log(JSON.stringify({ ownedFixture: root }));
  const id = randomUUID();
  const config = {
    endpoint: process.platform === 'win32' ? '\\\\.\\pipe\\shift-g-late-' + id : path.join(root, 'g.sock'),
    scope: 'owned-late:' + id, queueDirectory: path.join(root, 'tickets'),
    markerPath: path.join(root, 'launcher.json'), launch: false,
  };
  const gate = path.join(root, 'unlink');
  process.env.NOMERA_SHIFT_LATE_SETTLEMENT_QUEUE = config.queueDirectory;
  process.env.NOMERA_SHIFT_LATE_SETTLEMENT_GATE = gate;
  return {
    root, config, gate,
    arm() { fs.writeFileSync(gate + '.arm', ''); },
    allow() { fs.writeFileSync(gate + '.allow', ''); },
    started() { return fs.existsSync(gate + '.started'); },
    completed() { return fs.existsSync(gate + '.completed'); },
    remove() {
      const tickets = fs.existsSync(config.queueDirectory) ? fs.readdirSync(config.queueDirectory) : [];
      assert.deepEqual(tickets, [], 'Every own ticket must be removed');
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      assert.equal(fs.existsSync(root), false);
      console.log(JSON.stringify({ cleanup: 'complete', directoryRemoved: true, tickets }));
    },
  };
}
async function closeAdmission(handle) {
  const result = handle.close();
  assert.equal(result.closed, true);
  if (result.workerStarted)
    await until(() => handle.inspect().workerExitObserved, 'Owned notification Worker did not exit');
}

async function nativeCase({ persistent = false } = {}) {
  const f = ownFixture(), clients = [];
  if (persistent) process.env.NOMERA_SHIFT_LATE_SETTLEMENT_FAULT = 'eperm';
  let followingJob = null, followingReleased = false, faultEvidence = null;
  let armPlannedWrite = false;
  const actual = await import('../src/sqlite-client.mjs');
  const capture = mock.module('../src/sqlite-client.mjs', { namedExports: {
    ...actual,
    createSqliteClient(options) {
      const client = actual.createSqliteClient(options); clients.push(client);
      return Object.freeze({ ...client, transaction(work, transactionOptions) {
        // Request claims are earlier writes. Delay only the actual planned mutation.
        if (armPlannedWrite && transactionOptions?.plannedWrite === true) {
          armPlannedWrite = false; f.arm();
        }
        return client.transaction(work, transactionOptions);
      } });
    },
  } });
  let store;
  try {
    const { openStore } = await import('../src/store.mjs');
    store = openStore({ dbPath: path.join(f.root, 'authority.sqlite'), projectId: 'late-settlement',
      initialize: true, writeAdmission: { strategy: 'g', transport: f.config } });
    const client = clients.at(-1), actor = { sessionUuid: randomUUID(), name: 'Late settlement fixture' };
    const input = { id: 'first', title: 'The original committed result', acceptance: 'Preserve exactly once' };
    const context = { actor, requestId: randomUUID(), expectedRevision: null };
    armPlannedWrite = true;
    const created = store.createTask(input, context, { includeOutcome: true });
    const pending = client.writeAdmissionStatus();
    assert.equal(created.replayed, false);
    assert.equal(f.started(), true, 'A real ticket unlink must be waiting at the gate');
    assert.equal(f.completed(), false);
    assert.equal(pending.held, null, 'The native writer already ended');
    assert.equal(pending.transport.pending, true);
    assert.equal(pending.transport.retired, true);
    assert.equal(pending.last.phase, 'transport-unsettled');
    assert.equal(pending.last.evidence.kind, 'commit-returned');
    assert.equal(pending.last.settlement.route, 'D');
    assert.equal(pending.last.settlement.effect, 'committed');
    assert.equal(pending.last.settlement.writerReleased, true);
    assert.equal(pending.last.settlement.localSettled, false);
    const second = { id: 'second', title: 'Reuse the same client', acceptance: 'No replacement client' };
    const secondContext = { actor, requestId: randomUUID(), expectedRevision: null };
    assert.throws(() => store.createTask(second, secondContext), { code: 'G_HANDLE_RETIRED' });
    if (persistent) {
      let nextAcquired = false;
      followingJob = acquireTicket({ directory: f.config.queueDirectory,
        generation: randomUUID(), operation: randomUUID(), owner: randomUUID(),
        deadlineNs: process.hrtime.bigint() + 5000000000n })
        .then(ticket => { nextAcquired = true; return ticket; });
      followingJob.catch(() => {}); // The original job is awaited below and during cleanup.
      await until(() => fs.readdirSync(f.config.queueDirectory).length === 2,
        'The next real ticket was not enrolled behind the failed cleanup');
      function failures() {
        // Ignore an in-flight final append; every complete line is one real EPERM.
        return fs.readFileSync(f.gate + '.eperm', 'utf8').split('\n').slice(0, -1).map(JSON.parse);
      }
      await until(() => {
        const observed = failures();
        return observed.length > 1 && BigInt(observed.at(-1).atNs) - BigInt(observed[0].atNs) >= 1000000000n;
      }, 'EPERM did not remain active for at least one measured second');
      const observed = failures();
      assert.equal(nextAcquired, false, 'The next ticket must wait behind the still-live original ticket');
      assert.equal(f.completed(), false);
      assert.equal(client.writeAdmissionStatus().transport.pending, true);
      faultEvidence = { failures: observed.length,
        failureSpanMs: Number(BigInt(observed.at(-1).atNs) - BigInt(observed[0].atNs)) / 1e6,
        nextTicketWaited: true };
    }
    f.allow();
    await until(() => f.completed() && !client.writeAdmissionStatus().transport.pending,
      'Actual late cleanup did not settle');
    if (persistent) {
      const following = await followingJob;
      assert.equal((await following.release()).released, true);
      followingReleased = true;
      const cleanup = JSON.parse(fs.readFileSync(f.gate + '.completed', 'utf8'));
      assert.ok(cleanup.attempts > faultEvidence.failures);
      assert.equal(cleanup.maxPending, 1, 'Only one own unlink may be pending');
      faultEvidence = { ...faultEvidence, attempts: cleanup.attempts, maxPending: cleanup.maxPending,
        nextTicketProceeded: true, originalWorkerStillLive: !client.writeAdmissionStatus().transport.workerExitObserved };
      assert.equal(faultEvidence.originalWorkerStillLive, true);
    }
    const recovered = client.writeAdmissionStatus();
    assert.equal(recovered.transport.retired, false, 'Late SETTLED must clear only soft retirement');
    assert.equal(recovered.unsettled, null, 'Native client must refresh its old unsettled snapshot');
    assert.equal(recovered.last.phase, 'settled');
    assert.deepEqual(recovered.last.evidence, pending.last.evidence);
    assert.equal(recovered.last.settlement.operationId, pending.last.settlement.operationId);
    assert.equal(recovered.last.settlement.route, 'D');
    assert.equal(recovered.last.settlement.effect, 'committed');
    assert.equal(recovered.last.settlement.writerReleased, true);
    assert.equal(recovered.last.settlement.localSettled, true);
    const request = store.getRequest(context.requestId);
    store.createTask(second, secondContext);
    const replay = store.createTask(input, context, { includeOutcome: true });
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.result, created.result);
    assert.deepEqual(store.getRequest(context.requestId), request);
    assert.deepEqual(store.events({ limit: 100 }).items.map(event => event.taskId), ['first', 'second']);
    assert.equal(clients.length, 1, 'The same live SQLite client must recover');
    console.log(JSON.stringify({ nativeCommit: 'preserved', replayed: true, events: 2,
      route: recovered.last.settlement.route, sameClient: true, ...(faultEvidence ? { faultEvidence } : {}) }));
  } catch (error) {
    console.error(error); // Preserve the primary assertion even if legacy close also refuses.
    throw error;
  } finally {
    f.allow();
    if (followingJob && !followingReleased) {
      const following = await followingJob;
      assert.equal((await following.release()).released, true);
    }
    for (const client of clients)
      if (client.writeAdmissionStatus().transport?.workerStarted)
        await until(() => !client.writeAdmissionStatus().transport.pending, 'Cleanup remained pending');
    if (store) store.close();
    for (const client of clients) {
      client.close({ operationContext: budget() });
      if (client.writeAdmissionStatus().transport?.workerStarted)
        await until(() => client.writeAdmissionStatus().transport.workerExitObserved, 'Owned native Worker did not exit');
    }
    capture.restore();
    f.remove();
  }
}

async function cancelledCase() {
  const f = ownFixture(), holder = createAdmission(f.config), waiter = createAdmission(f.config);
  let held = null, acquired = null;
  try {
    held = holder.acquire(budget());
    assert.equal(held.route, 'D');
    f.arm();
    const original = budget(1400);
    assert.throws(() => waiter.acquire(original), { code: 'G_DEADLINE' });
    assert.equal(original.remainingMs(), 0, 'No replacement operation budget is granted');
    assert.equal(f.started(), true);
    assert.equal(f.completed(), false);
    assert.equal(waiter.inspect().pending, true);
    assert.equal(waiter.inspect().retired, true);
    assert.throws(() => waiter.acquire(budget()), { code: 'G_HANDLE_RETIRED' });
    f.allow();
    await until(() => f.completed() && !waiter.inspect().pending, 'Cancelled acquisition did not actually settle');
    assert.equal(waiter.inspect().retired, false, 'Cancelled late cleanup must release soft retirement');
    assert.equal(held.release({ writerReleased: true, effect: 'not-committed' }).localSettled, true);
    held = null;
    acquired = waiter.acquire(budget());
    assert.equal(acquired.route, 'D');
    assert.equal(acquired.release({ writerReleased: true, effect: 'not-committed' }).localSettled, true);
    acquired = null;
    console.log(JSON.stringify({ cancelledBeforeOwn: true, originalDeadlineExpired: true, sameHandle: true }));
  } finally {
    f.allow();
    if (held) held.release({ writerReleased: true, effect: 'not-committed' });
    if (acquired) acquired.release({ writerReleased: true, effect: 'not-committed' });
    await until(() => !waiter.inspect().pending, 'Cancelled own ticket remains pending');
    await closeAdmission(waiter);
    await closeAdmission(holder);
    f.remove();
  }
}

async function closedCase() {
  const f = ownFixture(), handle = createAdmission(f.config);
  let token;
  try {
    token = handle.acquire(budget());
    f.arm();
    const pending = token.release({ writerReleased: true, effect: 'not-committed' });
    assert.equal(pending.localSettled, false);
    assert.equal(f.started(), true);
    assert.equal(handle.close().closed, true);
    f.allow();
    await until(() => f.completed() && handle.inspect().workerExitObserved, 'Closed Worker did not settle and exit');
    assert.equal(handle.inspect().closed, true);
    assert.throws(() => handle.acquire(budget()), { code: 'G_CLOSED' });
    console.log(JSON.stringify({ explicitlyClosed: true, reopened: false }));
  } finally {
    f.allow();
    if (token) token.release({ writerReleased: true, effect: 'not-committed' });
    await closeAdmission(handle);
    f.remove();
  }
}

async function runOwnedScenario(t, scenario) {
  const child = spawn(process.execPath, ['--experimental-test-module-mocks', '--import', hook, self, '--scenario', scenario],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stdout = '', stderr = '', exit = null, spawnError = null;
  child.stdout.on('data', chunk => { stdout += String(chunk); });
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  child.on('error', error => { spawnError = error; });
  child.once('close', (code, signal) => { exit = { code, signal }; });
  try {
    await until(() => exit !== null, 'Owned scenario did not finish', 25000);
    t.diagnostic(JSON.stringify({ scenario, pid: child.pid, exit, stdout, stderr }));
    assert.equal(spawnError, null);
    assert.equal(exit.signal, null);
    assert.equal(exit.code, 0, stdout + stderr);
    assert.match(stdout, /"cleanup":"complete"/);
  } finally {
    if (exit === null) {
      child.kill('SIGTERM');
      try { await until(() => exit !== null, 'Owned scenario did not close', 3000); }
      catch { child.kill('SIGKILL'); await until(() => exit !== null, 'Owned scenario close unconfirmed', 3000); }
    }
    // After actual child close its non-detached Workers and SQLite handles are gone.
    // Remove only a fixture reported by this child in the configured parent.
    const parent = path.resolve(process.env.NOMERA_SHIFT_TEST_FIXTURE_ROOT || os.tmpdir());
    for (const line of stdout.split('\n')) {
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (typeof record.ownedFixture !== 'string') continue;
      const directory = path.resolve(record.ownedFixture);
      assert.equal(path.dirname(directory), parent);
      assert.ok(path.basename(directory).startsWith('shift-g-late-'));
      fs.rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
  }
}

const selected = process.argv[process.argv.indexOf('--scenario') + 1];
if (process.argv.includes('--scenario')) {
  if (selected === 'native') await nativeCase();
  else if (selected === 'persistent-eperm') await nativeCase({ persistent: true });
  else if (selected === 'cancelled') await cancelledCase();
  else if (selected === 'closed') await closedCase();
  else throw new Error('Unknown own scenario');
} else {
  test('late real D cleanup preserves COMMIT and lets the same native client write and replay', { timeout: 35000 },
    t => runOwnedScenario(t, 'native'));
  test('late cancelled D cleanup releases the same admission handle without a new old-operation budget', { timeout: 35000 },
    t => runOwnedScenario(t, 'cancelled'));
  test('late settlement never reopens an explicitly closed handle', { timeout: 35000 },
    t => runOwnedScenario(t, 'closed'));
  test('combined persistent EPERM admits the next real ticket and the same Store writes again', { timeout: 35000 },
    t => runOwnedScenario(t, 'persistent-eperm'));
}
