import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { randomUUID } from 'node:crypto';
import { startDispatcher } from '../src/sqlite-g/dispatcher.mjs';
import { tryLaunchDispatcher } from '../src/sqlite-g/launcher.mjs';
import { createAdmission } from '../src/sqlite-g/admission.mjs';
import { PROTOCOL as protocol, withProtocolNamespace } from '../src/sqlite-g/protocol.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
async function until(predicate, ms, description) {
  const end = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() >= end) throw new Error(description);
    await pause(10);
  }
}
async function guarded(promise, ms, description) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(description)), ms);
    })]);
  } finally { clearTimeout(timer); }
}
function fixture(t) {
  const base = process.env.NOMERA_SHIFT_TEST_FIXTURE_ROOT || os.tmpdir();
  const directory = fs.mkdtempSync(path.join(base, 'shift-g-dispatcher-'));
  const id = randomUUID();
  const config = withProtocolNamespace({
    endpoint: process.platform === 'win32' ? '\\\\.\\pipe\\shift-g-test-' + id : path.join(directory, 'g.sock'),
    scope: 'owned-é-g-test:' + id,
    markerPath: path.join(directory, 'launcher.json')
  });
  const peers = [], services = [], launches = [], bridges = [], bridgeTokens = [];
  t.diagnostic('owned fixture ' + directory);

  async function peer({ hello = true, scope = config.scope, version = protocol, fragmented = false } = {}) {
    const socket = net.createConnection(config.endpoint);
    const value = { socket, connectionId: randomUUID(), frames: [], errors: [], isClosed: false };
    const text = new StringDecoder('utf8'); let pending = '';
    value.closed = new Promise(resolve => socket.once('close', () => { value.isClosed = true; resolve(); }));
    socket.on('error', error => value.errors.push({ code: error.code, message: error.message }));
    socket.on('data', chunk => {
      pending += text.write(chunk);
      for (;;) {
        const split = pending.indexOf('\n'); if (split < 0) break;
        const line = pending.slice(0, split); pending = pending.slice(split + 1);
        try { value.frames.push(JSON.parse(line)); }
        catch (error) { value.errors.push({ message: String(error) }); socket.destroy(); }
      }
    });
    value.frame = (op, operationId, extra = {}) => ({
      protocol: version, scope, op, connectionId: value.connectionId,
      ...(operationId === undefined ? {} : { operationId }),
      ...(op === 'join' ? { remainingMs: 10000 } : {}), ...extra
    });
    value.send = (op, operationId, extra) => socket.write(JSON.stringify(value.frame(op, operationId, extra)) + '\n');
    value.has = (op, operationId) => value.frames.some(frame => frame.op === op &&
      (operationId === undefined || frame.operationId === operationId));
    value.next = async (op, operationId) => {
      await until(() => value.has(op, operationId) || value.isClosed, 3000, 'Missing real ' + op + ' frame');
      const frame = value.frames.find(item => item.op === op &&
        (operationId === undefined || item.operationId === operationId));
      assert.ok(frame, 'Peer closed before ' + op + ': ' + JSON.stringify(value.errors));
      assert.equal(frame.protocol, protocol); assert.equal(frame.scope, config.scope);
      assert.equal(frame.connectionId, value.connectionId);
      return frame;
    };
    peers.push(value);
    await guarded(new Promise((resolve, reject) => {
      socket.once('connect', resolve); socket.once('error', reject);
    }), 3000, 'Owned endpoint did not connect');
    if (hello) {
      const wire = Buffer.from(JSON.stringify(value.frame('hello')) + '\n');
      if (fragmented) {
        const split = wire.indexOf(Buffer.from('é')) + 1;
        assert.ok(split > 0);
        socket.write(wire.subarray(0, split));
        await pause(15);
        socket.write(wire.subarray(split));
      } else socket.write(wire);
      const welcome = await value.next('welcome');
      assert.match(welcome.dispatcherId, uuid); value.dispatcherId = welcome.dispatcherId;
    }
    return value;
  }
  function stateOfOwnedPid(record) {
    assert.ok(launches.includes(record) && Number.isSafeInteger(record.pid) && record.pid > 0);
    if (record.gone) return 'dead';
    try { process.kill(record.pid, 0); return 'alive'; }
    catch (error) {
      if (error.code === 'ESRCH') { record.gone = true; return 'dead'; }
      return 'unknown';
    }
  }
  const stopPromises = new WeakMap();
  async function observeOwnedPid(record, phase) {
    // Raw kernel-facing observation only. Neither Z nor removed metadata satisfies ESRCH.
    const row = { phase, at: new Date().toISOString(), testParentPid: process.pid,
      ownedPid: record.pid, token: record.token, command: '/bin/ps',
      args: ['-p', String(record.pid), '-o', 'pid=,ppid=,lstart=,stat=,command='],
      executionTimeoutMs: 750, probePid: null, exit: null, close: null, error: null,
      stdout: '', stderr: '', stdoutBytes: 0, stderrBytes: 0, truncated: false };
    record.stopAttempt.observations.push(row);
    if (process.platform !== 'darwin') {
      row.error = { code: 'DIAGNOSTIC_PLATFORM_UNSUPPORTED', platform: process.platform };
      t.diagnostic(JSON.stringify({ ownedPidObservation: row }));
      return row;
    }
    let child;
    try {
      child = spawn('/bin/ps', row.args, {
        stdio: ['ignore', 'pipe', 'pipe'], timeout: row.executionTimeoutMs, killSignal: 'SIGKILL'
      });
      row.probePid = child.pid ?? null;
    } catch (error) {
      row.error = { name: error.name, code: error.code ?? null, message: error.message };
      t.diagnostic(JSON.stringify({ ownedPidObservation: row }));
      return row;
    }
    const out = [], err = [];
    function capture(chunks, key, chunk) {
      row[key] += chunk.length;
      const retained = chunks.reduce((sum, value) => sum + value.length, 0);
      if (retained < 8192) chunks.push(chunk.subarray(0, 8192 - retained));
      if (row[key] > 8192) row.truncated = true;
    }
    child.stdout.on('data', chunk => capture(out, 'stdoutBytes', chunk));
    child.stderr.on('data', chunk => capture(err, 'stderrBytes', chunk));
    child.once('error', error => {
      row.error = { name: error.name, code: error.code ?? null, message: error.message };
    });
    child.once('exit', (code, signal) => {
      row.exit = { at: new Date().toISOString(), code, signal };
    });
    await new Promise(resolve => child.once('close', (code, signal) => {
      row.close = { at: new Date().toISOString(), code, signal }; resolve();
    }));
    row.stdout = Buffer.concat(out).toString('utf8');
    row.stderr = Buffer.concat(err).toString('utf8');
    t.diagnostic(JSON.stringify({ ownedPidObservation: row }));
    return row;
  }
  function stopOwnedLaunch(record) {
    const retained = stopPromises.get(record);
    if (retained) return retained; // t.after reuses the one original attempt, including its rejection.
    record.stopAttempt = { at: new Date().toISOString(), signal: null,
      observations: [], outcome: 'pending', failure: null };
    const attempt = (async () => {
      try {
        if (record.gone || stateOfOwnedPid(record) === 'dead') {
          record.stopAttempt.outcome = 'already-absent'; return;
        }
        const owner = JSON.parse(fs.readFileSync(config.markerPath + '.owner-' + record.token + '.json', 'utf8'));
        assert.equal(owner.pid, record.pid); assert.equal(owner.token, record.token);
        assert.equal(owner.endpoint, config.endpoint); assert.equal(owner.scope, config.scope);
        // The exact launcher result and matching child-owned record were retained before this signal.
        const signal = { requestedAt: new Date().toISOString(), name: 'SIGTERM',
          pid: record.pid, returned: false, returnType: null, returnValue: null, error: null };
        record.stopAttempt.signal = signal;
        try {
          const value = process.kill(record.pid, 'SIGTERM');
          signal.returned = true; signal.returnedAt = new Date().toISOString();
          signal.returnType = typeof value; signal.returnValue = value ?? null;
        } catch (error) {
          signal.error = { name: error.name, code: error.code ?? null, message: error.message };
          throw error;
        }
        // Start the original five-second wait before spawning any diagnostic process.
        const disappearance = until(() => stateOfOwnedPid(record) === 'dead', 5000,
          'Owned detached child exit remains unknown');
        const afterSignal = observeOwnedPid(record, 'after-owned-signal');
        try {
          await disappearance;
        } catch (error) {
          record.stopAttempt.failureObservedAt = new Date().toISOString();
          const atFailure = observeOwnedPid(record, 'original-five-second-failure');
          await Promise.allSettled([afterSignal, atFailure]);
          throw error; // Preserve the original failure and its stack; diagnostics never establish PASS.
        }
        await Promise.allSettled([afterSignal]);
        record.stopAttempt.outcome = 'esrch-observed';
      } catch (error) {
        record.stopAttempt.outcome = 'failed';
        record.stopAttempt.failure = { name: error.name, code: error.code ?? null,
          message: error.message, stack: error.stack };
        throw error;
      }
    })();
    stopPromises.set(record, attempt);
    return attempt;
  }
  function registerOwnedGeneration() {
    function read(file) {
      try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
      catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
    }
    const marker = read(config.markerPath);
    if (!marker) return null;
    assert.equal(marker.protocol, protocol); assert.equal(marker.endpoint, config.endpoint);
    assert.equal(marker.scope, config.scope); assert.match(marker.token, uuid);
    const owner = read(config.markerPath + '.owner-' + marker.token + '.json');
    const candidate = owner || read(config.markerPath + '.candidate-' + marker.token + '.json');
    if (!candidate) return null;
    assert.equal(candidate.protocol, protocol); assert.equal(candidate.token, marker.token);
    assert.equal(candidate.endpoint, config.endpoint); assert.equal(candidate.scope, config.scope);
    assert.ok(Number.isSafeInteger(candidate.pid) && candidate.pid > 0);
    let record = launches.find(value => value.token === marker.token);
    if (!record) {
      record = { status: 'observed-worker-launch', launched: true, pid: candidate.pid,
        token: marker.token, markerPath: config.markerPath, gone: false, descendantExitCode: 'UNKNOWN' };
      launches.push(record);
      t.diagnostic(JSON.stringify({ actualWorkerLaunchRecord: record }));
    }
    assert.equal(record.pid, candidate.pid);
    record.ownerRecordConfirmed = Boolean(owner);
    return record;
  }
  const f = {
    directory, config, peer, launches, registerOwnedGeneration,
    trackBridge(handle) { bridges.push(handle); return handle; },
    trackBridgeToken(token) { bridgeTokens.push(token); return token; },
    async server() {
      const service = await startDispatcher({ endpoint: config.endpoint, scope: config.scope });
      services.push(service); return service;
    },
    async launch() {
      const result = await tryLaunchDispatcher({ ...config,
        deadlineNs: process.hrtime.bigint() + 5000000000n });
      if (result.launched) launches.push({ ...result, gone: false, descendantExitCode: 'UNKNOWN' });
      t.diagnostic(JSON.stringify({ actualLauncherResult: result }));
      return result;
    },
    async connectLaunched() {
      const end = Date.now() + 5000;
      for (;;) {
        try { return await peer(); }
        catch (error) {
          if (Date.now() >= end) throw error;
          await pause(20);
        }
      }
    },
    stateOfOwnedPid, stopOwnedLaunch
  };
  t.after(async () => {
    const failures = [];
    for (const token of bridgeTokens) token.release({ writerReleased: true, effect: 'not-committed' });
    for (const bridge of bridges) {
      try {
        const state = bridge.close();
        assert.equal(state.closed, true);
        if (state.workerStarted)
          await until(() => bridge.inspect().workerExitObserved, 3000, 'Cold-launch Worker exit remains unknown');
      } catch (error) { failures.push(String(error)); }
    }
    if (bridges.length) {
      try {
        const record = registerOwnedGeneration();
        if (!record && fs.existsSync(config.markerPath)) failures.push('Own cold-launch metadata remains incomplete');
      } catch (error) { failures.push(String(error)); }
    }
    for (const value of peers) value.socket.destroy();
    for (const value of peers) {
      try { await guarded(value.closed, 3000, 'Own peer closure remains unknown'); }
      catch (error) { failures.push(String(error)); }
    }
    for (const service of services) {
      try { await guarded(service.close({ force: true }), 3000, 'Own server closure remains unknown'); }
      catch (error) { failures.push(String(error)); }
    }
    for (const record of launches) {
      try { await stopOwnedLaunch(record); } catch (error) { failures.push(String(error)); }
      t.diagnostic(JSON.stringify({ ownedLaunchLifecycle: record }));
    }
    if (failures.length === 0) fs.rmSync(directory, { recursive: true, force: true });
    else t.diagnostic('Retained own fixture after incomplete cleanup: ' + directory);
    assert.deepEqual(failures, []);
  });
  return f;
}
async function claim(peer, operationId) {
  peer.send('join', operationId);
  await peer.next('offer', operationId);
  peer.send('claim', operationId);
  await peer.next('claim', operationId);
}
async function done(peer, operationId) {
  peer.send('done', operationId);
  assert.equal((await peer.next('settled', operationId)).action, 'done');
}
async function remainsQueued(peer, operationId) {
  // Negative observation while another real peer has a positively acknowledged claim.
  await pause(80);
  assert.equal(peer.has('offer', operationId), false);
}

