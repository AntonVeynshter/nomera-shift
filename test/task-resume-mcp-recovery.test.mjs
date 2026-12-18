import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCallerBoundServer } from '../src/mcp-server.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { inspectRun } from '../src/runner.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { detailWriter } from '../src/format.mjs';
import { VERSION } from '../src/version.mjs';

const TOOL = 'shift_tasks_resume';
const ACTOR = { sessionUuid: 'ad010003-3333-4333-8333-333333333333', name: 'Resume recovery owner' };
const DRIVER_SOURCE = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  'export const queries = [];',
  'export let launches = 0;',
  "export function launch() { launches++; throw new Error('No launch is permitted.'); }",
  'export async function inspectRun(query) {',
  '  queries.push(structuredClone(query));',
  '  const root = path.dirname(fileURLToPath(import.meta.url));',
  '  if (fs.realpathSync.native(query.projectRoot) !== fs.realpathSync.native(root))',
  "    throw new Error('Unexpected project root.');",
  "  const fixture = JSON.parse(fs.readFileSync(path.join(root, 'driver-fixture.json'), 'utf8'));",
  '  if (query.runId !== fixture.receipt.runId)',
  "    throw new Error('Unexpected run.');",
  '  if (fixture.throwRecovery) {',
  "    const error = new Error('FORGED_PRIVATE_DRIVER_ERROR');",
  "    error.name = 'ShiftError';",
  "    error.code = 'RUN_DEADLINE_EXCEEDED';",
  '    error.result = structuredClone(fixture.throwRecovery);',
  '    error.lastConfirmed = structuredClone(fixture.throwRecovery);',
  '    error.details = structuredClone(fixture.throwRecovery);',
  '    throw error;',
  '  }',
  '  return structuredClone(fixture.receipt);',
  '}',
  '',
].join('\n');

const contextFor = task => ({ actor: ACTOR, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}) });

