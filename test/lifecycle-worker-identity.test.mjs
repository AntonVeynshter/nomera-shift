import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import path from 'node:path';
import vm from 'node:vm';

const SUPERVISOR_PID = 4100;
const CHILD_PID = 4101;
const ROOT = 'C:\\owned-worker-fixture';
const RUN = 'owned-worker-run';
const LAUNCH = 'owned-worker-launch';
const hash = value => createHash('sha256').update(value).digest('hex');
const transient = () => ({ status: 'unknown', reason: 'PROBE_TIMEOUT_OR_INTERRUPTED' });
function identity(pid, birth) {
  const fields = { platform: 'win32', machine: 'fixture-host', processId: pid,
    creationTime: birth, executable: 'C:\\fixture\\node.exe',
    commandLineSha256: hash('owned command ' + pid) };
  return { ...fields, startFingerprint: hash(JSON.stringify(fields)) };
}
const SELF = identity(SUPERVISOR_PID, '2026-12-11T12:00:00.0000000Z');
const OWNED = identity(CHILD_PID, '2026-12-11T12:00:01.0000000Z');
const REUSED = identity(CHILD_PID, '2026-12-11T12:00:02.0000000Z');
const running = value => ({ status: 'running', identity: value });

// Run the actual auto-executing worker, replacing only its external boundaries.
// The real execution-context module uses a controlled monotonic clock. Completion
// is the worker's terminal publication and descriptor cleanup, never a sleep.
async function worker({ platform = 'win32', probe, selfProbe, expectedUnconfirmed = false,
  executable = 'C:\\fixture\\node.exe', args = ['payload.mjs'], env = {},
  artifacts = ['artifact.txt'], finalization = null,
  closeFaults = [], diagnosticFailure = false } = {}) {
  let clock = 0, closed = false, fault;
  let resolveDone, rejectDone;
  const done = new Promise((resolve, reject) => { resolveDone = resolve; rejectDone = reject; });
  const child = new EventEmitter();
  Object.assign(child, { pid: CHILD_PID, exitCode: null, signalCode: null });
  const records = new Map(), publications = [], snapshots = [], probes = [], selfProbes = [], spawns = [], descriptors = new Map();
  const finalizationCalls = [], artifactReads = [];
  const closeAttempts = [], diagnosticWrites = [];
  let firstExitAt = null, firstExitClock = null;
  const phase = (kind, runtime = {}) => {
    if (!finalization || firstExitClock === null) return null;
    const api = execution(), operationContext = api.createExecutionContext(runtime);
    const row = { kind, at: clock, context: operationContext, remainingMs: operationContext.remainingMs() };
    finalizationCalls.push(row);
    api.requireExecutionBudget(operationContext);
    return operationContext;
  };
  const reservation = { schemaVersion: 1, projectId: 'owned-worker', taskId: 'task',
    runId: RUN, attemptId: 'attempt', launchId: LAUNCH, resourceId: 'cpu',
    initiatingSessionId: '1831a457-04ab-4540-86e1-7f8c3e66071d',
    commandRef: 'command.json', commandDigest: hash('command'),
    expectedArtifacts: [...artifacts], resultRef: artifacts[0] };
  const directory = path.win32.join(ROOT, '.nomera-shift', 'operations', RUN);
  const closeChild = () => {
    if (closed) return;
    closed = true;
    const signal = finalization?.signal ?? child.signalCode;
    const code = signal ? null : (finalization?.exitCode ?? child.exitCode ?? 0);
    child.exitCode = code;
    child.signalCode = signal;
    clock += finalization?.payloadMs ?? 0;
    firstExitClock ??= clock;
    firstExitAt ??= new Date(Date.UTC(2026, 11, 11, 12) + clock).toISOString();
    child.emit('exit', code, signal);
    const closeDelay = finalization?.closeDelayMs ?? 0;
    if (finalization?.duplicateExitAfterMs !== undefined) {
      clock += finalization.duplicateExitAfterMs;
      child.emit('exit', code, signal);
      clock += closeDelay - finalization.duplicateExitAfterMs;
    } else clock += closeDelay;
    child.emit('close', code, signal);
  };
  const loseOwnership = kind => {
    if (kind === 'exitCode') child.exitCode = 0;
    else if (kind === 'signalCode') child.signalCode = 'SIGTERM';
    else if (kind === 'exit') {
      child.exitCode = 0;
      child.emit('exit', 0, null);
    } else if (kind === 'error') {
      child.emit('error', new Error('Owned child exited while its identity was being queried'));
    } else if (kind === 'close') {
      closed = true;
      child.emit('close', 0, null);
    } else throw new Error('Unexpected ownership seam: ' + kind);
  };
  const files = {
    openSync(file, flags, mode) {
      assert.equal(flags, 'ax');
      assert.equal(mode, 0o600);
      assert.ok(['stdout.log', 'stderr.log'].includes(path.win32.basename(file)));
      const fd = 100 + descriptors.size;
      descriptors.set(fd, { file, closed: false });
      return fd;
    },
    closeSync(fd) {
      const row = descriptors.get(fd);
      assert.equal(row?.closed, false, 'Each acquired descriptor closes exactly once');
      closeAttempts.push({ fd, file: path.win32.basename(row.file),
        terminal: structuredClone(records.get('terminal.json') ?? null),
        runnerError: structuredClone(records.get('runner-error.json') ?? null) });
      // Simulate a late close failure: ownership has ended, so retrying the
      // descriptor could close a reused handle. Every acquired fd is attempted once.
      row.closed = true;
      if (descriptors.size === 2 && [...descriptors.values()].every(value => value.closed)) {
        queueMicrotask(resolveDone);
      }
      if (closeFaults.includes(path.win32.basename(row.file))) {
        throw Object.assign(new Error('owned log close failed'), { code: 'EIO' });
      }
    },
    writeSync(fd, text) {
      assert.equal(fd, 2, 'Cleanup diagnostics use only the existing stderr descriptor');
      diagnosticWrites.push(String(text));
      if (diagnosticFailure) throw Object.assign(new Error('closed diagnostic pipe'), { code: 'EPIPE' });
      diagnostics.push(String(text));
      return Buffer.byteLength(String(text));
    },
  };
  const internal = {
    projectRoot: selected => { assert.equal(selected, ROOT); return ROOT; },
    loadReservation: (selected, runId) => {
      assert.equal(selected, ROOT);
      assert.equal(runId, RUN);
      return { directory, reservation: structuredClone(reservation) };
    },
    readRecord: (selected, selectedDirectory, name) => {
      assert.equal(selected, ROOT);
      assert.equal(selectedDirectory, directory);
      assert.equal(name, 'launch-claim.json');
      return { ...reservation, grantId: 'grant' };
    },
    validateClaim: (_reservation, claim) => claim,
    publishOnce: (selectedDirectory, name, value, runtime = {}) => {
      assert.equal(selectedDirectory, directory);
      phase('publish:' + name, runtime);
      publications.push(name);
      if (records.has(name)) return false;
      records.set(name, structuredClone(value));
      if (name === 'running.json') queueMicrotask(closeChild);
      if (name === 'runner-error.json') queueMicrotask(closeChild);
      return true;
    },
    writeReceiptSnapshot: (selectedDirectory, value, runtime = {}) => {
      assert.equal(selectedDirectory, directory);
      phase('snapshot', runtime);
      snapshots.push(structuredClone(value));
    },
    readCommand: () => ({ command: { executable, args, artifacts: [...artifacts] }, cwd: ROOT }),
    verifyCommandInputs: () => [],
    verifyCommandResource: (_command, resource) => assert.equal(resource, 'cpu'),
    requireAbsentOutputs: () => {},
    hashArtifact: async (selected, ref, runtime = {}) => {
      assert.equal(selected, ROOT);
      const operationContext = phase('hash:' + ref, runtime);
      const measure = async () => {
        const index = artifactReads.length;
        artifactReads.push(ref);
        clock += finalization?.hashMs?.[index] ?? 0;
        return { ref, bytes: 1, sha256: hash('x') };
      };
      return operationContext ? execution().awaitExecutionPhase(measure, operationContext) : measure();
    },
    hash,
    now: () => new Date(Date.UTC(2026, 11, 11, 12) + clock).toISOString(),
  };
  const sourceRoot = new URL('../src/', import.meta.url);
  const modules = new Map();
  let exitCode;
  const diagnostics = [];
  const workerProcess = { platform, pid: SUPERVISOR_PID, env,
    argv: ['node', 'lifecycle-worker.mjs', '--project', ROOT, '--run-id', RUN, '--launch-id', LAUNCH],
    stderr: { write: text => {
      diagnostics.push(text);
      // A broken baseline can abandon the second close. Finish that fault
      // observation after its real outer catch, without a sleep or hidden timeout.
      if (closeFaults.length) queueMicrotask(resolveDone);
      else if (!expectedUnconfirmed) rejectDone(fault ?? new Error(text));
    } } };
  Object.defineProperty(workerProcess, 'exitCode', {
    get: () => exitCode,
    set: value => {
      exitCode = value;
      // A self refusal exits before descriptors or a payload exist.
      if (value === 2 && spawns.length === 0) resolveDone();
    },
  });
  const context = vm.createContext({ Buffer, queueMicrotask, process: workerProcess });
  const execution = () => modules.get(new URL('execution-context.mjs', sourceRoot).href).namespace;
  const identityAdapter = async (pid, runtime = {}) => {
    const api = execution();
    const operationContext = api.createExecutionContext(runtime);
    if (pid === SUPERVISOR_PID) {
      return api.awaitExecutionPhase(async () => {
        const row = { pid, context: operationContext, remainingMs: operationContext.remainingMs() };
        selfProbes.push(row);
        if (selfProbes.length > 8) {
          fault = new Error('More than eight probes of the executing supervisor');
          return { status: 'unknown', reason: 'PROBE_OUTPUT_LIMIT' };
        }
        return selfProbe ? selfProbe({ index: selfProbes.length - 1,
          advance: elapsed => { clock += elapsed; }, remainingMs: row.remainingMs }) : running(SELF);
      }, operationContext);
    }
    assert.equal(pid, CHILD_PID, 'Only the spawned child is queried');
    return api.awaitExecutionPhase(async () => {
      const row = { pid, context: operationContext, remainingMs: operationContext.remainingMs() };
      probes.push(row);
      // A broken implementation that resets its budget must finish as a clear
      // assertion failure rather than leave an infinite synthetic probe loop.
      if (probes.length > 8) {
        fault = new Error('More than eight probes of one owned child');
        return { status: 'unknown', reason: 'PROBE_OUTPUT_LIMIT' };
      }
      return probe({ index: probes.length - 1, child, loseOwnership,
        advance: elapsed => { clock += elapsed; }, remainingMs: row.remainingMs });
    }, operationContext);
  };
  const builtins = new Map([
    ['node:fs', { default: files }],
    ['node:path', { default: path.win32 }],
    ['node:child_process', { spawn: (executable, args, options) => {
      spawns.push({ executable, args: Array.from(args), options });
      queueMicrotask(() => child.emit('spawn'));
      return child;
    } }],
    ['node:perf_hooks', { performance: { now: () => clock } }],
    [new URL('process-identity.mjs', sourceRoot).href, { readProcessIdentity: identityAdapter }],
    [new URL('lifecycle-internal.mjs', sourceRoot).href, internal],
  ]);
  function resolve(specifier, referencing) {
    const id = specifier.startsWith('node:') ? specifier : new URL(specifier, referencing.identifier).href;
    if (modules.has(id)) return modules.get(id);
    let module;
    if (builtins.has(id)) {
      const exports = builtins.get(id);
      module = new vm.SyntheticModule(Object.keys(exports), function () {
        for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
      }, { context, identifier: id });
    } else {
      assert.ok(id.startsWith(sourceRoot.href), 'Load only the unchanged production source graph');
      module = new vm.SourceTextModule(readFileSync(new URL(id), 'utf8'), { context, identifier: id });
    }
    modules.set(id, module);
    return module;
  }
  const entry = new vm.SourceTextModule(
    "export { createExecutionContext } from './execution-context.mjs';\n" +
    "import './lifecycle-worker.mjs';\n",
    { context, identifier: new URL('worker-identity-test-entry.mjs', sourceRoot).href });
  await entry.link(resolve);
  await entry.evaluate();
  await done;
  if (fault) throw fault;
  return { records, publications, snapshots, probes, selfProbes, spawns, descriptors, diagnostics,
    closeAttempts, diagnosticWrites, exitCode, elapsedMs: clock,
    finalizationCalls, artifactReads, firstExitAt, firstExitClock };
}

