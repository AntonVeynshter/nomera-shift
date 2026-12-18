import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

function bounded(promise, ms, label) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label)), ms);
  })]).finally(() => clearTimeout(timer));
}

// The builtin Worker interception exists only in this retained child, never in
// the test runner or the other recovery suite.
test('actual admission exit listener preserves a native-owned D ticket until native terminal', {
  timeout: 30000,
}, async t => {
  const root = path.resolve(process.env.NOMERA_G_RECOVERY_TMP ?? os.tmpdir());
  await fs.mkdir(root, { recursive: true });
  const directory = await fs.mkdtemp(path.join(root, 'shift-g-admission-exit-'));
  const fixture = fileURLToPath(new URL('./fixtures/admission-worker-exit-child.mjs', import.meta.url));
  const child = spawn(process.execPath, [fixture, directory], {
    cwd: directory, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '', spawnError = null, observedExit = null, observedClose = null, passed = false;
  const events = [];
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.once('error', error => {
    spawnError = { code: error.code ?? null, message: error.message };
    events.push({ event: 'error', at: new Date().toISOString(), ...spawnError });
  });
  child.once('exit', (code, signal) => {
    observedExit = { code, signal };
    events.push({ event: 'exit', at: new Date().toISOString(), ...observedExit });
  });
  const closed = new Promise(resolve => child.once('close', (code, signal) => {
    observedClose = { code, signal };
    events.push({ event: 'close', at: new Date().toISOString(), ...observedClose });
    resolve(observedClose);
  }));
  try {
    const closure = await bounded(closed, 24000, 'Owned admission child exceeded its case guard');
    await fs.writeFile(path.join(directory, 'child.stdout'), stdout);
    await fs.writeFile(path.join(directory, 'child.stderr'), stderr);
    t.diagnostic(JSON.stringify({ childPid: child.pid ?? null, observedExit, observedClose, events, spawnError, stdout, stderr }));
    assert.equal(spawnError, null);
    assert.deepEqual(observedExit, { code: 0, signal: null }, 'The actual child exit must succeed');
    assert.deepEqual(closure, { code: 0, signal: null }, 'The actual child close must succeed');
    const resultLines = stdout.split(/\r?\n/).filter(line => line.startsWith('ADMISSION_EXIT_RESULT '));
    assert.equal(resultLines.length, 1, 'Exactly one actual child result is required');
    const result = JSON.parse(resultLines[0].slice('ADMISSION_EXIT_RESULT '.length));
    assert.equal(result.ok, true);
    assert.equal(result.workerExitObserved, true);
    assert.equal(result.nativeReleaseOracle, true);
    assert.equal(result.ticketRemovedAfterTerminal, true);
    assert.equal(result.cleanup.errors.length, 0);
    passed = true;
  } finally {
    if (!observedClose) {
      // Only the child handle created above may be terminated. Preserve unknown
      // closure and its fixture rather than inferring success from kill().
      child.kill('SIGTERM');
      try { await bounded(closed, 1500, 'Owned child did not close after SIGTERM'); }
      catch {
        child.kill('SIGKILL');
        try { await bounded(closed, 1500, 'Owned child closure remains unknown'); } catch {}
      }
    }
    if (passed && observedExit?.code === 0 && observedExit.signal === null
        && observedClose?.code === 0 && observedClose.signal === null) {
      await fs.rm(directory, { recursive: true });
    } else {
      await fs.writeFile(path.join(directory, 'child.stdout'), stdout);
      await fs.writeFile(path.join(directory, 'child.stderr'), stderr);
      await fs.writeFile(path.join(directory, 'CHILD_LIFETIME.json'),
        JSON.stringify({ childPid: child.pid ?? null, observedExit, observedClose, events, spawnError }, null, 2) + '\n');
      t.diagnostic('Owned failure fixture retained: ' + directory);
    }
  }
});
