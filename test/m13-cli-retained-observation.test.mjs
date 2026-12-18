import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { syncBuiltinESMExports } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { inspectRun, inspectedResultValidator } from '../src/runner.mjs';
import { launchTask } from '../src/launch.mjs';
import { reserveRun } from '../src/lifecycle.mjs';
import { createExecutionContext, requireExecutionBudget } from '../src/execution-context.mjs';
import { VERSION } from '../src/version.mjs';

// Native CLI + M05 retained-observation compatibility controls.
// SQLite, profile loading, configured-driver inspection, capture and paging are real.
// The configured driver observes its owned receipt file, not an OS process.
// Timing wrappers delegate the real FS operation before changing the same clock.
const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Capture caller' };
const AT = '2026-12-11T00:00:00.000Z';
const LATER = '2026-12-11T00:01:00.000Z';
const DETAIL = /^details:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sha = value => createHash('sha256').update(value).digest('hex');
const clone = value => structuredClone(value);
const context = (task, requestId = randomUUID()) => ({ requestId, actor: A,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});
function budget() {
  let elapsed = 0;
  const operationContext = createExecutionContext({ deadlineMs: 1000 }, { now: () => elapsed });
  return { operationContext, expire() { elapsed = 1000; }, expired: () => elapsed === 1000 };
}
function frame(result) {
  assert.equal(typeof result.output, 'string');
  assert.equal(result.output.endsWith('\n'), true);
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048, result.output);
  return JSON.parse(result.output);
}

async function fixture(t, { local = false, receiptRef = 'receipt:initial', taskId = 'capture-task' } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-capture-cli-')));
  const handles = new Set(), nativeCalls = [];
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    const failures = [];
    for (const handle of handles) {
      try { handle.close(); handles.delete(handle); } catch (error) { failures.push(error); }
    }
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
    catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Owned capture fixture cleanup failed.');
  });
  for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    t.mock.method(childProcess, name, () => {
      nativeCalls.push(name);
      assert.fail('These caller controls never execute a worker or subprocess.');
    });
  }
  syncBuiltinESMExports();
  const initialized = initializeProject(root, { id: 'capture-cli-fixture' });
  const profileJSON = JSON.parse(fs.readFileSync(initialized.profileFile, 'utf8'));
  const command = { schemaVersion: 1, executable: process.execPath, args: ['--version'],
    cwd: '.', resourceId: 'capture-resource', artifacts: ['result.txt'], resultRef: 'result.txt' };
  const commandBytes = JSON.stringify(command) + '\n';
  fs.writeFileSync(path.join(root, 'command.json'), commandBytes, { flag: 'wx' });
  profileJSON.runner = local
    ? { adapter: 'local', commands: { 'command.json': sha(commandBytes) } }
    : { module: 'receipt-driver.mjs' };
  fs.writeFileSync(initialized.profileFile, JSON.stringify(profileJSON) + '\n');
  const profile = { ...initialized, runner: clone(profileJSON.runner) };
  const driverPath = path.join(root, 'receipt-driver.mjs');
  fs.writeFileSync(driverPath, [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    'export const calls = [];',
    'export async function inspectRun(input) {',
    '  calls.push(structuredClone(input));',
    "  return JSON.parse(fs.readFileSync(path.join(input.projectRoot, 'current-run.json'), 'utf8'));",
    '}',
    '',
  ].join('\n'), { flag: 'wx' });
  const driver = await import(pathToFileURL(driverPath).href);
  const settings = taskStoreOptions(profile), now = Date.now();
  let seedInspection = null, seedReservation = null;
  const track = value => { handles.add(value); return value; };
  const store = track(openStore({ ...settings, initialize: true, now: () => now, leaseMs: 60000,
    authorize: () => true,
    verifyInspection: value => inspectedResultValidator(seedInspection)(value),
    verifyLaunch: ({ reservation }) => seedReservation !== null && isDeepStrictEqual(reservation, seedReservation),
  }));
  assert.equal(fs.readFileSync(profile.dbPath).subarray(0, 16).toString(), 'SQLite format 3\0');
  const freshTask = (receipt, id) => {
    assert.deepEqual(receipt.target, { kind: 'task', id });
    const task = store.getTask(id);
    assert.equal(task.revision, receipt.revision);
    return task;
  };
  const created = freshTask(store.createTask({ id: taskId, title: 'Capture', source: 'fixture:capture',
    nextAction: 'Inspect.', acceptance: 'Review.', resource: 'capture-resource' }, context()), taskId);
  const claimed = freshTask(store.claimTask(created.id, {}, context(created)), created.id);
  const raw = {
    schemaVersion: 1, projectId: profile.projectId, taskId: claimed.id, runId: 'capture-run',
    attemptId: 'capture-attempt', resourceId: claimed.resource, taskRevision: claimed.revision,
    assignmentId: claimed.assignment.id, initiatingSessionId: A.sessionUuid,
    commandRef: 'command.json', commandDigest: sha(commandBytes), shiftVersion: VERSION,
    createdAt: AT, startedAt: null, finishedAt: null, observedAt: AT, receiptRef,
    state: 'reserved', instance: {},
  };
  const writeRaw = value => fs.writeFileSync(path.join(root, 'current-run.json'), JSON.stringify(value) + '\n');
  writeRaw(raw);
  return { root, profile, settings, store, claimed, raw, driver, writeRaw, track, freshTask,
    untrack: value => handles.delete(value), now: () => now, nativeCalls,
    setSeedInspection: value => { seedInspection = value; },
    setSeedReservation: value => { seedReservation = value; },
  };
}

