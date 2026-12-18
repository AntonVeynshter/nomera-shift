import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  reserveRun, lookupAttempt, startRun, inspectRun, formatRunBrief,
} from '../src/lifecycle.mjs';
import { readProcessIdentity, identityMatches } from '../src/process-identity.mjs';

const moduleFile = fileURLToPath(new URL('../src/lifecycle.mjs', import.meta.url));
const clientFile = fileURLToPath(new URL('./lifecycle-client.mjs', import.meta.url));
const payloadFile = fileURLToPath(new URL('./lifecycle-payload.mjs', import.meta.url));
const expectedResult = Buffer.from('{"schemaVersion":1,"answer":"lifecycle fixture"}\n');
const expectedHash = createHash('sha256').update(expectedResult).digest('hex');
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const supported = ['win32', 'linux', 'darwin'].includes(process.platform);
const qualificationScope = process.platform === 'win32' ? 'Windows lifecycle source qualification'
  : process.platform + ' lifecycle source qualification; not model CLI or packaged platform acceptance';
// Windows qualification measured 5.57 seconds for three CIM probes. Keep the
// short qualification payload alive across those probes; the real pilot's
// matched 512-second workload is configured separately and is not changed here.
const inFlightDelayMs = process.platform === 'win32' ? 16000 : 6000;
const launchedRoots = new Set();

async function waitFor(probe, description, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  do {
    last = await probe();
    if (last) return last;
    await delay(100);
  } while (Date.now() < deadline);
  assert.fail(`Timed out waiting for ${description}.`);
}

function counter(root) {
  const directory = path.join(root, 'independent-counter');
  if (!fs.existsSync(directory)) return { files: [], events: [], entries: [], exits: [], partialTailBytes: 0 };
  const files = fs.readdirSync(directory).filter((name) => name.endsWith('.jsonl')).sort();
  let partialTailBytes = 0;
  const events = files.flatMap((name) => {
    const text = fs.readFileSync(path.join(directory, name), 'utf8');
    const completeEnd = text.lastIndexOf('\n') + 1;
    partialTailBytes += Buffer.byteLength(text.slice(completeEnd));
    return text.slice(0, completeEnd).split('\n').filter(Boolean).map((line) => JSON.parse(line));
  });
  return { files, events, entries: events.filter((event) => event.event === 'entry'),
    exits: events.filter((event) => event.event === 'exit'), partialTailBytes };
}

async function drainOwnPayloadEvidence(root) {
  const startedAt = new Date().toISOString();
  const deadline = Date.now() + 25000;
  let evidence, complete = false;
  do {
    evidence = counter(root);
    complete = evidence.entries.length > 0 && evidence.partialTailBytes === 0 &&
      evidence.entries.every((entry) => evidence.exits.some((exit) => exit.invocationId === entry.invocationId));
    if (complete) break;
    await delay(100);
  } while (Date.now() < deadline);
  fs.writeFileSync(path.join(root, 'failure-drain.json'), JSON.stringify({
    scope: 'Bounded observation of this test payload only; no process was terminated.',
    startedAt, finishedAt: new Date().toISOString(), complete,
    entries: evidence.entries.length, exits: evidence.exits.length,
    partialTailBytes: evidence.partialTailBytes,
  }, null, 2) + '\n');
}

function snapshotFiles(root, relative = '') {
  const result = {};
  for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
    const child = path.join(relative, entry.name);
    if (entry.isDirectory()) Object.assign(result, snapshotFiles(root, child));
    else if (entry.isFile()) result[child] = sha256(fs.readFileSync(path.join(root, child)));
    else assert.fail(`Unexpected link or device in own test fixture: ${child}`);
  }
  return result;
}

