import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import * as actualProfile from '../src/profile-composition.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

let active;
const discoveryMock = mock.module('../src/profile-composition.mjs', {
  namedExports: {
    ...actualProfile,
    discoverProject(cwd, project, options, runtime) {
      const fixture = active;
      assert.ok(fixture, 'Discovery belongs to the owned fixture.');
      fixture.discoveries++;
      assert.strictEqual(runtime.operationContext, fixture.context);
      assert.equal(fixture.context.remainingMs(), 10);
      const profile = actualProfile.discoverProject(cwd, project, options, runtime);
      assert.equal(profile.projectId, 'checkpoint-profile-budget-review');
      fixture.completedDiscoveries++;
      fixture.clock = 10;
      fixture.monitor = true;
      return profile;
    },
  },
});
after(() => discoveryMock.restore());
const { runCLI } = await import('../src/cli.mjs');

const actor = '11111111-1111-4111-8111-111111111111';
const requestId = '44444444-4444-4444-8444-444444444444';
// The existing checkpoint-CLI fixture's inert provider shape. It must not be invoked.
const providerSource = [
  "import fs from 'node:fs';",
  'export const gameProviderApiVersion=1;',
  'export function createGameProvider({configuration:c}){return {',
  'parse(_operation,args){return args;},validate(_operation,args){return args;},describe(){return [];},',
  "async execute(operation,args){fs.appendFileSync(c.log,JSON.stringify({operation,args})+'\\n');",
  "return {code:0,text:'status',structuredContent:{schema:'shift.game-status.v1',sessions:[",
  "{sessionId:'game-one',pid:4242,birth:'birth-exact',profileId:'profile-one',recordedAgentId:'33333333-3333-4333-8333-333333333333',",
  "targetId:'page-one',runtime:'cdp',recordedStatus:'ready',processIdentityVerified:true}]}};}",
  '};}',
].join('\n');

