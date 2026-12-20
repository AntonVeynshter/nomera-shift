import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { runCLI } from '../src/cli.mjs';
import { createCallerBoundServer, createReadOnlyServer } from '../src/mcp-server.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';

const TOOL = 'shift_tasks_reassign';
const COORDINATOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Configured coordinator' };
const HOLDER = { sessionUuid: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'Original holder' };
// Store accepts this lexical UUID; the transport must not add RFC version restrictions.
const RECIPIENT = { sessionUuid: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', name: 'Next recipient' };
const OTHER = { sessionUuid: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', name: 'Other role holder' };
const context = (actor, task, extra = {}) => ({
  actor, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
  ...extra,
});
const operand = (task, extra = {}) => ({
  taskId: task.id, requestId: randomUUID(), expectedRevision: task.revision,
  assignmentId: task.assignment?.id ?? null, assignmentGeneration: task.assignmentGeneration,
  to: { ...RECIPIENT }, reason: '  Continue the existing operation with its recorded result.  ', ...extra,
});
const durable = (f, id) => ({
  task: f.store.getTask(id), events: f.store.events({ taskId: id, limit: 1000 }).items,
});

function readAfter(store, receipt) {
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function assertReassignment(receipt, task, input) {
  // The intent retains the raw recipient spelling and distinguishes omitted role from null.
  const intent = { projectId: 'reassign-callers', operation: 'reassign', targetId: task.id,
    actor: { ...COORDINATOR, role: null }, expectedRevision: task.revision,
    assignmentId: task.assignment?.id ?? null, assignmentGeneration: task.assignmentGeneration,
    input: { to: input.to, reason: input.reason } };
  assert.equal(receipt.result.digest, createHash('sha256').update(canonicalJSON(intent)).digest('hex'));
  assert.equal(receipt.result.target.id, task.id);
}

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-reassign-mcp-')));
  const settings = taskStoreOptions(initializeProject(root, { id: 'reassign-callers' }));
  assert.equal(settings.adapter, 'sqlite', 'Exercise the current native SQLite authority.');
  const handles = [], cleanup = [];
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const profile = mutate => {
    const value = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    mutate(value);
    fs.writeFileSync(profileFile, JSON.stringify(value) + '\n');
  };
  profile(value => {
    value.policy = { ...(value.policy ?? {}), coordinatorSessionUuids: [COORDINATOR.sessionUuid] };
    value.roles = [{ id: 'handoff', capacity: 2, criticality: 'high' }];
  });
  const open = extra => {
    const store = openStore({ ...settings, authorize: () => true, verifyInspection: () => true, ...extra });
    handles.push(store);
    return store;
  };
  const store = open({ initialize: true });
  assert.equal(fs.readFileSync(settings.dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const create = (input = {}, using = store) => readAfter(using, using.createTask({
    id: randomUUID(), title: 'Keep the original task and operation during reassignment',
    acceptance: 'Inspect the assignment, original operation, request and event.',
    nextAction: 'Inspect the existing result.', ...input,
  }, context(HOLDER)));
  const claim = (task, actor = HOLDER, using = store) =>
    readAfter(using, using.claimTask(task.id, {}, context(actor, task)));
  const running = (using = store) => {
    let task = claim(create({ role: 'handoff', resource: 'reassign-fixture-resource' }, using), HOLDER, using);
    // A trusted Store observation fixture only. No process is launched or
    // represented as a real native operation on this machine.
    const run = {
      runId: 'retained-run-' + randomUUID(), attemptId: 'retained-attempt',
      resourceId: task.resource, assignmentId: task.assignment.id,
      instance: { runnerKind: 'fixture', runnerId: 'reassign-fixture', processId: 123,
        startFingerprint: 'original-fixture-instance' },
      commandDigest: 'original-fixture-command',
    };
    task = readAfter(using, using.waitTask(task.id, { run, inspection: { ...run, state: 'running' },
      nextAction: 'Inspect this same recorded operation.', release: false }, context(HOLDER, task)));
    return task;
  };
  t.after(async () => {
    try {
      for (const close of cleanup.reverse()) await close();
    } finally {
      for (const handle of handles) handle.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  return { root, settings, store, profile, open, create, claim, running, cleanup };
}

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Reassign MCP fixture timed out')), 5000);
    })]);
  } finally { clearTimeout(timer); }
}
async function connect(f, server, era = 'legacy') {
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [];
  const send = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'reassign-mcp-test', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => server, { transport: serverWire });
  f.cleanup.push(async () => {
    try { await bounded(client.close()); }
    finally {
      try { await bounded(serving.close()); }
      finally { try { await wire.close(); } finally { await serverWire.close(); } }
    }
  });
  await bounded(client.connect(wire));
  assert.equal(client.getProtocolEra(), era);
  return {
    async tools() {
      const tools = [];
      let cursor;
      do {
        const page = await bounded(client.listTools(cursor === undefined ? {} : { cursor }));
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return tools;
    },
    async call(input) {
      const start = frames.length;
      await bounded(client.callTool({ name: TOOL, arguments: input }));
      const frame = frames.slice(start).findLast(value => value.result?.content);
      assert.ok(frame?.result?.content, 'The actual SDK call must return a tool result.');
      assert.ok(Buffer.byteLength(JSON.stringify(frame) + '\n') <= 2048);
      return JSON.parse(frame.result.content[0].text);
    },
  };
}
async function cli(f, input, { actor = COORDINATOR, omitFences = false, omitRequest = false } = {}) {
  const args = ['task', 'reassign', input.taskId, '--project', f.root,
    '--agent-id', actor.sessionUuid, '--agent', actor.name,
    '--to-agent-id', input.to.sessionUuid, '--to-agent', input.to.name, '--reason', input.reason];
  if (Object.hasOwn(input.to, 'role') && input.to.role !== null) args.push('--to-role', input.to.role);
  if (!omitRequest) args.push('--request-id', input.requestId);
  if (!omitFences) {
    args.push('--revision', String(input.expectedRevision));
    if (input.assignmentId !== null) args.push('--assignment', input.assignmentId);
    if (input.assignmentGeneration !== undefined) args.push('--generation', String(input.assignmentGeneration));
  }
  const response = await runCLI(args, { cwd: f.root, env: {} });
  assert.ok(Buffer.byteLength(response.output) <= 2048);
  return { ...JSON.parse(response.output), exitCode: response.exitCode };
}

for (const era of ['legacy', 'modern']) {
  test('reassign uses the bound coordinator and canonical recipient while retaining the existing operation: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), task = f.running(), before = durable(f, task.id);
      const seenAuthorization = [];
      let gameCalls = 0;
      const caller = { ...COORDINATOR };
      const server = createCallerBoundServer({
        projectPath: f.root, actor: caller,
        env: { NOMERA_SHIFT_SESSION_ID: HOLDER.sessionUuid, NOMERA_SHIFT_AGENT: HOLDER.name },
        gameCommand() { gameCalls += 1; throw new Error('Reassign must not launch, inspect or stop a game.'); },
        taskStore(options) {
          return openStore({ ...options, authorize(argument) {
            seenAuthorization.push(structuredClone(argument));
            return options.authorize(argument);
          } });
        },
      });
      caller.sessionUuid = HOLDER.sessionUuid;
      const session = await connect(f, server, era);
      const definition = (await session.tools()).find(item => item.name === TOOL);
      assert.ok(definition);
      assert.equal(definition.annotations.readOnlyHint, false);
      assert.equal(definition.inputSchema.additionalProperties, false);
      const to = { sessionUuid: RECIPIENT.sessionUuid.toUpperCase(), name: '  Preserved recipient name  ' };
      const input = operand(task, { to });
      const result = await session.call(input);
      assert.equal(result.ok, true, JSON.stringify(result));
      const current = f.store.getTask(task.id);
      assert.notEqual(current.assignment.id, task.assignment.id);
      assert.equal(current.assignmentGeneration, task.assignmentGeneration + 1);
      assert.deepEqual(current.assignment.holder, { ...to, sessionUuid: RECIPIENT.sessionUuid, role: null });
      assert.deepEqual(task.lastHolderWork, { action: 'wait', at: task.updatedAt });
      assert.equal(Object.hasOwn(current, 'lastHolderWork'), false);
      assert.deepEqual(current.run, task.run);
      for (const key of Object.keys(task).filter(key =>
        !['assignment', 'assignmentGeneration', 'revision', 'updatedAt', 'lastHolderWork'].includes(key))) {
        assert.deepEqual(current[key], task[key], 'Reassign must retain ' + key);
      }
      const receipt = f.store.getRequest(input.requestId);
      assertReassignment(receipt, task, input);
      assert.equal(receipt.result.actorId, COORDINATOR.sessionUuid);
      assert.equal(receipt.result.result.assignmentId, current.assignment.id);
      const recipientCheck = seenAuthorization.find(item => item.action === 'claim');
      assert.ok(recipientCheck, 'The existing Store recipient admission must run.');
      assert.deepEqual(recipientCheck.actor, current.assignment.holder);
      assert.deepEqual(recipientCheck.input, {});
      assert.equal(gameCalls, 0);
      const after = durable(f, task.id);
      assert.equal(after.events.length, before.events.length + 1);
      assert.equal(after.events.at(-1).action, 'reassign');
      assert.equal(after.events.at(-1).details.reason, input.reason);
      f.profile(value => { value.policy.coordinatorSessionUuids = [];
        value.roles = [{ id: 'different-role', capacity: 1, criticality: 'low' }]; });
      const priorAuthorizations = seenAuthorization.length;
      const replay = await session.call(input);
      assert.equal(replay.ok, true, JSON.stringify(replay));
      assert.equal(replay.replayed, true);
      assert.equal(replay.eventSeq, result.eventSeq);
      assert.equal(seenAuthorization.length, priorAuthorizations);
      assert.deepEqual(durable(f, task.id), after);
      assert.equal(gameCalls, 0);
    });
}

