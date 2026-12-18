import { createExecutionContext } from '../src/execution-context.mjs';
import { ShiftError } from '../src/errors.mjs';
import { syncBuiltinESMExports } from 'node:module';

// Native short-receipt fixture/oracle migration below preserves the test's behavior.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';

const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Metadata owner' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Metadata caller' };
const context = (actor, task) => ({ actor, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});

// Only the holder and coordinators may edit, cancel or reopen work held by
// another session. Tests in which a non-holder changes
// held work name that session as a project coordinator in the trusted profile.
function coordinate(profile, actor) {
  const config = JSON.parse(fs.readFileSync(profile.profileFile, 'utf8'));
  config.policy = { ...config.policy, coordinatorSessionUuids: [actor.sessionUuid] };
  fs.writeFileSync(profile.profileFile, JSON.stringify(config) + '\n', 'utf8');
}

function fixture(t, { unusedArtifacts = false } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-metadata-cli-')));
  if (unusedArtifacts) fs.mkdirSync(path.join(root, 'unrelated-artifacts'));
  const profile = initializeProject(root, { id: 'metadata-cli-fixture',
    ...(unusedArtifacts ? { artifactRoots: ['unrelated-artifacts'] } : {}),
  });
  const settings = taskStoreOptions(profile), handles = [];
  const open = (extra = {}) => {
    const store = openStore({ ...settings, authorize: () => true, ...extra });
    handles.push(store);
    return store;
  };
  const store = open({ initialize: true });
  assert.equal(fs.readFileSync(profile.dbPath).subarray(0, 16).toString(), 'SQLite format 3\0');
  t.after(() => {
    for (const handle of handles) { try { handle.close(); } catch {} }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const create = (input = {}) => {
    const outcome = store.createTask({
      id: randomUUID(), title: 'Existing metadata', source: 'fixture:original-source',
      nextAction: 'Keep the original work.', acceptance: 'Keep the actual task and its evidence.', ...input,
    }, context(A), { includeOutcome: true });
    assert.equal(outcome.replayed, false, 'Bootstrap creates a fresh native task.');
    assert.equal(outcome.result.operation, 'create');
    assert.equal(outcome.result.revision, 1);
    return store.getTask(outcome.result.target.id); // Explicit CURRENT bootstrap observation.
  };
  const claim = (task, actor = A) => {
    const outcome = store.claimTask(task.id, {}, context(actor, task), { includeOutcome: true });
    assert.equal(outcome.replayed, false, 'Bootstrap claims the freshly observed task.');
    assert.deepEqual(outcome.result.target, { kind: 'task', id: task.id });
    return store.getTask(task.id); // Explicit CURRENT assignment observation, never a receipt snapshot.
  };
  const call = async (args, actor = A, extra = {}) => {
    const result = await runCLI([...args, '--project', root,
      '--agent-id', actor.sessionUuid, '--agent', actor.name], { cwd: root, env: {}, ...extra });
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048, result.output);
    assert.equal(result.output.endsWith('\n'), true);
    return { exitCode: result.exitCode, ...JSON.parse(result.output) };
  };
  return { root, profile, settings, handles, store, open, create, claim, call };
}

function editArgs(task, requestId, changes, overrides = {}) {
  const flags = { 'request-id': requestId, revision: String(task.revision),
    changes: typeof changes === 'string' ? changes : JSON.stringify(changes), ...overrides };
  return ['task', 'edit', task.id,
    ...Object.entries(flags).flatMap(([name, value]) => value === undefined ? []
      : value === true ? ['--' + name] : ['--' + name, value])];
}

const events = f => f.store.events({ limit: 1000 }).items;
// The expected request is supplied by the test, not reconstructed from today's task.
// canonicalJSON is the existing Store serializer; this oracle checks its native digest.
function nativeReceipt(f, requestId, expectedRequest, expectedResult) {
  const receipt = f.store.getRequest(requestId);
  assert.ok(receipt);
  const original = receipt.result;
  const digest = createHash('sha256').update(canonicalJSON(expectedRequest)).digest('hex');
  assert.equal(receipt.requestId, requestId);
  assert.equal(receipt.digest, digest);
  assert.equal(receipt.operation, expectedRequest.operation);
  assert.equal(Object.hasOwn(receipt, 'request'), false, 'Short receipts do not retain original request bodies.');
  assert.equal(original.requestId, requestId);
  assert.equal(original.digest, digest);
  assert.equal(original.operation, expectedRequest.operation);
  assert.equal(original.projectId, expectedRequest.projectId);
  assert.equal(original.actorId, expectedRequest.actor.sessionUuid);
  assert.deepEqual(original.target, { kind: 'task', id: expectedRequest.targetId });
  assert.equal(original.revision, expectedRequest.expectedRevision + 1);
  assert.ok(Number.isSafeInteger(original.eventSeq) && original.eventSeq > 0);
  assert.equal(receipt.at, original.at);
  assert.equal(receipt.expiresAt, original.expiresAt);
  assert.equal(Date.parse(original.expiresAt) - Date.parse(original.at), 24 * 60 * 60 * 1000);
  assert.equal(Object.hasOwn(original, 'task'), false);
  assert.equal(Object.hasOwn(original, 'request'), false);
  if (expectedResult !== undefined) assert.deepEqual(original.result, expectedResult);
  return receipt;
}

function shortReply(reply, original, replayed) {
  assert.equal(reply.requestId, original.requestId);
  assert.equal(reply.taskId, original.target.id);
  assert.equal(reply.revision, original.revision);
  assert.equal(reply.eventSeq, original.eventSeq);
  assert.equal(reply.committed, true);
  assert.equal(reply.replayed, replayed);
  for (const key of ['digest', 'operation', 'actorId', 'projectId', 'target', 'at', 'expiresAt', 'result']) {
    assert.deepEqual(reply[key], original[key], 'Reply preserves original short receipt field ' + key);
  }
  assert.equal(Object.hasOwn(reply, 'task'), false, 'The reply must not invent a historical full task.');
  assert.equal(Object.hasOwn(reply, 'request'), false);
}

test('ordinary metadata edit preserves the supplied text, native task ID and current work without inferring fences', async t => {
  const f = fixture(t);
  const task = f.claim(f.create({ id: '😀'.repeat(100) }));
  coordinate(f.profile, B);
  const requestId = randomUUID();
  const changes = { title: '  Updated heading\nKeep these spaces.  ', source: '', priority: 0, next: '' };
  const before = events(f);
  let actualOutcome, closes = 0;
  const reply = await f.call(editArgs(task, requestId, changes), B, {
    inspect() { assert.fail('metadata editing must not inspect a run'); },
    openStore(options) {
      assert.equal(options.initialize, false);
      const real = openStore(options);
      f.handles.push(real);
      return { ...real,
        getTask() { assert.fail('explicit metadata revision needs no task snapshot'); },
        getRequest() { assert.fail('canonical replay belongs to Store'); },
        editTask(id, input, receivedContext, mutationOptions) {
          assert.equal(id, task.id);
          assert.deepEqual(input, { title: changes.title, source: '', priority: 0, nextAction: '' });
          assert.deepEqual(receivedContext, { actor: B, requestId, expectedRevision: task.revision });
          assert.deepEqual(mutationOptions, { includeOutcome: true });
          actualOutcome = real.editTask(id, input, receivedContext, mutationOptions);
          assert.equal(actualOutcome.replayed, false);
          return actualOutcome;
        },
        close() { closes++; real.close(); },
      };
    },
  });
  assert.equal(reply.exitCode, 0, JSON.stringify(reply));
  assert.equal(reply.ok, true);
  assert.equal(reply.replayed, false, 'The native short projection preserves the actual fresh outcome.');
  assert.equal(closes, 1);
  const edited = f.store.getTask(task.id);
  assert.equal(edited.title, changes.title);
  assert.equal(edited.source, '');
  assert.equal(edited.priority, 0);
  assert.equal(edited.nextAction, '');
  assert.equal(edited.revision, task.revision + 1);
  for (const key of ['state', 'role', 'resource', 'assignment', 'assignmentGeneration', 'acceptance',
    'comments', 'run', 'runHistory', 'lastConfirmed', 'lastVerified', 'evidence', 'authorAcceptance',
    'blocker', 'dependencies']) assert.deepEqual(edited[key], task[key], key + ' must be retained');
  const expectedRequest = { projectId: f.settings.projectId, operation: 'edit', targetId: task.id,
    actor: { ...B, role: null }, expectedRevision: task.revision, assignmentId: null,
    input: { title: changes.title, source: '', priority: 0, nextAction: '' } };
  assert.equal(Object.hasOwn(expectedRequest.input, 'reason'), false);
  assert.equal(Object.hasOwn(expectedRequest, 'assignmentGeneration'), false);
  const receipt = nativeReceipt(f, requestId, expectedRequest, { state: task.state });
  assert.equal(receipt.result.actorId, B.sessionUuid);
  assert.deepEqual(receipt.result, actualOutcome.result);
  shortReply(reply, actualOutcome.result, false);
  const after = events(f);
  assert.equal(after.length, before.length + 1);
  assert.deepEqual(after.slice(0, -1), before);
  assert.equal(after.at(-1).action, 'edit');
});


// New author3 controls. Every CLI mutation below delegates to the native SQLite Store.
// The controlled M12 clock is independent from the trusted Store lease-fixture clock.
function authorFixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-author3-cli-')));
  const handles = new Set();
  t.after(() => {
    const failures = [];
    for (const handle of handles) {
      try { handle.close(); handles.delete(handle); } catch (error) { failures.push(error); }
    }
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
    catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Owned author3 fixture cleanup failed.');
  });
  const profile = initializeProject(root, { id: 'author3-cli-fixture' });
  const settings = taskStoreOptions(profile);
  let time = 2000000000000;
  const leaseMs = 1000;
  const track = handle => { handles.add(handle); return handle; };
  const untrack = handle => handles.delete(handle);
  const store = track(openStore({ ...settings, initialize: true, now: () => time, leaseMs,
    authorize: () => true, verifyInspection: () => true }));
  assert.equal(fs.readFileSync(profile.dbPath).subarray(0, 16).toString(), 'SQLite format 3\0');
  const create = (input = {}) => {
    const outcome = store.createTask({
      id: randomUUID(), title: 'Author3 native task', source: 'fixture:author3',
      nextAction: 'Retain this current action.', acceptance: 'Inspect the native result.', ...input,
    }, context(A), { includeOutcome: true });
    assert.equal(outcome.replayed, false, 'Bootstrap creates a fresh native task.');
    assert.equal(outcome.result.operation, 'create');
    assert.equal(outcome.result.revision, 1);
    return store.getTask(outcome.result.target.id); // Explicit CURRENT bootstrap observation.
  };
  const claim = (task, actor = A) => {
    const outcome = store.claimTask(task.id, {}, context(actor, task), { includeOutcome: true });
    assert.equal(outcome.replayed, false, 'Bootstrap claims the freshly observed task.');
    assert.deepEqual(outcome.result.target, { kind: 'task', id: task.id });
    return store.getTask(task.id); // Explicit CURRENT assignment observation, never a receipt snapshot.
  };
  const policy = enabled => {
    const config = JSON.parse(fs.readFileSync(profile.profileFile, 'utf8'));
    config.policy = { ...config.policy, allowExpiredAssignmentTakeover: enabled };
    fs.writeFileSync(profile.profileFile, JSON.stringify(config) + '\n', 'utf8');
  };
  return { root, profile, settings, store, create, claim, track, untrack, leaseMs, policy,
    now: () => time, advance: delta => { time += delta; } };
}

