import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';

const workerUrl = new URL('../src/lifecycle-worker.mjs', import.meta.url).href;
const childSource = `
  import fs from 'node:fs';
  process.on('uncaughtExceptionMonitor', error => {
    fs.writeSync(1, JSON.stringify({ event: 'uncaught', code: error.code,
      priorExitCode: process.exitCode }) + '\\n');
  });
  process.stdin.once('data', async () => {
    process.stdin.pause();
    // argv has no worker argument tuple: refusal precedes project or payload access.
    await import(process.argv[1]);
    setImmediate(() => fs.writeSync(1, JSON.stringify({
      event: 'after-import', exitCode: process.exitCode,
    }) + '\\n'));
  });
  process.stdin.resume();
  fs.writeSync(1, JSON.stringify({ event: 'ready' }) + '\\n');
`;

async function observeRefusal(closeStderr) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', childSource, workerUrl], {
    windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '', triggered = false, pipeClosed = false, timedOut = false;
  let spawnError = null, exitEvent = null;
  child.once('error', error => { spawnError = error; });
  child.once('exit', (code, signal) => { exitEvent = { code, signal }; });
  child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
  child.stdout.on('data', chunk => {
    stdout += chunk.toString('utf8');
    if (triggered || !stdout.includes('{"event":"ready"}\n')) return;
    triggered = true;
    if (closeStderr) {
      // The child cannot import the worker until the parent's read handle is closed.
      child.stderr.once('close', () => {
        pipeClosed = true;
        child.stdin.end('go\n');
      });
      child.stderr.destroy();
    } else child.stdin.end('go\n');
  });
  const timer = setTimeout(() => {
    timedOut = true;
    if (child.exitCode === null && child.signalCode === null) child.kill();
  }, 15000);
  timer.unref();
  const closed = await new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  clearTimeout(timer);
  assert.equal(spawnError, null);
  assert.equal(timedOut, false, 'The original child must close normally');
  assert.equal(triggered, true);
  assert.equal(pipeClosed, closeStderr);
  assert.deepEqual(exitEvent, { code: 2, signal: null });
  assert.deepEqual(closed, exitEvent);
  assert.deepEqual(stdout.trim().split('\n').map(line => JSON.parse(line)), [
    { event: 'ready' },
    { event: 'after-import', exitCode: 2 },
  ], 'The primary exit survives the next tick without an unhandled diagnostic error');
  return stderr;
}

test('worker primary refusal retains exit 2 and its existing stderr diagnostic', async () => {
  assert.equal(await observeRefusal(false), 'NOMERA_SHIFT_SUPERVISOR_UNCONFIRMED\n');
});

test('worker primary refusal retains exit 2 after its real stderr pipe closes', async () => {
  assert.equal(await observeRefusal(true), '');
});