test('Windows PowerShell payloads receive their own module environment with unchanged launch attribution', async t => {
  const env = Object.freeze({
    PSModulePath: 'C:\\Program Files\\PowerShell\\7\\Modules',
    psMODULEpath: 'C:\\portable\\powershell-7.7.1\\Modules',
    Path: 'C:\\retained-bin', CUSTOM_SETTING: 'retained', NOMERA_SHIFT_RUN_ID: 'parent-run',
  });
  const args = ['-NoProfile', '-NonInteractive', '-File', 'C:\\fixture\\payload.ps1'];
  for (const executable of [
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    'C:\\Windows\\SysWOW64\\WindowsPowerShell\\v1.0\\powershell.exe',
    'c:/windows/sysnative/windowspowershell/v1.0/PowerShell.EXE',
  ]) {
    await t.test(executable, async () => {
      const f = await worker({ executable, args, env, probe: () => running(OWNED) });
      assertCompleted(f);
      const call = f.spawns[0];
      assert.equal(call.executable, executable);
      assert.deepEqual(call.args, args);
      assert.equal(call.options.cwd, ROOT);
      assert.equal(call.options.windowsHide, true);
      assert.deepEqual(Array.from(call.options.stdio), ['ignore', 100, 101]);
      assert.notEqual(call.options.env, env);
      assert.deepEqual({ ...call.options.env }, {
        Path: 'C:\\retained-bin', CUSTOM_SETTING: 'retained',
        NOMERA_SHIFT_RUN_ID: RUN, NOMERA_SHIFT_ATTEMPT_ID: 'attempt', NOMERA_SHIFT_LAUNCH_ID: LAUNCH,
      });
      assert.equal(env.PSModulePath, 'C:\\Program Files\\PowerShell\\7\\Modules');
      assert.equal(env.psMODULEpath, 'C:\\portable\\powershell-7.7.1\\Modules');
      assert.equal(env.NOMERA_SHIFT_RUN_ID, 'parent-run');
    });
  }
});

