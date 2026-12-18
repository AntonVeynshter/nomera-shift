import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { createHash, randomUUID } from 'node:crypto';
import { ShiftError } from '../src/errors.mjs';
import { isExecutionControlError } from '../src/execution-context.mjs';
import { reserveRun, startRun, inspectRun, lookupAttempt } from '../src/lifecycle.mjs';
import { readCommand, publishOnce, runIdFor } from '../src/lifecycle-internal.mjs';
import { hashConfinedArtifact } from '../src/artifacts.mjs';

const samePath = (left, right) => typeof left === 'string' && path.resolve(left) === path.resolve(right);
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const ioError = (code, message) => Object.assign(new Error(message), { code });

function clock() {
  let remaining = 100;
  const operationContext = {
    remainingMs() {
      assert.equal(this, operationContext, 'the original supplied context remains the context port');
      return remaining;
    },
  };
  return { operationContext, expire() { remaining = 0; }, expired: () => remaining === 0 };
}

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(
    path.join(fs.realpathSync.native(os.tmpdir()), 'shift-lifecycle-context-')));
  const f = {
    root, spawnCalls: [],
    spawnImpl() { throw Error('This owned fixture never starts a real child process.'); },
  };
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const inputs = [['input-one.txt', 'one\n'], ['input-two.txt', 'two\n']];
  for (const [ref, bytes] of inputs) fs.writeFileSync(path.join(root, ref), bytes);
  const command = {
    schemaVersion: 1, executable: process.execPath, args: ['--eval', ''], cwd: '.',
    resourceId: 'fixture-resource', artifacts: ['result.txt'], resultRef: 'result.txt',
    inputs: inputs.map(([ref, bytes]) => ({ ref, sha256: sha256(bytes), bytes: Buffer.byteLength(bytes) })),
  };
  fs.writeFileSync(path.join(root, 'command.json'), JSON.stringify(command) + '\n');
  f.options = {
    projectRoot: root, projectId: 'lifecycle-context-fixture', taskId: 'task-fixture',
    attemptId: randomUUID(), resourceId: 'fixture-resource', taskRevision: 1,
    assignmentId: 'assignment-fixture', initiatingSessionId: randomUUID(),
    commandRef: 'command.json', shiftVersion: 'lifecycle-context-source-test',
  };
  f.profile = { root, resolvedArtifactRoots: [{ declared: root, real: root }] };
  t.mock.method(childProcess, 'spawn', (...args) => {
    f.spawnCalls.push(args);
    return f.spawnImpl(...args);
  });
  syncBuiltinESMExports();
  return f;
}

async function reservedFixture(t) {
  const f = fixture(t);
  f.reservation = await reserveRun(f.options);
  f.directory = path.dirname(path.resolve(f.root, f.reservation.receiptRef));
  return f;
}

const grantFor = reservation => ({
  ...reservation, authorized: true, reservationAttached: true, grantId: 'fixture-grant',
});
const claimFor = f => ({
  ...f.reservation, launchId: randomUUID(), grantId: 'fixture-grant', claimedAt: new Date().toISOString(),
});
const startOptions = (f, extra = {}) => ({
  projectRoot: f.root, runId: f.reservation.runId, receiptRef: f.reservation.receiptRef,
  authorizeStart: async reservation => grantFor(reservation), ...extra,
});

// Observe real filesystem calls only after fixture setup. stop() separates product
// work from the test's own assertions; cleanup is permitted after an expired phase.
function observeIO(t, hooks = {}) {
  const calls = [], descriptors = new Map();
  let active = true;
  const install = (object, name, method = name) => {
    const original = object[name].bind(object);
    t.mock.method(object, name, (...args) => {
      const first = args[0];
      const call = {
        method, args, file: typeof first === 'number' ? descriptors.get(first) : first,
        late: active && Boolean(hooks.isLate?.()),
      };
      if (active) {
        calls.push(call);
        hooks.before?.(call);
      }
      const value = original(...args);
      if (method === 'openSync') descriptors.set(value, first);
      if (method === 'closeSync') descriptors.delete(first);
      if (active) hooks.after?.(call, value);
      return value;
    });
  };
  for (const name of ['accessSync', 'lstatSync', 'statSync', 'openSync', 'fstatSync',
    'readSync', 'readFileSync', 'existsSync', 'readdirSync', 'mkdirSync', 'writeSync',
    'writeFileSync', 'fsyncSync', 'linkSync', 'renameSync', 'closeSync', 'unlinkSync']) {
    install(fs, name);
  }
  install(fs.realpathSync, 'native', 'realpathSync.native');
  return { calls, stop() { active = false; } };
}