function argsFor(action, task, requestId, extra = {}) {
  const flags = { 'request-id': requestId, revision: String(task.revision),
    assignment: task.assignment.id, generation: String(task.assignmentGeneration), ...extra };
  return ['task', action, task.id, ...Object.entries(flags).flatMap(([key, value]) => ['--' + key, value])];
}
function runInput(known) {
  return { runId: known.runId, attemptId: known.attemptId, resourceId: known.resourceId,
    receiptRef: known.receiptRef, instance: clone(known.instance), shiftVersion: known.shiftVersion };
}
// Use the input captured before the native mutation and its original fences.
function originalDigest(f, operation, task, input) {
  return sha(canonicalJSON({ projectId: f.profile.projectId, operation, targetId: task.id,
    actor: { ...A, role: null }, expectedRevision: task.revision,
    assignmentId: task.assignment?.id ?? null, assignmentGeneration: task.assignmentGeneration, input }));
}
function snapshot(f) {
  return { task: f.store.getTask(f.claimed.id),
    events: f.store.events({ taskId: f.claimed.id, limit: 1000 }).items };
}
function observationFiles(f) {
  const directory = path.join(f.root, '.nomera-shift', 'details');
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(name => /^[0-9a-f-]{36}\.json$/.test(name)).flatMap(name => {
    const value = JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
    return value.schemaVersion === 1 && value.taskId === f.claimed.id && typeof value.receiptRef === 'string'
      ? [{ ref: 'details:' + name.slice(0, -5), value }] : [];
  });
}
function noTemporaryDetails(f) {
  const directory = path.join(f.root, '.nomera-shift', 'details');
  if (fs.existsSync(directory))
    assert.deepEqual(fs.readdirSync(directory).filter(name => name.endsWith('.tmp') || name.endsWith('.lock')), []);
}

async function call(f, args, { clock = budget(), closeFailure = false, forbidOpen = false } = {}) {
  const seen = { opens: 0, closes: 0, inspections: [], launches: [], mutations: [], outcomes: [],
    publications: [], recoveries: [], observations: [], commitments: [] };
  const callbacks = runtime => {
    assert.equal(runtime.operationContext, clock.operationContext, 'Producer receives the original M12 handle.');
    assert.equal(runtime.retainObservation, true, 'Only a fresh actual producer call requests capture.');
    assert.equal(typeof runtime.onRecovery, 'function');
    assert.equal(typeof runtime.onPublication, 'function');
    return { ...runtime,
      onRecovery(known, metadata = {}) {
        seen.recoveries.push({ known: clone(known), metadata: clone(metadata) });
        return runtime.onRecovery(known, metadata);
      },
      onPublication(publication, known, metadata = {}) {
        seen.publications.push({ publication: clone(publication), known: clone(known), metadata: clone(metadata) });
        return runtime.onPublication(publication, known, metadata);
      },
    };
  };
  const result = await runCLI([...args, '--project', f.root, '--agent-id', A.sessionUuid, '--agent', A.name], {
    cwd: f.root, env: {}, operationContext: clock.operationContext,
    async inspect(profile, task, runtime) {
      seen.inspections.push({ task: clone(task) });
      const value = await inspectRun(profile, task, callbacks(runtime));
      seen.inspections.at(-1).result = clone(value);
      return value;
    },
    async launch(runtime) {
      seen.launches.push({ task: clone(runtime.task) });
      const delegated = callbacks(runtime);
      assert.equal(typeof runtime.onObserved, 'function');
      assert.equal(typeof runtime.onCommitted, 'function');
      return launchTask({ ...delegated,
        onObserved(value, metadata = {}) {
          seen.observations.push({ value: clone(value), metadata: clone(metadata) });
          return runtime.onObserved(value, metadata);
        },
        onCommitted(value, metadata = {}) {
          seen.commitments.push({ value: clone(value), metadata: clone(metadata) });
          return runtime.onCommitted(value, metadata);
        },
      });
    },
    openStore(options) {
      seen.opens++;
      assert.equal(forbidOpen, false, 'Context admission precedes opening the native Store.');
      assert.equal(options.initialize, false);
      assert.equal(options.operationContext, clock.operationContext, 'Store keeps the same original context.');
      // Preserve the real CLI authorization and verification callbacks.
      const real = f.track(openStore({ ...options, now: f.now, leaseMs: 60000 }));
      const mutations = Object.fromEntries(['waitTask', 'resumeTask', 'authorizeLaunchTask'].map(method => [
        method, (id, input, receivedContext, mutationOptions) => {
          seen.mutations.push({ method, id, input: clone(input), context: clone(receivedContext),
            options: clone(mutationOptions) });
          const outcome = real[method](id, input, receivedContext, mutationOptions);
          seen.outcomes.push(clone(outcome));
          return outcome;
        },
      ]));
      return { ...real, ...mutations, close() {
        seen.closes++;
        real.close();
        f.untrack(real);
        if (closeFailure) throw new Error('Labelled caller boundary failure after the real SQLite close.');
      } };
    },
  });
  return { result, reply: frame(result), seen, clock };
}
function oneClose(value) {
  assert.equal(value.seen.opens, 1);
  assert.equal(value.seen.closes, 1);
}
function knownFacts(reply, known, requestId) {
  assert.equal(reply.requestId, requestId);
  assert.equal(reply.runId, known.runId);
  assert.equal(reply.runState, known.state);
  assert.equal(reply.observedAt, known.observedAt);
  assert.equal(reply.observationRef, known.observationRef);
  assert.match(reply.observationRef, DETAIL);
  assert.deepEqual(reply.receiptRef, Buffer.byteLength(JSON.stringify(known.receiptRef), 'utf8') > 256
    ? { detailRef: known.observationRef, jsonPointer: '/receiptRef' } : known.receiptRef);
}
async function pages(f, reference) {
  assert.match(reference, DETAIL);
  let offset = 0, total, text = '';
  for (let count = 0; count < 128; count++) {
    const result = await runCLI(['details', 'show', reference, '--project', f.root, '--offset', String(offset)], {
      cwd: f.root, env: {}, operationContext: budget().operationContext,
      openStore() { assert.fail('Public immutable detail pages need no Store connection.'); },
      inspect() { assert.fail('Reading a retained observation must not inspect again.'); },
      launch() { assert.fail('Reading a retained observation must not launch.'); },
    });
    const reply = frame(result);
    assert.equal(result.exitCode, 0, result.output);
    assert.equal(reply.kind, 'detail-page');
    assert.equal(reply.detail, reference);
    assert.equal(reply.offset, offset);
    if (total === undefined) total = reply.totalBytes;
    assert.equal(reply.totalBytes, total);
    text += reply.chunk;
    if (reply.nextOffset === null) {
      assert.equal(Buffer.byteLength(text, 'utf8'), total);
      return { text, value: JSON.parse(text) };
    }
    assert.ok(reply.nextOffset > offset);
    assert.equal(reply.nextOffset, offset + Buffer.byteLength(reply.chunk, 'utf8'));
    offset = reply.nextOffset;
  }
  assert.fail('Bounded fixture detail did not reach EOF.');
}
async function exactSnapshot(f, known) {
  const { observationRef, ...original } = known;
  const received = await pages(f, observationRef);
  assert.equal(received.text, JSON.stringify(original, null, 2) + '\n');
  assert.deepEqual(received.value, original);
  assert.equal(Object.hasOwn(received.value, 'observationRef'), false);
  return received;
}