test('other payload executables retain their inherited module paths and launch attribution', async t => {
  const env = Object.freeze({
    PSModulePath: 'C:\\project\\custom-modules', psmodulepath: 'C:\\other\\modules',
    CUSTOM_SETTING: 'retained',
  });
  for (const [platform, executable] of [
    ['win32', 'C:\\fixture\\node.exe'],
    ['win32', 'C:\\Program Files\\PowerShell\\7\\pwsh.exe'],
    ['win32', 'C:\\fixture\\powershell.exe'],
    ['linux', '/usr/bin/pwsh'],
    ['darwin', '/usr/local/bin/node'],
  ]) {
    await t.test(platform + ' ' + executable, async () => {
      const f = await worker({ platform, executable, env, probe: () => running(OWNED) });
      assertCompleted(f);
      assert.equal(f.spawns[0].executable, executable);
      assert.deepEqual(f.spawns[0].args, ['payload.mjs']);
      assert.deepEqual({ ...f.spawns[0].options.env }, {
        ...env, NOMERA_SHIFT_RUN_ID: RUN, NOMERA_SHIFT_ATTEMPT_ID: 'attempt', NOMERA_SHIFT_LAUNCH_ID: LAUNCH,
      });
    });
  }
});

function assertCompleted(f, { exitCode = 0, signal = null, state = 'succeeded' } = {}) {
  assert.equal(f.spawns.length, 1, 'There is exactly one payload spawn');
  assert.equal(f.spawns[0].options.shell, false);
  assert.deepEqual(f.publications.filter(name => name === 'running.json'), ['running.json'],
    'Identity is settled before the first immutable running publication');
  assert.deepEqual(f.publications.filter(name => name === 'terminal.json'), ['terminal.json']);
  const active = f.records.get('running.json'), terminal = f.records.get('terminal.json');
  assert.equal(active.runId, RUN);
  assert.equal(active.launchId, LAUNCH);
  assert.equal(terminal.state, state);
  assert.equal(terminal.outcome.exitCode, exitCode);
  assert.equal(terminal.outcome.signal, signal);
  assert.equal(terminal.child.processId, CHILD_PID);
  assert.deepEqual(terminal.child, active.child, 'Terminal retains the same child birth evidence');
  assert.deepEqual(terminal.instance, active.instance);
  assert.equal(f.records.has('runner-error.json'), false);
  assert.equal(f.descriptors.size, 2);
  assert.ok([...f.descriptors.values()].every(row => row.closed));
  return active.child;
}

