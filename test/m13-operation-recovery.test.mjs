import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile.mjs';
import { ShiftError } from '../src/errors.mjs';
import { VERSION } from '../src/version.mjs';

// These are CLI boundary cases through explicit service ports, not native runs.
const PROJECT = 'm13-operation-recovery';
const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Synthetic recovery caller' };
const TASK = 'task-recovery', RUN = 'run-recovery', ATTEMPT = 'attempt-recovery';
const ASSIGNMENT = 'assignment-recovery', RESOURCE = 'resource-recovery';
const COMMAND = 'commands/recovery.json', DIGEST = 'a'.repeat(64);
const AT = '2026-01-02T03:04:05.000Z', OBSERVED = '2026-01-02T03:04:06.000Z';
const RECEIPT = '.nomera-shift/operations/run-recovery/reservation.json';
const OBSERVATION = '.nomera-shift/operations/run-recovery/receipt.json';

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'm13-operation-recovery-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const helper = path.join(root, 'never-executed-helper');
  initializeProject(root, { id: PROJECT, helperPath: helper });
  const profile = path.join(root, '.nomera-shift', 'profile.json');
  return { root, helper, profile, profileBytes: fs.readFileSync(profile) };
}

function taskBefore() {
  return { id: TASK, projectId: PROJECT, revision: 7, state: 'in_progress',
    title: 'Synthetic operation recovery', resource: RESOURCE, assignmentGeneration: 2,
    assignment: { id: ASSIGNMENT, generation: 2, holder: { ...ACTOR }, expiresAt: '2035-01-01T00:00:00.000Z' },
    comments: [], run: null, blocker: null, nextAction: 'Inspect the existing operation' };
}

function operation(requestId, state = 'running') {
  const attribution = { projectId: PROJECT, taskId: TASK, runId: RUN, attemptId: ATTEMPT,
    resourceId: RESOURCE, taskRevision: 7, assignmentId: ASSIGNMENT,
    initiatingSessionId: ACTOR.sessionUuid, commandRef: COMMAND, commandDigest: DIGEST,
    shiftVersion: VERSION, receiptRef: RECEIPT };
  const reservation = { schemaVersion: 1, ...attribution, requestDigest: 'b'.repeat(64),
    state: 'reserved', createdAt: AT, startedAt: null, finishedAt: null, observedAt: AT,
    instance: {}, snapshotRef: OBSERVATION, detailsRef: RECEIPT,
    logRef: '.nomera-shift/operations/run-recovery/stdout.log', stderrRef: '.nomera-shift/operations/run-recovery/stderr.log',
    resultRef: 'results/recovery.json', expectedArtifacts: [], outcome: null };
  const grant = { authorized: true, reservationAttached: true, grantId: 'grant-recovery', ...attribution };
  const task = { ...taskBefore(), revision: 8, state: 'waiting',
    run: { ...grant, state: 'uninspected', linkedAt: AT, inspection: null, instance: {}, launchGrant: grant } };
  const observation = { ...reservation, state, startedAt: AT,
    finishedAt: state === 'succeeded' ? OBSERVED : null, observedAt: OBSERVED, detailsRef: OBSERVATION,
    instance: { runnerKind: 'synthetic-only', runnerId: 'never-started', processId: 123,
      startFingerprint: 'synthetic-only-not-an-operating-system-process' },
    outcome: { exitCode: state === 'succeeded' ? 0 : null, signal: null,
      resultRef: 'results/recovery.json', artifacts: [] } };
  return { reservation, observation, committed: { task, eventSeq: 19, requestId } };
}

function args(root, action, requestId, extra) {
  return ['task', action, TASK, '--project', root, '--agent-id', ACTOR.sessionUuid,
    '--agent', ACTOR.name, '--request-id', requestId, ...extra];
}

function replyOf(result, f) {
  assert.equal(result.exitCode, 1);
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
  assert.deepEqual(fs.readFileSync(f.profile), f.profileBytes);
  assert.equal(fs.existsSync(f.helper), false);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'coordination.sqlite')), false);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'operations')), false);
  return JSON.parse(result.output);
}

function assertObservation(reply, observation) {
  assert.equal(reply.runId, observation.runId);
  assert.equal(reply.runState, observation.state);
  assert.equal(reply.receiptRef, observation.receiptRef);
  assert.equal(Object.hasOwn(reply, 'observationRef'), false,
    'A raw lifecycle phase reference is not a captured observation document.');
  assert.equal(reply.observedAt, observation.observedAt);
}