// Observe the genuine phase, then move the original clock. No synthetic receipt,
// alternate publisher, replacement Store or injected arbitrary filesystem error.
async function withCutoff(f, clock, mode, invoke) {
  const originals = new Map(), descriptors = new Map(), late = [];
  const state = { temporaryClosed: 0, renamed: 0, finalFile: null };
  const belongs = operand => {
    if (typeof operand === 'number') operand = descriptors.get(operand);
    if (typeof operand !== 'string' && !Buffer.isBuffer(operand)) return false;
    const selected = path.resolve(String(operand));
    return selected === f.root || selected.startsWith(f.root + path.sep);
  };
  const detailTemporary = operand => typeof operand === 'string'
    && path.dirname(path.resolve(operand)) === path.join(f.root, '.nomera-shift', 'details') && operand.endsWith('.tmp');
  const observe = (name, args) => {
    if (clock.expired() && (belongs(args[0]) || (name === 'renameSync' && belongs(args[1]))))
      late.push({ name, path: String(args[0]) });
  };
  for (const name of ['openSync', 'closeSync', 'readSync', 'writeSync', 'readFileSync', 'writeFileSync',
    'realpathSync', 'lstatSync', 'statSync', 'fstatSync', 'mkdirSync', 'readdirSync', 'linkSync',
    'renameSync', 'unlinkSync', 'rmSync']) {
    const original = fs[name];
    originals.set(name, original);
    if (name === 'realpathSync') continue;
    fs[name] = function (...args) {
      observe(name, args);
      const descriptorPath = name === 'closeSync' ? descriptors.get(args[0]) : undefined;
      const result = Reflect.apply(original, this, args);
      if (name === 'openSync' && belongs(args[0])) descriptors.set(result, String(args[0]));
      if (name === 'closeSync') {
        descriptors.delete(args[0]);
        if (detailTemporary(descriptorPath)) {
          state.temporaryClosed++;
          if (mode === 'absent') clock.expire();
        }
      }
      if (name === 'renameSync' && detailTemporary(args[0])) {
        state.renamed++;
        state.finalFile = String(args[1]);
        if (mode === 'confirmed' || mode === 'unknown') {
          clock.expire();
          // The unknown branch makes the actual rename return uncertain to its
          // caller, using the real nominal context error after its actual effect.
          if (mode === 'unknown') requireExecutionBudget(clock.operationContext);
        }
      }
      return result;
    };
  }
  const realpath = fs.realpathSync.native;
  fs.realpathSync.native = function (...args) {
    observe('realpathSync.native', args);
    return Reflect.apply(realpath, this, args);
  };
  syncBuiltinESMExports();
  try { return { value: await invoke(), state, late, remainingDescriptors: descriptors.size }; }
  finally {
    fs.realpathSync.native = realpath;
    for (const [name, original] of originals) fs[name] = original;
    syncBuiltinESMExports();
  }
}

