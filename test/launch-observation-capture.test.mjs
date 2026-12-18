import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { launchTask } from '../src/launch.mjs';
import { reserveRun } from '../src/lifecycle.mjs';
import { initializeProject, loadProject } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';
import { VERSION } from '../src/version.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const mappedState = state => state === 'succeeded' ? 'completed'
  : ['running', 'failed'].includes(state) ? state : 'unknown';

function readCaptured(profile, raw) {
  assert.match(raw.observationRef, /^details:[0-9a-f-]{36}$/);
  const file = path.join(profile.privateRoot, 'details', raw.observationRef.slice(8) + '.json');
  const bytes = fs.readFileSync(file), value = JSON.parse(bytes);
  assert.equal(value.state, mappedState(raw.state));
  assert.equal(value.runnerState, raw.state);
  assert.equal(value.observedAt, raw.observedAt);
  assert.equal(value.receiptRef, raw.receiptRef);
  assert.equal(value.runId, raw.runId);
  assert.equal(value.taskId, raw.taskId);
  assert.equal(Object.hasOwn(value, 'observationRef'), false);
  assert.equal(Object.hasOwn(value, 'detailsRef'), false);
  assert.deepEqual(bytes, Buffer.from(JSON.stringify(value, null, 2) + '\n'));
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
  return { file, bytes, value };
}

function observationFixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-launch-capture-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const commandRef = 'command.json';
  const commandBytes = Buffer.from(JSON.stringify({ schemaVersion: 1, executable: process.execPath,
    args: ['--version'], cwd: '.', artifacts: ['result.txt'], resultRef: 'result.txt' }) + '\n');
  fs.writeFileSync(path.join(root, commandRef), commandBytes);
  const actor = { sessionUuid: randomUUID(), name: 'Capture fixture' };
  const task = { id: 'capture-task', revision: 7, resource: 'fixture-cpu', run: null,
    assignmentGeneration: 1,
    assignment: { id: 'capture-assignment', generation: 1, holder: actor,
      expiresAt: new Date(Date.now() + 300000).toISOString() } };
  const profile = { root, privateRoot: path.join(root, '.nomera-shift'), projectId: 'launch-capture',
    runner: { adapter: 'local', commands: { [commandRef]: hash(commandBytes) } } };
  return { root, profile, task, input: { profile, task, actor, requestId: 'capture-request',
    attemptId: 'capture-attempt', commandRef, expectedRevision: task.revision,
    assignmentId: task.assignment.id, assignmentGeneration: task.assignmentGeneration,
    retainObservation: true } };
}

function assertNoLaunch(f, runId) {
  const directory = path.join(f.root, '.nomera-shift', 'operations', runId);
  assert.deepEqual(fs.readdirSync(directory).sort(), ['receipt.json', 'reservation.json']);
  assert.equal(fs.existsSync(path.join(f.root, 'result.txt')), false);
}

test('existing launch inspection captures exactly once while preserving raw observation and phase bytes', async t => {
  const f = observationFixture(t), events = [], publications = [];
  const reservation = await reserveRun({ projectRoot: f.root, projectId: f.profile.projectId,
    taskId: f.task.id, resourceId: f.task.resource, taskRevision: f.task.revision,
    assignmentId: f.input.assignmentId, initiatingSessionId: f.input.actor.sessionUuid,
    attemptId: f.input.attemptId, commandRef: f.input.commandRef, shiftVersion: VERSION });
  const task = { ...f.task, run: { runId: reservation.runId, attemptId: f.input.attemptId,
    commandRef: f.input.commandRef, receiptRef: reservation.receiptRef, state: 'uninspected' } };
  const phase = path.join(f.root, ...reservation.receiptRef.split('/')), before = fs.readFileSync(phase);
  let observed;
  const result = await launchTask({ ...f.input, task, store: {
    getRequest() { events.push('request'); return null; },
    authorizeLaunchTask() { assert.fail('Existing operation cannot be admitted again'); },
    getTask() { assert.fail('Existing operation keeps its supplied task'); },
  },
  onReservation: () => assert.fail('Existing operation cannot be reserved again'),
  onCommitted: () => assert.fail('There is no fresh commit'),
  onPublication(publication, value, metadata) {
    events.push('publication'); publications.push(publication);
    assert.equal(value.state, 'reserved'); assert.deepEqual(metadata, { observationOnly: true });
  },
  onObserved(value, metadata) {
    events.push('observed'); observed = value;
    assert.equal(value.state, 'reserved'); assert.deepEqual(metadata, { observationOnly: true });
  } });
  assert.deepEqual(events, ['request', 'publication', 'observed']);
  assert.equal(publications.length, 1); assert.equal(result.observation, observed);
  assert.equal(result.task, task); assert.equal(result.observationOnly, true);
  assert.equal(observed.detailsRef, reservation.receiptRef);
  readCaptured(f.profile, observed);
  assert.deepEqual(fs.readFileSync(phase), before);
  assertNoLaunch(f, reservation.runId);
});

