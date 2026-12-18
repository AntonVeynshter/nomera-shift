import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import * as actualProfile from '../src/profile-composition.mjs';
import * as actualExecution from '../src/execution-context.mjs';

let active;
const executionMock = mock.module('../src/execution-context.mjs', {
  namedExports: {
    ...actualExecution,
    requireExecutionBudget(context) {
      try { return actualExecution.requireExecutionBudget(context); }
      catch (error) {
        if (active && context === active.context && error.code === 'RUN_DEADLINE_EXCEEDED') {
          active.deadlineError ??= error;
        }
        throw error;
      }
    },
  },
});
const discoveryMock = mock.module('../src/profile-composition.mjs', {
  namedExports: {
    ...actualProfile,
    discoverProject(cwd, project, options, runtime) {
      assert.strictEqual(runtime.operationContext, active.context);
      const profile = actualProfile.discoverProject(cwd, project, options, runtime);
      active.discoveries++;
      active.afterDiscovery = true;
      return profile;
    },
  },
});
after(() => { discoveryMock.restore(); executionMock.restore(); });
const { runCLI } = await import('../src/cli.mjs');

const actor = '11111111-1111-4111-8111-111111111111';
const requestId = '44444444-4444-4444-8444-444444444444';
const providerSource = [
  "import fs from 'node:fs';",
  'export const gameProviderApiVersion=1;',
  'export function createGameProvider({configuration:c}){return {',
  'parse(_operation,args){return args;},validate(_operation,args){return args;},describe(){return [];},',
  "async execute(){fs.appendFileSync(c.log,'called');return {code:0,text:'status'};}",
  '};}',
].join('\n');

