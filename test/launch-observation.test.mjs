import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { launchTask } from '../src/launch.mjs';
import { reserveRun } from '../src/lifecycle.mjs';
import { VERSION } from '../src/version.mjs';
import { ShiftError } from '../src/errors.mjs';

// Real lifecycle file operations, but no native Store or worker. Replayed
// admission refuses before startRun can publish its claim or spawn anything.
function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-launch-observation-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const commandRef = 'command.json';
  const commandBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, executable: process.execPath,
    args: ['--version'], cwd: '.', artifacts: ['result.txt'], resultRef: 'result.txt' }) + '\n');
  fs.writeFileSync(path.join(root, commandRef), commandBytes);
  const actor = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Observation caller' };
  const task = { id: 'task-observation', revision: 7, resource: 'fixture-cpu', run: null,
    assignmentGeneration: 1,
    assignment: { id: 'assignment-observation', generation: 1, holder: actor,
      expiresAt: new Date(Date.now() + 300000).toISOString() } };
  const profile = { root, projectId: 'launch-observation',
    runner: { adapter: 'local', commands: {
      [commandRef]: createHash('sha256').update(commandBytes).digest('hex'),
    } } };
  return { root, commandBytes, input: { profile, task, actor, requestId: 'request-observation',
    attemptId: 'attempt-observation', commandRef, expectedRevision: task.revision,
    assignmentId: task.assignment.id, assignmentGeneration: task.assignmentGeneration } };
}

function replayStore(f, events, project) {
  const seen = {};
  const store = {
    getRequest(id) { assert.equal(id, f.input.requestId); events.push('request'); return null; },
    authorizeLaunchTask(id, input, context, options) {
      events.push('admission');
      assert.equal(id, f.input.task.id);
      assert.equal(context.requestId, f.input.requestId);
      assert.equal(context.expectedRevision, f.input.expectedRevision);
      assert.equal(context.assignmentId, f.input.assignmentId);
      assert.equal(context.assignmentGeneration, f.input.assignmentGeneration);
      assert.deepEqual(options, { includeOutcome: true });
      seen.reservation = input.reservation;
      seen.committed = { task: { ...f.input.task, revision: 8,
        run: { runId: input.reservation.runId, attemptId: f.input.attemptId,
          commandRef: f.input.commandRef, receiptRef: input.reservation.receiptRef,
          state: 'uninspected' } }, eventSeq: 19, requestId: f.input.requestId };
      return { result: seen.committed, replayed: true };
    },
    getTask(id) {
      assert.equal(id, f.input.task.id);
      events.push('projection');
      return project(seen);
    },
  };
  return { store, seen };
}

function assertReserved(observation, reservation) {
  assert.equal(observation.state, 'reserved');
  assert.equal(observation.runId, reservation.runId);
  assert.equal(observation.receiptRef, reservation.receiptRef);
  assert.equal(observation.detailsRef, reservation.receiptRef);
  assert.ok(Number.isFinite(Date.parse(observation.observedAt)));
}

function assertNoLaunch(f, reservation) {
  const directory = path.join(f.root, '.nomera-shift', 'operations', reservation.runId);
  assert.deepEqual(fs.readdirSync(directory).sort(), ['receipt.json', 'reservation.json']);
  assert.deepEqual(fs.readdirSync(path.dirname(directory)), [reservation.runId]);
  assert.equal(fs.existsSync(path.join(f.root, 'result.txt')), false);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'coordination.sqlite')), false);
  assert.deepEqual(fs.readFileSync(path.join(f.root, f.input.commandRef)), f.commandBytes);
}

test('launch reports the replay observation before a failing task projection', async t => {
  const f = fixture(t), events = [], primary = new Error('Synthetic task projection failure');
  const { store, seen } = replayStore(f, events, () => { throw primary; });
  let observed;
  await assert.rejects(launchTask({ ...f.input, store,
    onReservation(reservation) {
      events.push('reservation');
      assert.equal(reservation.state, 'reserved');
    },
    onCommitted(committed) { events.push('committed'); assert.equal(committed, seen.committed); },
    onObserved(observation, context) {
      events.push('observed');
      assert.deepEqual(context, { observationOnly: true });
      assertReserved(observation, seen.reservation);
      observed = observation;
    },
  }), error => error === primary);
  assert.deepEqual(events, ['request', 'reservation', 'admission', 'committed', 'observed', 'projection']);
  assertReserved(observed, seen.reservation);
  assertNoLaunch(f, seen.reservation);
});

