import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { reserveRun } from '../src/lifecycle.mjs';
import { publishOnce, runIdFor } from '../src/lifecycle-internal.mjs';
import { inspectRun as inspectRunner, selectLocalRunRecovery } from '../src/runner.mjs';
import { initializeProject } from '../src/profile.mjs';
import { createExecutionContext, isExecutionControlError } from '../src/execution-context.mjs';
import { ShiftError } from '../src/errors.mjs';
import { VERSION } from '../src/version.mjs';

// Existing inspector/recovery controls received from the accepted M13 caller source.
// Fixture setup creates owned reservation records; all native process entry is refused.
const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Caller context fixture' };
const PROJECT = 'm13-caller-context', TASK = 'task-caller-context';
const REQUEST = 'request-caller-context', ATTEMPT = 'attempt-caller-context';
const ASSIGNMENT = 'assignment-caller-context', RESOURCE = 'fixture-resource';
const AT = '2026-01-02T03:04:05.000Z';
const samePath = (left, right) => typeof left === 'string' && path.resolve(left) === path.resolve(right);
const sha = value => createHash('sha256').update(value).digest('hex');

function clock() {
  let now = 0;
  const operationContext = createExecutionContext({ deadlineMs: 10 }, { now: () => now });
  return { operationContext, expire() { now = 10; }, expired: () => now >= 10 };
}

function fixture(t, { cli = false } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),
    'shift-lifecycle-caller-')));
  const nativeCalls = [];
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync']) {
    t.mock.method(childProcess, name, (...args) => {
      nativeCalls.push({ name, args });
      assert.fail('This caller control must not start a native process.');
    });
  }
  syncBuiltinESMExports();
  const helper = path.join(root, 'never-executed-helper');
  if (cli) initializeProject(root, { id: PROJECT, helperPath: helper });
  const commandRef = 'command.json';
  const commandBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, executable: process.execPath,
    args: ['--version'], cwd: '.', resourceId: RESOURCE, artifacts: ['result.txt'],
    resultRef: 'result.txt' }) + '\n');
  fs.writeFileSync(path.join(root, commandRef), commandBytes);
  const task = { id: TASK, projectId: PROJECT, revision: 7, state: 'in_progress',
    title: 'Observe the same operation', resource: RESOURCE, run: null,
    assignmentGeneration: 2,
    assignment: { id: ASSIGNMENT, generation: 2, holder: { ...ACTOR },
      expiresAt: '2035-01-01T00:00:00.000Z' },
    comments: [], blocker: null, nextAction: 'Inspect the original operation' };
  const profile = { root, projectId: PROJECT,
    runner: { adapter: 'local', commands: { [commandRef]: sha(commandBytes) } } };
  const input = { profile, task, actor: ACTOR, requestId: REQUEST, attemptId: ATTEMPT, commandRef,
    expectedRevision: 7, assignmentId: ASSIGNMENT, assignmentGeneration: 2 };
  return { root, helper, nativeCalls, commandBytes, profile, task, input };
}

async function capture(invoke) {
  try { return { value: await invoke() }; } catch (error) { return { error }; }
}

function assertDeadline(observed) {
  assert.ok(observed.error instanceof ShiftError);
  assert.equal(isExecutionControlError(observed.error), true);
  assert.equal(observed.error.code, 'RUN_DEADLINE_EXCEEDED');
}

function observeIO(t, hooks = {}) {
  const calls = [], descriptors = new Map();
  let active = true;
  const install = (object, name, method = name) => {
    const original = object[name].bind(object);
    t.mock.method(object, name, (...args) => {
      const call = { method, args,
        file: typeof args[0] === 'number' ? descriptors.get(args[0]) : args[0],
        late: active && Boolean(hooks.isLate?.()) };
      if (active) { calls.push(call); hooks.before?.(call); }
      let value;
      try { value = original(...args); }
      catch (error) { if (active) hooks.afterError?.(call, error); throw error; }
      if (method === 'openSync') descriptors.set(value, args[0]);
      if (method === 'closeSync') descriptors.delete(args[0]);
      if (active) hooks.after?.(call, value);
      return value;
    });
  };
  for (const name of ['accessSync', 'lstatSync', 'statSync', 'openSync', 'fstatSync',
    'readSync', 'readFileSync', 'existsSync', 'readdirSync', 'mkdirSync', 'writeSync',
    'writeFileSync', 'fsyncSync', 'linkSync', 'renameSync', 'closeSync', 'unlinkSync']) install(fs, name);
  install(fs.realpathSync, 'native', 'realpathSync.native');
  return { calls, stop() { active = false; } };
}

function assertOnlyCleanupLate(io) {
  assert.deepEqual(io.calls.filter(call => call.late && !['closeSync', 'unlinkSync'].includes(call.method))
    .map(call => ({ method: call.method, file: call.file })), []);
}

async function reserveFixture(f) {
  const value = await reserveRun({ projectRoot: f.root, projectId: PROJECT, taskId: TASK,
    attemptId: ATTEMPT, resourceId: RESOURCE, taskRevision: 7, assignmentId: ASSIGNMENT,
    initiatingSessionId: ACTOR.sessionUuid, commandRef: 'command.json', shiftVersion: VERSION });
  const { replayed, ...receipt } = value;
  assert.equal(replayed, false);
  return receipt;
}