test('an actual holder without configured coordinator authority cannot reassign through MCP or CLI',
  { timeout: 15000 }, async t => {
    const f = fixture(t), task = f.claim(f.create()), before = durable(f, task.id);
    const session = await connect(f, createCallerBoundServer({
      projectPath: f.root, actor: HOLDER,
      env: { NOMERA_SHIFT_SESSION_ID: COORDINATOR.sessionUuid, NOMERA_SHIFT_AGENT: COORDINATOR.name },
    }));
    const input = operand(task), result = await session.call(input);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'NOT_AUTHORIZED');
    assert.equal(f.store.getRequest(input.requestId), null);
    const cliInput = operand(task);
    const denied = await cli(f, cliInput, { actor: HOLDER });
    assert.equal(denied.error.code, 'NOT_AUTHORIZED');
    assert.equal(f.store.getRequest(cliInput.requestId), null);
    assert.deepEqual(durable(f, task.id), before);
  });

test('reassign retains existing recipient role admission and capacity checks',
  { timeout: 15000 }, async t => {
    const f = fixture(t), unknown = f.claim(f.create({ role: 'removed-role' }));
    const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: COORDINATOR, env: {} }));
    const before = durable(f, unknown.id), input = operand(unknown);
    const result = await session.call(input);
    assert.equal(result.error.code, 'ROLE_NOT_FOUND');
    assert.equal(f.store.getRequest(input.requestId), null);
    const cliInput = operand(unknown);
    assert.equal((await cli(f, cliInput)).error.code, 'ROLE_NOT_FOUND');
    assert.equal(f.store.getRequest(cliInput.requestId), null);
    assert.deepEqual(durable(f, unknown.id), before);

    const owned = f.claim(f.create({ role: 'handoff' }));
    f.claim(f.create({ role: 'handoff' }), OTHER);
    f.profile(value => { value.roles[0].capacity = 1; });
    const occupied = durable(f, owned.id), busyInput = operand(owned);
    const busy = await session.call(busyInput);
    assert.equal(busy.error.code, 'ROLE_BUSY');
    assert.equal(f.store.getRequest(busyInput.requestId), null);
    assert.deepEqual(durable(f, owned.id), occupied);
  });

