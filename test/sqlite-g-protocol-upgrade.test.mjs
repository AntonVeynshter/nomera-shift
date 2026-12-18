import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createAdmission } from '../src/sqlite-g/admission.mjs';
import { tryLaunchDispatcher } from '../src/sqlite-g/launcher.mjs';
import { PROTOCOL, MAX_SCOPE_BYTES, withProtocolNamespace, createMessageDecoder, encodeMessage } from '../src/sqlite-g/protocol.mjs';

const self = fileURLToPath(import.meta.url);
const legacyProtocol = 'shift-g/1';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const now = () => process.hrtime.bigint();

function context(ms) {
  const deadline = now() + BigInt(ms) * 1000000n;
  return { remainingMs: () => Math.max(0, Number(deadline - now()) / 1e6) };
}
async function until(check, ms, description) {
  const deadline = now() + BigInt(ms) * 1000000n;
  while (now() < deadline) {
    if (await check()) return;
    await pause(10);
  }
  assert.fail(description);
}
function within(promise, ms, description) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(description)), ms);
  })]).finally(() => clearTimeout(timer));
}
function processGone(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

function ownedLegacyChild(config) {
  const child = spawn(process.execPath, [self, '--owned-legacy-v1', JSON.stringify(config)], {
    stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  });
  const record = { child, pid: child.pid, messages: [], stdout: '', stderr: '', exit: null };
  let pending = '';
  child.stdout.on('data', chunk => {
    const text = String(chunk);
    record.stdout += text;
    pending += text;
    for (;;) {
      const newline = pending.indexOf('\n');
      if (newline < 0) break;
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      try { record.messages.push(JSON.parse(line)); } catch { /* retain original output */ }
    }
  });
  child.stderr.on('data', chunk => { record.stderr += String(chunk); });
  child.on('error', error => { record.spawnError = String(error); });
  record.closed = new Promise(resolve => child.once('close', (code, signal) => {
    record.exit = { code, signal };
    resolve(record.exit);
  }));
  return record;
}
async function stopLegacy(record) {
  if (record.exit !== null) return;
  record.child.kill('SIGTERM'); // Only this retained fixture ChildProcess handle.
  try { await within(record.closed, 3000, 'Legacy fixture did not close'); }
  catch {
    record.child.kill('SIGKILL');
    await within(record.closed, 3000, 'Legacy fixture closure remains unknown');
  }
}
async function legacyHello(config) {
  const connectionId = randomUUID();
  const socket = net.createConnection(config.endpoint);
  const closed = new Promise(resolve => socket.once('close', resolve));
  const reply = new Promise((resolve, reject) => {
    let pending = '';
    socket.once('error', reject);
    socket.once('close', () => reject(new Error('Legacy endpoint closed before welcome')));
    socket.once('connect', () => socket.write(JSON.stringify({
      protocol: legacyProtocol, scope: config.scope, op: 'hello', connectionId,
    }) + '\n'));
    socket.on('data', chunk => {
      pending += chunk;
      if (Buffer.byteLength(pending) > 4096) {
        reject(new Error('Legacy welcome exceeded its frame bound'));
        return;
      }
      const newline = pending.indexOf('\n');
      if (newline < 0) return;
      try { resolve(JSON.parse(pending.slice(0, newline))); } catch (error) { reject(error); }
    });
  });
  try {
    const value = await within(reply, 3000, 'Legacy endpoint did not return a real welcome');
    assert.equal(value.protocol, legacyProtocol);
    assert.equal(value.op, 'welcome');
    assert.equal(value.scope, config.scope);
    assert.equal(value.connectionId, connectionId);
    return value;
  } finally {
    socket.destroy();
    await within(closed, 2000, 'Legacy probe socket did not close');
  }
}

async function v2Welcome(config, deadlineNs) {
  let refusal;
  while (now() < deadlineNs) {
    const connectionId = randomUUID();
    const socket = net.createConnection(config.endpoint);
    const closed = new Promise(resolve => socket.once('close', resolve));
    const reply = new Promise((resolve, reject) => {
      const decoder = createMessageDecoder(resolve, { direction: 'server' });
      socket.on('error', reject);
      socket.once('close', () => reject(new Error('V2 endpoint closed before welcome')));
      socket.once('connect', () => {
        try {
          socket.write(encodeMessage({ protocol: PROTOCOL, scope: config.scope,
            op: 'hello', connectionId }, { direction: 'client' }));
        } catch (error) { reject(error); }
      });
      socket.on('data', chunk => {
        try { decoder.push(chunk); } catch (error) { reject(error); }
      });
    });
    try {
      const value = await within(reply, Math.max(1, Number(deadlineNs - now()) / 1e6),
        'V2 endpoint did not return a real welcome within the launch deadline');
      assert.equal(value.protocol, PROTOCOL);
      assert.equal(value.op, 'welcome');
      assert.equal(value.scope, config.scope);
      assert.equal(value.connectionId, connectionId);
      return value;
    } catch (error) {
      if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
      refusal = error;
    } finally {
      socket.destroy();
      await within(closed, 2000, 'V2 probe socket did not close');
    }
  }
  throw refusal || new Error('V2 welcome exhausted the launch deadline');
}

async function runLegacyResponder(config) {
  const dispatcherId = randomUUID();
  const sockets = new Set();
  let stopping = false;
  const server = net.createServer(socket => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    let pending = '';
    socket.on('data', chunk => {
      pending += chunk;
      if (Buffer.byteLength(pending) > 4096) { socket.destroy(); return; }
      for (;;) {
        const newline = pending.indexOf('\n');
        if (newline < 0) break;
        let frame;
        try { frame = JSON.parse(pending.slice(0, newline)); }
        catch { socket.destroy(); return; }
        pending = pending.slice(newline + 1);
        process.stdout.write(JSON.stringify({ event: 'hello', protocol: frame.protocol }) + '\n');
        if (frame.protocol !== legacyProtocol || frame.scope !== config.scope || frame.op !== 'hello') {
          socket.destroy();
          return;
        }
        socket.write(JSON.stringify({
          protocol: legacyProtocol, scope: config.scope, op: 'welcome',
          connectionId: frame.connectionId, dispatcherId,
        }) + '\n');
      }
    });
  });
  function close() {
    if (stopping) return;
    stopping = true;
    for (const socket of sockets) socket.destroy();
    if (server.listening) server.close();
  }
  process.once('SIGTERM', close);
  process.once('SIGINT', close);
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.endpoint, resolve);
    });
    const markerText = JSON.stringify({
      protocol: legacyProtocol, endpoint: config.endpoint, scope: config.scope,
      token: randomUUID(), launcherPid: process.pid,
    }) + '\n';
    fs.writeFileSync(config.markerPath, markerText, { flag: 'wx', mode: 0o600 });
    process.stdout.write(JSON.stringify({ event: 'ready', pid: process.pid, dispatcherId, markerText }) + '\n');
  } catch (error) {
    close();
    throw error;
  }
}