async function exerciseClose(t, phase) {
  const parent = path.resolve(import.meta.dirname, '..', '..');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'm13-checkpoint-close-budget-')));
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const contextFile = path.join(root, 'context.json');
  const providerFile = path.join(root, 'provider.mjs');
  const providerLog = path.join(root, 'provider-calls.log');
  const fixture = { clock: 0, afterDiscovery: false, discoveries: 0, triggers: 0,
    storeOpens: 0, closeFailures: 0 };
  fixture.context = actualExecution.createExecutionContext({ deadlineMs: 10 }, { now: () => fixture.clock });
  fixture.closeError = Object.assign(new Error('Injected close failure after the real descriptor close.'), { code: 'EIO' });
  active = fixture;
  t.after(() => {
    if (active === fixture) active = undefined;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  fs.writeFileSync(providerFile, providerSource);
  fs.writeFileSync(profileFile, JSON.stringify({
    schemaVersion: 1, projectId: 'checkpoint-close-budget',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper.exe') },
    artifactRoots: ['.'], acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: {},
    game: { adapter: 'module', module: 'provider.mjs',
      sha256: createHash('sha256').update(providerSource).digest('hex'),
      operations: ['status'], configuration: { log: providerLog } },
  }));
  fs.writeFileSync(contextFile, JSON.stringify({
    taskId: 'game-test', sessionId: 'game-one',
    lastStep: 'Opened the menu.', nextAction: 'Inspect the scene transition.',
  }));
  const beforeProfile = fs.readFileSync(profileFile), beforeContext = fs.readFileSync(contextFile);
  const descriptors = new Map(), spies = [], lateOperations = [];
  let opensAfterDiscovery = 0, closesAfterDiscovery = 0;
  const inside = file => typeof file === 'string' &&
    (path.resolve(file) === root || path.resolve(file).startsWith(root + path.sep));
  const record = operation => {
    if (fixture.afterDiscovery && fixture.clock === 10) lateOperations.push(operation);
  };
  const expire = () => { fixture.triggers++; fixture.clock = 10; };
  for (const [object, method] of [[fs, 'lstatSync'], [fs.realpathSync, 'native']]) {
    const original = object[method];
    spies.push(t.mock.method(object, method, function(file, ...args) {
      if (inside(file)) record(method);
      return original.call(this, file, ...args);
    }));
  }
  const originalOpen = fs.openSync;
  spies.push(t.mock.method(fs, 'openSync', function(file, ...args) {
    if (inside(file)) record('openSync');
    const descriptor = originalOpen.call(this, file, ...args);
    if (inside(file)) {
      const tracked = { file: path.resolve(file), afterDiscovery: fixture.afterDiscovery };
      descriptors.set(descriptor, tracked);
      if (tracked.afterDiscovery) opensAfterDiscovery++;
      if (phase === 'profile-close-error' && tracked.afterDiscovery && tracked.file === profileFile &&
          fixture.triggers === 0) expire();
    }
    return descriptor;
  }));
  for (const method of ['fstatSync', 'readSync']) {
    const original = fs[method];
    spies.push(t.mock.method(fs, method, function(descriptor, ...args) {
      const tracked = descriptors.get(descriptor);
      if (tracked) record(method);
      const result = original.call(this, descriptor, ...args);
      if (method === 'readSync' && phase === 'context-close-error' && tracked?.file === contextFile &&
          fixture.afterDiscovery && fixture.triggers === 0) {
        assert.ok(result > 0, 'Expiry follows a real admitted context read.');
        expire();
      }
      return result;
    }));
  }
  const originalClose = fs.closeSync;
  spies.push(t.mock.method(fs, 'closeSync', function(descriptor, ...args) {
    const tracked = descriptors.get(descriptor);
    const result = originalClose.call(this, descriptor, ...args);
    descriptors.delete(descriptor);
    if (tracked?.afterDiscovery) closesAfterDiscovery++;
    if (phase === 'context-close' && tracked?.afterDiscovery && tracked.file === contextFile &&
        fixture.triggers === 0) expire();
    const failingFile = phase === 'profile-close-error' ? profileFile : contextFile;
    if (phase !== 'context-close' && tracked?.afterDiscovery && tracked.file === failingFile &&
        fixture.clock === 10 && fixture.closeFailures === 0) {
      fixture.closeFailures++;
      throw fixture.closeError;
    }
    return result;
  }));
  let result;
  try {
    result = await runCLI(['game', 'checkpoint', 'create', '--project', root,
      '--context-file', contextFile, '--request-id', requestId, '--agent-id', actor], {
      cwd: root, env: {}, operationContext: fixture.context,
      openStore() { fixture.storeOpens++; throw new Error('Checkpoint must not open task storage.'); },
    });
  } finally {
    for (const spy of spies.reverse()) spy.mock.restore();
    active = undefined;
  }
  const payload = JSON.parse(result.output);
  t.diagnostic(JSON.stringify({ phase, discoveries: fixture.discoveries, triggers: fixture.triggers,
    closeFailures: fixture.closeFailures, remainingMs: fixture.context.remainingMs(),
    opensAfterDiscovery, closesAfterDiscovery, remainingDescriptors: descriptors.size, lateOperations,
    publicError: payload.error?.code, createInvoked: payload.createInvoked, saveOutcome: payload.saveOutcome }));
  assert.equal(fixture.discoveries, 1);
  assert.equal(fixture.triggers, 1);
  assert.equal(fixture.context.remainingMs(), 0);
  assert.equal(result.exitCode, 1);
  assert.equal(payload.error?.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(payload.requestId, requestId);
  assert.equal(payload.retryOperation, false);
  assert.equal(payload.createInvoked, false);
  assert.equal(payload.saveOutcome, 'not-requested');
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  assert.ok(actualExecution.isExecutionControlError(fixture.deadlineError));
  assert.deepEqual(lateOperations, []);
  assert.ok(opensAfterDiscovery > 0);
  assert.equal(closesAfterDiscovery, opensAfterDiscovery);
  assert.equal(descriptors.size, 0);
  assert.equal(fixture.storeOpens, 0);
  assert.equal(fs.existsSync(providerLog), false);
  assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'game-checkpoints')), false);
  assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'coordination.sqlite')), false);
  assert.deepEqual(fs.readFileSync(profileFile), beforeProfile);
  assert.deepEqual(fs.readFileSync(contextFile), beforeContext);
  if (phase === 'context-close') {
    assert.equal(fixture.closeFailures, 0);
    assert.equal(fixture.deadlineError.cleanupErrors, undefined);
  } else {
    assert.equal(fixture.closeFailures, 1);
    assert.deepEqual(fixture.deadlineError.cleanupErrors, [{
      phase: 'close', file: phase === 'profile-close-error' ? profileFile : contextFile,
      code: fixture.closeError.code, message: fixture.closeError.message,
    }]);
  }
}

test('checkpoint create refuses before API entry when the final context close exhausts its original budget',
  { timeout: 10000 }, async t => { await exerciseClose(t, 'context-close'); });

test('checkpoint reads retain the nominal deadline and both required-close failure facts',
  { timeout: 10000 }, async t => {
    await exerciseClose(t, 'profile-close-error');
    await exerciseClose(t, 'context-close-error');
  });