function authorBudget() {
  let time = 0;
  const operationContext = createExecutionContext({ deadlineMs: 1000 }, { now: () => time });
  return { operationContext, expire: () => { time = 1000; }, expired: () => time >= 1000 };
}

function authorArgs(operation, task, requestId, values = {}, { ownership = true, overrides = {} } = {}) {
  const flags = {
    'request-id': requestId, revision: String(task.revision),
    ...(ownership ? {
      ...(task.assignment ? { assignment: task.assignment.id } : { unassigned: true }),
      generation: String(task.assignmentGeneration),
    } : {}),
    ...values, ...overrides,
  };
  return ['task', operation, task.id, ...Object.entries(flags).flatMap(([name, value]) =>
    value === undefined ? [] : value === true ? ['--' + name] : ['--' + name, value])];
}

function authorSnapshot(f, id) {
  return { task: f.store.getTask(id), events: events(f) };
}

// Observe real fixture I/O without replacing results or manufacturing an I/O error.
// Numeric descriptor operations and required Store close remain untouched.
async function watchAuthorIO(f, when, invoke) {
  const names = ['openSync', 'readFileSync', 'writeFileSync', 'mkdirSync', 'lstatSync',
    'statSync', 'readdirSync', 'linkSync', 'renameSync', 'unlinkSync', 'rmSync'];
  const calls = [], originals = new Map();
  const inFixture = operand => {
    if (typeof operand !== 'string' && !Buffer.isBuffer(operand)) return false;
    const selected = path.resolve(String(operand));
    return selected === f.root || selected.startsWith(f.root + path.sep);
  };
  for (const name of names) {
    const original = fs[name];
    originals.set(name, original);
    fs[name] = function (...args) {
      if (when() && (inFixture(args[0]) || (['linkSync', 'renameSync'].includes(name) && inFixture(args[1])))) {
        calls.push({ name, path: String(args[0]) });
      }
      return Reflect.apply(original, this, args);
    };
  }
  const realpath = fs.realpathSync.native;
  fs.realpathSync.native = function (...args) {
    if (when() && inFixture(args[0])) calls.push({ name: 'realpathSync.native', path: String(args[0]) });
    return Reflect.apply(realpath, this, args);
  };
  syncBuiltinESMExports();
  try { return { value: await invoke(), calls }; }
  finally {
    fs.realpathSync.native = realpath;
    for (const [name, original] of originals) fs[name] = original;
    syncBuiltinESMExports();
  }
}