test('Windows worker publishes recovered owned birth identity in its first running record', async () => {
  const f = await worker({ probe: ({ index, advance }) => {
    advance(index === 0 ? 5000 : 1);
    return index === 0 ? transient() : running(OWNED);
  } });
  const child = assertCompleted(f);
  assert.deepEqual(child.identity, OWNED);
  assert.equal(child.identityObservation, 'running');
  assert.equal(f.probes.length, 2);
  assert.equal(f.probes[0].context, f.probes[1].context, 'Retry retains the original context object');
  assert.deepEqual(f.probes.map(row => row.remainingMs), [30000, 25000]);
});

test('a repeated transient identity failure gets only one retry even with remaining budget', async () => {
  const f = await worker({ probe: ({ advance }) => { advance(5000); return transient(); } });
  const child = assertCompleted(f);
  assert.equal(child.identity, null);
  assert.equal(child.identityObservation, 'unknown');
  assert.deepEqual(f.probes.map(row => row.remainingMs), [30000, 25000]);
  assert.equal(f.probes[0].context, f.probes[1].context);
  assert.equal(f.elapsedMs, 10000);
});

test('retry expiry consumes the original 30 second budget without a third or fresh-budget probe', async () => {
  const f = await worker({ probe: ({ index, advance }) => {
    advance(index === 0 ? 5000 : 25000);
    return transient();
  } });
  assert.equal(assertCompleted(f).identity, null);
  assert.deepEqual(f.probes.map(row => row.remainingMs), [30000, 25000]);
  assert.equal(f.probes[0].context, f.probes[1].context);
  assert.equal(f.probes[1].context.remainingMs(), 0);
  assert.equal(f.elapsedMs, 30000);
});

