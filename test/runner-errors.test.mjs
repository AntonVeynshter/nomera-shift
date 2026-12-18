import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { inspectRun } from '../src/runner.mjs';
import { runCLI } from '../src/cli.mjs';
import { ShiftError } from '../src/errors.mjs';

const PROJECT = 'runner-error-fixture';
const TASK = 'vt-runner-error';
const ACTOR = '11111111-1111-4111-8111-111111111111';
const ASSIGNMENT = '22222222-2222-4222-8222-222222222222';
const RUN = 'run-fixture';
const RECEIPT = 'receipt:fixture';
const MARKER = 'SYNTHETIC_PRIVATE_DRIVER_"\\_MARKER';
const INSPECTION_MESSAGE = 'The trusted driver failed to inspect the existing run. Its raw error was withheld.';
const IO_MESSAGE = 'A required local path could not be accessed. Check the selected project, configured roots and file permissions.';
const ERROR_MODULE = new URL('../src/errors.mjs', import.meta.url).href;
const CONTROLLED_MESSAGE = 'Controlled synthetic inspection refusal.';
const WHEN = '2026-12-07T04:00:00.000Z';

function taskValue() {
  return {
    id: TASK, revision: 7, resource: 'synthetic-resource',
    assignment: { id: ASSIGNMENT, holder: { sessionUuid: ACTOR, name: 'Fixture' } },
    run: { runId: RUN, receiptRef: RECEIPT },
  };
}

function receiptValue() {
  return {
    schemaVersion: 1, projectId: PROJECT, taskId: TASK, runId: RUN,
    attemptId: 'attempt-original', resourceId: 'synthetic-resource',
    taskRevision: 7, assignmentId: ASSIGNMENT, initiatingSessionId: ACTOR,
    commandRef: 'commands/approved.json', commandDigest: 'a'.repeat(64),
    shiftVersion: 'synthetic-original', state: 'running',
    createdAt: WHEN, startedAt: WHEN, observedAt: WHEN,
    instance: { runnerKind: 'test-double', runnerId: 'synthetic-only',
      processId: 123, startFingerprint: 'synthetic-instance' },
    outcome: { exitCode: null, signal: null, resultRef: 'result.txt',
      artifacts: [{ ref: 'result.txt', sha256: 'b'.repeat(64), bytes: 16 }] },
    receiptRef: RECEIPT,
  };
}

function driverSource(mode) {
  const common = [
    'import { ShiftError } from ' + JSON.stringify(ERROR_MODULE) + ';',
    'export const calls = {',
    '  inspections: 0, metadata: 0, receipt: 0, classification: 0,',
    '  ignored: 0, launches: 0, input: null,',
    '};',
    'const MARKER = ' + JSON.stringify(MARKER) + ';',
    'const valid = ' + JSON.stringify(receiptValue()) + ';',
    'function foreign() {',
    '  return { name: "ShiftError", code: "SYNTHETIC_FOREIGN",',
    '    message: MARKER, details: { marker: MARKER } };',
    '}',
    'function poisonedForeign() {',
    '  const value = { name: "ShiftError" };',
    '  for (const field of ["code", "message", "details", "stack"]) {',
    '    Object.defineProperty(value, field, {',
    '      get() { calls.metadata++; throw new Error(MARKER); },',
    '    });',
    '  }',
    '  return value;',
    '}',
    'function ignoredGetter() { calls.ignored++; throw new Error(MARKER); }',
    'export function reserveRun() {',
    '  calls.launches++; throw new Error("Unexpected reservation");',
    '}',
    'export function startRun() {',
    '  calls.launches++; throw new Error("Unexpected launch");',
    '}',
  ];
  if (mode === 'import-throw') return [...common, 'throw foreign();', ''].join('\n');
  if (mode === 'missing-export') return [...common, 'export const unrelated = true;', ''].join('\n');
  if (mode === 'genuine') common.push(
    'export const controlled = new ShiftError(',
    '  "RUNNER_RESPONSE_INVALID", ' + JSON.stringify(CONTROLLED_MESSAGE) + ',',
    '  { stage: "controlled" });'
  );
  const bodies = {
    'direct-getters': ['throw poisonedForeign();'],
    'name-getter': [
      'throw Object.defineProperty({}, "name", {',
      '  get() { calls.metadata++; throw new Error(MARKER); },',
      '});',
    ],
    'oversized-code': [
      'throw { name: "ShiftError", code: "X".repeat(3000),',
      '  message: MARKER, details: { marker: MARKER } };',
    ],
    'early-receipt': [
      'return Object.defineProperty({}, "schemaVersion", {',
      '  get() { calls.receipt++; throw foreign(); },',
      '});',
    ],
    'late-projection': [
      'Object.defineProperty(valid, "logRef", {',
      '  get() { calls.receipt++; throw foreign(); },',
      '});',
      'return valid;',
    ],
    classification: [
      'throw new Proxy({}, {',
      '  getPrototypeOf() { calls.classification++; throw new Error(MARKER); },',
      '  get() { calls.metadata++; throw new Error(MARKER); },',
      '});',
    ],
    genuine: ['throw controlled;'],
    'invalid-schema': ['return { schemaVersion: 2 };'],
    valid: [
      'for (const object of [valid, valid.instance, valid.outcome, valid.outcome.artifacts[0]]) {',
      '  Object.defineProperty(object, "ignoredPrivateDiagnostic", {',
      '    enumerable: true, get: ignoredGetter,',
      '  });',
      '}',
      'return valid;',
    ],
  };
  assert.ok(Object.hasOwn(bodies, mode), 'unknown synthetic driver mode');
  return [
    ...common,
    'export async function inspectRun(input) {',
    '  calls.inspections++;',
    '  calls.input = input;',
    ...bodies[mode].map(line => '  ' + line),
    '}',
    '',
  ].join('\n');
}