async function authorCall(f, args, {
  actor = B, budget = authorBudget(), afterOutcome, closeFailure, forbidOpen = false, controlFrame = false,
} = {}) {
  const seen = { opens: 0, closes: 0, mutations: [], outcomes: [] };
  const raw = await runCLI([...args, '--project', f.root, '--agent-id', actor.sessionUuid, '--agent', actor.name], {
    cwd: f.root, env: {}, operationContext: budget.operationContext,
    inspect() { assert.fail('author3 must not inspect a run'); },
    launch() { assert.fail('author3 must not launch a process'); },
    openStore(options) {
      seen.opens++;
      assert.equal(forbidOpen, false, 'validation/admission must precede opening Store');
      assert.equal(options.initialize, false);
      assert.equal(options.operationContext, budget.operationContext, 'Store receives the original M12 handle');
      // Preserve the actual CLI authorizer; override only the trusted lease clock.
      const real = f.track(openStore({ ...options, now: f.now, leaseMs: f.leaseMs }));
      const wrappers = Object.fromEntries(['editTask', 'cancelTask', 'takeoverTask'].map(method => [
        method, (id, input, receivedContext, mutationOptions) => {
          seen.mutations.push({ method, id, input: structuredClone(input),
            context: structuredClone(receivedContext), mutationOptions: structuredClone(mutationOptions) });
          assert.deepEqual(mutationOptions, { includeOutcome: true });
          const outcome = real[method](id, input, receivedContext, mutationOptions);
          seen.outcomes.push(structuredClone(outcome));
          afterOutcome?.(outcome);
          return outcome;
        },
      ]));
      return { ...real, ...wrappers,
        getTask() { assert.fail('explicit author3 operands need no preliminary current-task read'); },
        getRequest() { assert.fail('historical replay remains native receipt-first Store work'); },
        close() {
          seen.closes++;
          real.close();
          f.untrack(real);
          // A labelled boundary fault after the real connection has closed.
          if (closeFailure) throw closeFailure;
        },
      };
    },
  });
  assert.equal(typeof raw.output, 'string');
  assert.equal(raw.output.endsWith('\n'), true);
  assert.ok(Buffer.byteLength(raw.output, 'utf8') <= (controlFrame ? 65536 : 2048), raw.output);
  return { raw, reply: { exitCode: raw.exitCode, ...JSON.parse(raw.output) }, seen, budget };
}

