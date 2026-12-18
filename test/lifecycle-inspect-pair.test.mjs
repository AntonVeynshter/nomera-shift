import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { setImmediate as nextTurn } from 'node:timers/promises';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = 'C:\\owned-inspect-pair';
const SUPERVISOR_PID = 4200;
const CHILD_PID = 4201;
const BIRTH = '2026-12-11T12:00:00.0000000Z';
const LATER_BIRTH = '2026-12-11T12:00:01.0000000Z';
const digest = value => createHash('sha256').update(value).digest('hex');
const plain = value => JSON.parse(JSON.stringify(value));

function identity(processId, creationTime = BIRTH) {
  const value = { platform: 'win32', machine: 'fixture-host', processId,
    creationTime, executable: 'C:\\fixture\\node.exe',
    commandLineSha256: digest('in-memory command ' + processId) };
  const canonical = ['shift-process-identity-v1', value.platform, value.machine,
    value.processId, value.creationTime, value.executable, value.commandLineSha256, null];
  return { ...value, startFingerprint: digest(JSON.stringify(canonical)) };
}
const SUPERVISOR = identity(SUPERVISOR_PID);
const CHILD = identity(CHILD_PID);
const runningReply = value => ({ status: 'running', identity: value });
const rawReply = value => ({ stdout: JSON.stringify(value), stderr: '' });

function deferred() {
  let resolve, reject, settled = false;
  const promise = new Promise((accept, refuse) => { resolve = accept; reject = refuse; });
  return { promise,
    resolve(value) { if (!settled) { settled = true; resolve(value); } },
    reject(error) { if (!settled) { settled = true; reject(error); } } };
}

