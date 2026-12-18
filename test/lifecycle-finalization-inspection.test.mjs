import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import * as actualIdentity from '../src/process-identity.mjs';
import { publishOnce } from '../src/lifecycle-internal.mjs';

const probes = [];
const identityMock = mock.module('../src/process-identity.mjs', {
  namedExports: { ...actualIdentity, async readProcessIdentity(pid) {
    probes.push(pid);
    return { status: 'absent', reason: 'PROCESS_NOT_FOUND' };
  } },
});
after(() => identityMock.restore());
const { reserveRun, inspectRun } = await import('../src/lifecycle.mjs');
const digest = value => createHash('sha256').update(value).digest('hex');
const BIRTH = '2026-12-11T12:00:00.000Z';
const EXIT = '2026-12-11T12:00:01.000Z';

function identity(processId) {
  const value = { platform: 'win32', machine: 'finalization-fixture', processId,
    creationTime: BIRTH, executable: 'C:/fixture/node.exe',
    commandLineSha256: digest('finalization fixture ' + processId) };
  return { ...value, startFingerprint: digest(JSON.stringify([
    'shift-process-identity-v1', value.platform, value.machine, value.processId,
    value.creationTime, value.executable, value.commandLineSha256, null,
  ])) };
}

// Real reservation and immutable filesystem phase records; only OS observation
// is replaced. No actual process is started or queried by this fixture.
async function fixture(t, outcome) {
  const parent = fs.realpathSync.native(process.env.NOMERA_SHIFT_TEST_TMP_ROOT || os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'shift-finalization-inspection-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  fs.writeFileSync(path.join(root, 'command.json'), JSON.stringify({
    schemaVersion: 1, executable: process.execPath, args: ['--eval', ''], cwd: '.',
    artifacts: ['result.txt'], resultRef: 'result.txt',
  }) + '\n');
  const { replayed, ...reservation } = await reserveRun({
    projectRoot: root, projectId: 'finalization-inspection', taskId: 'task',
    attemptId: randomUUID(), resourceId: 'fixture-cpu', taskRevision: 1,
    assignmentId: 'fixture-assignment', initiatingSessionId: randomUUID(),
    commandRef: 'command.json', shiftVersion: 'finalization-inspection-fixture',
  });
  assert.equal(replayed, false);
  const base = '.nomera-shift/operations/' + reservation.runId;
  const directory = path.join(root, '.nomera-shift', 'operations', reservation.runId);
  const supervisor = identity(4300), child = identity(4301);
  assert.equal(actualIdentity.identityMatches(supervisor, supervisor), true);
  assert.equal(actualIdentity.identityMatches(child, child), true);
  const claim = { ...reservation, launchId: randomUUID(), claimedAt: BIRTH, grantId: 'fixture-grant' };
  const entry = { ...reservation, launchId: claim.launchId, state: 'starting',
    startedAt: BIRTH, observedAt: BIRTH, supervisorIdentity: supervisor,
    instance: { runnerKind: 'local-detached-supervisor', runnerId: 'fixture-worker',
      processId: supervisor.processId, startFingerprint: supervisor.startFingerprint },
    child: null, detailsRef: base + '/runner-entry.json' };
  const running = { ...entry, state: 'running', child: { processId: child.processId,
    spawnedAt: BIRTH, identity: child, identityObservation: 'running', identityReason: null },
    detailsRef: base + '/running.json' };
  const exited = { ...running, state: 'unknown', finishedAt: EXIT, observedAt: EXIT,
    detailsRef: base + '/payload-exit.json', reason: 'PAYLOAD_EXITED_FINALIZATION_PENDING',
    outcome: { exitCode: outcome.exitCode, signal: outcome.signal, resultRef: reservation.resultRef,
      artifacts: [], verificationRef: null } };
  for (const [name, value] of [['launch-claim.json', claim], ['runner-entry.json', entry],
    ['running.json', running], ['payload-exit.json', exited]]) {
    assert.equal(publishOnce(directory, name, value), true);
  }
  const options = { projectRoot: root, runId: reservation.runId, receiptRef: reservation.receiptRef };
  const snapshot = () => Object.fromEntries(fs.readdirSync(directory).sort()
    .map(name => [name, digest(fs.readFileSync(path.join(directory, name)))]));
  return { root, directory, reservation, exited, options, snapshot };
}

for (const outcome of [
  { exitCode: 0, signal: null },
  { exitCode: 17, signal: null },
  { exitCode: null, signal: 'SIGTERM' },
]) {
  test('inspectRun retains actual ' + (outcome.signal ?? 'exit ' + outcome.exitCode) + ' while finalization is incomplete',
    async t => {
      const f = await fixture(t, outcome), before = f.snapshot(), beforeProbes = probes.length;
      const observed = await inspectRun(f.options);
      assert.equal(observed.state, 'unknown', 'An actual exit without terminal verification is neither running nor verified failure.');
      assert.equal(observed.outcome?.exitCode, outcome.exitCode);
      assert.equal(observed.outcome?.signal, outcome.signal);
      assert.equal(observed.finishedAt, EXIT);
      assert.equal(observed.reason, 'PAYLOAD_EXITED_FINALIZATION_PENDING');
      assert.deepEqual(observed.child, f.exited.child);
      assert.deepEqual(observed.instance, f.exited.instance);
      assert.deepEqual(observed.outcome.artifacts, []);
      assert.equal(observed.outcome.verificationRef, null);
      for (const field of ['projectId', 'taskId', 'runId', 'attemptId', 'launchId', 'resourceId']) {
        assert.equal(observed[field], f.exited[field]);
      }
      assert.equal(typeof observed.nextAction, 'string');
      assert.ok(observed.nextAction.length > 0);
      assert.equal(probes.length, beforeProbes, 'Known exit does not require observing a disappeared or reused PID.');
      assert.deepEqual(f.snapshot(), before, 'Inspection does not update or restart finalization.');
      const repeated = await inspectRun(f.options);
      assert.deepEqual(repeated.outcome, observed.outcome);
      assert.equal(repeated.finishedAt, EXIT);
      assert.equal(probes.length, beforeProbes);
      assert.deepEqual(f.snapshot(), before);
    });
}

test('a complete terminal keeps priority over damaged older payload-exit evidence', async t => {
  const f = await fixture(t, { exitCode: 0, signal: null });
  const terminal = { ...f.exited, state: 'succeeded', reason: null,
    detailsRef: '.nomera-shift/operations/' + f.reservation.runId + '/terminal.json',
    outcome: { ...f.exited.outcome,
      artifacts: [{ ref: 'result.txt', bytes: 1, sha256: digest('x') }] } };
  assert.equal(publishOnce(f.directory, 'terminal.json', terminal), true);
  fs.writeFileSync(path.join(f.directory, 'payload-exit.json'), 'interrupted older evidence\n');
  const before = f.snapshot(), beforeProbes = probes.length;
  const observed = await inspectRun(f.options);
  assert.equal(observed.state, 'succeeded');
  assert.deepEqual(observed.outcome, terminal.outcome);
  assert.deepEqual(observed.child, terminal.child);
  assert.equal(probes.length, beforeProbes);
  assert.deepEqual(f.snapshot(), before);
});