test('reassign refuses stale fences and an unassigned task without recording effects',
  { timeout: 15000 }, async t => {
    const f = fixture(t), task = f.claim(f.create()), before = durable(f, task.id);
    const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: COORDINATOR, env: {} }));
    for (const [extra, code] of [
      [{ expectedRevision: task.revision - 1 }, 'REVISION_CONFLICT'],
      [{ assignmentId: randomUUID() }, 'STALE_ASSIGNMENT'],
      [{ assignmentGeneration: task.assignmentGeneration + 1 }, 'STALE_ASSIGNMENT'],
      [{ assignmentGeneration: undefined }, 'INVALID_INPUT'],
    ]) {
      const input = operand(task, extra);
      if (input.assignmentGeneration === undefined) delete input.assignmentGeneration;
      const refused = await session.call(input);
      assert.equal(refused.ok, false, JSON.stringify(refused));
      assert.equal(refused.error.code, code);
      assert.equal(f.store.getRequest(input.requestId), null);
      assert.deepEqual(durable(f, task.id), before);
    }
    const unassigned = f.create(), input = operand(unassigned);
    const unchanged = durable(f, unassigned.id);
    assert.throws(() => f.store.reassignTask(unassigned.id,
      { to: input.to, reason: input.reason }, context(COORDINATOR, unassigned)), { code: 'STALE_ASSIGNMENT' });
    const mcp = await session.call(input);
    assert.equal(mcp.ok, false);
    assert.equal(f.store.getRequest(input.requestId), null);
    const cliInput = operand(unassigned);
    assert.equal((await cli(f, cliInput, { omitFences: true })).error.code, 'STALE_ASSIGNMENT');
    assert.equal(f.store.getRequest(cliInput.requestId), null);
    assert.deepEqual(durable(f, unassigned.id), unchanged);
  });