function fixture(t, { knownReceipt, largeTitle = false } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-resume-recovery-')));
  const sessions = [], handles = [];
  t.after(async () => {
    const closed = await Promise.allSettled(sessions.flatMap(({ client, serving }) =>
      [client.close(), serving.close()]));
    try {
      for (const handle of handles) if (!handle.closed) {
        handle.store.close();
        handle.closed = true;
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    }
    for (const result of closed) assert.equal(result.status, 'fulfilled', String(result.reason));
  });
  const driverPath = path.join(root, 'owned-driver.mjs');
  fs.writeFileSync(driverPath, DRIVER_SOURCE, { flag: 'wx' });
  const profile = initializeProject(root, { id: 'resume-recovery', runnerModule: 'owned-driver.mjs' });
  const wall = { now: Date.now() }, clock = { now: 0 };
  const store = openStore({ ...taskStoreOptions(profile), initialize: true, now: () => wall.now });
  handles.push({ store, closed: false });
  const createdReceipt = store.createTask({
    id: largeTitle ? 't'.repeat(128) : 'resume-recovery-task',
    title: largeTitle ? 'Full retained task '.repeat(300) : 'Retain the observed run',
    resource: 'resume-resource', acceptance: 'Read the same observation and committed SQLite request.',
  }, contextFor());
  // These are fresh setup state reads, never historical receipt reconstruction.
  const created = store.getTask(createdReceipt.target.id);
  assert.equal(created.revision, createdReceipt.revision);
  const assignedReceipt = store.claimTask(created.id, {}, contextFor(created));
  const assigned = store.getTask(created.id);
  assert.equal(assigned.revision, assignedReceipt.revision);
  const run = { runId: 'resume-recovery-run', attemptId: 'resume-recovery-attempt',
    resourceId: assigned.resource, ...(knownReceipt === undefined ? {} : { receiptRef: knownReceipt }) };
  const waitingReceipt = store.waitTask(assigned.id, { run, nextAction: 'Inspect the same existing run.' },
    contextFor(assigned));
  const task = store.getTask(assigned.id);
  assert.equal(task.revision, waitingReceipt.revision);
  const receipt = {
    schemaVersion: 1, projectId: profile.projectId, taskId: task.id,
    runId: run.runId, attemptId: run.attemptId, resourceId: task.resource,
    taskRevision: assigned.revision, assignmentId: assigned.assignment.id,
    initiatingSessionId: ACTOR.sessionUuid, commandRef: 'commands/retained-run.json',
    commandDigest: 'a'.repeat(64), shiftVersion: VERSION,
    createdAt: '2026-12-10T18:59:58.000Z', startedAt: '2026-12-10T18:59:59.000Z',
    observedAt: '2026-12-10T19:00:00.000Z', finishedAt: '2026-12-10T19:00:00.000Z',
    receiptRef: knownReceipt ?? (largeTitle
      ? 'receipts/' + 'x'.repeat(170) + '/' + 'y'.repeat(169) + '.json'
      : 'receipts/resume-recovery.json'), state: 'succeeded',
    instance: { runnerKind: 'owned-fixture', runnerId: 'retained-runner',
      processId: null, startFingerprint: 'original-instance' },
    outcome: { exitCode: 0, signal: null, resultRef: 'results/retained-run.json' },
  };
  const driverFixture = { receipt: structuredClone(receipt) };
  const writeDriverFixture = () => fs.writeFileSync(path.join(root, 'driver-fixture.json'),
    JSON.stringify(driverFixture) + '\n');
  writeDriverFixture();
  const input = { taskId: task.id, requestId: largeTitle ? '◆'.repeat(200) : randomUUID(),
    expectedRevision: task.revision,
    assignmentId: task.assignment.id, assignmentGeneration: task.assignmentGeneration };
  const calls = { opens: 0, taskReads: 0, requestReads: 0, inspections: 0,
    resumes: 0, commits: 0, closes: 0, writerFactories: 0, detailWrites: 0 };
  const mode = { expireAfterInspection: false, expireAfterResume: false,
    failDetails: false, failClose: false };
  const contexts = [], observations = [], outcomes = [], detailValues = [], submittedInputs = [];
  const events = () => store.events({ taskId: task.id, limit: 1000 }).items;
  return { root, profile, store, wall, clock, task, receipt, input, calls, mode, contexts,
    observations, outcomes, detailValues, submittedInputs, driverPath, driverFixture, writeDriverFixture,
    handles, sessions, events, beforeEvents: events() };
}

async function connect(f, era) {
  let activeContext;
  const server = createCallerBoundServer({
    projectPath: f.root, actor: ACTOR, env: {},
    createOperationContext() {
      activeContext = createExecutionContext({ deadlineMs: 30000 }, { now: () => f.clock.now });
      f.contexts.push(activeContext);
      return activeContext;
    },
    taskStore(options) {
      assert.equal(options.initialize, false);
      assert.equal(options.operationContext, activeContext);
      assert.equal(typeof options.verifyInspection, 'function', 'Use the caller trusted-inspection validator.');
      f.calls.opens++;
      const store = openStore({ ...options, now: () => f.wall.now });
      const handle = { store, closed: false };
      f.handles.push(handle);
      return new Proxy(store, { get(target, key) {
        if (key === 'getTask') return (...args) => { f.calls.taskReads++; return target.getTask(...args); };
        if (key === 'getRequest' || key === 'getRequestEvidence') return (...args) => {
          f.calls.requestReads++;
          return target[key](...args);
        };
        if (key === 'resumeTask') return (...args) => {
          f.calls.resumes++;
          assert.equal(args[3].includeOutcome, true);
          f.submittedInputs.push(structuredClone(args[1]));
          const outcome = target.resumeTask(...args);
          f.outcomes.push(structuredClone(outcome));
          if (!outcome.replayed) f.calls.commits++;
          if (f.mode.expireAfterResume) f.clock.now += 30000;
          return outcome;
        };
        if (key === 'close') return () => {
          f.calls.closes++;
          target.close();
          handle.closed = true;
          if (f.mode.failClose) throw new Error('OWNED_PRIVATE_CLOSE_FAILURE');
        };
        return target[key];
      } });
    },
    async taskInspector(profile, task, options) {
      f.calls.inspections++;
      assert.equal(profile.root, f.root);
      assert.equal(task.id, f.task.id);
      assert.equal(options.operationContext, activeContext);
      assert.equal(typeof options.onRecovery, 'function');
      const observation = await inspectRun(profile, task, options);
      f.observations.push(structuredClone(observation));
      if (f.mode.expireAfterInspection) f.clock.now += 30000;
      return observation;
    },
    taskDetailWriter(profile, options) {
      f.calls.writerFactories++;
      assert.equal(options.operationContext, activeContext);
      const write = detailWriter(profile, options);
      return value => {
        f.calls.detailWrites++;
        f.detailValues.push(structuredClone(value));
        if (f.mode.failDetails) throw new Error('OWNED_PRIVATE_DETAIL_FAILURE');
        return write(value);
      };
    },
  });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], send = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'resume-recovery-test', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => server, { transport: serverWire });
  f.sessions.push({ client, serving });
  await client.connect(wire);
  assert.equal(client.getProtocolEra(), era);
  return {
    async call(input = f.input) {
      const offset = frames.length;
      await client.callTool({ name: TOOL, arguments: input });
      const replies = frames.slice(offset).filter(frame => frame.result?.content);
      assert.equal(replies.length, 1, 'One request receives one complete application result.');
      const frame = replies[0];
      const bytes = Buffer.byteLength(JSON.stringify(frame) + '\n', 'utf8');
      assert.ok(bytes <= 2048, 'Complete ' + era + ' reply including LF measured ' + bytes + ' bytes.');
      return JSON.parse(frame.result.content[0].text);
    },
  };
}