async function outcome(invoke) {
  try { return { value: await invoke() }; }
  catch (error) { return { error }; }
}

function assertControl(observed, code = 'RUN_DEADLINE_EXCEEDED') {
  assert.ok(observed.error instanceof ShiftError, 'a nominal execution-control error is returned');
  assert.equal(isExecutionControlError(observed.error), true);
  assert.equal(observed.error.code, code);
}

function retainedOutcome(observed) {
  if (!observed.error) return observed.value;
  assert.equal(isExecutionControlError(observed.error), true);
  assert.ok(Object.hasOwn(observed.error, 'result'), 'retain the already known phase result');
  return observed.error.result;
}

function assertOnlyCleanupAfterBoundary(io) {
  assert.deepEqual(io.calls.filter(call => call.late &&
    !['closeSync', 'unlinkSync'].includes(call.method)).map(call => ({
    method: call.method, file: call.file,
  })), [], 'an exhausted phase starts no new filesystem observation or publication');
}

test('zero lifecycle budget prevents new I/O at public and internal entry points', async t => {
  const f = await reservedFixture(t), time = clock();
  time.expire();
  let grants = 0;
  const io = observeIO(t);
  const actions = [
    ['reserveRun', () => reserveRun({ ...f.options, attemptId: randomUUID(), operationContext: time.operationContext })],
    ['startRun', () => startRun(startOptions(f, {
      operationContext: time.operationContext,
      authorizeStart: async reservation => { grants++; return grantFor(reservation); },
    }))],
    ['inspectRun', () => inspectRun({ projectRoot: f.root, runId: f.reservation.runId,
      receiptRef: f.reservation.receiptRef, operationContext: time.operationContext })],
    ['lookupAttempt', () => lookupAttempt({ projectRoot: f.root, projectId: f.options.projectId,
      taskId: f.options.taskId, attemptId: f.options.attemptId, operationContext: time.operationContext })],
    ['readCommand', () => readCommand(f.root, 'command.json', undefined, { operationContext: time.operationContext })],
    ['hashConfinedArtifact', () => hashConfinedArtifact(f.profile, 'input-one.txt', { operationContext: time.operationContext })],
  ];
  const observed = [];
  for (const [name, invoke] of actions) observed.push({ name, result: await outcome(invoke) });
  io.stop();
  for (const row of observed) {
    t.diagnostic(row.name);
    assertControl(row.result);
  }
  assert.deepEqual(io.calls, [], 'fixture setup finished before the expired invocations');
  assert.equal(grants, 0);
  assert.equal(f.spawnCalls.length, 0);
});

test('command reads share the supplied budget and close once when their first read exhausts it', async t => {
  const f = fixture(t), time = clock(), target = path.join(f.root, 'command.json');
  let reads = 0;
  const io = observeIO(t, {
    isLate: time.expired,
    after(call, value) {
      if (call.method === 'readSync' && samePath(call.file, target) && value > 0) {
        reads++; time.expire();
      }
    },
  });
  const observed = await outcome(() => readCommand(f.root, 'command.json', undefined,
    { operationContext: time.operationContext }));
  io.stop();
  assertControl(observed);
  assert.equal(reads, 1);
  assert.equal(io.calls.filter(call => call.method === 'closeSync' && samePath(call.file, target)).length, 1);
  assertOnlyCleanupAfterBoundary(io);
});