function createProject(delayMs, { holdPayload = false } = {}) {
  const fixtureParent = process.env.NOMERA_SHIFT_LIFECYCLE_TEST_ROOT ?? os.tmpdir();
  fs.mkdirSync(fixtureParent, { recursive: true });
  const root = fs.mkdtempSync(path.join(fixtureParent, 'shift-lifecycle-test-'));
  const releaseFile = holdPayload ? path.join(root, 'payload-release') : null;
  const command = {
    schemaVersion: 1, executable: process.execPath,
    args: [payloadFile, root, String(delayMs), ...(releaseFile ? [releaseFile] : [])], cwd: '.',
    artifacts: ['result.json', 'digest.txt'], resultRef: 'result.json',
  };
  fs.writeFileSync(path.join(root, 'command.json'), JSON.stringify(command) + '\n');
  const options = {
    projectRoot: root, projectId: 'lifecycle-test-project', taskId: 'task-fixture',
    attemptId: randomUUID(), resourceId: 'test-cpu', taskRevision: 1,
    assignmentId: 'assignment-original', initiatingSessionId: randomUUID(),
    commandRef: 'command.json', shiftVersion: 'test-release-v1',
  };
  const releasePayload = () => {
    if (releaseFile && !fs.existsSync(releaseFile)) fs.writeFileSync(releaseFile, 'release\n', { flag: 'wx' });
  };
  return { root, options, releasePayload };
}

async function withProject(t, delayMs, action, fixtureOptions) {
  const fixture = createProject(delayMs, fixtureOptions);
  let passed = false;
  try {
    await action(fixture);
    passed = true;
  } finally {
    // Release a held test payload before observing failure cleanup.
    fixture.releasePayload();
    if (!passed && launchedRoots.has(fixture.root)) {
      try { await drainOwnPayloadEvidence(fixture.root); }
      catch (error) { t.diagnostic(`Own payload drain unavailable: ${error.code ?? error.name}`); }
    }
    if (passed && process.env.NOMERA_SHIFT_LIFECYCLE_KEEP !== '1') {
      fs.rmSync(fixture.root, { recursive: true, force: true });
    } else {
      t.diagnostic(`${passed ? 'Preserved requested evidence' : 'Failure evidence retained'}: ${fixture.root}`);
    }
  }
}

function launchClient(root, reservation, label, mode = 'reply') {
  launchedRoots.add(root);
  const inputFile = path.join(root, `client-${label}-input.json`);
  fs.writeFileSync(inputFile, JSON.stringify({ projectRoot: root, runId: reservation.runId, receiptRef: reservation.receiptRef }) + '\n');
  const startedAt = new Date().toISOString();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [clientFile, moduleFile, inputFile, label, mode], {
      cwd: root, shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = Buffer.alloc(0), stderr = Buffer.alloc(0), captureOverflow = false;
    const add = (which, chunk) => {
      const joined = Buffer.concat([which === 'stdout' ? stdout : stderr, chunk]);
      if (joined.length > 65536) {
        captureOverflow = true;
        if (child.exitCode === null) child.kill();
      }
      if (which === 'stdout') stdout = joined.subarray(0, 65536);
      else stderr = joined.subarray(0, 65536);
    };
    child.stdout.on('data', (chunk) => add('stdout', chunk));
    child.stderr.on('data', (chunk) => add('stderr', chunk));
    const timeout = setTimeout(() => {
      if (child.exitCode === null) child.kill();
    }, 30000);
    child.once('error', (error) => { clearTimeout(timeout); reject(error); });
    child.once('close', (code, signal) => {
      clearTimeout(timeout);
      const result = { clientPid: child.pid, startedAt, exitedAt: new Date().toISOString(), code, signal,
        stdoutBytes: stdout.length, stderrBytes: stderr.length, captureOverflow,
        stdout: stdout.toString('utf8'), stderr: stderr.toString('utf8') };
      fs.writeFileSync(path.join(root, `client-${label}-exit.json`), JSON.stringify(result, null, 2) + '\n');
      resolve(result);
    });
  });
}

function assertClientExit(result) {
  assert.equal(result.captureOverflow, false);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.signal, null);
  assert.equal(result.stdoutBytes, 0);
  assert.equal(result.stderrBytes, 0);
}

