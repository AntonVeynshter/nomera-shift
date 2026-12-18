import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { withProtocolNamespace } from '../src/sqlite-g/protocol.mjs';

const productDirectory = fileURLToPath(new URL('../src/sqlite-g/', import.meta.url));
const dispatcherEntry = fileURLToPath(new URL('../src/sqlite-g/dispatcher-entry.mjs', import.meta.url));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const ticketName = /^\d+-\d+$/;

function context(ms = 15000) {
  const deadline = process.hrtime.bigint() + BigInt(ms) * 1000000n;
  return { remainingMs: () => Math.max(0, Number(deadline - process.hrtime.bigint()) / 1e6) };
}
async function until(predicate, label, ms = 10000) {
  const deadline = process.hrtime.bigint() + BigInt(ms) * 1000000n;
  while (!predicate()) {
    if (process.hrtime.bigint() >= deadline) throw new Error(label + ' was not observed');
    await pause(10);
  }
}
async function stopOwnedChild(record) {
  if (record.closed !== null) return;
  record.child.kill('SIGTERM'); // Only the retained child actually spawned by this fixture.
  try {
    await until(() => record.closed !== null, 'owned dispatcher close', 5000);
  } catch {
    record.child.kill('SIGKILL');
    await until(() => record.closed !== null, 'owned dispatcher termination', 5000);
  }
}

