import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCallerBoundServer, createReadOnlyServer } from '../src/mcp-server.mjs';
import { initializeProject, initializeSourceProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { runCLI } from '../src/cli.mjs';
import { canonicalJSON, openStore, StoreError } from '../src/store.mjs';
import { ShiftError } from '../src/errors.mjs';
import { isDefiniteTaskRefusal } from '../src/task-operations.mjs';
import { createExecutionContext, requireExecutionBudget } from '../src/execution-context.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { readTaskReplay, replayResumeTask } from '../src/role-join.mjs';
import { inspectRun } from '../src/runner.mjs';
import { VERSION } from '../src/version.mjs';

const TOOL = 'shift_tasks_resume';
const ACTOR = { sessionUuid: 'ae010001-1111-4111-8111-111111111111', name: 'Resume holder' };
const OTHER = { sessionUuid: 'ae010002-2222-4222-8222-222222222222', name: 'Other resume caller' };
const DRIVER_SOURCE = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  'export const queries = [];',
  'export async function inspectRun(query) {',
  '  queries.push(structuredClone(query));',
  '  const root = path.dirname(fileURLToPath(import.meta.url));',
  '  if (fs.realpathSync.native(query.projectRoot) !== fs.realpathSync.native(root))',
  "    throw new Error('Unexpected project root.');",
  "  const reference = 'receipts/' + query.runId + '.json';",
  '  if (query.receiptRef !== undefined && query.receiptRef !== reference)',
  "    throw new Error('The query must inspect the same durable receipt.');",
  "  return JSON.parse(fs.readFileSync(path.join(root, reference), 'utf8'));",
  '}',
  '',
].join('\n');


// Only fresh mutations use this read. Replay assertions keep the original
// short receipt and compare the task separately against its saved state.
function currentTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function assertRequestIdentity(receipt, intent) {
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.equal(Object.hasOwn(receipt.result, 'task'), false);
  assert.equal(receipt.result.requestId, receipt.requestId);
  assert.equal(receipt.result.operation, intent.operation);
  assert.equal(receipt.result.actorId, intent.actor.sessionUuid);
  assert.equal(receipt.result.projectId, intent.projectId);
  assert.deepEqual(receipt.result.target, { kind: 'task', id: intent.targetId });
  const digest = createHash('sha256').update(canonicalJSON(intent)).digest('hex');
  assert.equal(receipt.digest, digest);
  assert.equal(receipt.result.digest, digest);
}