function assertSameRun(actual, reserved) {
  for (const field of ['projectId', 'taskId', 'runId', 'attemptId', 'resourceId', 'assignmentId',
    'initiatingSessionId', 'taskRevision', 'commandDigest', 'shiftVersion', 'receiptRef']) {
    assert.deepEqual(actual[field], reserved[field], `Preserve original ${field}`);
  }
}

function assertBrief(receipt) {
  const brief = formatRunBrief(receipt);
  assert.equal(typeof brief, 'string');
  assert.ok(Buffer.byteLength(brief, 'utf8') <= 2048);
  const parsed = JSON.parse(brief);
  assert.equal(parsed.runId, receipt.runId);
  assert.equal(parsed.attemptId, receipt.attemptId);
}

async function awaitTerminal(root, reservation) {
  return waitFor(async () => {
    const receipt = await inspectRun({ projectRoot: root, runId: reservation.runId, receiptRef: reservation.receiptRef });
    if (receipt.state === 'failed') assert.fail(`Unexpected failed lifecycle run: ${JSON.stringify(receipt.outcome)}`);
    return receipt.state === 'succeeded' ? receipt : false;
  }, 'durable successful terminal');
}

async function waitSupervisorExit(identity) {
  assert.ok(identity?.processId, 'The saved supervisor identity must be available.');
  return waitFor(async () => {
    const observed = await readProcessIdentity(identity.processId);
    if (observed.status === 'absent') return { at: new Date().toISOString(), disposition: 'absent', observed };
    if (observed.status === 'running' && !identityMatches(identity, observed.identity)) {
      return { at: new Date().toISOString(), disposition: 'different-instance-at-pid', observed };
    }
    if (process.platform === 'linux' && observed.status === 'unknown' && observed.reason === 'PROCESS_NOT_EXECUTING') {
      // A retained Linux zombie is not an executing operation and is not absent.
      return { at: new Date().toISOString(), disposition: 'not-executing-linux', observed };
    }
    return false;
  }, 'the original supervisor to exit');
}

function assertAcceptedArtifacts(root, reservation, terminal) {
  assertSameRun(terminal, reservation);
  assert.equal(terminal.state, 'succeeded');
  assert.equal(terminal.outcome.exitCode, 0);
  assert.ok(terminal.instance.startFingerprint?.length > 0);
  assert.deepEqual(fs.readFileSync(path.join(root, 'result.json')), expectedResult);
  assert.equal(fs.readFileSync(path.join(root, 'digest.txt'), 'utf8'), expectedHash + '\n');
  for (const ref of ['result.json', 'digest.txt']) {
    const bytes = fs.readFileSync(path.join(root, ref));
    const artifact = terminal.outcome.artifacts.find((item) => item.ref === ref);
    assert.ok(artifact, `Persist ${ref} lineage`);
    assert.equal(artifact.sha256, sha256(bytes));
    assert.equal(artifact.bytes, bytes.length);
  }
  const evidence = counter(root);
  assert.equal(evidence.entries.length, 1, 'Exactly one actual payload entry');
  assert.equal(evidence.exits.length, 1);
  assert.equal(evidence.partialTailBytes, 0);
  assert.equal(evidence.exits[0].exitCode, 0);
  assert.equal(evidence.entries[0].invocationId, evidence.exits[0].invocationId);
  assert.equal(evidence.entries[0].parentProcessId, terminal.instance.processId,
    'The independently counted payload belongs to the receipt supervisor');
  assertBrief(terminal);
  fs.writeFileSync(path.join(root, 'test-acceptance.json'), JSON.stringify({
    scope: qualificationScope,
    runId: terminal.runId, attemptId: terminal.attemptId, instance: terminal.instance,
    workloadStarts: evidence.entries.length, invocationId: evidence.entries[0].invocationId,
    artifacts: terminal.outcome.artifacts, terminalState: terminal.state,
  }, null, 2) + '\n');
}