async function fixture(t) {
  const base = process.env.NOMERA_SHIFT_TEST_FIXTURE_ROOT || os.tmpdir();
  await fs.mkdir(base, { recursive: true });
  const directory = await fs.mkdtemp(path.join(base, 'vg-memory-'));
  const handles = [], tokens = [], children = [];
  t.after(async () => {
    const failures = [];
    // No database is opened by this test. Retire every returned bridge token
    // before closing its real Worker, including when a regression assertion fails.
    for (const token of tokens) {
      try {
        assert.equal(token.release({ writerReleased: true, effect: 'not-committed' }).localSettled, true);
      } catch (error) { failures.push(error); }
    }
    for (const handle of handles) {
      try {
        assert.equal(handle.close().closed, true);
        if (handle.inspect().workerStarted) {
          await until(() => handle.inspect().workerExitObserved, 'owned Worker exit');
          const state = handle.inspect();
          assert.equal(state.workerExitCode, 0);
          assert.equal(state.resourcesClosed, true);
          assert.equal(state.pending, false);
        }
      } catch (error) { failures.push(error); }
    }
    for (const child of children) {
      try { await stopOwnedChild(child); } catch (error) { failures.push(error); }
    }
    t.diagnostic(JSON.stringify({
      workerExits: handles.map(handle => handle.inspect().workerExitCode),
      dispatcherCloses: children.map(child => ({ exit: child.exit, close: child.closed })),
    }));
    if (failures.length) {
      throw new AggregateError(failures, 'Owned resources remain unconfirmed; retained ' + directory);
    }
    await fs.rm(directory, { recursive: true, force: true });
  });

  const copied = path.join(directory, 'sqlite-g');
  const logFile = path.join(directory, 'worker-observations.jsonl');
  await fs.writeFile(logFile, '', { flag: 'wx' });
  await fs.cp(productDirectory, copied, { recursive: true });
  // The product Worker body is unchanged. The entry wrapper records its existing
  // diagnostics and original acquire deadline without changing control messages.
  await fs.rename(path.join(copied, 'worker.mjs'), path.join(copied, 'product-worker.mjs'));
  await fs.writeFile(path.join(copied, 'worker.mjs'), [
    "import { appendFileSync } from 'node:fs';",
    "import { randomUUID } from 'node:crypto';",
    "import { workerData } from 'node:worker_threads';",
    'const workerId = randomUUID();',
    'function trace(record) {',
    '  appendFileSync(' + JSON.stringify(logFile) + ',',
    "    JSON.stringify({ ...record, workerId, atNs: String(process.hrtime.bigint()) }) + '\\n');",
    '}',
    'const port = workerData.port, post = port.postMessage.bind(port), listen = port.on.bind(port);',
    'port.postMessage = (message, ...rest) => {',
    "  if (message?.type === 'diagnostic') trace({ type: message.type,",
    '    operationId: message.operationId, phase: message.phase, code: message.code,',
    "    result: message.phase === 'launcher' ? message.result : undefined });",
    '  return post(message, ...rest);',
    '};',
    'port.on = (event, listener) => listen(event,',
    "  event === 'message' ? function (...args) {",
    '    const message = args[0];',
    "    if (message?.type === 'acquire') trace({ type: 'acquire',",
    '      operationId: message.operationId, channelDeadlineNs: message.channelDeadlineNs });',
    '    return listener.apply(this, args);',
    '  } : listener);',
    "trace({ type: 'worker', launch: workerData.config.launch });",
    "await import('./product-worker.mjs');",
    '',
  ].join('\n'), { flag: 'wx' });
  // Synthetic launcher outcome only: no child or listener is created here.
  // The reported PID is never used to signal or control a process.
  await fs.writeFile(path.join(copied, 'launcher.mjs'), [
    'export async function tryLaunchDispatcher() {',
    "  return { status: 'launched', launched: true, pid: process.pid,",
    '    startupObserved: false, localSettled: true };',
    '}',
    '',
  ].join('\n'));

  const { createAdmission } = await import(pathToFileURL(path.join(copied, 'admission.mjs')).href);
  const id = randomUUID();
  const config = withProtocolNamespace({
    endpoint: process.platform === 'win32'
      ? '\\\\.\\pipe\\shift-g-memory-' + id : path.join(directory, 'g.sock'),
    scope: 'startup-memory:' + id,
    queueDirectory: path.join(directory, 'tickets'),
    markerPath: path.join(directory, 'launcher.json'),
    // Deliberately omit launch: exercise createAdmission's default true.
  });
  const observations = () => {
    const text = readFileSync(logFile, 'utf8');
    // A concurrent append is not a complete record until its newline exists.
    return text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map(line => JSON.parse(line));
  };
  const ticketFiles = async () => {
    try { return (await fs.readdir(config.queueDirectory)).filter(name => ticketName.test(name)); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  return {
    config, observations,
    handle() { const handle = createAdmission(config); handles.push(handle); return handle; },
    async turn(handle, route) {
      const token = handle.acquire(context()); tokens.push(token);
      assert.equal(token.route, route);
      if (route === 'D') {
        const names = await ticketFiles();
        assert.equal(names.length, 1, 'D must have a real owned ticket');
        const ticket = JSON.parse(await fs.readFile(path.join(config.queueDirectory, names[0]), 'utf8'));
        assert.equal(ticket.operation, token.operationId);
        assert.equal(ticket.pid, process.pid);
      }
      const released = token.release({ writerReleased: true, effect: 'not-committed' });
      assert.equal(released.localSettled, true);
      assert.equal(released.writerReleased, true);
      if (route === 'G') assert.equal(released.remoteAcknowledged, true);
      else assert.notEqual(released.remoteAcknowledged, true);
      await until(() => observations().some(value => value.operationId === token.operationId
        && value.phase === 'locally-settled'), 'original local settlement diagnostic');
      assert.equal(handle.inspect().pending, false);
      assert.equal(handle.inspect().retired, false);
      assert.deepEqual(await ticketFiles(), []);
      return { operationId: token.operationId, route,
        events: observations().filter(value => value.operationId === token.operationId) };
    },
    async dispatcher() {
      // acquire() blocks this thread; the recovered listener must run in a real child.
      const child = spawn(process.execPath, [dispatcherEntry, config.endpoint, config.scope], {
        stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
      });
      const record = { child, events: [], stdout: '', stderr: '', exit: null, closed: null, error: null };
      children.push(record);
      let pending = '';
      child.stdout.on('data', chunk => {
        record.stdout += String(chunk); pending += String(chunk);
        for (;;) {
          const end = pending.indexOf('\n');
          if (end < 0) break;
          const line = pending.slice(0, end); pending = pending.slice(end + 1);
          try { record.events.push(JSON.parse(line)); } catch { /* retain original stdout */ }
        }
      });
      child.stderr.on('data', chunk => { record.stderr += String(chunk); });
      child.on('error', error => { record.error = String(error); });
      child.once('exit', (code, signal) => { record.exit = { code, signal }; });
      child.once('close', (code, signal) => { record.closed = { code, signal }; });
      await until(() => record.events.some(value => value.event === 'ready')
        || record.closed !== null || record.error !== null, 'owned dispatcher readiness');
      const ready = record.events.find(value => value.event === 'ready');
      assert.ok(ready, record.error || record.stderr || JSON.stringify(record.closed));
      assert.equal(ready.endpoint, config.endpoint);
      assert.equal(ready.scope, config.scope);
      assert.equal(ready.pid, child.pid);
      return record;
    },
  };
}

function phases(turn, phase) {
  return turn.events.filter(value => value.type === 'diagnostic' && value.phase === phase);
}
function originalRequest(turn) {
  const requests = turn.events.filter(value => value.type === 'acquire');
  assert.equal(requests.length, 1);
  return requests[0];
}
function assertInitialAllowance(turn) {
  const launch = phases(turn, 'launcher');
  assert.equal(launch.length, 1, 'A new client retains its normal startup attempt');
  assert.equal(launch[0].result.launched, true);
  assert.equal(launch[0].result.startupObserved, false);
  assert.equal(launch[0].result.localSettled, true);
  const refusals = phases(turn, 'channel-error');
  assert.ok(refusals.length > 1, 'The first unsuccessful startup retains its retry allowance');
  assert.ok(refusals.every(value => ['ENOENT', 'ECONNREFUSED'].includes(value.code)));
  const fallback = phases(turn, 'fallback-started');
  assert.equal(fallback.length, 1);
  // Compare semantic events with the original monotonic deadline. This is not
  // a machine-speed upper bound or a one-shot latency benchmark.
  assert.ok(BigInt(fallback[0].atNs) >= BigInt(originalRequest(turn).channelDeadlineNs),
    'The first launched-but-unavailable dispatcher keeps the complete channel allowance');
}

test('failed startup is remembered without suppressing fresh probes or same-client G recovery',
  { timeout: 45000 }, async t => {
    const f = await fixture(t);
    assert.equal(Object.hasOwn(f.config, 'launch'), false);
    const handle = f.handle();
    const first = await f.turn(handle, 'D');
    const later = await f.turn(handle, 'D');
    const dispatcher = await f.dispatcher();
    const recovered = await f.turn(handle, 'G');
    await stopOwnedChild(dispatcher);
    const fresh = await f.turn(f.handle(), 'D');

    t.diagnostic(JSON.stringify({
      refusalCounts: [first, later, fresh].map(turn => phases(turn, 'channel-error').length),
      launchCounts: [first, later, recovered, fresh].map(turn => phases(turn, 'launcher').length),
      recoveredRoute: recovered.route,
    }));
    assertInitialAllowance(first);
    assertInitialAllowance(fresh);
    const firstRequest = originalRequest(first), laterRequest = originalRequest(later);
    assert.equal(laterRequest.workerId, firstRequest.workerId);
    assert.equal(originalRequest(recovered).workerId, firstRequest.workerId);
    assert.notEqual(originalRequest(fresh).workerId, firstRequest.workerId);
    const starts = f.observations().filter(value => value.type === 'worker');
    assert.equal(starts.length, 2);
    assert.ok(starts.every(value => value.launch === true));

    assert.equal(phases(later, 'channel-error').length, 1,
      'A later turn must make one fresh probe, then use D without repeating the startup loop');
    assert.equal(phases(later, 'launcher').length, 0,
      'A failed channel must not restart the launcher on every turn of the same client');
    assert.equal(phases(later, 'fallback-started').length, 1);
    assert.equal(phases(recovered, 'fallback-started').length, 0,
      'The same handle must use the newly recovered G listener');
    assert.equal(phases(recovered, 'launcher').length, 0);
  });