test('an existing run reports its observation without reservation, admission or task projection', async t => {
  const f = fixture(t), events = [];
  const reservation = await reserveRun({
    projectRoot: f.root, projectId: f.input.profile.projectId, taskId: f.input.task.id,
    attemptId: f.input.attemptId, resourceId: f.input.task.resource,
    taskRevision: f.input.expectedRevision, assignmentId: f.input.assignmentId,
    initiatingSessionId: f.input.actor.sessionUuid, commandRef: f.input.commandRef, shiftVersion: VERSION,
  });
  const task = { ...f.input.task, run: { runId: reservation.runId, attemptId: f.input.attemptId,
    commandRef: f.input.commandRef, receiptRef: reservation.receiptRef, state: 'uninspected' } };
  const reservationPath = path.join(f.root, ...reservation.receiptRef.split('/'));
  const before = fs.readFileSync(reservationPath);
  let observed;
  const result = await launchTask({ ...f.input, task, store: {
    getRequest(id) { assert.equal(id, f.input.requestId); events.push('request'); return null; },
    authorizeLaunchTask() { assert.fail('An existing run must not be admitted again'); },
    getTask() { assert.fail('The existing-run branch must retain its supplied task'); },
  },
  onReservation() { assert.fail('An existing run must not be reserved again'); },
  onCommitted() { assert.fail('An existing run does not report a fresh commit'); },
  onObserved(observation, context) {
    events.push('observed');
    assert.deepEqual(context, { observationOnly: true });
    assertReserved(observation, reservation);
    observed = observation;
  } });
  assert.deepEqual(events, ['request', 'observed']);
  assert.equal(result.task, task);
  assert.equal(result.observation, observed);
  assert.equal(result.observationOnly, true);
  assert.equal(result.requestId, f.input.requestId);
  assert.equal(Object.hasOwn(result, 'committed'), false);
  assert.deepEqual(fs.readFileSync(reservationPath), before);
  assertNoLaunch(f, reservation);
});

test('an observation callback error cannot be mistaken for an admission replay', async t => {
  const f = fixture(t), events = [];
  const primary = Object.assign(new Error('Synthetic observation consumer failure'),
    { code: 'LAUNCH_ALREADY_COMMITTED' });
  const { store, seen } = replayStore(f, events, () => assert.fail('Projection must follow a successful callback'));
  let reservationPath, savedPath, before;
  try {
    await assert.rejects(launchTask({ ...f.input, store,
      onObserved(observation, context) {
        events.push('observed');
        assert.deepEqual(context, { observationOnly: true });
        assertReserved(observation, seen.reservation);
        reservationPath = path.join(f.root, ...observation.receiptRef.split('/'));
        savedPath = path.join(path.dirname(reservationPath), 'reservation.saved');
        before = fs.readFileSync(reservationPath);
        // Only this synthetic fixture is changed. An accidental second
        // inspection would fail with ENOENT instead of preserving primary.
        fs.renameSync(reservationPath, savedPath);
        throw primary;
      },
    }), error => error === primary);
  } finally {
    if (savedPath && fs.existsSync(savedPath)) fs.renameSync(savedPath, reservationPath);
  }
  assert.deepEqual(events, ['request', 'admission', 'observed']);
  assert.deepEqual(fs.readFileSync(reservationPath), before);
  assertNoLaunch(f, seen.reservation);
});

test('impossible calendar expiry refuses before lifecycle reservation', async t => {
  const f = fixture(t), events = [];
  f.input.task.assignment.expiresAt = '+010000-02-31T12:00:00.000Z';
  await assert.rejects(launchTask({ ...f.input, store: {
    getRequest(id) { assert.equal(id, f.input.requestId); events.push('request'); return null; },
    authorizeLaunchTask() { assert.fail('Invalid expiry must be refused before a reservation or admission.'); },
    getTask() { assert.fail('Invalid expiry cannot reach task projection.'); },
  } }), { code: 'ASSIGNMENT_EXPIRY_UNKNOWN' });
  assert.deepEqual(events, ['request']);
  assert.deepEqual(fs.readdirSync(f.root), [f.input.commandRef], 'No .nomera-shift reservation may be created.');
  assert.deepEqual(fs.readFileSync(path.join(f.root, f.input.commandRef)), f.commandBytes);
});