// The unmodified lifecycle, evidence validation, execution-context and identity
// sources run in one VM realm. Only filesystem/OS boundaries are synthetic.
// No real PID is queried, no executable is invoked, and no evidence file is written.
async function subject({ expireOnFirstProbe = false, initialRunning = true } = {}) {
  const sourceRoot = new URL('../src/', import.meta.url);
  const modules = new Map(), records = new Map();
  const boundaryCalls = [], identityCalls = [], fileReads = [], forbiddenCalls = [];
  const gates = new Map([[SUPERVISOR_PID, deferred()], [CHILD_PID, deferred()]]);
  let api, operationContext, directory, clock = 0;
  const forbidden = name => (..._args) => {
    forbiddenCalls.push(name);
    throw new Error('Forbidden OS boundary: ' + name);
  };
  const requireOriginalContext = runtime => {
    assert.equal(runtime.operationContext, operationContext, 'The original caller context is retained');
    api.requireExecutionBudget(runtime.operationContext);
  };
  const fs = new Proxy({
    statSync(file) {
      assert.ok(file === ROOT || file === directory, 'Only the in-memory evidence directories are read');
      return { isDirectory: () => true };
    },
  }, { get: (target, key) => Object.hasOwn(target, key) ? target[key] : forbidden('fs.' + String(key)) });
  const paths = {
    noSymlinkPath(root, file, _options, runtime) {
      requireOriginalContext(runtime);
      assert.equal(root, ROOT);
      assert.ok(file === ROOT || file === directory);
      return [];
    },
    readJsonFile(file, options, runtime) {
      requireOriginalContext(runtime);
      assert.equal(options.root, ROOT);
      assert.equal(options.maxBytes, 128 * 1024);
      assert.equal(path.win32.dirname(file), directory);
      const name = path.win32.basename(file);
      fileReads.push({ name, context: runtime.operationContext,
        settledIdentities: identityCalls.filter(row => row.settled).length });
      if (!records.has(name)) throw Object.assign(new Error('In-memory evidence absent'), { code: 'ENOENT' });
      return structuredClone(records.get(name));
    },
    checkPathIdentities: forbidden('checkPathIdentities'),
    ensurePrivateDirectory: forbidden('ensurePrivateDirectory'),
  };
  const execFile = forbidden('unpromisified execFile');
  execFile[promisify.custom] = async (executable, args, options) => {
    assert.equal(executable, 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    const match = /ProcessId = (\d+)/.exec(args.at(-1));
    assert.ok(match, 'The actual Windows identity script carries its validated PID');
    const pid = Number(match[1]);
    assert.ok(gates.has(pid));
    assert.equal(boundaryCalls.some(row => row.pid === pid), false, 'Each recorded identity is probed once');
    assert.equal(options.timeout, 50);
    assert.equal(options.maxBuffer, 65536);
    assert.equal(options.windowsHide, true);
    assert.equal(options.shell, false);
    const row = { pid, settled: false };
    boundaryCalls.push(row);
    if (expireOnFirstProbe && boundaryCalls.length === 1) clock = 50;
    try { return await gates.get(pid).promise; }
    finally { row.settled = true; }
  };
  const context = vm.createContext({ Buffer, TextDecoder, TextEncoder, structuredClone,
    process: { platform: 'win32', env: { SystemRoot: 'C:\\Windows' } } });
  const builtins = new Map([
    ['node:fs', { default: fs }],
    ['node:fs/promises', { default: new Proxy({}, { get: (_target, key) => forbidden('fs/promises.' + String(key)) }) }],
    ['node:path', { default: { ...path.win32, win32: path.win32, posix: path.posix } }],
    ['node:os', { default: { hostname: () => 'fixture-host', endianness: () => 'LE' } }],
    ['node:crypto', { createHash, randomUUID: forbidden('randomUUID') }],
    ['node:child_process', { execFile, spawn: forbidden('spawn') }],
    ['node:util', { promisify }],
    ['node:url', { fileURLToPath }],
    ['node:perf_hooks', { performance: { now: forbidden('new default execution clock') } }],
    [new URL('paths.mjs', sourceRoot).href, paths],
    [new URL('artifacts.mjs', sourceRoot).href, { hashConfinedArtifact: forbidden('hashConfinedArtifact') }],
  ]);
  function synthetic(id, exports) {
    return new vm.SyntheticModule(Object.keys(exports), function () {
      for (const [name, value] of Object.entries(exports)) this.setExport(name, value);
    }, { context, identifier: id });
  }
  function resolve(specifier, referencing) {
    const id = specifier.startsWith('node:') ? specifier : new URL(specifier, referencing.identifier).href;
    if (modules.has(id)) return modules.get(id);
    let module;
    if (builtins.has(id)) module = synthetic(id, builtins.get(id));
    else {
      assert.ok(id.startsWith(sourceRoot.href), 'Only the current production source graph is loaded');
      module = new vm.SourceTextModule(readFileSync(new URL(id), 'utf8'), { context, identifier: id });
    }
    modules.set(id, module);
    return module;
  }
  const prelude = new vm.SourceTextModule(
    "export { readProcessIdentity, identityMatches } from './process-identity.mjs';\n" +
    "export { createExecutionContext, requireExecutionBudget, isExecutionControlError } from './execution-context.mjs';\n" +
    "export { sealed, runIdFor, digestObject } from './lifecycle-internal.mjs';\n" +
    "export { ShiftError } from './errors.mjs';\n",
    { context, identifier: new URL('inspect-pair-prelude.mjs', sourceRoot).href });
  await prelude.link(resolve);
  await prelude.evaluate();
  api = prelude.namespace;
  operationContext = api.createExecutionContext({ deadlineMs: 50 }, { now: () => clock });

  // This observer delegates to the real identity reader, preserving its nominal
  // error object and inner late-result refusal. It does not manufacture results.
  const identityId = new URL('process-identity.mjs', sourceRoot).href;
  modules.set(identityId, synthetic(identityId, {
    identityMatches: api.identityMatches,
    async readProcessIdentity(pid, runtime) {
      assert.equal(runtime.operationContext, operationContext);
      const row = { pid, runtime, context: runtime.operationContext, settled: false };
      identityCalls.push(row);
      try { row.value = await api.readProcessIdentity(pid, runtime); return row.value; }
      catch (error) { row.error = error; throw error; }
      finally { row.settled = true; }
    },
  }));
  const entryModule = new vm.SourceTextModule("export { inspectRun } from './lifecycle.mjs';\n",
    { context, identifier: new URL('inspect-pair-test-entry.mjs', sourceRoot).href });
  await entryModule.link(resolve);
  await entryModule.evaluate();

  const runId = api.runIdFor('inspect-pair', 'attempt');
  directory = path.win32.join(ROOT, '.nomera-shift', 'operations', runId);
  const base = '.nomera-shift/operations/' + runId;
  const reservation = {
    schemaVersion: 1, projectId: 'inspect-pair', taskId: 'task', runId, attemptId: 'attempt',
    resourceId: 'cpu', taskRevision: 1, assignmentId: 'assignment',
    initiatingSessionId: 'ba8de60f-af06-460a-b811-1832dd80875f',
    commandRef: 'command.json', commandDigest: digest('command'), requestDigest: digest('request'),
    shiftVersion: 'inspect-pair-fixture', state: 'reserved', createdAt: BIRTH,
    startedAt: null, finishedAt: null, observedAt: BIRTH, instance: {},
    receiptRef: base + '/reservation.json', snapshotRef: base + '/receipt.json',
    logRef: base + '/stdout.log', stderrRef: base + '/stderr.log',
    detailsRef: base + '/reservation.json', resultRef: 'artifact.txt',
    expectedArtifacts: ['artifact.txt'], outcome: null,
  };
  const claim = { ...reservation, launchId: '11111111-2222-4333-8444-555555555555', claimedAt: BIRTH };
  const entry = { ...claim, state: 'starting', supervisorIdentity: SUPERVISOR,
    instance: { runnerKind: 'node', runnerId: 'fixture-worker', processId: SUPERVISOR_PID,
      startFingerprint: SUPERVISOR.startFingerprint } };
  const running = { ...entry, state: 'running', startedAt: BIRTH,
    child: { processId: CHILD_PID, identity: CHILD }, detailsRef: base + '/running.json' };
  const terminal = { ...running, state: 'succeeded', finishedAt: LATER_BIRTH,
    detailsRef: base + '/terminal.json',
    outcome: { exitCode: 0, resultRef: 'artifact.txt',
      artifacts: [{ ref: 'artifact.txt', bytes: 1, sha256: digest('x') }] } };
  for (const [name, value] of [['reservation.json', reservation], ['launch-claim.json', claim],
    ['runner-entry.json', entry], ['running.json', running]]) records.set(name, api.sealed(value));
  if (!initialRunning) records.delete('running.json');
  assert.equal(api.identityMatches(SUPERVISOR, SUPERVISOR), true);
  assert.equal(api.identityMatches(CHILD, CHILD), true);
  const options = { projectRoot: ROOT, runId, receiptRef: reservation.receiptRef, operationContext };
  return {
    api, operationContext, identityCalls, boundaryCalls, fileReads, forbiddenCalls, entry, running, terminal,
    setClock(value) { clock = value; },
    publishTerminal() { records.set('terminal.json', api.sealed(terminal)); },
    publishRunning(value = running) { records.set('running.json', api.sealed(value)); },
    release(pid, value = runningReply(pid === SUPERVISOR_PID ? SUPERVISOR : CHILD)) {
      gates.get(pid).resolve(rawReply(value));
    },
    reject(pid, error) { gates.get(pid).reject(error); },
    start() {
      let outcome;
      const done = entryModule.namespace.inspectRun(options).then(
        value => { outcome = { status: 'fulfilled', value }; },
        error => { outcome = { status: 'rejected', error }; });
      return { done, get outcome() { return outcome; } };
    },
  };
}

function assertRecord(actual, expected) {
  assert.equal(Object.hasOwn(actual, 'processObservation'), false,
    'Confirmed running, starting and terminal observations carry no refusal diagnostic');
  for (const [field, value] of Object.entries(expected)) {
    if (field !== 'observedAt') assert.deepEqual(plain(actual[field]), plain(value), field);
  }
  assert.equal(Number.isFinite(Date.parse(actual.observedAt)), true);
}
function assertPairStarted(f) {
  assert.deepEqual(f.boundaryCalls.map(row => row.pid), [SUPERVISOR_PID, CHILD_PID],
    'Both native boundaries start before either deferred observation settles');
  assert.deepEqual(f.identityCalls.map(row => row.pid), [SUPERVISOR_PID, CHILD_PID]);
  assert.equal(f.identityCalls[0].runtime, f.identityCalls[1].runtime);
  for (const row of f.identityCalls) assert.equal(row.context, f.operationContext);
  assert.equal(f.boundaryCalls.every(row => !row.settled), true);
}
async function withInspection(run, options) {
  const f = await subject(options);
  const pending = f.start();
  try { await run(f, pending); }
  finally {
    f.release(SUPERVISOR_PID);
    f.release(CHILD_PID);
    await pending.done;
    assert.deepEqual(f.forbiddenCalls, [], 'Inspection performs no write, spawn, artifact hash or fresh-clock I/O');
    for (const row of f.fileReads) assert.equal(row.context, f.operationContext);
  }
}

test('inspectRun starts both recorded identities together and drains them under one context', async () => {
  await withInspection(async (f, pending) => {
    assertPairStarted(f);
    f.release(SUPERVISOR_PID);
    await nextTurn();
    assert.equal(pending.outcome, undefined, 'One fulfilled identity cannot return before the other');
    assert.equal(f.identityCalls[0].settled, true);
    assert.equal(f.identityCalls[1].settled, false);
    assert.equal(f.fileReads.filter(row => row.name === 'terminal.json').length, 1);
    f.release(CHILD_PID);
    await pending.done;
    assert.equal(pending.outcome.status, 'fulfilled');
    assertRecord(pending.outcome.value, f.running);
    assert.deepEqual(f.fileReads.filter(row => row.name === 'terminal.json').map(row => row.settledIdentities), [0, 2]);
  });
});

test('inspectRun drains a pending child before propagating the exact supervisor rejection', async () => {
  await withInspection(async (f, pending) => {
    assertPairStarted(f);
    const original = new f.api.ShiftError('RUN_CONTEXT_INVALID', 'Supervisor context failure');
    f.reject(SUPERVISOR_PID, original);
    await nextTurn();
    assert.equal(f.identityCalls[0].error, original);
    assert.equal(pending.outcome, undefined, 'A rejected supervisor does not abandon the child probe');
    assert.equal(f.identityCalls[1].settled, false);
    f.release(CHILD_PID);
    await pending.done;
    assert.equal(pending.outcome.status, 'rejected');
    assert.equal(pending.outcome.error, original);
    assert.deepEqual(plain(original.result), f.running);
    assert.equal(f.fileReads.filter(row => row.name === 'terminal.json').length, 1);
  });
});

test('inspectRun retains supervisor-first rejection precedence after both probes drain', async () => {
  await withInspection(async (f, pending) => {
    assertPairStarted(f);
    const childError = new f.api.ShiftError('RUN_DEADLINE_EXCEEDED', 'Child rejected first');
    const supervisorError = new f.api.ShiftError('RUN_CONTEXT_INVALID', 'Supervisor rejected second');
    f.reject(CHILD_PID, childError);
    await nextTurn();
    assert.equal(f.identityCalls[1].error, childError);
    assert.equal(pending.outcome, undefined);
    f.reject(SUPERVISOR_PID, supervisorError);
    await pending.done;
    assert.equal(pending.outcome.status, 'rejected');
    assert.equal(pending.outcome.error, supervisorError);
    assert.deepEqual(plain(supervisorError.result), f.running);
    assert.equal(f.identityCalls.every(row => row.settled), true);
  });
});

test('inspectRun retains the exact child control error after a successful supervisor observation', async () => {
  await withInspection(async (f, pending) => {
    assertPairStarted(f);
    const original = new f.api.ShiftError('RUN_CONTEXT_INVALID', 'Child context failure');
    f.release(SUPERVISOR_PID);
    f.reject(CHILD_PID, original);
    await pending.done;
    assert.equal(pending.outcome.status, 'rejected');
    assert.equal(pending.outcome.error, original);
    assert.equal(f.identityCalls[1].error, original);
    assert.deepEqual(plain(original.result), f.running);
    assert.equal(f.fileReads.filter(row => row.name === 'terminal.json').length, 1);
  });
});

test('inspectRun gives a validated terminal priority after both nonconfirming probes drain', async () => {
  await withInspection(async (f, pending) => {
    assertPairStarted(f);
    f.publishTerminal();
    f.release(SUPERVISOR_PID, { status: 'unknown', reason: 'CIM_QUERY_FAILED_OR_INCOMPLETE' });
    await nextTurn();
    assert.equal(pending.outcome, undefined, 'Even an available terminal is not read while one probe is outstanding');
    assert.equal(f.fileReads.filter(row => row.name === 'terminal.json').length, 1);
    f.release(CHILD_PID, runningReply(identity(CHILD_PID, LATER_BIRTH)));
    await pending.done;
    assert.equal(pending.outcome.status, 'fulfilled');
    assertRecord(pending.outcome.value, f.terminal);
    assert.equal(pending.outcome.value.outcome.exitCode, 0);
    assert.deepEqual(f.fileReads.filter(row => row.name === 'terminal.json').map(row => row.settledIdentities), [0, 2]);
  });
});

test('inspectRun does not admit late running values or begin a terminal read after deadline expiry', async () => {
  await withInspection(async (f, pending) => {
    assertPairStarted(f);
    const readsBefore = f.fileReads.length;
    f.setClock(50);
    f.publishTerminal();
    f.release(SUPERVISOR_PID);
    await nextTurn();
    assert.equal(pending.outcome, undefined, 'The late supervisor rejection still drains the child');
    f.release(CHILD_PID);
    await pending.done;
    const error = pending.outcome.error;
    assert.equal(pending.outcome.status, 'rejected');
    assert.equal(error, f.identityCalls[0].error, 'The actual reader error is preserved');
    assert.equal(f.api.isExecutionControlError(error), true);
    assert.equal(error.code, 'RUN_DEADLINE_EXCEEDED');
    assert.equal(error.result.status, 'running', 'The real inner phase produced but refused a late identity');
    assert.equal(f.api.identityMatches(error.result.identity, SUPERVISOR), true);
    assert.deepEqual(plain(error.lastConfirmed), f.running);
    assert.equal(f.identityCalls[1].error.code, 'RUN_DEADLINE_EXCEEDED');
    assert.equal(f.fileReads.length, readsBefore, 'No later evidence phase starts after expiry');
    assert.equal(f.boundaryCalls.length, 2);
  });
});

test('inspectRun preserves invalid-clock errors and known running evidence after both probes drain', async () => {
  await withInspection(async (f, pending) => {
    assertPairStarted(f);
    const readsBefore = f.fileReads.length;
    f.setClock(Number.NaN);
    f.release(SUPERVISOR_PID);
    f.release(CHILD_PID);
    await pending.done;
    const error = pending.outcome.error;
    assert.equal(pending.outcome.status, 'rejected');
    assert.equal(error, f.identityCalls[0].error);
    assert.equal(f.api.isExecutionControlError(error), true);
    assert.equal(error.code, 'RUN_CONTEXT_INVALID');
    assert.equal(error.result.status, 'running');
    assert.deepEqual(plain(error.lastConfirmed), f.running);
    assert.equal(f.identityCalls.every(row => row.settled), true);
    assert.equal(f.fileReads.length, readsBefore);
  });
});

test('inspectRun drains an already-started probe when the second phase cannot enter its expired context', async () => {
  await withInspection(async (f, pending) => {
    assert.deepEqual(f.boundaryCalls.map(row => row.pid), [SUPERVISOR_PID]);
    assert.deepEqual(f.identityCalls.map(row => row.pid), [SUPERVISOR_PID]);
    const readsBefore = f.fileReads.length;
    await nextTurn();
    assert.equal(pending.outcome, undefined, 'Second-phase admission refusal must not abandon the first probe');
    f.release(SUPERVISOR_PID);
    await pending.done;
    assert.equal(pending.outcome.status, 'rejected');
    assert.equal(pending.outcome.error, f.identityCalls[0].error);
    assert.equal(pending.outcome.error.code, 'RUN_DEADLINE_EXCEEDED');
    assert.deepEqual(plain(pending.outcome.error.lastConfirmed), f.running);
    assert.equal(f.boundaryCalls.length, 1, 'No child OS phase starts after the original budget expires');
    assert.equal(f.fileReads.length, readsBefore);
  }, { expireOnFirstProbe: true });
});

for (const scenario of [
  { name: 'supervisor birth mismatch', pid: SUPERVISOR_PID, value: runningReply(identity(SUPERVISOR_PID, LATER_BIRTH)),
    reason: 'SUPERVISOR_IDENTITY_UNCONFIRMED',
    observation: { target: 'supervisor', status: 'running', reason: null, identityMatches: false } },
  { name: 'payload birth mismatch', pid: CHILD_PID, value: runningReply(identity(CHILD_PID, LATER_BIRTH)),
    reason: 'PAYLOAD_IDENTITY_UNCONFIRMED_AWAIT_TERMINAL' },
  { name: 'supervisor unknown', pid: SUPERVISOR_PID, value: { status: 'unknown', reason: 'CIM_QUERY_FAILED_OR_INCOMPLETE' },
    reason: 'SUPERVISOR_IDENTITY_UNCONFIRMED',
    observation: { target: 'supervisor', status: 'unknown', reason: 'CIM_QUERY_FAILED_OR_INCOMPLETE', identityMatches: null } },
  { name: 'supervisor interrupted probe', pid: SUPERVISOR_PID,
    error: Object.assign(new Error('The original probe was interrupted'), { killed: true }),
    reason: 'SUPERVISOR_IDENTITY_UNCONFIRMED',
    observation: { target: 'supervisor', status: 'unknown', reason: 'PROBE_TIMEOUT_OR_INTERRUPTED', identityMatches: null } },
  { name: 'payload unknown', pid: CHILD_PID, value: { status: 'unknown', reason: 'CIM_QUERY_FAILED_OR_INCOMPLETE' },
    reason: 'PAYLOAD_IDENTITY_UNCONFIRMED_AWAIT_TERMINAL' },
  { name: 'supervisor absent', pid: SUPERVISOR_PID, value: { status: 'absent', reason: 'PROCESS_NOT_FOUND' },
    reason: 'SUPERVISOR_ABSENT_NO_TERMINAL',
    observation: { target: 'supervisor', status: 'absent', reason: 'PROCESS_NOT_FOUND', identityMatches: null } },
  { name: 'payload absent', pid: CHILD_PID, value: { status: 'absent', reason: 'PROCESS_NOT_FOUND' },
    reason: 'PAYLOAD_IDENTITY_UNCONFIRMED_AWAIT_TERMINAL' },
]) {
  test('inspectRun does not report running for ' + scenario.name, async () => {
    await withInspection(async (f, pending) => {
      assertPairStarted(f);
      for (const pid of [SUPERVISOR_PID, CHILD_PID]) {
        if (pid === scenario.pid && scenario.error) f.reject(pid, scenario.error);
        else f.release(pid, pid === scenario.pid ? scenario.value : runningReply(pid === SUPERVISOR_PID ? SUPERVISOR : CHILD));
      }
      await pending.done;
      assert.equal(pending.outcome.status, 'fulfilled');
      const result = pending.outcome.value;
      assert.equal(result.state, 'unknown');
      assert.equal(result.reason, scenario.reason);
      if (scenario.observation) assert.deepEqual(plain(result.processObservation), scenario.observation);
      else assert.equal(Object.hasOwn(result, 'processObservation'), false);
      assert.deepEqual(plain(result.lastConfirmed), f.running);
      assert.equal(result.runId, f.running.runId);
      assert.equal(result.receiptRef, f.running.receiptRef);
      assert.equal(f.identityCalls.every(row => row.settled), true);
      assert.deepEqual(f.fileReads.filter(row => row.name === 'terminal.json').map(row => row.settledIdentities), [0, 2]);
    });
  });
}

function assertSupervisorStartedWithoutRunning(f) {
  assert.deepEqual(f.boundaryCalls.map(row => row.pid), [SUPERVISOR_PID]);
  assert.deepEqual(f.identityCalls.map(row => row.pid), [SUPERVISOR_PID]);
  assert.equal(f.identityCalls[0].context, f.operationContext);
  assert.equal(f.identityCalls[0].settled, false);
  assert.deepEqual(f.fileReads.filter(row => row.name === 'running.json').map(row => row.settledIdentities), [0]);
}

test('inspectRun refreshes a running phase published during the original supervisor probe', async () => {
  await withInspection(async (f, pending) => {
    assertSupervisorStartedWithoutRunning(f);
    f.publishRunning();
    f.release(SUPERVISOR_PID);
    await nextTurn();
    assert.deepEqual(f.boundaryCalls.map(row => row.pid), [SUPERVISOR_PID, CHILD_PID]);
    assert.equal(f.identityCalls[0].settled, true);
    assert.equal(f.identityCalls[1].settled, false);
    assert.equal(f.identityCalls[1].runtime, f.identityCalls[0].runtime);
    assert.equal(pending.outcome, undefined, 'Refreshed evidence still requires the actual recorded child identity');
    assert.deepEqual(f.fileReads.filter(row => row.name === 'running.json').map(row => row.settledIdentities), [0, 1]);
    assert.deepEqual(f.fileReads.filter(row => row.name === 'terminal.json').map(row => row.settledIdentities), [0, 1]);
    f.release(CHILD_PID);
    await pending.done;
    assert.equal(pending.outcome.status, 'fulfilled');
    assertRecord(pending.outcome.value, f.running);
    assert.deepEqual(f.identityCalls.map(row => row.pid), [SUPERVISOR_PID, CHILD_PID], 'The original supervisor is not probed twice');
    assert.deepEqual(f.fileReads.filter(row => row.name === 'terminal.json').map(row => row.settledIdentities), [0, 1, 2]);
  }, { initialRunning: false });
});

test('inspectRun gives a terminal published during the supervisor probe priority over refreshed running evidence', async () => {
  await withInspection(async (f, pending) => {
    assertSupervisorStartedWithoutRunning(f);
    f.publishRunning({ ...f.running, launchId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' });
    f.publishTerminal();
    f.release(SUPERVISOR_PID);
    await pending.done;
    assert.equal(pending.outcome.status, 'fulfilled');
    assertRecord(pending.outcome.value, f.terminal);
    assert.equal(pending.outcome.value.outcome.exitCode, 0);
    assert.deepEqual(f.boundaryCalls.map(row => row.pid), [SUPERVISOR_PID]);
    assert.deepEqual(f.fileReads.filter(row => row.name === 'running.json').map(row => row.settledIdentities), [0],
      'A valid terminal wins before even reading the malformed later running phase');
    assert.deepEqual(f.fileReads.filter(row => row.name === 'terminal.json').map(row => row.settledIdentities), [0, 1]);
  }, { initialRunning: false });
});

test('inspectRun retains starting when both initial and refreshed running records are absent', async () => {
  await withInspection(async (f, pending) => {
    assertSupervisorStartedWithoutRunning(f);
    f.release(SUPERVISOR_PID);
    await pending.done;
    assert.equal(pending.outcome.status, 'fulfilled');
    assertRecord(pending.outcome.value, f.entry);
    assert.equal(pending.outcome.value.state, 'starting');
    assert.equal(pending.outcome.value.reason, 'PAYLOAD_START_NOT_YET_CONFIRMED');
    assert.deepEqual(f.boundaryCalls.map(row => row.pid), [SUPERVISOR_PID]);
    assert.deepEqual(f.fileReads.filter(row => row.name === 'running.json').map(row => row.settledIdentities), [0, 1]);
    assert.deepEqual(f.fileReads.filter(row => row.name === 'terminal.json').map(row => row.settledIdentities), [0, 1]);
  }, { initialRunning: false });
});

test('inspectRun keeps a refreshed running phase without a recorded child identity unknown', async () => {
  await withInspection(async (f, pending) => {
    assertSupervisorStartedWithoutRunning(f);
    const unconfirmed = { ...f.running, child: { processId: CHILD_PID, identity: null } };
    f.publishRunning(unconfirmed);
    f.release(SUPERVISOR_PID);
    await pending.done;
    assert.equal(pending.outcome.status, 'fulfilled');
    const result = pending.outcome.value;
    assert.equal(result.state, 'unknown');
    assert.equal(result.reason, 'PAYLOAD_IDENTITY_UNCONFIRMED_AWAIT_TERMINAL');
    assert.deepEqual(plain(result.lastConfirmed), unconfirmed);
    assert.equal(result.runId, f.running.runId);
    assert.equal(result.receiptRef, f.running.receiptRef);
    assert.deepEqual(f.boundaryCalls.map(row => row.pid), [SUPERVISOR_PID], 'A PID alone never authorizes a child observation');
    assert.deepEqual(f.fileReads.filter(row => row.name === 'terminal.json').map(row => row.settledIdentities), [0, 1, 1]);
  }, { initialRunning: false });
});

for (const scenario of [
  { name: 'different launch attribution',
    change: value => ({ ...value, launchId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' }) },
  { name: 'different supervisor birth',
    change: value => ({ ...value, supervisorIdentity: identity(SUPERVISOR_PID, LATER_BIRTH),
      instance: { ...value.instance, startFingerprint: identity(SUPERVISOR_PID, LATER_BIRTH).startFingerprint } }) },
]) {
  test('inspectRun refuses refreshed running evidence with ' + scenario.name, async () => {
    await withInspection(async (f, pending) => {
      assertSupervisorStartedWithoutRunning(f);
      f.publishRunning(scenario.change(f.running));
      f.release(SUPERVISOR_PID);
      await pending.done;
      assert.equal(pending.outcome.status, 'fulfilled');
      const result = pending.outcome.value;
      assert.equal(result.state, 'unknown');
      assert.equal(result.reason, 'PAYLOAD_EVIDENCE_UNREADABLE');
      assert.deepEqual(plain(result.lastConfirmed), f.entry);
      assert.equal(result.runId, f.entry.runId);
      assert.equal(result.receiptRef, f.entry.receiptRef);
      assert.deepEqual(f.boundaryCalls.map(row => row.pid), [SUPERVISOR_PID]);
      assert.deepEqual(f.fileReads.filter(row => row.name === 'running.json').map(row => row.settledIdentities), [0, 1]);
    }, { initialRunning: false });
  });
}

test('inspectRun preserves the original expired budget before any late phase refresh', async () => {
  await withInspection(async (f, pending) => {
    assertSupervisorStartedWithoutRunning(f);
    const readsBefore = f.fileReads.length;
    f.publishRunning();
    f.setClock(50);
    f.release(SUPERVISOR_PID);
    await pending.done;
    assert.equal(pending.outcome.status, 'rejected');
    const error = pending.outcome.error;
    assert.equal(error, f.identityCalls[0].error);
    assert.equal(f.api.isExecutionControlError(error), true);
    assert.equal(error.code, 'RUN_DEADLINE_EXCEEDED');
    assert.equal(error.result.status, 'running');
    assert.equal(f.api.identityMatches(error.result.identity, SUPERVISOR), true);
    assert.deepEqual(plain(error.lastConfirmed), f.entry);
    assert.equal(f.fileReads.length, readsBefore, 'No terminal/running read receives a replacement budget');
    assert.deepEqual(f.boundaryCalls.map(row => row.pid), [SUPERVISOR_PID]);
  }, { initialRunning: false });
});

test('inspectRun preserves an exact nominal supervisor error and original entry before refresh', async () => {
  await withInspection(async (f, pending) => {
    assertSupervisorStartedWithoutRunning(f);
    const readsBefore = f.fileReads.length;
    const original = new f.api.ShiftError('RUN_CONTEXT_INVALID', 'Original supervisor context refused');
    f.publishRunning();
    f.reject(SUPERVISOR_PID, original);
    await pending.done;
    assert.equal(pending.outcome.status, 'rejected');
    assert.equal(pending.outcome.error, original);
    assert.equal(f.identityCalls[0].error, original);
    assert.deepEqual(plain(original.result), f.entry);
    assert.equal(f.fileReads.length, readsBefore);
    assert.deepEqual(f.boundaryCalls.map(row => row.pid), [SUPERVISOR_PID]);
  }, { initialRunning: false });
});

test('inspectRun cannot replace a mismatched supervisor identity with a newly published running phase', async () => {
  await withInspection(async (f, pending) => {
    assertSupervisorStartedWithoutRunning(f);
    f.publishRunning();
    f.release(SUPERVISOR_PID, runningReply(identity(SUPERVISOR_PID, LATER_BIRTH)));
    await pending.done;
    assert.equal(pending.outcome.status, 'fulfilled');
    const result = pending.outcome.value;
    assert.equal(result.state, 'unknown');
    assert.equal(result.reason, 'SUPERVISOR_IDENTITY_UNCONFIRMED');
    assert.deepEqual(plain(result.processObservation),
      { target: 'supervisor', status: 'running', reason: null, identityMatches: false });
    assert.deepEqual(plain(result.lastConfirmed), f.entry);
    assert.deepEqual(f.boundaryCalls.map(row => row.pid), [SUPERVISOR_PID]);
    assert.deepEqual(f.fileReads.filter(row => row.name === 'running.json').map(row => row.settledIdentities), [0]);
  }, { initialRunning: false });
});

test('inspectRun retains terminal priority after the child probe for a refreshed running phase', async () => {
  await withInspection(async (f, pending) => {
    assertSupervisorStartedWithoutRunning(f);
    f.publishRunning();
    f.release(SUPERVISOR_PID);
    await nextTurn();
    assert.deepEqual(f.boundaryCalls.map(row => row.pid), [SUPERVISOR_PID, CHILD_PID]);
    assert.equal(pending.outcome, undefined);
    f.publishTerminal();
    f.release(CHILD_PID, { status: 'unknown', reason: 'CIM_QUERY_FAILED_OR_INCOMPLETE' });
    await pending.done;
    assert.equal(pending.outcome.status, 'fulfilled');
    assertRecord(pending.outcome.value, f.terminal);
    assert.equal(pending.outcome.value.outcome.exitCode, 0);
    assert.deepEqual(f.fileReads.filter(row => row.name === 'terminal.json').map(row => row.settledIdentities), [0, 1, 2]);
    assert.equal(f.identityCalls.every(row => row.settled), true);
  }, { initialRunning: false });
});

test('inspectRun rejects a child birth mismatch in the refreshed running phase', async () => {
  await withInspection(async (f, pending) => {
    assertSupervisorStartedWithoutRunning(f);
    f.publishRunning();
    f.release(SUPERVISOR_PID);
    await nextTurn();
    assert.deepEqual(f.boundaryCalls.map(row => row.pid), [SUPERVISOR_PID, CHILD_PID]);
    f.release(CHILD_PID, runningReply(identity(CHILD_PID, LATER_BIRTH)));
    await pending.done;
    assert.equal(pending.outcome.status, 'fulfilled');
    const result = pending.outcome.value;
    assert.equal(result.state, 'unknown');
    assert.equal(result.reason, 'PAYLOAD_IDENTITY_UNCONFIRMED_AWAIT_TERMINAL');
    assert.deepEqual(plain(result.lastConfirmed), f.running);
    assert.equal(result.runId, f.running.runId);
    assert.equal(result.receiptRef, f.running.receiptRef);
    assert.equal(f.identityCalls.every(row => row.settled), true);
    assert.deepEqual(f.fileReads.filter(row => row.name === 'terminal.json').map(row => row.settledIdentities), [0, 1, 2]);
  }, { initialRunning: false });
});