test('reservation replay/conflict and rejected authorization cannot start a payload; inspect is read-only',
  { skip: !supported, timeout: 30000 }, async (t) => withProject(t, 2500, async ({ root, options }) => {
    const first = await reserveRun(options);
    const replay = await reserveRun(options);
    assertSameRun(replay, first);
    await assert.rejects(reserveRun({ ...options, taskId: 'a-different-task' }), { code: 'ATTEMPT_CONFLICT' });
    const before = snapshotFiles(root);
    const observed = await inspectRun({ projectRoot: root, runId: first.runId, receiptRef: first.receiptRef });
    assert.equal(observed.state, 'reserved');
    assertSameRun(observed, first);
    assert.deepEqual(snapshotFiles(root), before, 'Inspect must not mutate even its observed timestamp on disk');
    await assert.rejects(startRun({ projectRoot: root, runId: first.runId, authorizeStart: async () => ({
      authorized: false, reservationAttached: false,
    }) }));
    await delay(200);
    assert.equal(counter(root).entries.length, 0);
    assert.equal((await inspectRun({ projectRoot: root, runId: first.runId })).state, 'reserved');
    assertBrief(observed);
  }));

test('two independent OS clients racing one attempt produce one payload and the same result',
  { skip: !supported, timeout: 60000 }, async (t) => withProject(t, 2500, async ({ root, options }) => {
    const reserved = await reserveRun(options);
    const clients = await Promise.all([
      launchClient(root, reserved, 'race-a'), launchClient(root, reserved, 'race-b'),
    ]);
    clients.forEach(assertClientExit);
    for (const label of ['race-a', 'race-b']) {
      assertSameRun(JSON.parse(fs.readFileSync(path.join(root, `client-${label}-receipt.json`), 'utf8')), reserved);
    }
    const terminal = await awaitTerminal(root, reserved);
    assertAcceptedArtifacts(root, reserved, terminal);
    await waitSupervisorExit(terminal.supervisorIdentity);
  }));

test('the initiating OS client ends during execution, withholds ACK, and lookup/retry finds that one run',
  { skip: !supported, timeout: 60000 }, async (t) => withProject(t, inFlightDelayMs, async ({ root, options, releasePayload }) => {
    const reserved = await reserveRun(options);
    const client = await launchClient(root, reserved, 'lost-ack', 'drop');
    assertClientExit(client);
    assert.equal(fs.existsSync(path.join(root, 'client-lost-ack-receipt.json')), false);
    const before = counter(root);
    assert.equal(before.entries.length, 1);
    assert.ok(Date.parse(before.entries[0].at) <= Date.parse(client.exitedAt));
    assert.equal(before.exits.length, 0, 'Origin must have really ended while the payload was still running');
    const found = await lookupAttempt({ projectRoot: root, projectId: options.projectId,
      taskId: options.taskId, attemptId: options.attemptId });
    assertSameRun(found, reserved);
    assert.equal(found.state, 'running', JSON.stringify({
      reason: found.reason, processObservation: found.processObservation,
    }));
    const retried = await startRun({ projectRoot: root, runId: found.runId, receiptRef: found.receiptRef,
      authorizeStart: async () => { throw new Error('Existing launch must not request a new authorization.'); } });
    assertSameRun(retried, reserved);
    releasePayload();
    const terminal = await awaitTerminal(root, reserved);
    assert.deepEqual(terminal.instance, found.instance);
    assertAcceptedArtifacts(root, reserved, terminal);
    assert.ok(Date.parse(client.exitedAt) < Date.parse(counter(root).exits[0].at));
    await waitSupervisorExit(terminal.supervisorIdentity);
  }, { holdPayload: true }));