function oneAuthorDispatch(call, method) {
  assert.equal(call.seen.opens, 1);
  assert.equal(call.seen.closes, 1);
  assert.equal(call.seen.mutations.length, 1);
  assert.equal(call.seen.mutations[0].method, method);
}

function knownAuthorFailure(call, f, requestId, code, causeCode) {
  const outcome = call.seen.outcomes[0];
  assert.equal(call.seen.outcomes.length, 1, 'Only an actual returned native outcome supplies committed facts.');
  assert.equal(call.reply.exitCode, 1);
  assert.equal(call.reply.ok, false);
  assert.equal(call.reply.committed, true);
  assert.equal(call.reply.requestId, requestId);
  assert.equal(call.reply.taskId, outcome.result.target.id);
  assert.equal(call.reply.revision, outcome.result.revision);
  assert.equal(call.reply.eventSeq, outcome.result.eventSeq);
  assert.equal(call.reply.replayed, outcome.replayed);
  assert.equal(call.reply.error.code, code);
  if (causeCode === undefined) assert.equal(Object.hasOwn(call.reply.error, 'causeCode'), false);
  else assert.equal(call.reply.error.causeCode, causeCode);
  assert.equal(Object.hasOwn(call.reply, 'receiptRef'), false, 'These native mutations create no receiptRef.');
  assert.equal(Object.hasOwn(call.reply, 'detail'), false, 'No unreturned detail reference is invented.');
  assert.deepEqual(f.store.getRequest(requestId).result, outcome.result);
  return outcome;
}

test('author3 neutral edit and exact historical replay keep original context and absent ownership fields', async t => {
  const f = authorFixture(t);
  const task = f.claim(f.create());
  const config = JSON.parse(fs.readFileSync(f.profile.profileFile, 'utf8'));
  config.artifactRoots = ['unused-not-created-artifacts'];
  fs.writeFileSync(f.profile.profileFile, JSON.stringify(config) + '\n', 'utf8');
  coordinate(f.profile, B);
  assert.equal(fs.existsSync(path.join(f.root, config.artifactRoots[0])), false);
  const requestId = randomUUID();
  const changes = { title: '  Author edit 😀\nKeep exact text.  ', source: '', priority: 0, next: '' };
  const args = authorArgs('edit', task, requestId, { changes: JSON.stringify(changes) }, { ownership: false });
  const before = authorSnapshot(f, task.id);
  const first = await authorCall(f, args);
  oneAuthorDispatch(first, 'editTask');
  assert.equal(first.reply.exitCode, 0, first.raw.output);
  assert.equal(first.reply.ok, true);
  assert.deepEqual(first.seen.mutations[0].context, { actor: B, requestId, expectedRevision: task.revision });
  assert.deepEqual(first.seen.mutations[0].input, { title: changes.title, source: '', priority: 0, nextAction: '' });
  const expectedRequest = { projectId: f.settings.projectId, operation: 'edit', targetId: task.id,
    actor: { ...B, role: null }, expectedRevision: task.revision, assignmentId: null,
    input: { title: changes.title, source: '', priority: 0, nextAction: '' } };
  assert.equal(Object.hasOwn(expectedRequest, 'assignmentId'), true);
  assert.equal(expectedRequest.assignmentId, null);
  assert.equal(Object.hasOwn(expectedRequest, 'assignmentGeneration'), false);
  const receipt = nativeReceipt(f, requestId, expectedRequest, { state: task.state });
  shortReply(first.reply, receipt.result, false);
  assert.equal(events(f).length, before.events.length + 1);
  const editedCurrent = f.store.getTask(task.id);
  assert.equal(editedCurrent.revision, task.revision + 1);
  f.store.commentTask(task.id, { text: 'Later actual native history.' }, context(A, editedCurrent));
  const later = f.store.getTask(task.id);
  assert.equal(later.revision, editedCurrent.revision + 1);
  const beforeReplay = authorSnapshot(f, task.id);
  const replay = await authorCall(f, args);
  oneAuthorDispatch(replay, 'editTask');
  assert.equal(replay.reply.exitCode, 0, replay.raw.output);
  assert.equal(replay.reply.replayed, true);
  assert.deepEqual(replay.seen.mutations[0].context, first.seen.mutations[0].context);
  assert.deepEqual(replay.seen.outcomes[0], { result: receipt.result, replayed: true });
  shortReply(replay.reply, receipt.result, true);
  assert.deepEqual(f.store.getTask(task.id), later);
  assert.deepEqual(authorSnapshot(f, task.id), beforeReplay);
  assert.deepEqual(f.store.getRequest(requestId), receipt);
  const conflict = await authorCall(f, authorArgs('edit', task, requestId,
    { changes: JSON.stringify({ ...changes, title: 'Different intent' }) }, { ownership: false }));
  oneAuthorDispatch(conflict, 'editTask');
  assert.equal(conflict.reply.error.code, 'REQUEST_ID_CONFLICT');
  assert.deepEqual(authorSnapshot(f, task.id), beforeReplay);
});