test('expiry of the initial identity probe does not create a replacement budget', async () => {
  const f = await worker({ probe: ({ advance }) => { advance(30000); return transient(); } });
  assert.equal(assertCompleted(f).identity, null);
  assert.equal(f.probes.length, 1);
  assert.equal(f.probes[0].context.remainingMs(), 0);
  assert.equal(f.elapsedMs, 30000);
});

for (const seam of ['exit', 'error', 'close', 'exitCode', 'signalCode']) {
  for (const observation of ['transient', 'reused']) {
    test('Windows worker fences ' + seam + ' during a ' + observation + ' identity probe', async () => {
      const f = await worker({ probe: ({ index, advance, loseOwnership }) => {
        advance(1);
        if (index === 0) loseOwnership(seam);
        return observation === 'transient' && index === 0 ? transient() : running(REUSED);
      } });
      const expected = seam === 'error' ? { exitCode: null, state: 'failed' }
        : seam === 'signalCode' ? { exitCode: null, signal: 'SIGTERM', state: 'failed' } : {};
      const child = assertCompleted(f, expected);
      assert.equal(f.probes.length, 1, 'Never query a possibly reused PID after owned-child termination');
      assert.equal(child.identity, null, 'A result crossing the ownership boundary cannot attribute a later process');
      assert.notEqual(child.identityObservation, 'running');
    });
  }
}

for (const refused of [
  { status: 'unknown', reason: 'CIM_QUERY_FAILED_OR_INCOMPLETE' },
  { status: 'unknown', reason: 'CIM_RESPONSE_INVALID' },
  { status: 'absent', reason: 'PROCESS_NOT_FOUND' },
]) {
  test('Windows worker does not retry ' + refused.reason, async () => {
    const f = await worker({ probe: ({ index }) => index === 0 ? refused : running(REUSED) });
    const child = assertCompleted(f);
    assert.equal(f.probes.length, 1);
    assert.equal(child.identity, null);
    assert.equal(child.identityObservation, refused.status);
    assert.equal(child.identityReason, refused.reason);
  });
}

test('a valid first Windows identity keeps the existing single-probe behavior', async () => {
  const f = await worker({ probe: () => running(OWNED) });
  assert.deepEqual(assertCompleted(f).identity, OWNED);
  assert.equal(f.probes.length, 1);
});

for (const platform of ['linux', 'darwin']) {
  test(platform + ' keeps the existing single probe after a transient result', async () => {
    const f = await worker({ platform, probe: ({ index }) => index === 0 ? transient() : running(REUSED) });
    assert.equal(assertCompleted(f).identity, null);
    assert.equal(f.probes.length, 1);
  });
}

function assertNoPayloadAfterSelfRefusal(f, { unconfirmed = false } = {}) {
  assert.equal(f.exitCode, 2);
  assert.equal(f.spawns.length, 0, 'No payload exists before the supervisor identity is confirmed');
  assert.equal(f.probes.length, 0, 'No child identity is queried before spawn');
  assert.equal(f.descriptors.size, 0);
  assert.equal(f.snapshots.length, 0);
  assert.deepEqual(f.publications, unconfirmed ? ['runner-latch.json']
    : ['runner-latch.json', 'runner-error.json']);
  assert.deepEqual(f.diagnostics, unconfirmed ? ['NOMERA_SHIFT_SUPERVISOR_UNCONFIRMED\n'] : []);
  if (unconfirmed) return null;
  const failed = f.records.get('runner-error.json');
  assert.equal(failed.runId, RUN);
  assert.equal(failed.launchId, LAUNCH);
  assert.equal(failed.reason, 'SUPERVISOR_IDENTITY_UNAVAILABLE');
  return failed;
}