async function fixture(t) {
  const outer = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-resume-mcp-')));
  const root = path.join(outer, 'project'), sourceRoot = path.join(outer, 'source-only');
  const sessions = [];
  let store;
  t.after(async () => {
    const closed = await Promise.allSettled(sessions.flatMap(session => [
      session.client.close(), session.serving.close(),
    ]));
    try { store?.close(); }
    finally { fs.rmSync(outer, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    for (const result of closed) assert.equal(result.status, 'fulfilled', String(result.reason));
  });
  fs.mkdirSync(path.join(root, 'receipts'), { recursive: true });
  fs.mkdirSync(sourceRoot);
  const driverPath = path.join(root, 'trusted-runner.mjs');
  fs.writeFileSync(driverPath, DRIVER_SOURCE, { flag: 'wx' });
  const profile = initializeProject(root, { id: 'resume-mcp', runnerModule: 'trusted-runner.mjs' });
  initializeSourceProject(sourceRoot, { id: 'resume-source-only' });
  const f = { root, sourceRoot, profile, sessions, clock: Date.now(), forbidFresh: false,
    calls: { opens: 0, taskReads: 0, requestReads: 0, inspections: 0, resumes: 0, closes: 0, launches: 0 },
    observed: [], cliResumes: [], driver: await import(pathToFileURL(driverPath).href) };
  store = openStore({ ...taskStoreOptions(profile), initialize: true, now: () => f.clock });
  f.store = store;
  f.ports = {
    taskStore(options) {
      f.calls.opens++;
      f.operationContext = options.operationContext;
      assert.equal(options.initialize, false);
      const native = openStore({ ...options, now: () => f.clock });
      return {
        ...native,
        getTask(id) {
          f.calls.taskReads++;
          assert.equal(f.forbidFresh, false, 'A retained request must not read the current task.');
          return native.getTask(id);
        },
        getRequest(...args) { f.calls.requestReads++; return native.getRequest(...args); },
        getRequestEvidence(...args) {
          f.calls.requestReads++;
          return native.getRequestEvidence(...args);
        },
        resumeTask(...args) { f.calls.resumes++; return native.resumeTask(...args); },
        close() { f.calls.closes++; return native.close(); },
      };
    },
    async taskInspector(profile, task, options) {
      f.calls.inspections++;
      assert.equal(f.forbidFresh, false, 'A retained request must not inspect again.');
      assert.equal(options.operationContext, f.operationContext);
      const inspection = await inspectRun(profile, task, options);
      f.observed.push(structuredClone(inspection));
      return inspection;
    },
  };
  f.cli = async (args, requestId = randomUUID(), expectedExit = 0) => {
    const result = await runCLI([...args, '--project', root, '--agent-id', ACTOR.sessionUuid,
      '--agent', ACTOR.name, '--request-id', requestId], {
      cwd: root, env: {},
      openStore(options) {
        const native = openStore({ ...options, now: () => f.clock });
        return {
          ...native,
          getTask(id) {
            assert.equal(f.forbidFresh, false, 'A retained CLI request must not read the current task.');
            return native.getTask(id);
          },
          resumeTask(id, input, context, ...options) {
            // Observe the actual original CLI operands before Store execution.
            // This fixture record is never supplied as a replacement intent.
            f.cliResumes.push({
              id, input: structuredClone(input), context: {
                actor: structuredClone(context.actor), requestId: context.requestId,
                expectedRevision: context.expectedRevision, assignmentId: context.assignmentId,
                ...(Object.hasOwn(context, 'assignmentGeneration')
                  ? { assignmentGeneration: context.assignmentGeneration } : {}),
              },
            });
            return native.resumeTask(id, input, context, ...options);
          },
        };
      },
      async launch() { f.calls.launches++; throw new Error('This fixture must never launch a process.'); },
    });
    assert.equal(result.exitCode, expectedExit, result.output);
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    return JSON.parse(result.output);
  };
  return f;
}

async function seedRun(f, id) {
  await f.cli(['task', 'create', '--id', id, '--title', 'Resume the same existing operation',
    '--acceptance', 'Retain the inspected operation identity.', '--resource', 'resource-' + id]);
  await f.cli(['task', 'claim', id]);
  const assigned = f.store.getTask(id);
  const runId = 'run-' + id;
  const createdAt = new Date(f.clock - 1000).toISOString();
  const receipt = { schemaVersion: 1, projectId: f.profile.projectId, taskId: id,
    runId, attemptId: 'attempt-' + id, resourceId: assigned.resource, taskRevision: assigned.revision,
    assignmentId: assigned.assignment.id, initiatingSessionId: ACTOR.sessionUuid,
    commandRef: 'commands/existing-operation.json', commandDigest: 'a'.repeat(64), shiftVersion: VERSION,
    createdAt, startedAt: createdAt, observedAt: new Date(f.clock).toISOString(),
    receiptRef: 'receipts/' + runId + '.json', state: 'running',
    instance: { runnerKind: 'local-fixture', runnerId: 'owned-inspector', processId: null,
      startFingerprint: 'existing-' + id } };
  fs.writeFileSync(path.join(f.root, receipt.receiptRef), JSON.stringify(receipt) + '\n', { flag: 'wx' });
  // CLI uses its production inspectRun and inspectedResultValidator to link the real receipt.
  await f.cli(['task', 'wait', id, '--run', runId, '--next', 'Inspect this same operation again.']);
  const waiting = f.store.getTask(id);
  assert.equal(waiting.state, 'waiting');
  assert.equal(waiting.run.runId, runId);
  assert.equal(waiting.run.inspection.runnerState, 'running');
  assert.equal(waiting.assignment.id, assigned.assignment.id);
  return waiting;
}

function publishObservation(f, task, state) {
  const file = path.join(f.root, task.run.receiptRef);
  const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
  f.clock++;
  receipt.observedAt = new Date(f.clock).toISOString();
  receipt.state = state;
  if (state === 'succeeded') {
    receipt.finishedAt = receipt.observedAt;
    receipt.outcome = { exitCode: 0, signal: null, resultRef: 'result.json' };
  } else {
    delete receipt.finishedAt;
    delete receipt.outcome;
  }
  fs.writeFileSync(file, JSON.stringify(receipt) + '\n');
  return receipt;
}

async function connect(f, era, server) {
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [];
  const send = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'resume-mcp-test', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => server, { transport: serverWire });
  const session = { client, serving, frames };
  f.sessions.push(session);
  await client.connect(wire);
  assert.equal(client.getProtocolEra(), era);
  session.call = async input => {
    const first = frames.length;
    await client.callTool({ name: TOOL, arguments: input });
    const frame = frames.slice(first).findLast(value => value.result?.content);
    assert.ok(frame?.result?.content);
    assert.ok(Buffer.byteLength(JSON.stringify(frame) + '\n', 'utf8') <= 2048);
    return JSON.parse(frame.result.content[0].text);
  };
  return session;
}

const operand = task => ({
  taskId: task.id, requestId: randomUUID(), expectedRevision: task.revision,
  assignmentId: task.assignment.id, assignmentGeneration: task.assignmentGeneration,
});
const events = f => f.store.events({ limit: 1000 }).items;
const delta = (after, before) => Object.fromEntries(Object.keys(after).map(key => [key, after[key] - before[key]]));

for (const era of ['legacy', 'modern']) {
  test('MCP resume records actual runner observations and preserves native fences and closed discovery: ' + era,
    { timeout: 15000 }, async t => {
      const f = await fixture(t);
      const bound = await connect(f, era, createCallerBoundServer({
        projectPath: f.root, actor: ACTOR,
        env: { NOMERA_SHIFT_SESSION_ID: OTHER.sessionUuid, NOMERA_SHIFT_AGENT: OTHER.name }, ...f.ports,
      }));
      const readonly = await connect(f, era, createReadOnlyServer({ projectPath: f.root, env: {} }));
      const sourceOnly = await connect(f, era, createCallerBoundServer({
        projectPath: f.sourceRoot, actor: ACTOR, env: {}, ...f.ports,
      }));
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
            ['taskId', 'requestId', 'expectedRevision', 'assignmentId'].sort());
          assert.deepEqual(Object.keys(definition.inputSchema.properties).sort(),
            ['taskId', 'requestId', 'expectedRevision', 'assignmentId', 'assignmentGeneration',
              'ownerProof', 'expectedPolicyRevision'].sort());
          assert.equal(definition.inputSchema.required.includes('ownerProof'), false);
          assert.equal(definition.inputSchema.required.includes('expectedPolicyRevision'), false);
          assert.equal(definition.inputSchema.properties.ownerProof.type, 'object');
          assert.equal(definition.inputSchema.properties.ownerProof.additionalProperties, true);
          assert.deepEqual(definition.inputSchema.properties.expectedPolicyRevision.anyOf, [
            { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, { type: 'null' },
          ]);
        } else assert.equal(definition, undefined);
      }

      let running;
      for (const state of ['running', 'succeeded', 'unknown']) {
        const before = await seedRun(f, 'resume-' + state + '-' + era);
        publishObservation(f, before, state);
        const input = operand(before), oldEvents = events(f), oldCalls = { ...f.calls };
        const driverCalls = f.driver.queries.length;
        const reply = await bound.call(input);
        assert.equal(reply.ok, true, JSON.stringify(reply));
        assert.equal(reply.replayed, false);
        assert.equal(reply.committed, true);
        assert.deepEqual(delta(f.calls, oldCalls), {
          opens: 1, taskReads: 1, requestReads: 1, inspections: 1, resumes: 1, closes: 1, launches: 0,
        });
        assert.equal(f.driver.queries.length, driverCalls + 1);
        assert.deepEqual(f.driver.queries.at(-1), {
          projectRoot: f.root, runId: before.run.runId, receiptRef: before.run.receiptRef,
        });
        const after = f.store.getTask(before.id), receipt = f.store.getRequest(input.requestId);
        assert.equal(after.revision, before.revision + 1);
        assert.equal(after.state, state === 'unknown' ? 'blocked' : state === 'running' ? 'waiting' : 'in_progress');
        assert.equal(after.run.state, state === 'succeeded' ? 'completed' : state);
        assert.equal(after.run.inspection.runnerState, state);
        assert.equal(after.run.runId, before.run.runId);
        assert.equal(after.run.attemptId, before.run.attemptId);
        assert.deepEqual(after.run.instance, before.run.instance);
        assert.deepEqual(after.assignment, before.assignment, 'Inspection must not replace or renew the lease.');
        assert.equal(after.assignmentGeneration, before.assignmentGeneration);
        assert.equal(receipt.operation, 'resume');
        assertRequestIdentity(receipt, {
          projectId: before.projectId, operation: 'resume', targetId: before.id,
          actor: { ...ACTOR, role: null }, expectedRevision: input.expectedRevision,
          assignmentId: input.assignmentId, assignmentGeneration: input.assignmentGeneration,
          input: { inspection: f.observed.at(-1) },
        });
        assert.equal(reply.eventSeq, receipt.result.eventSeq);
        assert.equal(events(f).length, oldEvents.length + 1);
        assert.equal(events(f).at(-1).action, 'resume');
        if (state === 'unknown') {
          assert.equal(after.blocker, 'reconciliation_required');
          assert.deepEqual(after.lastConfirmed, before.lastConfirmed);
        } else {
          assert.equal(after.blocker, null);
          assert.equal(after.lastConfirmed.evidence, before.run.receiptRef);
          assert.equal(after.lastConfirmed.observedAt, f.observed.at(-1).observedAt);
        }
        if (state === 'running') running = after;
      }

      const unchanged = structuredClone(running), unchangedEvents = events(f);
      const refuse = async (session, input, code) => {
        const reply = await session.call(input);
        assert.equal(reply.ok, false, JSON.stringify(reply));
        assert.equal(reply.error.code, code);
        assert.equal(f.store.getRequest(input.requestId), null);
        assert.deepEqual(f.store.getTask(running.id), unchanged);
        assert.deepEqual(events(f), unchangedEvents);
      };
      for (const session of [readonly, sourceOnly])
        await refuse(session, operand(running), 'MCP_TOOL_NOT_FOUND');
      for (const extra of [
        { inspection: {} }, { run: {} }, { runId: 'different-run' }, { receipt: 'different-receipt' },
        { receiptRef: 'different-receipt' }, { actor: OTHER }, { project: f.root },
        { projectPath: f.root }, { deadlineMs: 1000 }, { operationContext: {} }, { budget: 1000 },
      ]) {
        const oldCalls = { ...f.calls };
        await refuse(bound, { ...operand(running), ...extra }, 'TASK_OPERATION_INPUT_INVALID');
        assert.deepEqual(f.calls, oldCalls, 'Closed input must be refused before Store or inspection.');
      }
      const requiredMissing = operand(running);
      delete requiredMissing.assignmentId;
      await refuse(bound, requiredMissing, 'TASK_OPERATION_INPUT_INVALID');
      await refuse(bound, { ...operand(running), assignmentGeneration: running.assignmentGeneration + 1 }, 'STALE_ASSIGNMENT');
      const missingGeneration = operand(running);
      delete missingGeneration.assignmentGeneration;
      await refuse(bound, missingGeneration, 'INVALID_INPUT');
      const foreign = await connect(f, era, createCallerBoundServer({
        projectPath: f.root, actor: OTHER, env: {}, ...f.ports,
      }));
      await refuse(foreign, operand(running), 'STALE_ASSIGNMENT');
      f.clock = Date.parse(running.assignment.expiresAt) + 1;
      await refuse(bound, operand(running), 'ASSIGNMENT_EXPIRED');
      assert.equal(f.calls.launches, 0);
    });

  test('MCP resume replays a real CLI receipt before current reads, inspection or lease checks: ' + era,
    { timeout: 15000 }, async t => {
      const f = await fixture(t);
      const before = await seedRun(f, 'resume-replay-' + era);
      publishObservation(f, before, 'succeeded');
      const requestId = randomUUID();
      await f.cli(['task', 'resume', before.id, '--revision', String(before.revision),
        '--assignment', before.assignment.id, '--generation', String(before.assignmentGeneration)], requestId);
      const receipt = f.store.getRequest(requestId);
      assert.equal(receipt.operation, 'resume');
      assert.equal(f.cliResumes.length, 1);
      const original = f.cliResumes[0];
      assert.equal(original.id, before.id);
      assert.equal(original.context.requestId, requestId);
      assert.equal(original.input.inspection.runnerState, 'succeeded');
      assertRequestIdentity(receipt, {
        projectId: before.projectId, operation: 'resume', targetId: original.id,
        actor: { ...original.context.actor, role: original.context.actor.role ?? null },
        expectedRevision: original.context.expectedRevision,
        assignmentId: original.context.assignmentId,
        ...(Object.hasOwn(original.context, 'assignmentGeneration')
          ? { assignmentGeneration: original.context.assignmentGeneration } : {}),
        input: original.input,
      });
      const resumed = f.store.getTask(before.id);
      assert.equal(resumed.run.state, 'completed');
      const input = { taskId: before.id, requestId, expectedRevision: original.context.expectedRevision,
        assignmentId: original.context.assignmentId };
      if (Object.hasOwn(original.context, 'assignmentGeneration'))
        input.assignmentGeneration = original.context.assignmentGeneration;
      let current = currentTask(f.store, f.store.commentTask(before.id, { text: 'A later real task change.', kind: 'note' }, {
        actor: ACTOR, requestId: randomUUID(), expectedRevision: receipt.result.revision,
      }));
      f.clock += 1000;
      current = currentTask(f.store, f.store.renewTask(current.id, { progress: 'Inspecting the existing result.',
        evidence: current.run.receiptRef, nextAction: 'Continue from the retained run.' }, {
        actor: ACTOR, requestId: randomUUID(), expectedRevision: current.revision,
        assignmentId: current.assignment.id, assignmentGeneration: current.assignmentGeneration,
        expectedRenewalNumber: current.assignment.renewalNumber,
      }));
      assert.notEqual(current.assignment.expiresAt, resumed.assignment.expiresAt);
      current = currentTask(f.store, f.store.transferTask(current.id,
        { to: OTHER, reason: 'A later owner must not replace the original resume fences.' }, {
          actor: ACTOR, requestId: randomUUID(), expectedRevision: current.revision,
          assignmentId: current.assignment.id, assignmentGeneration: current.assignmentGeneration,
        }));
      assert.equal(current.assignment.holder.sessionUuid, OTHER.sessionUuid);
      assert.notEqual(current.assignment.id, input.assignmentId);
      assert.notEqual(current.assignmentGeneration, input.assignmentGeneration);
      f.clock = Date.parse(current.assignment.expiresAt) + 1;
      const oldEvents = events(f), driverCalls = f.driver.queries.length;
      f.forbidFresh = true;
      const bound = await connect(f, era, createCallerBoundServer({
        projectPath: f.root, actor: ACTOR, env: {}, ...f.ports,
      }));
      const oldCalls = { ...f.calls };
      const replay = await bound.call(input);
      assert.equal(replay.ok, true, JSON.stringify(replay));
      assert.equal(replay.replayed, true);
      assert.equal(replay.committed, true);
      assert.equal(replay.requestId, requestId);
      assert.equal(replay.eventSeq, receipt.result.eventSeq);
      assert.equal(replay.revision, receipt.result.revision);
      assert.equal(replay.digest, receipt.digest);
      assert.deepEqual(replay.result, receipt.result.result);
      assert.equal(Object.hasOwn(replay, 'task'), false, 'Replay returns the original short result, not today’s task.');
      assert.deepEqual(delta(f.calls, oldCalls), {
        opens: 1, taskReads: 0, requestReads: 1, inspections: 0, resumes: 0, closes: 1, launches: 0,
      });
      const cliReplay = await f.cli(['task', 'resume', before.id], requestId);
      assert.equal(cliReplay.replayed, true);
      assert.equal(cliReplay.digest, receipt.digest);
      assert.equal(cliReplay.revision, receipt.result.revision);
      assert.deepEqual(cliReplay.result, receipt.result.result);
      assert.equal(f.cliResumes.length, 1, 'A CLI replay must not dispatch a second resume.');
      const closeFailure = await connect(f, era, createCallerBoundServer({
        projectPath: f.root, actor: ACTOR, env: {}, ...f.ports,
        taskStore(options) {
          const native = f.ports.taskStore(options);
          return { ...native, close() { native.close(); throw new Error('close failed after matched resume replay'); } };
        },
      }));
      const closed = await closeFailure.call(input);
      assert.equal(closed.ok, false);
      assert.equal(closed.error.code, 'STORE_CLOSE_FAILED');
      assert.equal(closed.committed, true);
      assert.equal(closed.replayed, true);
      assert.equal(closed.eventSeq, receipt.result.eventSeq);
      assert.equal(closed.revision, receipt.result.revision);
      const renamed = await connect(f, era, createCallerBoundServer({
        projectPath: f.root, actor: { ...ACTOR, name: 'Same UUID with a different original name' }, env: {}, ...f.ports,
      }));
      assert.throws(() => createCallerBoundServer({
        projectPath: f.root, actor: { ...ACTOR, role: 'different-original-role' }, env: {}, ...f.ports,
      }), /Invalid trusted Game MCP startup configuration/);
      // The public startup actor is closed to UUID/name. The shared replay
      // matcher must still compare the complete actor stored by native callers.
      const refuseChangedRole = () => assert.throws(() => replayResumeTask(
        readTaskReplay(f.store, requestId, f.profile.projectId), before.id,
        { ...original.context, actor: { ...ACTOR, role: 'different-original-role' } }),
      { code: 'REQUEST_ID_CONFLICT' });
      refuseChangedRole();
      const foreign = await connect(f, era, createCallerBoundServer({
        projectPath: f.root, actor: OTHER, env: {}, ...f.ports,
      }));
      const noGeneration = { ...input };
      delete noGeneration.assignmentGeneration;
      for (const [session, changed] of [
        [bound, { ...input, taskId: 'different-target-' + era }],
        [foreign, input],
        [renamed, input],
        [bound, { ...input, expectedRevision: input.expectedRevision + 1 }],
        [bound, { ...input, assignmentId: randomUUID() }],
        [bound, { ...input, assignmentGeneration: input.assignmentGeneration + 1 }],
        [bound, noGeneration],
      ]) {
        const reply = await session.call(changed);
        assert.equal(reply.ok, false, JSON.stringify(reply));
        assert.equal(reply.error.code, 'REQUEST_ID_CONFLICT');
        assert.deepEqual(f.store.getRequest(requestId), receipt);
        assert.deepEqual(f.store.getTask(before.id), current);
        assert.deepEqual(events(f), oldEvents);
      }
      assert.equal(f.calls.taskReads, 0);
      assert.equal(f.calls.inspections, 0);
      assert.equal(f.driver.queries.length, driverCalls);
      assert.equal(f.calls.launches, 0);
      assert.deepEqual(f.store.getRequest(requestId), receipt);
      assert.deepEqual(f.store.getTask(before.id), current);
      assert.deepEqual(events(f), oldEvents);

      // Physically remove expired receipts; the permanent event remains the
      // source of the original public operands, including the old generation.
      f.clock += 24 * 60 * 60 * 1000 + 1;
      const cleaner = createSqliteClient({ ...taskStoreOptions(f.profile), now: () => f.clock });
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
      for (const failure of ['lookup', 'deadline']) {
        let elapsed = 0, lookups = 0, factories = 0;
        const operationContext = createExecutionContext({ deadlineMs: 100 }, { now: () => elapsed });
        const failedRead = await connect(f, era, createCallerBoundServer({
          projectPath: f.root, actor: ACTOR, env: {}, ...f.ports,
          createOperationContext: () => operationContext,
          taskDetailWriter() { factories++; throw new Error('Known history must not publish a replacement detail.'); },
          taskStore(options) {
            const native = f.ports.taskStore(options);
            return {
              ...native,
              getRequest(id, control) {
                lookups++;
                assert.equal(id, requestId);
                assert.deepEqual(control, { expectedDigest: receipt.digest });
                if (failure === 'deadline') {
                  elapsed = 101;
                  requireExecutionBudget(options.operationContext);
                  assert.fail('The actual expired execution context must refuse the follow-up read.');
                }
                throw new StoreError('REPLAY_LOOKUP_CONTROL', 'The post-match display lookup failed.');
              },
              close() { native.close(); throw new StoreError('REPLAY_CLOSE_CONTROL', 'Actual owned close control.'); },
            };
          },
        }));
        const retained = await failedRead.call(input);
        assert.equal(retained.ok, false);
        assert.equal(retained.committed, true);
        assert.equal(retained.effect, 'committed');
        assert.equal(retained.replayed, false);
        assert.equal(retained.retryable, false);
        assert.notEqual(retained.dispatched, true);
        assert.equal(retained.requestId, requestId);
        assert.equal(retained.taskId, before.id);
        assert.equal(retained.revision, receipt.result.revision);
        assert.equal(retained.eventSeq, receipt.result.eventSeq);
        assert.equal(retained.currentRevision, null, 'No current revision was read after the failed lookup.');
        assert.equal(retained.cleanupFailed, true);
        assert.equal(retained.error.code, 'RESULT_COMMITTED_OUTPUT_FAILED');
        assert.equal(retained.error.causeCode, failure === 'deadline' ? 'RUN_DEADLINE_EXCEEDED' : 'REPLAY_LOOKUP_CONTROL');
        assert.deepEqual(retained.error.details.committed, evidence.committed);
        assert.equal(Object.hasOwn(retained, 'task'), false);
        assert.equal(Object.hasOwn(retained, 'result'), false);
        assert.equal(lookups, 1);
        assert.equal(factories, 0);
      }
      const cliExpired = await f.cli(['task', 'resume', before.id], requestId, 1);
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
        [renamed, input],
        [bound, { ...input, expectedRevision: input.expectedRevision + 1 }],
        [bound, { ...input, assignmentGeneration: input.assignmentGeneration + 1 }],
        [bound, noGeneration],
      ]) {
        const refused = await session.call(changed);
        assert.equal(refused.error.code, 'REQUEST_ID_CONFLICT', JSON.stringify(refused));
        assert.notEqual(refused.committed, true);
      }
      const wrongOperation = await f.cli(['task', 'resume', before.id], oldEvents.find(e => e.action === 'create').details.requestId, 1);
      assert.equal(wrongOperation.error.code, 'REQUEST_ID_CONFLICT');
      assert.equal(f.cliResumes.length, 1);
      assert.equal(f.calls.resumes, 0);
      assert.equal(f.calls.taskReads, 0);
      assert.equal(f.calls.inspections, 0);
      assert.equal(f.driver.queries.length, driverCalls);
      assert.deepEqual(f.store.getTask(before.id), current);
      assert.deepEqual(events(f), oldEvents);
    });

  test('resume cannot prove a historical event that omitted its original generation: ' + era,
    { timeout: 15000 }, async t => {
      const f = await fixture(t);
      const before = await seedRun(f, 'resume-old-event-' + era);
      publishObservation(f, before, 'succeeded');
      const input = operand(before);
      await f.cli(['task', 'resume', before.id, '--revision', String(input.expectedRevision),
        '--assignment', input.assignmentId, '--generation', String(input.assignmentGeneration)], input.requestId);
      const receipt = f.store.getRequest(input.requestId);
      const originalEvent = events(f).find(e => e.seq === receipt.result.eventSeq);
      assert.equal(originalEvent.details.assignmentGenerationBefore, input.assignmentGeneration);
      // Seed the actual SQLite fixture with the pre-scalar journal shape.
      // Request digest, short receipt, event identity and every other fact stay exact.
      delete originalEvent.details.assignmentGenerationBefore;
      const db = new DatabaseSync(taskStoreOptions(f.profile).dbPath);
      try {
        assert.equal(db.prepare('UPDATE events SET json=? WHERE seq=?')
          .run(JSON.stringify(originalEvent), originalEvent.seq).changes, 1);
      } finally { db.close(); }
      const savedTask = f.store.getTask(before.id), savedEvents = events(f);
      f.forbidFresh = true;
      const driverCalls = f.driver.queries.length;
      const bound = await connect(f, era, createCallerBoundServer({
        projectPath: f.root, actor: ACTOR, env: {}, ...f.ports,
      }));
      const refused = await bound.call(input);
      assert.equal(refused.ok, false);
      assert.equal(refused.error.code, 'REQUEST_REPLAY_UNAVAILABLE');
      assert.notEqual(refused.committed, true);
      const cliRefused = await f.cli(['task', 'resume', before.id], input.requestId, 1);
      assert.equal(cliRefused.error.code, 'REQUEST_REPLAY_UNAVAILABLE');
      assert.equal(f.cliResumes.length, 1);
      assert.equal(f.calls.resumes, 0);
      assert.equal(f.calls.taskReads, 0);
      assert.equal(f.calls.inspections, 0);
      assert.equal(f.driver.queries.length, driverCalls);
      assert.deepEqual(f.store.getRequest(input.requestId), receipt);
      assert.deepEqual(f.store.getTask(before.id), savedTask);
      assert.deepEqual(events(f), savedEvents);
    });
}