function taskWithRun(f, receipt) {
  const run = {};
  for (const key of ['runId', 'attemptId', 'resourceId', 'taskRevision', 'assignmentId',
    'initiatingSessionId', 'commandRef', 'commandDigest', 'shiftVersion', 'receiptRef'])
    run[key] = receipt[key];
  return { ...f.task, run };
}

function putClaim(f, receipt) {
  const directory = path.join(f.root, '.nomera-shift', 'operations', receipt.runId);
  const claim = { ...receipt, launchId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    grantId: 'grant-owned-fixture', claimedAt: AT };
  assert.equal(publishOnce(directory, 'launch-claim.json', claim), true);
  return path.join(directory, 'launch-claim.json');
}

test('the built-in runner normalizes known recovery and keeps the original deadline through a failing recovery callback', async t => {
  const f = fixture(t), reservation = await reserveFixture(f), claim = putClaim(f, reservation);
  const task = taskWithRun(f, reservation), time = clock(), recovered = [];
  const callbackFailure = new Error('Synthetic normalized recovery consumer failure');
  let claimReads = 0;
  const io = observeIO(t, { isLate: time.expired, after(call, value) {
    if (call.method === 'readSync' && samePath(call.file, claim) && value > 0) {
      claimReads++; time.expire();
    }
  } });
  const observed = await capture(() => inspectRunner(f.profile, task, {
    operationContext: time.operationContext,
    onRecovery(value) { recovered.push(value); throw callbackFailure; },
  }));
  io.stop();
  assertDeadline(observed);
  assert.notEqual(observed.error, callbackFailure);
  assert.equal(claimReads, 1);
  assert.equal(recovered.length, 1);
  const value = recovered[0];
  assert.equal(value.runId, reservation.runId);
  assert.equal(value.receiptRef, reservation.receiptRef);
  assert.equal(value.observedAt, reservation.observedAt);
  assert.equal(value.state, 'unknown');
  assert.equal(value.runnerState, 'reserved');
  assert.equal(Object.hasOwn(value, 'detailsRef'), false, 'The established normalized port does not invent observationRef.');
  assert.match(value.blocker, /do not start a replacement/);
  assertOnlyCleanupLate(io);
  assert.deepEqual(f.nativeCalls, []);
});

test('local recovery selects actual prior receipts without accepting grants, probes or changed attribution', async t => {
  const f = fixture(t), reservation = await reserveFixture(f), task = taskWithRun(f, reservation);
  const options = { runId: reservation.runId, receiptRef: reservation.receiptRef };
  const primary = new ShiftError('RUN_DEADLINE_EXCEEDED', 'Original lifecycle control failure');
  primary.result = { status: 'running', identity: { processId: 123 } };
  primary.lastConfirmed = reservation;
  assert.equal(selectLocalRunRecovery(primary, f.profile, task, options), reservation);
  const grant = { ...reservation, authorized: true, reservationAttached: true, grantId: 'grant-only' };
  primary.result = grant;
  delete primary.lastConfirmed;
  assert.equal(selectLocalRunRecovery(primary, f.profile, task, options), null);
  assert.equal(selectLocalRunRecovery(primary, f.profile, task, { ...options, fallback: reservation }), reservation);
  for (const changed of [
    { ...reservation, runId: 'different-run' },
    { ...reservation, assignmentId: 'different-assignment' },
    { ...reservation, commandDigest: '0'.repeat(64) },
  ]) {
    primary.result = changed;
    assert.equal(selectLocalRunRecovery(primary, f.profile, task, options), null);
  }
  const ordinary = Object.assign(new Error('Original local I/O failure'), { code: 'EIO', result: reservation });
  assert.equal(selectLocalRunRecovery(ordinary, f.profile, task, options), reservation);
  assert.equal(selectLocalRunRecovery({ result: reservation }, f.profile, task, options), null);
  assert.equal(selectLocalRunRecovery(null, f.profile, task, { ...options, fallback: reservation }), reservation);
  assert.deepEqual(f.nativeCalls, []);
});

test('an external runner keeps its original input and cannot supply lifecycle error recovery metadata', async t => {
  const f = fixture(t), reservation = await reserveFixture(f), task = taskWithRun(f, reservation), time = clock();
  const modulePath = path.join(f.root, 'external-driver.mjs');
  fs.writeFileSync(modulePath, '// Owned path only; the existing importDriver port supplies the driver.\n');
  const profile = { ...f.profile, runner: { module: modulePath } };
  const primary = new ShiftError('RUN_DEADLINE_EXCEEDED', 'Original external driver refusal');
  primary.result = reservation;
  const inputs = [], recovered = [];
  const observed = await capture(() => inspectRunner(profile, task, {
    operationContext: time.operationContext,
    importDriver: async () => ({ async inspectRun(input) {
      inputs.push(input); time.expire(); throw primary;
    } }),
    onRecovery(value) { recovered.push(value); },
  }));
  assert.equal(observed.error, primary);
  assert.deepEqual(inputs, [{ projectRoot: f.root, runId: reservation.runId, receiptRef: reservation.receiptRef }]);
  assert.deepEqual(recovered, []);
  assert.deepEqual(f.nativeCalls, []);
});