test('completion before first successor inspection preserves terminal identity after the process exits',
  { skip: !supported, timeout: 60000 }, async (t) => withProject(t, 1200, async ({ root, options }) => {
    const reserved = await reserveRun(options);
    const client = await launchClient(root, reserved, 'completion');
    assertClientExit(client);
    const initial = JSON.parse(fs.readFileSync(path.join(root, 'client-completion-receipt.json'), 'utf8'));
    await waitFor(() => counter(root).exits.length === 1, 'independent workload completion');
    await waitSupervisorExit(initial.supervisorIdentity);
    // This is the first inspection by the successor/test coordinator.
    const terminal = await inspectRun({ projectRoot: root, runId: reserved.runId, receiptRef: reserved.receiptRef });
    assertAcceptedArtifacts(root, reserved, terminal);
    const again = await inspectRun({ projectRoot: root, runId: reserved.runId, receiptRef: reserved.receiptRef });
    assert.equal(again.state, 'succeeded');
    assert.deepEqual(again.instance, terminal.instance);
    assert.deepEqual(again.outcome, terminal.outcome);
    assert.equal(again.finishedAt, terminal.finishedAt);
    assert.equal(again.shiftVersion, options.shiftVersion);

    // A valid terminal must not regress because an older running phase became
    // unreadable. Preserve both inputs; this creates no additional workload.
    const operationDirectory = path.dirname(path.resolve(root, terminal.receiptRef));
    const runningFile = path.join(operationDirectory, 'running.json');
    const originalRunning = fs.readFileSync(runningFile);
    const regressionEvidence = path.join(root, 'test-evidence');
    fs.mkdirSync(regressionEvidence);
    fs.writeFileSync(path.join(regressionEvidence, 'original-running.json'), originalRunning, { flag: 'wx' });
    const corruptRunning = Buffer.from('{"interrupted_old_phase":');
    fs.writeFileSync(path.join(regressionEvidence, 'corrupt-running.json'), corruptRunning, { flag: 'wx' });
    try {
      fs.writeFileSync(runningFile, corruptRunning);
      const afterOldPhaseCorruption = await inspectRun({ projectRoot: root, runId: reserved.runId,
        receiptRef: reserved.receiptRef });
      assertSameRun(afterOldPhaseCorruption, reserved);
      assert.equal(afterOldPhaseCorruption.state, 'succeeded');
      assert.deepEqual(afterOldPhaseCorruption.instance, terminal.instance);
      assert.deepEqual(afterOldPhaseCorruption.outcome, terminal.outcome);
      assert.equal(afterOldPhaseCorruption.finishedAt, terminal.finishedAt);
      assert.deepEqual(fs.readFileSync(runningFile), corruptRunning, 'Inspect does not rewrite an old phase');
      fs.writeFileSync(path.join(regressionEvidence, 'terminal-after-old-phase-corruption.json'),
        JSON.stringify(afterOldPhaseCorruption, null, 2) + '\n', { flag: 'wx' });
    } finally {
      fs.writeFileSync(runningFile, originalRunning);
    }
  }));