test('Windows supervisor recovers its transient self identity before the sole payload spawn', async () => {
  const f = await worker({ selfProbe: ({ index, advance }) => {
    advance(index === 0 ? 5000 : 1);
    return index === 0 ? transient() : running(SELF);
  }, probe: () => running(OWNED) });
  assert.deepEqual(assertCompleted(f).identity, OWNED);
  assert.deepEqual(f.records.get('runner-entry.json').supervisorIdentity, SELF);
  assert.deepEqual(f.selfProbes.map(row => row.remainingMs), [30000, 25000]);
  assert.equal(f.selfProbes[0].context, f.selfProbes[1].context);
  assert.equal(f.probes.length, 1);
  assert.deepEqual(f.diagnostics, []);
});

test('repeated transient self refusal preserves its normalized reason and never starts a payload', async () => {
  const f = await worker({ selfProbe: ({ advance }) => { advance(5000); return transient(); } });
  const failed = assertNoPayloadAfterSelfRefusal(f);
  assert.equal(failed.identityObservation, 'unknown');
  assert.equal(failed.identityReason, 'PROBE_TIMEOUT_OR_INTERRUPTED');
  assert.deepEqual(f.selfProbes.map(row => row.remainingMs), [30000, 25000]);
  assert.equal(f.selfProbes[0].context, f.selfProbes[1].context);
  assert.equal(f.elapsedMs, 10000);
});

for (const expiry of [
  { name: 'initial self probe', advances: [30000], result: transient },
  { name: 'self retry', advances: [5000, 25000], result: transient },
  { name: 'late complete self identity', advances: [30000], result: () => running(SELF) },
]) {
  test('Windows supervisor propagates budget expiry at ' + expiry.name + ' without payload or replacement budget', async () => {
    const f = await worker({ expectedUnconfirmed: true, selfProbe: ({ index, advance }) => {
      advance(expiry.advances[index] ?? 30000);
      return expiry.result();
    }, probe: () => running(OWNED) });
    assertNoPayloadAfterSelfRefusal(f, { unconfirmed: true });
    assert.equal(f.selfProbes.length, expiry.advances.length);
    assert.ok(f.selfProbes.every(row => row.context === f.selfProbes[0].context));
    assert.deepEqual(f.selfProbes.map(row => row.remainingMs),
      expiry.advances.length === 1 ? [30000] : [30000, 25000]);
    assert.equal(f.selfProbes.at(-1).context.remainingMs(), 0);
    assert.equal(f.elapsedMs, 30000);
  });
}

for (const refused of [
  ...['POWERSHELL_LOCATION_UNAVAILABLE', 'CIM_PROBE_DIAGNOSTIC', 'PROBE_OUTPUT_LIMIT',
    'POWERSHELL_UNAVAILABLE', 'CIM_PROBE_FAILED', 'IDENTITY_CHANGED_DURING_PROBE',
    'CIM_QUERY_FAILED_OR_INCOMPLETE', 'CIM_RESPONSE_INVALID', 'IDENTITY_FIELDS_UNAVAILABLE',
    'IDENTITY_PROBE_FAILED'].map(reason => ({ status: 'unknown', reason })),
  { status: 'absent', reason: 'PROCESS_NOT_FOUND' },
  { status: 'absent', reason: 'PROCESS_DISAPPEARED_DURING_PROBE' },
]) {
  test('Windows supervisor refuses ' + refused.reason + ' without a retry or payload', async () => {
    const f = await worker({ selfProbe: ({ index }) => index === 0 ? refused : running(SELF),
      probe: () => running(OWNED) });
    const failed = assertNoPayloadAfterSelfRefusal(f);
    assert.equal(f.selfProbes.length, 1);
    assert.equal(failed.identityObservation, refused.status);
    assert.equal(failed.identityReason, refused.reason);
  });
}

test('a valid initial Windows self identity still uses one probe before one payload', async () => {
  const f = await worker({ selfProbe: () => running(SELF), probe: () => running(OWNED) });
  assert.deepEqual(assertCompleted(f).identity, OWNED);
  assert.equal(f.selfProbes.length, 1);
  assert.deepEqual(f.records.get('runner-entry.json').supervisorIdentity, SELF);
});