function assertObservation(reply, receipt) {
  assert.deepEqual(Object.fromEntries(['runId', 'runState', 'runnerState', 'receiptRef', 'observedAt']
    .map(key => [key, reply[key]])), {
    runId: receipt.runId, runState: 'completed', runnerState: 'succeeded',
    receiptRef: receipt.receiptRef, observedAt: receipt.observedAt,
  });
  assert.equal(Object.hasOwn(reply, 'observationRef'), false, 'Do not invent an observation detail.');
}

function assertCommitted(f, reply, replayed) {
  const retained = f.store.getRequest(f.input.requestId);
  assert.ok(retained, 'The result must refer to an actual SQLite request.');
  const original = retained.result;
  assert.equal(reply.committed, true);
  assert.equal(reply.replayed, replayed);
  assert.equal(reply.requestId, original.requestId);
  assert.equal(reply.taskId, original.target.id);
  assert.equal(reply.revision, original.revision);
  assert.equal(reply.eventSeq, original.eventSeq);
  assert.equal(retained.operation, 'resume');
  assert.equal(original.operation, 'resume');
  assert.equal(original.projectId, f.profile.projectId);
  assert.equal(original.actorId, ACTOR.sessionUuid);
  assert.deepEqual(original.target, { kind: 'task', id: f.task.id });
  assert.deepEqual(original, f.outcomes[0].result, 'Replay retains the original native short result.');
  assert.deepEqual(reply.result, original.result);
  assert.equal(original.result.state, 'in_progress');
  assert.equal(original.result.runId, f.receipt.runId);
  assert.equal(Object.hasOwn(retained, 'request'), false);
  assert.equal(Object.hasOwn(original, 'task'), false);
  const submitted = f.submittedInputs[0];
  assert.deepEqual(submitted, { inspection: f.observations[0] });
  const expectedDigest = createHash('sha256').update(canonicalJSON({
    projectId: f.profile.projectId, operation: 'resume', targetId: f.task.id,
    actor: { ...ACTOR, role: null }, expectedRevision: f.input.expectedRevision,
    assignmentId: f.input.assignmentId, assignmentGeneration: f.input.assignmentGeneration,
    input: submitted,
  })).digest('hex');
  assert.equal(retained.digest, expectedDigest, 'The saved original input and fences bind the durable result.');
  assert.equal(original.digest, expectedDigest);
  return retained;
}

function assertUnchanged(f) {
  assert.equal(f.store.getRequest(f.input.requestId), null);
  assert.deepEqual(f.store.getTask(f.task.id), f.task);
  assert.deepEqual(f.events(), f.beforeEvents);
}

async function assertDriverCalls(f, count) {
  const driver = await import(pathToFileURL(f.driverPath).href);
  assert.equal(driver.queries.length, count);
  for (const query of driver.queries) assert.deepEqual(query, {
    projectRoot: f.root, runId: f.task.run.runId, receiptRef: f.task.run.receiptRef,
  });
  assert.equal(driver.launches, 0);
}