for (const action of ['start', 'wait', 'resume']) {
  test('CLI ' + action + ' rejects the already expired original context before project admission',
    { timeout: 30000 }, async t => {
      const f = await fixture(t), clock = budget(), before = snapshot(f);
      clock.expire();
      const extra = action === 'start' ? { command: 'command.json', attempt: 'capture-attempt' }
        : action === 'wait' ? { run: f.raw.runId, next: 'Inspect.' } : {};
      const observed = await withCutoff(f, clock, 'none',
        () => call(f, argsFor(action, f.claimed, 'expired-' + action, extra), { clock, forbidOpen: true }));
      assert.equal(observed.value.result.exitCode, 1);
      assert.equal(observed.value.reply.error.code, 'RUN_DEADLINE_EXCEEDED');
      assert.equal(observed.value.seen.opens, 0);
      assert.equal(observed.value.seen.closes, 0);
      assert.deepEqual(observed.value.seen.inspections, []);
      assert.deepEqual(observed.value.seen.launches, []);
      assert.deepEqual(observed.late, [], 'No project or publication phase starts after initial expiry.');
      assert.deepEqual(snapshot(f), before);
      assert.deepEqual(f.driver.calls, []);
      assert.deepEqual(f.nativeCalls, []);
    });
}

test('CLI start observes and captures an actual already admitted reservation with the same context',
  { timeout: 30000 }, async t => {
    const f = await fixture(t, { local: true }), requestId = '  start-retained-key-ø-😀  ';
    const returned = await reserveRun({ projectRoot: f.root, projectId: f.profile.projectId,
      taskId: f.claimed.id, attemptId: 'capture-attempt', resourceId: f.claimed.resource,
      taskRevision: f.claimed.revision, assignmentId: f.claimed.assignment.id,
      initiatingSessionId: A.sessionUuid, commandRef: 'command.json', shiftVersion: VERSION,
      operationContext: budget().operationContext });
    const { replayed, ...reservation } = returned;
    assert.equal(replayed, false);
    f.setSeedReservation(reservation);
    const admitted = f.store.authorizeLaunchTask(f.claimed.id, { reservation },
      context(f.claimed, requestId), { includeOutcome: true });
    assert.equal(admitted.replayed, false);
    const before = snapshot(f);
    const result = await call(f, argsFor('start', f.claimed, requestId,
      { command: 'command.json', attempt: 'capture-attempt' }));
    assert.equal(result.result.exitCode, 0, result.result.output);
    oneClose(result);
    assert.equal(result.seen.launches.length, 1);
    assert.deepEqual(result.seen.inspections, []);
    assert.deepEqual(result.seen.mutations, [], 'A real existing grant is observed, never re-admitted.');
    assert.equal(result.seen.commitments.length, 1);
    assert.deepEqual(result.seen.commitments[0], { value: admitted.result, metadata: { replayed: true } });
    assert.equal(result.seen.observations.length, 1);
    assert.equal(result.seen.publications.length, 1);
    assert.deepEqual(result.seen.recoveries, []);
    const known = result.seen.observations[0].value;
    assert.equal(known.state, 'reserved', 'launch keeps its raw observation shape');
    assert.equal(known.receiptRef, reservation.receiptRef);
    assert.equal(result.reply.observationOnly, true);
    knownFacts(result.reply, known, requestId);
    const captured = await pages(f, known.observationRef);
    assert.equal(captured.value.state, 'unknown');
    assert.equal(captured.value.runnerState, 'reserved');
    for (const key of ['projectId', 'taskId', 'runId', 'receiptRef', 'taskRevision', 'assignmentId',
      'initiatingSessionId', 'commandRef', 'commandDigest', 'shiftVersion', 'createdAt', 'observedAt'])
      assert.deepEqual(captured.value[key], known[key], key);
    assert.equal(Object.hasOwn(captured.value, 'observationRef'), false);
    assert.notEqual(result.reply.detail, known.observationRef, 'Whole-result and observation detail are different documents.');
    assert.deepEqual(snapshot(f), before);
    assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'operations', reservation.runId, 'launch-claim.json')), false);
    assert.equal(observationFiles(f).length, 1);
    assert.deepEqual(f.nativeCalls, []);
  });