test('author3 nullable role/resource edits retain ownership and delegate fresh revision/generation refusals', async t => {
  const f = authorFixture(t);
  const task = f.claim(f.create({ role: 'owned-role', resource: 'owned-resource' }));
  coordinate(f.profile, B);
  const changes = JSON.stringify({ role: null, resource: null });
  const before = authorSnapshot(f, task.id);
  const vectors = [
    [{ revision: String(task.revision - 1) }, 'REVISION_CONFLICT'],
    [{ generation: String(task.assignmentGeneration + 1) }, 'STALE_ASSIGNMENT'],
    [{ generation: undefined }, 'INVALID_INPUT'],
  ];
  for (const [overrides, code] of vectors) {
    const requestId = randomUUID();
    const call = await authorCall(f, authorArgs('edit', task, requestId, { changes }, { overrides }));
    oneAuthorDispatch(call, 'editTask');
    assert.equal(call.reply.exitCode, 1, call.raw.output);
    assert.equal(call.reply.error.code, code);
    assert.deepEqual(authorSnapshot(f, task.id), before);
    assert.equal(f.store.getRequest(requestId), null);
  }
  const requestId = randomUUID();
  const call = await authorCall(f, authorArgs('edit', task, requestId, { changes }));
  oneAuthorDispatch(call, 'editTask');
  assert.equal(call.reply.exitCode, 0, call.raw.output);
  const current = f.store.getTask(task.id);
  assert.equal(current.role, null);
  assert.equal(current.resource, null);
  assert.deepEqual(current.assignment, task.assignment);
  assert.equal(current.assignmentGeneration, task.assignmentGeneration);
  assert.equal(current.revision, task.revision + 1);
  assert.deepEqual(call.seen.mutations[0].input, { role: null, resource: null });
  assert.deepEqual(call.seen.mutations[0].context, { actor: B, requestId,
    expectedRevision: task.revision, assignmentId: task.assignment.id,
    assignmentGeneration: task.assignmentGeneration });
  const receipt = nativeReceipt(f, requestId, { projectId: f.settings.projectId, operation: 'edit',
    targetId: task.id, actor: { ...B, role: null }, expectedRevision: task.revision,
    assignmentId: task.assignment.id, assignmentGeneration: task.assignmentGeneration,
    input: { role: null, resource: null } }, { state: task.state });
  shortReply(call.reply, receipt.result, false);
  assert.equal(events(f).length, before.events.length + 1);
});

test('author3 cancellation retains an observed unknown run and replays without another cancellation', async t => {
  const f = authorFixture(t);
  let task = f.claim(f.create({ resource: 'retained-operation' }));
  coordinate(f.profile, B);
  // This is the existing trusted native Store observation fixture, not a real launched process.
  const run = { runId: 'author3-run-' + randomUUID(), resourceId: task.resource,
    receiptRef: 'fixture:author3-run', assignmentId: task.assignment.id, initiatingSessionId: A.sessionUuid };
  const waiting = f.store.waitTask(task.id, { run,
    inspection: { ...run, state: 'unknown', observedAt: new Date(f.now()).toISOString() },
    nextAction: 'Reconcile the same recorded operation.', release: false,
  }, context(A, task), { includeOutcome: true });
  assert.equal(waiting.replayed, false);
  assert.equal(waiting.result.result.state, 'blocked');
  task = f.store.getTask(task.id); // CURRENT linked-run state supplies the next distinct mutation's fences.
  assert.equal(task.run.state, 'unknown');
  const requestId = randomUUID(), reason = 'The requested work is no longer relevant.';
  const args = authorArgs('close-as-not-relevant', task, requestId, { reason });
  const before = authorSnapshot(f, task.id);
  const call = await authorCall(f, args);
  oneAuthorDispatch(call, 'cancelTask');
  assert.equal(call.reply.exitCode, 0, call.raw.output);
  assert.deepEqual(call.seen.mutations[0].input, { reason });
  const cancelled = f.store.getTask(task.id);
  assert.equal(cancelled.state, 'cancelled');
  for (const key of ['assignment', 'assignmentGeneration', 'run', 'runHistory', 'resource', 'blocker', 'lastConfirmed']) {
    assert.deepEqual(cancelled[key], task[key], 'Cancelled responsibility retains ' + key);
  }
  assert.equal(cancelled.cancellation.reason, 'not_relevant');
  assert.equal(cancelled.cancellation.explanation, reason);
  assert.equal(cancelled.cancellation.by.sessionUuid, B.sessionUuid);
  const history = events(f);
  assert.equal(history.length, before.events.length + 1);
  assert.deepEqual(history.slice(0, -1), before.events);
  assert.equal(history.at(-1).action, 'cancel');
  assert.equal(history.at(-1).details.assignmentCleared, false);
  assert.equal(history.at(-1).details.retainedRunId, task.run.runId);
  const receipt = nativeReceipt(f, requestId, { projectId: f.settings.projectId, operation: 'cancel',
    targetId: task.id, actor: { ...B, role: null }, expectedRevision: task.revision,
    assignmentId: task.assignment.id, assignmentGeneration: task.assignmentGeneration,
    input: { reason } }, { state: 'cancelled' });
  shortReply(call.reply, receipt.result, false);
  f.store.commentTask(task.id, { text: 'Later cancellation audit.' }, context(A, cancelled));
  const later = f.store.getTask(task.id);
  assert.equal(later.revision, cancelled.revision + 1);
  const stable = authorSnapshot(f, task.id);
  const fresh = await authorCall(f, authorArgs('close-as-not-relevant', later, randomUUID(), { reason }));
  oneAuthorDispatch(fresh, 'cancelTask');
  assert.equal(fresh.reply.error.code, 'TASK_FINALIZED');
  assert.deepEqual(authorSnapshot(f, task.id), stable);
  const replay = await authorCall(f, args);
  oneAuthorDispatch(replay, 'cancelTask');
  assert.equal(replay.reply.exitCode, 0, replay.raw.output);
  assert.equal(replay.reply.replayed, true);
  assert.deepEqual(replay.seen.outcomes[0], { result: receipt.result, replayed: true });
  shortReply(replay.reply, receipt.result, true);
  assert.deepEqual(authorSnapshot(f, task.id), stable);
});