for (const [name, override, replayed, code] of [
  ['another run', { runId: 'run-' + 'b'.repeat(64) }, false, 'LAUNCH_NOT_AUTHORIZED'],
  ['another command digest', { commandDigest: 'b'.repeat(64) }, false, 'LAUNCH_NOT_AUTHORIZED'],
  ['missing grant', { grantId: undefined }, false, 'RUN_INPUT_INVALID'],
  ['missing fresh outcome', {}, undefined, 'LAUNCH_ALREADY_COMMITTED'],
]) {
  test('short launch admission cannot authorize ' + name, async t => {
    const f = fixture(t);
    let reservation, shortResult, reported;
    await assert.rejects(launchTask({ ...f.input, store: {
      getRequest: () => null,
      authorizeLaunchTask(id, input) {
        assert.equal(id, f.input.task.id);
        reservation = input.reservation;
        shortResult = { requestId: f.input.requestId, eventSeq: 19, revision: 8,
          result: { runId: reservation.runId, grantId: 'grant-short',
            commandDigest: reservation.commandDigest, ...override } };
        return { result: shortResult, replayed };
      },
      getTask: () => assert.fail('A refused grant cannot use a current task projection'),
    }, onCommitted(value) { reported = value; } }), { code });
    assert.equal(reported, shortResult, 'Preserve the actual returned result even when launch is refused');
    assertNoLaunch(f, reservation);
  });
}

test('a valid short replay reports the original result and only observes the reservation', async t => {
  const f = fixture(t);
  let reservation, shortResult, reported;
  const result = await launchTask({ ...f.input, store: {
    getRequest: () => null,
    authorizeLaunchTask(id, input) {
      assert.equal(id, f.input.task.id);
      reservation = input.reservation;
      shortResult = { requestId: f.input.requestId, eventSeq: 19, revision: 8,
        result: { runId: reservation.runId, grantId: 'grant-short',
          commandDigest: reservation.commandDigest } };
      return { result: shortResult, replayed: true };
    },
    getTask: () => ({ ...f.input.task, revision: 8, run: { ...reservation } }),
  }, onCommitted(value, metadata) {
    assert.deepEqual(metadata, { replayed: true });
    reported = value;
  } });
  assert.equal(reported, shortResult);
  assert.equal(result.committed, shortResult);
  assert.equal(Object.hasOwn(shortResult, 'task'), false);
  assert.equal(result.observationOnly, true);
  assertReserved(result.observation, reservation);
  assertNoLaunch(f, reservation);
});

async function shortReceiptFixture(t) {
  const f = fixture(t);
  const reservation = await reserveRun({
    projectRoot: f.root, projectId: f.input.profile.projectId, taskId: f.input.task.id,
    attemptId: f.input.attemptId, resourceId: f.input.task.resource,
    taskRevision: f.input.expectedRevision, assignmentId: f.input.assignmentId,
    initiatingSessionId: f.input.actor.sessionUuid, commandRef: f.input.commandRef, shiftVersion: VERSION,
  });
  const task = { ...f.input.task, run: { runId: reservation.runId, attemptId: f.input.attemptId,
    commandRef: f.input.commandRef, receiptRef: reservation.receiptRef, state: 'uninspected' } };
  const short = { requestId: f.input.requestId, digest: 'c'.repeat(64), operation: 'launch',
    projectId: f.input.profile.projectId, actorId: f.input.actor.sessionUuid,
    target: { kind: 'task', id: task.id }, revision: 8, eventSeq: 19,
    at: new Date().toISOString(), expiresAt: new Date(Date.now() + 86400000).toISOString(),
    result: { runId: reservation.runId, commandDigest: reservation.commandDigest, grantId: 'grant-original' } };
  const receipt = { requestId: short.requestId, digest: short.digest, operation: short.operation,
    at: short.at, expiresAt: short.expiresAt, result: short };
  return { ...f, reservation, task, receipt };
}