for (const transport of ['CLI', 'legacy', 'modern']) {
  test('resource-conflicting reassignment is refused without a durable effect: ' + transport,
    { timeout: 15000 }, async t => {
      const f = fixture(t), resource = 'exclusive-reassignment-resource';
      const past = f.open({ now: () => Date.now() - 86400000 });
      const expired = f.claim(f.create({ resource }, past), HOLDER, past);
      assert.ok(Date.parse(expired.assignment.expiresAt) < Date.now());
      const occupant = f.claim(f.create({ resource }), OTHER);
      assert.ok(Date.parse(occupant.assignment.expiresAt) > Date.now());
      const snapshot = () => ({
        expired: f.store.getTask(expired.id),
        occupant: f.store.getTask(occupant.id),
        events: f.store.events({ limit: 1000 }).items,
      });
      const input = operand(expired), before = snapshot();
      let call;
      if (transport === 'CLI') call = value => cli(f, value);
      else {
        const session = await connect(f, createCallerBoundServer({
          projectPath: f.root, actor: COORDINATOR, env: {},
        }), transport);
        call = value => session.call(value);
      }

      const refused = await call(input);
      assert.equal(refused.ok, false, JSON.stringify(refused));
      assert.equal(refused.error.code, 'RESOURCE_STATE_CONFLICT', JSON.stringify(refused));
      if (transport === 'CLI') assert.equal(refused.exitCode, 1);
      assert.deepEqual(snapshot(), before, 'Both tasks and all project events must remain unchanged.');
      assert.equal(f.store.getRequest(input.requestId), null);
      assert.equal(refused.effect, 'absent', JSON.stringify(refused));

      // The refused request has no receipt. Reuse it after the actual resource
      // owner releases its assignment; the ordinary reassignment must still work.
      f.store.releaseTask(occupant.id, {
        reason: 'Release the resource for the waiting task.',
        nextAction: 'Continue without an assignment.',
      }, context(OTHER, occupant));
      const accepted = await call(input);
      assert.equal(accepted.ok, true, JSON.stringify(accepted));
      if (transport === 'CLI') assert.equal(accepted.exitCode, 0);
      assert.ok(f.store.getRequest(input.requestId));
      const current = f.store.getTask(expired.id);
      assert.equal(current.assignment.holder.sessionUuid, RECIPIENT.sessionUuid);
      assert.equal(current.assignmentGeneration, expired.assignmentGeneration + 1);
      assert.equal(f.store.getTask(occupant.id).assignment, null);
    });
}