test('author3 explicit takeover preserves native policy, exact expiry fences and historical replay', async t => {
  const f = authorFixture(t);
  const task = f.claim(f.create({ resource: 'takeover-resource' }));
  f.policy(true);
  const payload = { reason: 'Continue the expired assignment.', next: 'Continue its actual work.' };
  const before = authorSnapshot(f, task.id);
  const refused = async (overrides, code) => {
    const requestId = randomUUID();
    const call = await authorCall(f, authorArgs('takeover', task, requestId, payload, { overrides }));
    oneAuthorDispatch(call, 'takeoverTask');
    assert.equal(call.reply.exitCode, 1, call.raw.output);
    assert.equal(call.reply.error.code, code);
    assert.deepEqual(authorSnapshot(f, task.id), before);
    assert.equal(f.store.getRequest(requestId), null);
  };
  await refused({}, 'ASSIGNMENT_NOT_EXPIRED');
  f.advance(Date.parse(task.assignment.expiresAt) - f.now());
  f.policy(false);
  await refused({}, 'NOT_AUTHORIZED');
  f.policy(true);
  await refused({ revision: String(task.revision - 1) }, 'REVISION_CONFLICT');
  await refused({ generation: String(task.assignmentGeneration + 1) }, 'STALE_ASSIGNMENT');
  const requestId = randomUUID(), args = authorArgs('takeover', task, requestId, payload);
  const call = await authorCall(f, args);
  oneAuthorDispatch(call, 'takeoverTask');
  assert.equal(call.reply.exitCode, 0, call.raw.output);
  assert.deepEqual(call.seen.mutations[0].input, { reason: payload.reason, nextAction: payload.next });
  const current = f.store.getTask(task.id);
  assert.notEqual(current.assignment.id, task.assignment.id);
  assert.equal(current.assignment.holder.sessionUuid, B.sessionUuid);
  assert.equal(current.assignmentGeneration, task.assignmentGeneration + 1);
  assert.equal(current.assignment.generation, current.assignmentGeneration);
  assert.equal(Date.parse(current.assignment.claimedAt), f.now());
  assert.equal(Date.parse(current.assignment.expiresAt), f.now() + f.leaseMs);
  assert.equal(current.nextAction, payload.next);
  for (const key of ['state', 'comments', 'run', 'runHistory', 'resource', 'blocker', 'acceptance']) {
    assert.deepEqual(current[key], task[key], 'Takeover retains ' + key);
  }
  const expectedRequest = { projectId: f.settings.projectId, operation: 'takeover', targetId: task.id,
    actor: { ...B, role: null }, expectedRevision: task.revision, assignmentId: task.assignment.id,
    assignmentGeneration: task.assignmentGeneration,
    input: { reason: payload.reason, nextAction: payload.next } };
  assert.equal(Object.hasOwn(expectedRequest.input, 'selection'), false, 'Explicit takeover is not role-join replay.');
  const receipt = nativeReceipt(f, requestId, expectedRequest);
  assert.equal(receipt.result.result.state, task.state);
  assert.notEqual(receipt.result.result.assignmentId, task.assignment.id);
  assert.equal(receipt.result.result.assignmentGeneration, task.assignmentGeneration + 1);
  assert.equal(receipt.result.result.expiresAt, new Date(f.now() + f.leaseMs).toISOString());
  assert.equal(current.assignment.id, receipt.result.result.assignmentId, 'CURRENT assignment matches the fresh native receipt.');
  assert.equal(current.assignment.renewalNumber, receipt.result.result.renewalNumber);
  shortReply(call.reply, receipt.result, false);
  f.store.commentTask(task.id, { text: 'New holder progress.' }, context(B, current));
  f.advance(f.leaseMs + 1);
  f.policy(false);
  const stable = authorSnapshot(f, task.id);
  const replay = await authorCall(f, args);
  oneAuthorDispatch(replay, 'takeoverTask');
  assert.equal(replay.reply.exitCode, 0, replay.raw.output);
  assert.equal(replay.reply.replayed, true);
  assert.deepEqual(replay.seen.outcomes[0], { result: receipt.result, replayed: true });
  shortReply(replay.reply, receipt.result, true);
  assert.deepEqual(authorSnapshot(f, task.id), stable);
  assert.deepEqual(f.store.getRequest(requestId), receipt);
});

