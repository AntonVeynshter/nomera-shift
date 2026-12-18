import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCallerBoundServer } from '../src/mcp-server.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { detailWriter } from '../src/format.mjs';

const TOOL = 'shift_roles_join';
const NOW = 2_000_000_000_000, BUDGET = 30_000;
const ACTOR = { sessionUuid: 'ad010005-5555-4555-8555-555555555555', name: 'Join recovery caller' };
const OTHER = { sessionUuid: 'ad010006-6666-4666-8666-666666666666', name: 'Later assignment holder' };
const ROLES = [
  { id: 'selected-role', criticality: 'critical', capacity: 1 },
  { id: 'historical-role', criticality: 'normal', capacity: 1 },
];
const joinInput = () => ({ continueExisting: true, selection: { kind: 'role-join-v1' } });
const contextFor = (task, extra = {}) => ({ actor: ACTOR, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}), ...extra });

function setupTask(store, receipt) {
  assert.equal(receipt.target.kind, 'task');
  // This is an immediate setup/effect read, never a historical receipt reconstruction.
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  assert.equal(task.state, receipt.result.state);
  return task;
}

function originalRequest(profile, operation, taskId, input, context) {
  return { projectId: profile.projectId, operation, targetId: taskId,
    actor: { sessionUuid: context.actor.sessionUuid.toLowerCase(),
      name: context.actor.name, role: context.actor.role ?? null },
    expectedRevision: context.expectedRevision ?? null,
    assignmentId: context.assignmentId ?? null,
    ...(context.assignmentGeneration === undefined ? {} : { assignmentGeneration: context.assignmentGeneration }),
    input: structuredClone(input) };
}

function assertNativeIntent(receipt, original) {
  assert.equal(receipt.operation, original.operation);
  assert.equal(receipt.digest, createHash('sha256').update(canonicalJSON(original)).digest('hex'));
  assert.equal(receipt.result.digest, receipt.digest);
  assert.equal(receipt.result.projectId, original.projectId);
  assert.equal(receipt.result.actorId, original.actor.sessionUuid);
  assert.deepEqual(receipt.result.target, { kind: 'task', id: original.targetId });
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.equal(Object.hasOwn(receipt.result, 'task'), false);
}

function fixture(t, { largeTitle = false, taskId = 'join-recovery-selected', requestId = randomUUID() } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-join-recovery-')));
  const sessions = [], handles = [];
  t.after(async () => {
    const closed = await Promise.allSettled(sessions.flatMap(({ client, serving }) =>
      [client.close(), serving.close()]));
    const errors = closed.filter(result => result.status === 'rejected').map(result => result.reason);
    for (const handle of handles) if (!handle.closed) {
      try { handle.store.close(); handle.closed = true; } catch (error) { errors.push(error); }
    }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Join recovery fixture cleanup failed.');
  });
  const profile = initializeProject(root, { id: 'join-recovery' });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const configureRoles = roles => {
    const current = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    fs.writeFileSync(profileFile, JSON.stringify({ ...current, roles }) + '\n');
  };
  configureRoles(ROLES);
  const wall = { now: NOW }, clock = { now: 0 };
  const store = openStore({ ...taskStoreOptions(profile), initialize: true,
    now: () => wall.now, leaseMs: 60_000,
    rolePolicies: Object.fromEntries(ROLES.map(role => [role.id, { capacity: role.capacity }])),
    authorize: () => true });
  handles.push({ store, closed: false });
  assert.equal(fs.readFileSync(profile.dbPath).subarray(0, 16).toString(), 'SQLite format 3\0');
  const task = setupTask(store, store.createTask({
    id: taskId, role: ROLES[0].id,
    title: largeTitle ? 'Full retained task '.repeat(300) : 'Retain the selected assignment',
    acceptance: 'Preserve the exact native request and task identity.',
  }, contextFor()));
  const input = Object.freeze({ requestId });
  const calls = { opens: 0, roleReads: 0, requestReads: 0, taskReads: 0,
    claims: 0, commits: 0, closes: 0, writerFactories: 0, detailWrites: 0,
    inspections: 0, runOperations: 0 };
  const mode = { lateReceipt: false, concurrentWrite: false, expireAfterSelection: false,
    expireAfterCommit: false, failDetails: false, failClose: false, forbidFresh: false };
  const contexts = [], dispatches = [], outcomes = [], detailValues = [], requestMethods = [];
  const original = originalRequest(profile, 'claim', task.id, joinInput(),
    contextFor(task, { requestId }));
  const events = () => store.events({ limit: 1000 }).items;
  const f = { root, profile, profileFile, configureRoles, store, wall, clock, task, input, original,
    calls, mode, contexts, dispatches, outcomes, detailValues, requestMethods, sessions, handles,
    events, beforeEvents: events(), peerTask: null, peerEvents: null, lateTask: null, lateReceipt: null };
  f.afterRoleRead = () => {
    if (mode.lateReceipt) {
      assert.ok(f.lateTask, 'The late receipt must belong to a second real task.');
      const lateContext = contextFor(f.lateTask, { requestId: input.requestId });
      const lateInput = joinInput();
      f.lateOriginal = originalRequest(profile, 'claim', f.lateTask.id, lateInput, lateContext);
      const committed = setupTask(store, store.claimTask(f.lateTask.id, lateInput, lateContext));
      f.lateReceipt = store.getRequest(input.requestId);
      assertNativeIntent(f.lateReceipt, f.lateOriginal);
      // The second connection commits and transfers before the selecting caller's
      // second request lookup. Its initial critical candidate is now irrelevant.
      f.peerTask = setupTask(store, store.transferTask(committed.id, {
        to: OTHER, reason: 'Transfer after the peer recorded the historical join.',
      }, contextFor(committed)));
      f.peerEvents = events();
    }
    if (mode.concurrentWrite) {
      f.peerTask = setupTask(store, store.commentTask(task.id, {
        text: 'A peer advanced the selected snapshot.', kind: 'note',
      }, contextFor(store.getTask(task.id))));
      f.peerEvents = events();
    }
    if (mode.expireAfterSelection) clock.now += BUDGET;
  };
  return f;
}

