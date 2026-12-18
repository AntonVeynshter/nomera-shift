import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import * as actualCheckpoint from '../src/game-test-checkpoint.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

test('checkpoint CLI output spill retains the original expired context after a real native return', async t => {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-checkpoint-output-context-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const privateRoot = path.join(root, '.nomera-shift');
  fs.mkdirSync(privateRoot);
  const profileFile = path.join(privateRoot, 'profile.json');
  fs.writeFileSync(profileFile, JSON.stringify({
    schemaVersion: 1, projectId: 'checkpoint-output-context',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper.exe') },
    artifactRoots: ['.'],
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: { allowWaitRelease: false },
  }) + '\n');
  const input = {
    taskId: 'output-context-task', sessionId: 'output-context-session',
    lastStep: 'Reached the existing scene.', nextAction: 'Inspect its saved state.',
    notes: 'N'.repeat(7000),
  };
  const contextFile = path.join(root, 'context.json');
  fs.writeFileSync(contextFile, JSON.stringify(input));
  const requestId = randomUUID();
  const actor = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'output-context-writer' };
  const checkpointFile = path.join(privateRoot, 'game-checkpoints', requestId + '.json');
  const duration = 1000;
  let elapsed = 0, nativeCalls = 0, expiredChecks = 0;
  let completed, originalRecordBytes;
  const operationContext = createExecutionContext({ deadlineMs: duration }, {
    now() {
      if (elapsed >= duration) expiredChecks += 1;
      return elapsed;
    },
  });

  // Delegate to the actual exported service. Only the clock changes after that
  // service has returned its real immutable record and complete reference.
  const nativeMock = t.mock.module('../src/game-test-checkpoint.mjs', {
    namedExports: {
      ...actualCheckpoint,
      async createGameTestCheckpoint(project, context, options) {
        nativeCalls += 1;
        assert.equal(options.operationContext, operationContext);
        assert.deepEqual(options.actor, actor);
        const value = await actualCheckpoint.createGameTestCheckpoint(project, context, options);
        completed = value;
        originalRecordBytes = fs.readFileSync(checkpointFile);
        elapsed = duration;
        return value;
      },
    },
  });
  let result;
  try {
    // Import a fresh facade so this test cannot retain an earlier native binding.
    const facade = new URL('../src/game-checkpoint-cli.mjs', import.meta.url);
    facade.searchParams.set('checkpoint-output-context', randomUUID());
    const { runGameCheckpointCLI } = await import(facade.href);
    result = await runGameCheckpointCLI({
      positional: ['game', 'checkpoint', 'create'],
      flags: { project: root, 'context-file': contextFile, 'request-id': requestId,
        'agent-id': actor.sessionUuid, agent: actor.name },
    }, { cwd: root, env: {}, operationContext });
  } finally { nativeMock.restore(); }

  assert.equal(nativeCalls, 1);
  assert.equal(completed?.ok, true, 'The real native operation completed before the clock expired.');
  assert.equal(completed.kind, 'game-test-checkpoint-created');
  assert.equal(completed.replayed, false);
  assert.match(completed.reference, new RegExp('^game-checkpoint:' + requestId + ':[a-f0-9]{64}$'));
  assert.equal(completed.checkpoint.observation.availability, 'unavailable',
    'No provider is configured; the native API preserves that explicit observation.');
  assert.equal(completed.checkpoint.reported.notes, input.notes);
  assert.ok(Buffer.byteLength(JSON.stringify({ ...completed, requestId }), 'utf8') > 2048,
    'This actual native result necessarily reaches the CLI output-spill path.');
  assert.deepEqual(fs.readFileSync(checkpointFile), originalRecordBytes,
    'Output handling must leave the verified immutable checkpoint unchanged.');
  assert.equal(result.exitCode, 1, result.output);
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
  const value = JSON.parse(result.output);
  assert.equal(value.ok, false);
  assert.equal(value.error.code, 'GAME_CHECKPOINT_OUTPUT_FAILED');
  assert.equal(value.requestId, requestId);
  assert.equal(value.reference, completed.reference);
  assert.equal(value.retryOperation, false);
  assert.equal(value.createInvoked, true);
  assert.ok(expiredChecks > 0, 'The output writer observes the original expired clock.');
  assert.equal(fs.existsSync(path.join(privateRoot, 'details')), false,
    'Output spill cannot publish a second record after the operation budget expired.');
  assert.deepEqual(fs.readdirSync(privateRoot).sort(), ['game-checkpoints', 'profile.json']);
  assert.deepEqual(fs.readdirSync(path.dirname(checkpointFile)), [requestId + '.json']);
  assert.equal(fs.existsSync(path.join(privateRoot, 'coordination.sqlite')), false);
  assert.equal(fs.existsSync(path.join(root, 'missing-helper.exe')), false);
});