test('author3 closed input refuses unsupported fields and contradictory fences before profile or Store', async t => {
  const f = authorFixture(t), task = f.create();
  const vectors = [
    [authorArgs('edit', task, randomUUID(), { changes: JSON.stringify({ assignment: null }) },
      { ownership: false }), 'TASK_OPERATION_INPUT_INVALID', 'input.changes', /unsupported field/i],
    [authorArgs('edit', task, randomUUID(), { changes: JSON.stringify({ title: 'No implicit ID.' }), generation: '0' },
      { ownership: false }), 'TASK_OPERATION_INPUT_INVALID', 'assignment', /generation.*requires/i],
    [authorArgs('edit', task, randomUUID(), { changes: JSON.stringify({ role: null }) },
      { ownership: false }), 'TASK_OPERATION_INPUT_INVALID', 'assignment', /edits require/i],
    [authorArgs('close-as-not-relevant', task, randomUUID(), { reason: 'Required observation absent.' },
      { ownership: false }), 'TASK_OPERATION_INPUT_INVALID', 'input.assignmentId', /required.*missing/i],
    [authorArgs('close-as-not-relevant', task, randomUUID(), { reason: 'Contradictory observation.' },
      { overrides: { assignment: randomUUID() } }), 'TASK_OPERATION_INPUT_INVALID', 'assignment', /cannot be combined/i],
    [authorArgs('takeover', task, randomUUID(), { reason: 'Unsupported operand.', next: 'Next.', evidence: 'fixture:evidence' },
      { overrides: { unassigned: undefined, assignment: randomUUID() } }), 'OPTION_UNKNOWN'],
  ];
  const stable = authorSnapshot(f, task.id);
  for (const [args, code, field, explanation] of vectors) {
    const watched = await watchAuthorIO(f, () => true, () => authorCall(f, args, { forbidOpen: true }));
    assert.equal(watched.value.reply.exitCode, 1);
    assert.equal(watched.value.reply.error.code, code, watched.value.raw.output);
    if (field !== undefined) {
      assert.equal(watched.value.reply.error.details?.field, field);
      assert.ok(watched.value.reply.error.message.includes(field), watched.value.raw.output);
      assert.match(watched.value.reply.error.message, explanation);
    }
    assert.equal(watched.value.seen.opens, 0);
    assert.equal(watched.value.seen.closes, 0);
    assert.deepEqual(watched.value.seen.mutations, []);
    assert.deepEqual(watched.calls, [], 'Closed input validation must not acquire the project.');
    const requestId = args[args.indexOf('--request-id') + 1];
    assert.equal(f.store.getRequest(requestId), null);
    assert.deepEqual(authorSnapshot(f, task.id), stable);
  }
});

test('author3 impossible complete recovery identities refuse before effects within the control frame', async t => {
  const f = authorFixture(t);
  const taskId = 't' + '\u0001'.repeat(199), requestId = 'r' + '\u0001'.repeat(199);
  assert.equal(taskId.length, 200);
  assert.equal(requestId.length, 200);
  assert.ok(Buffer.byteLength(JSON.stringify({ taskId, requestId }) + '\n', 'utf8') > 2048);
  const args = ['task', 'edit', taskId, '--request-id', requestId, '--revision', '1',
    '--changes', JSON.stringify({ title: 'No mutation may start.' })];
  const before = events(f);
  const watched = await watchAuthorIO(f, () => true,
    () => authorCall(f, args, { forbidOpen: true, controlFrame: true }));
  const call = watched.value;
  assert.equal(call.reply.exitCode, 1);
  assert.equal(call.reply.ok, false);
  assert.equal(call.reply.kind, 'task-operation-control-refusal');
  assert.equal(call.reply.error.code, 'OUTPUT_ID_BUDGET_EXCEEDED');
  assert.equal(call.reply.requestId, requestId);
  assert.equal(call.reply.taskId, taskId);
  assert.equal(call.reply.dispatched, false);
  assert.equal(call.reply.effect, 'absent');
  assert.equal(Object.hasOwn(call.reply, 'committed'), false, 'A refused call cannot assert an old request never committed.');
  assert.equal(call.seen.opens, 0);
  assert.equal(call.seen.closes, 0);
  assert.deepEqual(call.seen.mutations, []);
  assert.deepEqual(watched.calls, []);
  assert.deepEqual(events(f), before);
  assert.equal(f.store.getRequest(requestId), null);
});