async function connect(f, era) {
  let activeContext;
  const server = createCallerBoundServer({
    projectPath: f.root, actor: ACTOR, env: {},
    createOperationContext() {
      activeContext = createExecutionContext({ deadlineMs: BUDGET }, { now: () => f.clock.now });
      f.contexts.push(activeContext);
      return activeContext;
    },
    taskStore(options) {
      assert.equal(options.initialize, false);
      assert.equal(options.operationContext, activeContext);
      f.calls.opens++;
      const store = openStore({ ...options, now: () => f.wall.now, leaseMs: 60_000 });
      const handle = { store, closed: false };
      f.handles.push(handle);
      return new Proxy(store, { get(target, key) {
        if (key === 'getRoleContext') return (...args) => {
          assert.equal(f.mode.forbidFresh, false, 'A historical replay must not select current work.');
          f.calls.roleReads++;
          const observed = target.getRoleContext(...args);
          f.afterRoleRead();
          return observed;
        };
        if (key === 'getRequest' || key === 'getRequestEvidence') return (...args) => {
          f.calls.requestReads++;
          f.requestMethods.push(key);
          return target[key](...args);
        };
        if (key === 'getTask') return (...args) => {
          assert.equal(f.mode.forbidFresh, false, 'A historical replay must not read the current task.');
          f.calls.taskReads++;
          return target.getTask(...args);
        };
        if (key === 'claimTask') return (id, input, context, options) => {
          f.calls.claims++;
          assert.equal(options.includeOutcome, true);
          f.dispatches.push(structuredClone({ id, input, context }));
          const outcome = target.claimTask(id, input, context, options);
          f.outcomes.push(structuredClone(outcome));
          if (!outcome.replayed) f.calls.commits++;
          if (f.mode.expireAfterCommit) f.clock.now += BUDGET;
          return outcome;
        };
        if (key === 'close') return () => {
          f.calls.closes++;
          target.close();
          handle.closed = true;
          if (f.mode.failClose) throw new Error('OWNED_PRIVATE_JOIN_CLOSE_FAILURE');
        };
        if (['waitTask', 'resumeTask', 'attachRun', 'launchTask'].includes(key)) return () => {
          f.calls.runOperations++;
          assert.fail('Role join must not inspect, attach, resume or launch a run.');
        };
        return target[key];
      } });
    },
    taskInspector() {
      f.calls.inspections++;
      assert.fail('Role join must use role selection and the native receipt, without run inspection.');
    },
    taskDetailWriter(profile, options) {
      f.calls.writerFactories++;
      assert.equal(options.operationContext, activeContext);
      const write = detailWriter(profile, options);
      return value => {
        f.calls.detailWrites++;
        f.detailValues.push(structuredClone(value));
        if (f.mode.failDetails) throw new Error('OWNED_PRIVATE_JOIN_DETAIL_FAILURE');
        return write(value);
      };
    },
  });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], send = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'join-recovery-test', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => server, { transport: serverWire });
  f.sessions.push({ client, serving });
  await client.connect(wire);
  assert.equal(client.getProtocolEra(), era);
  return {
    async call(input = f.input) {
      const original = structuredClone(input), offset = frames.length;
      await client.callTool({ name: TOOL, arguments: input });
      assert.deepEqual(input, original, 'The caller supplies no invented or rewritten task identity.');
      const replies = frames.slice(offset).filter(frame => frame.result?.content);
      assert.equal(replies.length, 1, 'One request receives one complete application result.');
      const frame = replies[0], bytes = Buffer.byteLength(JSON.stringify(frame) + '\n', 'utf8');
      assert.ok(bytes <= 2048, 'Complete ' + era + ' reply including LF measured ' + bytes + ' bytes.');
      const reply = JSON.parse(frame.result.content[0].text);
      assert.equal(frame.result.isError === true, reply.ok === false);
      assert.equal(f.calls.inspections, 0);
      assert.equal(f.calls.runOperations, 0);
      return reply;
    },
  };
}