test('real frames and reused connections fence stale completion and claimed cancellation', { timeout: 15000 }, async t => {
  const f = fixture(t), service = await f.server();
  const a = await f.peer({ fragmented: true }), b = await f.peer();
  assert.equal(a.dispatcherId, service.dispatcherId); assert.equal(b.dispatcherId, a.dispatcherId);
  const a1 = randomUUID(), b1 = randomUUID(), a2 = randomUUID(), b2 = randomUUID();
  await claim(a, a1);
  b.send('join', b1);
  a.send('cancel', a1); a.send('done', randomUUID());
  b.send('done', a1); // Another welcomed connection cannot settle this holder.
  await remainsQueued(b, b1);
  await done(a, a1);
  await b.next('offer', b1); b.send('claim', b1); await b.next('claim', b1);
  a.send('join', a2);
  a.send('done', a1); a.send('cancel', a1);
  await remainsQueued(a, a2);
  await done(b, b1);
  await a.next('offer', a2); a.send('claim', a2); await a.next('claim', a2);
  b.send('join', b2);
  // Old identity frames on this same live socket may not disconnect or retire a2.
  a.send('done', a1); a.send('cancel', a2);
  a.send('done', a2, { connectionId: randomUUID() });
  await remainsQueued(b, b2);
  assert.equal(a.isClosed, false);
  await done(a, a2);
  await b.next('offer', b2);
  b.send('cancel', b2);
  assert.equal((await b.next('settled', b2)).action, 'cancel');
});