test('author3 expiry after native commit retains actual coordinates and performs no late detail I/O', async t => {
  const f = authorFixture(t), task = f.create();
  const requestId = randomUUID(), budget = authorBudget();
  const args = authorArgs('edit', task, requestId, { changes: JSON.stringify({ title: 'Committed before expiry.' }) },
    { ownership: false });
  const before = events(f);
  const watched = await watchAuthorIO(f, budget.expired,
    () => authorCall(f, args, { budget, afterOutcome: () => budget.expire() }));
  const call = watched.value;
  oneAuthorDispatch(call, 'editTask');
  knownAuthorFailure(call, f, requestId, 'RESULT_COMMITTED_OUTPUT_FAILED', 'RUN_DEADLINE_EXCEEDED');
  assert.equal(call.reply.replayed, false);
  assert.equal(budget.operationContext.remainingMs(), 0);
  assert.deepEqual(watched.calls, [], 'No profile or detail phase starts after the returned commit expires the original clock.');
  assert.equal(events(f).length, before.length + 1);
  const stable = authorSnapshot(f, task.id);
  const replay = await authorCall(f, args);
  oneAuthorDispatch(replay, 'editTask');
  assert.equal(replay.reply.exitCode, 0, replay.raw.output);
  assert.equal(replay.reply.replayed, true);
  assert.deepEqual(replay.seen.outcomes[0].result, call.seen.outcomes[0].result);
  shortReply(replay.reply, call.seen.outcomes[0].result, true);
  assert.deepEqual(authorSnapshot(f, task.id), stable);
});

test('author3 committed deadline remains primary when the closed connection reports a cleanup failure', async t => {
  const f = authorFixture(t), task = f.create(), requestId = randomUUID(), budget = authorBudget();
  const args = authorArgs('edit', task, requestId, { changes: JSON.stringify({ title: 'Keep this committed result.' }) },
    { ownership: false });
  const before = events(f);
  const watched = await watchAuthorIO(f, budget.expired, () => authorCall(f, args, {
    budget, afterOutcome: () => budget.expire(),
    closeFailure: new ShiftError('AUTHOR3_CLOSE_FIXTURE', 'Labelled failure after actual native close.'),
  }));
  const call = watched.value;
  oneAuthorDispatch(call, 'editTask');
  knownAuthorFailure(call, f, requestId, 'RESULT_COMMITTED_OUTPUT_FAILED', 'RUN_DEADLINE_EXCEEDED');
  assert.equal(call.reply.cleanupFailed, true);
  assert.equal(call.reply.replayed, false);
  assert.deepEqual(watched.calls, []);
  assert.equal(events(f).length, before.length + 1);
});

test('author3 native revision refusal remains primary after a labelled close failure without writing', async t => {
  const f = authorFixture(t);
  const task = f.claim(f.create()), requestId = randomUUID();
  const before = authorSnapshot(f, task.id);
  const call = await authorCall(f, authorArgs('edit', task, requestId,
    { changes: JSON.stringify({ title: 'Rejected stale edit.' }) },
    { ownership: false, overrides: { revision: String(task.revision - 1) } }), {
      closeFailure: new ShiftError('AUTHOR3_CLOSE_FIXTURE', 'Labelled failure after actual native close.'),
    });
  oneAuthorDispatch(call, 'editTask');
  assert.equal(call.reply.exitCode, 1);
  assert.equal(call.reply.error.code, 'REVISION_CONFLICT');
  assert.equal(call.reply.cleanupFailed, true);
  assert.notEqual(call.reply.committed, true);
  assert.deepEqual(call.seen.outcomes, []);
  assert.equal(f.store.getRequest(requestId), null);
  assert.deepEqual(authorSnapshot(f, task.id), before);
});

test('author3 close-only failure retains the actual committed coordinates and permits exact native replay', async t => {
  const f = authorFixture(t), task = f.create(), requestId = randomUUID();
  const args = authorArgs('edit', task, requestId, { changes: JSON.stringify({ title: 'Actual close-only commit.' }) },
    { ownership: false });
  const before = events(f);
  const call = await authorCall(f, args, {
    closeFailure: new ShiftError('AUTHOR3_CLOSE_FIXTURE', 'Labelled failure after actual native close.'),
  });
  oneAuthorDispatch(call, 'editTask');
  knownAuthorFailure(call, f, requestId, 'STORE_CLOSE_FAILED');
  assert.equal(Object.hasOwn(call.reply, 'cleanupFailed'), false, 'Close is the primary failure in this case.');
  assert.equal(call.reply.replayed, false);
  assert.equal(events(f).length, before.length + 1);
  const stable = authorSnapshot(f, task.id);
  const replay = await authorCall(f, args);
  oneAuthorDispatch(replay, 'editTask');
  assert.equal(replay.reply.exitCode, 0, replay.raw.output);
  assert.equal(replay.reply.replayed, true);
  assert.deepEqual(replay.seen.outcomes[0].result, call.seen.outcomes[0].result);
  shortReply(replay.reply, call.seen.outcomes[0].result, true);
  assert.deepEqual(authorSnapshot(f, task.id), stable);
});
