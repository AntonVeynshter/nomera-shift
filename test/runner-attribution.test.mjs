import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspectRun } from '../src/runner.mjs';

const ORIGINAL = Object.freeze({
  taskRevision: 7,
  assignmentId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  initiatingSessionId: '11111111-1111-4111-8111-111111111111',
  commandRef: 'commands/approved.json',
  commandDigest: 'a'.repeat(64),
  shiftVersion: 'release-original',
});
const SUCCESSOR_SESSION = '22222222-2222-4222-8222-222222222222';
const SUCCESSOR_ASSIGNMENT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const WHEN = '2026-12-06T02:00:00.000Z';

// Only the module path exists. No command, payload, process or task store is used.
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-runner-attribution-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const modulePath = path.join(root, 'synthetic-driver.mjs');
  fs.writeFileSync(modulePath, '// Injected read-only driver fixture.\n');
  const profile = { projectId: 'project-attribution', root, runner: { module: modulePath }, shiftVersion: 'inspector-release' };
  const task = {
    id: 'vt-attribution', resource: 'test-resource', revision: 11,
    assignmentGeneration: 2,
    assignment: { id: SUCCESSOR_ASSIGNMENT, generation: 2,
      holder: { sessionUuid: SUCCESSOR_SESSION, name: 'Successor', role: null },
      claimedAt: WHEN, expiresAt: '2026-12-06T03:00:00.000Z' },
    run: { runId: 'run-attribution', receiptRef: 'receipt:synthetic' },
  };
  const observed = {
    schemaVersion: 1, projectId: profile.projectId, taskId: task.id,
    runId: task.run.runId, attemptId: 'attempt-original', resourceId: task.resource,
    ...ORIGINAL, state: 'running', createdAt: WHEN, startedAt: WHEN, observedAt: WHEN,
    instance: { runnerKind: 'test-double', runnerId: 'synthetic-only', processId: 123, startFingerprint: 'synthetic-instance' },
    outcome: { exitCode: null, signal: null, resultRef: 'result.txt', artifacts: [{ ref: 'result.txt', sha256: 'c'.repeat(64), bytes: 16 }] },
    receiptRef: task.run.receiptRef,
  };
  const imports = [], inspections = [], mutations = [];
  const importDriver = async (url) => {
    imports.push(url);
    return {
      inspectRun: async (input) => { inspections.push(structuredClone(input)); return structuredClone(observed); },
      reserveRun: () => { mutations.push('reserveRun'); throw new Error('Inspection must not reserve.'); },
      startRun: () => { mutations.push('startRun'); throw new Error('Inspection must not start.'); },
    };
  };
  return { root, modulePath, profile, task, observed, imports, inspections, mutations,
    inspect: (options = {}) => inspectRun(profile, task, { importDriver, ...options }) };
}

function setState(receipt, state) {
  receipt.state = state;
  if (['reserved', 'starting', 'unknown'].includes(state)) {
    receipt.instance = {};
    receipt.startedAt = null;
    receipt.finishedAt = null;
    receipt.outcome = null;
  } else if (['succeeded', 'failed'].includes(state)) {
    receipt.finishedAt = WHEN;
    receipt.outcome.exitCode = state === 'succeeded' ? 0 : 17;
  }
}

function assertAttribution(actual) {
  for (const [field, value] of Object.entries(ORIGINAL)) assert.equal(actual[field], value, field);
}