test('live short launch receipt observes its original reservation after holder and approval changes', async t => {
  const f = await shortReceiptFixture(t);
  const originalBytes = fs.readFileSync(path.join(f.root, ...f.reservation.receiptRef.split('/')));
  const actor = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Later holder' };
  const task = { ...f.task, revision: 20, assignmentGeneration: 2,
    assignment: { ...f.task.assignment, holder: actor, generation: 2 } };
  f.input.profile.runner.commands = {};
  let committed;
  const result = await launchTask({ ...f.input, actor, task, store: {
    getRequest: () => f.receipt,
    authorizeLaunchTask: () => assert.fail('A retained launch receipt cannot authorize another start'),
    getTask: () => assert.fail('Observation must retain the supplied current task, not reconstruct history'),
  }, onCommitted(value, metadata) {
    assert.deepEqual(metadata, { replayed: true }); committed = value;
  } });
  assert.equal(committed, f.receipt.result);
  assert.equal(result.committed, f.receipt.result);
  assert.equal(result.task, task);
  assert.equal(result.observationOnly, true);
  assertReserved(result.observation, f.reservation);
  assert.deepEqual(fs.readFileSync(path.join(f.root, ...f.reservation.receiptRef.split('/'))), originalBytes);
  assertNoLaunch(f, f.reservation);
});

for (const mismatch of ['command alias', 'task', 'initiating actor', 'command digest', 'run pointer', 'receipt pointer']) {
  test('live short launch receipt refuses mismatched ' + mismatch + ' without another admission', async t => {
    const f = await shortReceiptFixture(t);
    let task = f.task, commandRef = f.input.commandRef;
    if (mismatch === 'command alias') {
      commandRef = 'same-bytes-command.json';
      fs.writeFileSync(path.join(f.root, commandRef), f.commandBytes);
      f.input.profile.runner.commands[commandRef] = f.reservation.commandDigest;
    } else if (mismatch === 'task') {
      task = { ...task, id: 'another-task' };
      f.receipt.result.target.id = task.id;
    } else if (mismatch === 'initiating actor') {
      f.receipt.result.actorId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    } else if (mismatch === 'command digest') {
      f.receipt.result.result.commandDigest = 'b'.repeat(64);
    } else if (mismatch === 'run pointer') {
      task = { ...task, run: { ...task.run, runId: 'run-' + 'b'.repeat(64) } };
    } else {
      task = { ...task, run: { ...task.run, receiptRef: '.nomera-shift/operations/another/reservation.json' } };
    }
    await assert.rejects(launchTask({ ...f.input, task, commandRef, store: {
      getRequest: () => f.receipt,
      authorizeLaunchTask: () => assert.fail('A conflicting receipt cannot reach admission'),
      getTask: () => assert.fail('A conflicting receipt cannot use a current projection'),
    }, onCommitted: () => assert.fail('Intent has not matched the committed request') }),
    { code: 'REQUEST_ID_CONFLICT' });
    assertNoLaunch(f, f.reservation);
  });
}

test('unreadable original reservation from a live short receipt never falls through to admission', async t => {
  const f = await shortReceiptFixture(t);
  const file = path.join(f.root, ...f.reservation.receiptRef.split('/')), saved = file + '.saved';
  fs.renameSync(file, saved);
  try {
    await assert.rejects(launchTask({ ...f.input, task: f.task, store: {
      getRequest: () => f.receipt,
      authorizeLaunchTask: () => assert.fail('Missing original evidence cannot authorize a replacement'),
      getTask: () => assert.fail('Current projection cannot replace missing original evidence'),
    } }), { code: 'ENOENT' });
  } finally { fs.renameSync(saved, file); }
  assertNoLaunch(f, f.reservation);
});

test('expired launch receipt propagates ALREADY_COMMITTED evidence without issuing a new grant', async t => {
  const f = fixture(t);
  const details = { requestId: f.input.requestId, committed: {
    requestId: f.input.requestId, digest: 'c'.repeat(64), operation: 'launch',
    actorId: f.input.actor.sessionUuid, projectId: f.input.profile.projectId,
    target: { kind: 'task', id: f.input.task.id }, at: new Date().toISOString(),
    revision: 8, eventSeq: 19, source: 'event',
  }, currentRevision: 20, replayed: false };
  const expected = structuredClone(details);
  const original = new ShiftError('ALREADY_COMMITTED', 'The permanent event proves this request committed.', details);
  let reservation;
  await assert.rejects(launchTask({ ...f.input, store: {
    getRequest: () => null,
    authorizeLaunchTask(id, input) {
      assert.equal(id, f.input.task.id); reservation = input.reservation; throw original;
    },
    getTask: () => assert.fail('Current task must not become an expired historical result'),
  }, onCommitted: () => assert.fail('Event evidence is not a fresh or retained original result'),
  onObserved: () => assert.fail('A refused admission is not a successful launch') }),
  error => error === original);
  assert.deepEqual(original.details, expected);
  assertNoLaunch(f, reservation);
});
