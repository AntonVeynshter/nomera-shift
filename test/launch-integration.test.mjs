import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { initializeProject, loadProject } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';
import { reserveRun, inspectRun as inspectOperation } from '../src/lifecycle.mjs';
import { launchTask } from '../src/launch.mjs';
import { VERSION } from '../src/version.mjs';
import { beadsOptions } from './support/beads.mjs';

const cliFile = fileURLToPath(new URL('../bin/nomera-shift.mjs', import.meta.url));
const expectedBytes = Buffer.from('One admitted launch.\n');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const person = name => ({ sessionUuid: randomUUID(), name });
const ctx = (actor, task, extra = {}) => ({
  requestId: randomUUID(), actor,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}), ...extra,
});

// A successful setup mutation returns original short facts. Read its live task
// immediately, and bind that separate setup snapshot to the committed revision.
function readAfter(store, receipt) {
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

async function waitFor(probe, description, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await probe();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${description}.`);
}

function counter(root) {
  const directory = path.join(root, 'independent-counter');
  if (!fs.existsSync(directory)) return { entries: [], exits: [] };
  const events = fs.readdirSync(directory).filter(name => name.endsWith('.jsonl')).flatMap(name => {
    const value = fs.readFileSync(path.join(directory, name), 'utf8');
    return value.slice(0, value.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map(JSON.parse);
  });
  return { entries: events.filter(event => event.event === 'entry'), exits: events.filter(event => event.event === 'exit') };
}

function fixture(t, taskId) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-launch-integration-'));
  const stores = [];
  const f = { root, passed: false, launched: false };
  t.after(async () => {
    for (const store of stores) { try { store.close(); } catch {} }
    if (f.launched) {
      fs.writeFileSync(path.join(root, 'release.txt'), 'release own fixture\n');
      try {
        await waitFor(() => {
          const observed = counter(root);
          return observed.entries.length > 0 && observed.entries.every(entry =>
            observed.exits.some(exit => exit.invocationId === entry.invocationId));
        }, 'this fixture payload to finish', 15000);
      } catch (error) { t.diagnostic(error.message); f.passed = false; }
    }
    if (f.passed) fs.rmSync(root, { recursive: true, force: true });
    else t.diagnostic(`Failure evidence retained: ${root}`);
  });
  const profile = initializeProject(root, { id: 'launch-integration', ...beadsOptions() });
  // This payload does not import Shift or inspect its receipts. Each real entry
  // gets a distinct witness, even if a duplicate would fail its output write.
  const payload = path.join(root, 'payload.mjs');
  fs.writeFileSync(payload, `import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
const root = process.argv[2], invocationId = randomUUID();
const directory = path.join(root, 'independent-counter');
fs.mkdirSync(directory, { recursive: true });
const file = path.join(directory, invocationId + '.jsonl');
const record = (event, flags) => {
  const fd = fs.openSync(file, flags, 0o600);
  try { fs.writeFileSync(fd, JSON.stringify({ event, invocationId, pid: process.pid, parentPid: process.ppid, at: new Date().toISOString() }) + '\\n'); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
};
record('entry', 'wx');
try {
  const deadline = Date.now() + 60000;
  while (!fs.existsSync(path.join(root, 'release.txt')) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
  if (!fs.existsSync(path.join(root, 'release.txt'))) throw Error('Fixture release timed out.');
  fs.writeFileSync(path.join(root, 'artifact.txt'), 'One admitted launch.\\n', { flag: 'wx' });
} catch { process.exitCode = 28; }
finally { record('exit', 'a'); }
`);
  const commandBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, executable: process.execPath,
    args: [payload, root], cwd: '.', artifacts: ['artifact.txt'], resultRef: 'artifact.txt' }) + '\n');
  fs.writeFileSync(path.join(root, 'command.json'), commandBytes);
  const json = JSON.parse(fs.readFileSync(profile.profileFile, 'utf8'));
  json.runner = { adapter: 'local', commands: { 'command.json': hash(commandBytes) } };
  fs.writeFileSync(profile.profileFile, JSON.stringify(json) + '\n');
  const clock = Date.now();
  const settings = { dbPath: profile.dbPath, projectId: profile.projectId, ...beadsOptions(), now: () => clock,
    authorize: () => true, verifyLaunch: () => true };
  const open = more => { const store = openStore({ ...settings, ...more }); stores.push(store); return store; };
  const store = open({ initialize: true });
  const actor = person('Initial worker'), successor = person('Successor');
  let task = readAfter(store, store.createTask({ ...(taskId === undefined ? {} : { id: taskId }),
    title: 'Produce the agreed artifact', resource: 'fixture-cpu',
    acceptance: { criterion: { type: 'sha256', artifact: 'artifact.txt', expectedSha256: hash(expectedBytes) } } }, ctx(actor)));
  task = readAfter(store, store.claimTask(task.id, {}, ctx(actor, task)));
  const reserve = (current, holder, attemptId = randomUUID()) => reserveRun({
    projectRoot: root, projectId: profile.projectId, taskId: current.id, resourceId: current.resource,
    taskRevision: current.revision, assignmentId: current.assignment.id, initiatingSessionId: holder.sessionUuid,
    attemptId, commandRef: 'command.json', shiftVersion: VERSION,
  });
  Object.assign(f, { profile, settings, open, store, actor, successor, task, reserve, commandBytes, clock });
  return f;
}

function cli(root, actor, args, { discardOutput = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliFile, ...args, '--project', root,
      '--agent-id', actor.sessionUuid, '--agent', actor.name], {
      cwd: root, shell: false, windowsHide: true,
      stdio: ['ignore', discardOutput ? 'ignore' : 'pipe', 'pipe'],
    });
    let stdout = Buffer.alloc(0), stderr = Buffer.alloc(0);
    child.stdout?.on('data', chunk => { stdout = Buffer.concat([stdout, chunk]); });
    child.stderr.on('data', chunk => { stderr = Buffer.concat([stderr, chunk]); });
    const timer = setTimeout(() => { child.kill(); reject(Error('Own CLI test process timed out.')); }, 45000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      try {
        assert.equal(signal, null);
        assert.equal(stderr.length, 0, stderr.toString('utf8'));
        assert.ok(stdout.length <= 2048, 'Actual CLI stdout must be bounded UTF-8.');
        resolve({ code, pid: child.pid, result: discardOutput ? null : JSON.parse(stdout.toString('utf8')) });
      } catch (error) { reject(error); }
    });
  });
}

test('launch admission fences revision, holder, lease and approval; a committed grant gap never starts on replay', { timeout: 90000 }, async t => {
  const f = fixture(t);
  const reservation = await f.reserve(f.task, f.actor);
  const input = { reservation };
  const before = f.store.events({}).items.length;
  assert.throws(() => f.open({ authorize: undefined }).authorizeLaunchTask(f.task.id, input, ctx(f.actor, f.task)), { code: 'NOT_AUTHORIZED' });
  for (const verifyLaunch of [undefined, () => 1]) {
    assert.throws(() => f.open({ verifyLaunch }).authorizeLaunchTask(f.task.id, input, ctx(f.actor, f.task)), { code: 'LAUNCH_UNVERIFIED' });
  }
  const moved = readAfter(f.store, f.store.transferTask(f.task.id,
    { to: f.successor, reason: 'Known fixture successor.' }, ctx(f.actor, f.task)));
  assert.throws(() => f.store.authorizeLaunchTask(moved.id, input, ctx(f.actor, f.task)), { code: 'REVISION_CONFLICT' });
  assert.throws(() => f.store.authorizeLaunchTask(moved.id, input, ctx(f.actor, moved, { assignmentId: f.task.assignment.id })), { code: 'STALE_ASSIGNMENT' });
  assert.throws(() => f.open({ now: () => f.clock + 3600001 }).authorizeLaunchTask(moved.id, input, ctx(f.successor, moved)), { code: 'ASSIGNMENT_EXPIRED' });
  assert.equal(f.store.getTask(moved.id).run, null);
  assert.equal(f.store.events({}).items.length, before + 1, 'Only the explicit transfer committed.');
  const currentReservation = await f.reserve(moved, f.successor);
  assert.throws(() => f.store.authorizeLaunchTask(moved.id, { reservation: { ...currentReservation, resourceId: 'other-resource' } }, ctx(f.successor, moved)), { code: 'LAUNCH_IDENTITY_MISMATCH' });
  let unnamed = readAfter(f.store, f.store.createTask({ title: 'No named launch resource', acceptance: 'Fixture result.' }, ctx(f.actor)));
  unnamed = readAfter(f.store, f.store.claimTask(unnamed.id, {}, ctx(f.actor, unnamed)));
  const unnamedReservation = { ...currentReservation, taskId: unnamed.id, taskRevision: unnamed.revision,
    assignmentId: unnamed.assignment.id, initiatingSessionId: f.actor.sessionUuid };
  assert.throws(() => f.store.authorizeLaunchTask(unnamed.id, { reservation: unnamedReservation }, ctx(f.actor, unnamed)), { code: 'LAUNCH_IDENTITY_MISMATCH' });
  assert.equal(f.store.getTask(unnamed.id).run, null);
  const request = ctx(f.successor, moved);
  const committed = f.store.authorizeLaunchTask(moved.id, { reservation: currentReservation }, request);
  const granted = readAfter(f.store, committed);
  assert.equal(granted.run.launchGrant.authorized, true);
  assert.equal(granted.run.launchGrant.reservationAttached, true);
  assert.equal(granted.run.runId, currentReservation.runId);
  assert.equal(granted.run.launchGrant.assignmentId, moved.assignment.id);
  assert.equal(committed.result.runId, currentReservation.runId);
  assert.equal(committed.result.assignmentId, moved.assignment.id);
  assert.equal(committed.result.grantId, granted.run.launchGrant.grantId);
  assert.deepEqual(f.store.getRequest(request.requestId).result, committed);
  assert.deepEqual(f.store.authorizeLaunchTask(moved.id, { reservation: currentReservation }, request), committed);
  assert.equal(f.store.events({}).items.filter(event => event.action === 'launch').length, 1);
  // Simulate origin loss after atomic task+grant commit but before the latch or
  // supervisor spawn. The fresh CLI may only observe this reserved operation.
  const reply = await cli(f.root, f.successor, ['task', 'start', moved.id, '--command', 'command.json',
    '--attempt', currentReservation.attemptId, '--request-id', randomUUID()]);
  assert.equal(reply.code, 0);
  assert.equal(reply.result.ok, true);
  assert.equal((await inspectOperation({ projectRoot: f.root, runId: currentReservation.runId })).state, 'reserved');
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'operations', currentReservation.runId, 'launch-claim.json')), false);
  assert.equal(counter(f.root).entries.length, 0);
  assert.equal(f.store.getTask(moved.id).revision, committed.revision);
  f.passed = true;
});

test('fresh CLI recovers a lost start reply and observes one original process across request and holder changes', { timeout: 150000 }, async t => {
  const f = fixture(t), id = f.task.id;
  const attempt = randomUUID(), grantRequest = randomUUID();
  const start = requestId => ['task', 'start', id, '--command', 'command.json', '--attempt', attempt, '--request-id', requestId];
  const approvedProfile = fs.readFileSync(f.profile.profileFile);
  const noApproval = JSON.parse(approvedProfile);
  noApproval.runner.commands = {};
  fs.writeFileSync(f.profile.profileFile, JSON.stringify(noApproval));
  const denied = await cli(f.root, f.actor, start(randomUUID()));
  assert.equal(denied.result.ok, false);
  assert.equal(denied.result.error.code, 'COMMAND_NOT_APPROVED');
  assert.equal(f.store.getTask(id).run, null);
  fs.writeFileSync(f.profile.profileFile, approvedProfile);
  fs.writeFileSync(path.join(f.root, 'command.json'), Buffer.concat([f.commandBytes, Buffer.from(' ')]));
  const changedCommand = await cli(f.root, f.actor, start(randomUUID()));
  assert.equal(changedCommand.result.ok, false);
  assert.equal(changedCommand.result.error.code, 'COMMAND_CHANGED');
  assert.equal(f.store.getTask(id).run, null);
  assert.equal(counter(f.root).entries.length, 0);
  fs.writeFileSync(path.join(f.root, 'command.json'), f.commandBytes);
  f.launched = true;
  const lost = await cli(f.root, f.actor, start(grantRequest), { discardOutput: true });
  assert.equal(lost.code, 0);
  const found = f.store.getTask(id);
  assert.equal(found.run.attemptId, attempt);
  const runId = found.run.runId;
  assert.equal(f.store.getRequest(grantRequest).result.result.runId, runId);
  await waitFor(() => counter(f.root).entries.length === 1, 'the independent payload entry');
  const running = await waitFor(async () => {
    const observed = await inspectOperation({ projectRoot: f.root, runId });
    return observed.state === 'running' ? observed : false;
  }, 'the original running operation');
  const replay = await cli(f.root, f.actor, start(grantRequest));
  assert.equal(replay.code, 0);
  assert.equal(replay.result.ok, true);
  assert.notEqual(replay.pid, lost.pid, 'Recovery is a distinct OS client.');
  const transfer = await cli(f.root, f.actor, ['task', 'transfer', id, '--to-agent-id', f.successor.sessionUuid,
    '--to-agent', f.successor.name, '--reason', 'Continue observing the existing operation.']);
  assert.equal(transfer.result.ok, true);
  const nextRequest = randomUUID();
  assert.equal((await cli(f.root, f.successor, start(nextRequest))).result.ok, true);
  assert.equal(f.store.getRequest(nextRequest), null, 'Observation must not create another launch grant.');
  const different = await cli(f.root, f.successor, ['task', 'start', id, '--command', 'command.json',
    '--attempt', randomUUID(), '--request-id', randomUUID()]);
  assert.equal(different.result.ok, false);
  assert.equal(f.store.getTask(id).run.runId, runId);
  assert.equal(f.store.events({}).items.filter(event => event.action === 'launch').length, 1);
  assert.equal(counter(f.root).entries.length, 1);
  fs.writeFileSync(path.join(f.root, 'release.txt'), 'release own fixture\n');
  const terminal = await waitFor(async () => {
    const observed = await inspectOperation({ projectRoot: f.root, runId });
    return ['succeeded', 'failed'].includes(observed.state) ? observed : false;
  }, 'the original operation result');
  assert.equal(terminal.state, 'succeeded');
  assert.equal(terminal.outcome.exitCode, 0);
  assert.deepEqual(terminal.instance, running.instance);
  assert.equal(terminal.attemptId, attempt);
  assert.equal(terminal.initiatingSessionId, f.actor.sessionUuid);
  assert.deepEqual(fs.readFileSync(path.join(f.root, 'artifact.txt')), expectedBytes);
  assert.equal((await cli(f.root, f.successor, ['task', 'resume', id])).result.ok, true);
  const verified = await cli(f.root, f.successor, ['task', 'verify', id]);
  assert.equal(verified.result.sha256, hash(expectedBytes));
  const finished = await cli(f.root, f.successor, ['task', 'finish', id, '--evidence', verified.result.verificationRef]);
  assert.equal(finished.result.result.state, 'completed');
  assert.equal(counter(f.root).entries.length, 1);
  assert.equal(counter(f.root).exits.length, 1);
  f.passed = true;
});

test('stale start snapshots cannot turn a replayed grant into a launch or reuse another intent receipt', { timeout: 60000 }, async t => {
  const f = fixture(t), profile = loadProject(f.root);
  const request = ctx(f.actor, f.task), attemptId = randomUUID();
  const unrelatedRequest = f.store.events({}).items.find(event => event.action === 'create').details.requestId;
  const launch = (task, requestId) => launchTask({ profile, store: f.store, task, actor: f.actor,
    requestId, attemptId, commandRef: 'command.json',
    expectedRevision: task.revision, assignmentId: task.assignment.id,
    assignmentGeneration: task.assignmentGeneration });
  // A colliding request must refuse before even writing a new reservation.
  await assert.rejects(() => launch(f.task, unrelatedRequest), { code: 'REQUEST_ID_CONFLICT' });
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'operations')), false);
  const reservation = await f.reserve(f.task, f.actor, attemptId);
  const { replayed: ignoredReplay, ...reserved } = reservation;
  const admitted = f.store.authorizeLaunchTask(f.task.id, { reservation: reserved }, request);
  const admittedTask = readAfter(f.store, admitted);
  assert.equal(f.task.run, null, 'The in-flight caller still holds its pre-grant snapshot.');
  await assert.rejects(() => launch(admittedTask, unrelatedRequest), { code: 'REQUEST_ID_CONFLICT' });
  const recovered = await launch(f.task, request.requestId);
  assert.equal(recovered.observationOnly, true);
  assert.equal(recovered.observation.runId, reservation.runId);
  assert.equal(recovered.observation.state, 'reserved');
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'operations', reservation.runId, 'launch-claim.json')), false);
  assert.equal(counter(f.root).entries.length, 0);
  assert.equal(f.store.getTask(f.task.id).revision, admitted.revision);
  assert.deepEqual(f.store.getRequest(request.requestId).result, admitted);
  assert.equal(f.store.events({}).items.filter(event => event.action === 'launch').length, 1);
  f.passed = true;
});

for (const [label, taskId] of [
  ['Cyrillic and spaces', '  Task Ж with spaces  '],
  ['ASCII 129', 'x'.repeat(129)],
  ['emoji 200 UTF-16', '😀'.repeat(100)],
]) {
  test('M05 task ID survives real launch and replay: ' + label, { timeout: 90000 }, async t => {
    const f = fixture(t, taskId), profile = loadProject(f.root);
    assert.equal(f.task.id, taskId, 'M02 retains the original task identity');
    const attemptId = randomUUID(), requestId = randomUUID();
    const launch = (task, request) => launchTask({
      profile, store: f.store, task, actor: f.actor, requestId: request, attemptId,
      commandRef: 'command.json', expectedRevision: task.revision,
      assignmentId: task.assignment.id, assignmentGeneration: task.assignmentGeneration,
      retainObservation: true,
    });
    f.launched = true;
    const first = await launch(f.task, requestId);
    await waitFor(() => counter(f.root).entries.length === 1, 'one actual payload entry');
    const linked = f.store.getTask(taskId);
    const replay = await launch(linked, requestId);
    assert.equal(replay.observationOnly, true);
    assert.equal(replay.replayed, true);
    const anotherRequest = randomUUID();
    const observed = await launch(f.store.getTask(taskId), anotherRequest);
    assert.equal(observed.observationOnly, true);
    assert.equal(f.store.getRequest(anotherRequest), null, 'Observation does not admit a new launch');
    for (const result of [first, replay, observed]) {
      assert.equal(result.observation.taskId, taskId);
      assert.equal(result.observation.runId, linked.run.runId);
      assert.equal(result.observation.attemptId, attemptId);
      assert.equal(result.observation.assignmentId, f.task.assignment.id);
      assert.equal(result.observation.initiatingSessionId, f.actor.sessionUuid);
    }
    assert.equal(f.store.events({}).items.filter(event => event.action === 'launch').length, 1);
    assert.equal(counter(f.root).entries.length, 1, 'Repeating the request never starts another payload');
    fs.writeFileSync(path.join(f.root, 'release.txt'), 'release own fixture\n');
    const terminal = await waitFor(async () => {
      const receipt = await inspectOperation({ projectRoot: f.root, runId: linked.run.runId });
      return ['succeeded', 'failed'].includes(receipt.state) ? receipt : false;
    }, 'the original operation result');
    assert.equal(terminal.state, 'succeeded');
    assert.equal(terminal.outcome.exitCode, 0);
    assert.equal(terminal.taskId, taskId);
    assert.equal(terminal.runId, linked.run.runId);
    assert.deepEqual(fs.readFileSync(path.join(f.root, 'artifact.txt')), expectedBytes);
    assert.equal(counter(f.root).entries.length, 1);
    assert.equal(counter(f.root).exits.length, 1);
    f.passed = true;
  });
}

for (const mode of ['running', 'completed', 'reserved', 'offline', 'failed']) {
  test('expired CLI takeover keeps one launch across ' + mode, { timeout: 120000 }, async t => {
    const f = fixture(t), id = f.task.id;
    const profile = JSON.parse(fs.readFileSync(f.profile.profileFile));
    profile.policy = { ...profile.policy, allowExpiredAssignmentTakeover: true };
    fs.writeFileSync(f.profile.profileFile, JSON.stringify(profile));
    const start = () => ['task', 'start', id, '--command', 'command.json',
      '--attempt', randomUUID(), '--request-id', randomUUID()];
    if (mode === 'reserved') {
      const reservation = await f.reserve(f.task, f.actor);
      f.store.authorizeLaunchTask(id, { reservation }, ctx(f.actor, f.task));
    } else {
      f.launched = true;
      assert.equal((await cli(f.root, f.actor, start(), { discardOutput: true })).code, 0);
      await waitFor(() => counter(f.root).entries.length === 1, 'one original process');
    }
    const observed = f.store.getTask(id), runId = observed.run.runId;
    // Shorten the fixture lease using a normal renewal on an isolated Store clock.
    const short = f.open({ leaseMs: 1, now: () => Date.now() - 10 });
    short.renewTask(id, { progress: 'Saved work', evidence: 'log' },
      ctx(f.actor, observed, { expectedRenewalNumber: 0 }));
    const finish = async () => {
      if (mode === 'failed') fs.writeFileSync(path.join(f.root, 'artifact.txt'), 'existing');
      fs.writeFileSync(path.join(f.root, 'release.txt'), 'release');
      await waitFor(async () => (await inspectOperation({ projectRoot: f.root, runId })).state ===
        (mode === 'failed' ? 'failed' : 'succeeded'), 'original result');
    };
    if (['completed', 'failed', 'offline'].includes(mode)) await finish();
    const before = f.store.getTask(id);
    const call = async (...args) => (await cli(f.root, f.successor, args)).result;
    const taken = await call('task', 'takeover', id, '--revision', String(before.revision),
      '--assignment', before.assignment.id, '--generation', String(before.assignmentGeneration),
      '--reason', 'Expired', '--next', 'Observe the same operation');
    assert.ok(taken.ok, JSON.stringify(taken));
    const brief = await call('brief', '--task', id);
    assert.equal(brief.run.id, runId);
    assert.equal(brief.progress.by, f.actor.sessionUuid);
    assert.equal(brief.progress.historical, true);
    assert.deepEqual(f.store.getTask(id).run, before.run);
    assert.equal((await call(...start())).ok, false);
    if (mode === 'offline') {
      // Only the fixture's result directory disappears. No network or process control.
      const dir = path.join(f.root, '.nomera-shift', 'operations', runId);
      fs.renameSync(dir, dir + '.offline');
      try {
        const response = await call('task', 'resume', id);
        assert.ok(!response.ok || f.store.getTask(id).blocker === 'reconciliation_required');
        assert.equal((await call(...start())).ok, false);
      } finally { fs.renameSync(dir + '.offline', dir); }
    }
    const reply = await call('task', 'resume', id);
    assert.ok(reply.ok, JSON.stringify(reply));
    if (mode === 'running') {
      assert.equal(f.store.getTask(id).run.state, 'running');
      await finish();
      assert.ok((await call('task', 'resume', id)).ok);
    }
    const after = f.store.getTask(id);
    assert.equal(after.run.runId, runId);
    assert.equal(after.run.state, mode === 'reserved' ? 'unknown' : mode === 'failed' ? 'failed' : 'completed');
    assert.equal(after.blocker, mode === 'reserved' ? 'reconciliation_required' : mode === 'failed' ? 'operation_failed' : null);
    assert.equal(counter(f.root).entries.length, mode === 'reserved' ? 0 : 1);
    if (after.run.state === 'completed') assert.deepEqual(fs.readFileSync(path.join(f.root, 'artifact.txt')), expectedBytes);
    if (mode === 'failed') {
      f.store.cancelTask(id, { reason: 'Close failed job' }, ctx(f.successor, after));
      f.store.reopenTask(id, { reason: 'Check archived output' }, ctx(f.successor, f.store.getTask(id)));
      const reopened = await call('brief', '--task', id);
      assert.equal(reopened.run.historical, true);
      assert.equal(reopened.run.id, runId);
      assert.equal(reopened.run.state, 'failed');
      assert.equal(f.store.getTask(id).run, null);
    }
    f.passed = true;
  });
}
