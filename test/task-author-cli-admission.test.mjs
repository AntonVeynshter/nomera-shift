import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';

const OWNER = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Admission owner' };
const CALLER = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Admission caller' };
const steadyContext = () => createExecutionContext({ deadlineMs: 1000 }, { now: () => 0 });

function fixture(t, { artifactDirectory = false } = {}) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-author-admission-')));
  assert.equal(fs.realpathSync.native(path.dirname(root)), parent);
  const handles = new Set();
  t.after(() => {
    const failures = [];
    for (const handle of handles) {
      try { handle.close(); handles.delete(handle); } catch (error) { failures.push(error); }
    }
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
    catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Owned admission fixture cleanup failed.');
  });
  const artifacts = path.join(root, 'configured-artifacts');
  if (artifactDirectory) fs.mkdirSync(artifacts);
  const profile = initializeProject(root, {
    id: 'author-admission-fixture',
    ...(artifactDirectory ? { artifactRoots: ['configured-artifacts'] } : {}),
  });
  const settings = taskStoreOptions(profile);
  const store = openStore({ ...settings, operationContext: steadyContext(), initialize: true,
    authorize: () => true });
  handles.add(store);
  assert.equal(fs.readFileSync(profile.dbPath).subarray(0, 16).toString(), 'SQLite format 3\0');
  const create = (input = {}) => {
    const receipt = store.createTask({
      id: randomUUID(), title: 'Admission task', source: 'fixture:admission',
      nextAction: 'Inspect the result.', acceptance: 'Inspect the native task.', ...input,
    }, { actor: OWNER, requestId: randomUUID() });
    assert.equal(receipt.target.kind, 'task');
    return store.getTask(receipt.target.id);
  };
  return { root, artifacts, profile, store, handles, create };
}

function editArgs(task, requestId, changes) {
  return ['task', 'edit', task.id,
    ...(requestId === undefined ? [] : ['--request-id', requestId]),
    '--revision', String(task.revision), '--unassigned',
    '--generation', String(task.assignmentGeneration), '--changes',
    typeof changes === 'string' ? changes : JSON.stringify(changes)];
}

function boundArgs(f, args) {
  return [...args, '--project', f.root, '--agent-id', CALLER.sessionUuid, '--agent', CALLER.name];
}

const events = f => f.store.events({ limit: 1000 }).items;
const snapshot = (f, id) => ({ task: f.store.getTask(id), events: events(f) });
const argvBytes = args => args.reduce((count, token) => count + Buffer.byteLength(token, 'utf8') + 1, 0);

// The native digest proves the original supplied operand without retaining a
// request body or rebuilding historical input from today's card.
function assertEditReceipt(f, requestId, original, input, actor = CALLER) {
  const receipt = f.store.getRequest(requestId);
  const intent = {
    projectId: f.profile.projectId, operation: 'edit', targetId: original.id,
    actor: { ...actor, role: null }, expectedRevision: original.revision,
    assignmentId: null, assignmentGeneration: original.assignmentGeneration, input,
  };
  const digest = createHash('sha256').update(canonicalJSON(intent)).digest('hex');
  assert.equal(receipt.requestId, requestId);
  assert.equal(receipt.operation, 'edit');
  assert.equal(receipt.digest, digest);
  assert.equal(receipt.result.digest, digest);
  assert.equal(receipt.result.requestId, requestId);
  assert.equal(receipt.result.operation, 'edit');
  assert.equal(receipt.result.actorId, actor.sessionUuid);
  assert.equal(receipt.result.projectId, f.profile.projectId);
  assert.deepEqual(receipt.result.target, { kind: 'task', id: original.id });
  assert.equal(receipt.result.revision, original.revision + 1);
  for (const value of [receipt, receipt.result])
    assert.equal(Object.hasOwn(value, 'request'), false);
  assert.equal(Object.hasOwn(receipt.result, 'task'), false);
  return receipt;
}

