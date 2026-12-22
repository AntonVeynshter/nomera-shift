import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { pidLiveness } from '../src/sqlite-g/pid-liveness.mjs';
import { tryLaunchDispatcher } from '../src/sqlite-g/launcher.mjs';
import { PROTOCOL, withProtocolNamespace } from '../src/sqlite-g/protocol.mjs';

const linuxOnly = { skip: process.platform === 'linux' ? false : 'Zombie state is read from Linux procfs.' };
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(check, description, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() >= end) throw new Error(description);
    await pause(10);
  }
}
const procState = pid => {
  const text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  return text.slice(text.lastIndexOf(')') + 2, text.lastIndexOf(')') + 3);
};

// A Worker that ends before its child leaves nobody in this process to collect
// the exit status. The child then stays a zombie until this process exits.
async function zombie() {
  const worker = new Worker(`
    const { spawn } = require('node:child_process');
    const { parentPort } = require('node:worker_threads');
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
    child.once('spawn', () => { child.unref(); parentPort.postMessage(child.pid); });
  `, { eval: true });
  const exited = new Promise(resolve => worker.once('exit', resolve));
  const pid = await new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
  await exited;
  assert.equal(pidLiveness(pid), 'alive', 'A running child must stay alive');
  process.kill(pid, 'SIGKILL');
  await until(() => procState(pid) === 'Z', 'The killed child did not become a zombie');
  return pid;
}

test('liveness distinguishes running and collected processes', async () => {
  assert.equal(pidLiveness(process.pid), 'alive');
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const exit = new Promise(resolve => child.once('exit', resolve));
  await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject); });
  assert.equal(pidLiveness(child.pid), 'alive');
  child.kill('SIGKILL');
  await exit;
  assert.equal(pidLiveness(child.pid), 'dead');
});

test('an uncollected zombie is dead although signal 0 succeeds', linuxOnly, async () => {
  const pid = await zombie();
  assert.equal(process.kill(pid, 0), true);
  assert.equal(pidLiveness(pid), 'dead');
});

test('a zombie dispatcher does not block the next launch', linuxOnly, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-zombie-'));
  const config = withProtocolNamespace({ endpoint: path.join(directory, 'g.sock'),
    scope: 'zombie-test:' + randomUUID(), markerPath: path.join(directory, 'launcher.json') });
  let launched = null;
  t.after(async () => {
    if (launched?.pid) {
      try { process.kill(launched.pid, 'SIGTERM'); } catch { /* Already gone. */ }
      await until(() => pidLiveness(launched.pid) === 'dead', 'The successor did not stop');
    }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  // The records left by a dispatcher that crashed before retiring its marker.
  const pid = await zombie(), token = randomUUID();
  const base = { protocol: PROTOCOL, endpoint: config.endpoint, scope: config.scope, token };
  fs.writeFileSync(config.markerPath, JSON.stringify({ ...base, launcherPid: process.pid }) + '\n');
  fs.writeFileSync(`${config.markerPath}.owner-${token}.json`, JSON.stringify({ ...base, pid }) + '\n');

  launched = await tryLaunchDispatcher({ ...config, deadlineNs: process.hrtime.bigint() + 5_000_000_000n });
  assert.equal(launched.status, 'launched', JSON.stringify(launched));
  assert.notEqual(launched.pid, pid);
});