for (const era of ['legacy', 'modern']) {
  test('MCP resume retains a real observation when the original budget expires before mutation: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t);
      f.mode.expireAfterInspection = true;
      f.mode.failClose = true;
      const session = await connect(f, era);
      const reply = await session.call();
      assert.equal(reply.ok, false);
      assert.equal(reply.error.code, 'RUN_DEADLINE_EXCEEDED');
      assert.equal(reply.effect, 'absent');
      assert.equal(reply.cleanupFailed, true, 'Close failure is secondary to the original deadline.');
      assert.equal(Object.hasOwn(reply, 'committed'), false);
      assertObservation(reply, f.receipt);
      assertUnchanged(f);
      assert.deepEqual(f.calls, { opens: 1, taskReads: 1, requestReads: 1, inspections: 1,
        resumes: 0, commits: 0, closes: 1, writerFactories: 0, detailWrites: 0 });
      assert.equal(f.contexts.length, 1);
      assert.equal(f.contexts[0].remainingMs(), 0);
      await assertDriverCalls(f, 1);
    });

  test('MCP resume retains the actual commit after expiry and its historical observation after replay close failure: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t);
      f.mode.expireAfterResume = true;
      const session = await connect(f, era);
      const reply = await session.call();
      assert.equal(reply.ok, false);
      assert.equal(reply.error.code, 'RESULT_COMMITTED_OUTPUT_FAILED');
      assert.equal(reply.error.causeCode, 'RUN_DEADLINE_EXCEEDED');
      const retained = assertCommitted(f, reply, false);
      assertObservation(reply, f.receipt);
      assert.equal(retained.result.revision, f.task.revision + 1);
      // Current state is checked immediately after this first commit, before the later peer write.
      const committedTask = f.store.getTask(f.task.id);
      assert.equal(committedTask.revision, retained.result.revision);
      assert.equal(committedTask.run.state, 'completed');
      assert.equal(committedTask.run.inspection.observedAt, f.receipt.observedAt);
      assert.equal(f.events().length, f.beforeEvents.length + 1);
      assert.equal(f.events().at(-1).action, 'resume');
      assert.equal(f.calls.writerFactories, 0, 'No new detail I/O starts after expiry.');
      assert.equal(f.calls.detailWrites, 0);
      assert.equal(f.contexts[0].remainingMs(), 0);

      const laterReceipt = f.store.commentTask(f.task.id, { text: 'A later actual mutation.', kind: 'note' },
        { actor: ACTOR, requestId: randomUUID(), expectedRevision: retained.result.revision });
      const current = f.store.getTask(f.task.id);
      assert.equal(current.revision, laterReceipt.revision);
      const beforeReplay = f.events();
      f.wall.now = Date.parse(current.assignment.expiresAt) + 1;
      f.driverFixture.receipt.observedAt = '2040-01-02T03:04:05.000Z';
      f.writeDriverFixture();
      f.mode.expireAfterResume = false;
      f.mode.failClose = true;
      const replay = await session.call();
      assert.equal(replay.ok, false);
      assert.equal(replay.error.code, 'STORE_CLOSE_FAILED');
      assertCommitted(f, replay, true);
      assert.ok(replay.effect === undefined || replay.effect === 'committed',
        'The retained committed replay must not be labelled absent or unknown.');
      assertObservation(replay, f.receipt);
      assert.equal(JSON.stringify(replay).includes('2040-01-02T03:04:05.000Z'), false);
      assert.equal(JSON.stringify(replay).includes('OWNED_PRIVATE_CLOSE_FAILURE'), false);
      assert.deepEqual(f.store.getRequest(f.input.requestId), retained);
      assert.deepEqual(f.store.getTask(f.task.id), current);
      assert.deepEqual(f.events(), beforeReplay);
      assert.deepEqual([f.calls.opens, f.calls.taskReads, f.calls.requestReads, f.calls.inspections,
        f.calls.resumes, f.calls.commits, f.calls.closes], [2, 1, 2, 1, 1, 1, 2]);
      assert.equal(f.outcomes.length, 1, 'Matched short replay must not redispatch the native mutation.');
      assert.equal(f.submittedInputs.length, 1);
      assert.equal(f.contexts.length, 2);
      assert.notEqual(f.contexts[0], f.contexts[1]);
      await assertDriverCalls(f, 1);
    });

  test('MCP resume keeps the committed receipt and observation through detail and close failures: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t, { largeTitle: true });
      f.mode.failDetails = true;
      f.mode.failClose = true;
      const session = await connect(f, era);
      const reply = await session.call();
      assert.equal(reply.ok, false);
      assert.equal(reply.error.code, 'RESULT_COMMITTED_OUTPUT_FAILED');
      assert.equal(reply.error.causeCode, 'MCP_TASK_OPERATION_FAILED');
      assert.equal(reply.cleanupFailed, true);
      const retained = assertCommitted(f, reply, false);
      assertObservation(reply, f.receipt);
      assert.deepEqual([f.calls.inspections, f.calls.resumes, f.calls.commits, f.calls.closes,
        f.calls.writerFactories, f.calls.detailWrites], [1, 1, 1, 1, 1, 1]);
      assert.equal(f.detailValues[0].requestId, f.input.requestId);
      assert.equal(f.detailValues[0].revision, f.task.revision + 1);
      const attempted = f.detailValues[0], original = retained.result;
      assert.deepEqual(attempted.target, original.target);
      assert.deepEqual(attempted.result, original.result);
      const wholeReceipt = { ...attempted, requestId: original.requestId, taskId: original.target.id,
        revision: original.revision, eventSeq: original.eventSeq, result: original.result,
        committed: true, replayed: false };
      assert.ok(Buffer.byteLength(JSON.stringify(wholeReceipt) + '\n', 'utf8') > 1792,
        'The actual native receipt and complete identity overlay require detail publication.');
      assert.equal(f.events().length, f.beforeEvents.length + 1);
      assert.equal(f.contexts[0].remainingMs(), 30000);
      assert.equal(/OWNED_PRIVATE_(DETAIL|CLOSE)_FAILURE/.test(JSON.stringify(reply)), false);
      await assertDriverCalls(f, 1);
    });

  test('MCP resume does not trust recovery metadata thrown by a configured foreign driver: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t);
      f.driverFixture.throwRecovery = { ...structuredClone(f.receipt),
        receiptRef: 'FORGED_RECOVERY_RECEIPT', observedAt: '2040-01-02T03:04:05.000Z',
        detailsRef: 'details:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };
      f.writeDriverFixture();
      const session = await connect(f, era);
      const reply = await session.call();
      assert.equal(reply.ok, false);
      assert.equal(reply.error.code, 'RUNNER_INSPECTION_FAILED');
      assert.equal(reply.effect, 'absent');
      assert.equal(Object.hasOwn(reply, 'committed'), false);
      assert.equal(Object.hasOwn(reply, 'observedAt'), false);
      assert.equal(Object.hasOwn(reply, 'runnerState'), false);
      assert.equal(Object.hasOwn(reply, 'receiptRef'), false);
      assert.equal(Object.hasOwn(reply, 'observationRef'), false);
      assert.equal(/FORGED|2040-01-02|aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/.test(JSON.stringify(reply)), false);
      assertUnchanged(f);
      assert.deepEqual([f.calls.inspections, f.calls.resumes, f.calls.commits, f.calls.closes,
        f.calls.writerFactories, f.calls.detailWrites], [1, 0, 0, 1, 0, 0]);
      assert.equal(f.observations.length, 0);
      await assertDriverCalls(f, 1);
    });

  test('MCP resume refuses an already stored unreportable receipt before fresh inspection: ' + era,
    { timeout: 15000 }, async t => {
      // Admission of an existing reference does not qualify the open boundary for
      // newly returned oversized observations with unavailable/expired details.
      const knownReceipt = 'r'.repeat(2049);
      const f = fixture(t, { knownReceipt });
      assert.equal(Buffer.byteLength(f.store.getTask(f.task.id).run.receiptRef, 'utf8'), 2049);
      const session = await connect(f, era);
      const reply = await session.call();
      assert.equal(reply.ok, false);
      assert.equal(reply.error.code, 'MCP_TASK_OUTPUT_TOO_LARGE');
      assert.equal(reply.effect, 'absent');
      assertUnchanged(f);
      assert.equal(f.store.getTask(f.task.id).run.receiptRef, knownReceipt);
      assert.deepEqual(f.calls, { opens: 1, taskReads: 1, requestReads: 1, inspections: 0,
        resumes: 0, commits: 0, closes: 1, writerFactories: 0, detailWrites: 0 });
      await assertDriverCalls(f, 0);
    });
}