function assertUnchanged(f, task = f.task, beforeEvents = f.beforeEvents) {
  assert.equal(f.store.getRequest(f.input.requestId), null);
  assert.deepEqual(f.store.getTask(f.task.id), task);
  assert.deepEqual(f.events(), beforeEvents);
}

function assertCommitted(f, reply, replayed) {
  const retained = f.store.getRequest(f.input.requestId);
  assert.ok(retained, 'Recovery refers to an actual SQLite request.');
  assert.deepEqual(Object.fromEntries(['requestId', 'taskId', 'revision', 'eventSeq', 'committed', 'replayed']
    .map(key => [key, reply[key]])), {
    requestId: retained.result.requestId, taskId: retained.result.target.id,
    revision: retained.result.revision, eventSeq: retained.result.eventSeq,
    committed: true, replayed,
  });
  assert.equal(retained.operation, 'claim');
  assertNativeIntent(retained, f.original);
  assert.deepEqual(f.original.input, joinInput());
  assert.deepEqual(f.original.actor, { ...ACTOR, role: null });
  assert.equal(retained.result.target.id, f.task.id);
  assert.equal(f.original.expectedRevision, f.task.revision);
  assert.equal(f.original.assignmentId, null);
  assert.equal(f.original.assignmentGeneration, f.task.assignmentGeneration);
  assert.deepEqual(reply.result, retained.result.result);
  return retained;
}