const inspectionProviderSource = [
  "import fs from 'node:fs';",
  'export const gameProviderApiVersion=1;',
  'export function createGameProvider({configuration:c}){return {',
  'parse(_operation,args){return args;},validate(_operation,args){return args;},describe(){return [];},',
  "async execute(){fs.appendFileSync(c.log,'status\\n');const value=JSON.parse(fs.readFileSync(c.state,'utf8'));",
  "if(value.errorCode)return {code:1,text:'unavailable',structuredContent:{code:value.errorCode}};",
  "return {code:0,text:'status',structuredContent:{schema:'shift.game-status.v1',",
  "sessions:Array.isArray(value)?value:[value]}};}",
  '};}',
].join('\n');
const INSPECTION_WRITER = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'w' };
const INSPECTION_READER = { sessionUuid: '22222222-2222-4222-8222-222222222222', name: 'r' };
const SAVED_OWNER = '33333333-3333-4333-8333-333333333333';
const CURRENT_OWNER = '44444444-4444-4444-8444-444444444444';

async function inspectionOutputFixture(t, {
  maximum = false, compact = false, mismatch = false, missing = false, unavailable = false,
} = {}) {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-inspection-output-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const privateRoot = path.join(root, '.nomera-shift');
  fs.mkdirSync(privateRoot);
  const stateFile = path.join(root, 'status.json'), log = path.join(root, 'calls.log');
  const providerFile = path.join(root, 'provider.mjs');
  fs.writeFileSync(providerFile, inspectionProviderSource);
  const state = {
    sessionId: 'session-one', pid: 4242, birth: 'same-birth', profileId: 'build-one',
    targetId: 'page-one', runtime: 'module', recordedAgentId: SAVED_OWNER,
    recordedStatus: 'ready', processIdentityVerified: true,
  };
  if (maximum) Object.assign(state, {
    sessionId: '\u0001'.repeat(128), pid: 2147483647, birth: '"'.repeat(128),
    profileId: '"'.repeat(128), targetId: '"'.repeat(256), runtime: '"'.repeat(64),
    recordedStatus: '"'.repeat(64), processIdentityVerified: false,
  });
  if (compact) Object.assign(state, {
    sessionId: 's', pid: null, birth: null, profileId: null, targetId: null,
    runtime: null, recordedStatus: null, processIdentityVerified: null,
  });
  fs.writeFileSync(stateFile, JSON.stringify(compact ? [] : state));
  fs.writeFileSync(path.join(privateRoot, 'profile.json'), JSON.stringify({
    schemaVersion: 1, projectId: 'inspection-output-facts',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper.exe') },
    artifactRoots: ['.'], acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: { allowWaitRelease: false },
    game: { adapter: 'module', module: 'provider.mjs',
      sha256: createHash('sha256').update(inspectionProviderSource).digest('hex'),
      operations: ['status'], configuration: { log, state: stateFile } },
  }));
  const requestId = randomUUID();
  const created = await actualCheckpoint.createGameTestCheckpoint(root, {
    taskId: 't', sessionId: state.sessionId, lastStep: 'l', nextAction: 'n',
    notes: compact ? '' : 'N'.repeat(7000),
  }, { actor: INSPECTION_WRITER, requestId });
  if (!maximum) state.recordedAgentId = CURRENT_OWNER;
  if (mismatch) {
    if (maximum) state.targetId = '\\'.repeat(256);
    else { state.pid = 4243; state.birth = 'current-birth'; }
  }
  const current = compact || missing ? [] : unavailable ? { errorCode: 'E'.repeat(96) } : state;
  fs.writeFileSync(stateFile, JSON.stringify(current));
  const recordFile = path.join(privateRoot, 'game-checkpoints', requestId + '.json');
  const originalRecord = fs.readFileSync(recordFile);
  const calls = () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(calls().length, 1, 'Preparing the saved checkpoint makes one real status call.');
  return { root, privateRoot, state, created, recordFile, originalRecord, calls };
}