test('CLI wait captures the complete opaque receipt, keeps raw native input and reconstructs it after live change',
  { timeout: 30000 }, async t => {
    const f = await fixture(t, { receiptRef: 'r'.repeat(2049) }), requestId = '  wait-retained-key-ø-😀  ';
    const args = argsFor('wait', f.claimed, requestId, { run: f.raw.runId, next: 'Inspect.' });
    const result = await call(f, args);
    assert.equal(result.result.exitCode, 0, result.result.output);
    oneClose(result);
    assert.equal(result.seen.inspections.length, 1);
    assert.equal(result.seen.publications.length, 1);
    assert.deepEqual(result.seen.recoveries, []);
    assert.equal(f.driver.calls.length, 1);
    assert.deepEqual(Object.keys(f.driver.calls[0]).sort(), ['projectRoot', 'receiptRef', 'runId'],
      'The external driver contract does not gain operationContext.');
    const known = result.seen.inspections[0].result;
    knownFacts(result.reply, known, requestId);
    assert.equal(Buffer.byteLength(known.receiptRef), 2049);
    assert.equal(result.seen.mutations.length, 1);
    assert.equal(result.seen.mutations[0].method, 'waitTask');
    assert.deepEqual(result.seen.mutations[0].input.inspection, known);
    assert.equal(result.seen.mutations[0].input.run.receiptRef, f.raw.receiptRef);
    const receipt = f.store.getRequest(requestId);
    const originalInput = clone(result.seen.mutations[0].input);
    assert.equal(receipt.digest, originalDigest(f, 'wait', f.claimed, originalInput));
    const committedTask = f.freshTask(receipt.result, f.claimed.id);
    assert.equal(committedTask.run.receiptRef, f.raw.receiptRef);
    assert.equal(committedTask.run.inspection.observationRef, known.observationRef);
    assert.equal(receipt.result.result.runId, known.runId);
    assert.equal(Object.hasOwn(result.reply, 'detail'), false, 'The short result fits without another whole-result publication.');
    const captured = await pages(f, known.observationRef);
    assert.equal(captured.value.receiptRef, f.raw.receiptRef, 'The actual immutable observation retains the raw opaque receipt.');
    f.writeRaw({ ...f.raw, runId: 'later-run', receiptRef: 'later-receipt', observedAt: LATER });
    const current = f.store.getTask(f.claimed.id);
    f.store.commentTask(current.id, { text: 'Later ordinary task revision.' }, context(current));
    await exactSnapshot(f, known);
    const beforeReplay = snapshot(f), captures = observationFiles(f);
    const replay = await call(f, args);
    assert.equal(replay.result.exitCode, 0, replay.result.output);
    oneClose(replay);
    assert.equal(replay.reply.replayed, true);
    knownFacts(replay.reply, known, requestId);
    assert.deepEqual(replay.seen.inspections, []);
    assert.deepEqual(replay.seen.publications, []);
    assert.deepEqual(replay.seen.recoveries, []);
    assert.equal(f.driver.calls.length, 1);
    assert.deepEqual(replay.seen.mutations, [], 'A matched short receipt needs no second mutation dispatch.');
    assert.deepEqual(replay.seen.outcomes, []);
    assert.equal(replay.reply.revision, receipt.result.revision);
    assert.equal(replay.reply.eventSeq, receipt.result.eventSeq);
    assert.deepEqual(replay.reply.result, receipt.result.result);
    assert.deepEqual(f.store.getRequest(requestId), receipt);
    assert.deepEqual(snapshot(f), beforeReplay);
    assert.deepEqual(observationFiles(f), captures);
    assert.deepEqual(f.nativeCalls, []);
  });

test('CLI resume uses the original context and actual native inspection, then replays without recapture',
  { timeout: 30000 }, async t => {
    const f = await fixture(t), requestId = '  resume-retained-key-ø-😀  ';
    const linked = f.freshTask(f.store.waitTask(f.claimed.id, { run: runInput(f.raw), nextAction: 'Inspect.' },
      context(f.claimed)), f.claimed.id);
    const running = { ...f.raw, state: 'running', startedAt: AT,
      instance: { runnerKind: 'fixture-file', runnerId: 'run-owner', startFingerprint: 'fixture-instance' } };
    f.writeRaw(running);
    const args = argsFor('resume', linked, requestId);
    const result = await call(f, args);
    assert.equal(result.result.exitCode, 0, result.result.output);
    oneClose(result);
    const known = result.seen.inspections[0].result;
    assert.equal(result.seen.inspections.length, 1);
    assert.equal(result.seen.publications.length, 1);
    knownFacts(result.reply, known, requestId);
    assert.equal(known.state, 'running');
    assert.equal(result.seen.mutations[0].method, 'resumeTask');
    assert.deepEqual(result.seen.mutations[0].input, { inspection: known });
    const receipt = f.store.getRequest(requestId);
    assert.equal(receipt.digest, originalDigest(f, 'resume', linked, { inspection: known }));
    f.writeRaw({ ...running, observedAt: LATER, state: 'failed', finishedAt: LATER, outcome: { exitCode: 9 } });
    await exactSnapshot(f, known);
    const before = snapshot(f), captures = observationFiles(f);
    const replay = await call(f, args);
    assert.equal(replay.result.exitCode, 0, replay.result.output);
    oneClose(replay);
    assert.equal(replay.reply.replayed, true);
    knownFacts(replay.reply, known, requestId);
    assert.deepEqual(replay.seen.inspections, []);
    assert.deepEqual(replay.seen.publications, []);
    assert.equal(f.driver.calls.length, 1);
    assert.deepEqual(replay.seen.mutations, []);
    assert.deepEqual(replay.seen.outcomes, []);
    assert.equal(replay.reply.revision, receipt.result.revision);
    assert.equal(replay.reply.eventSeq, receipt.result.eventSeq);
    assert.deepEqual(replay.reply.result, receipt.result.result);
    assert.deepEqual(f.store.getRequest(requestId), receipt);
    assert.deepEqual(snapshot(f), before);
    assert.deepEqual(observationFiles(f), captures);
    assert.deepEqual(f.nativeCalls, []);
  });