for (const platform of ['linux', 'darwin']) {
  test(platform + ' preserves single self observation and refusal before payload', async () => {
    const f = await worker({ platform, selfProbe: transient, probe: () => running(OWNED) });
    const failed = assertNoPayloadAfterSelfRefusal(f);
    assert.equal(f.selfProbes.length, 1);
    assert.equal(failed.identityObservation, 'unknown');
    assert.equal(failed.identityReason, 'PROBE_TIMEOUT_OR_INTERRUPTED');
  });
}

function assertRetainedExit(f, { exitCode = 0, signal = null } = {}) {
  const active = f.records.get('running.json'), exited = f.records.get('payload-exit.json');
  assert.ok(exited, 'Actual exit is retained before output verification.');
  assert.equal(exited.state, 'unknown');
  assert.equal(exited.reason, 'PAYLOAD_EXITED_FINALIZATION_PENDING');
  assert.equal(exited.finishedAt, f.firstExitAt);
  assert.equal(exited.outcome.exitCode, exitCode);
  assert.equal(exited.outcome.signal, signal);
  assert.deepEqual(exited.outcome.artifacts, []);
  assert.equal(exited.outcome.verificationRef, null);
  assert.deepEqual(exited.child, active.child);
  assert.deepEqual(exited.instance, active.instance);
  for (const field of ['projectId', 'taskId', 'runId', 'attemptId', 'launchId', 'resourceId']) {
    assert.equal(exited[field], active[field], 'Exit retains original ' + field);
  }
  assert.equal(f.publications.filter(name => name === 'payload-exit.json').length, 1);
  assert.equal(f.spawns.length, 1);
  assert.ok([...f.descriptors.values()].every(row => row.closed));
  return exited;
}

test('payload lifetime is independent and finalization starts at exit rather than later close',
  { timeout: 5000 }, async () => {
    const f = await worker({ probe: () => running(OWNED),
      artifacts: ['artifact.txt', 'other.txt'],
      finalization: { payloadMs: 90000, closeDelayMs: 20000, hashMs: [1000, 2000] } });
    const hashes = f.finalizationCalls.filter(row => row.kind.startsWith('hash:'));
    assert.deepEqual(hashes.map(row => row.remainingMs), [10000, 9000]);
    const exited = assertRetainedExit(f);
    assertCompleted(f);
    const exitCall = f.finalizationCalls.find(row => row.kind === 'publish:payload-exit.json');
    assert.equal(exitCall.remainingMs, 30000);
    assert.equal(exitCall.at, f.firstExitClock);
    assert.ok(f.finalizationCalls.every(row => row.context === exitCall.context),
      'Exit recording, all hashes and terminal publication share one context.');
    assert.notEqual(exitCall.context, f.probes[0].context, 'Payload completion has its own supervisor budget.');
    assert.equal(f.records.get('terminal.json').finishedAt, exited.finishedAt);
    assert.equal(f.finalizationCalls.find(row => row.kind === 'publish:terminal.json').remainingMs, 7000);
    assert.deepEqual(f.artifactReads, ['artifact.txt', 'other.txt']);
  });

test('exhausting finalization on one artifact retains exit without another hash or terminal publication',
  { timeout: 5000 }, async () => {
    const f = await worker({ probe: () => running(OWNED), expectedUnconfirmed: true,
      artifacts: ['artifact.txt', 'other.txt'],
      finalization: { closeDelayMs: 20000, hashMs: [10000, 0] } });
    assert.deepEqual(f.artifactReads, ['artifact.txt'], 'An exhausted shared budget cannot start the second artifact.');
    assertRetainedExit(f);
    assert.equal(f.records.has('terminal.json'), false, 'Incomplete verification is not a terminal failure.');
    assert.equal(f.publications.includes('terminal.json'), false);
    assert.deepEqual(f.finalizationCalls.filter(row => row.at >= f.firstExitClock + 30000).map(row => row.kind), [],
      'Expiry permits owned cleanup, not new publication, snapshot or hash work.');
    assert.equal(f.probes.length, 1);
  });