for (const era of ['legacy', 'modern']) {
  test('MCP role join replays a late historical receipt instead of its earlier selected target: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t);
      f.lateTask = setupTask(f.store, f.store.createTask({ id: 'join-recovery-historical', role: ROLES[1].id,
        title: 'Historical lower priority task', acceptance: 'Replay the peer receipt exactly.',
      }, contextFor()));
      f.mode.lateReceipt = true;
      const session = await connect(f, era), reply = await session.call();
      assert.equal(reply.ok, true, JSON.stringify(reply));
      assert.equal(reply.committed, true);
      assert.equal(reply.replayed, true);
      assert.equal(reply.taskId, f.lateTask.id);
      assert.equal(reply.revision, f.lateReceipt.result.revision);
      assert.equal(reply.result.assignmentId, f.lateReceipt.result.result.assignmentId);
      assert.deepEqual(reply.result, f.lateReceipt.result.result);
      assert.equal(reply.eventSeq, f.lateReceipt.result.eventSeq);
      assert.equal(Object.hasOwn(reply, 'selection'), false);
      assert.equal(f.dispatches[0].id, f.lateTask.id);
      assert.deepEqual(f.dispatches[0].input, f.lateOriginal.input);
      assert.equal(f.dispatches[0].context.expectedRevision, f.lateOriginal.expectedRevision);
      assert.equal(f.dispatches[0].context.assignmentId, f.lateOriginal.assignmentId);
      assert.equal(f.dispatches[0].context.assignmentGeneration, f.lateOriginal.assignmentGeneration);
      assert.deepEqual(f.store.getTask(f.task.id), f.task);
      assert.deepEqual(f.store.getTask(f.lateTask.id), f.peerTask);
      assert.deepEqual(f.store.getRequest(f.input.requestId), f.lateReceipt);
      assert.deepEqual(f.events(), f.peerEvents);
      assert.deepEqual([f.calls.opens, f.calls.roleReads, f.calls.requestReads, f.calls.taskReads,
        f.calls.claims, f.calls.commits, f.calls.closes], [1, 1, 2, 0, 1, 0, 1]);
      assert.deepEqual(f.requestMethods, ['getRequestEvidence', 'getRequestEvidence']);
      assert.equal(f.contexts.length, 1);
    });

  test('MCP role join retains native revision refusal after a real peer changes the selected snapshot: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t);
      f.mode.concurrentWrite = true;
      const session = await connect(f, era), reply = await session.call();
      assert.equal(reply.ok, false);
      assert.equal(reply.error.code, 'REVISION_CONFLICT');
      assert.equal(Object.hasOwn(reply, 'committed'), false);
      assert.equal(f.peerTask.revision, f.task.revision + 1);
      assert.equal(f.peerEvents.length, f.beforeEvents.length + 1);
      assert.equal(f.peerEvents.at(-1).action, 'comment');
      assert.equal(f.dispatches[0].id, f.task.id);
      assert.equal(f.dispatches[0].context.expectedRevision, f.task.revision);
      assert.equal(f.dispatches[0].context.assignmentId, null);
      assert.equal(f.dispatches[0].context.assignmentGeneration, f.task.assignmentGeneration);
      assertUnchanged(f, f.peerTask, f.peerEvents);
      assert.deepEqual([f.calls.roleReads, f.calls.claims, f.calls.commits, f.calls.closes,
        f.calls.writerFactories, f.calls.detailWrites], [1, 1, 0, 1, 0, 0]);
      assert.equal(f.contexts.length, 1);
    });

  test('MCP role join stops before mutation when its original budget expires after selection: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t);
      f.mode.expireAfterSelection = true;
      f.mode.failClose = true;
      const session = await connect(f, era), reply = await session.call();
      assert.equal(reply.ok, false);
      assert.equal(reply.error.code, 'RUN_DEADLINE_EXCEEDED');
      assert.equal(reply.effect, 'absent');
      assert.equal(reply.cleanupFailed, true);
      assert.equal(Object.hasOwn(reply, 'committed'), false);
      assertUnchanged(f);
      assert.deepEqual([f.calls.opens, f.calls.roleReads, f.calls.claims, f.calls.commits,
        f.calls.closes, f.calls.writerFactories, f.calls.detailWrites], [1, 1, 0, 0, 1, 0, 0]);
      assert.equal(f.contexts.length, 1, 'Selection and admission share the original request deadline.');
      assert.equal(f.contexts[0].remainingMs(), 0);
      assert.equal(JSON.stringify(reply).includes('OWNED_PRIVATE_JOIN_CLOSE_FAILURE'), false);
    });

  test('MCP role join retains its actual commit after expiry and historical receipt through replay close failure: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t);
      f.mode.expireAfterCommit = true;
      const session = await connect(f, era), reply = await session.call();
      assert.equal(reply.ok, false);
      assert.equal(reply.error.code, 'RESULT_COMMITTED_OUTPUT_FAILED');
      assert.equal(reply.error.causeCode, 'RUN_DEADLINE_EXCEEDED');
      const retained = assertCommitted(f, reply, false);
      assert.equal(retained.result.revision, f.task.revision + 1);
      const committed = f.store.getTask(f.task.id);
      assert.equal(committed.revision, retained.result.revision);
      assert.equal(committed.assignment.id, retained.result.result.assignmentId);
      assert.equal(committed.assignment.holder.sessionUuid, ACTOR.sessionUuid);
      assert.equal(f.events().length, f.beforeEvents.length + 1);
      assert.equal(f.events().at(-1).action, 'claim');
      assert.equal(f.calls.writerFactories, 0);
      assert.equal(f.calls.detailWrites, 0);
      assert.equal(f.contexts[0].remainingMs(), 0);

      const transferred = setupTask(f.store, f.store.transferTask(f.task.id, {
        to: OTHER, reason: 'A real transfer after the recorded join.',
      }, contextFor(committed)));
      const beforeReplay = f.events();
      f.wall.now = Date.parse(transferred.assignment.expiresAt) + 1;
      f.configureRoles([]);
      f.mode.expireAfterCommit = false;
      f.mode.failClose = true;
      f.mode.forbidFresh = true;
      const replay = await session.call();
      assert.equal(replay.ok, false);
      assert.equal(replay.error.code, 'STORE_CLOSE_FAILED');
      assertCommitted(f, replay, true);
      assert.deepEqual(f.store.getRequest(f.input.requestId), retained);
      assert.deepEqual(f.store.getTask(f.task.id), transferred);
      assert.deepEqual(f.events(), beforeReplay);
      assert.deepEqual([f.calls.opens, f.calls.roleReads, f.calls.requestReads, f.calls.taskReads,
        f.calls.claims, f.calls.commits, f.calls.closes], [2, 1, 3, 0, 2, 1, 2]);
      assert.deepEqual(f.requestMethods, ['getRequestEvidence', 'getRequestEvidence', 'getRequestEvidence']);
      assert.equal(f.contexts.length, 2);
      assert.notEqual(f.contexts[0], f.contexts[1]);
      assert.equal(f.contexts[1].remainingMs(), BUDGET);
      assert.equal(JSON.stringify(replay).includes('OWNED_PRIVATE_JOIN_CLOSE_FAILURE'), false);
    });

  test('MCP role join retains complete native IDs and committed facts through detail and close failure: ' + era,
    { timeout: 15000 }, async t => {
      const taskId = '😀'.repeat(100), requestId = '"'.repeat(200);
      assert.equal(taskId.length, 200);
      assert.equal(requestId.length, 200);
      // Both native IDs are valid and admitted. Unlike a large task title, their
      // exact JSON encodings remain in the actual short receipt and whole detail.
      const f = fixture(t, { largeTitle: true, taskId, requestId });
      f.mode.failDetails = true;
      f.mode.failClose = true;
      const session = await connect(f, era), reply = await session.call();
      assert.equal(reply.ok, false);
      assert.equal(reply.error.code, 'RESULT_COMMITTED_OUTPUT_FAILED');
      assert.equal(reply.error.causeCode, 'MCP_TASK_OPERATION_FAILED');
      assert.equal(reply.cleanupFailed, true);
      const retained = assertCommitted(f, reply, false);
      assert.equal(reply.taskId, taskId);
      const committed = f.store.getTask(taskId);
      assert.equal(committed.assignment.id, retained.result.result.assignmentId);
      assert.equal(committed.assignment.holder.sessionUuid, ACTOR.sessionUuid);
      const whole = f.detailValues[0];
      assert.equal(whole.requestId, f.input.requestId);
      assert.deepEqual(whole.target, { kind: 'task', id: taskId });
      assert.equal(whole.revision, f.task.revision + 1);
      assert.deepEqual(whole.result, retained.result.result);
      assert.equal(Object.hasOwn(whole, 'task'), false);
      const wholeWithFacts = { ...whole, requestId: retained.result.requestId,
        taskId: retained.result.target.id, revision: retained.result.revision,
        eventSeq: retained.result.eventSeq, result: retained.result.result,
        committed: true, replayed: false };
      assert.ok(Buffer.byteLength(JSON.stringify(wholeWithFacts) + '\n', 'utf8') > 1792,
        'The actual native short receipt with its mandatory facts genuinely requires detail.');
      assert.equal(reply.requestId, requestId);
      assert.equal(Object.hasOwn(reply, 'resultOmitted'), false);
      assert.equal(f.events().length, f.beforeEvents.length + 1);
      assert.deepEqual([f.calls.roleReads, f.calls.claims, f.calls.commits, f.calls.closes,
        f.calls.writerFactories, f.calls.detailWrites], [1, 1, 1, 1, 1, 1]);
      assert.equal(f.contexts.length, 1);
      assert.equal(f.contexts[0].remainingMs(), BUDGET);
      assert.equal(/OWNED_PRIVATE_JOIN_(DETAIL|CLOSE)_FAILURE/.test(JSON.stringify(reply)), false);
    });

  test('MCP role join admits the actual selected task identity before any native mutation: ' + era,
    { timeout: 15000 }, async t => {
      const longId = '"'.repeat(200);
      const f = fixture(t, { taskId: longId, requestId: longId });
      const session = await connect(f, era), reply = await session.call();
      assert.equal(reply.ok, false);
      assert.equal(reply.error.code, 'MCP_TASK_OUTPUT_TOO_LARGE');
      assert.equal(reply.effect, 'absent');
      assert.equal(Object.hasOwn(reply, 'committed'), false);
      assert.deepEqual(f.input, { requestId: longId });
      assert.equal(f.store.getTask(longId).id, longId);
      assertUnchanged(f);
      assert.deepEqual([f.calls.opens, f.calls.roleReads, f.calls.claims, f.calls.commits,
        f.calls.closes, f.calls.writerFactories, f.calls.detailWrites], [1, 1, 0, 0, 1, 0, 0]);
      assert.equal(f.contexts.length, 1);
    });
}