function fixture(t, mode, { cli = false } = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-runner-errors-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const expectedFiles = new Map();
  const expectedDirectories = [];
  const put = (relative, content) => {
    const bytes = Buffer.from(content);
    fs.writeFileSync(path.join(root, relative), bytes, { flag: 'wx' });
    expectedFiles.set(relative, bytes);
  };
  const modulePath = path.join(root, 'driver.mjs');
  if (mode !== 'missing-file') put('driver.mjs', driverSource(mode));
  const profile = { root, projectId: PROJECT, runner: { module: './driver.mjs' } };
  let helperPath;
  let helperSha256;
  if (cli) {
    fs.mkdirSync(path.join(root, '.nomera-shift'));
    expectedDirectories.push('.nomera-shift');
    const helperBytes = Buffer.from('Synthetic locator only; no helper is executed.\n');
    helperPath = path.join(root, 'synthetic-helper.exe');
    helperSha256 = createHash('sha256').update(helperBytes).digest('hex');
    put('synthetic-helper.exe', helperBytes);
    put(path.join('.nomera-shift', 'profile.json'), JSON.stringify({
      schemaVersion: 1, projectId: PROJECT,
      storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath, helperSha256 },
      artifactRoots: ['.'],
      acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
      policy: { allowWaitRelease: false },
      runner: { module: './driver.mjs' },
    }, null, 2) + '\n');
  }
  const unchanged = () => {
    const files = [], directories = [];
    const visit = relative => {
      for (const item of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
        const child = path.join(relative, item.name);
        assert.equal(item.isSymbolicLink(), false);
        if (item.isDirectory()) { directories.push(child); visit(child); }
        else { assert.equal(item.isFile(), true); files.push(child); }
      }
    };
    visit('');
    assert.deepEqual(files.sort(), [...expectedFiles.keys()].sort());
    assert.deepEqual(directories.sort(), [...expectedDirectories].sort());
    for (const [relative, bytes] of expectedFiles) {
      assert.deepEqual(fs.readFileSync(path.join(root, relative)), bytes);
    }
  };
  return { root, modulePath, profile, helperPath, helperSha256, unchanged };
}

function assertInspectionFailure(error) {
  assert.ok(error instanceof ShiftError);
  assert.equal(error.code, 'RUNNER_INSPECTION_FAILED');
  assert.equal(error.message, INSPECTION_MESSAGE);
  assert.equal(Object.hasOwn(error, 'details'), false);
  return true;
}

async function driverCalls(f) {
  return (await import(pathToFileURL(f.modulePath).href)).calls;
}

function assertOneInspection(calls, root) {
  assert.equal(calls.inspections, 1);
  assert.deepEqual(calls.input, { projectRoot: root, runId: RUN, receiptRef: RECEIPT });
  assert.equal(calls.launches, 0);
  assert.equal(calls.metadata, 0);
}