async function invokeInspectionOutput(t, f, { expire = false, reference = f.created.reference } = {}) {
  let elapsed = 0, nativeCalls = 0, completed;
  const operationContext = createExecutionContext({ deadlineMs: 1000 }, { now: () => elapsed });
  const nativeMock = t.mock.module('../src/game-test-checkpoint.mjs', {
    namedExports: {
      ...actualCheckpoint,
      async inspectGameTestCheckpoint(project, selectedReference, options) {
        nativeCalls += 1;
        assert.strictEqual(options.operationContext, operationContext);
        completed = await actualCheckpoint.inspectGameTestCheckpoint(project, selectedReference, options);
        // Exhaust the clock only after all real service validation has returned.
        if (expire) elapsed = 1000;
        return completed;
      },
    },
  });
  let result;
  try {
    const facade = new URL('../src/game-checkpoint-cli.mjs', import.meta.url);
    facade.searchParams.set('inspection-output-facts', randomUUID());
    const { runGameCheckpointCLI } = await import(facade.href);
    result = await runGameCheckpointCLI({
      positional: ['game', 'checkpoint', 'inspect', reference],
      flags: { project: f.root, 'agent-id': INSPECTION_READER.sessionUuid, agent: INSPECTION_READER.name },
    }, { cwd: f.root, env: {}, operationContext });
  } finally { nativeMock.restore(); }
  return { result, value: JSON.parse(result.output), completed, nativeCalls, operationContext };
}