for (const outcome of [{ exitCode: 0, signal: null }, { exitCode: null, signal: 'SIGTERM' }]) {
  test('duplicate exit and delayed close cannot refresh finalization for ' + (outcome.signal ?? 'exit zero'),
    { timeout: 5000 }, async () => {
      const f = await worker({ probe: () => running(OWNED), expectedUnconfirmed: true,
        finalization: { ...outcome, payloadMs: 90000, duplicateExitAfterMs: 29999, closeDelayMs: 30001 } });
      assert.deepEqual(f.artifactReads, [], 'Close after the first-exit deadline cannot begin output verification.');
      assertRetainedExit(f, outcome);
      assert.equal(f.records.has('terminal.json'), false);
      assert.equal(f.publications.includes('terminal.json'), false);
      assert.deepEqual(f.finalizationCalls.filter(row => row.at >= f.firstExitClock + 30000).map(row => row.kind), []);
      assert.equal(f.probes.length, 1);
    });
}

function assertOwnedLogCleanup(f) {
  assert.deepEqual(f.closeAttempts.map(row => row.file), ['stdout.log', 'stderr.log']);
  assert.equal(new Set(f.closeAttempts.map(row => row.fd)).size, 2);
  assert.ok([...f.descriptors.values()].every(row => row.closed));
  assert.equal(f.spawns.length, 1, 'Cleanup never starts or retries the payload');
}

function assertTerminalSurvivesCleanup(f, state, exitCode) {
  assertOwnedLogCleanup(f);
  const original = f.closeAttempts[0].terminal;
  assert.ok(original, 'The terminal was already published before cleanup began');
  assert.equal(original.state, state);
  assert.equal(original.outcome.exitCode, exitCode);
  assert.deepEqual(f.records.get('terminal.json'), original);
  assert.deepEqual(f.snapshots.at(-1), original);
  assert.equal(f.publications.filter(name => name === 'terminal.json').length, 1);
  assert.equal(f.records.has('runner-error.json'), false);
  assert.equal(f.exitCode, undefined, 'A secondary close failure cannot manufacture supervisor exit2');
}

test('owned log cleanup: stdout close failure preserves the committed terminal and closes stderr', async () => {
  const f = await worker({ probe: () => running(OWNED), closeFaults: ['stdout.log'] });
  assertTerminalSurvivesCleanup(f, 'succeeded', 0);
  assert.deepEqual(f.diagnostics, ['NOMERA_SHIFT_SUPERVISOR_STDOUT_CLEANUP_INCOMPLETE\n']);
  assert.deepEqual(f.diagnosticWrites, f.diagnostics);
});

test('owned log cleanup: both close failures and failed diagnostics still preserve the terminal', async () => {
  const f = await worker({ probe: () => running(OWNED),
    closeFaults: ['stdout.log', 'stderr.log'], diagnosticFailure: true });
  assertTerminalSurvivesCleanup(f, 'succeeded', 0);
  assert.deepEqual(f.diagnosticWrites, [
    'NOMERA_SHIFT_SUPERVISOR_STDOUT_CLEANUP_INCOMPLETE\n',
    'NOMERA_SHIFT_SUPERVISOR_STDERR_CLEANUP_INCOMPLETE\n',
  ]);
  assert.deepEqual(f.diagnostics, []);
});

test('owned log cleanup: a stderr close failure preserves the actual failed payload outcome', async () => {
  const f = await worker({ probe: ({ child }) => {
    child.exitCode = 7;
    return running(OWNED);
  }, closeFaults: ['stderr.log'] });
  assertTerminalSurvivesCleanup(f, 'failed', 7);
  assert.deepEqual(f.diagnostics, ['NOMERA_SHIFT_SUPERVISOR_STDERR_CLEANUP_INCOMPLETE\n']);
});

test('owned log cleanup: a primary capture failure remains unknown after both cleanup attempts', async () => {
  const f = await worker({ probe: () => {
    throw Object.assign(new Error('primary identity capture failed'), { code: 'PRIMARY_CAPTURE_FAILURE' });
  }, closeFaults: ['stdout.log'] });
  assertOwnedLogCleanup(f);
  assert.equal(f.exitCode, 2, 'The existing primary failure exit is retained');
  assert.equal(f.records.has('terminal.json'), false, 'Cleanup cannot manufacture a terminal for an unobserved payload');
  const original = f.closeAttempts[0].runnerError;
  assert.equal(original.reason, 'SUPERVISOR_EVIDENCE_FAILURE_AFTER_PAYLOAD_START');
  assert.deepEqual(f.records.get('runner-error.json'), original);
  assert.equal(f.publications.filter(name => name === 'runner-error.json').length, 1);
  assert.deepEqual(f.diagnostics, ['NOMERA_SHIFT_SUPERVISOR_STDOUT_CLEANUP_INCOMPLETE\n']);
});