test('withheld start ACK plus verified own supervisor loss leaves unknown and never respawns',
  { skip: !supported, timeout: 90000 }, async (t) => withProject(t, inFlightDelayMs, async ({ root, options, releasePayload }) => {
    const reserved = await reserveRun(options);
    const client = await launchClient(root, reserved, 'supervisor-loss', 'drop');
    assertClientExit(client);
    assert.equal(fs.existsSync(path.join(root, 'client-supervisor-loss-receipt.json')), false);
    await waitFor(() => counter(root).entries.length === 1, 'independent entry before supervisor-loss injection');
    // Lookup is a fresh observation even after the client observed running.
    // Re-observe only identity uncertainty on the same confirmed running phase.
    let lastLookup;
    const running = await waitFor(async () => {
      lastLookup = await lookupAttempt({ projectRoot: root, projectId: options.projectId,
        taskId: options.taskId, attemptId: options.attemptId });
      assertSameRun(lastLookup, reserved);
      const identityUnconfirmed = lastLookup.state === 'unknown'
        && lastLookup.lastConfirmed?.state === 'running'
        && ['SUPERVISOR_IDENTITY_UNCONFIRMED',
          'PAYLOAD_IDENTITY_UNCONFIRMED_AWAIT_TERMINAL'].includes(lastLookup.reason);
      return identityUnconfirmed ? null : lastLookup;
    }, 'confirmed running before supervisor-loss injection').catch(error => {
      t.diagnostic(`Pre-injection lookup: ${JSON.stringify(lastLookup ?? null)}`);
      throw error;
    });
    assertSameRun(running, reserved);
    assert.equal(running.state, 'running', JSON.stringify({
      boundary: 'before verified supervisor-loss injection',
      state: running.state, reason: running.reason ?? null,
      runId: running.runId, attemptId: running.attemptId, launchId: running.launchId ?? null,
      lastConfirmedState: running.lastConfirmed?.state ?? null,
    }));
    assert.equal(typeof running.launchId, 'string');
    assert.ok(running.launchId.length > 0);
    assert.ok(running.instance.runnerId.endsWith(':' + running.launchId));
    assert.equal(running.instance.processId, running.supervisorIdentity.processId);
    assert.equal(running.instance.startFingerprint, running.supervisorIdentity.startFingerprint);
    const before = counter(root);
    assert.equal(before.entries.length, 1);
    assert.equal(before.exits.length, 0);
    assert.equal(before.entries[0].parentProcessId, running.instance.processId);
    assert.equal(before.entries[0].processId, running.child.processId);

    // The only termination in the suite targets this exact owned run, after a
    // fresh complete instance comparison. Re-observe transient uncertainty
    // within the existing wait budget; an absent, mismatched, or persistently
    // unknown identity still fails before any PID can be terminated.
    let lastIdentity;
    const fresh = await waitFor(async () => {
      lastIdentity = await readProcessIdentity(running.instance.processId);
      return lastIdentity.status === 'unknown' ? null : lastIdentity;
    }, 'fresh supervisor identity before supervisor-loss injection').catch(error => {
      t.diagnostic(`Pre-termination identity: ${JSON.stringify(lastIdentity ?? null)}`);
      throw error;
    });
    assert.equal(fresh.status, 'running', 'No termination without a fresh running identity');
    assert.equal(identityMatches(running.supervisorIdentity, fresh.identity), true,
      'No termination on PID alone or a different process generation');
    const proof = {
      scope: 'Two explicit faults: start ACK withheld, then controlled supervisor loss. This is not the lost-ACK-only case or a model CLI test.',
      originalStartAcknowledgementReceived: false,
      injectedFaults: ['start-acknowledgement-withheld', 'verified-own-supervisor-terminated'],
      runId: running.runId, attemptId: running.attemptId, launchId: running.launchId,
      beforeStopAt: new Date().toISOString(), expectedIdentity: running.supervisorIdentity,
      actualIdentity: fresh.identity, identityMatches: true,
      operation: 'Requested SIGKILL for the one verified supervisor PID only; payload survival is not assumed.',
      independentEntry: before.entries[0],
    };
    fs.writeFileSync(path.join(root, 'supervisor-stop-proof.json'), JSON.stringify(proof, null, 2) + '\n');
    assert.equal(process.kill(running.instance.processId, 'SIGKILL'), true);
    const stopObservation = await waitSupervisorExit(running.supervisorIdentity);
    fs.writeFileSync(path.join(root, 'supervisor-stop-observation.json'), JSON.stringify(stopObservation, null, 2) + '\n');
    releasePayload();

    const firstUnknown = await inspectRun({ projectRoot: root, runId: reserved.runId, receiptRef: reserved.receiptRef });
    fs.writeFileSync(path.join(root, 'unknown-first-inspection.json'), JSON.stringify(firstUnknown, null, 2) + '\n', { flag: 'wx' });
    assertSameRun(firstUnknown, reserved);
    assert.equal(firstUnknown.state, 'unknown');
    assert.deepEqual(firstUnknown.instance, running.instance);
    assert.deepEqual(firstUnknown.lastConfirmed.instance, running.instance);
    assert.equal(firstUnknown.lastConfirmed.state, 'running');
    assertBrief(firstUnknown);
    let replayAuthorizationCalls = 0;
    const replay = await startRun({ projectRoot: root, runId: reserved.runId,
      authorizeStart: async () => {
        replayAuthorizationCalls++;
        throw new Error('Unknown existing launch must not obtain another authorization.');
      } });
    fs.writeFileSync(path.join(root, 'unknown-replay-inspection.json'), JSON.stringify(replay, null, 2) + '\n', { flag: 'wx' });
    assertSameRun(replay, reserved);
    assert.equal(replay.state, 'unknown');
    assert.equal(replayAuthorizationCalls, 0, 'Unknown replay must not ask the store for another launch authorization');
    // Forced supervisor loss does not promise payload survival on every OS.
    // Require a bounded, explicit observation of either its exit record or the
    // original process no longer executing. Neither observation creates a
    // trusted lifecycle terminal, and neither authorizes a replacement.
    const payloadEndObservation = await waitFor(async () => {
      const evidence = counter(root);
      assert.equal(evidence.files.length, 1, 'No second instrumented payload file');
      assert.equal(evidence.entries.length, 1, 'No replacement workload after unknown');
      assert.ok(evidence.exits.length <= 1);
      if (evidence.exits.length === 1) {
        assert.equal(evidence.exits[0].invocationId, before.entries[0].invocationId);
        return { at: new Date().toISOString(), disposition: 'independent-exit-recorded', exit: evidence.exits[0] };
      }
      const observed = await readProcessIdentity(running.child.processId);
      if (observed.status === 'absent') {
        return { at: new Date().toISOString(), disposition: 'absent-without-exit-record', observed };
      }
      if (process.platform === 'linux' && observed.status === 'unknown' && observed.reason === 'PROCESS_NOT_EXECUTING') {
        return { at: new Date().toISOString(), disposition: 'not-executing-linux-without-exit-record', observed };
      }
      if (observed.status === 'running' && !identityMatches(running.child.identity, observed.identity) &&
        observed.identity.platform === running.child.identity.platform &&
        observed.identity.machine === running.child.identity.machine &&
        (observed.identity.creationTime !== running.child.identity.creationTime ||
          observed.identity.bootId !== running.child.identity.bootId)) {
        return { at: new Date().toISOString(), disposition: 'different-process-generation-at-pid', observed,
          originalInstanceNotPresent: true };
      }
      return false;
    }, 'original payload exit or fresh evidence it no longer executes', 25000);
    fs.writeFileSync(path.join(root, 'payload-end-observation.json'), JSON.stringify(payloadEndObservation, null, 2) + '\n', { flag: 'wx' });
    const finalUnknown = await inspectRun({ projectRoot: root, runId: reserved.runId, receiptRef: reserved.receiptRef });
    fs.writeFileSync(path.join(root, 'unknown-final-inspection.json'), JSON.stringify(finalUnknown, null, 2) + '\n', { flag: 'wx' });
    const after = counter(root);
    assert.equal(after.files.length, 1);
    assert.equal(after.entries.length, 1, 'No replacement workload after unknown');
    assert.ok(after.exits.length <= 1);
    if (after.exits.length) assert.equal(after.exits[0].invocationId, before.entries[0].invocationId);
    const artifactObservations = ['result.json', 'digest.txt'].map((ref) => {
      const file = path.join(root, ref);
      if (!fs.existsSync(file)) return { ref, exists: false, bytes: null, sha256: null, matchesKnownAnswer: null };
      const bytes = fs.readFileSync(file);
      const expected = ref === 'result.json' ? expectedResult : Buffer.from(expectedHash + '\n');
      return { ref, exists: true, bytes: bytes.length, sha256: sha256(bytes), matchesKnownAnswer: bytes.equals(expected) };
    });
    const artifactMatch = artifactObservations.every((item) => item.exists)
      ? artifactObservations.every((item) => item.matchesKnownAnswer) : null;
    if (after.exits[0]?.exitCode === 0) {
      assert.equal(artifactMatch, true, 'A confirmed successful payload exit must have its known artifacts');
      assert.equal(after.partialTailBytes, 0);
    }
    assertSameRun(finalUnknown, reserved);
    assert.equal(finalUnknown.state, 'unknown', 'An absent process or output file is not a confirmed lifecycle terminal');
    assert.deepEqual(finalUnknown.instance, running.instance);
    assert.deepEqual(finalUnknown.lastConfirmed.instance, running.instance);
    fs.writeFileSync(path.join(root, 'unknown-case-result.json'), JSON.stringify({
      scope: qualificationScope,
      runId: reserved.runId, attemptId: reserved.attemptId, launchId: running.launchId,
      firstState: firstUnknown.state, replayState: replay.state, finalState: finalUnknown.state,
      originalStartAcknowledgementReceived: false,
      injectedFaults: ['start-acknowledgement-withheld', 'verified-own-supervisor-terminated'],
      actualStarts: after.entries.length, actualPayloadExits: after.exits.length,
      replayAuthorizationCalls,
      payloadExitCodes: after.exits.map((event) => event.exitCode), partialCounterTailBytes: after.partialTailBytes,
      independentInvocationId: before.entries[0].invocationId,
      artifactMatch, artifactMatchesKnownAnswer: artifactMatch, artifactObservations,
      lifecycleTerminalConfirmed: false,
      stopObservation, payloadEndObservation,
    }, null, 2) + '\n');
  }, { holdPayload: true }));