test('start formatting failure retains the fresh committed receipt and returned observation', async t => {
  const f = fixture(t), requestId = 'm13-start-format-recovery', data = operation(requestId);
  const blockedDetails = path.join(f.root, '.nomera-shift', 'details');
  fs.writeFileSync(blockedDetails, 'Owned file deliberately prevents detail-directory creation.\n', { flag: 'wx' });
  const calls = { opens: 0, launches: 0, closes: 0, inspections: 0 };
  const store = {
    getTask(id) { assert.equal(id, TASK); return taskBefore(); },
    getRequest(id) { assert.equal(id, requestId); return null; },
    close() { calls.closes++; },
  };
  const result = await runCLI(args(f.root, 'start', requestId, ['--command', COMMAND, '--attempt', ATTEMPT]), {
    cwd: f.root, env: {},
    openStore() { calls.opens++; return store; },
    inspect() { calls.inspections++; throw new Error('Start must use only the supplied launch port'); },
    async launch(input) {
      calls.launches++;
      assert.equal(input.store, store);
      assert.equal(input.profile.projectId, PROJECT);
      assert.equal(input.profile.root, f.root);
      assert.deepEqual(input.actor, ACTOR);
      assert.equal(input.requestId, requestId);
      assert.equal(input.attemptId, ATTEMPT);
      assert.equal(input.commandRef, COMMAND);
      assert.equal(input.expectedRevision, 7);
      assert.equal(input.assignmentId, ASSIGNMENT);
      input.onReservation(data.reservation);
      input.onCommitted(data.committed);
      return { task: data.committed.task, observation: data.observation,
        observationOnly: false, requestId, committed: data.committed };
    },
  });
  const reply = replyOf(result, f);
  assert.equal(reply.error.code, 'RESULT_COMMITTED_OUTPUT_FAILED');
  assert.equal(reply.requestId, requestId);
  assert.equal(reply.committed, true);
  assert.equal(reply.taskId, TASK);
  assert.equal(reply.revision, 8);
  assert.equal(reply.eventSeq, 19);
  assert.equal(reply.observationOnly, false);
  assertObservation(reply, data.observation);
  assert.deepEqual(calls, { opens: 1, launches: 1, closes: 1, inspections: 0 });
  assert.equal(fs.statSync(blockedDetails).isFile(), true);
});

test('start close failure retains an observation-only result without inventing a fresh commit', async t => {
  const f = fixture(t), requestId = 'm13-start-close-recovery', data = operation(requestId, 'succeeded');
  const calls = { opens: 0, launches: 0, closes: 0, inspections: 0 };
  const store = {
    getTask(id) { assert.equal(id, TASK); return data.committed.task; },
    getRequest(id) { assert.equal(id, requestId); return null; },
    close() { calls.closes++; throw new Error('Synthetic store close failure'); },
  };
  const result = await runCLI(args(f.root, 'start', requestId, ['--command', COMMAND, '--attempt', ATTEMPT]), {
    cwd: f.root, env: {},
    openStore() { calls.opens++; return store; },
    inspect() { calls.inspections++; throw new Error('Start must use only the supplied launch port'); },
    async launch(input) {
      calls.launches++;
      assert.equal(input.task.run.runId, RUN);
      assert.equal(input.task.run.state, 'uninspected');
      assert.equal(input.expectedRevision, 8);
      // No admission callbacks or committed member; this also retains compatibility
      // with launch ports that return an observation without invoking the optional hook.
      return { task: data.committed.task, observation: data.observation, observationOnly: true, requestId };
    },
  });
  const reply = replyOf(result, f);
  assert.equal(reply.error.code, 'STORE_CLOSE_FAILED');
  assert.equal(reply.requestId, requestId);
  assert.equal(reply.committed, false);
  assert.equal(reply.observationOnly, true);
  assertObservation(reply, data.observation);
  assert.deepEqual(calls, { opens: 1, launches: 1, closes: 1, inspections: 0 });
});