test('a coordinator can reassign an expired observed assignment without becoming its holder',
  { timeout: 15000 }, async t => {
    const f = fixture(t);
    const past = f.open({ now: () => Date.now() - 86400000 });
    const task = f.running(past);
    assert.ok(Date.parse(task.assignment.expiresAt) < Date.now());
    const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: COORDINATOR, env: {} }));
    const result = await session.call(operand(task));
    assert.equal(result.ok, true, JSON.stringify(result));
    const current = f.store.getTask(task.id);
    assert.equal(current.assignment.holder.sessionUuid, RECIPIENT.sessionUuid);
    assert.equal(current.assignmentGeneration, task.assignmentGeneration + 1);
    assert.deepEqual(current.run, task.run);
    assert.equal(current.state, task.state);
  });

test('native, CLI and MCP replay retain raw recipient role omission and historical fences',
  { timeout: 15000 }, async t => {
    const f = fixture(t);
    const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: COORDINATOR, env: {} }));
    for (const to of [{ ...RECIPIENT }, { ...RECIPIENT, role: null },
      { ...RECIPIENT, sessionUuid: RECIPIENT.sessionUuid.toUpperCase(), role: 'retained-recipient-tag' }]) {
      const task = f.claim(f.create()), input = operand(task, { to });
      const original = f.store.reassignTask(task.id, { to, reason: input.reason },
        context(COORDINATOR, task, { requestId: input.requestId }));
      const before = durable(f, task.id);
      const replay = await session.call(input);
      assert.equal(replay.ok, true, JSON.stringify(replay));
      assert.equal(replay.replayed, true);
      assert.equal(replay.eventSeq, original.eventSeq);
      assertReassignment(f.store.getRequest(input.requestId), task, input);
      assert.deepEqual(f.store.getTask(task.id).assignment.holder,
        { ...to, sessionUuid: to.sessionUuid.toLowerCase(), role: to.role ?? null });
      assert.equal(f.store.getRequest(input.requestId).result.digest, original.digest);
      assert.deepEqual(durable(f, task.id), before);
    }

    const task = f.claim(f.create()), proposed = operand(task,
      { to: { ...RECIPIENT, sessionUuid: RECIPIENT.sessionUuid.toUpperCase() } });
    const help = await runCLI(['task', 'reassign', '--help'], { cwd: f.root, env: {} });
    assert.equal(help.exitCode, 0);
    const helpValue = JSON.parse(help.output);
    assert.equal(helpValue.kind, 'task-reassign-help');
    assert.match(helpValue.usage, /^nomera-shift task reassign TASK_ID --to-agent-id UUID --to-agent NAME --reason TEXT(?: |$)/);
    const first = await cli(f, proposed, { omitFences: true, omitRequest: true });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.exitCode, 0);
    const retained = f.store.getRequest(first.requestId);
    const historical = { ...proposed, requestId: first.requestId, to: { ...RECIPIENT } };
    assertReassignment(retained, task, historical);
    assert.equal(retained.result.digest, first.digest);
    let before = durable(f, task.id);
    const changedSpelling = await session.call({ ...historical, to: proposed.to });
    assert.equal(changedSpelling.error.code, 'REQUEST_ID_CONFLICT');
    assert.deepEqual(durable(f, task.id), before);
    const cliToMcp = await session.call(historical);
    assert.equal(cliToMcp.ok, true, JSON.stringify(cliToMcp));
    assert.equal(cliToMcp.replayed, true);
    assert.deepEqual(durable(f, task.id), before);

    const secondTask = f.claim(f.create({ role: 'handoff' })), secondInput = operand(secondTask);
    const mcp = await session.call(secondInput);
    assert.equal(mcp.ok, true, JSON.stringify(mcp));
    before = durable(f, secondTask.id);
    f.profile(value => { value.policy.coordinatorSessionUuids = [];
      value.roles = [{ id: 'different-role', capacity: 1, criticality: 'low' }]; });
    const mcpToCli = await cli(f, secondInput, { omitFences: true });
    assert.equal(mcpToCli.ok, true, JSON.stringify(mcpToCli));
    assert.equal(mcpToCli.replayed, true);
    assert.equal(mcpToCli.eventSeq, mcp.eventSeq);
    assert.deepEqual(durable(f, secondTask.id), before);
  });

