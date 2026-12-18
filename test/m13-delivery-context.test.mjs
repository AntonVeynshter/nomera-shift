// Real M12 profile composition and a pinned local test provider.
// No Store, Beads helper or native provider process is opened by these fixtures.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createDeliveryCommand, runDeliveryCommand } from '../src/delivery.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { loadProject } from '../src/profile-composition.mjs';
import { ShiftError } from '../src/errors.mjs';

function fixture(t, { pauseAt, executionError } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-delivery-context-')));
  const key = 'deliveryContext_' + randomUUID().replaceAll('-', '');
  let now = 0, release, reached;
  const gate = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { reached = resolve; });
  const operationContext = createExecutionContext({ deadlineMs: 10 }, { now: () => now });
  const actor = { sessionUuid: randomUUID(), name: 'Delivery context fixture' };
  const input = { requestId: randomUUID() };
  const state = { stages: [], loads: [], effects: 0, request: null, context: null, pending: null, executionError,
    async at(stage) {
      state.stages.push(stage);
      if (stage === pauseAt) { reached(); await gate; }
    },
  };
  globalThis[key] = state;
  t.after(async () => {
    release();
    try { if (state.pending) await state.pending.catch(() => {}); }
    finally { delete globalThis[key]; fs.rmSync(root, { recursive: true, force: true }); }
  });
  const source = `const state = globalThis[${JSON.stringify(key)}];
await state.at('import');
export const deliveryApiVersion = 1;
export async function executeDelivery(request, context) {
  state.request = request; state.context = context; state.effects++;
  await state.at('execute');
  if (state.executionError) throw state.executionError;
  return { code: 0, text: 'Source fixture delivered once; nativeStarts=0' };
}
`;
  const module = path.join(root, 'provider.mjs');
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  fs.writeFileSync(module, source);
  fs.writeFileSync(path.join(root, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, projectId: 'delivery-context-fixture', artifactRoots: ['.'],
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'absent-helper.exe') },
    delivery: { adapter: 'module', module,
      sha256: createHash('sha256').update(source).digest('hex'),
      operations: ['release-prepare'], configuration: { channel: 'fixture', nested: { enabled: true } } },
  }) + '\n');
  // Setup obtains a real loaded identity. Each invocation still reloads the
  // current profile through the command's own M12 composition boundary.
  const profile = loadProject(root, { capability: 'delivery', });
  return { root, profile, actor, input, state, operationContext, entered, release,
    expire() { now = 10; },
    invoke(command = runDeliveryCommand) {
      state.pending = command(profile, 'release-prepare', input, { actor, operationContext });
      return state.pending;
    },
  };
}
function actualProfileCommand(f, afterLoad = () => {}) {
  return createDeliveryCommand({
    async loadCurrentProfile(root, runtime) {
      assert.equal(root, f.root);
      assert.equal(runtime.operationContext, f.operationContext);
      assert.deepEqual(Object.keys(runtime), ['operationContext']);
      f.state.loads.push(runtime.operationContext);
      const current = loadProject(root, { capability: 'delivery', }, runtime);
      afterLoad(f.state.loads.length);
      return current;
    },
  });
}
function assertExternalContext(f) {
  assert.deepEqual(f.state.request, { operation: 'release-prepare', input: f.input });
  assert.deepEqual(Object.keys(f.state.context).sort(), ['actor', 'configuration', 'project']);
  assert.deepEqual(f.state.context.project, { root: f.root, projectId: 'delivery-context-fixture' });
  assert.deepEqual(f.state.context.actor, f.actor);
  assert.deepEqual(f.state.context.configuration, { channel: 'fixture', nested: { enabled: true } });
  assert.equal(Object.isFrozen(f.state.context), true);
  assert.equal(Object.isFrozen(f.state.context.project), true);
  assert.equal(Object.isFrozen(f.state.context.actor), true);
  assert.equal(Object.isFrozen(f.state.context.configuration), true);
  assert.equal(Object.hasOwn(f.state.context, 'operationContext'), false);
}

test('expired M12 Delivery context refuses before project I/O or module import', async t => {
  const f = fixture(t);
  f.expire();
  let io = 0;
  const spies = [
    t.mock.method(fs.realpathSync, 'native', () => { io += 1; throw new Error('Unexpected project resolution'); }),
    t.mock.method(fs, 'openSync', () => { io += 1; throw new Error('Unexpected project open'); }),
  ];
  try {
    await assert.rejects(f.invoke(), caught =>
      caught instanceof ShiftError && caught.code === 'RUN_DEADLINE_EXCEEDED' &&
      caught.details.providerCalled === false && caught.details.moduleImportEntered === false &&
      caught.details.retryOperation === false);
  } finally { for (const spy of spies) spy.mock.restore(); }
  assert.equal(io, 0);
  assert.deepEqual(f.state.stages, []);
  assert.equal(f.state.effects, 0);
});