test('committed launch replay captures before a later projection failure without acquiring a launch claim', async t => {
  const f = observationFixture(t), events = [], primary = new Error('fixture task projection');
  let reservation, committed, observed, publications = 0;
  const store = {
    getRequest() { events.push('request'); return null; },
    authorizeLaunchTask(id, input, context, options) {
      events.push('admission'); assert.equal(id, f.task.id);
      assert.equal(context.assignmentGeneration, f.task.assignmentGeneration);
      assert.deepEqual(options, { includeOutcome: true });
      reservation = input.reservation;
      committed = { task: { ...f.task, revision: 8, run: { runId: reservation.runId,
        attemptId: f.input.attemptId, commandRef: f.input.commandRef,
        receiptRef: reservation.receiptRef, state: 'uninspected' } },
      eventSeq: 19, requestId: f.input.requestId };
      return { result: committed, replayed: true };
    },
    getTask() { events.push('projection'); throw primary; },
  };
  await assert.rejects(launchTask({ ...f.input, store,
    onReservation: () => { events.push('reservation'); },
    onCommitted(value, metadata) {
      events.push('committed'); assert.equal(value, committed); assert.deepEqual(metadata, { replayed: true });
    },
    onPublication() { events.push('publication'); publications++; },
    onObserved(value, metadata) {
      events.push('observed'); observed = value;
      assert.equal(value.state, 'reserved'); assert.deepEqual(metadata, { observationOnly: true });
    },
  }), error => error === primary);
  assert.deepEqual(events, ['request', 'reservation', 'admission', 'committed', 'publication', 'observed', 'projection']);
  assert.equal(publications, 1);
  readCaptured(f.profile, observed);
  assertNoLaunch(f, reservation.runId);
});

test('launch capture failure retains the raw observation and primary error before a new projection', async t => {
  const f = observationFixture(t);
  const reservation = await reserveRun({ projectRoot: f.root, projectId: f.profile.projectId,
    taskId: f.task.id, resourceId: f.task.resource, taskRevision: f.task.revision,
    assignmentId: f.input.assignmentId, initiatingSessionId: f.input.actor.sessionUuid,
    attemptId: f.input.attemptId, commandRef: f.input.commandRef, shiftVersion: VERSION });
  const task = { ...f.task, run: { runId: reservation.runId, attemptId: f.input.attemptId,
    commandRef: f.input.commandRef, receiptRef: reservation.receiptRef, state: 'uninspected' } };
  const primary = Object.assign(new Error('fixture snapshot disk full'), { code: 'ENOSPC' });
  let recovery, context;
  t.mock.method(fs, 'writeSync', () => { throw primary; });
  await assert.rejects(launchTask({ ...f.input, task, store: {
    getRequest: () => null,
    authorizeLaunchTask: () => assert.fail('No new admission'),
    getTask: () => assert.fail('No new projection'),
  },
  onObserved: () => assert.fail('Unpublished capture is not a successful retained observation'),
  onRecovery(value, metadata) { recovery = value; context = metadata; },
  }), error => error === primary);
  assert.equal(recovery.state, 'reserved');
  assert.equal(recovery.receiptRef, reservation.receiptRef);
  assert.equal(recovery.detailsRef, reservation.receiptRef);
  assert.equal(Object.hasOwn(recovery, 'observationRef'), false);
  assert.equal(context.observationOnly, true); assert.equal(context.publication, null);
  assert.equal(primary.details.effect, 'absent');
  assertNoLaunch(f, reservation.runId);
});