for (const [runnerState, state] of [
  ['reserved', 'unknown'], ['starting', 'unknown'], ['unknown', 'unknown'],
  ['running', 'running'], ['succeeded', 'completed'], ['failed', 'failed'],
]) {
  test(`original attribution survives ${runnerState} inspection without a launch or command-file read`, async (t) => {
    const f = fixture(t);
    Object.assign(f.task.run, ORIGINAL);
    if (state === 'unknown') f.task.run.instance = structuredClone(f.observed.instance);
    setState(f.observed, runnerState);
    f.observed.privateDiagnostic = 'not-task-state';
    f.observed.instance.privateDiagnostic = 'not-instance-state';
    if (f.observed.outcome) {
      f.observed.outcome.privateDiagnostic = 'not-outcome-state';
      f.observed.outcome.artifacts[0].privateDiagnostic = 'not-artifact-state';
    }
    const before = structuredClone(f.task);
    assert.equal(fs.existsSync(path.join(f.root, ORIGINAL.commandRef)), false);
    const actual = await f.inspect();
    assertAttribution(actual);
    assert.equal(actual.resourceId, 'test-resource');
    assert.equal(actual.state, state);
    assert.equal(actual.runnerState, runnerState);
    assert.equal(actual.receiptRef, 'receipt:synthetic');
    assert.deepEqual(f.task, before, 'inspection must not rewrite the holder or historical task state');
    assert.deepEqual(f.imports, [pathToFileURL(fs.realpathSync.native(f.modulePath)).href]);
    assert.deepEqual(f.inspections, [{ projectRoot: f.root, runId: 'run-attribution', receiptRef: 'receipt:synthetic' }]);
    assert.deepEqual(f.mutations, []);
    assert.equal(Object.hasOwn(actual, 'privateDiagnostic'), false);
    assert.equal(Object.hasOwn(actual.instance, 'privateDiagnostic'), false);
    if (state === 'unknown') {
      assert.deepEqual(actual.instance, {});
      assert.match(actual.blocker, /do not start a replacement/);
    } else {
      assert.equal(actual.instance.startFingerprint, 'synthetic-instance');
      assert.equal(actual.blocker, null);
      assert.equal(Object.hasOwn(actual.outcome, 'privateDiagnostic'), false);
      assert.deepEqual(actual.outcome.artifacts, [{ ref: 'result.txt', sha256: 'c'.repeat(64), bytes: 16 }]);
    }
  });
}

test('a transferred task keeps its original launch revision, assignment, session and release', async (t) => {
  const f = fixture(t);
  Object.assign(f.task.run, ORIGINAL);
  f.task.run.inspection = { ...ORIGINAL };
  const actual = await f.inspect();
  assertAttribution(actual);
  assert.notEqual(actual.taskRevision, f.task.revision);
  assert.notEqual(actual.assignmentId, f.task.assignment.id);
  assert.notEqual(actual.initiatingSessionId, f.task.assignment.holder.sessionUuid);
  assert.notEqual(actual.shiftVersion, f.profile.shiftVersion);
});

test('first link accepts complete original attribution without using the current holder as a launch pin', async (t) => {
  const f = fixture(t);
  f.task.run = null;
  const actual = await f.inspect({ runId: f.observed.runId, receiptRef: f.observed.receiptRef });
  assertAttribution(actual);
  assert.equal(actual.resourceId, f.task.resource);
  f.observed.resourceId = 'another-resource';
  await assert.rejects(f.inspect({ runId: f.observed.runId, receiptRef: f.observed.receiptRef }), { code: 'RUN_IDENTITY_MISMATCH' });
});

test('legacy sparse driver receipts are rejected instead of filling attribution from the successor', async (t) => {
  const f = fixture(t);
  Object.assign(f.task.run, ORIGINAL);
  for (const field of ['taskRevision', 'assignmentId', 'initiatingSessionId', 'commandRef', 'commandDigest']) delete f.observed[field];
  await assert.rejects(f.inspect(), { code: 'RUNNER_RESPONSE_INVALID' });
  assert.deepEqual(f.mutations, []);
});

test('every launch attribution field is required even for unknown observations', async (t) => {
  for (const state of ['running', 'unknown']) for (const field of Object.keys(ORIGINAL)) {
    await t.test(`${state}: missing ${field}`, async (t) => {
      const f = fixture(t);
      Object.assign(f.task.run, ORIGINAL);
      setState(f.observed, state);
      delete f.observed[field];
      await assert.rejects(f.inspect(), { code: 'RUNNER_RESPONSE_INVALID' });
    });
  }
});