test('Delivery uses the same M12 context for both real profile loads and keeps it out of the provider API', async t => {
  const f = fixture(t);
  const result = await f.invoke(actualProfileCommand(f));
  assert.equal(result.code, 0);
  assert.equal(result.text, 'Source fixture delivered once; nativeStarts=0');
  assert.match(result.bindingId, /^[0-9a-f]{64}$/);
  assert.deepEqual(f.state.loads, [f.operationContext, f.operationContext]);
  assert.deepEqual(f.state.stages, ['import', 'execute']);
  assert.equal(f.state.effects, 1);
  assertExternalContext(f);
});

test('Delivery does not refresh the M12 budget after its first actual profile load', async t => {
  const f = fixture(t);
  await assert.rejects(f.invoke(actualProfileCommand(f, count => { if (count === 1) f.expire(); })), caught =>
    caught.code === 'RUN_DEADLINE_EXCEEDED' && caught.details.providerCalled === false &&
    caught.details.moduleImportEntered === false && caught.details.retryOperation === false);
  assert.deepEqual(f.state.loads, [f.operationContext]);
  assert.deepEqual(f.state.stages, []);
  assert.equal(f.state.effects, 0);
  assert.equal(f.operationContext.remainingMs(), 0);
});

test('Delivery expiry during actual pinned module import prevents dispatch and a fresh profile budget', { timeout: 10000 }, async t => {
  const f = fixture(t, { pauseAt: 'import' });
  const pending = f.invoke(actualProfileCommand(f)).then(value => ({ value }), error => ({ error }));
  await f.entered;
  f.expire(); f.release();
  const result = await pending;
  assert.equal(result.error?.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(result.error?.details.providerCalled, false);
  assert.equal(result.error?.details.moduleImportEntered, true);
  assert.equal(result.error?.details.retryOperation, false);
  assert.deepEqual(f.state.loads, [f.operationContext]);
  assert.deepEqual(f.state.stages, ['import']);
  assert.equal(f.state.effects, 0);
});

test('actual late Delivery execute success survives M12 expiry', { timeout: 10000 }, async t => {
  const f = fixture(t, { pauseAt: 'execute' });
  const pending = f.invoke();
  await f.entered;
  assert.equal(f.state.effects, 1);
  f.expire(); f.release();
  const result = await pending;
  assert.equal(result.code, 0);
  assert.equal(result.text, 'Source fixture delivered once; nativeStarts=0');
  assert.match(result.bindingId, /^[0-9a-f]{64}$/);
  assert.equal(f.state.effects, 1);
  assert.equal(f.operationContext.remainingMs(), 0);
  assertExternalContext(f);
});

test('nominal RUN failure after Delivery execute entry remains an unknown provider outcome', { timeout: 10000 }, async t => {
  const executionError = new ShiftError('RUN_DEADLINE_EXCEEDED', 'Source fixture expiry after entry.');
  const f = fixture(t, { pauseAt: 'execute', executionError });
  const pending = f.invoke(actualProfileCommand(f)).then(value => ({ value }), error => ({ error }));
  await f.entered;
  assert.equal(f.state.effects, 1);
  f.expire(); f.release();
  const result = await pending;
  assert.ok(result.error instanceof ShiftError);
  assert.equal(result.error.code, 'DELIVERY_OPERATION_OUTCOME_UNKNOWN');
  assert.equal(result.error.details.providerCalled, true);
  assert.equal(result.error.details.moduleImportEntered, true);
  assert.equal(result.error.details.dispatchResultReceived, false);
  assert.equal(result.error.details.operationOutcome, 'unknown');
  assert.equal(result.error.details.causeCode, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(result.error.details.retryOperation, false);
  assert.equal(result.error.details.requestId, f.input.requestId);
  assert.equal(result.error.details.jobId, 'rj1_' + f.input.requestId.replaceAll('-', ''));
  assert.deepEqual(f.state.loads, [f.operationContext, f.operationContext]);
  assert.equal(f.state.effects, 1);
  assertExternalContext(f);
});