async function waitFor(probe, description, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = probe();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for ' + description);
}

function processGone(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { if (error.code === 'ESRCH') return true; return false; }
}

test('fresh short admission captures one raw launch observation and leaves its snapshot immutable through completion',
  { timeout: 60000 }, async t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-fresh-launch-capture-')));
  let store, runDirectory, passed = false, launched = false, savedReservation;
  t.after(async () => {
    try { store?.close(); } catch (error) { t.diagnostic('Store cleanup: ' + error.message); passed = false; }
    if (launched) {
      try {
        assert(runDirectory, 'Unknown launch directory must be retained');
        const entry = JSON.parse(fs.readFileSync(path.join(runDirectory, 'runner-entry.json'), 'utf8'));
        assert(Number.isInteger(entry.instance?.processId) && entry.instance.processId > 0);
        await waitFor(() => processGone(entry.instance.processId), 'the owned fixture supervisor to exit', 15000);
      } catch (error) { passed = false; t.diagnostic('Owned fixture retained: ' + error.message); }
    }
    if (passed) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    else t.diagnostic('Failure evidence retained: ' + root);
  });
  const initial = initializeProject(root, { id: 'fresh-launch-capture' });
  const payload = path.join(root, 'payload.mjs'), output = Buffer.from('One captured launch.\n');
  fs.writeFileSync(payload, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import { randomUUID } from 'node:crypto';",
    "const root = process.argv[2], invocationId = randomUUID();",
    "const witness = path.join(root, 'payload-witness.jsonl');",
    "const record = event => fs.appendFileSync(witness, JSON.stringify({event, invocationId, pid:process.pid}) + String.fromCharCode(10));",
    "record('entry');",
    "try { fs.writeFileSync(path.join(root, 'result.txt'), 'One captured launch.' + String.fromCharCode(10), {flag:'wx'}); }",
    "finally { record('exit'); }",
    "",
  ].join('\n'));
  const command = Buffer.from(JSON.stringify({ schemaVersion: 1, executable: process.execPath,
    args: [payload, root], cwd: '.', artifacts: ['result.txt'], resultRef: 'result.txt' }) + '\n');
  fs.writeFileSync(path.join(root, 'command.json'), command);
  const config = JSON.parse(fs.readFileSync(initial.profileFile, 'utf8'));
  config.runner = { adapter: 'local', commands: { 'command.json': hash(command) } };
  fs.writeFileSync(initial.profileFile, JSON.stringify(config) + '\n');
  const profile = loadProject(root), actor = { sessionUuid: randomUUID(), name: 'Fresh capture fixture' };
  store = openStore({ dbPath: profile.dbPath, projectId: profile.projectId, initialize: true,
    authorize: () => true,
    verifyLaunch: ({ reservation }) => Boolean(savedReservation && isDeepStrictEqual(savedReservation, reservation)),
  });
  const ctx = task => ({ requestId: randomUUID(), actor,
    ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
      assignmentGeneration: task.assignmentGeneration } : {}) });
  const setupTask = receipt => {
    assert.equal(receipt.target.kind, 'task');
    const current = store.getTask(receipt.target.id);
    assert.equal(current.revision, receipt.revision);
    assert.equal(current.state, receipt.result.state);
    return current;
  };
  let task = setupTask(store.createTask({ title: 'Write one captured artifact', resource: 'fixture-cpu',
    acceptance: { criterion: { type: 'sha256', artifact: 'result.txt', expectedSha256: hash(output) } } }, ctx()));
  task = setupTask(store.claimTask(task.id, {}, ctx(task)));
  const request = ctx(task), attemptId = randomUUID(), observations = [], publications = [];
  // Observe the real native admission unchanged; do not manufacture a short DTO
  // from a historical full task or replace its original result wrapper.
  let shortResult;
  const launchStore = { ...store,
    authorizeLaunchTask(...args) {
      const outcome = store.authorizeLaunchTask(...args);
      shortResult = outcome.result;
      return outcome;
    },
  };
  launched = true;
  const result = await launchTask({ profile, store: launchStore, task, actor, requestId: request.requestId,
    attemptId, commandRef: 'command.json', expectedRevision: task.revision,
    assignmentId: task.assignment.id, assignmentGeneration: task.assignmentGeneration,
    retainObservation: true,
    onReservation(value) {
      savedReservation = value;
      runDirectory = path.join(root, '.nomera-shift', 'operations', value.runId);
    },
    onCommitted(value, metadata) {
      assert.equal(value, shortResult);
      assert.equal(Object.hasOwn(value, 'task'), false);
      assert.equal(value.result.runId, savedReservation.runId);
      assert.equal(value.result.commandDigest, savedReservation.commandDigest);
      assert.deepEqual(metadata, { replayed: false });
      assert.deepEqual(value.target, { kind: 'task', id: task.id });
      assert.equal(value.operation, 'launch');
      assert.equal(value.actorId, actor.sessionUuid);
      assert.equal(value.projectId, profile.projectId);
      assert.deepEqual(store.getRequest(request.requestId).result, value);
      // This is the fresh committed authority record, before lifecycle starts.
      // It proves the original grant flags without inventing them in the receipt.
      const admitted = store.getTask(value.target.id), grant = admitted.run.launchGrant;
      assert.equal(admitted.revision, value.revision);
      assert.equal(grant.authorized, true);
      assert.equal(grant.reservationAttached, true);
      assert.equal(grant.grantId, value.result.grantId);
      assert.equal(grant.attemptId, value.result.attemptId);
      for (const key of ['projectId', 'taskId', 'runId', 'attemptId', 'resourceId', 'taskRevision',
        'assignmentId', 'initiatingSessionId', 'commandRef', 'commandDigest', 'shiftVersion', 'receiptRef']) {
        assert.equal(grant[key], savedReservation[key], 'Native launch grant preserves ' + key);
      }
    },
    onPublication: (publication, observation, metadata) => {
      assert.equal(metadata.observationOnly, false); publications.push({ publication, observation });
    },
    onObserved: (observation, metadata) => {
      assert.equal(metadata.observationOnly, false); observations.push(observation);
    },
  });
  assert.equal(result.observationOnly, false);
  assert.equal(observations.length, 1); assert.equal(publications.length, 1);
  assert.equal(result.observation, observations[0]);
  const captured = readCaptured(profile, result.observation);
  const terminal = await waitFor(() => {
    const errorFile = path.join(runDirectory, 'runner-error.json');
    if (fs.existsSync(errorFile)) assert.fail('Real supervisor failure: ' + fs.readFileSync(errorFile, 'utf8'));
    const file = path.join(runDirectory, 'terminal.json');
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  }, 'the actual fixture terminal');
  assert.equal(terminal.state, 'succeeded');
  assert.equal(terminal.outcome.exitCode, 0);
  assert.deepEqual(fs.readFileSync(path.join(root, 'result.txt')), output);
  const events = fs.readFileSync(path.join(root, 'payload-witness.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  const entries = events.filter(x => x.event === 'entry'), exits = events.filter(x => x.event === 'exit');
  assert.equal(entries.length, 1); assert.equal(exits.length, 1);
  assert.equal(entries[0].invocationId, exits[0].invocationId);
  assert.equal(store.events({}).items.filter(x => x.action === 'launch').length, 1);
  assert.deepEqual(fs.readFileSync(captured.file), captured.bytes);
  passed = true;
});
