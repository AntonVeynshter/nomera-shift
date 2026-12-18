import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { createGameTestCheckpoint } from '../src/game-test-checkpoint.mjs';
import { runGameCLI } from '../src/game-cli.mjs';

const actor = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'checkpoint-budget-writer' };
const input = {
  taskId: 'checkpoint-budget-task', sessionId: 'checkpoint-budget-session',
  lastStep: 'Reached the existing scene.', nextAction: 'Inspect the existing state.',
};
const statusArgs = { view: 'sessions', offset: 0, limit: 8 };
const providerSource = [
  "import fs from 'node:fs';",
  'export const gameProviderApiVersion = 1;',
  'export function createGameProvider({configuration:c}) { return {',
  "parse(){throw Object.assign(new Error('Unexpected CLI parser'),{code:'GAME_ARGUMENTS_INVALID'});},",
  'validate(operation,args){',
  " if(operation!=='status'||!args||Object.keys(args).some(k=>!['view','offset','limit'].includes(k)))",
  "  throw Object.assign(new Error('Unexpected operation'),{code:'GAME_ARGUMENTS_INVALID'});",
  ' return {...args};',
  '},',
  'describe(){return [];},',
  'async execute(operation,args){',
  " fs.appendFileSync(c.log,JSON.stringify({operation,args})+'\\n');",
  " return {code:0,text:'status',structuredContent:c.status};",
  '}',
  '}; }',
].join('\n');

function fixture(t) {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-checkpoint-native-budget-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const privateRoot = path.join(root, '.nomera-shift');
  fs.mkdirSync(privateRoot);
  const providerFile = path.join(root, 'provider.mjs');
  fs.writeFileSync(providerFile, providerSource);
  const log = path.join(root, 'provider-calls.jsonl');
  const profileFile = path.join(privateRoot, 'profile.json');
  fs.writeFileSync(profileFile, JSON.stringify({
    schemaVersion: 1, projectId: 'checkpoint-native-budget',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper.exe') },
    artifactRoots: ['.'],
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: { allowWaitRelease: false },
    game: {
      adapter: 'module', module: 'provider.mjs',
      sha256: createHash('sha256').update(providerSource).digest('hex'),
      operations: ['status'],
      configuration: { log, status: {
        schema: 'shift.game-status.v1',
        sessions: [{
          sessionId: input.sessionId, pid: 4242, birth: 'checkpoint-budget-birth',
          profileId: 'checkpoint-budget-profile',
          recordedAgentId: '33333333-3333-4333-8333-333333333333',
          targetId: 'checkpoint-budget-target', runtime: 'cdp',
          recordedStatus: 'ready', processIdentityVerified: true,
        }],
      } },
    },
  }));
  const contextFile = path.join(root, 'context.json');
  fs.writeFileSync(contextFile, JSON.stringify(input));
  const checkpointDirectory = path.join(privateRoot, 'game-checkpoints');
  const checkpointFile = id => path.join(checkpointDirectory, id + '.json');
  const calls = () => fs.existsSync(log)
    ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  const noTaskStore = () => {
    assert.equal(fs.existsSync(path.join(privateRoot, 'coordination.sqlite')), false);
    assert.equal(fs.existsSync(path.join(root, 'missing-helper.exe')), false);
  };
  return { root, profileFile, contextFile, log, checkpointDirectory, checkpointFile, calls, noTaskStore };
}

function controlledBudget(initial = 1000) {
  let remaining = initial, checks = 0, expiredChecks = 0;
  const context = Object.freeze({
    remainingMs() {
      assert.equal(this, context, 'The original context remains the receiver of its clock.');
      checks += 1;
      if (remaining === 0) expiredChecks += 1;
      return remaining;
    },
  });
  return {
    context,
    expire() { remaining = 0; },
    get expired() { return remaining === 0; },
    get checks() { return checks; },
    get expiredChecks() { return expiredChecks; },
  };
}