test('reservation input hashing consumes the command budget before another input or publication', async t => {
  const f = fixture(t), time = clock(), target = path.join(f.root, 'input-one.txt');
  let inputReads = 0;
  const io = observeIO(t, {
    isLate: time.expired,
    after(call, value) {
      if (call.method === 'readSync' && samePath(call.file, target) && value > 0) {
        inputReads++; time.expire();
      }
    },
  });
  const observed = await outcome(() => reserveRun({ ...f.options, operationContext: time.operationContext }));
  io.stop();
  assertControl(observed);
  assert.ok(io.calls.some(call => call.method === 'readSync' && samePath(call.file, path.join(f.root, 'command.json'))));
  assert.equal(inputReads, 1);
  assert.equal(io.calls.filter(call => call.method === 'closeSync' && samePath(call.file, target)).length, 1);
  assertOnlyCleanupAfterBoundary(io);
  assert.equal(io.calls.some(call => call.method === 'openSync' && samePath(call.file, path.join(f.root, 'input-two.txt'))), false);
  assert.equal(io.calls.some(call => call.method === 'linkSync'), false);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'operations',
    runIdFor(f.options.projectId, f.options.attemptId), 'reservation.json')), false);
});

test('nominal controls escape concurrent-claim and inspection catches without new I/O', async t => {
  const cases = [
    ['concurrent claim', 'RUN_DEADLINE_EXCEEDED'],
    ['runner-entry.json', 'RUN_CONTEXT_INVALID'],
    ['terminal.json', 'RUN_DEADLINE_INVALID'],
    ['running.json', 'RUN_DEADLINE_EXCEEDED'],
  ];
  for (const [boundary, code] of cases) await t.test(boundary, async child => {
    const f = await reservedFixture(child), time = clock();
    const primary = new ShiftError(code, 'Owned nominal control at ' + boundary);
    const concurrent = boundary === 'concurrent claim';
    if (!concurrent) publishOnce(f.directory, 'launch-claim.json', claimFor(f));
    let triggered = false;
    const io = observeIO(child, {
      isLate: () => triggered,
      before(call) {
        if (!concurrent && call.method === 'lstatSync' &&
          samePath(call.file, path.join(f.directory, boundary))) {
          triggered = true; time.expire(); throw primary;
        }
      },
    });
    const observed = await outcome(() => concurrent
      ? startRun(startOptions(f, {
        operationContext: time.operationContext,
        authorizeStart: async () => {
          publishOnce(f.directory, 'launch-claim.json', claimFor(f),
            { operationContext: time.operationContext });
          triggered = true; time.expire(); throw primary;
        },
      }))
      : inspectRun({ projectRoot: f.root, runId: f.reservation.runId,
        operationContext: time.operationContext }));
    io.stop();
    assert.equal(triggered, true);
    assert.equal(observed.error, primary);
    assert.equal(isExecutionControlError(observed.error), true);
    assert.deepEqual(io.calls.filter(call => call.late), [],
      'a nominal control is not converted into an additional claim or receipt inspection');
    assert.equal(f.spawnCalls.length, 0);
  });
});

test('late reservation publication retains its known record without rereading or writing a cache', async t => {
  const f = fixture(t), time = clock();
  const runId = runIdFor(f.options.projectId, f.options.attemptId);
  const directory = path.join(f.root, '.nomera-shift', 'operations', runId);
  const target = path.join(directory, 'reservation.json');
  let links = 0;
  const io = observeIO(t, {
    isLate: time.expired,
    after(call) {
      if (call.method === 'linkSync' && samePath(call.args[1], target)) {
        links++; time.expire();
      }
    },
  });
  const observed = await outcome(() => reserveRun({ ...f.options, operationContext: time.operationContext }));
  io.stop();
  const known = retainedOutcome(observed);
  assert.equal(known?.runId, runId);
  assert.equal(known?.attemptId, f.options.attemptId);
  assert.equal(known?.state, 'reserved');
  if (observed.error) {
    assert.equal(observed.error.details.published, true);
    assert.equal(observed.error.details.publicationAttempted, true);
    assert.equal(observed.error.details.effect, 'published');
    assert.equal(observed.error.details.file, target);
  }
  assert.equal(links, 1);
  assertOnlyCleanupAfterBoundary(io);
  const saved = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.equal(saved.runId, runId);
  assert.equal(saved.commandDigest, known.commandDigest);
  assert.match(saved.recordDigest, /^[a-f0-9]{64}$/);
  assert.deepEqual(fs.readdirSync(directory), ['reservation.json']);
  assert.equal(f.spawnCalls.length, 0);
});