async function call(f, args, { cwd = f.root, env = {} } = {}) {
  const operationContext = steadyContext();
  const seen = { opens: 0, closes: 0, edits: [], outcomes: [] };
  const raw = await runCLI(args, {
    cwd, env, operationContext,
    inspect() { assert.fail('Admission controls must not inspect a run.'); },
    launch() { assert.fail('Admission controls must not launch a process.'); },
    openStore(options) {
      seen.opens++;
      assert.equal(options.initialize, false);
      assert.equal(options.operationContext, operationContext, 'Store receives the original M12 context.');
      // The actual CLI authorizer and selected SQLite options are retained.
      const real = openStore(options);
      f.handles.add(real);
      return { ...real,
        editTask(id, input, context, mutationOptions) {
          seen.edits.push({ id, input: structuredClone(input), context: structuredClone(context) });
          assert.deepEqual(mutationOptions, { includeOutcome: true });
          const outcome = real.editTask(id, input, context, mutationOptions);
          seen.outcomes.push(structuredClone(outcome));
          return outcome;
        },
        close() {
          seen.closes++;
          real.close();
          f.handles.delete(real);
        },
      };
    },
  });
  assert.equal(typeof raw.output, 'string');
  assert.equal(raw.output.endsWith('\n'), true);
  assert.ok(Buffer.byteLength(raw.output, 'utf8') <= 2048, raw.output);
  return { raw, reply: JSON.parse(raw.output), seen };
}

function oneEdit(result) {
  assert.deepEqual([result.seen.opens, result.seen.closes, result.seen.edits.length,
    result.seen.outcomes.length], [1, 1, 1, 1]);
}

function noStore(result) {
  assert.deepEqual([result.seen.opens, result.seen.closes, result.seen.edits.length,
    result.seen.outcomes.length], [0, 0, 0, 0]);
  assert.equal(result.reply.dispatched, false);
  assert.equal(result.reply.effect, 'absent');
  assert.equal(Object.hasOwn(result.reply, 'committed'), false);
}

// Observe actual owned-path operations; return the real results and errors unchanged.
// The positive calls below demonstrate that this observer sees real profile admission.
async function watchOwnedIO(f, invoke) {
  const names = ['existsSync', 'accessSync', 'openSync', 'readFileSync', 'writeFileSync',
    'mkdirSync', 'lstatSync', 'statSync', 'readdirSync', 'linkSync', 'renameSync', 'unlinkSync', 'rmSync'];
  const calls = [], originals = new Map();
  const owned = operand => {
    if (typeof operand !== 'string' && !Buffer.isBuffer(operand)) return false;
    const selected = path.resolve(String(operand));
    return selected === f.root || selected.startsWith(f.root + path.sep);
  };
  for (const name of names) {
    const original = fs[name];
    originals.set(name, original);
    fs[name] = function (...args) {
      if (owned(args[0]) || (['linkSync', 'renameSync'].includes(name) && owned(args[1]))) {
        calls.push({ name, path: String(args[0]) });
      }
      return Reflect.apply(original, this, args);
    };
  }
  const realpath = fs.realpathSync.native;
  fs.realpathSync.native = function (...args) {
    if (owned(args[0])) calls.push({ name: 'realpathSync.native', path: String(args[0]) });
    return Reflect.apply(realpath, this, args);
  };
  syncBuiltinESMExports();
  try { return { result: await invoke(), calls }; }
  finally {
    fs.realpathSync.native = realpath;
    for (const [name, original] of originals) fs[name] = original;
    syncBuiltinESMExports();
  }
}