// Observe actual owned filesystem calls. Every hook delegates to the original;
// expiry is injected only after the selected real operation has returned.
function traceOwnedIO(f, budget, { after = () => {}, finalFile } = {}) {
  const restorers = [], descriptors = new Map(), late = [], cleanup = [];
  let compositeReadDepth = 0, restored = false;
  const owned = file => file === f.root || file?.startsWith(f.root + path.sep);
  const fileFor = value => {
    if (typeof value === 'number') return descriptors.get(value);
    if (Buffer.isBuffer(value)) value = value.toString();
    return typeof value === 'string' ? path.resolve(value) : undefined;
  };
  const note = (kind, file, permittedCleanup = false) => {
    if (!owned(file) || !budget.expired) return;
    const entry = { kind, path: path.relative(f.root, file) };
    (permittedCleanup ? cleanup : late).push(entry);
  };
  const patch = (object, name, make) => {
    const original = object[name];
    object[name] = make(original);
    restorers.unshift(() => { object[name] = original; });
  };
  const regular = (name, kind, pathIndex = 0) => patch(fs, name, original => function (...args) {
    const file = fileFor(args[pathIndex]);
    note(kind, file);
    const result = original.apply(this, args);
    after(kind, file, result, compositeReadDepth);
    return result;
  });

  for (const [name, kind] of [
    ['existsSync', 'exists'], ['lstatSync', 'lstat'], ['statSync', 'stat'],
    ['mkdirSync', 'mkdir'], ['writeFileSync', 'write-file'],
    ['appendFileSync', 'append-file'], ['writeSync', 'write'], ['fsyncSync', 'fsync'],
  ]) regular(name, kind);

  patch(fs.realpathSync, 'native', original => function (...args) {
    const file = fileFor(args[0]);
    note('realpath', file);
    const result = original.apply(this, args);
    after('realpath', file, result, compositeReadDepth);
    return result;
  });
  patch(fs, 'openSync', original => function (...args) {
    const file = fileFor(args[0]);
    note('open', file);
    const descriptor = original.apply(this, args);
    if (owned(file)) descriptors.set(descriptor, file);
    after('open', file, descriptor, compositeReadDepth);
    return descriptor;
  });
  patch(fs, 'closeSync', original => function (descriptor, ...args) {
    const file = descriptors.get(descriptor);
    note('close', file, true);
    try { return original.call(this, descriptor, ...args); }
    finally { descriptors.delete(descriptor); }
  });
  regular('fstatSync', 'fstat');
  patch(fs, 'readSync', original => function (...args) {
    const file = fileFor(args[0]);
    note('read', file);
    const result = original.apply(this, args);
    after('read', file, result, compositeReadDepth);
    return result;
  });
  patch(fs, 'readFileSync', original => function (...args) {
    const file = fileFor(args[0]);
    note('read-file', file);
    compositeReadDepth += 1;
    let result;
    try { result = original.apply(this, args); }
    finally { compositeReadDepth -= 1; }
    after('read-file', file, result, compositeReadDepth);
    return result;
  });
  patch(fs, 'renameSync', original => function (from, to) {
    const file = fileFor(to);
    note('rename', file);
    const result = original.call(this, from, to);
    after('rename', file, result, compositeReadDepth);
    return result;
  });
  patch(fs, 'unlinkSync', original => function (target) {
    const file = fileFor(target);
    const ownPublicationCleanup = finalFile && (
      file === finalFile + '.lock' ||
      (path.dirname(file ?? '') === path.dirname(finalFile) &&
       path.basename(file ?? '').startsWith('.' + path.basename(finalFile) + '.') &&
       path.basename(file ?? '').endsWith('.tmp'))
    );
    note('unlink', file, Boolean(ownPublicationCleanup));
    return original.call(this, target);
  });
  return {
    late, cleanup, descriptors,
    restore() {
      if (restored) return;
      restored = true;
      for (const restore of restorers) restore();
    },
  };
}

async function capture(invoke) {
  try { return { value: await invoke() }; }
  catch (error) { return { error }; }
}

function assertNoPublication(f, id) {
  assert.equal(fs.existsSync(f.checkpointFile(id)), false);
  assert.equal(fs.existsSync(f.checkpointDirectory), false);
  f.noTaskStore();
}

test('native checkpoint create rejects an already expired original context before profile, provider or write', async t => {
  const f = fixture(t), id = randomUUID(), budget = controlledBudget(0);
  const trace = traceOwnedIO(f, budget, { finalFile: f.checkpointFile(id) });
  let result;
  try {
    result = await capture(() => createGameTestCheckpoint(f.root, input, {
      actor, requestId: id, operationContext: budget.context,
    }));
  } finally { trace.restore(); }
  assert.equal(result.error?.code, 'RUN_DEADLINE_EXCEEDED');
  assert.ok(budget.expiredChecks > 0);
  assert.deepEqual(trace.late, []);
  assert.equal(trace.descriptors.size, 0);
  assert.deepEqual(f.calls(), []);
  assertNoPublication(f, id);
});

test('native checkpoint create stops after an actual profile read exhausts the original context', async t => {
  const f = fixture(t), id = randomUUID(), budget = controlledBudget();
  let profileReadCompleted = 0;
  const trace = traceOwnedIO(f, budget, {
    finalFile: f.checkpointFile(id),
    after(kind, file, result, compositeDepth) {
      const completedRead = kind === 'read-file' ||
        (kind === 'read' && result > 0 && compositeDepth === 0);
      if (file === f.profileFile && completedRead && profileReadCompleted === 0) {
        profileReadCompleted += 1;
        budget.expire();
      }
    },
  });
  let result;
  try {
    result = await capture(() => createGameTestCheckpoint(f.root, input, {
      actor, requestId: id, operationContext: budget.context,
    }));
  } finally { trace.restore(); }
  assert.equal(profileReadCompleted, 1, 'The refusal follows a real profile data read.');
  assert.equal(result.error?.code, 'RUN_DEADLINE_EXCEEDED');
  assert.ok(budget.expiredChecks > 0);
  assert.deepEqual(trace.late, [], 'No later observation or write may start after the completed read.');
  assert.equal(trace.descriptors.size, 0, 'Opened owned descriptors must still close.');
  assert.deepEqual(f.calls(), []);
  assertNoPublication(f, id);
});