test('malformed reassign fields and caller overrides are refused before Store acquisition',
  { timeout: 15000 }, async t => {
    const f = fixture(t), task = f.claim(f.create()), before = durable(f, task.id);
    let acquisitions = 0;
    const session = await connect(f, createCallerBoundServer({
      projectPath: f.root, actor: COORDINATOR, env: {},
      taskStore(options) { acquisitions += 1; return openStore(options); },
    }));
    for (const extra of [
      { actor: HOLDER }, { project: f.root }, { env: { NOMERA_SHIFT_SESSION_ID: HOLDER.sessionUuid } },
      { to: null }, { to: { ...RECIPIENT, sessionUuid: 'not-a-uuid' } },
      { to: { ...RECIPIENT, name: ' ' } }, { to: { ...RECIPIENT, role: false } },
      { to: { ...RECIPIENT, name: 'x'.repeat(201) } }, { to: { ...RECIPIENT, project: f.root } },
      { reason: '' }, { reason: 'x'.repeat(10001) }, { assignmentId: null },
    ]) {
      const input = operand(task, extra);
      const result = await session.call(input);
      assert.equal(result.ok, false, JSON.stringify({ extra, result }));
      assert.equal(f.store.getRequest(input.requestId), null);
    }
    assert.equal(acquisitions, 0);
    assert.deepEqual(durable(f, task.id), before);
  });

test('read-only MCP neither lists nor executes reassignment', { timeout: 15000 }, async t => {
  const f = fixture(t), task = f.claim(f.create()), before = durable(f, task.id);
  const session = await connect(f, createReadOnlyServer({ projectPath: f.root, env: {} }), 'modern');
  assert.equal((await session.tools()).some(item => item.name === TOOL), false);
  const input = operand(task), result = await session.call(input);
  assert.equal(result.error.code, 'MCP_TOOL_NOT_FOUND');
  assert.equal(f.store.getRequest(input.requestId), null);
  assert.deepEqual(durable(f, task.id), before);
});