test('runner contains foreign import, inspection and receipt failures while preserving controlled errors', async t => {
  const failures = ['import-throw', 'direct-getters', 'name-getter', 'oversized-code',
    'early-receipt', 'late-projection', 'classification'];
  for (const mode of failures) {
    const f = fixture(t, mode);
    const task = taskValue();
    const before = structuredClone(task);
    await assert.rejects(inspectRun(f.profile, task), assertInspectionFailure);
    assert.deepEqual(task, before);
    if (mode !== 'import-throw') {
      const calls = await driverCalls(f);
      assertOneInspection(calls, f.root);
      if (mode === 'early-receipt' || mode === 'late-projection') assert.ok(calls.receipt > 0);
      if (mode === 'classification') assert.ok(calls.classification > 0);
    }
    f.unchanged();
  }

  for (const [mode, code, message] of [
    ['missing-export', 'RUNNER_MODULE_INVALID', 'The driver must export inspectRun.'],
    ['invalid-schema', 'RUNNER_RESPONSE_INVALID', 'The driver response must have schemaVersion 1.'],
  ]) {
    const f = fixture(t, mode);
    await assert.rejects(inspectRun(f.profile, taskValue()), error => {
      assert.ok(error instanceof ShiftError);
      assert.equal(error.code, code);
      assert.equal(error.message, message);
      return true;
    });
    const calls = await driverCalls(f);
    assert.equal(calls.inspections, mode === 'missing-export' ? 0 : 1);
    assert.equal(calls.launches, 0);
    f.unchanged();
  }

  const genuine = fixture(t, 'genuine');
  const namespace = await import(pathToFileURL(genuine.modulePath).href);
  await assert.rejects(inspectRun(genuine.profile, taskValue()), error => {
    assert.equal(error, namespace.controlled);
    assert.ok(error instanceof ShiftError);
    assert.equal(error.code, 'RUNNER_RESPONSE_INVALID');
    assert.equal(error.message, CONTROLLED_MESSAGE);
    assert.deepEqual(error.details, { stage: 'controlled' });
    return true;
  });
  assertOneInspection(namespace.calls, genuine.root);
  genuine.unchanged();

  const valid = fixture(t, 'valid');
  const task = taskValue();
  const before = structuredClone(task);
  const result = await inspectRun(valid.profile, task);
  assert.deepEqual(result, { ...receiptValue(), runnerState: 'running', blocker: null });
  assert.deepEqual(task, before);
  const calls = await driverCalls(valid);
  assertOneInspection(calls, valid.root);
  assert.equal(calls.ignored, 0, 'whitelisting must not inspect ignored receipt properties');
  valid.unchanged();

  const missing = fixture(t, 'missing-file');
  await assert.rejects(inspectRun(missing.profile, taskValue()), error => {
    assert.equal(error instanceof ShiftError, false);
    assert.equal(error.code, 'ENOENT');
    return true;
  });
  missing.unchanged();
});

test('CLI wait and resume contain inspection failures before mutations and retain missing-module IO mapping', async t => {
  const cases = [
    ['wait', 'direct-getters'], ['wait', 'oversized-code'],
    ['resume', 'early-receipt'], ['resume', 'late-projection'],
    ['resume', 'classification'], ['wait', 'missing-file'],
  ];
  for (const [action, mode] of cases) {
    const f = fixture(t, mode, { cli: true });
    const task = taskValue();
    const before = structuredClone(task);
    const requestId = 'request-' + action + '-' + mode;
    const counts = { opens: 0, tasks: 0, requests: 0, closes: 0, mutations: 0, roles: 0 };
    const store = {
      getTask(id) { counts.tasks++; assert.equal(id, TASK); return task; },
      getRequest(id) { counts.requests++; assert.equal(id, requestId); return null; },
      waitTask() { counts.mutations++; throw new Error('Inspection failure reached wait mutation.'); },
      resumeTask() { counts.mutations++; throw new Error('Inspection failure reached resume mutation.'); },
      close() { counts.closes++; },
    };
    const args = ['task', action, TASK, '--project', f.root,
      '--agent-id', ACTOR, '--agent', 'Fixture', '--request-id', requestId,
      '--revision', '7', '--assignment', ASSIGNMENT];
    if (action === 'wait') args.push('--run', RUN, '--receipt', RECEIPT, '--next', 'Inspect existing run');
    const response = await runCLI(args, {
      cwd: f.root, env: {},
      openStore(options) {
        counts.opens++;
        assert.equal(options.projectId, PROJECT);
        assert.equal(options.dbPath, path.join(f.root, '.nomera-shift', 'coordination.sqlite'));
        assert.equal(options.adapter, 'sqlite');
        assert.equal(options.initialize, false);
        return store;
      },
      readRoleContext() { counts.roles++; throw new Error('Unexpected role reader.'); },
      // Deliberately do not inject inspect: use runner.module and the real loader.
    });
    assert.equal(response.exitCode, 1);
    assert.ok(response.output.endsWith('\n'));
    assert.ok(Buffer.byteLength(response.output, 'utf8') <= 2048);
    const expectedError = mode === 'missing-file'
      ? { code: 'LOCAL_IO_ENOENT', message: IO_MESSAGE }
      : { code: 'RUNNER_INSPECTION_FAILED', message: INSPECTION_MESSAGE };
    assert.deepEqual(JSON.parse(response.output), { ok: false, requestId, error: expectedError });
    for (const secret of [MARKER, f.root, f.modulePath, f.helperPath, 'X'.repeat(3000)]) {
      assert.equal(response.output.includes(secret), false);
      assert.equal(response.output.includes(JSON.stringify(secret).slice(1, -1)), false);
    }
    assert.deepEqual(counts, { opens: 1, tasks: 1, requests: 1, closes: 1, mutations: 0, roles: 0 });
    assert.deepEqual(task, before);
    if (mode !== 'missing-file') {
      const calls = await driverCalls(f);
      assertOneInspection(calls, f.root);
      if (mode === 'early-receipt' || mode === 'late-projection') assert.ok(calls.receipt > 0);
      if (mode === 'classification') assert.ok(calls.classification > 0);
    }
    f.unchanged();
  }
});