for (const action of ['wait', 'resume']) {
  test('CLI historical ' + action + ' preserves a real receipt predating observation capture',
    { timeout: 30000 }, async t => {
      const f = await fixture(t), requestId = 'historical-' + action;
      let originalTask = f.claimed, originalInput;
      if (action === 'wait') originalInput = { run: runInput(f.raw), nextAction: 'Inspect.' };
      else {
        originalTask = f.freshTask(f.store.waitTask(f.claimed.id, { run: runInput(f.raw), nextAction: 'Inspect.' },
          context(f.claimed)), f.claimed.id);
        const known = await inspectRun(f.profile, originalTask, { operationContext: budget().operationContext });
        assert.equal(Object.hasOwn(known, 'observationRef'), false);
        f.setSeedInspection(known);
        originalInput = { inspection: known };
      }
      const digest = originalDigest(f, action, originalTask, originalInput);
      const seeded = f.store[action + 'Task'](f.claimed.id, originalInput, context(originalTask, requestId),
        { includeOutcome: true });
      assert.equal(seeded.replayed, false);
      const receipt = f.store.getRequest(requestId), before = snapshot(f);
      assert.equal(receipt.digest, digest);
      assert.deepEqual(receipt.result, seeded.result);
      const inspectedBefore = f.driver.calls.length;
      f.writeRaw({ ...f.raw, runId: 'unrelated-new-run', receiptRef: 'unrelated-new-receipt', observedAt: LATER });
      const result = await call(f, argsFor(action, originalTask, requestId,
        action === 'wait' ? { run: f.raw.runId, next: 'Inspect.' } : {}));
      assert.equal(result.result.exitCode, 0, result.result.output);
      oneClose(result);
      assert.equal(result.reply.replayed, true);
      assert.equal(Object.hasOwn(result.reply, 'observationRef'), false);
      assert.deepEqual(result.seen.inspections, []);
      assert.deepEqual(result.seen.publications, []);
      assert.deepEqual(result.seen.recoveries, []);
      assert.equal(f.driver.calls.length, inspectedBefore);
      assert.deepEqual(result.seen.mutations, [], 'Exact historical evidence returns without dispatching another mutation.');
      assert.deepEqual(result.seen.outcomes, []);
      assert.equal(result.reply.revision, seeded.result.revision);
      assert.equal(result.reply.eventSeq, seeded.result.eventSeq);
      assert.deepEqual(result.reply.result, seeded.result.result);
      assert.deepEqual(f.store.getRequest(requestId), receipt);
      assert.deepEqual(snapshot(f), before);
      assert.deepEqual(observationFiles(f), []);
      assert.equal(Object.hasOwn(result.reply, 'detail'), false, 'The fitting short historical result needs no new publication.');
      assert.deepEqual(f.nativeCalls, []);
    });
}

test('CLI retains a confirmed snapshot when the original clock expires after rename and native close also fails',
  { timeout: 30000 }, async t => {
    const f = await fixture(t, { receiptRef: 'r'.repeat(2049) }), clock = budget(), before = snapshot(f);
    const observed = await withCutoff(f, clock, 'confirmed', () =>
      call(f, argsFor('wait', f.claimed, 'confirmed-expiry', { run: f.raw.runId, next: 'Inspect.' }),
        { clock, closeFailure: true }));
    const result = observed.value;
    assert.equal(result.result.exitCode, 1);
    assert.equal(result.reply.error.code, 'RUN_DEADLINE_EXCEEDED', 'The secondary close does not mask the actual primary.');
    assert.equal(result.reply.cleanupFailed, true, 'The actual secondary close failure remains visible.');
    oneClose(result);
    assert.deepEqual(result.seen.mutations, []);
    assert.equal(result.seen.recoveries.length, 1);
    assert.deepEqual(result.seen.publications, [], 'M05 checks the expired context before onPublication.');
    const recovered = result.seen.recoveries[0];
    knownFacts(result.reply, recovered.known, 'confirmed-expiry');
    assert.equal(recovered.metadata.publication.published, true);
    assert.equal(recovered.metadata.publication.warning.code, 'RUN_DEADLINE_EXCEEDED');
    assert.equal(observed.state.renamed, 1);
    assert.equal(observed.remainingDescriptors, 0);
    assert.deepEqual(observed.late.filter(item => !['closeSync', 'unlinkSync'].includes(item.name)), []);
    assert.equal(f.driver.calls.length, 1);
    assert.deepEqual(snapshot(f), before);
    assert.equal(observationFiles(f).length, 1);
    noTemporaryDetails(f);
    await exactSnapshot(f, recovered.known);
    assert.deepEqual(f.nativeCalls, []);
  });

test('CLI close recovery keeps the committed native coordinates and confirmed captured receipt',
  { timeout: 30000 }, async t => {
    const f = await fixture(t, { receiptRef: 'r'.repeat(2049) }), requestId = 'committed-close';
    const result = await call(f, argsFor('wait', f.claimed, requestId, { run: f.raw.runId, next: 'Inspect.' }),
      { closeFailure: true });
    assert.equal(result.result.exitCode, 1);
    assert.equal(result.reply.error.code, 'STORE_CLOSE_FAILED');
    oneClose(result);
    assert.equal(result.seen.mutations.length, 1);
    assert.equal(result.seen.publications.length, 1);
    const known = result.seen.inspections[0].result, receipt = f.store.getRequest(requestId);
    knownFacts(result.reply, known, requestId);
    assert.equal(result.reply.committed, true);
    assert.equal(result.reply.replayed, false);
    for (const [key, expected] of Object.entries({ taskId: receipt.result.target.id,
      revision: receipt.result.revision, eventSeq: receipt.result.eventSeq }))
      assert.equal(result.reply[key], expected, key);
    assert.equal(f.freshTask(receipt.result, f.claimed.id).run.inspection.observationRef, known.observationRef);
    await exactSnapshot(f, known);
    assert.equal(f.driver.calls.length, 1);
    assert.equal(observationFiles(f).length, 1);
    assert.deepEqual(f.nativeCalls, []);
  });