for (const [label, taskId] of [
  ['Cyrillic and spaces', '  Task Ж with spaces  '],
  ['ASCII 129', 'x'.repeat(129)],
  ['ASCII 200', 'x'.repeat(200)],
  ['emoji 200 UTF-16', '😀'.repeat(100)],
]) {
  test('M05 task ID survives reservation, lookup and stored readback: ' + label,
    async t => withProject(t, 0, async ({ root, options }) => {
      options.taskId = taskId;
      const first = await reserveRun(options);
      assert.equal(first.taskId, taskId);
      assertSameRun(await reserveRun(options), first);
      assertSameRun(await lookupAttempt(options), first);
      const before = snapshotFiles(root);
      assertSameRun(await inspectRun({ projectRoot: root, runId: first.runId }), first);
      assert.deepEqual(snapshotFiles(root), before, 'Reading does not rewrite the task identity');
      await assert.rejects(lookupAttempt({ ...options, taskId: 'different-task' }),
        { code: 'RUN_IDENTITY_MISMATCH' });
      assert.equal(counter(root).entries.length, 0);
    }));
}

test('M05 task ID refuses invalid task input and preserves resource and attempt domains',
  async t => withProject(t, 0, async ({ root, options }) => {
    for (const taskId of [undefined, null, 42, '', ' \t\n\u00a0', 'x'.repeat(201), '😀'.repeat(100) + 'x']) {
      await assert.rejects(reserveRun({ ...options, taskId }), { code: 'RUN_INPUT_INVALID' });
      if (taskId !== undefined) {
        await assert.rejects(lookupAttempt({ ...options, taskId }), { code: 'RUN_INPUT_INVALID' });
      }
    }
    for (const field of ['resourceId', 'attemptId']) {
      for (const value of ['with spaces', 'ø', 'x'.repeat(129)]) {
        await assert.rejects(reserveRun({ ...options, [field]: value }), { code: 'RUN_INPUT_INVALID' });
      }
    }
    assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'operations')), false,
      'Refused input cannot reserve an operation');
    assert.equal(counter(root).entries.length, 0);
  }));