for (const scenario of [
  { name: 'expiry after completed inspection', expire: true },
  { name: 'ordinary details-directory refusal', mismatch: true, blockedDetails: true },
  { name: 'maximum valid escaped primary identity', maximum: true, mismatch: true, expire: true },
  { name: 'missing current session', missing: true, expire: true },
  { name: 'unavailable current status', unavailable: true, expire: true },
]) {
  test('inspection output facts: ' + scenario.name + ' retains the current completed observation', async t => {
    const f = await inspectionOutputFixture(t, scenario);
    const details = path.join(f.privateRoot, 'details');
    if (scenario.blockedDetails) fs.writeFileSync(details, 'a regular file blocks details publication\n');
    const observed = await invokeInspectionOutput(t, f, scenario);
    const { result, value, completed } = observed;
    assert.equal(observed.nativeCalls, 1);
    assert.equal(completed?.ok, true, 'The actual inspection completed before output failed.');
    assert.equal(completed.kind, 'game-test-checkpoint-inspection');
    assert.ok(Buffer.byteLength(JSON.stringify(completed) + '\n') > 2048);
    const noIdentity = scenario.missing || scenario.unavailable;
    assert.equal(completed.identityMatch, scenario.mismatch ? 'mismatch' : noIdentity ? 'unknown' : 'matched');
    assert.equal(completed.recordedOwnerChanged, noIdentity ? null : !scenario.maximum);
    assert.equal(completed.checkpoint.observation.identity.recordedAgentId, SAVED_OWNER);
    if (noIdentity) {
      assert.equal(completed.observation.identity, null);
      assert.equal(completed.observation.processIdentityVerified, null);
      assert.equal(completed.observation.selection, scenario.missing ? 'missing' : 'unavailable');
    } else {
      assert.equal(completed.observation.identity.recordedAgentId, scenario.maximum ? SAVED_OWNER : CURRENT_OWNER);
    }
    assert.equal(result.exitCode, 1, result.output);
    assert.equal(value.error?.code, 'GAME_CHECKPOINT_OUTPUT_FAILED');
    assert.equal(value.retryOperation, false);
    assert.equal(value.reference, f.created.reference, 'The saved checkpoint reference remains whole and historical.');
    assert.equal(value.identityMatch, completed.identityMatch);
    assert.equal(value.recordedOwnerChanged, completed.recordedOwnerChanged);
    assert.equal(value.nativeControlGranted, false);
    assert.equal(value.freshConnectionVerified, false);
    assert.equal(value.gameReadiness, 'unobserved');
    assert.equal(value.taskAssignmentVerified, false);
    const summary = value.observationSummary, current = completed.observation;
    assert.ok(summary, 'A saved historical reference cannot recover the newly completed inspection.');
    for (const key of ['sessionId', 'observedFrom', 'observedTo', 'availability', 'selection',
      'source', 'coverage', 'recordedStatus', 'processIdentityVerified', 'errorCode', 'runtimeBuildVerified']) {
      assert.deepEqual(summary[key], current[key], key + ' must describe this completed observation.');
    }
    if (current.identity === null) assert.equal(summary.identity, null);
    else for (const key of ['pid', 'birth', 'recordedAgentId']) {
      assert.deepEqual(summary.identity[key], current.identity[key], 'Keep the complete primary ' + key + '.');
    }
    assert.ok(Buffer.byteLength(result.output) <= 2048, 'The complete framed error keeps the ordinary output cap.');
    assert.equal(value.detail, undefined, 'No invented recovery detail may replace failed output publication.');
    if (scenario.expire) {
      assert.equal(observed.operationContext.remainingMs(), 0);
      assert.equal(fs.existsSync(details), false);
    } else {
      assert.ok(observed.operationContext.remainingMs() > 0);
      assert.equal(fs.readFileSync(details, 'utf8'), 'a regular file blocks details publication\n');
    }
    assert.equal(f.calls().length, 2, 'The completed inspect must not be retried after output failure.');
    assert.deepEqual(fs.readFileSync(f.recordFile), f.originalRecord);
    assert.equal(fs.existsSync(path.join(f.privateRoot, 'coordination.sqlite')), false);
    assert.equal(fs.existsSync(path.join(f.root, 'missing-helper.exe')), false);
  });
}

test('inspection output facts: a complete short result survives expiry unchanged', async t => {
  const f = await inspectionOutputFixture(t, { compact: true });
  const observed = await invokeInspectionOutput(t, f, { expire: true });
  assert.equal(observed.nativeCalls, 1);
  assert.equal(observed.completed?.ok, true);
  assert.ok(Buffer.byteLength(JSON.stringify(observed.completed) + '\n') <= 2048);
  assert.equal(observed.operationContext.remainingMs(), 0);
  assert.equal(observed.result.exitCode, 0, observed.result.output);
  assert.deepEqual(observed.value, observed.completed);
  assert.equal(f.calls().length, 2);
  assert.equal(fs.existsSync(path.join(f.privateRoot, 'details')), false);
  assert.deepEqual(fs.readFileSync(f.recordFile), f.originalRecord);
});

test('inspection output facts: a refusal before completion invents no inspection facts', async t => {
  const f = await inspectionOutputFixture(t);
  const original = f.created.reference;
  const reference = original.slice(0, -1) + (original.endsWith('0') ? '1' : '0');
  const observed = await invokeInspectionOutput(t, f, { reference });
  assert.equal(observed.nativeCalls, 1);
  assert.equal(observed.completed, undefined);
  assert.equal(observed.result.exitCode, 1);
  assert.equal(observed.value.error?.code, 'GAME_CHECKPOINT_CHANGED');
  assert.equal(observed.value.observationSummary, undefined);
  assert.equal(observed.value.identityMatch, undefined);
  assert.equal(observed.value.recordedOwnerChanged, undefined);
  assert.equal(observed.value.retryOperation, false);
  assert.equal(f.calls().length, 1, 'The refused inspection must not reach status observation.');
  assert.equal(fs.existsSync(path.join(f.privateRoot, 'details')), false);
  assert.deepEqual(fs.readFileSync(f.recordFile), f.originalRecord);
});