test('queued cancellation removes only that request and ordinary close drains an accepted offer', { timeout: 15000 }, async t => {
  const f = fixture(t), service = await f.server();
  const a = await f.peer(), b = await f.peer(), c = await f.peer();
  const a1 = randomUUID(), b1 = randomUUID(), c1 = randomUUID();
  await claim(a, a1); b.send('join', b1); c.send('join', c1);
  b.send('cancel', b1);
  assert.equal((await b.next('settled', b1)).action, 'cancel');
  await remainsQueued(c, c1);
  await done(a, a1);
  await c.next('offer', c1); // Positive admission evidence before starting the drain.
  let drainFinished = false;
  const drained = service.close().then(() => { drainFinished = true; });
  await guarded(b.closed, 3000, 'Cancelled inactive peer did not close during drain');
  c.send('claim', c1); await c.next('claim', c1);
  c.send('cancel', c1);
  await pause(80);
  assert.equal(drainFinished, false, 'Drain must retain the positively claimed operation');
  await done(c, c1);
  await guarded(drained, 3000, 'Real dispatcher drain did not complete');
  assert.equal(b.has('offer', b1), false);
});

test('exclusive binding and bounded wrong-scope frames do not alter another holder', { timeout: 15000 }, async t => {
  const f = fixture(t); await f.server();
  await assert.rejects(() => startDispatcher({ endpoint: f.config.endpoint, scope: f.config.scope }),
    error => error.code === 'EADDRINUSE');
  const holder = await f.peer(), waiting = await f.peer();
  const activeId = randomUUID(), waitingId = randomUUID();
  await claim(holder, activeId); waiting.send('join', waitingId);
  for (const change of [{ scope: f.config.scope + ':other' }, { protocol: 'shift-g/0' }]) {
    const bad = await f.peer({ hello: false });
    bad.socket.write(JSON.stringify(bad.frame('hello', undefined, change)) + '\n');
    await guarded(bad.closed, 3000, 'Wrong-scope/version peer was not refused');
    assert.equal(bad.frames.length, 0);
  }
  const oversized = await f.peer({ hello: false });
  const validJson = JSON.stringify(oversized.frame('hello'));
  oversized.socket.write(' '.repeat(4097 - Buffer.byteLength(validJson)) + validJson + '\n');
  await guarded(oversized.closed, 3000, 'Valid JSON exceeding the frame cap was not refused');
  const truncated = await f.peer({ hello: false });
  truncated.socket.end(JSON.stringify(truncated.frame('hello')).slice(0, -2));
  await guarded(truncated.closed, 3000, 'Truncated final frame was not refused');
  assert.equal(waiting.has('offer', waitingId), false);
  assert.equal(holder.isClosed, false);
  await done(holder, activeId);
  await waiting.next('offer', waitingId);
  waiting.send('cancel', waitingId); await waiting.next('settled', waitingId);
});

