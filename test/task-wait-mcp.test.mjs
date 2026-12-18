import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCallerBoundServer, createReadOnlyServer } from '../src/mcp-server.mjs';
import { initializeProject, initializeSourceProject, loadProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore, StoreError } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { DatabaseSync } from 'node:sqlite';
import { readTaskReplay, replayWaitTask } from '../src/role-join.mjs';
import { runCLI } from '../src/cli.mjs';
import { reserveRun } from '../src/lifecycle.mjs';
import { inspectRun } from '../src/runner.mjs';
import { VERSION } from '../src/version.mjs';

const TOOL = 'shift_tasks_wait';
const ACTOR = { sessionUuid: 'af010001-1111-4111-8111-111111111111', name: 'Wait holder' };
const OTHER = { sessionUuid: 'af010002-2222-4222-8222-222222222222', name: 'Next wait holder' };
const NEXT = 'Reconcile this same reserved operation before any start.';
const context = (actor, task, requestId = randomUUID()) => ({
  actor, requestId,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});
const events = f => f.store.events({ limit: 1000 }).items;
const delta = (after, before) => Object.fromEntries(Object.keys(after).map(key => [key, after[key] - before[key]]));

function currentTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function assertReceiptIntent(receipt, projectId, taskId, input, context) {
  const intent = { projectId, operation: 'wait', targetId: taskId,
    actor: { ...context.actor, role: context.actor.role ?? null },
    expectedRevision: context.expectedRevision, assignmentId: context.assignmentId,
    ...(Object.hasOwn(context, 'assignmentGeneration')
      ? { assignmentGeneration: context.assignmentGeneration } : {}), input };
  const digest = createHash('sha256').update(canonicalJSON(intent)).digest('hex');
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.equal(Object.hasOwn(receipt.result, 'task'), false);
  assert.equal(receipt.digest, digest);
  assert.equal(receipt.result.digest, digest);
  assert.equal(receipt.result.requestId, context.requestId);
  assert.equal(receipt.result.operation, 'wait');
  assert.equal(receipt.result.projectId, projectId);
  assert.equal(receipt.result.actorId, context.actor.sessionUuid);
  assert.deepEqual(receipt.result.target, { kind: 'task', id: taskId });
}

