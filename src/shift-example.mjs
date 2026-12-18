// The same application commands as a terminal session, against an owned scratch project.
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { runCLI } from './cli.mjs';

const fixture = name => fileURLToPath(new URL('../test/fixtures/handoff/' + name + '.mjs', import.meta.url));
const digest = '3eb4d1014a47fb3b810bd2555988dadae69d2d4c6c71a4c68b5c00453d264ebb';
const trial = 'data/experiment/';
const sha = data => createHash('sha256').update(data).digest('hex');
const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const runFixture = (name, ...args) => JSON.parse(execFileSync(process.execPath, [fixture(name), ...args],
  { timeout: 30000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }));

function check(condition, code) {
  if (!condition) throw new Error(code);
}
export function client(root, name, id = randomUUID()) {
  async function request(...args) {
    const { output } = await runCLI([...args, '--project', root, '--agent-id', id, '--agent', name]);
    return JSON.parse(output);
  }
  async function call(...args) {
    const result = await request(...args);
    check(result.ok, result.error?.code ?? 'COMMAND_FAILED');
    return result;
  }
  const task = (action, ...args) => call('task', action, 'hash', ...args);
  const takeover = card => request('task', 'takeover', 'hash', '--revision', String(card.revision),
    '--assignment', card.assignmentId, '--generation', String(card.generation),
    '--reason', 'Previous client exited', '--next', 'Inspect the existing build');
  return { id, root, call, request, task, takeover, brief: () => call('brief', '--task', 'hash') };
}

// Only complete, newline-terminated events are durable observations while the file grows.
export function events(root) {
  const dir = join(root, 'observer');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(name => name.endsWith('.jsonl')).flatMap(name =>
    fs.readFileSync(join(dir, name), 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line)));
}
export async function until(observe, timeout = 30000) {
  const end = performance.now() + timeout;
  do {
    const value = observe();
    if (value) return value;
    await sleep(50);
  } while (performance.now() < end);
  throw new Error('OBSERVATION_TIMEOUT');
}

export async function startBuild(a, delayMs = 26, leaseMs = 10000) {
  const { root, call, task } = a;
  await call('init', '--id', 'shift-example');
  runFixture('prepare-data', '--workspace-root', join(root, 'data'));
  const command = JSON.stringify({
    schemaVersion: 1, executable: process.execPath, cwd: '.', resourceId: 'worker',
    args: [fixture('workload'), '--trial-root', join(root, trial), '--observer-root', join(root, 'observer'),
      '--delay-ms', String(delayMs)],
    artifacts: [trial + 'result.json', trial + 'digest.txt'], resultRef: trial + 'result.json',
  });
  fs.writeFileSync(join(root, 'build.json'), command, { flag: 'wx' });
  const profile = join(root, '.nomera-shift/profile.json');
  fs.writeFileSync(profile, JSON.stringify({ ...read(profile), roles: [{ id: 'builder', capacity: 1, leaseMs }],
    runner: { adapter: 'local', commands: { 'build.json': sha(command) } } }));
  await call('command', 'check', 'build.json', '--resource', 'worker');
  const created = await call('task', 'create', '--id', 'hash', '--title', 'Build digest', '--role', 'builder',
    '--resource', 'worker', '--acceptance', 'Verify digest', '--artifact', trial + 'digest.txt', '--sha256', digest);
  const held = await task('claim', '--revision', String(created.revision));
  check(held.actorId === a.id, 'CLAIM_MISMATCH');
  const run = await task('start', '--attempt', randomUUID(), '--command', 'build.json', '--request-id', 'start-build');
  const started = await until(() => events(root).find(e => e.event === 'processing_started'));
  return { session: a.id, client: process.pid, run: run.runId, workload: started.pid, started: started.utc };
}