for (const mode of ['absent', 'unknown']) {
  test('CLI preserves actual publication effect=' + mode + ' without inventing a confirmed reference',
    { timeout: 30000 }, async t => {
      const f = await fixture(t), clock = budget(), before = snapshot(f), requestId = 'publication-' + mode;
      const observed = await withCutoff(f, clock, mode, () =>
        call(f, argsFor('wait', f.claimed, requestId, { run: f.raw.runId, next: 'Inspect.' }), { clock }));
      const result = observed.value;
      assert.equal(result.result.exitCode, 1);
      assert.equal(result.reply.error.code, 'RUN_DEADLINE_EXCEEDED');
      assert.equal(result.reply.error.details.effect, mode);
      assert.equal(result.reply.error.details.published, false);
      oneClose(result);
      assert.deepEqual(result.seen.mutations, []);
      assert.deepEqual(result.seen.publications, []);
      assert.equal(result.seen.recoveries.length, 1);
      const recovered = result.seen.recoveries[0];
      assert.equal(recovered.metadata.publication, null);
      assert.equal(Object.hasOwn(recovered.known, 'observationRef'), false);
      assert.equal(Object.hasOwn(result.reply, 'observationRef'), false);
      assert.equal(Object.hasOwn(result.reply, 'detail'), false);
      assert.equal(result.reply.receiptRef, f.raw.receiptRef);
      assert.equal(result.reply.runId, f.raw.runId);
      assert.equal(result.reply.observedAt, AT);
      assert.equal(observed.state.temporaryClosed, 1);
      assert.equal(observed.state.renamed, mode === 'unknown' ? 1 : 0);
      assert.equal(observed.remainingDescriptors, 0);
      assert.deepEqual(observed.late.filter(item => !['closeSync', 'unlinkSync'].includes(item.name)), []);
      assert.deepEqual(snapshot(f), before);
      const saved = observationFiles(f);
      assert.equal(saved.length, mode === 'unknown' ? 1 : 0,
        'A physically present uncertain file is not a confirmed public reference.');
      if (mode === 'unknown') assert.equal(saved[0].value.receiptRef, f.raw.receiptRef);
      noTemporaryDetails(f);
      assert.equal(f.driver.calls.length, 1);
      assert.deepEqual(f.nativeCalls, []);
    });
}

for (const mode of ['absent', 'unknown']) {
  test('CLI start keeps committed replay coordinates and actual publication effect=' + mode,
    { timeout: 30000 }, async t => {
      const f = await fixture(t, { local: true }), requestId = 'start-publication-' + mode;
      // Seed one actual M05 reservation and one native admission. The CLI must
      // observe this retained grant, never reserve/admit/spawn a replacement.
      const returned = await reserveRun({ projectRoot: f.root, projectId: f.profile.projectId,
        taskId: f.claimed.id, attemptId: 'capture-attempt', resourceId: f.claimed.resource,
        taskRevision: f.claimed.revision, assignmentId: f.claimed.assignment.id,
        initiatingSessionId: A.sessionUuid, commandRef: 'command.json', shiftVersion: VERSION,
        operationContext: budget().operationContext });
      const { replayed, ...reservation } = returned;
      assert.equal(replayed, false);
      f.setSeedReservation(reservation);
      const admitted = f.store.authorizeLaunchTask(f.claimed.id, { reservation },
        context(f.claimed, requestId), { includeOutcome: true });
      assert.equal(admitted.replayed, false);
      const before = snapshot(f), historical = f.store.getRequest(requestId), clock = budget();
      const observed = await withCutoff(f, clock, mode, () =>
        call(f, argsFor('start', f.claimed, requestId,
          { command: 'command.json', attempt: 'capture-attempt' }), { clock }));
      const result = observed.value;
      assert.equal(result.result.exitCode, 1);
      assert.equal(result.reply.error.code, 'RESULT_COMMITTED_OUTPUT_FAILED');
      assert.equal(result.reply.error.causeCode, 'RUN_DEADLINE_EXCEEDED');
      assert.equal(result.reply.error.details.effect, mode);
      assert.equal(result.reply.error.details.published, false);
      assert.equal(result.reply.committed, true);
      assert.equal(result.reply.replayed, true);
      assert.equal(result.reply.observationOnly, true);
      assert.equal(result.reply.requestId, requestId);
      for (const [key, expected] of Object.entries({ taskId: admitted.result.target.id,
        revision: admitted.result.revision, eventSeq: admitted.result.eventSeq }))
        assert.equal(result.reply[key], expected, key);
      oneClose(result);
      assert.equal(result.seen.launches.length, 1);
      assert.deepEqual(result.seen.inspections, []);
      assert.deepEqual(result.seen.mutations, [], 'The known grant is not re-admitted.');
      assert.deepEqual(result.seen.commitments, [{ value: admitted.result, metadata: { replayed: true } }]);
      assert.deepEqual(result.seen.observations, [], 'Capture failed before the final onObserved callback.');
      assert.deepEqual(result.seen.publications, []);
      assert.equal(result.seen.recoveries.length, 1);
      const recovered = result.seen.recoveries[0];
      assert.deepEqual(recovered.metadata, { observationOnly: true, publication: null });
      assert.equal(recovered.known.state, 'reserved', 'The launch recovery keeps the real raw observation.');
      assert.equal(recovered.known.runId, reservation.runId);
      assert.equal(recovered.known.receiptRef, reservation.receiptRef);
      assert.equal(Object.hasOwn(recovered.known, 'observationRef'), false);
      assert.equal(Object.hasOwn(result.reply, 'observationRef'), false);
      assert.equal(Object.hasOwn(result.reply, 'detail'), false);
      assert.equal(result.reply.runId, recovered.known.runId);
      assert.equal(result.reply.runState, recovered.known.state);
      assert.equal(result.reply.receiptRef, recovered.known.receiptRef);
      assert.equal(result.reply.observedAt, recovered.known.observedAt);
      assert.equal(observed.state.temporaryClosed, 1);
      assert.equal(observed.state.renamed, mode === 'unknown' ? 1 : 0);
      assert.equal(observed.remainingDescriptors, 0);
      assert.deepEqual(observed.late.filter(item => !['closeSync', 'unlinkSync'].includes(item.name)), []);
      assert.deepEqual(snapshot(f), before);
      assert.deepEqual(f.store.getRequest(requestId), historical);
      assert.equal(observationFiles(f).length, mode === 'unknown' ? 1 : 0);
      noTemporaryDetails(f);
      assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'operations', reservation.runId, 'launch-claim.json')), false);
      assert.equal(fs.existsSync(path.join(f.root, 'result.txt')), false);
      assert.deepEqual(f.driver.calls, [], 'The existing-start path uses actual local lifecycle inspection.');
      assert.deepEqual(f.nativeCalls, []);
    });
}