test('late confirmed authorization remains known and starts no claim or supervisor', async t => {
  const f = await reservedFixture(t), time = clock();
  let grants = 0, grant;
  const io = observeIO(t, { isLate: time.expired });
  const observed = await outcome(() => startRun(startOptions(f, {
    operationContext: time.operationContext,
    authorizeStart: async reservation => {
      grants++; grant = grantFor(reservation); time.expire();
      await Promise.resolve();
      return grant;
    },
  })));
  io.stop();
  const known = retainedOutcome(observed);
  assert.equal(grants, 1);
  assert.equal(known?.runId, f.reservation.runId);
  assert.equal(known?.grantId, grant.grantId);
  assert.deepEqual(io.calls.filter(call => call.late), [],
    'a completed authorization is retained without a new latch, diagnostic or process probe');
  assert.equal(fs.existsSync(path.join(f.directory, 'launch-claim.json')), false);
  assert.equal(f.spawnCalls.length, 0);
});

test('late confirmed spawn retains one permanent claim without fresh diagnostic or process work', async t => {
  const f = await reservedFixture(t), time = clock();
  let unrefs = 0;
  f.spawnImpl = () => {
    const child = new EventEmitter();
    child.unref = () => { unrefs++; };
    queueMicrotask(() => { time.expire(); child.emit('spawn'); });
    return child;
  };
  const io = observeIO(t, { isLate: time.expired });
  const observed = await outcome(() => startRun(startOptions(f, { operationContext: time.operationContext })));
  io.stop();
  const known = retainedOutcome(observed);
  assert.equal(known?.runId, f.reservation.runId);
  assert.ok(['reserved', 'starting', 'unknown'].includes(known?.state),
    'a spawn ACK alone does not invent a running or terminal payload receipt');
  assert.equal(f.spawnCalls.length, 1);
  assert.equal(unrefs, 1);
  assert.equal(io.calls.filter(call => call.method === 'linkSync' &&
    samePath(call.args[1], path.join(f.directory, 'launch-claim.json'))).length, 1);
  assert.equal(io.calls.filter(call => call.method === 'closeSync' &&
    samePath(call.file, path.join(f.directory, 'supervisor.log'))).length, 1);
  assertOnlyCleanupAfterBoundary(io);
  assert.equal(fs.existsSync(path.join(f.directory, 'launch-error.json')), false);
  const claimBytes = fs.readFileSync(path.join(f.directory, 'launch-claim.json'));
  let replayGrants = 0;
  const replay = await startRun(startOptions(f, {
    operationContext: clock().operationContext,
    authorizeStart() { replayGrants++; throw Error('An existing claim cannot authorize again.'); },
  }));
  assert.equal(replay.runId, f.reservation.runId);
  assert.equal(replayGrants, 0);
  assert.equal(f.spawnCalls.length, 1);
  assert.deepEqual(fs.readFileSync(path.join(f.directory, 'launch-claim.json')), claimBytes);
});

test('command and input descriptors close once without replacing a primary read failure', async t => {
  for (const kind of ['command', 'input']) await t.test(kind, async child => {
    const f = fixture(child), time = clock();
    const target = path.join(f.root, kind === 'command' ? 'command.json' : 'input-one.txt');
    const primary = ioError('EIO', 'Owned primary read failure');
    const secondary = ioError('EACCES', 'Owned close report after actual close');
    let descriptor, closes = 0;
    const io = observeIO(child, {
      isLate: time.expired,
      before(call) {
        if (call.method === 'readSync' && samePath(call.file, target)) {
          time.expire(); throw primary;
        }
      },
      after(call, value) {
        if (call.method === 'openSync' && samePath(call.file, target)) descriptor = value;
        if (call.method === 'closeSync' && samePath(call.file, target)) {
          closes++; throw secondary;
        }
      },
    });
    const observed = await outcome(() => kind === 'command'
      ? readCommand(f.root, 'command.json', undefined, { operationContext: time.operationContext })
      : hashConfinedArtifact(f.profile, 'input-one.txt', { operationContext: time.operationContext }));
    io.stop();
    assert.equal(observed.error, primary);
    assert.equal(typeof descriptor, 'number');
    assert.equal(closes, 1);
    assertOnlyCleanupAfterBoundary(io);
    assert.throws(() => fs.fstatSync(descriptor), { code: 'EBADF' });
  });
});