test('malformed attribution is rejected at the inspection boundary', async (t) => {
  const cases = [
    ['taskRevision', 'string', '7'], ['taskRevision', 'zero', 0],
    ['taskRevision', 'fraction', 1.5], ['taskRevision', 'unsafe', Number.MAX_SAFE_INTEGER + 1],
    ['assignmentId', 'non-string', 123], ['assignmentId', 'empty', ''],
    ['initiatingSessionId', 'null', null], ['initiatingSessionId', 'invalid ID', 'session with spaces'],
    ['commandRef', 'non-string', 123], ['commandRef', 'absolute', '/commands/approved.json'],
    ['commandRef', 'Windows absolute', 'C:/commands/approved.json'], ['commandRef', 'parent', '../approved.json'],
    ['commandRef', 'backslash', 'commands\\approved.json'], ['commandRef', 'control', 'commands/approved\n.json'],
    ['commandRef', 'UTF-8 limit', 'ø'.repeat(257)],
    ['commandDigest', 'non-string', 123], ['commandDigest', 'wrong length', 'a'.repeat(63)],
    ['commandDigest', 'non-canonical', 'A'.repeat(64)], ['commandDigest', 'trailing newline', 'a'.repeat(64) + '\n'],
    ['shiftVersion', 'null', null], ['shiftVersion', 'non-string', 123], ['shiftVersion', 'empty', ''],
    ['shiftVersion', 'control', 'release\nnext'], ['shiftVersion', 'UTF-8 limit', 'ø'.repeat(65)],
  ];
  for (const [field, label, value] of cases) await t.test(`${field}: ${label}`, async (t) => {
    const f = fixture(t);
    f.observed[field] = value;
    await assert.rejects(f.inspect(), { code: 'RUNNER_RESPONSE_INVALID' });
  });
});

test('historical launch pins cannot change in either canonical run or saved inspection', async (t) => {
  const replacements = {
    taskRevision: 11, assignmentId: SUCCESSOR_ASSIGNMENT, initiatingSessionId: SUCCESSOR_SESSION,
    commandRef: 'commands/other.json', commandDigest: 'b'.repeat(64), shiftVersion: 'inspector-release',
  };
  for (const source of ['run', 'inspection']) for (const state of ['running', 'unknown']) {
    for (const [field, value] of Object.entries(replacements)) await t.test(`${source}/${state}: ${field}`, async (t) => {
      const f = fixture(t);
      if (source === 'run') Object.assign(f.task.run, ORIGINAL);
      else f.task.run.inspection = { ...ORIGINAL };
      setState(f.observed, state);
      f.observed[field] = value;
      await assert.rejects(f.inspect(), { code: 'RUN_IDENTITY_MISMATCH' });
      assert.deepEqual(f.mutations, []);
    });
  }
});

test('contradictory historical pin sources are rejected even when one matches the receipt', async (t) => {
  const f = fixture(t);
  Object.assign(f.task.run, ORIGINAL);
  f.task.run.inspection = { ...ORIGINAL, assignmentId: SUCCESSOR_ASSIGNMENT };
  await assert.rejects(f.inspect(), { code: 'RUN_IDENTITY_MISMATCH' });
});

for (const [label, taskId] of [
  ['Cyrillic and spaces', '  Task Ж with spaces  '],
  ['ASCII 129', 'x'.repeat(129)],
  ['ASCII 200', 'x'.repeat(200)],
  ['emoji 200 UTF-16', '😀'.repeat(100)],
]) {
  test('M05 task ID survives runner normalization: ' + label, async t => {
    const f = fixture(t);
    f.task.id = taskId;
    f.observed.taskId = taskId;
    const before = structuredClone(f.task);
    const actual = await f.inspect();
    assert.equal(actual.taskId, taskId);
    assertAttribution(actual);
    assert.deepEqual(f.task, before);
    assert.deepEqual(f.mutations, []);
  });
}

test('M05 task ID normalization refuses invalid task IDs and preserves other ID domains', async t => {
  for (const taskId of [undefined, null, 42, '', ' \t\n\u00a0', 'x'.repeat(201), '😀'.repeat(100) + 'x']) {
    const f = fixture(t);
    f.task.id = taskId;
    f.observed.taskId = taskId;
    await assert.rejects(f.inspect(), { code: 'RUNNER_RESPONSE_INVALID' });
    assert.deepEqual(f.mutations, []);
  }
  for (const field of ['resourceId', 'attemptId', 'runId']) {
    for (const value of ['with spaces', 'ø', 'x'.repeat(129)]) {
      const f = fixture(t);
      f.observed[field] = value;
      if (field === 'resourceId') f.task.resource = value;
      else f.task.run[field] = value;
      await assert.rejects(f.inspect(), { code: 'RUNNER_RESPONSE_INVALID' });
      assert.deepEqual(f.mutations, []);
    }
    const f = fixture(t);
    const value = 'x'.repeat(128);
    f.observed[field] = value;
    if (field === 'resourceId') f.task.resource = value;
    else f.task.run[field] = value;
    assert.equal((await f.inspect())[field], value);
  }
});