test('author CLI preserves fitting raw native200 identities and its generated recovery key', { concurrency: false }, async t => {
  const f = fixture(t);
  const taskPrefix = ' task"\\\n';
  const requestPrefix = ' request"\\\t';
  const taskId = taskPrefix + 'T'.repeat(199 - taskPrefix.length) + ' ';
  const requestId = requestPrefix + 'R'.repeat(199 - requestPrefix.length) + ' ';
  assert.equal(taskId.length, 200);
  assert.equal(requestId.length, 200);
  assert.notEqual(taskId, taskId.trim());
  assert.notEqual(requestId, requestId.trim());
  const task = f.create({ id: taskId });
  const changes = { title: 'Native200 identity retained' };
  const args = boundArgs(f, editArgs(task, requestId, changes));
  const before = events(f);
  const fresh = await call(f, args);
  assert.equal(fresh.raw.exitCode, 0, fresh.raw.output);
  oneEdit(fresh);
  assert.equal(fresh.reply.requestId, requestId);
  assert.equal(fresh.reply.taskId, taskId);
  const receipt = assertEditReceipt(f, requestId, task, changes);
  assert.deepEqual(receipt.result, fresh.seen.outcomes[0].result);
  assert.equal(receipt.result.requestId, requestId);
  assert.equal(receipt.result.target.id, taskId);
  assert.equal(fresh.reply.revision, receipt.result.revision);
  assert.equal(fresh.reply.eventSeq, receipt.result.eventSeq);
  assert.equal(events(f).length, before.length + 1);
  const after = snapshot(f, taskId);
  const replay = await call(f, args);
  assert.equal(replay.raw.exitCode, 0, replay.raw.output);
  oneEdit(replay);
  assert.equal(replay.reply.replayed, true);
  assert.equal(replay.reply.requestId, requestId);
  assert.equal(replay.reply.taskId, taskId);
  assert.equal(replay.reply.eventSeq, receipt.result.eventSeq);
  assert.deepEqual(f.store.getRequest(requestId), receipt);
  assert.deepEqual(snapshot(f, taskId), after);

  const generatedTask = f.create();
  const generatedChanges = { source: 'fixture:generated-recovery-key' };
  const generatedBefore = events(f);
  const generated = await call(f, boundArgs(f, editArgs(generatedTask, undefined, generatedChanges)));
  assert.equal(generated.raw.exitCode, 0, generated.raw.output);
  oneEdit(generated);
  const key = generated.reply.requestId;
  assert.match(key, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.equal(generated.seen.edits[0].context.requestId, key);
  assert.equal(generated.seen.outcomes[0].result.requestId, key);
  const generatedReceipt = assertEditReceipt(f, key, generatedTask, generatedChanges);
  assert.deepEqual(generatedReceipt.result, generated.seen.outcomes[0].result);
  assert.equal(events(f).length, generatedBefore.length + 1, 'One omitted key produces one native event.');
  const generatedAfter = snapshot(f, generatedTask.id);
  const generatedReplay = await call(f, boundArgs(f, editArgs(generatedTask, key, generatedChanges)));
  assert.equal(generatedReplay.raw.exitCode, 0, generatedReplay.raw.output);
  assert.equal(generatedReplay.reply.replayed, true);
  assert.equal(generatedReplay.reply.requestId, key);
  assert.deepEqual(f.store.getRequest(key), generatedReceipt);
  assert.deepEqual(snapshot(f, generatedTask.id), generatedAfter);
});

test('author CLI admits exactly 65536 UTF-8 argv bytes and refuses one more before profile or Store', { concurrency: false }, async t => {
  const f = fixture(t);
  const task = f.create();
  const requestId = randomUUID();
  const changes = { title: 'Boundary Ø😀' };
  const args = boundArgs(f, editArgs(task, requestId, changes));
  const changesIndex = args.indexOf('--changes') + 1;
  const padding = 65536 - argvBytes(args);
  assert.ok(padding > 0);
  args[changesIndex] += ' '.repeat(padding);
  assert.equal(argvBytes(args), 65536);
  assert.ok(args.reduce((count, token) => count + token.length + 1, 0) < 65536,
    'The positive boundary distinguishes UTF-8 bytes from UTF-16 length.');
  assert.deepEqual(JSON.parse(args[changesIndex]), changes);
  const exact = await watchOwnedIO(f, () => call(f, args));
  assert.equal(exact.result.raw.exitCode, 0, exact.result.raw.output);
  oneEdit(exact.result);
  assert.ok(exact.calls.some(item => item.path === f.profile.profileFile));
  assert.equal(f.store.getTask(task.id).title, changes.title);
  const receipt = assertEditReceipt(f, requestId, task, changes);
  const after = snapshot(f, task.id);
  const oversized = [...args];
  oversized[changesIndex] += ' ';
  assert.equal(argvBytes(oversized), 65537);
  const refusal = await watchOwnedIO(f, () => call(f, oversized));
  assert.equal(refusal.result.raw.exitCode, 1);
  assert.equal(refusal.result.reply.error.code, 'ARGUMENT_TOO_LARGE');
  noStore(refusal.result);
  assert.deepEqual(refusal.calls, [], 'Aggregate admission must precede project filesystem access.');
  assert.deepEqual(f.store.getRequest(requestId), receipt);
  assert.deepEqual(snapshot(f, task.id), after);
});

test('ordinary task argv shares the UTF-8 cap before project access, including aggregate operands', { concurrency: false }, async t => {
  const f = fixture(t);
  const task = f.create();
  const requestId = randomUUID();
  const args = boundArgs(f, ['task', 'comment', task.id, '--request-id', requestId, '--text', '']);
  const index = args.indexOf('--text') + 1;
  const room = 65536 - argvBytes(args);
  args[index] = '◆'.repeat(Math.floor(room / 3)) + 'x'.repeat(room % 3);
  assert.equal(argvBytes(args), 65536);
  const before = events(f).length;
  const accepted = await call(f, args);
  assert.equal(accepted.raw.exitCode, 0, accepted.raw.output);
  // The native digest proves the original supplied text without a retained request body.
  const receipt = f.store.getRequest(requestId);
  const digest = createHash('sha256').update(canonicalJSON({
    projectId: f.profile.projectId, operation: 'comment', targetId: task.id,
    actor: { ...CALLER, role: null }, expectedRevision: task.revision, assignmentId: null,
    input: { text: args[index], kind: 'note' },
  })).digest('hex');
  assert.equal(receipt.digest, digest);
  assert.equal(receipt.result.digest, digest);
  const replay = await call(f, args);
  assert.equal(replay.reply.replayed, true);
  assert.equal(events(f).length, before + 1);

  const current = f.store.getTask(task.id);
  f.store.claimTask(task.id, {}, { actor: CALLER, requestId: randomUUID(),
    expectedRevision: current.revision, assignmentId: null, assignmentGeneration: current.assignmentGeneration });
  const original = snapshot(f, task.id);
  const larger = [...args];
  const fresh = randomUUID();
  larger[larger.indexOf('--request-id') + 1] = fresh;
  larger[index] += '!';
  assert.equal(argvBytes(larger), 65537);
  for (const oversized of [
    larger,
    boundArgs(f, ['task', 'create', '--title', 'Oversized', '--acceptance', '◆'.repeat(22000)]),
    boundArgs(f, ['task', 'renew', task.id, '--progress', '◆'.repeat(8000),
      '--evidence', '◆'.repeat(8000), '--next', '◆'.repeat(8000)]),
  ]) {
    assert.ok(argvBytes(oversized) > 65536);
    const denied = await watchOwnedIO(f, () => call(f, oversized));
    assert.equal(denied.result.raw.exitCode, 1);
    assert.equal(denied.result.reply.error.code, 'ARGUMENT_TOO_LARGE');
    assert.equal(denied.result.seen.opens, 0);
    assert.deepEqual(denied.calls, []);
    assert.equal(f.store.getRequest(fresh), null);
    assert.deepEqual(snapshot(f, task.id), original);
  }
});

test('substantive native edits retain configured artifact admission and have no effect when it is missing', { concurrency: false }, async t => {
  const f = fixture(t, { artifactDirectory: true });
  const task = f.create();
  const baselineChanges = { criterion: 'Inspect the changed native acceptance criterion.' };
  const baseline = await call(f, boundArgs(f, editArgs(task, randomUUID(), baselineChanges)));
  assert.equal(baseline.raw.exitCode, 0, baseline.raw.output);
  oneEdit(baseline);
  const current = f.store.getTask(task.id);
  assert.equal(current.acceptance.criterion, baselineChanges.criterion);
  const profileBytes = fs.readFileSync(f.profile.profileFile);
  fs.rmdirSync(f.artifacts);
  assert.deepEqual(fs.readFileSync(f.profile.profileFile), profileBytes,
    'Only the configured directory was removed; the real profile is unchanged.');
  const requestId = randomUUID();
  const changes = { criterion: 'Retain this second valid native acceptance criterion.' };
  const args = boundArgs(f, editArgs(current, requestId, changes));
  const before = snapshot(f, task.id);
  const blocked = await watchOwnedIO(f, () => call(f, args));
  assert.equal(blocked.result.raw.exitCode, 1);
  assert.equal(blocked.result.reply.error.code, 'LOCAL_IO_ENOENT');
  assert.equal(blocked.result.reply.requestId, requestId);
  assert.equal(blocked.result.reply.taskId, task.id);
  noStore(blocked.result);
  assert.ok(blocked.calls.some(item => item.path === f.artifacts));
  assert.equal(f.store.getRequest(requestId), null);
  assert.deepEqual(snapshot(f, task.id), before);
  assert.deepEqual(fs.readFileSync(f.profile.profileFile), profileBytes);
  assert.equal(fs.existsSync(f.artifacts), false);

  fs.mkdirSync(f.artifacts);
  const accepted = await call(f, args);
  assert.equal(accepted.raw.exitCode, 0, accepted.raw.output);
  oneEdit(accepted);
  const receipt = assertEditReceipt(f, requestId, current, changes);
  assert.equal(f.store.getTask(task.id).acceptance.criterion, changes.criterion);
  assert.equal(receipt.result.revision, current.revision + 1);
  assert.equal(events(f).length, before.events.length + 1,
    'The exact previously refused operand is a valid native edit after the real prerequisite is restored.');
});

test('explicit empty project or actor flags refuse before fallback while absent flags retain ordinary defaults', { concurrency: false }, async t => {
  const f = fixture(t);
  const task = f.create();
  const env = { NOMERA_SHIFT_SESSION_ID: CALLER.sessionUuid.toUpperCase(), NOMERA_SHIFT_AGENT: 'Environment caller' };
  const before = snapshot(f, task.id);
  for (const [flag, code] of [
    ['project', 'ARGUMENT_INVALID'], ['agent-id', 'AGENT_ID_REQUIRED'], ['agent', 'AGENT_NAME_INVALID'],
  ]) {
    const requestId = randomUUID();
    const selected = { project: f.root, 'agent-id': OWNER.sessionUuid, agent: OWNER.name, [flag]: '' };
    const args = [...editArgs(task, requestId, { priority: 2 }),
      ...Object.entries(selected).map(([name, value]) => '--' + name + '=' + value)];
    const refused = await watchOwnedIO(f, () => call(f, args, { env }));
    assert.equal(refused.result.raw.exitCode, 1, flag);
    assert.equal(refused.result.reply.error.code, code, flag);
    assert.equal(refused.result.reply.requestId, requestId);
    assert.equal(refused.result.reply.taskId, task.id);
    noStore(refused.result);
    assert.deepEqual(refused.calls, [], flag + ' must be checked before project filesystem access.');
    assert.equal(f.store.getRequest(requestId), null);
    assert.deepEqual(snapshot(f, task.id), before);
  }

  const cwd = path.join(f.root, 'working-directory');
  fs.mkdirSync(cwd);
  const environmentId = randomUUID();
  const environment = await watchOwnedIO(f, () => call(f,
    editArgs(task, environmentId, { source: 'fixture:cwd-and-environment' }), { cwd, env }));
  assert.equal(environment.result.raw.exitCode, 0, environment.result.raw.output);
  oneEdit(environment.result);
  assert.ok(environment.calls.some(item => item.path === f.profile.profileFile));
  assertEditReceipt(f, environmentId, task, { source: 'fixture:cwd-and-environment' },
    { sessionUuid: CALLER.sessionUuid, name: env.NOMERA_SHIFT_AGENT });
  const current = f.store.getTask(task.id);
  const sessionId = randomUUID();
  const session = await call(f, editArgs(current, sessionId, { next: 'Inspect the session-default actor.' }),
    { cwd, env: { NOMERA_SHIFT_SESSION_ID: CALLER.sessionUuid } });
  assert.equal(session.raw.exitCode, 0, session.raw.output);
  oneEdit(session);
  assertEditReceipt(f, sessionId, current, { nextAction: 'Inspect the session-default actor.' },
    { sessionUuid: CALLER.sessionUuid, name: 'session-' + CALLER.sessionUuid.slice(0, 8) });
  assert.equal(f.store.getTask(task.id).nextAction, 'Inspect the session-default actor.');
});