test('the actual launcher elects once, exits at default idle, and serves a new generation', { timeout: 55000 }, async t => {
  const f = fixture(t), began = process.hrtime.bigint();
  const results = await Promise.all([f.launch(), f.launch(), f.launch()]);
  const winners = results.filter(value => value.launched);
  assert.equal(winners.length, 1, 'Exclusive-create launcher ownership must suppress duplicate spawning');
  const first = f.launches[0];
  const peer = await f.connectLaunched();
  const firstDispatcher = peer.dispatcherId;
  assert.equal(fs.existsSync(f.config.markerPath), true);
  // No shortened idle configuration: the real default is 30000ms.
  await guarded(peer.closed, 40000, 'The default idle dispatcher did not close its real connection');
  const idleMs = Number(process.hrtime.bigint() - began) / 1e6;
  assert.ok(idleMs >= 30000, 'Default idle exit occurred before thirty seconds from launch start');
  await until(() => f.stateOfOwnedPid(first) === 'dead', 3000, 'Idle-owned process did not exit');
  assert.deepEqual(fs.readdirSync(f.directory), [], 'Normal idle exit must retire only its own marker and endpoint');

  const coldStarted = process.hrtime.bigint();
  const coldDeadline = coldStarted + 5000000000n;
  const originalContext = { remainingMs: () => Math.max(0, Number(coldDeadline - process.hrtime.bigint()) / 1e6) };
  const bridge = f.trackBridge(createAdmission({ ...f.config,
    queueDirectory: path.join(f.directory, 'tickets'), launch: true }));
  let coldToken, coldRoute, coldRelease, coldClose;
  try {
    coldToken = f.trackBridgeToken(bridge.acquire(originalContext));
    coldRoute = coldToken.route;
    assert.ok(['G', 'D'].includes(coldRoute), 'Cold startup may take the real one-second D cutover');
    await until(() => f.registerOwnedGeneration()?.ownerRecordConfirmed === true,
      Math.max(1, Math.ceil(originalContext.remainingMs())), 'Worker-launched child ownership was not observed');
  } finally {
    if (coldToken) coldRelease = coldToken.release({ writerReleased: true, effect: 'not-committed' });
    coldClose = bridge.close();
    if (coldClose.workerStarted)
      await until(() => bridge.inspect().workerExitObserved, 3000, 'Worker-launched bridge did not retire');
    f.registerOwnedGeneration(); // Retain an actual late child record even if setup failed.
  }
  assert.equal(coldRelease.writerReleased, true); assert.equal(coldRelease.effect, 'not-committed');
  assert.equal(coldClose.closed, true);
  const coldElapsedMs = Number(process.hrtime.bigint() - coldStarted) / 1e6;
  const next = await f.connectLaunched();
  assert.notEqual(next.dispatcherId, firstDispatcher);
  const operationId = randomUUID();
  await claim(next, operationId); await done(next, operationId);
  next.socket.end(); await guarded(next.closed, 3000, 'Restart peer did not close');
  await f.stopOwnedLaunch(f.launches[1]);
  // SIGTERM may be a forced termination on Windows. Fixture cleanup owns the remaining
  // exact generation files; this second stop is not a normal marker-retirement proof.
  t.diagnostic(JSON.stringify({ defaultIdleObservedMs: idleMs, firstDispatcher,
    secondDispatcher: next.dispatcherId, coldRoute, coldElapsedMs, coldRelease, coldClose,
    detachedExitCodes: 'UNKNOWN; owned ESRCH observations retained',
    restartCleanup: 'Owned signal/death observation; remaining own metadata is fixture cleanup' }));
});
