// FULL_SHIFT_ONLY — omit-from-standalone.
// Real project loader/module provider facade; disposable source fixture only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runGameCommand } from '../src/game.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');

function fixture(t, { pauseAt, allowInput = true, throwAfterExecute = false } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir(), 'shift-operation-context-')));
  const key = `shiftContextFixture_${randomUUID().replaceAll('-', '')}`;
  const agentId = randomUUID(), sessionId = randomUUID();
  let release, reached;
  const gate = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { reached = resolve; });
  const state = { stages: [], effects: 0, args: null, options: null,
    async at(stage) { state.stages.push(stage); if (stage === pauseAt) { reached(); await gate; } },
  };
  globalThis[key] = state;
  t.after(() => { release(); delete globalThis[key]; fs.rmSync(root, { recursive: true, force: true }); });
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  const source = `const state = globalThis[${JSON.stringify(key)}];
await state.at('import');
export const gameProviderApiVersion = 1;
export async function createGameProvider(options) {
  state.options = options; await state.at('factory');
  return {
    async parse(operation, argv) { await state.at('parse'); return JSON.parse(argv[0]); },
    async validate(operation, input) { await state.at('validate'); return {...input}; },
    async describe() { await state.at('describe'); return []; },
    async execute(operation, input) {
      state.args = input; state.effects++; await state.at('execute');
      if (${throwAfterExecute}) throw Object.assign(new Error('Source fixture lost its reply after one effect'), {code:'MUTATION_COMPLETION_UNKNOWN',phase:'dispatch'});
      return {code:0,text:'source fixture; nativeStarts=0',structuredContent:{effectCount:state.effects}};
    }
  };
}
`;
  fs.writeFileSync(path.join(root, 'provider.mjs'), source);
  fs.writeFileSync(path.join(root, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, projectId: 'operation-context-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'absent-helper.exe') },
    artifactRoots: ['.'], acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: { allowWaitRelease: false },
    game: { adapter: 'module', module: 'provider.mjs', sha256: digest(source),
      operations: allowInput ? ['status', 'input'] : ['status'], configuration: {} },
  }));
  const input = { sessionId, agentId, action: 'look', deltaX: 1, deltaY: 0 };
  let cancelled = false;
  const operationContext = { check() {
    if (cancelled) throw Object.assign(new Error('Source fixture cancellation'), { code: 'SCENARIO_CANCELLED' });
  } };
  const options = { actor: { sessionUuid: agentId, name: 'source-fixture' }, operationContext };
  return { root, state, input, options, entered, release, cancel() { cancelled = true; } };
}

test('pre-cancelled Game request never imports or enters the configured provider', async t => {
  const f = fixture(t);
  f.cancel();
  await assert.rejects(runGameCommand(f.root, 'input', f.input, f.options), caught =>
    caught.code === 'SCENARIO_CANCELLED' && caught.details.providerCalled === false);
  assert.deepEqual(f.state.stages, []);
  assert.equal(f.state.effects, 0);
});

for (const stage of ['import', 'factory', 'parse', 'validate']) {
  test(`cancellation during asynchronous ${stage} preflight prevents execute`, { timeout: 10000 }, async t => {
    const f = fixture(t, { pauseAt: stage });
    const pending = runGameCommand(f.root, 'input', f.input,
      stage === 'parse' ? { ...f.options, argv: [JSON.stringify(f.input)] } : f.options)
      .then(value => ({ value }), error => ({ error }));
    await f.entered;
    f.cancel(); f.release();
    const result = await pending;
    assert.equal(result.error?.code, 'SCENARIO_CANCELLED');
    assert.equal(result.error?.details.providerCalled, false);
    assert.equal(result.error?.details.retryOperation, false);
    assert.equal(f.state.stages.includes('execute'), false);
    assert.equal(f.state.effects, 0);
  });
}

test('cancellation after execute entry does not erase the actual successful response', { timeout: 10000 }, async t => {
  const f = fixture(t, { pauseAt: 'execute' });
  const pending = runGameCommand(f.root, 'input', f.input, f.options);
  await f.entered;
  assert.equal(f.state.effects, 1);
  f.cancel(); f.release();
  const result = await pending;
  assert.equal(result.exitCode, 0);
  assert.equal(result.value.result.effectCount, 1);
  assert.deepEqual(f.state.args, f.input, 'internal context never becomes an ordinary game argument');
  assert.equal('operationContext' in f.state.options, false);
});

test('failure after execute entry stays unknown and cannot become proven no-effect', { timeout: 10000 }, async t => {
  const f = fixture(t, { pauseAt: 'execute', throwAfterExecute: true });
  const pending = runGameCommand(f.root, 'input', f.input, f.options).then(value => ({ value }), error => ({ error }));
  await f.entered;
  f.cancel(); f.release();
  const result = await pending;
  assert.equal(f.state.effects, 1);
  assert.equal(result.error?.code, 'MUTATION_COMPLETION_UNKNOWN');
  assert.equal(result.error?.details.providerCalled, true);
  assert.equal(result.error?.details.operationOutcome, 'unknown');
  assert.equal(result.error?.details.retryOperation, false);
});