test('checkpoint create admits no new profile-pin I/O after completed discovery exhausts its parent budget',
  { timeout: 10000 }, async t => {
    const parent = path.resolve(import.meta.dirname, '..', '..');
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'm13-checkpoint-profile-budget-')));
    const profileFile = path.join(root, '.nomera-shift', 'profile.json');
    const contextFile = path.join(root, 'context.json');
    const providerFile = path.join(root, 'provider.mjs');
    const providerLog = path.join(root, 'provider-calls.jsonl');
    const fixture = { clock: 0, monitor: false, discoveries: 0, completedDiscoveries: 0,
      healthyProfileReads: 0, storeOpens: 0 };
    fixture.context = createExecutionContext({ deadlineMs: 10 }, { now: () => fixture.clock });
    active = fixture;
    t.after(() => {
      active = undefined;
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    });
    fs.mkdirSync(path.join(root, '.nomera-shift'));
    fs.writeFileSync(providerFile, providerSource);
    fs.writeFileSync(profileFile, JSON.stringify({
      schemaVersion: 1, projectId: 'checkpoint-profile-budget-review',
      storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper.exe') },
      artifactRoots: ['.'], acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
      policy: {},
      game: { adapter: 'module', module: 'provider.mjs',
        sha256: createHash('sha256').update(providerSource).digest('hex'),
        operations: ['status'], configuration: { log: providerLog } },
    }));
    fs.writeFileSync(contextFile, JSON.stringify({
      taskId: 'game-test', sessionId: 'game-one',
      lastStep: 'Opened the menu.', nextAction: 'Inspect the scene transition.', notes: 'Owned synthetic context.',
    }));
    const beforeProfile = fs.readFileSync(profileFile);
    const io = { pathChecks: 0, profileOpens: 0, profileReads: 0, profileStats: 0,
      profileCloses: 0, contextOpens: 0, providerOpens: 0 };
    const descriptors = new Map(), expiredDescriptors = new Set(), spies = [];
    const inside = file => typeof file === 'string' &&
      (path.resolve(file) === root || path.resolve(file).startsWith(root + path.sep));
    const exact = (file, expected) => typeof file === 'string' && path.resolve(file) === expected;
    for (const [object, method] of [[fs, 'lstatSync'], [fs.realpathSync, 'native']]) {
      const original = object[method];
      spies.push(t.mock.method(object, method, function(file, ...args) {
        if (fixture.monitor && inside(file)) io.pathChecks++;
        return original.call(this, file, ...args);
      }));
    }
    const originalOpen = fs.openSync;
    spies.push(t.mock.method(fs, 'openSync', function(file, ...args) {
      if (fixture.monitor) {
        if (exact(file, profileFile)) io.profileOpens++;
        if (exact(file, contextFile)) io.contextOpens++;
        if (exact(file, providerFile)) io.providerOpens++;
      }
      const descriptor = originalOpen.call(this, file, ...args);
      if (exact(file, profileFile)) {
        descriptors.set(descriptor, true);
        if (fixture.monitor) expiredDescriptors.add(descriptor);
      }
      return descriptor;
    }));
    for (const [method, field] of [['readSync', 'profileReads'], ['fstatSync', 'profileStats']]) {
      const original = fs[method];
      spies.push(t.mock.method(fs, method, function(descriptor, ...args) {
        if (descriptors.has(descriptor)) {
          if (fixture.monitor) io[field]++;
          else if (method === 'readSync') fixture.healthyProfileReads++;
        }
        return original.call(this, descriptor, ...args);
      }));
    }
    const originalClose = fs.closeSync;
    spies.push(t.mock.method(fs, 'closeSync', function(descriptor, ...args) {
      if (expiredDescriptors.has(descriptor)) io.profileCloses++;
      try { return originalClose.call(this, descriptor, ...args); }
      finally { descriptors.delete(descriptor); expiredDescriptors.delete(descriptor); }
    }));
    let result;
    try {
      result = await runCLI(['game', 'checkpoint', 'create', '--project', root,
        '--context-file', contextFile, '--request-id', requestId,
        '--agent-id', actor, '--agent', 'checkpoint-profile-budget-review'], {
        cwd: root, env: {}, operationContext: fixture.context,
        openStore() { fixture.storeOpens++; throw new Error('Checkpoint review must not open task storage.'); },
      });
    } finally {
      fixture.monitor = false;
      for (const spy of spies.reverse()) spy.mock.restore();
    }
    const payload = JSON.parse(result.output);
    const providerCalls = fs.existsSync(providerLog)
      ? fs.readFileSync(providerLog, 'utf8').trim().split('\n').filter(Boolean).length : 0;
    t.diagnostic(JSON.stringify({ kind: 'm13-checkpoint-profile-budget-review',
      discoveries: fixture.discoveries, completedDiscoveries: fixture.completedDiscoveries,
      healthyProfileReads: fixture.healthyProfileReads, remainingMs: fixture.context.remainingMs(),
      publicError: payload.error?.code, createInvoked: payload.createInvoked,
      saveOutcome: payload.saveOutcome, storeOpens: fixture.storeOpens, providerCalls, io,
      ownedDescriptorsRemaining: descriptors.size }));
    assert.equal(fixture.discoveries, 1);
    assert.equal(fixture.completedDiscoveries, 1, 'The actual synchronous discovery completed before expiry.');
    assert.ok(fixture.healthyProfileReads > 0, 'Discovery read the valid fixture profile under the parent budget.');
    assert.equal(fixture.context.remainingMs(), 0);
    assert.equal(result.exitCode, 1);
    assert.equal(payload.error?.code, 'RUN_DEADLINE_EXCEEDED');
    assert.equal(payload.requestId, requestId);
    assert.equal(payload.retryOperation, false);
    assert.equal(payload.createInvoked, false);
    assert.equal(payload.saveOutcome, 'not-requested');
    assert.equal(fixture.storeOpens, 0);
    assert.equal(providerCalls, 0);
    assert.equal(io.contextOpens, 0);
    assert.equal(io.providerOpens, 0);
    assert.equal(descriptors.size, 0, 'Already opened descriptors must still close.');
    assert.equal(io.profileCloses, io.profileOpens, 'Required cleanup is not prohibited by expiry.');
    assert.deepEqual(fs.readFileSync(profileFile), beforeProfile);
    assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'coordination.sqlite')), false);
    assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'game-checkpoints')), false);
    assert.equal(io.pathChecks + io.profileOpens + io.profileReads + io.profileStats, 0,
      'After discovery returns with zero budget, a later profile-pin phase must refuse before new I/O.');
  });