test('CLI start refuses an unrepresentable lifecycle reply before reservation or launch', async t => {
  const f = await fixture(t, { local: true, taskId: 't'.repeat(128), receiptRef: 'r'.repeat(254) });
  const linked = f.freshTask(f.store.waitTask(f.claimed.id, { run: runInput(f.raw), nextAction: 'Inspect.' },
    context(f.claimed)), f.claimed.id);
  const requestId = 'r' + '\u0000'.repeat(199), before = snapshot(f);
  const result = await call(f, argsFor('start', linked, requestId,
    { command: 'command.json', attempt: 'capture-attempt' }));
  assert.equal(result.result.exitCode, 1, result.result.output);
  assert.equal(result.reply.error.code, 'OUTPUT_ID_BUDGET_EXCEEDED');
  assert.equal(result.reply.requestId, requestId);
  oneClose(result);
  assert.deepEqual(result.seen.launches, []);
  assert.deepEqual(result.seen.inspections, []);
  assert.deepEqual(result.seen.mutations, []);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'operations')), false);
  assert.equal(f.store.getRequest(requestId), null);
  assert.deepEqual(snapshot(f), before);
  assert.deepEqual(observationFiles(f), []);
  assert.deepEqual(f.nativeCalls, []);
});

test('CLI resume refuses oversized selected receipt facts before inspection or mutation', async t => {
  const f = await fixture(t, { receiptRef: 'r'.repeat(800) });
  const linked = f.freshTask(f.store.waitTask(f.claimed.id, { run: runInput(f.raw), nextAction: 'Inspect.' },
    context(f.claimed)), f.claimed.id);
  const requestId = 'r' + '\u0000'.repeat(199), before = snapshot(f);
  const result = await call(f, argsFor('resume', linked, requestId));
  assert.equal(result.result.exitCode, 1, result.result.output);
  assert.equal(result.reply.error.code, 'OUTPUT_ID_BUDGET_EXCEEDED');
  assert.equal(result.reply.requestId, requestId);
  oneClose(result);
  assert.deepEqual(result.seen.inspections, []);
  assert.deepEqual(result.seen.mutations, []);
  assert.deepEqual(f.driver.calls, []);
  assert.equal(f.store.getRequest(requestId), null);
  assert.deepEqual(snapshot(f), before);
  assert.deepEqual(observationFiles(f), []);
  assert.deepEqual(f.nativeCalls, []);
});

test('CLI resume keeps the actual capture but refuses mutation when fresh observation facts exceed the commit reply', async t => {
  const f = await fixture(t, { taskId: 't'.repeat(128), receiptRef: 'r'.repeat(254) });
  const linked = f.freshTask(f.store.waitTask(f.claimed.id, { run: runInput(f.raw), nextAction: 'Inspect.' },
    context(f.claimed)), f.claimed.id);
  f.writeRaw({ ...f.raw, state: 'running', startedAt: AT,
    instance: { runnerKind: 'fixture-file', runnerId: 'run-owner', startFingerprint: 'fixture-instance' } });
  const requestId = 'r' + '\u0000'.repeat(199), before = snapshot(f);
  const result = await call(f, argsFor('resume', linked, requestId));
  assert.equal(result.result.exitCode, 1, result.result.output);
  assert.equal(result.reply.error.code, 'OUTPUT_ID_BUDGET_EXCEEDED');
  oneClose(result);
  assert.equal(result.seen.inspections.length, 1);
  assert.equal(result.seen.publications.length, 1);
  assert.deepEqual(result.seen.mutations, []);
  assert.equal(f.driver.calls.length, 1);
  const known = result.seen.inspections[0].result;
  knownFacts(result.reply, known, requestId);
  await exactSnapshot(f, known);
  assert.equal(f.store.getRequest(requestId), null);
  assert.deepEqual(snapshot(f), before);
  assert.equal(observationFiles(f).length, 1);
  assert.deepEqual(f.nativeCalls, []);
});