test('CLI fresh resume marks only an entered Store call as dispatched and unknown',
  { timeout: 15000 }, async t => {
    const f = await fixture(t);
    const before = await seedRun(f, 'fresh-resume-dispatch');
    publishObservation(f, before, 'succeeded');
    const beforeEvents = events(f);
    for (const stage of ['preflight', 'store']) {
      const requestId = randomUUID();
      const fault = stage === 'store'
        ? new StoreError('COMMIT_UNCONFIRMED',
          'Labelled fixture fault after Store entry; the native mutation is deliberately not invoked.',
          { indeterminate: true, effect: 'unknown', fixture: 'fresh-resume-dispatch' })
        : new StoreError('RUN_INSPECTION_CONTROL',
          'Labelled fixture fault before Store entry.');
      const calls = { opens: 0, inspections: 0, dispatches: 0, closes: 0 };
      let observed;
      const response = await runCLI([
        'task', 'resume', before.id, '--project', f.root,
        '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name,
        '--request-id', requestId, '--revision', String(before.revision),
        '--assignment', before.assignment.id, '--generation', String(before.assignmentGeneration),
      ], {
        cwd: f.root, env: {},
        openStore(options) {
          calls.opens++;
          assert.equal(options.initialize, false);
          const native = openStore({ ...options, now: () => f.clock });
          return {
            ...native,
            resumeTask(id, input, context, control) {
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
    }
  });


for (const transport of ['CLI', 'legacy', 'modern']) {
  test('pre-commit run identity refusal preserves unknown observation: ' + transport,
    { timeout: 15000 }, async t => {
      const f = await fixture(t);
      const before = await seedRun(f, 'unknown-identity-' + transport.toLowerCase());
      const observation = publishObservation(f, before, 'unknown');
      observation.instance.startFingerprint = 'different-' + before.id;
      fs.writeFileSync(path.join(f.root, observation.receiptRef), JSON.stringify(observation) + '\n');
      const beforeEvents = events(f);
      const input = operand(before);
      const driverCalls = f.driver.queries.length;
      let reply;
      if (transport === 'CLI') {
        reply = await f.cli(['task', 'resume', before.id,
          '--revision', String(input.expectedRevision), '--assignment', input.assignmentId,
          '--generation', String(input.assignmentGeneration)], input.requestId, 1);
        assert.equal(f.cliResumes.length, 1, 'The actual SQLite Store resume was entered.');
      } else {
        const bound = await connect(f, transport, createCallerBoundServer({
          projectPath: f.root, actor: ACTOR, env: {}, ...f.ports,
        }));
        reply = await bound.call(input);
        assert.equal(f.calls.resumes, 1, 'The actual SQLite Store resume was entered.');
      }
      assert.equal(reply.ok, false, JSON.stringify(reply));
      assert.equal(reply.error.code, 'RUN_IDENTITY_MISMATCH', JSON.stringify(reply));
      assert.equal(reply.requestId, input.requestId);
      assert.equal(reply.dispatched, true);
      assert.equal(f.driver.queries.length, driverCalls + 1);
      assert.equal(f.calls.launches, 0);
      assert.deepEqual(f.store.getTask(before.id), before);
      assert.deepEqual(events(f), beforeEvents);
      assert.equal(f.store.getRequest(input.requestId), null);
      for (const key of ['committed', 'replayed', 'eventSeq'])
        assert.equal(Object.hasOwn(reply, key), false, key);
      assert.equal(reply.runId, before.run.runId);
      assert.equal(reply.runState, 'unknown', JSON.stringify(reply));
      assert.equal(reply.runnerState, 'unknown');
      assert.equal(reply.receiptRef, observation.receiptRef);
      assert.equal(reply.observedAt, observation.observedAt);
      // The rejected task update is absent; the independently observed process
      // is still unknown and the previously linked instance remains untouched.
      assert.equal(reply.effect, 'absent', JSON.stringify(reply));
    });
}


test('run identity refusal keeps non-Store and indeterminate outcomes unknown', () => {
  for (const error of [
    new ShiftError('RUN_IDENTITY_MISMATCH', 'Runner identity is not confirmed.'),
    new StoreError('RUN_IDENTITY_MISMATCH', 'An earlier dispatch is indeterminate.', { indeterminate: true }),
    Object.assign(new Error('Unclassified helper failure.'), { name: 'StoreError', code: 'RUN_IDENTITY_MISMATCH' }),
    { name: 'StoreError', code: 'RUN_IDENTITY_MISMATCH', details: {} },
  ]) assert.equal(isDefiniteTaskRefusal(error), false);
});