if (process.argv[2] === '--owned-legacy-v1') {
  try { await runLegacyResponder(JSON.parse(process.argv[3])); }
  catch (error) { console.error(error.stack || error); process.exitCode = 1; }
} else {
  test('G protocol namespace is deterministic, idempotent and accepts the original UTF-8 limit', () => {
    assert.equal(PROTOCOL, 'shift-g/2');
    for (const endpoint of ['\\\\.\\pipe\\g-upgrade-unit', '/tmp/g-upgrade-unit.sock']) {
      const raw = Object.freeze({
        endpoint, scope: 'owned-é-g-upgrade',
        markerPath: path.join(os.tmpdir(), 'g-upgrade-unit.json'),
        queueDirectory: path.join(os.tmpdir(), 'g-upgrade-unit-tickets'), launch: false,
      });
      const selected = withProtocolNamespace(raw);
      assert.equal(selected.endpoint, raw.endpoint + '.g2');
      assert.equal(selected.markerPath, raw.markerPath + '.g2');
      assert.notEqual(selected.scope, raw.scope);
      assert.equal(selected.queueDirectory, raw.queueDirectory);
      assert.equal(selected.launch, raw.launch);
      assert.deepEqual(withProtocolNamespace({ ...raw }), selected);
      assert.deepEqual(withProtocolNamespace(selected), selected);
      assert.notEqual(withProtocolNamespace({ ...raw, scope: raw.scope + ':other' }).scope, selected.scope);
      assert.equal(raw.endpoint, endpoint);
      assert.equal(raw.scope, 'owned-é-g-upgrade');

      const originalScope = 'é'.repeat(512);
      assert.equal(Buffer.byteLength(originalScope), MAX_SCOPE_BYTES);
      const maximum = withProtocolNamespace({ ...raw, scope: originalScope });
      assert.ok(Buffer.byteLength(maximum.scope) <= MAX_SCOPE_BYTES);
      assert.deepEqual(withProtocolNamespace(maximum), maximum);
      const admission = createAdmission({ ...raw, scope: originalScope });
      assert.equal(admission.inspect().workerStarted, false);
      assert.equal(admission.close().closed, true);
    }
  });

  test('a live v1 endpoint and marker survive v2 G admission from the same raw transport',
    { timeout: 35000 }, async t => {
      const parent = process.env.NOMERA_SHIFT_TEST_FIXTURE_ROOT ||
        (process.platform === 'darwin' ? '/tmp' : os.tmpdir());
      const directory = fs.mkdtempSync(path.join(parent, 'g-upgrade-'));
      const id = randomUUID();
      const raw = Object.freeze({
        endpoint: process.platform === 'win32' ? '\\\\.\\pipe\\g-upgrade-' + id : path.join(directory, 'g.sock'),
        scope: 'owned-g-upgrade:' + id,
        markerPath: path.join(directory, 'launcher.json'),
        queueDirectory: path.join(directory, 'tickets'),
        // Launch explicitly through the production launcher with a short owned
        // idle lifetime; admission cannot create an unobserved replacement here.
        launch: false,
      });
      const selected = withProtocolNamespace(raw);
      const legacy = ownedLegacyChild(raw);
      let launch = null, admission = null, token = null, ready = null, launchSettlement = null;
      t.diagnostic('owned protocol-upgrade fixture ' + directory);

      async function closeAdmission() {
        if (token) {
          token.release({ writerReleased: true, effect: 'not-committed' });
          token = null; // No SQL or domain callback is executed by this fixture.
        }
        if (!admission) return;
        const state = admission.close();
        assert.equal(state.closed, true);
        if (state.workerStarted)
          await until(() => admission.inspect().workerExitObserved, 4000, 'Owned admission Worker did not exit');
      }
      function settleDispatcher() {
        if (!launch) return Promise.resolve();
        return launchSettlement ??= observeDispatcherSettlement();
      }
      async function observeDispatcherSettlement() {
        assert.equal(launch.localSettled, true, 'Launcher ownership remains unsettled');
        if (!launch.launched) return;
        assert.ok(Number.isSafeInteger(launch.pid) && launch.pid > 0);
        assert.notEqual(launch.pid, process.pid);
        assert.notEqual(launch.pid, legacy.pid);
        // Observe only the actual PID returned by this owned launcher. Do not
        // kill a discovered process or erase its evidence to force closure.
        await until(() => processGone(launch.pid), 12000, 'Owned v2 dispatcher did not exit after idle close');
        assert.equal(fs.readdirSync(directory).some(name =>
          name === path.basename(selected.markerPath) ||
          name.startsWith(path.basename(selected.markerPath) + '.')), false,
        'Owned v2 launch records remain after dispatcher exit');
        if (process.platform !== 'win32') assert.equal(fs.existsSync(selected.endpoint), false);
        if (fs.existsSync(raw.queueDirectory)) assert.deepEqual(fs.readdirSync(raw.queueDirectory), [],
          'Shared D queue retains an owned ticket after G closure');
      }
      t.after(async () => {
        const failures = [];
        try { await closeAdmission(); } catch (error) { failures.push(String(error)); }
        try { await settleDispatcher(); } catch (error) { failures.push(String(error)); }
        try { await stopLegacy(legacy); } catch (error) { failures.push(String(error)); }
        t.diagnostic(JSON.stringify({ legacyPid: legacy.pid, legacyExit: legacy.exit,
          legacyStdout: legacy.stdout, legacyStderr: legacy.stderr, launch }));
        if (failures.length === 0) {
          if (ready) assert.equal(fs.readFileSync(raw.markerPath, 'utf8'), ready.markerText);
          fs.rmSync(directory, { recursive: true, force: true });
          assert.equal(fs.existsSync(directory), false);
        } else {
          t.diagnostic('Retained owned fixture after incomplete cleanup: ' + directory);
        }
        assert.deepEqual(failures, []);
      });

      await until(() => legacy.messages.some(value => value.event === 'ready') ||
        legacy.exit !== null || legacy.spawnError, 5000, 'Legacy fixture did not publish readiness');
      ready = legacy.messages.find(value => value.event === 'ready');
      assert.ok(ready, legacy.stderr || legacy.spawnError || 'Legacy fixture exited before readiness');
      assert.equal(ready.pid, legacy.pid);
      assert.equal(fs.readFileSync(raw.markerPath, 'utf8'), ready.markerText);
      const oldSocket = process.platform === 'win32' ? null : fs.lstatSync(raw.endpoint, { bigint: true });
      const before = await legacyHello(raw);
      assert.equal(before.dispatcherId, ready.dispatcherId);

      const launchDeadlineNs = now() + 6000000000n;
      launch = await tryLaunchDispatcher({ ...raw, deadlineNs: launchDeadlineNs, idleMs: 4000 });
      assert.equal(launch.localSettled, true);
      assert.equal(launch.status, 'launched', JSON.stringify(launch));
      assert.equal(launch.launched, true);
      assert.equal(launch.markerPath, selected.markerPath);
      // The external launcher confirms spawn, not a listening endpoint. With
      // local launch disabled, acquire must start after a real v2 welcome.
      await v2Welcome(selected, launchDeadlineNs);
      admission = createAdmission(raw);
      token = admission.acquire(context(6000));
      assert.equal(token.route, 'G', 'Version mismatch must not silently satisfy the test through D fallback');

      const ownerPath = selected.markerPath + '.owner-' + launch.token + '.json';
      await until(() => fs.existsSync(ownerPath), 2000, 'V2 dispatcher owner record was not published');
      const owner = JSON.parse(fs.readFileSync(ownerPath, 'utf8'));
      assert.equal(owner.protocol, PROTOCOL);
      assert.equal(owner.endpoint, selected.endpoint);
      assert.equal(owner.scope, selected.scope);
      assert.equal(owner.token, launch.token);
      assert.equal(owner.pid, launch.pid);
      assert.equal(fs.readFileSync(raw.markerPath, 'utf8'), ready.markerText);

      await closeAdmission();
      await settleDispatcher();
      assert.equal(legacy.exit, null, 'The old responder was stopped by the new runtime');
      const after = await legacyHello(raw);
      assert.equal(after.dispatcherId, before.dispatcherId);
      assert.equal(fs.readFileSync(raw.markerPath, 'utf8'), ready.markerText);
      if (oldSocket) {
        const currentSocket = fs.lstatSync(raw.endpoint, { bigint: true });
        assert.equal(currentSocket.dev, oldSocket.dev);
        assert.equal(currentSocket.ino, oldSocket.ino);
        assert.equal(currentSocket.birthtimeNs, oldSocket.birthtimeNs);
      }
      assert.equal(legacy.messages.some(value => value.event === 'hello' && value.protocol !== legacyProtocol), false);
    });
}
