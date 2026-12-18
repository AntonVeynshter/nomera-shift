import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { client, events, finishBuild, startBuild, until } from '../src/shift-example.mjs';

const cli = fileURLToPath(new URL('../bin/nomera-shift.mjs', import.meta.url));
function sandbox() {
  return fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'shift-')));
}
function clean(root) {
  fs.rmSync(root, { recursive: true, maxRetries: 10, retryDelay: 100 });
}

test('demo uses two client processes, survives the first, repeats and drains on interrupt', async () => {
  const root = sandbox();
  const scratch = join(root, 'my café project');
  fs.mkdirSync(scratch);
  const marker = join(root, '.nomera-shift');
  fs.writeFileSync(marker, 'unrelated');
  const env = { ...process.env, TMPDIR: scratch, TMP: scratch, TEMP: scratch, NOMERA_SHIFT_SESSION_ID: 'not-an-identity' };
  const options = { cwd: root, env, windowsHide: true };
  for (const args of [[], ['--version']]) {
    const probe = spawnSync(process.execPath, [cli, ...args], { ...options, encoding: 'utf8' });
    assert.equal(probe.status, 0, probe.stderr);
    assert.equal(JSON.parse(probe.stdout).ok, true);
    if (!args.length) {
      assert.ok(JSON.parse(probe.stdout).usage.includes('nomera-shift demo'));
      assert.ok(Buffer.byteLength(probe.stdout) <= 2048);
    }
  }
  const runs = new Set();
  for (const interrupt of [false, true]) {
    const args = [cli, 'demo'];
    if (interrupt && process.platform === 'win32') {
      const preload = join(root, 'interrupt.cjs');
      fs.writeFileSync(preload, "setTimeout(() => process.emit('SIGINT', 'SIGINT'), 2200).unref();");
      args.unshift('--require', preload);
    }
    const proc = spawn(process.execPath, args, options);
    let output = '', errors = '', signalled = false;
    proc.stdout.on('data', chunk => {
      output += chunk;
      // Windows process.kill terminates unconditionally. Test real Ctrl+C on POSIX and
      // exercise the same parent handler in-process on Windows via a preload.
      if (interrupt && process.platform !== 'win32' && !signalled && output.includes('blocksAfterExit')) {
        signalled = true;
        proc.kill('SIGINT');
      }
    });
    proc.stderr.on('data', chunk => { errors += chunk; });
    const status = await new Promise((resolve, reject) => {
      proc.on('error', reject);
      proc.on('close', resolve);
    });
    assert.equal(status, interrupt ? 130 : 0, errors + output);
    const lines = output.trim().split('\n').map(line => JSON.parse(line));
    const [a, progress, b, handoff] = lines;
    assert.notEqual(a.client, b.client);
    assert.notEqual(a.session, b.session);
    assert.equal(progress.clientA, 'exited');
    assert.ok(progress.blocksAfterExit > 0);
    assert.equal(progress.workload, a.workload);
    assert.equal(b.refused, 'ASSIGNMENT_NOT_EXPIRED');
    assert.equal(handoff.assignment, 'expired');
    assert.equal(handoff.holder, b.session);
    const states = lines.filter(row => row.observed).map(row => row.observed);
    assert.equal(states[0], 'running');
    assert.equal(states.at(-1), 'completed');
    assert.ok(states.every(state => ['running', 'completed', 'unknown'].includes(state)));
    if (states.includes('unknown')) assert.ok(lines.some(row => row.uncertain === a.run && row.next.includes('Do not start')));
    assert.ok(lines.filter(row => row.run).every(row => row.run === a.run));
    const last = lines.at(-1);
    assert.deepEqual([last.starts, last.entries, last.workload, last.files, last.verified, last.task],
      [1, 1, a.workload, 32, 65, 'completed']);
    assert.ok(!runs.has(a.run));
    runs.add(a.run);
    assert.deepEqual(fs.readdirSync(scratch), []);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'unrelated');
  }
  clean(root);
});

for (const missing of [false, true]) {
  test('a successor arrives after exit with ' + (missing ? 'a missing terminal record' : 'a complete outcome'), async () => {
    const root = sandbox();
    const a = client(root, 'first');
    const start = await startBuild(a, 0, 7000);
    const terminal = join(root, '.nomera-shift', 'operations', start.run, 'terminal.json');
    await until(() => fs.existsSync(terminal));
    const b = client(root, 'successor'), other = client(root, 'other');
    const before = await b.brief();
    await sleep(Math.max(0, Date.parse(before.expiresAt) - Date.now() + 40));
    if (missing) fs.renameSync(terminal, terminal + '.held');
    const expired = await b.brief();
    assert.equal(expired.assignment, 'expired');
    assert.equal((await b.takeover(expired)).ok, true);
    assert.equal((await other.takeover(expired)).ok, false);
    assert.equal((await other.takeover(await other.brief())).error.code, 'ASSIGNMENT_NOT_EXPIRED');
    const returned = await a.brief();
    assert.equal(returned.holder.sessionUuid, b.id);
    assert.equal(returned.run.id, start.run);
    assert.equal((await a.request('task', 'resume', 'hash')).ok, false);
    if (missing) {
      const observed = await b.task('resume');
      assert.equal(observed.runState, 'unknown');
      const pending = await b.brief();
      assert.equal(pending.run.pending, true);
      assert.equal(pending.run.id, start.run);
      assert.match(pending.run.action, /^No restart\. task resume$/);
      assert.notEqual(pending.state, 'completed');
      assert.equal((await b.request('task', 'finish', 'hash', '--evidence', 'unconfirmed')).ok, false);
      // Remove the productive lease as a possible explanation for the busy resource.
      await b.task('release', '--reason', 'Waiting for evidence', '--next', 'Inspect the existing receipt',
        '--revision', String(pending.revision), '--assignment', pending.assignmentId, '--generation', String(pending.generation));
      const released = (await b.task('show')).task;
      assert.equal(released.assignment, null);
      assert.equal(released.run.id, start.run);
      const conflicting = await other.call('task', 'create', '--id', 'other', '--title', 'Use worker',
        '--acceptance', 'Review', '--resource', 'worker');
      const refusal = await other.request('task', 'claim', 'other', '--revision', String(conflicting.revision));
      assert.equal(refusal.error.code, 'RESOURCE_BUSY');
      await b.task('claim', '--revision', String(released.revision));
      console.log(JSON.stringify({ run: start.run, state: observed.runState, action: pending.run.action,
        resource: refusal.error.code, withoutHolder: released.assignment === null, next: 'Inspect the original terminal record. Do not start a replacement.' }));
      fs.renameSync(terminal + '.held', terminal);
    }
    const last = await finishBuild(b, start.run);
    assert.equal(last.task, 'completed');
    assert.equal(events(root).filter(e => e.event === 'entry').length, 1);
    clean(root);
  });
}