test('native checkpoint create preserves expiry after one actual status observation and does not publish', async t => {
  const f = fixture(t), id = randomUUID(), budget = controlledBudget();
  let statusCompleted = 0;
  const trace = traceOwnedIO(f, budget, {
    finalFile: f.checkpointFile(id),
    after(kind, file) {
      if (kind === 'append-file' && file === f.log) {
        statusCompleted += 1;
        budget.expire();
      }
    },
  });
  let result;
  try {
    result = await capture(() => createGameTestCheckpoint(f.root, input, {
      actor, requestId: id, operationContext: budget.context,
    }));
  } finally { trace.restore(); }
  assert.equal(statusCompleted, 1);
  assert.deepEqual(f.calls(), [{ operation: 'status', args: statusArgs }]);
  assert.equal(result.error?.code, 'RUN_DEADLINE_EXCEEDED');
  assert.ok(budget.expiredChecks > 0, 'Native code checks the same supplied clock after observation.');
  assert.deepEqual(trace.late, [], 'An expired status observation cannot trigger checkpoint publication.');
  assert.equal(trace.descriptors.size, 0);
  assertNoPublication(f, id);
});

test('ordinary checkpoint CLI forwards the original context through the real native status observation', async t => {
  const f = fixture(t), id = randomUUID(), budget = controlledBudget();
  let statusCompleted = 0;
  const trace = traceOwnedIO(f, budget, {
    finalFile: f.checkpointFile(id),
    after(kind, file) {
      if (kind === 'append-file' && file === f.log) {
        statusCompleted += 1;
        budget.expire();
      }
    },
  });
  let result;
  try {
    result = await runGameCLI({
      positional: ['game', 'checkpoint', 'create'],
      flags: { project: f.root, 'context-file': f.contextFile, 'request-id': id,
        'agent-id': actor.sessionUuid, agent: actor.name },
    }, { cwd: f.root, env: {}, operationContext: budget.context });
  } finally { trace.restore(); }
  assert.equal(statusCompleted, 1, 'Discovery and context-file reads succeeded before actual provider entry.');
  assert.deepEqual(f.calls(), [{ operation: 'status', args: statusArgs }]);
  assert.equal(result.exitCode, 1);
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
  const value = JSON.parse(result.output);
  assert.equal(value.error.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(value.requestId, id);
  assert.equal(value.retryOperation, false);
  assert.equal(value.createInvoked, true);
  assert.ok(budget.expiredChecks > 0);
  assert.deepEqual(trace.late, []);
  assert.equal(trace.descriptors.size, 0);
  assertNoPublication(f, id);
});

test('checkpoint publication retains its real reference when the original budget expires after rename', async t => {
  const f = fixture(t), id = randomUUID(), budget = controlledBudget();
  const finalFile = f.checkpointFile(id);
  let publications = 0;
  const trace = traceOwnedIO(f, budget, {
    finalFile,
    after(kind, file) {
      if (kind === 'rename' && file === finalFile) {
        publications += 1;
        budget.expire();
      }
    },
  });
  let result;
  try {
    result = await capture(() => createGameTestCheckpoint(f.root, input, {
      actor, requestId: id, operationContext: budget.context,
    }));
  } finally { trace.restore(); }
  assert.equal(publications, 1, 'The actual native rename completed before expiry.');
  assert.equal(result.error?.code, 'GAME_CHECKPOINT_SAVE_UNVERIFIED');
  assert.equal(result.error.details.requestId, id);
  assert.equal(result.error.details.checkpointWriteAttempted, true);
  assert.equal(result.error.details.checkpointPublished, true);
  assert.equal(result.error.details.retryOperation, false);
  assert.match(result.error.details.reference, new RegExp('^game-checkpoint:' + id + ':[a-f0-9]{64}$'));
  assert.deepEqual(trace.late, [], 'No verification read or new write is allowed after publication expiry.');
  assert.equal(trace.descriptors.size, 0);
  const record = JSON.parse(fs.readFileSync(finalFile, 'utf8'));
  assert.equal(record.id, id);
  assert.equal(record.projectId, 'checkpoint-native-budget');
  assert.equal(result.error.details.reference, 'game-checkpoint:' + id + ':' + record.sha256);
  assert.deepEqual(fs.readdirSync(f.checkpointDirectory), [id + '.json'],
    'Only the published record remains; owned reservation and temporary files are cleaned.');
  assert.deepEqual(f.calls(), [{ operation: 'status', args: statusArgs }]);
  f.noTaskStore();
});