test('active operation context grants no project permission for input', async t => {
  const f = fixture(t, { allowInput: false });
  await assert.rejects(runGameCommand(f.root, 'input', f.input, f.options), caught =>
    caught.code === 'GAME_OPERATION_NOT_ALLOWED' && caught.details.providerCalled === false);
  assert.deepEqual(f.state.stages, []);
  assert.equal(f.state.effects, 0);
});

function controlledExecutionBudget() {
  let now = 0;
  const operationContext = createExecutionContext({ deadlineMs: 10 }, { now: () => now });
  return { operationContext, expire() { now = 10; } };
}

test('expired M12 Game context refuses before any project I/O', async t => {
  const f = fixture(t), clock = controlledExecutionBudget();
  clock.expire();
  let io = 0;
  const spies = [
    t.mock.method(fs.realpathSync, 'native', () => { io += 1; throw new Error('Unexpected project resolution'); }),
    t.mock.method(fs, 'openSync', () => { io += 1; throw new Error('Unexpected project open'); }),
  ];
  try {
    await assert.rejects(runGameCommand(f.root, 'input', f.input,
      { ...f.options, operationContext: clock.operationContext }), caught =>
      caught.code === 'RUN_DEADLINE_EXCEEDED' && caught.details.providerCalled === false &&
      caught.details.retryOperation === false);
  } finally { for (const spy of spies) spy.mock.restore(); }
  assert.equal(io, 0);
  assert.deepEqual(f.state.stages, []);
  assert.equal(f.state.effects, 0);
});

test('Game profile composition does not refresh the M12 budget during its actual read', async t => {
  const f = fixture(t), clock = controlledExecutionBudget();
  const profileFile = path.join(f.root, '.nomera-shift', 'profile.json');
  const open = fs.openSync, read = fs.readSync, lstat = fs.lstatSync, fstat = fs.fstatSync;
  let opens = 0, nestedDescriptor, expired = false;
  const afterExpiry = [];
  const spies = [
    t.mock.method(fs, 'openSync', function (file, ...args) {
      if (expired) afterExpiry.push('open');
      const descriptor = open.call(this, file, ...args);
      if (path.resolve(String(file)) === profileFile && ++opens === 2) nestedDescriptor = descriptor;
      return descriptor;
    }),
    t.mock.method(fs, 'readSync', function (descriptor, ...args) {
      if (expired) afterExpiry.push('read');
      const count = read.call(this, descriptor, ...args);
      if (!expired && descriptor === nestedDescriptor && count > 0) {
        expired = true;
        clock.expire();
      }
      return count;
    }),
    t.mock.method(fs, 'lstatSync', function (...args) {
      if (expired) afterExpiry.push('lstat');
      return lstat.apply(this, args);
    }),
    t.mock.method(fs, 'fstatSync', function (...args) {
      if (expired) afterExpiry.push('fstat');
      return fstat.apply(this, args);
    }),
  ];
  try {
    await assert.rejects(runGameCommand(f.root, 'input', f.input,
      { ...f.options, operationContext: clock.operationContext }),
    caught => caught.code === 'RUN_DEADLINE_EXCEEDED' && caught.details.providerCalled === false);
  } finally { for (const spy of spies) spy.mock.restore(); }
  assert.equal(opens, 2, 'Initial pin read is followed by the real M12 profile load.');
  assert.equal(expired, true);
  assert.deepEqual(afterExpiry, [], 'Only required descriptor close may follow expiry.');
  assert.deepEqual(f.state.stages, []);
  assert.equal(f.state.effects, 0);
});

for (const stage of ['import', 'factory', 'parse', 'validate']) {
  test(`M12 budget expiry during Game ${stage} preflight prevents execute`, { timeout: 10000 }, async t => {
    const f = fixture(t, { pauseAt: stage }), clock = controlledExecutionBudget();
    const options = { ...f.options, operationContext: clock.operationContext,
      ...(stage === 'parse' ? { argv: [JSON.stringify(f.input)] } : {}) };
    const pending = runGameCommand(f.root, 'input', f.input, options)
      .then(value => ({ value }), error => ({ error }));
    await f.entered;
    clock.expire(); f.release();
    const result = await pending;
    assert.equal(result.error?.code, 'RUN_DEADLINE_EXCEEDED');
    assert.equal(result.error?.details.providerCalled, false);
    assert.equal(result.error?.details.retryOperation, false);
    assert.equal(f.state.stages.includes('execute'), false);
    assert.equal(f.state.effects, 0);
  });
}

test('actual late Game execute success survives M12 expiry without leaking its context', { timeout: 10000 }, async t => {
  const f = fixture(t, { pauseAt: 'execute' }), clock = controlledExecutionBudget();
  const pending = runGameCommand(f.root, 'input', f.input,
    { ...f.options, operationContext: clock.operationContext });
  await f.entered;
  assert.equal(f.state.effects, 1);
  clock.expire(); f.release();
  const result = await pending;
  assert.equal(result.exitCode, 0);
  assert.equal(result.value.result.effectCount, 1);
  assert.deepEqual(f.state.args, f.input);
  assert.deepEqual(Object.keys(f.state.options).sort(), ['configuration', 'projectId', 'projectRoot']);
  assert.equal(Object.hasOwn(f.state.options, 'operationContext'), false);
  assert.equal(clock.operationContext.remainingMs(), 0);
});