// Like the existing launch integration control, reserve the actual local M05
// operation. This fixture never calls startRun or writes fabricated phase records.
async function fixture(t, { allowRelease = false, taskId = 'wait-task' } = {}) {
  const outer = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-wait-mcp-')));
  const root = path.join(outer, 'project'), sourceRoot = path.join(outer, 'source-only');
  fs.mkdirSync(root);
  fs.mkdirSync(sourceRoot);
  const sessions = [], handles = new Set();
  t.after(async () => {
    const closed = await Promise.allSettled(sessions.flatMap(({ client, serving }) => [
      client.close(), serving.close(),
    ]));
    try { for (const handle of handles) handle.close(); }
    finally { fs.rmSync(outer, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    for (const result of closed) assert.equal(result.status, 'fulfilled', String(result.reason));
  });
  const initial = initializeProject(root, { id: 'wait-mcp' });
  initializeSourceProject(sourceRoot, { id: 'wait-source-only' });
  const commandBytes = Buffer.from(JSON.stringify({
    schemaVersion: 1, executable: process.execPath,
    args: ['-e', 'throw new Error("The wait fixture must never launch a payload.");'],
    cwd: '.', artifacts: ['result.txt'], resultRef: 'result.txt',
  }) + '\n');
  fs.writeFileSync(path.join(root, 'command.json'), commandBytes, { flag: 'wx' });
  const config = JSON.parse(fs.readFileSync(initial.profileFile, 'utf8'));
  config.runner = { adapter: 'local', commands: {
    'command.json': createHash('sha256').update(commandBytes).digest('hex'),
  } };
  config.policy.allowWaitRelease = allowRelease;
  fs.writeFileSync(initial.profileFile, JSON.stringify(config) + '\n');
  const profile = loadProject(root);
  const f = { root, sourceRoot, profile, sessions, handles, wall: Date.now(), forbidFresh: false,
    observed: [], inputs: [], cliInputs: [], cliInspections: 0,
    calls: { opens: 0, taskReads: 0, requestReads: 0, inspections: 0, waits: 0, closes: 0 } };
  f.store = openStore({ ...taskStoreOptions(profile), initialize: true, now: () => f.wall,
    authorize: () => true });
  handles.add(f.store);
  assert.equal(fs.readFileSync(profile.dbPath).subarray(0, 16).toString(), 'SQLite format 3\0');
  const created = currentTask(f.store, f.store.createTask({ id: taskId, title: 'Retain the actual reserved operation',
    acceptance: 'Observe this operation without creating another one.', resource: 'wait-resource',
  }, context(ACTOR)));
  f.task = currentTask(f.store, f.store.claimTask(created.id, {}, context(ACTOR, created)));
  f.reservation = await reserveRun({
    projectRoot: root, projectId: profile.projectId, taskId: f.task.id, resourceId: f.task.resource,
    taskRevision: f.task.revision, assignmentId: f.task.assignment.id,
    initiatingSessionId: ACTOR.sessionUuid, attemptId: randomUUID(),
    commandRef: 'command.json', shiftVersion: VERSION,
  });
  assert.equal(f.reservation.state, 'reserved');
  const operationDirectory = path.dirname(path.join(root, f.reservation.receiptRef));
  f.operationFiles = () => Object.fromEntries(fs.readdirSync(operationDirectory).sort()
    .map(name => [name, fs.readFileSync(path.join(operationDirectory, name))]));
  f.originalOperationFiles = f.operationFiles();
  f.assertOperationUnchanged = () => {
    assert.deepEqual(f.operationFiles(), f.originalOperationFiles,
      'Wait and replay must not publish a launch claim, phase, output or replacement reservation.');
    assert.equal(fs.existsSync(path.join(root, 'result.txt')), false);
  };
  f.setReleasePolicy = allowed => {
    const current = JSON.parse(fs.readFileSync(profile.profileFile, 'utf8'));
    current.policy.allowWaitRelease = allowed;
    fs.writeFileSync(profile.profileFile, JSON.stringify(current) + '\n');
  };
  f.ports = {
    taskStore(options) {
      f.calls.opens++;
      assert.equal(options.initialize, false);
      assert.equal(typeof options.verifyInspection, 'function');
      f.operationContext = options.operationContext;
      const native = openStore({ ...options, now: () => f.wall });
      handles.add(native);
      return {
        ...native,
        getTask(id) {
          f.calls.taskReads++;
          assert.equal(f.forbidFresh, false, 'A retained request must not read the current task.');
          return native.getTask(id);
        },
        getRequest(...args) { f.calls.requestReads++; return native.getRequest(...args); },
        getRequestEvidence(...args) { f.calls.requestReads++; return native.getRequestEvidence(...args); },
        waitTask(id, input, ctx, options) {
          f.calls.waits++;
          assert.equal(options.includeOutcome, true);
          f.inputs.push(structuredClone({ id, input, context: ctx }));
          return native.waitTask(id, input, ctx, options);
        },
        close() {
          f.calls.closes++;
          native.close();
          handles.delete(native);
          if (f.failClose) throw new Error('close failed after matched wait replay');
        },
      };
    },
    async taskInspector(selected, task, options) {
      f.calls.inspections++;
      assert.equal(f.forbidFresh, false, 'Historical replay must not inspect again.');
      assert.equal(options.operationContext, f.operationContext);
      assert.equal(typeof options.onRecovery, 'function');
      const observation = await inspectRun(selected, task, options);
      f.observed.push(structuredClone(observation));
      return observation;
    },
  };
  return f;
}

async function connect(f, era, { actor = ACTOR, mode = 'bound' } = {}) {
  const server = mode === 'readonly'
    ? createReadOnlyServer({ projectPath: f.root, env: {} })
    : createCallerBoundServer({
      projectPath: mode === 'source-only' ? f.sourceRoot : f.root, actor,
      env: { NOMERA_SHIFT_SESSION_ID: OTHER.sessionUuid, NOMERA_SHIFT_AGENT: OTHER.name }, ...f.ports,
    });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const outgoing = [], manual = new Map();
  const sendRequest = wire.send.bind(wire);
  wire.send = (...args) => {
    outgoing.push(structuredClone(args[0]));
    return sendRequest(...args);
  };
  const frames = [], send = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'wait-mcp-test', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => server, { transport: serverWire });
  const session = { client, serving };
  f.sessions.push(session);
  await client.connect(wire);
  const receive = wire.onmessage;
  wire.onmessage = (message, ...rest) => {
    if (manual.has(message.id)) {
      const resolve = manual.get(message.id);
      manual.delete(message.id);
      resolve(message);
      return;
    }
    return receive?.(message, ...rest);
  };
  assert.equal(client.getProtocolEra(), era);
  session.call = async input => {
    const first = frames.length;
    await client.callTool({ name: TOOL, arguments: input });
    const replies = frames.slice(first).filter(value => value.result?.content);
    assert.equal(replies.length, 1);
    assert.ok(Buffer.byteLength(JSON.stringify(replies[0]) + '\n', 'utf8') <= 2048);
    return JSON.parse(replies[0].result.content[0].text);
  };
  session.rawCall = async (tool, input, rpcId) => {
    // Preserve the real SDK request's protocol and client metadata in both eras.
    const template = outgoing.findLast(message => message.method === 'tools/call');
    assert.ok(template);
    const request = {
      ...structuredClone(template),
      id: rpcId,
      params: { ...structuredClone(template.params), name: tool, arguments: input },
    };
    let timer;
    const pending = new Promise((resolve, reject) => {
      manual.set(rpcId, resolve);
      timer = setTimeout(() => reject(new Error('Raw task call timed out.')), 15000);
    });
    try {
      await wire.send(request);
      const frame = await pending;
      assert.equal(frame.id, rpcId);
      return frame;
    } finally {
      clearTimeout(timer);
      manual.delete(rpcId);
    }
  };
  return session;
}

const operand = (f, task = f.task, extra = {}) => ({
  taskId: task.id, requestId: randomUUID(), expectedRevision: task.revision,
  assignmentId: task.assignment.id, assignmentGeneration: task.assignmentGeneration,
  runId: f.reservation.runId, next: NEXT, ...extra,
});

async function historicalCLI(f, requestId, { extra = [], actor = ACTOR, exitCode = 0 } = {}) {
  const result = await runCLI(['task', 'wait', f.task.id, '--project', f.root,
    '--agent-id', actor.sessionUuid, '--agent', actor.name, '--request-id', requestId,
    '--run', f.reservation.runId, '--next', NEXT, ...extra], {
    cwd: f.root, env: {},
    openStore(options) {
      const native = openStore({ ...options, now: () => f.wall });
      return { ...native,
        getTask() { assert.fail('Historical CLI must not substitute the current task.'); },
        waitTask() { assert.fail('Historical CLI must not dispatch a second wait.'); },
      };
    },
    async inspect() { assert.fail('Historical CLI must not inspect again.'); },
    async launch() { assert.fail('Historical CLI must not launch.'); },
  });
  assert.equal(result.exitCode, exitCode, result.output);
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  return JSON.parse(result.output);
}

function assertNoEffect(f, requestId, task, beforeEvents) {
  assert.equal(f.store.getRequest(requestId), null);
  assert.deepEqual(f.store.getTask(task.id), task);
  assert.deepEqual(events(f), beforeEvents);
}

for (const era of ['legacy', 'modern']) {
  for (const operation of ['wait', 'resume']) {
    test('MCP native ' + operation + ' rejects oversized recovery admission before inspection: ' + era,
      { timeout: 15000 }, async t => {
        const f = await fixture(t, { taskId: 't'.repeat(128) });
        assert.equal(f.task.run, null);
        if (operation === 'resume') {
          // Link the real reservation through the native historical Store form.
          const linked = f.store.waitTask(f.task.id, {
            run: {
              runId: f.reservation.runId,
              attemptId: f.reservation.attemptId,
              resourceId: f.reservation.resourceId,
            },
            nextAction: NEXT,
          }, context(ACTOR, f.task), { includeOutcome: true });
          f.task = currentTask(f.store, linked.result);
          assert.equal(f.task.run.state, 'uninspected');
          assert.equal(f.task.run.inspection, null);
          assert.equal(Object.hasOwn(f.task.run, 'receiptRef'), false);
        }
        let resumes = 0;
        const openTaskStore = f.ports.taskStore;
        f.ports.taskStore = options => {
          const native = openTaskStore(options);
          return {
            ...native,
            resumeTask(...args) {
              resumes++;
              return native.resumeTask(...args);
            },
          };
        };
        const bound = await connect(f, era);
        // Capture an SDK request template without reading or changing a task.
        const invalid = await bound.call({});
        assert.equal(invalid.error.code, 'TASK_OPERATION_INPUT_INVALID');
        const requestId = '\\'.repeat(194), rpcId = 'r'.repeat(510);
        const input = {
          taskId: f.task.id, requestId, expectedRevision: f.task.revision,
          assignmentId: f.task.assignment.id,
          assignmentGeneration: f.task.assignmentGeneration,
          ...(operation === 'wait' ? { runId: f.reservation.runId, next: NEXT } : {}),
        };
        assert.equal(input.taskId.length, 128);
        assert.equal(input.requestId.length, 194);
        assert.equal(Buffer.byteLength(JSON.stringify(rpcId), 'utf8'), 512);
        assert.equal(Object.hasOwn(input, 'receiptRef'), false);
        const beforeTask = f.store.getTask(f.task.id);
        const beforeEvents = events(f), beforeCalls = { ...f.calls };
        const frame = await bound.rawCall('shift_tasks_' + operation, input, rpcId);
        const frameBytes = Buffer.byteLength(JSON.stringify(frame) + '\n', 'utf8');
        t.diagnostic(JSON.stringify({ operation, era, frameBytes,
          inspections: f.calls.inspections - beforeCalls.inspections }));
        assert.ok(frame.result?.content);
        assert.equal(frame.result.isError, true);
        assert.ok(frameBytes <= 2048,
          'The complete actual-ID response, including framing, must fit: ' + frameBytes);
        const reply = JSON.parse(frame.result.content[0].text);
        assert.equal(reply.ok, false);
        assert.equal(reply.error.code, 'MCP_TASK_OUTPUT_TOO_LARGE');
        assert.equal(reply.effect, 'absent');
        assert.equal(reply.requestId, requestId);
        assert.equal(reply.taskId, input.taskId);
        for (const key of ['observedAt', 'runState', 'runnerState'])
          assert.equal(Object.hasOwn(reply, key), false);
        assert.deepEqual(delta(f.calls, beforeCalls), {
          opens: 1, taskReads: 1, requestReads: 1,
          inspections: 0, waits: 0, closes: 1,
        });
        assert.equal(resumes, 0);
        assert.deepEqual(f.observed, []);
        assertNoEffect(f, requestId, beforeTask, beforeEvents);
        f.assertOperationUnchanged();
      });
  }

  test('MCP wait has closed discovery and links one actual reserved operation without a launch: ' + era,
    { timeout: 15000 }, async t => {
      const f = await fixture(t);
      const bound = await connect(f, era);
      const readonly = await connect(f, era, { mode: 'readonly' });
      const sourceOnly = await connect(f, era, { mode: 'source-only' });
      for (const session of [bound, readonly, sourceOnly]) {
        const tools = [];
        let cursor;
        do {
          const page = await session.client.listTools(cursor === undefined ? {} : { cursor });
          tools.push(...page.tools);
          cursor = page.nextCursor;
        } while (cursor !== undefined);
        const definition = tools.find(tool => tool.name === TOOL);
        if (session === bound) {
          assert.ok(definition);
          assert.equal(definition.annotations.readOnlyHint, false);
          assert.equal(definition.inputSchema.additionalProperties, false);
          assert.deepEqual([...definition.inputSchema.required].sort(),
            ['taskId', 'requestId', 'expectedRevision', 'assignmentId', 'runId', 'next'].sort());
          assert.deepEqual(Object.keys(definition.inputSchema.properties).sort(),
            ['taskId', 'requestId', 'expectedRevision', 'assignmentId', 'assignmentGeneration',
              'runId', 'receiptRef', 'next', 'release', 'ownerProof', 'expectedPolicyRevision'].sort());
          assert.equal(definition.inputSchema.required.includes('ownerProof'), false);
          assert.equal(definition.inputSchema.required.includes('expectedPolicyRevision'), false);
          assert.equal(definition.inputSchema.properties.ownerProof.type, 'object');
          assert.equal(definition.inputSchema.properties.ownerProof.additionalProperties, true);
          assert.deepEqual(definition.inputSchema.properties.expectedPolicyRevision.anyOf, [
            { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, { type: 'null' },
          ]);
          assert.equal(Object.hasOwn(definition.inputSchema.properties.release, 'default'), false);
        } else assert.equal(definition, undefined);
      }
      const beforeEvents = events(f), beforeCalls = { ...f.calls };
      for (const session of [readonly, sourceOnly]) {
        const input = operand(f), reply = await session.call(input);
        assert.equal(reply.error.code, 'MCP_TOOL_NOT_FOUND');
        assertNoEffect(f, input.requestId, f.task, beforeEvents);
      }
      for (const extra of [
        { run: {} }, { inspection: {} }, { actor: OTHER }, { projectPath: f.root },
        { taskInspector: 'public-override' }, { operationContext: {} }, { release: 'true' },
        { runId: 'not a portable run ID' }, { runId: 'r'.repeat(129) }, { next: '   ' },
      ]) {
        const input = operand(f, f.task, extra), reply = await bound.call(input);
        assert.equal(reply.ok, false, JSON.stringify(reply));
        assert.equal(reply.error.code, 'TASK_OPERATION_INPUT_INVALID');
        assertNoEffect(f, input.requestId, f.task, beforeEvents);
      }
      const missing = operand(f);
      delete missing.assignmentId;
      assert.equal((await bound.call(missing)).error.code, 'TASK_OPERATION_INPUT_INVALID');
      assertNoEffect(f, missing.requestId, f.task, beforeEvents);
      assert.deepEqual(f.calls, beforeCalls, 'Closed inputs must fail before Store or the inspector.');

      const input = operand(f), reply = await bound.call(input);
      assert.equal(reply.ok, true, JSON.stringify(reply));
      assert.equal(reply.committed, true);
      assert.equal(reply.replayed, false);
      assert.deepEqual(delta(f.calls, beforeCalls), {
        opens: 1, taskReads: 1, requestReads: 1, inspections: 1, waits: 1, closes: 1,
      });
      const after = f.store.getTask(f.task.id), receipt = f.store.getRequest(input.requestId);
      assert.equal(after.revision, f.task.revision + 1);
      assert.equal(after.state, 'blocked');
      assert.equal(after.blocker, 'reconciliation_required');
      assert.equal(after.run.state, 'unknown');
      assert.equal(after.run.inspection.runnerState, 'reserved');
      assert.equal(after.run.runId, f.reservation.runId);
      assert.equal(after.run.attemptId, f.reservation.attemptId);
      assert.equal(after.run.receiptRef, f.reservation.receiptRef);
      assert.deepEqual(after.run.instance, {});
      assert.deepEqual(after.assignment, f.task.assignment);
      assert.equal(after.assignmentGeneration, f.task.assignmentGeneration);
      assert.deepEqual(after.acceptance, f.task.acceptance);
      assert.deepEqual(after.runHistory, f.task.runHistory);
      assert.deepEqual(after.lastConfirmed, f.task.lastConfirmed);
      assert.equal(after.nextAction, NEXT);
      assert.equal(receipt.operation, 'wait');
      const original = f.inputs.at(-1);
      assert.deepEqual(original.context.actor, ACTOR);
      assert.deepEqual(original.input, {
        run: { runId: f.reservation.runId, attemptId: f.reservation.attemptId,
          resourceId: f.reservation.resourceId, receiptRef: f.reservation.receiptRef,
          instance: {}, shiftVersion: VERSION },
        nextAction: NEXT, release: false, inspection: f.observed[0],
      });
      assertReceiptIntent(receipt, f.profile.projectId, f.task.id, original.input, original.context);
      assert.equal(original.context.expectedRevision, input.expectedRevision);
      assert.equal(original.context.assignmentId, input.assignmentId);
      assert.equal(original.context.assignmentGeneration, input.assignmentGeneration);
      assert.equal(reply.eventSeq, receipt.result.eventSeq);
      assert.equal(events(f).length, beforeEvents.length + 1);
      assert.equal(events(f).at(-1).action, 'wait');
      f.assertOperationUnchanged();
    });

  test('MCP wait replays the real CLI receipt after ownership and policy changes without inspection: ' + era,
    { timeout: 15000 }, async t => {
      const f = await fixture(t, { allowRelease: true });
      const requestId = randomUUID();
      const cli = await runCLI(['task', 'wait', f.task.id, '--project', f.root,
        '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name, '--request-id', requestId,
        '--revision', String(f.task.revision), '--assignment', f.task.assignment.id,
        '--generation', String(f.task.assignmentGeneration), '--run', f.reservation.runId,
        '--receipt', f.reservation.receiptRef, '--next', NEXT, '--release'], {
        cwd: f.root, env: {},
        openStore(options) {
          const native = openStore({ ...options, now: () => f.wall });
          return { ...native, waitTask(id, input, context, options) {
            f.cliInputs.push(structuredClone({ id, input, context }));
            return native.waitTask(id, input, context, options);
          } };
        },
        async inspect(...args) { f.cliInspections++; return inspectRun(...args); },
        async launch() { assert.fail('wait must never launch a process'); },
      });
      assert.equal(cli.exitCode, 0, cli.output);
      const receipt = f.store.getRequest(requestId);
      assert.equal(receipt.operation, 'wait');
      const original = f.cliInputs[0];
      assert.equal(original.input.release, true);
      assert.equal(original.input.inspection.runnerState, 'reserved');
      assertReceiptIntent(receipt, f.profile.projectId, f.task.id, original.input, original.context);
      const released = currentTask(f.store, receipt.result);
      assert.equal(released.assignment, null);
      let current = currentTask(f.store, f.store.claimTask(f.task.id, {}, context(OTHER, released)));
      current = currentTask(f.store, f.store.commentTask(current.id, { text: 'The next owner retained the same operation.' },
        context(OTHER, current)));
      assert.equal(current.assignment.holder.sessionUuid, OTHER.sessionUuid);
      f.wall = Date.parse(current.assignment.expiresAt) + 1;
      f.setReleasePolicy(false);
      f.forbidFresh = true;
      const bound = await connect(f, era), foreign = await connect(f, era, { actor: OTHER });
      const input = operand(f, f.task, { requestId, receiptRef: f.reservation.receiptRef, release: true });
      const beforeEvents = events(f), beforeCalls = { ...f.calls };
      const reply = await bound.call(input);
      assert.equal(reply.ok, true, JSON.stringify(reply));
      assert.equal(reply.committed, true);
      assert.equal(reply.replayed, true);
      assert.equal(reply.eventSeq, receipt.result.eventSeq);
      assert.equal(reply.digest, receipt.digest);
      assert.deepEqual(reply.result, receipt.result.result);
      assert.equal(f.inputs.length, 0, 'A matched replay must not dispatch wait again.');
      assert.deepEqual(delta(f.calls, beforeCalls), {
        opens: 1, taskReads: 0, requestReads: 1, inspections: 0, waits: 0, closes: 1,
      });

      const cliReplay = await historicalCLI(f, requestId,
        { extra: ['--receipt', f.reservation.receiptRef, '--release'] });
      assert.equal(cliReplay.replayed, true);
      assert.equal(cliReplay.digest, receipt.digest);
      assert.deepEqual(cliReplay.result, receipt.result.result);
      f.failClose = true;
      let closed;
      try { closed = await bound.call(input); } finally { f.failClose = false; }
      assert.equal(closed.ok, false);
      assert.equal(closed.error.code, 'STORE_CLOSE_FAILED');
      assert.equal(closed.committed, true);
      assert.equal(closed.replayed, true);
      assert.equal(closed.eventSeq, receipt.result.eventSeq);
      assert.equal(closed.revision, receipt.result.revision);
      const renamed = await connect(f, era,
        { actor: { ...ACTOR, name: 'Same wait UUID with a different name' } });
      const refuseChangedRole = () => assert.throws(() => replayWaitTask(
        readTaskReplay(f.store, requestId, f.profile.projectId), f.task.id, input,
        { ...original.context, actor: { ...ACTOR, role: 'different-original-role' } }),
      { code: 'REQUEST_ID_CONFLICT' });
      refuseChangedRole();
      const missingGeneration = { ...input };
      delete missingGeneration.assignmentGeneration;
      for (const [session, changed] of [
        [bound, { ...input, next: 'A different requested next action.' }],
        [bound, { ...input, runId: 'different-existing-run' }],
        [bound, { ...input, receiptRef: 'different-receipt' }],
        [bound, { ...input, release: false }],
        [bound, { ...input, expectedRevision: input.expectedRevision + 1 }],
        [bound, { ...input, assignmentId: randomUUID() }],
        [bound, { ...input, assignmentGeneration: input.assignmentGeneration + 1 }],
        [bound, missingGeneration], [foreign, input], [renamed, input],
      ]) {
        const conflict = await session.call(changed);
        assert.equal(conflict.ok, false, JSON.stringify(conflict));
        assert.equal(conflict.error.code, 'REQUEST_ID_CONFLICT');
        assert.deepEqual(f.store.getRequest(requestId), receipt);
        assert.deepEqual(f.store.getTask(f.task.id), current);
        assert.deepEqual(events(f), beforeEvents);
      }
      assert.equal(f.cliInspections, 1);
      assert.equal(f.calls.taskReads, 0);
      assert.equal(f.calls.inspections, 0);
      f.assertOperationUnchanged();

      // The ordinary receipt is physically gone; public intent must still match
      // the permanent event before returning the existing expiry envelope.
      f.wall += 24 * 60 * 60 * 1000 + 1;
      const cleaner = createSqliteClient({ ...taskStoreOptions(f.profile), now: () => f.wall });
      try { assert.equal(cleaner.call('cleanupReceipts', { maxBatches: 4 }).error, null); }
      finally { cleaner.close(); }
      const evidence = f.store.getRequestEvidence(requestId);
      assert.equal(evidence.receipt, null);
      assert.equal(evidence.committed.digest, receipt.digest);
      refuseChangedRole();
      const expired = await bound.call(input);
      assert.equal(expired.ok, false, JSON.stringify(expired));
      assert.equal(expired.error.code, 'ALREADY_COMMITTED');
      assert.equal(expired.committed, true);
      assert.equal(expired.effect, 'committed');
      assert.equal(expired.replayed, false);
      assert.equal(expired.eventSeq, receipt.result.eventSeq);
      assert.equal(expired.currentRevision, current.revision);
      const cliExpired = await historicalCLI(f, requestId,
        { extra: ['--receipt', f.reservation.receiptRef, '--release'], exitCode: 1 });
      assert.equal(cliExpired.error.code, 'ALREADY_COMMITTED');
      assert.equal(cliExpired.error.details.committed.digest, receipt.digest);
      assert.equal(cliExpired.error.details.currentRevision, current.revision);
      // Compare both transports with the actual inspection captured before the original commit.
      // TTL cleanup must not replace these six facts with current task or driver state.
      for (const output of [expired, cliExpired]) {
        for (const [from, to] of [['runId', 'runId'], ['state', 'runState'],
          ['runnerState', 'runnerState'], ['receiptRef', 'receiptRef'],
          ['observedAt', 'observedAt'], ['observationRef', 'observationRef']]) {
          const originalValue = original.input.inspection[from];
          assert.equal(Object.hasOwn(output, to), typeof originalValue === 'string',
            'Expiry preserves the original presence of ' + from);
          if (typeof originalValue === 'string') assert.equal(output[to], originalValue,
            'Expiry preserves the original value of ' + from);
        }
      }
      for (const [session, changed] of [
        [renamed, input], [foreign, input],
        [bound, { ...input, next: 'Changed after expiry.' }],
        [bound, { ...input, runId: 'different-existing-run' }],
        [bound, { ...input, receiptRef: 'different-receipt' }],
        [bound, { ...input, release: false }],
        [bound, { ...input, expectedRevision: input.expectedRevision + 1 }],
        [bound, { ...input, assignmentId: randomUUID() }],
        [bound, { ...input, assignmentGeneration: input.assignmentGeneration + 1 }],
        [bound, missingGeneration],
      ]) {
        const conflict = await session.call(changed);
        assert.equal(conflict.error.code, 'REQUEST_ID_CONFLICT', JSON.stringify(conflict));
        assert.notEqual(conflict.committed, true);
      }
      const wrongOperation = await historicalCLI(f,
        beforeEvents.find(e => e.action === 'create').details.requestId, { exitCode: 1 });
      assert.equal(wrongOperation.error.code, 'REQUEST_ID_CONFLICT');
      assert.equal(f.cliInputs.length, 1);
      assert.equal(f.calls.waits, 0);
      assert.equal(f.calls.taskReads, 0);
      assert.equal(f.calls.inspections, 0);
      assert.deepEqual(f.store.getTask(f.task.id), current);
      assert.deepEqual(events(f), beforeEvents);
      f.assertOperationUnchanged();

    });

  test('MCP wait preserves absent inspection and release in a real native legacy receipt: ' + era,
    { timeout: 15000 }, async t => {
      const f = await fixture(t);
      const nativeInput = { run: { runId: f.reservation.runId, attemptId: f.reservation.attemptId,
        resourceId: f.reservation.resourceId, receiptRef: f.reservation.receiptRef },
        nextAction: NEXT };
      const request = context(ACTOR, f.task);
      const original = f.store.waitTask(f.task.id, nativeInput, request, { includeOutcome: true });
      assert.equal(original.replayed, false);
      const receipt = f.store.getRequest(request.requestId);
      assert.equal(Object.hasOwn(nativeInput, 'inspection'), false);
      assert.equal(Object.hasOwn(nativeInput, 'release'), false);
      assertReceiptIntent(receipt, f.profile.projectId, f.task.id, nativeInput, request);
      const waited = currentTask(f.store, original.result);
      assert.equal(waited.run.state, 'uninspected');
      const current = currentTask(f.store, f.store.commentTask(f.task.id,
        { text: 'Later history must not replace old run facts.' }, context(ACTOR, waited)));
      const beforeEvents = events(f);
      f.forbidFresh = true;
      const bound = await connect(f, era);
      const input = operand(f, f.task, { requestId: request.requestId });
      const reply = await bound.call(input);
      assert.equal(reply.ok, true, JSON.stringify(reply));
      assert.equal(reply.replayed, true);
      assert.equal(reply.committed, true);
      assert.equal(reply.eventSeq, receipt.result.eventSeq);
      assert.equal(reply.digest, receipt.digest);
      assert.deepEqual(reply.result, receipt.result.result);
      assert.equal(f.inputs.length, 0, 'A native metadata replay must not dispatch wait again.');
      for (const release of [false, true]) {
        const conflict = await bound.call({ ...input, release });
        assert.equal(conflict.ok, false);
        assert.equal(conflict.error.code, 'REQUEST_ID_CONFLICT');
      }
      assert.equal(f.calls.taskReads, 0);
      assert.equal(f.calls.inspections, 0);
      assert.deepEqual(f.store.getRequest(request.requestId), receipt);
      assert.deepEqual(f.store.getTask(f.task.id), current);
      assert.deepEqual(events(f), beforeEvents);
      f.assertOperationUnchanged();
    });


  test('wait replay uses submitted receipt coordinates and refuses nonpublic native forms: ' + era,
    { timeout: 15000 }, async t => {
      const f = await fixture(t);
      const initial = f.store.waitTask(f.task.id, {
        run: { runId: f.reservation.runId, resourceId: f.task.resource,
          receiptRef: f.reservation.receiptRef }, nextAction: NEXT,
      }, context(ACTOR, f.task), { includeOutcome: true });
      let current = currentTask(f.store, initial.result);
      const originalInput = { run: { runId: f.reservation.runId,
        resourceId: f.task.resource, receiptRef: 'original-incoming-receipt.json' },
        nextAction: NEXT, release: false };
      const originalContext = context(ACTOR, current);
      const actual = f.store.waitTask(f.task.id, originalInput, originalContext, { includeOutcome: true });
      current = currentTask(f.store, actual.result);
      assert.equal(current.run.receiptRef, f.reservation.receiptRef);
      assert.notEqual(current.run.receiptRef, originalInput.run.receiptRef);
      const receipt = f.store.getRequest(originalContext.requestId);
      assertReceiptIntent(receipt, f.profile.projectId, f.task.id, originalInput, originalContext);
      const event = events(f).find(e => e.seq === receipt.result.eventSeq);
      assert.equal(event.details.requestRunReceiptRef, originalInput.run.receiptRef);
      const input = operand(f, f.task, {
        requestId: originalContext.requestId, expectedRevision: originalContext.expectedRevision,
        assignmentId: originalContext.assignmentId, assignmentGeneration: originalContext.assignmentGeneration,
      });
      f.forbidFresh = true;
      const bound = await connect(f, era);
      for (const publicInput of [input, { ...input, receiptRef: originalInput.run.receiptRef, release: false }]) {
        const reply = await bound.call(publicInput);
        assert.equal(reply.ok, true, JSON.stringify(reply));
        assert.equal(reply.replayed, true);
        assert.equal(reply.digest, receipt.digest);
      }
      const oldCoordinate = await bound.call({ ...input, receiptRef: current.run.receiptRef });
      assert.equal(oldCoordinate.error.code, 'REQUEST_ID_CONFLICT');
      const cli = await historicalCLI(f, originalContext.requestId);
      assert.equal(cli.digest, receipt.digest);
      assert.equal(cli.replayed, true);
      const savedEvents = events(f);
      assert.deepEqual(f.store.getTask(f.task.id), current);
      assert.deepEqual(f.store.getRequest(originalContext.requestId), receipt);

      // Native Store accepts these inert fields, but neither is a closed public
      // operand. Their present/null event marker must never mean "omitted".
      for (const variant of [
        { receiptRef: { nativeOnly: true }, release: false },
        { receiptRef: 'ordinary-receipt.json', release: null },
      ]) {
        const nativeInput = { run: { runId: f.reservation.runId, resourceId: f.task.resource,
          receiptRef: variant.receiptRef }, nextAction: NEXT, release: variant.release };
        const request = context(ACTOR, current);
        const fresh = f.store.waitTask(f.task.id, nativeInput, request, { includeOutcome: true });
        current = currentTask(f.store, fresh.result);
        const nativeReceipt = f.store.getRequest(request.requestId), stableEvents = events(f);
        assertReceiptIntent(nativeReceipt, f.profile.projectId, f.task.id, nativeInput, request);
        const publicInput = operand(f, f.task, { requestId: request.requestId,
          expectedRevision: request.expectedRevision, assignmentId: request.assignmentId,
          assignmentGeneration: request.assignmentGeneration });
        const refused = await bound.call(publicInput);
        assert.equal(refused.error.code, 'REQUEST_ID_CONFLICT', JSON.stringify(refused));
        assert.notEqual(refused.committed, true);
        const cliRefused = await historicalCLI(f, request.requestId, { exitCode: 1 });
        assert.equal(cliRefused.error.code, 'REQUEST_ID_CONFLICT');
        assert.deepEqual(f.store.getRequest(request.requestId), nativeReceipt);
        assert.deepEqual(f.store.getTask(f.task.id), current);
        assert.deepEqual(events(f), stableEvents);
      }
      assert.equal(events(f).length, savedEvents.length + 2);
      assert.equal(f.calls.waits, 0);
      assert.equal(f.calls.taskReads, 0);
      assert.equal(f.calls.inspections, 0);
      f.assertOperationUnchanged();
    });

  test('wait replay identifies old missing event operands without observing the current task: ' + era,
    { timeout: 15000 }, async t => {
      const f = await fixture(t);
      const nativeInput = { run: { runId: f.reservation.runId, resourceId: f.task.resource },
        nextAction: NEXT };
      const request = context(ACTOR, f.task);
      const actual = f.store.waitTask(f.task.id, nativeInput, request, { includeOutcome: true });
      const current = currentTask(f.store, actual.result), receipt = f.store.getRequest(request.requestId);
      const originalEvent = events(f).find(e => e.seq === receipt.result.eventSeq);
      const input = operand(f, f.task, { requestId: request.requestId });
      f.forbidFresh = true;
      const bound = await connect(f, era);
      for (const field of ['assignmentGenerationBefore', 'nextAction',
        'requestRunReceiptRefPresent', 'requestRunReceiptRef',
        'requestReleasePresent', 'requestRelease']) {
        const oldEvent = structuredClone(originalEvent);
        assert.equal(Object.hasOwn(oldEvent.details, field), true);
        delete oldEvent.details[field];
        const db = new DatabaseSync(taskStoreOptions(f.profile).dbPath);
        try {
          assert.equal(db.prepare('UPDATE events SET json=? WHERE seq=?')
            .run(JSON.stringify(oldEvent), oldEvent.seq).changes, 1);
        } finally { db.close(); }
        const savedEvents = events(f);
        const refused = await bound.call(input);
        assert.equal(refused.error.code, 'REQUEST_REPLAY_UNAVAILABLE', field + ': ' + JSON.stringify(refused));
        assert.notEqual(refused.committed, true);
        const cliRefused = await historicalCLI(f, request.requestId, { exitCode: 1 });
        assert.equal(cliRefused.error.code, 'REQUEST_REPLAY_UNAVAILABLE', field);
        assert.deepEqual(f.store.getTask(f.task.id), current);
        assert.deepEqual(f.store.getRequest(request.requestId), receipt);
        assert.deepEqual(events(f), savedEvents);
      }
      assert.equal(f.calls.waits, 0);
      assert.equal(f.calls.taskReads, 0);
      assert.equal(f.calls.inspections, 0);
      f.assertOperationUnchanged();
    });

  test('MCP wait preserves release grants, native ownership fences and operation resource custody: ' + era,
    { timeout: 15000 }, async t => {
      const f = await fixture(t);
      const bound = await connect(f, era), foreign = await connect(f, era, { actor: OTHER });
      const beforeEvents = events(f);
      const missingGeneration = operand(f);
      delete missingGeneration.assignmentGeneration;
      for (const [session, input, code] of [
        [bound, operand(f, f.task, { release: true }), 'NOT_AUTHORIZED'],
        [bound, operand(f, f.task, { assignmentGeneration: f.task.assignmentGeneration + 1 }), 'STALE_ASSIGNMENT'],
        [bound, missingGeneration, 'INVALID_INPUT'],
        [foreign, operand(f), 'STALE_ASSIGNMENT'],
      ]) {
        const reply = await session.call(input);
        assert.equal(reply.ok, false, JSON.stringify(reply));
        assert.equal(reply.error.code, code);
        assertNoEffect(f, input.requestId, f.task, beforeEvents);
      }
      const wall = f.wall;
      f.wall = Date.parse(f.task.assignment.expiresAt) + 1;
      const expiredInput = operand(f), expired = await bound.call(expiredInput);
      assert.equal(expired.error.code, 'ASSIGNMENT_EXPIRED');
      assertNoEffect(f, expiredInput.requestId, f.task, beforeEvents);
      f.wall = wall;
      f.setReleasePolicy(true);
      const permitted = await connect(f, era);
      const input = operand(f, f.task, { receiptRef: f.reservation.receiptRef, release: true });
      const reply = await permitted.call(input);
      assert.equal(reply.ok, true, JSON.stringify(reply));
      assert.equal(reply.replayed, false);
      const released = f.store.getTask(f.task.id), receipt = f.store.getRequest(input.requestId);
      assert.equal(released.assignment, null);
      assert.equal(released.assignmentGeneration, f.task.assignmentGeneration + 1);
      assert.equal(released.run.runId, f.reservation.runId);
      assert.equal(released.run.state, 'unknown');
      assert.equal(released.state, 'blocked');
      assert.equal(released.blocker, 'reconciliation_required');
      assert.deepEqual(released.runHistory, f.task.runHistory);
      assert.deepEqual(released.acceptance, f.task.acceptance);
      assert.equal(f.inputs.at(-1).input.release, true);
      assertReceiptIntent(receipt, f.profile.projectId, f.task.id, f.inputs.at(-1).input, f.inputs.at(-1).context);
      assert.equal(events(f).length, beforeEvents.length + 1);
      assert.equal(events(f).at(-1).details.released, true);
      const competitor = currentTask(f.store, f.store.createTask({ id: 'wait-resource-competitor',
        title: 'Must not replace the reserved operation', acceptance: 'Wait for reconciliation.',
        resource: f.task.resource }, context(OTHER)));
      const beforeClaim = events(f), claimContext = context(OTHER, competitor);
      assert.throws(() => f.store.claimTask(competitor.id, {}, claimContext), { code: 'RESOURCE_BUSY' });
      assert.equal(f.store.getRequest(claimContext.requestId), null);
      assert.deepEqual(f.store.getTask(competitor.id), competitor);
      assert.deepEqual(f.store.getTask(f.task.id), released);
      assert.deepEqual(events(f), beforeClaim);
      f.assertOperationUnchanged();
    });
}

test('CLI fresh wait marks only an entered Store call as dispatched and unknown',
  { timeout: 15000 }, async t => {
    const f = await fixture(t);
    const before = f.store.getTask(f.task.id), beforeEvents = events(f);
    for (const stage of ['preflight', 'store']) {
      const requestId = randomUUID();
      const fault = stage === 'store'
        ? new StoreError('COMMIT_UNCONFIRMED',
          'Labelled fixture fault after Store entry; the native mutation is deliberately not invoked.',
          { indeterminate: true, effect: 'unknown', fixture: 'fresh-wait-dispatch' })
        : new StoreError('RUN_INSPECTION_CONTROL',
          'Labelled fixture fault before Store entry.');
      const calls = { opens: 0, inspections: 0, dispatches: 0, closes: 0 };
      let observed;
      const response = await runCLI([
        'task', 'wait', before.id, '--project', f.root,
        '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name,
        '--request-id', requestId, '--revision', String(before.revision),
        '--assignment', before.assignment.id, '--generation', String(before.assignmentGeneration),
        '--run', f.reservation.runId, '--receipt', f.reservation.receiptRef, '--next', NEXT,
      ], {
        cwd: f.root, env: {},
        openStore(options) {
          calls.opens++;
          assert.equal(options.initialize, false);
          const native = openStore({ ...options, now: () => f.wall });
          return {
            ...native,
            waitTask(id, input, context, control) {
              calls.dispatches++;
              assert.equal(id, before.id);
              assert.equal(context.requestId, requestId);
              assert.equal(context.actor.sessionUuid, ACTOR.sessionUuid);
              assert.equal(context.expectedRevision, before.revision);
              assert.equal(context.assignmentId, before.assignment.id);
              assert.equal(context.assignmentGeneration, before.assignmentGeneration);
              assert.equal(control.includeOutcome, true);
              assert.deepEqual(input.inspection, observed);
              // This is a caller-boundary fault, not a claim of a physical commit.
              throw fault;
            },
            close() { calls.closes++; return native.close(); },
          };
        },
        async inspect(profile, task, options) {
          calls.inspections++;
          assert.equal(task.id, before.id);
          if (stage === 'preflight') throw fault;
          observed = await inspectRun(profile, task, options);
          return observed;
        },
      });
      assert.equal(response.exitCode, 1, response.output);
      assert.equal(response.output.endsWith('\n'), true);
      assert.ok(Buffer.byteLength(response.output, 'utf8') <= 2048);
      const value = JSON.parse(response.output);
      assert.equal(value.ok, false);
      assert.equal(value.requestId, requestId);
      assert.equal(value.error.code, fault.code);
      assert.equal(value.error.message, fault.message);
      assert.equal(Object.hasOwn(value, 'committed'), false);
      assert.equal(Object.hasOwn(value, 'replayed'), false);
      assert.deepEqual(calls, { opens: 1, inspections: 1, dispatches: stage === 'store' ? 1 : 0, closes: 1 });
      if (stage === 'store') {
        assert.equal(value.dispatched, true);
        assert.equal(value.effect, 'unknown');
        assert.deepEqual(value.error.details, fault.details);
        assert.equal(value.runId, observed.runId);
        assert.equal(value.receiptRef, observed.receiptRef);
      } else {
        assert.equal(Object.hasOwn(value, 'dispatched'), false);
        assert.equal(Object.hasOwn(value, 'effect'), false);
      }
      assert.equal(f.store.getRequest(requestId), null);
      assert.deepEqual(f.store.getTask(before.id), before);
      assert.deepEqual(events(f), beforeEvents);
      f.assertOperationUnchanged();
    }
  });