export async function adopt(b, report = () => {}) {
  const live = await b.brief();
  check(live.assignment === 'live' && live.holder.sessionUuid !== b.id && live.run?.pending &&
    live.resource === 'worker' && live.takeover.available === false, 'EXPECTED_LIVE_BUILD');
  const refused = await b.takeover(live);
  check(!refused.ok && refused.error.code === 'ASSIGNMENT_NOT_EXPIRED', 'EXPECTED_REFUSAL');
  report({ session: b.id, client: process.pid, run: live.run.id, resource: live.resource, refused: refused.error.code });
  await sleep(Math.max(0, Date.parse(live.expiresAt) - Date.now() + 30));
  const expired = await b.brief();
  check(expired.assignment === 'expired' && expired.assignmentId === live.assignmentId &&
    expired.run.id === live.run.id && expired.takeover.available, 'EXPECTED_EXPIRY');
  const result = await b.takeover(expired);
  check(result.ok, result.error?.code ?? 'TAKEOVER_FAILED');
  const next = await b.brief();
  check(next.holder.sessionUuid === b.id && next.run.id === live.run.id && next.resource === live.resource &&
    next.generation > live.generation, 'TAKEOVER_MISMATCH');
  report({ assignment: expired.assignment, generation: next.generation, holder: next.holder.sessionUuid });
  return next;
}

export async function finishBuild(b, runId, report = () => {}) {
  const { root, task } = b;
  const deadline = performance.now() + 60000;
  let previous, reconciled = false;
  for (;;) {
    const observed = await task('resume');
    check(observed.runId === runId, 'RUN_CHANGED');
    if (previous !== observed.runState) report({ run: runId, observed: observed.runState });
    previous = observed.runState;
    if (observed.runState === 'completed') break;
    const uncertain = observed.runState === 'unknown';
    check(uncertain || observed.runState === 'running', 'RECONCILE_ORIGINAL_RUN');
    if (uncertain) {
      check(!reconciled, 'RECONCILE_ORIGINAL_RUN');
      reconciled = true;
      report({ uncertain: runId, next: 'Inspect the original terminal record. Do not start a replacement.' });
    }
    // A cold client can spend seconds inspecting a running process on Windows.
    // Wait for the original receipt and renew from observed progress before inspecting again.
    const file = join(root, '.nomera-shift/operations', runId, 'terminal.json');
    let card = (await task('show')).task;
    for (;;) {
      check(performance.now() < deadline, 'OBSERVATION_TIMEOUT');
      if (Date.parse(card.assignment.expiresAt) - Date.now() < 6000) {
        const blocks = events(root).findLast(e => e.event === 'heartbeat')?.blocks;
        check(blocks, 'NO_PROGRESS');
        await task('renew', '--renewal-number', String(card.assignment.renewalNumber),
          '--progress', 'Hashed ' + blocks + ' blocks', '--evidence', observed.receiptRef);
        card = (await task('show')).task;
      }
      if (fs.existsSync(file)) break;
      await sleep(200);
    }
    const terminal = read(file);
    check(terminal.runId === runId && terminal.state === 'succeeded' && terminal.outcome?.exitCode === 0,
      'RECONCILE_ORIGINAL_RUN');
  }
  const verified = runFixture('verify-result', '--result', join(root, trial, 'result.json'),
    '--manifest', join(root, trial, 'manifest.json'));
  const log = events(root);
  const count = event => log.filter(e => e.event === event).length;
  const exit = log.at(-1);
  const terminal = read(join(root, '.nomera-shift/operations', runId, 'terminal.json'));
  check(count('entry') === 1 && count('processing_started') === 1 && count('exit') === 1 &&
    exit.event === 'exit' && exit.exit_code === 0 && exit.publication_state === 'complete' &&
    log.every(e => e.invocation_uuid === exit.invocation_uuid && e.pid === terminal.child.processId) &&
    terminal.runId === runId && verified.status === 'accepted_fixture_artifact' &&
    exit.result_file_sha256 === verified.result_file_sha256 && exit.digest_file_sha256 === digest, 'BUILD_EVIDENCE');
  const proof = await task('verify');
  check(proof.verificationRef && verified.digest_file_sha256 === digest, 'DIGEST_MISMATCH');
  await task('finish', '--evidence', proof.verificationRef);
  const last = (await task('show')).task;
  check(last.state === 'completed' && last.run.id === runId && last.technicalAcceptance, 'FINISH_MISMATCH');
  return { run: last.run.id, entries: count('entry'), starts: count('processing_started'), workload: exit.pid,
    files: verified.files, sha256: verified.sha256, verified: verified.digest_bytes, task: last.state };
}