test('wait preserves its primary mutation refusal and one trusted inspection through close failure', async t => {
  const f = fixture(t), requestId = 'm13-wait-inspection-recovery';
  const task = taskBefore(), data = operation(requestId, 'succeeded');
  // This is runner.mjs's normalized inspection port: completed + runnerState,
  // with no lifecycle detailsRef or invented observationRef.
  const inspection = { schemaVersion: 1, projectId: PROJECT, taskId: TASK, runId: RUN,
    attemptId: ATTEMPT, resourceId: RESOURCE, taskRevision: 7, assignmentId: ASSIGNMENT,
    initiatingSessionId: ACTOR.sessionUuid, commandRef: COMMAND, commandDigest: DIGEST,
    shiftVersion: VERSION, createdAt: AT, startedAt: AT, finishedAt: OBSERVED, observedAt: OBSERVED,
    receiptRef: RECEIPT, logRef: data.observation.logRef, instance: data.observation.instance,
    outcome: data.observation.outcome, state: 'completed', runnerState: 'succeeded', blocker: null };
  const primary = new ShiftError('REVISION_CONFLICT', 'The task changed since it was read.',
    { expectedRevision: 7, actualRevision: 8 });
  const calls = { opens: 0, inspections: 0, mutations: 0, closes: 0, launches: 0 };
  const result = await runCLI(args(f.root, 'wait', requestId,
    ['--run', RUN, '--receipt', RECEIPT, '--next', 'Reconcile the same operation']), {
    cwd: f.root, env: {},
    openStore() {
      calls.opens++;
      return {
        getTask(id) { assert.equal(id, TASK); return task; },
        getRequest(id) { assert.equal(id, requestId); return null; },
        waitTask(id, input, context) {
          calls.mutations++;
          assert.equal(id, TASK);
          assert.equal(context.requestId, requestId);
          assert.equal(context.expectedRevision, 7);
          assert.equal(context.assignmentId, ASSIGNMENT);
          assert.deepEqual(input.inspection, inspection);
          assert.equal(input.run.runId, RUN);
          assert.equal(input.run.receiptRef, RECEIPT);
          throw primary;
        },
        close() { calls.closes++; throw new Error('Synthetic secondary close failure'); },
      };
    },
    async inspect(profile, selectedTask, options) {
      calls.inspections++;
      assert.equal(profile.projectId, PROJECT);
      assert.equal(selectedTask, task);
      assert.deepEqual({ runId: options.runId, receiptRef: options.receiptRef }, { runId: RUN, receiptRef: RECEIPT });
      assert.equal(options.retainObservation, true);
      assert.equal(typeof options.onRecovery, 'function');
      assert.equal(typeof options.onPublication, 'function');
      return inspection;
    },
    async launch() { calls.launches++; throw new Error('Wait must never launch an operation'); },
  });
  const reply = replyOf(result, f);
  assert.deepEqual(reply.error, { code: primary.code, message: primary.message, details: primary.details });
  assert.equal(reply.requestId, requestId);
  assert.equal(reply.runId, RUN);
  assert.equal(reply.runState, 'completed');
  assert.equal(reply.runnerState, 'succeeded');
  assert.equal(reply.receiptRef, RECEIPT);
  assert.equal(reply.observedAt, OBSERVED);
  assert.equal(Object.hasOwn(reply, 'observationRef'), false);
  assert.deepEqual(calls, { opens: 1, inspections: 1, mutations: 1, closes: 1, launches: 0 });
});

test('start projection failure retains the callback observation and primary cause through close failure', async t => {
  const f = fixture(t), requestId = 'm13-start-projection-recovery', data = operation(requestId);
  const primary = new ShiftError('TASK_PROJECTION_UNAVAILABLE', 'The observed operation is known, but its task projection is unavailable.');
  const calls = { opens: 0, reads: 0, launches: 0, observations: 0, closes: 0, inspections: 0 };
  const store = {
    getTask(id) { assert.equal(id, TASK); calls.reads++; return taskBefore(); },
    getRequest(id) { assert.equal(id, requestId); return null; },
    close() { calls.closes++; throw new Error('Synthetic secondary close failure'); },
  };
  const result = await runCLI(args(f.root, 'start', requestId, ['--command', COMMAND, '--attempt', ATTEMPT]), {
    cwd: f.root, env: {},
    openStore() { calls.opens++; return store; },
    inspect() { calls.inspections++; throw new Error('Projection failure must not trigger another inspection'); },
    async launch(input) {
      calls.launches++;
      assert.equal(input.store, store);
      assert.equal(input.requestId, requestId);
      assert.equal(input.attemptId, ATTEMPT);
      assert.equal(input.expectedRevision, 7);
      assert.equal(input.assignmentId, ASSIGNMENT);
      input.onReservation(data.reservation);
      input.onCommitted(data.committed);
      input.onObserved(data.observation, { observationOnly: false });
      calls.observations++;
      // Models launchTask's separate final store.getTask failure, after observation.
      throw primary;
    },
  });
  const reply = replyOf(result, f);
  assert.equal(reply.error.code, 'RESULT_COMMITTED_OUTPUT_FAILED');
  assert.equal(reply.error.causeCode, primary.code);
  assert.equal(reply.requestId, requestId);
  assert.equal(reply.committed, true);
  assert.equal(reply.taskId, TASK);
  assert.equal(reply.revision, 8);
  assert.equal(reply.eventSeq, 19);
  assert.equal(reply.observationOnly, false);
  assertObservation(reply, data.observation);
  assert.equal(Object.hasOwn(reply, 'task'), false);
  assert.deepEqual(calls, { opens: 1, reads: 1, launches: 1, observations: 1, closes: 1, inspections: 0 });
});