test('a committed reassignment keeps its receipt across close failure and never assigns twice on replay',
  { timeout: 15000 }, async t => {
    const f = fixture(t), task = f.claim(f.create()), input = operand(task);
    let opened = 0, closed = 0;
    const failing = await connect(f, createCallerBoundServer({
      projectPath: f.root, actor: COORDINATOR, env: {},
      taskStore(options) {
        opened += 1;
        const store = openStore(options);
        return new Proxy(store, { get(target, key) {
          if (key === 'close') return () => {
            closed += 1; target.close(); throw new Error('Private reassign close failure');
          };
          return target[key];
        } });
      },
    }));
    const result = await failing.call(input);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.committed, true);
    assert.equal(result.replayed, false);
    assert.equal(result.error.code, 'STORE_CLOSE_FAILED');
    assert.equal(JSON.stringify(result).includes('Private reassign close failure'), false);
    assert.deepEqual([opened, closed], [1, 1]);
    const receipt = f.store.getRequest(input.requestId);
    assert.equal(result.eventSeq, receipt.result.eventSeq);
    const after = durable(f, task.id);
    assert.equal(after.task.assignment.holder.sessionUuid, RECIPIENT.sessionUuid);
    assert.equal(after.task.assignmentGeneration, task.assignmentGeneration + 1);
    const normal = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: COORDINATOR, env: {} }));
    const replay = await normal.call(input);
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.replayed, true);
    assert.equal(replay.eventSeq, receipt.result.eventSeq);
    assert.deepEqual(durable(f, task.id), after);
  });

test('reassign retains the original context and committed assignment after the output budget expires',
  { timeout: 15000 }, async t => {
    const f = fixture(t), task = f.running(), input = operand(task);
    const before = durable(f, task.id);
    let remaining = 30000, contexts = 0, opened = 0, closed = 0, calls = 0, writers = 0;
    const originalContext = Object.freeze({ remainingMs: () => remaining });
    const session = await connect(f, createCallerBoundServer({
      projectPath: f.root, actor: COORDINATOR, env: {},
      createOperationContext() { contexts += 1; return originalContext; },
      taskStore(options) {
        assert.equal(options.operationContext, originalContext);
        assert.equal(options.initialize, false);
        opened += 1;
        const store = openStore(options);
        return new Proxy(store, { get(target, key) {
          if (key === 'reassignTask') return (...args) => {
            calls += 1;
            const result = target.reassignTask(...args);
            remaining = 0;
            return result;
          };
          if (key === 'close') return () => { closed += 1; target.close(); };
          return target[key];
        } });
      },
      taskDetailWriter(_profile, options) {
        assert.equal(options.operationContext, originalContext);
        return () => { writers += 1; throw new Error('Must refuse before new detail I/O'); };
      },
    }));
    const result = await session.call(input);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.committed, true);
    assert.equal(result.replayed, false);
    assert.equal(result.requestId, input.requestId);
    assert.equal(result.taskId, input.taskId);
    assert.equal(result.error.causeCode, 'RUN_DEADLINE_EXCEEDED');
    assert.deepEqual([contexts, opened, closed, calls, writers], [1, 1, 1, 1, 0]);
    const receipt = f.store.getRequest(input.requestId);
    assert.equal(result.eventSeq, receipt.result.eventSeq);
    const after = durable(f, task.id);
    assert.equal(after.task.assignment.holder.sessionUuid, RECIPIENT.sessionUuid);
    assert.equal(after.task.assignmentGeneration, task.assignmentGeneration + 1);
    assert.deepEqual(after.task.run, task.run);
    assert.equal(after.task.state, task.state);
    assert.equal(after.events.length, before.events.length + 1);
    assert.equal(after.events.at(-1).action, 'reassign');

    // A new caller observes the same committed request even after its current
    // coordinator permission is removed. It must not assign the task twice.
    f.profile(value => { value.policy.coordinatorSessionUuids = []; });
    const resumed = await connect(f, createCallerBoundServer({
      projectPath: f.root, actor: COORDINATOR, env: {},
    }));
    const replay = await resumed.call(input);
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.replayed, true);
    assert.equal(replay.eventSeq, receipt.result.eventSeq);
    assert.deepEqual(durable(f, task.id), after);
  });
