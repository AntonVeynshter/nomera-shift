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
import { canonicalJSON, openStore, StoreError } from '../src/store.mjs';
import { ShiftError } from '../src/errors.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { DatabaseSync } from 'node:sqlite';
import { encodeSqlString } from '../src/sqlite-utf8-strings.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { VERSION } from '../src/version.mjs';

const EXPECTED_SERVER_INFO = { name: 'nomera-shift-mcp', version: VERSION };

const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Paired caller A' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Paired caller B' };
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n');
const tool = operation => 'shift_tasks_' + operation.replaceAll('-', '_');
const context = (actor, task, extra = {}) => ({ actor, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}), ...extra });

// Compare the retained fingerprint with original operands, never a reconstructed request.
const expectedDigest = (f, operation, targetId, input, ctx) =>
  createHash('sha256').update(canonicalJSON({
    projectId: f.settings.projectId, operation, targetId,
    actor: { sessionUuid: ctx.actor.sessionUuid.toLowerCase(), name: ctx.actor.name, role: ctx.actor.role ?? null },
    expectedRevision: ctx.expectedRevision ?? null, assignmentId: ctx.assignmentId ?? null,
    ...(ctx.assignmentGeneration === undefined ? {} : { assignmentGeneration: ctx.assignmentGeneration }),
    ...(operation === 'renew' && ctx.expectedRenewalNumber !== undefined
      ? { expectedRenewalNumber: ctx.expectedRenewalNumber } : {}),
    input,
  })).digest('hex');

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-paired-five-')));
  const profile = initializeProject(root, { id: 'paired-five' });
  const settings = taskStoreOptions(profile);
  const handles = [], cleanup = [];
  const open = extra => {
    const store = openStore({ ...settings, authorize: () => true, ...extra });
    handles.push(store);
    return store;
  };
  const store = open({ initialize: true });
  const policy = value => {
    const file = path.join(root, '.nomera-shift', 'profile.json');
    const data = JSON.parse(fs.readFileSync(file));
    data.policy = { ...(data.policy ?? {}), ...value };
    fs.writeFileSync(file, JSON.stringify(data) + '\n');
  };
  policy({ allowExpiredAssignmentTakeover: true, coordinatorSessionUuids: [] });
  const create = (id = randomUUID()) => {
    store.createTask({
      id, title: 'Keep one task and its original history', acceptance: 'Inspect the actual retained task.',
    }, context(A));
    return store.getTask(id);
  };
  const claim = (task, actor = A, expired = false) => {
    const owner = expired ? open({ now: () => Date.now() - 86400000 }) : store;
    owner.claimTask(task.id, {}, context(actor, task));
    return owner.getTask(task.id);
  };
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    for (const handle of handles) { try { handle.close(); } catch {} }
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { root, settings, store, open, create, claim, policy, cleanup };
}

async function cli(f, operation, input, actor = A, services = {}) {
  const args = ['task', operation, input.taskId,
    ...(Object.hasOwn(input, 'questionId') ? [input.questionId] : []), '--project', f.root,
    '--agent-id', actor.sessionUuid, '--agent', actor.name];
  const names = { requestId: 'request-id', expectedRevision: 'revision', assignmentGeneration: 'generation',
    renewalNumber: 'renewal-number' };
  for (const [key, value] of Object.entries(input)) {
    if (key === 'taskId' || key === 'questionId') continue;
    if (key === 'kind') {
      assert.ok(['note', 'question'].includes(value));
      if (value === 'question') args.push('--question');
      continue;
    }
    if (key === 'assignmentId') args.push(...(value === null ? ['--unassigned'] : ['--assignment', value]));
    else args.push('--' + (names[key] ?? key), key === 'changes' ? JSON.stringify(value) : String(value));
  }
  const response = await runCLI(args, { cwd: f.root, env: {}, ...services });
  assert.ok(Buffer.byteLength(response.output) <= 2048, response.output);
  return { ...JSON.parse(response.output), exitCode: response.exitCode };
}
const operand = (task, fields) => ({
  taskId: task.id, requestId: randomUUID(), expectedRevision: task.revision, ...fields,
});
const fence = task => ({ assignmentId: task.assignment?.id ?? null, assignmentGeneration: task.assignmentGeneration });

async function exerciseFive(f, call) {
  let task = f.create();
  const edit = operand(task, { changes: { title: '  Kept title  ', next: 'Read the original result' } });
  const editInput = { title: edit.changes.title, nextAction: edit.changes.next };
  const editContext = { actor: A, expectedRevision: edit.expectedRevision };
  let result = await call('edit', edit);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(f.store.getTask(task.id).title, '  Kept title  ');
  const editReceipt = f.store.getRequest(edit.requestId);
  assert.equal(editReceipt.digest, expectedDigest(f, 'edit', task.id, editInput, editContext));
  assert.notEqual(editReceipt.digest,
    expectedDigest(f, 'edit', task.id, editInput, { ...editContext, assignmentGeneration: 0 }));
  task = f.store.getTask(task.id);
  const cancel = operand(task, { ...fence(task), reason: 'A replacement specification removed this work' });
  result = await call('close-as-not-relevant', cancel);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(f.store.getTask(task.id).state, 'cancelled');
  assert.equal(f.store.getTask(task.id).cancellation.reason, 'not_relevant');
  task = f.store.getTask(task.id);
  const reopen = operand(task, { ...fence(task), reason: 'The original requirement is active again', next: 'Continue with a fresh claim' });
  result = await call('reopen', reopen);
  assert.equal(result.ok, true, JSON.stringify(result));
  const reopened = f.store.getTask(task.id);
  assert.equal(reopened.state, 'open');
  assert.equal(reopened.assignment, null);
  task = f.claim(f.store.getTask(task.id));
  const release = operand(task, { ...fence(task), reason: 'Hand back the idle work', next: 'Choose the next owner', evidence: 'fixture:handoff' });
  const releaseInput = { reason: release.reason, nextAction: release.next, evidence: release.evidence };
  const releaseContext = { actor: A, expectedRevision: release.expectedRevision, ...fence(task) };
  result = await call('release', release);
  assert.equal(result.ok, true, JSON.stringify(result));
  const released = f.store.getTask(task.id);
  assert.equal(released.assignment, null);
  assert.equal(released.assignmentGeneration, task.assignmentGeneration + 1);
  assert.equal(released.nextAction, release.next);
  assert.equal(f.store.getRequest(release.requestId).digest,
    expectedDigest(f, 'release', task.id, releaseInput, releaseContext));
  const expired = f.claim(f.create(), B, true);
  const takeover = operand(expired, { ...fence(expired), reason: 'The stored assignment has expired', next: 'Inspect existing work before continuing' });
  result = await call('takeover', takeover);
  assert.equal(result.ok, true, JSON.stringify(result));
  const taken = f.store.getTask(expired.id);
  assert.equal(taken.assignment.holder.sessionUuid, A.sessionUuid);
  assert.equal(taken.assignmentGeneration, expired.assignmentGeneration + 1);
  f.policy({ allowExpiredAssignmentTakeover: false });
  const before = f.store.events({ limit: 1000 }).items;
  for (const [operation, input] of [['edit', edit], ['close-as-not-relevant', cancel], ['reopen', reopen], ['release', release], ['takeover', takeover]]) {
    const replay = await call(operation, input);
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.replayed, true);
    assert.equal(replay.eventSeq, f.store.getRequest(input.requestId).result.eventSeq);
  }
  assert.deepEqual(f.store.events({ limit: 1000 }).items, before, 'replay must not make another transition');
  assert.equal(f.store.getRequest(edit.requestId).digest, editReceipt.digest);
  assert.notEqual(editReceipt.digest,
    expectedDigest(f, 'edit', edit.taskId, editInput, { ...editContext, assignmentGeneration: 0 }));
}

async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Paired MCP fixture timed out')), 5000);
  })]); } finally { clearTimeout(timer); }
}
async function connect(f, server, era = 'legacy') {
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], sent = [], pending = new Map();
  const send = wire.send.bind(wire), reply = serverWire.send.bind(serverWire);
  wire.send = (...args) => { sent.push(structuredClone(args[0])); return send(...args); };
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return reply(...args); };
  const client = new Client({ name: 'paired-five-test', version: '1' }, {
    capabilities: {}, ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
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
  if (era === 'modern') {
    const discovery = sent.find(message => message.method === 'server/discover');
    assert.ok(discovery);
    assert.equal(discovery.params?._meta?.['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
    const response = frames.find(message => message.id === discovery.id);
    assert.equal(response?.error, undefined);
    assert.ok(response?.result?.supportedVersions.includes('2026-07-28'));
    assert.equal(response.result.resultType, 'complete');
    assert.deepEqual(response.result._meta?.['io.modelcontextprotocol/serverInfo'], EXPECTED_SERVER_INFO);
    assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28');
    assert.equal(sent.some(message => message.method === 'initialize'), false);
  } else {
    const initialization = sent.find(message => message.method === 'initialize');
    assert.ok(initialization);
    const response = frames.find(message => message.id === initialization.id);
    assert.equal(response?.error, undefined);
    assert.equal(response?.result?.protocolVersion, '2025-11-25');
    assert.deepEqual(response.result.serverInfo, EXPECTED_SERVER_INFO);
  }
  const receive = wire.onmessage;
  wire.onmessage = (message, ...rest) => {
    if (pending.has(message.id)) { pending.get(message.id)(message); return; }
    return receive?.(message, ...rest);
  };
  return {
    client, frames,
    async call(name, input, maximum = false) {
      let frame;
      if (maximum) {
        const template = sent.findLast(value => value.method === 'tools/call');
        assert.ok(template);
        const id = '"'.repeat(255);
        const answer = new Promise(resolve => pending.set(id, resolve));
        try {
          await wire.send({ ...structuredClone(template), id, params: { ...structuredClone(template.params), name, arguments: input } });
          frame = await bounded(answer);
          assert.equal(frame.id, id);
        } finally { pending.delete(id); }
      } else {
        await bounded(client.callTool({ name, arguments: input }));
        frame = frames.findLast(value => value.result?.content);
      }
      assert.ok(frame?.result?.content);
      if (era === 'modern') {
        assert.equal(frame.result.resultType, 'complete');
        assert.deepEqual(frame.result._meta?.['io.modelcontextprotocol/serverInfo'], EXPECTED_SERVER_INFO);
      } else {
        assert.equal(Object.hasOwn(frame.result, 'resultType'), false);
        assert.equal(frame.result._meta?.['io.modelcontextprotocol/serverInfo'], undefined);
      }
      assert.ok(bytes(frame) <= 2048, JSON.stringify(frame));
      return JSON.parse(frame.result.content[0].text);
    },
  };
}

test('paired CLI exposes all five actual SQLite transitions and exact historical replay', { timeout: 15000 }, async t => {
  const f = fixture(t);
  await exerciseFive(f, (op, input) => cli(f, op, input));
  const task = f.create();
  const claim = await runCLI(['task', 'claim', task.id, '--project', f.root, '--revision', String(task.revision),
    '--agent-id', A.sessionUuid, '--agent', A.name, '--request-id', 'fresh-observed-claim'], { cwd: f.root, env: {} });
  assert.equal(claim.exitCode, 0, claim.output);
  const claimReceipt = f.store.getRequest('fresh-observed-claim');
  const claimContext = { actor: A, expectedRevision: task.revision, ...fence(task) };
  assert.equal(claimReceipt.digest, expectedDigest(f, 'claim', task.id, {}, claimContext));
  assert.notEqual(claimReceipt.digest, expectedDigest(f, 'claim', task.id, {},
    { ...claimContext, assignmentGeneration: task.assignmentGeneration + 1 }));
});

for (const era of ['legacy', 'modern']) test('paired caller-bound MCP exposes five SQLite transitions with bound identity: ' + era,
  { timeout: 15000 }, async t => {
    const f = fixture(t);
    const caller = { ...A };
    const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: caller,
      env: { NOMERA_SHIFT_SESSION_ID: B.sessionUuid, NOMERA_SHIFT_AGENT: B.name } }), era);
    caller.sessionUuid = B.sessionUuid;
    const names = [], descriptors = new Map();
    let cursor;
    do {
      const page = await bounded(session.client.listTools(cursor === undefined ? {} : { cursor }));
      names.push(...page.tools.map(value => value.name));
      for (const value of page.tools) descriptors.set(value.name, value);
      assert.ok(bytes(session.frames.at(-1)) <= 65536);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    for (const op of ['edit', 'close-as-not-relevant', 'release', 'takeover', 'reopen']) {
      assert.ok(names.includes(tool(op)));
      assert.equal(descriptors.get(tool(op)).annotations?.readOnlyHint, false);
    }
    await exerciseFive(f, (op, input) => session.call(tool(op), input));
  });

test('paired MCP readonly mode and closed inputs cannot mutate or replace the launch caller', { timeout: 15000 }, async t => {
  for (const era of ['legacy', 'modern']) {
    const f = fixture(t), task = f.create();
    const input = operand(task, { changes: { title: 'Forbidden replacement' } });
    const before = f.store.events({ limit: 1000 }).items;
    const readonly = await connect(f, createReadOnlyServer({ projectPath: f.root, env: {} }), era);
    const refusal = await readonly.call(tool('edit'), input);
    assert.equal(refusal.ok, false);
    assert.equal(refusal.error.code, 'MCP_TOOL_NOT_FOUND');
    assert.equal(refusal.error.message, 'This MCP server does not provide the requested tool.');
    assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
    const caller = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {} }), era);
    for (const extra of [{ actor: B }, { project: f.root }, { env: { NOMERA_SHIFT_SESSION_ID: B.sessionUuid } }]) {
      const result = await caller.call(tool('edit'), { ...input, ...extra });
      assert.equal(result.ok, false);
    }
    assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
    assert.equal(f.store.getRequest(input.requestId), null);
  }
});

for (const channel of ['CLI', 'legacy', 'modern']) test('reopen reports a definite service refusal without a write: ' + channel,
  { timeout: 15000 }, async t => {
    const f = fixture(t), task = f.create();
    const input = operand(task, { ...fence(task), reason: 'The task is already open.' });
    const before = f.store.events({ limit: 1000 }).items;
    const session = channel === 'CLI' ? null : await connect(f,
      createCallerBoundServer({ projectPath: f.root, actor: A, env: {} }), channel);
    const result = channel === 'CLI' ? await cli(f, 'reopen', input) : await session.call(tool('reopen'), input);
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.error.code, 'NOT_REOPENABLE');
    assert.equal(result.dispatched, true);
    assert.equal(result.effect, 'absent');
    assert.notEqual(result.committed, true);
    if (channel === 'CLI') assert.equal(result.exitCode, 1);
    assert.equal(f.store.getRequest(input.requestId), null);
    assert.deepEqual(f.store.getTask(task.id), task);
    assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
  });

test('paired callers preserve assignment refusal and coordinator/policy grants without a write', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const assigned = f.claim(f.create(), B);
  const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {} }));
  const input = operand(assigned, { ...fence(assigned), reason: 'Unauthorized release', next: 'None' });
  const before = f.store.events({ limit: 1000 }).items;
  const refused = await session.call(tool('release'), input);
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, 'NOT_AUTHORIZED');
  const stale = await cli(f, 'release', { ...input, requestId: randomUUID(), assignmentGeneration: assigned.assignmentGeneration + 1 }, B);
  assert.equal(stale.ok, false);
  assert.equal(stale.error.code, 'STALE_ASSIGNMENT');
  f.policy({ allowExpiredAssignmentTakeover: false });
  const expired = f.claim(f.create(), B, true);
  const blocked = operand(expired, { ...fence(expired), reason: 'No project grant', next: 'Inspect' });
  assert.equal((await session.call(tool('takeover'), blocked)).error.code, 'NOT_AUTHORIZED');
  assert.equal(f.store.getRequest(input.requestId), null);
  assert.equal(f.store.getRequest(blocked.requestId), null);
  assert.deepEqual(f.store.events({ taskId: assigned.id, limit: 1000 }).items,
    before.filter(value => value.taskId === assigned.id));
});

test('paired MCP retains an actual commit and closes SQLite after the original budget expires', { timeout: 15000 }, async t => {
  const f = fixture(t), task = f.create();
  let remaining = 30000, opened = 0, closed = 0, calls = 0, writers = 0;
  const originalContext = Object.freeze({ remainingMs: () => remaining });
  const input = operand(task, { changes: { title: 'Committed before output deadline' } });
  const server = createCallerBoundServer({ projectPath: f.root, actor: A, env: {},
    createOperationContext: () => originalContext,
    taskStore(options) {
      assert.equal(options.operationContext, originalContext);
      assert.equal(options.initialize, false);
      opened += 1;
      const store = openStore(options);
      return new Proxy(store, { get(target, key) {
        if (key === 'editTask') return (...args) => {
          calls += 1;
          const outcome = target.editTask(...args);
          remaining = 0;
          return outcome;
        };
        if (key === 'close') return () => { closed += 1; target.close(); };
        return target[key];
      } });
    },
    taskDetailWriter(_profile, options) {
      assert.equal(options.operationContext, originalContext);
      return () => { writers += 1; throw new Error('Must refuse before new detail I/O'); };
    },
  });
  const session = await connect(f, server);
  const result = await session.call(tool('edit'), input);
  assert.equal(result.ok, false);
  assert.equal(result.committed, true);
  assert.equal(result.replayed, false);
  assert.equal(result.requestId, input.requestId);
  assert.equal(result.taskId, input.taskId);
  assert.equal(result.eventSeq, f.store.getRequest(input.requestId).result.eventSeq);
  assert.equal(result.error.causeCode, 'RUN_DEADLINE_EXCEEDED');
  assert.deepEqual([opened, closed, calls, writers], [1, 1, 1, 0]);
});

test('paired MCP retains an actual replay across close failure and refuses unreportable IDs before effects', { timeout: 15000 }, async t => {
  const f = fixture(t), task = f.create();
  const input = operand(task, { changes: { title: 'One retained result' } });
  f.store.editTask(task.id, input.changes, { actor: A, requestId: input.requestId, expectedRevision: input.expectedRevision });
  let opened = 0, closed = 0;
  const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {},
    taskStore(options) {
      opened += 1;
      const store = openStore(options);
      return new Proxy(store, { get(target, key) {
        if (key === 'close') return () => { closed += 1; target.close(); throw new Error('Private close fault'); };
        return target[key];
      } });
    },
  }), 'modern');
  const before = f.store.events({ limit: 1000 }).items;
  const result = await session.call(tool('edit'), input);
  assert.equal(result.ok, false);
  assert.equal(result.committed, true);
  assert.equal(result.replayed, true);
  assert.equal(result.error.code, 'STORE_CLOSE_FAILED');
  assert.equal(result.eventSeq, f.store.getRequest(input.requestId).result.eventSeq);
  assert.equal(JSON.stringify(result).includes('Private close fault'), false);
  const oversized = { taskId: '"'.repeat(200), requestId: '"'.repeat(200), expectedRevision: 1, changes: { title: 'No write' } };
  const blocked = await session.call(tool('edit'), oversized, true);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.error.code, 'MCP_TASK_OUTPUT_TOO_LARGE');
  assert.equal(blocked.effect, 'absent');
  assert.deepEqual([opened, closed], [1, 1]);
  assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
});


test('paired MCP advisory callers retain configured criticality without changing SQLite', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const file = path.join(f.root, '.nomera-shift', 'profile.json');
  const profile = JSON.parse(fs.readFileSync(file));
  profile.roles = [{ id: 'emergency', criticality: 'critical', capacity: 1 },
    { id: 'office', criticality: 'low', capacity: 1 }];
  fs.writeFileSync(file, JSON.stringify(profile) + '\n');
  for (const [id, role, priority] of [['office-first', 'office', 0], ['emergency-first', 'emergency', 4]]) {
    f.store.createTask({ id, role, priority, title: id, acceptance: 'Keep the recommendation read-only' }, context(A));
  }
  const before = f.store.events({ limit: 1000 }).items;
  const session = await connect(f, createReadOnlyServer({ projectPath: f.root, env: {} }), 'modern');
  const next = await session.call('shift_tasks_next', {});
  assert.equal(next.ok, true, JSON.stringify(next));
  assert.equal(next.task.id, 'emergency-first');
  const role = await session.call('shift_roles_next', {});
  assert.equal(role.ok, true, JSON.stringify(role));
  assert.equal(role.selection.taskId, 'emergency-first');
  assert.equal(role.roleContext.criticality, 'critical');
  assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
});

test('paired release cancellation and reopen retain an existing uninspected run', { timeout: 15000 }, async t => {
  const f = fixture(t);
  let task = f.claim(f.create());
  f.store.waitTask(task.id, { run: { runId: 'retained-run', attemptId: 'retained-attempt' },
    nextAction: 'Inspect the existing operation' }, context(A, task));
  task = f.store.getTask(task.id);
  const retained = structuredClone(task.run);
  const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {} }));
  let result = await session.call(tool('release'), operand(task, { ...fence(task),
    reason: 'Coordinator handoff after observation', next: 'Inspect retained run' }));
  assert.equal(result.ok, true, JSON.stringify(result));
  task = f.store.getTask(task.id);
  assert.equal(task.assignment, null);
  assert.deepEqual(task.run, retained);
  result = await cli(f, 'close-as-not-relevant', operand(task, { ...fence(task), reason: 'Superseded task, retained operation' }));
  assert.equal(result.ok, true, JSON.stringify(result));
  task = f.store.getTask(task.id);
  assert.deepEqual(task.run, retained);
  result = await session.call(tool('reopen'), operand(task, { ...fence(task), reason: 'Review the retained operation first' }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(f.store.getTask(task.id).run, retained);
  assert.equal(f.store.getTask(task.id).assignment, null);
  assert.equal(f.store.getTask(task.id).runHistory.length, 0);
});

for (const era of ['legacy', 'modern']) test('MCP comment keeps notes, questions and exact SQLite replay: ' + era,
  { timeout: 15000 }, async t => {
    const f = fixture(t), task = f.create();
    const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A,
      env: { NOMERA_SHIFT_SESSION_ID: B.sessionUuid, NOMERA_SHIFT_AGENT: B.name } }), era);
    const note = operand(task, { text: '  Verified result 😀  ' });
    const noteInput = { text: note.text };
    const noteContext = { actor: A, expectedRevision: note.expectedRevision };
    let result = await session.call(tool('comment'), note);
    assert.equal(result.ok, true, JSON.stringify(result));
    let current = f.store.getTask(task.id);
    assert.equal(current.comments.length, 1);
    assert.equal(current.comments[0].kind, 'note');
    assert.equal(current.comments[0].resolved, null);
    assert.equal(current.comments[0].text, note.text);
    assert.deepEqual(current.comments[0].author, { ...A, role: null });
    const receipt = f.store.getRequest(note.requestId);
    assert.equal(receipt.digest, expectedDigest(f, 'comment', task.id, noteInput, noteContext));
    assert.notEqual(receipt.digest,
      expectedDigest(f, 'comment', task.id, { ...noteInput, kind: 'note' }, noteContext));
    assert.notEqual(receipt.digest,
      expectedDigest(f, 'comment', task.id, noteInput, { ...noteContext, assignmentGeneration: 0 }));
    const question = operand(current, { text: 'Which artifact should be checked?', kind: 'question' });
    result = await session.call(tool('comment'), question);
    assert.equal(result.ok, true, JSON.stringify(result));
    current = f.store.getTask(task.id);
    assert.equal(current.comments.length, 2);
    assert.equal(current.comments[1].kind, 'question');
    assert.equal(current.comments[1].resolved, false);
    const before = f.store.events({ limit: 1000 }).items;
    for (const original of [note, question]) {
      const replay = await session.call(tool('comment'), original);
      assert.equal(replay.ok, true, JSON.stringify(replay));
      assert.equal(replay.replayed, true);
      assert.equal(replay.eventSeq, f.store.getRequest(original.requestId).result.eventSeq);
    }
    const conflict = await session.call(tool('comment'), { ...note, text: 'Different intended comment' });
    assert.equal(conflict.error.code, 'REQUEST_ID_CONFLICT');
    const invalid = await session.call(tool('comment'), operand(current, { text: 'No write', kind: 'unsupported' }));
    assert.equal(invalid.ok, false);
    assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
    assert.equal(f.store.getTask(task.id).comments.length, 2);
  });

for (const era of ['legacy', 'modern']) test('MCP renew preserves progress, next, holder fences and one lease on replay: ' + era,
  { timeout: 15000 }, async t => {
    const f = fixture(t), task = f.claim(f.create());
    let clock = Date.now() + 1000;
    const taskStore = options => openStore({ ...options, now: () => clock });
    const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {}, taskStore }), era);
    const input = operand(task, { ...fence(task), renewalNumber: task.assignment.renewalNumber,
      progress: 'Actual source change', evidence: 'proof:one' });
    const renewalInput = { progress: input.progress, evidence: input.evidence };
    const renewalContext = { actor: A, expectedRevision: input.expectedRevision,
      assignmentId: input.assignmentId, assignmentGeneration: input.assignmentGeneration,
      expectedRenewalNumber: input.renewalNumber };
    let result = await session.call(tool('renew'), input);
    assert.equal(result.ok, true, JSON.stringify(result));
    let current = f.store.getTask(task.id);
    assert.equal(current.nextAction, task.nextAction);
    assert.equal(f.store.getRequest(input.requestId).digest,
      expectedDigest(f, 'renew', task.id, renewalInput, renewalContext));
    const firstExpiry = current.assignment.expiresAt;
    const beforeReplay = f.store.events({ limit: 1000 }).items;
    clock += 10000;
    result = await session.call(tool('renew'), input);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(result.replayed, true);
    assert.equal(f.store.getTask(task.id).assignment.expiresAt, firstExpiry);
    assert.deepEqual(f.store.events({ limit: 1000 }).items, beforeReplay);
    const changed = operand(current, { ...fence(current), renewalNumber: current.assignment.renewalNumber,
      progress: 'Actual test result', evidence: 'proof:two', next: '  Inspect the saved result  ' });
    const changedInput = { progress: changed.progress, evidence: changed.evidence, nextAction: changed.next };
    const changedContext = { actor: A, expectedRevision: changed.expectedRevision,
      assignmentId: changed.assignmentId, assignmentGeneration: changed.assignmentGeneration,
      expectedRenewalNumber: changed.renewalNumber };
    result = await session.call(tool('renew'), changed);
    assert.equal(result.ok, true, JSON.stringify(result));
    current = f.store.getTask(task.id);
    assert.equal(current.nextAction, changed.next);
    assert.equal(f.store.getRequest(changed.requestId).digest,
      expectedDigest(f, 'renew', task.id, changedInput, changedContext));
    const beforeRefusals = f.store.events({ limit: 1000 }).items;
    const stale = operand(current, { ...fence(current), assignmentGeneration: current.assignmentGeneration + 1,
      renewalNumber: current.assignment.renewalNumber, progress: 'Stale holder', evidence: 'proof:stale' });
    assert.equal((await session.call(tool('renew'), stale)).error.code, 'STALE_ASSIGNMENT');
    const foreign = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: B, env: {}, taskStore }), era);
    const wrongActor = operand(current, { ...fence(current), renewalNumber: current.assignment.renewalNumber,
      progress: 'Not my assignment', evidence: 'proof:foreign' });
    assert.equal((await foreign.call(tool('renew'), wrongActor)).error.code, 'STALE_ASSIGNMENT');
    clock = Date.parse(current.assignment.expiresAt) + 1;
    const expired = operand(current, { ...fence(current), renewalNumber: current.assignment.renewalNumber,
      progress: 'Expired assignment', evidence: 'proof:expired' });
    assert.equal((await session.call(tool('renew'), expired)).error.code, 'ASSIGNMENT_EXPIRED');
    for (const refused of [stale, wrongActor, expired]) assert.equal(f.store.getRequest(refused.requestId), null);
    assert.deepEqual(f.store.events({ limit: 1000 }).items, beforeRefusals);
  });

test('existing CLI comment and renew still infer omitted fences and retain historical receipts', { timeout: 15000 }, async t => {
  const f = fixture(t), task = f.create();
  const note = { taskId: task.id, requestId: randomUUID(), text: 'CLI note without an explicit revision' };
  let result = await cli(f, 'comment', note);
  assert.equal(result.exitCode, 0, JSON.stringify(result));
  assert.equal(f.store.getRequest(note.requestId).digest,
    expectedDigest(f, 'comment', task.id, { text: note.text, kind: 'note' }, { actor: A, expectedRevision: task.revision }));
  const question = { taskId: task.id, requestId: randomUUID(), text: 'CLI question', kind: 'question' };
  result = await cli(f, 'comment', question);
  assert.equal(result.exitCode, 0, JSON.stringify(result));
  assert.equal(f.store.getTask(task.id).comments[1].resolved, false);
  const assigned = f.claim(f.create());
  // Only a CLI-generated request ID proves this is the first dispatch.
  // Keep the original renewal number and observed fences for digest checks and replay.
  const renewal = { taskId: assigned.id, renewalNumber: assigned.assignment.renewalNumber,
    progress: 'CLI progress', evidence: 'proof:cli', next: 'Preserve this next action' };
  const renewalInput = { progress: renewal.progress, evidence: renewal.evidence, nextAction: renewal.next };
  const renewalContext = { actor: A, expectedRevision: assigned.revision, ...fence(assigned),
    expectedRenewalNumber: renewal.renewalNumber };
  result = await cli(f, 'renew', renewal);
  assert.equal(result.exitCode, 0, JSON.stringify(result));
  assert.equal(typeof result.requestId, 'string');
  renewal.requestId = result.requestId;
  const retained = f.store.getRequest(renewal.requestId);
  assert.equal(retained.digest, expectedDigest(f, 'renew', assigned.id, renewalInput, renewalContext));
  assert.notEqual(retained.digest,
    expectedDigest(f, 'renew', assigned.id, renewalInput, { ...renewalContext, assignmentId: null }));
  assert.notEqual(retained.digest, expectedDigest(f, 'renew', assigned.id, renewalInput,
    { ...renewalContext, assignmentGeneration: assigned.assignmentGeneration + 1 }));
  assert.equal(f.store.getTask(assigned.id).nextAction, renewal.next);
  const observed = f.store.getTask(assigned.id);
  f.store.commentTask(assigned.id, { text: 'Later task revision', kind: 'note' }, context(A, observed));
  const before = f.store.events({ limit: 1000 }).items;
  for (const [operation, input] of [['comment', note], ['renew', renewal]]) {
    const replay = await cli(f, operation, input);
    assert.equal(replay.exitCode, 0, JSON.stringify(replay));
    assert.equal(replay.replayed, true);
    assert.equal(replay.eventSeq, f.store.getRequest(input.requestId).result.eventSeq);
  }
  assert.equal(f.store.getTask(assigned.id).assignment.expiresAt, observed.assignment.expiresAt);
  assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
});

test('read-only MCP exposes neither comment nor renew and cannot change their SQLite task', { timeout: 15000 }, async t => {
  const f = fixture(t), task = f.claim(f.create());
  const session = await connect(f, createReadOnlyServer({ projectPath: f.root, env: {} }));
  const before = f.store.events({ limit: 1000 }).items;
  for (const [operation, fields] of [
    ['comment', { text: 'No comment through read-only mode' }],
    ['renew', { ...fence(task), renewalNumber: task.assignment.renewalNumber,
      progress: 'No renewal', evidence: 'proof:readonly' }],
  ]) {
    const input = operand(task, fields);
    const result = await session.call(tool(operation), input);
    assert.equal(result.error.code, 'MCP_TOOL_NOT_FOUND');
    assert.equal(f.store.getRequest(input.requestId), null);
  }
  assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
});

function questionTask(f) {
  let task = f.claim(f.create(), B);
  f.store.commentTask(task.id, { kind: 'question', text: 'Which retained artifact meets the criterion?' },
    context(B, task));
  task = f.store.getTask(task.id);
  return { task, questionId: task.comments.at(-1).id };
}

for (const era of ['legacy', 'modern']) test('MCP question-read records only the bound actor and replays across CLI without renewing: ' + era,
  { timeout: 15000 }, async t => {
    const f = fixture(t), { task, questionId } = questionTask(f);
    const launchActor = { ...A };
    const server = createCallerBoundServer({ projectPath: f.root, actor: launchActor,
      env: { NOMERA_SHIFT_SESSION_ID: B.sessionUuid, NOMERA_SHIFT_AGENT: B.name } });
    launchActor.sessionUuid = B.sessionUuid;
    launchActor.name = B.name;
    const session = await connect(f, server, era);
    const input = operand(task, { questionId });
    const originalContext = { actor: A, expectedRevision: input.expectedRevision };
    const originalDigest = expectedDigest(f, 'question_read', task.id, { questionId }, originalContext);
    const first = await session.call(tool('question-read'), input);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.replayed, false);
    let current = f.store.getTask(task.id);
    assert.equal(current.revision, task.revision + 1);
    assert.deepEqual(current.assignment, task.assignment);
    assert.equal(current.comments[0].resolved, false);
    assert.deepEqual(current.comments[0].readBy.map(value => value.sessionUuid), [A.sessionUuid]);
    const receipt = f.store.getRequest(input.requestId);
    assert.equal(receipt.digest, originalDigest);
    assert.notEqual(receipt.digest,
      expectedDigest(f, 'question_read', task.id, { questionId }, { ...originalContext, actor: B }));
    assert.notEqual(receipt.digest, expectedDigest(f, 'question_read', task.id, { questionId },
      { ...originalContext, assignmentGeneration: task.assignmentGeneration }));
    f.store.markQuestionRead(task.id, questionId, context(B, current));
    current = f.store.getTask(task.id);
    const before = f.store.events({ limit: 1000 }).items;
    for (const replay of [
      await session.call(tool('question-read'), input),
      await cli(f, 'question-read', { taskId: task.id, questionId, requestId: input.requestId }),
    ]) {
      assert.equal(replay.ok, true, JSON.stringify(replay));
      assert.equal(replay.replayed, true);
      assert.equal(replay.eventSeq, receipt.result.eventSeq);
      assert.equal(replay.revision, task.revision + 1);
    }
    const changed = await session.call(tool('question-read'), { ...input, questionId: 'another-question' });
    assert.equal(changed.error.code, 'REQUEST_ID_CONFLICT');
    const stale = { ...input, requestId: randomUUID() };
    assert.equal((await session.call(tool('question-read'), stale)).error.code, 'REVISION_CONFLICT');
    const missing = operand(current, { questionId: 'absent-question' });
    assert.equal((await session.call(tool('question-read'), missing)).error.code, 'QUESTION_NOT_FOUND');
    for (const refused of [stale, missing]) assert.equal(f.store.getRequest(refused.requestId), null);
    assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
    assert.deepEqual(f.store.getTask(task.id).comments[0].readBy.map(value => value.sessionUuid), [A.sessionUuid, B.sessionUuid]);
    assert.deepEqual(f.store.getTask(task.id).assignment, task.assignment);
  });

for (const era of ['legacy', 'modern']) test('MCP question-resolve preserves answer identity, exact text and historical CLI replay: ' + era,
  { timeout: 15000 }, async t => {
    const f = fixture(t), { task, questionId } = questionTask(f);
    const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A,
      env: { NOMERA_SHIFT_SESSION_ID: B.sessionUuid, NOMERA_SHIFT_AGENT: B.name } }), era);
    const input = operand(task, { questionId, text: '  Verified answer 😀\nUse the retained artifact.  ' });
    const originalInput = { resolution: input.text, questionId };
    const originalContext = { actor: A, expectedRevision: input.expectedRevision };
    const originalDigest = expectedDigest(f, 'question_resolve', task.id, originalInput, originalContext);
    const first = await session.call(tool('question-resolve'), input);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.replayed, false);
    const current = f.store.getTask(task.id), question = current.comments[0];
    assert.equal(question.resolved, true);
    assert.equal(question.resolution.text, input.text);
    assert.deepEqual(question.resolution.by, { ...A, role: null });
    assert.deepEqual(question.readBy, [], 'resolving does not invent a read acknowledgement');
    assert.deepEqual(current.assignment, task.assignment);
    assert.equal(current.state, task.state);
    assert.equal(current.revision, task.revision + 1);
    const receipt = f.store.getRequest(input.requestId);
    assert.equal(receipt.digest, originalDigest);
    assert.notEqual(receipt.digest,
      expectedDigest(f, 'question_resolve', task.id, originalInput, { ...originalContext, actor: B }));
    const before = f.store.events({ limit: 1000 }).items;
    for (const replay of [
      await session.call(tool('question-resolve'), input),
      await cli(f, 'question-resolve', { taskId: task.id, questionId, requestId: input.requestId, text: input.text }),
    ]) {
      assert.equal(replay.ok, true, JSON.stringify(replay));
      assert.equal(replay.replayed, true);
      assert.equal(replay.eventSeq, receipt.result.eventSeq);
    }
    const changed = await session.call(tool('question-resolve'), { ...input, text: 'A different answer' });
    assert.equal(changed.error.code, 'REQUEST_ID_CONFLICT');
    const resolved = operand(current, { questionId, text: input.text });
    assert.equal((await session.call(tool('question-resolve'), resolved)).error.code, 'QUESTION_RESOLVED');
    const missing = operand(current, { questionId: 'absent-question', text: input.text });
    assert.equal((await session.call(tool('question-resolve'), missing)).error.code, 'QUESTION_NOT_FOUND');
    for (const refused of [resolved, missing]) assert.equal(f.store.getRequest(refused.requestId), null);
    assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
    assert.deepEqual(f.store.getTask(task.id).comments[0], question);
  });

test('question CLI retains four positionals, omitted revision, generated request ID and MCP receipt replay',
  { timeout: 15000 }, async t => {
    const f = fixture(t), { task, questionId } = questionTask(f);
    const first = await cli(f, 'question-read', { taskId: task.id, questionId });
    assert.equal(first.exitCode, 0, JSON.stringify(first));
    assert.equal(typeof first.requestId, 'string');
    const readReceipt = f.store.getRequest(first.requestId);
    assert.equal(readReceipt.digest,
      expectedDigest(f, 'question_read', task.id, { questionId }, { actor: A, expectedRevision: task.revision }));
    const input = { taskId: task.id, questionId, text: 'Answer from the ordinary CLI', requestId: randomUUID() };
    const resolveRevision = readReceipt.result.revision;
    const second = await cli(f, 'question-resolve', input);
    assert.equal(second.exitCode, 0, JSON.stringify(second));
    assert.equal(f.store.getRequest(input.requestId).digest,
      expectedDigest(f, 'question_resolve', task.id, { resolution: input.text, questionId },
        { actor: A, expectedRevision: resolveRevision }));
    const before = f.store.events({ limit: 1000 }).items;
    const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {} }));
    for (const [action, requestId, expectedRevision, fields] of [
      ['question-read', first.requestId, task.revision, {}],
      ['question-resolve', input.requestId, resolveRevision, { text: input.text }],
    ]) {
      const receipt = f.store.getRequest(requestId);
      const replay = await session.call(tool(action), { taskId: task.id, questionId, requestId,
        expectedRevision, ...fields });
      assert.equal(replay.ok, true, JSON.stringify(replay));
      assert.equal(replay.replayed, true);
      assert.equal(replay.eventSeq, receipt.result.eventSeq);
      const cliReplay = await cli(f, action, { taskId: task.id, questionId, requestId, ...fields });
      assert.equal(cliReplay.replayed, true, JSON.stringify(cliReplay));
      assert.equal(cliReplay.eventSeq, receipt.result.eventSeq);
    }
    assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
    assert.deepEqual(f.store.getTask(task.id).assignment, task.assignment);
  });

test('question tools refuse readonly, actor replacement and malformed operands before SQLite acquisition',
  { timeout: 15000 }, async t => {
    const f = fixture(t), { task, questionId } = questionTask(f);
    const readonly = await connect(f, createReadOnlyServer({ projectPath: f.root, env: {} }));
    let opened = 0;
    const caller = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {},
      taskStore(options) { opened += 1; return openStore(options); } }));
    const before = f.store.events({ limit: 1000 }).items;
    for (const action of ['question-read', 'question-resolve']) {
      const input = operand(task, { questionId, ...(action === 'question-resolve' ? { text: 'Answer' } : {}) });
      assert.equal((await readonly.call(tool(action), input)).error.code, 'MCP_TOOL_NOT_FOUND');
      const { expectedRevision: _revision, ...missingRevision } = input;
      for (const invalid of [{ ...input, actor: B }, { ...input, project: f.root },
        { ...input, env: { NOMERA_SHIFT_SESSION_ID: B.sessionUuid } }, { ...input, questionId: '' },
        { ...input, questionId: null }, missingRevision,
        action === 'question-resolve' ? { ...input, text: ' \n ' } : { ...input, text: 'Not an accepted field' },
        action === 'question-resolve' ? { ...input, text: 'x'.repeat(65536) } : { ...input, questionId: 'q'.repeat(201) }]) {
        const result = await caller.call(tool(action), invalid);
        assert.equal(result.ok, false, JSON.stringify(result));
      }
      assert.equal(f.store.getRequest(input.requestId), null);
    }
    assert.equal(opened, 0);
    assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
  });

for (const action of ['question-read', 'question-resolve']) test(action + ' retains one actual SQLite effect and receipt across close failure',
  { timeout: 15000 }, async t => {
    const f = fixture(t), { task, questionId } = questionTask(f);
    const input = operand(task, { questionId, ...(action === 'question-resolve' ? { text: 'Retained answer' } : {}) });
    const method = action === 'question-read' ? 'markQuestionRead' : 'resolveQuestion';
    let calls = 0, closed = 0;
    const before = f.store.events({ taskId: task.id, limit: 1000 }).items;
    const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {},
      taskStore(options) {
        const store = openStore(options);
        return new Proxy(store, { get(target, key) {
          if (key === method) return (...args) => { calls += 1; return target[method](...args); };
          if (key === 'close') return () => { closed += 1; target.close(); throw new Error('Private close fault'); };
          return target[key];
        } });
      },
    }));
    for (const replayed of [false, true]) {
      const result = await session.call(tool(action), input);
      assert.equal(result.ok, false);
      assert.equal(result.committed, true);
      assert.equal(result.replayed, replayed);
      assert.equal(result.error.code, 'STORE_CLOSE_FAILED');
      assert.equal(result.requestId, input.requestId);
      assert.equal(result.taskId, task.id);
      assert.equal(result.eventSeq, f.store.getRequest(input.requestId).result.eventSeq);
      assert.equal(JSON.stringify(result).includes('Private close fault'), false);
    }
    assert.deepEqual([calls, closed], [2, 2]);
    assert.equal(f.store.getTask(task.id).revision, task.revision + 1);
    assert.equal(f.store.events({ taskId: task.id, limit: 1000 }).items.length, before.length + 1);
    assert.deepEqual(f.store.getTask(task.id).assignment, task.assignment);
  });

for (const era of ['legacy', 'modern']) test('MCP comment replays a native omitted-kind receipt before a later task revision: ' + era,
  { timeout: 15000 }, async t => {
    const f = fixture(t), task = f.claim(f.create());
    const originalInput = { text: '  Native note without an explicit kind  ' };
    const originalContext = context(A, task);
    const originalDigest = expectedDigest(f, 'comment', task.id, originalInput, originalContext);
    const native = f.store.commentTask(task.id, originalInput, originalContext);
    const nativeTask = f.store.getTask(task.id);
    assert.equal(nativeTask.comments[0].kind, 'note');
    const receipt = f.store.getRequest(originalContext.requestId);
    assert.equal(receipt.digest, originalDigest);
    assert.notEqual(receipt.digest,
      expectedDigest(f, 'comment', task.id, { ...originalInput, kind: 'note' }, originalContext));
    assert.notEqual(receipt.digest, expectedDigest(f, 'comment', task.id, originalInput,
      { ...originalContext, expectedRevision: task.revision + 1 }));
    assert.notEqual(receipt.digest,
      expectedDigest(f, 'comment', task.id, originalInput, { ...originalContext, assignmentId: null }));
    assert.notEqual(receipt.digest, expectedDigest(f, 'comment', task.id, originalInput,
      { ...originalContext, assignmentGeneration: task.assignmentGeneration + 1 }));

    f.store.commentTask(task.id,
      { text: 'A later real Store revision', kind: 'note' }, context(A, nativeTask));
    const later = f.store.getTask(task.id);
    assert.ok(later.revision > native.revision);
    const beforeEvents = f.store.events({ taskId: task.id, limit: 1000 }).items;
    const session = await connect(f, createCallerBoundServer({
      projectPath: f.root, actor: A, env: {},
    }), era);
    const replay = await session.call(tool('comment'), {
      taskId: task.id, requestId: originalContext.requestId,
      expectedRevision: originalContext.expectedRevision,
      assignmentId: originalContext.assignmentId,
      assignmentGeneration: originalContext.assignmentGeneration,
      text: originalInput.text,
    });
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.committed, true);
    assert.equal(replay.replayed, true);
    assert.equal(replay.requestId, originalContext.requestId);
    assert.equal(replay.taskId, task.id);
    assert.equal(replay.revision, native.revision);
    assert.equal(replay.eventSeq, native.eventSeq);
    assert.deepEqual(f.store.getRequest(originalContext.requestId), receipt,
      'Replay retains the complete native receipt and its omitted input field');
    assert.deepEqual(f.store.getTask(task.id), later,
      'A historical replay does not replace the current task with its old result');
    assert.deepEqual(f.store.events({ taskId: task.id, limit: 1000 }).items, beforeEvents,
      'The MCP replay produces no additional event');
  });

for (const era of ['legacy', 'modern']) test('MCP imported comment replays preserve known and opaque kind coverage: ' + era,
  { timeout: 15000 }, async t => {
    const f = fixture(t), retained = [];
    for (const label of ['missing', 'unknown', 'mixed-missing', 'mixed-unknown',
      'readby-missing', 'readby-null', 'readby-mixed-missing', 'readby-mixed-null',
      'readby-missing-identity', 'readby-invalid-identity', 'readby-mixed-opaque', 'notes', 'questions']) {
      const task = f.claim(f.create('imported-kind-' + label));
      const input = { text: 'Keep the original native note.' }, originalContext = context(A, task);
      const originalDigest = expectedDigest(f, 'comment', task.id, input, originalContext);
      const native = f.store.commentTask(task.id, input, originalContext);
      const nativeTask = f.store.getTask(task.id);
      retained.push({ label, input, originalContext, originalDigest, native, nativeTask });
    }
    const source = createSqliteClient({
      dbPath: f.settings.dbPath, projectId: f.settings.projectId, readOnly: true,
    });
    let data;
    try { data = source.call('export'); } finally { source.close(); }
    for (const entry of retained) {
      const { label, originalContext, native, nativeTask } = entry;
      const note = structuredClone(nativeTask.comments[0]);
      const opaque = { id: 'opaque', text: 'Retained legacy row.', extension: { exact: ['Ω', null] } };
      const question = { id: 'q-read', kind: 'question', text: 'Already read?', resolved: false,
        readBy: [{ sessionUuid: A.sessionUuid, at: nativeTask.updatedAt }] };
      const unread = { ...structuredClone(question), id: 'q-unread', text: 'Still unread?', readBy: [] };
      const missingReadBy = { ...structuredClone(question), id: 'q-missing-readby' };
      delete missingReadBy.readBy;
      const nullReadBy = { ...structuredClone(question), id: 'q-null-readby', readBy: null };
      const histories = {
        missing: [opaque, note],
        unknown: [{ ...opaque, kind: 'legacy-opaque' }, note],
        'mixed-missing': [question, opaque, note],
        'mixed-unknown': [unread, { ...opaque, kind: 'legacy-opaque' }, note],
        'readby-missing': [missingReadBy, note],
        'readby-null': [nullReadBy, note],
        'readby-mixed-missing': [question, missingReadBy, note],
        'readby-mixed-null': [question, nullReadBy, note],
        'readby-missing-identity': [{ ...question, readBy: [{}] }, note],
        'readby-invalid-identity': [{ ...question, readBy: [{ sessionUuid: 'legacy-reader' }] }, note],
        'readby-mixed-opaque': [{ ...question, readBy: [...question.readBy, { retained: 'unknown reader' }] }, unread, note],
        notes: [note],
        questions: [question, unread, { ...missingReadBy, id: 'q-resolved', resolved: true },
          { ...nullReadBy, id: 'q-resolved-null', resolved: true }, note],
      };
      // Portable legacy snapshots may retain opaque prior rows. Keep the actual
      // native note, original request and receipt, then use supported import.
      // Neither a live authority nor the presentation code is patched here.
      const row = data.tasks.find(item => item.task.id === native.target.id);
      const receipt = data.receipts.find(item => item.requestId === originalContext.requestId);
      row.task.comments = structuredClone(histories[label]);
      assert.deepEqual(receipt, native, 'Imported history does not replace the historical short receipt.');
      assert.notEqual(receipt.digest,
        expectedDigest(f, 'comment', native.target.id, { ...entry.input, kind: 'note' }, originalContext));
      assert.equal(receipt.digest, entry.originalDigest);
      entry.originalTask = structuredClone(row.task);
      entry.originalReceipt = structuredClone(receipt);
    }
    const targetRoot = path.join(f.root, 'imported');
    fs.mkdirSync(targetRoot);
    const profile = initializeProject(targetRoot, { id: f.settings.projectId });
    const options = { dbPath: profile.dbPath, projectId: profile.projectId };
    const target = createSqliteClient(options);
    try {
      target.call('init');
      assert.deepEqual(target.call('import', { data }), { projectId: profile.projectId, imported: true });
      assert.deepEqual(target.call('export'), data);
    } finally { target.close(); }
    const exported = () => {
      const reader = createSqliteClient({ ...options, readOnly: true });
      try { return reader.call('export'); } finally { reader.close(); }
    };
    const before = exported(), profileBytes = fs.readFileSync(profile.profileFile);
    const session = await connect(f, createCallerBoundServer({
      projectPath: profile.root, actor: A, env: {},
    }), era);
    for (const { label, input, originalContext, native, originalTask, originalReceipt } of retained) {
      const replay = await session.call(tool('comment'), {
        taskId: native.target.id, requestId: originalContext.requestId,
        expectedRevision: originalContext.expectedRevision,
        assignmentId: originalContext.assignmentId,
        assignmentGeneration: originalContext.assignmentGeneration,
        text: input.text,
      });
      assert.equal(replay.ok, true, JSON.stringify(replay));
      assert.equal(replay.committed, true);
      assert.equal(replay.replayed, true);
      assert.equal(replay.requestId, originalContext.requestId);
      assert.equal(replay.eventSeq, native.eventSeq);
      assert.equal(replay.taskId, native.target.id);
      assert.equal(replay.revision, native.revision);
      const after = exported();
      assert.deepEqual(after, before, 'MCP replay preserves the complete imported export: ' + label);
      assert.deepEqual(after.events, before.events, 'MCP replay adds no event: ' + label);
      assert.deepEqual(after.receipts.find(item => item.requestId === originalContext.requestId), originalReceipt);
      assert.equal(JSON.stringify(after.tasks.find(item => item.task.id === native.target.id).task),
        JSON.stringify(originalTask), 'Retained task rows and property order stay exact: ' + label);
      assert.deepEqual(fs.readFileSync(profile.profileFile), profileBytes);
      // The replay contains original receipt facts; observe current coverage through the public reader.
      const observed = await cli({ root: profile.root }, 'show', { taskId: native.target.id }, A);
      assert.equal(observed.exitCode, 0, JSON.stringify(observed));
      assert.equal(observed.ok, true, JSON.stringify(observed));
      assert.equal(JSON.stringify(exported()), JSON.stringify(before),
        'Public task show preserves the complete imported export and property order: ' + label);
      assert.deepEqual(fs.readFileSync(profile.profileFile), profileBytes);
      const questions = observed.task.unresolvedQuestions;
      if (label === 'notes') {
        assert.deepEqual(questions, { coverage: 'complete', count: 0, readCount: 0, items: [], omitted: 0 });
      } else if (label === 'questions') {
        assert.equal(questions.coverage, 'complete');
        assert.equal(questions.count, 2);
        assert.equal(questions.readCount, 1);
        assert.equal(questions.omitted, 0);
        assert.deepEqual(questions.items.map(({ id, read }) => ({ id, read })),
          [{ id: 'q-read', read: true }, { id: 'q-unread', read: false }]);
      } else {
        assert.deepEqual(questions, { count: null, readCount: null, items: null, omitted: null, coverage: 'unknown' }, label);
      }
    }
  });


for (const channel of ['CLI', 'legacy', 'modern']) {
  test('exhausted renewal preserves real SQLite history: ' + channel,
    { timeout: 15000 }, async t => {
      const f = fixture(t), original = f.claim(f.create());
      const source = createSqliteClient({
        dbPath: f.settings.dbPath, projectId: f.settings.projectId, readOnly: true,
      });
      let data;
      try { data = source.call('export'); } finally { source.close(); }
      data.tasks.find(row => row.task.id === original.id).task.assignment.renewalNumber = Number.MAX_SAFE_INTEGER;

      // Seed a separate owned authority through the ordinary native importer.
      const root = path.join(f.root, 'renewal-boundary');
      fs.mkdirSync(root);
      const profile = initializeProject(root, { id: f.settings.projectId });
      const options = { dbPath: profile.dbPath, projectId: profile.projectId };
      const target = createSqliteClient(options);
      try {
        target.call('init');
        assert.deepEqual(target.call('import', { data }), { projectId: profile.projectId, imported: true });
        assert.deepEqual(target.call('export'), data);
      } finally { target.close(); }
      const store = f.open(taskStoreOptions(profile));
      const task = store.getTask(original.id);
      assert.equal(task.assignment.renewalNumber, Number.MAX_SAFE_INTEGER);
      const exported = () => {
        const reader = createSqliteClient({ ...options, readOnly: true });
        try { return reader.call('export'); } finally { reader.close(); }
      };
      const input = operand(task, { ...fence(task), renewalNumber: Number.MAX_SAFE_INTEGER,
        progress: 'Inspect the retained renewal boundary.', evidence: 'fixture:counter-refusal',
      });
      const before = exported();
      const session = channel === 'CLI' ? null : await connect(f,
        createCallerBoundServer({ projectPath: root, actor: A, env: {} }), channel);
      const result = channel === 'CLI' ? await cli({ root }, 'renew', input)
        : await session.call(tool('renew'), input);
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.error.code, 'RENEWAL_NUMBER_EXHAUSTED', JSON.stringify(result));
      assert.deepEqual(exported(), before, 'A rejected renewal changes no task, event, counter or receipt.');
      assert.equal(store.getRequest(input.requestId), null);
      assert.equal(result.dispatched, true);
      assert.equal(result.effect, 'absent', JSON.stringify(result));
      assert.equal(result.requestId, input.requestId);
      assert.notEqual(result.committed, true);
      if (channel === 'CLI') assert.equal(result.exitCode, 1);
      else assert.equal(result.taskId, input.taskId);
    });

  for (const [label, failure] of [
    ['renamed Error', () => Object.assign(new Error('Late untyped renewal failure'), {
      name: 'StoreError', code: 'RENEWAL_NUMBER_EXHAUSTED',
    })],
    ['ShiftError', () => new ShiftError('RENEWAL_NUMBER_EXHAUSTED', 'Late caller failure')],
    ['indeterminate StoreError', () => new StoreError('RENEWAL_NUMBER_EXHAUSTED', 'Unconfirmed original result', {
      indeterminate: true, effect: 'unknown',
    })],
    ['known result then close', () => new StoreError('RENEWAL_NUMBER_EXHAUSTED', 'Late close failure')],
  ]) test('renewal outcome survives ' + label + ': ' + channel,
    { timeout: 15000 }, async t => {
      const f = fixture(t), task = f.claim(f.create()), closeOnly = label === 'known result then close';
      const input = operand(task, { ...fence(task), renewalNumber: task.assignment.renewalNumber,
        progress: 'One real renewal before a later failure.', evidence: 'fixture:late-renewal-failure',
      });
      let opened = 0, closed = 0, calls = 0;
      const taskStore = options => {
        opened += 1;
        const store = openStore(options);
        return new Proxy(store, { get(target, key) {
          if (key === 'renewTask') return (...args) => {
            calls += 1;
            const outcome = target.renewTask(...args);
            if (!closeOnly) throw failure();
            return outcome;
          };
          if (key === 'close') return () => {
            closed += 1;
            target.close();
            if (closeOnly) throw failure();
          };
          return target[key];
        } });
      };
      const session = channel === 'CLI' ? null : await connect(f,
        createCallerBoundServer({ projectPath: f.root, actor: A, env: {}, taskStore }), channel);
      const result = channel === 'CLI' ? await cli(f, 'renew', input, A, { openStore: taskStore })
        : await session.call(tool('renew'), input);
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.requestId, input.requestId);
      assert.deepEqual([opened, closed, calls], [1, 1, 1]);
      const retained = f.store.getRequest(input.requestId);
      assert.ok(retained, 'The actual SQLite renewal committed before the injected failure.');
      const current = f.store.getTask(task.id);
      assert.equal(current.assignment.renewalNumber, task.assignment.renewalNumber + 1);
      assert.equal(current.assignment.id, task.assignment.id);
      assert.equal(current.assignmentGeneration, task.assignmentGeneration);
      if (closeOnly) {
        assert.equal(result.committed, true, JSON.stringify(result));
        assert.equal(result.error.code, 'STORE_CLOSE_FAILED');
        assert.equal(result.taskId, task.id);
        assert.equal(result.eventSeq, retained.result.eventSeq);
        assert.notEqual(result.effect, 'absent');
      } else {
        assert.equal(result.dispatched, true);
        assert.equal(result.effect, 'unknown', JSON.stringify(result));
        assert.notEqual(result.committed, true);
      }
      if (channel === 'CLI') assert.equal(result.exitCode, 1);
    });
}


for (const channel of ['CLI', 'legacy', 'modern']) {
  test('assignment-generation exhaustion preserves real SQLite history: ' + channel,
    { timeout: 15000 }, async t => {
      const f = fixture(t), original = f.claim(f.create());
      const source = createSqliteClient({
        dbPath: f.settings.dbPath, projectId: f.settings.projectId, readOnly: true,
      });
      let data;
      try { data = source.call('export'); } finally { source.close(); }
      const healthy = structuredClone(data);
      const retained = data.tasks.find(row => row.task.id === original.id).task;
      retained.assignmentGeneration = Number.MAX_SAFE_INTEGER;
      retained.assignment.generation = Number.MAX_SAFE_INTEGER;

      // Import the healthy history into a separate owned authority through the
      // ordinary native importer. Import refuses an assigned task at the
      // generation maximum, but a store written before
      // that rule can hold one, so the maximum is seeded into the imported row;
      // the failed release must preserve that history.
      const root = path.join(f.root, 'generation-boundary');
      fs.mkdirSync(root);
      const profile = initializeProject(root, { id: f.settings.projectId });
      const options = { dbPath: profile.dbPath, projectId: profile.projectId };
      const target = createSqliteClient(options);
      try {
        target.call('init');
        assert.deepEqual(target.call('import', { data: healthy }), { projectId: profile.projectId, imported: true });
        assert.deepEqual(target.call('export'), healthy);
      } finally { target.close(); }
      const db = new DatabaseSync(profile.dbPath);
      try {
        const key = encodeSqlString(original.id);
        const stored = JSON.parse(db.prepare('SELECT json FROM tasks WHERE id=?').get(key).json);
        stored.assignmentGeneration = Number.MAX_SAFE_INTEGER;
        stored.assignment.generation = Number.MAX_SAFE_INTEGER;
        db.prepare('UPDATE tasks SET json=? WHERE id=?').run(JSON.stringify(stored), key);
      } finally { db.close(); }
      {
        const reader = createSqliteClient({ ...options, readOnly: true });
        try { assert.deepEqual(reader.call('export'), data); } finally { reader.close(); }
      }
      const store = f.open(taskStoreOptions(profile)), task = store.getTask(original.id);
      assert.equal(task.assignmentGeneration, Number.MAX_SAFE_INTEGER);
      assert.equal(task.assignment.generation, Number.MAX_SAFE_INTEGER);
      const exported = () => {
        const reader = createSqliteClient({ ...options, readOnly: true });
        try { return reader.call('export'); } finally { reader.close(); }
      };
      const input = operand(task, { ...fence(task),
        reason: 'Release at the retained generation boundary.', next: 'Preserve the refused assignment.',
      });
      const before = exported();
      const session = channel === 'CLI' ? null : await connect(f,
        createCallerBoundServer({ projectPath: root, actor: A, env: {} }), channel);
      const result = channel === 'CLI' ? await cli({ root }, 'release', input)
        : await session.call(tool('release'), input);
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.error.code, 'ASSIGNMENT_GENERATION_EXHAUSTED', JSON.stringify(result));
      assert.deepEqual(exported(), before, 'The refused release changes no task, event, counter or receipt.');
      assert.equal(store.getRequest(input.requestId), null);
      assert.equal(result.dispatched, true);
      assert.equal(result.effect, 'absent', JSON.stringify(result));
      assert.equal(result.requestId, input.requestId);
      assert.notEqual(result.committed, true);
      if (channel === 'CLI') assert.equal(result.exitCode, 1);
      else assert.equal(result.taskId, input.taskId);
    });
}


for (const channel of ['CLI', 'legacy', 'modern']) {
  for (const [label, failure] of [
    ['renamed Error', () => Object.assign(new Error('Late untyped release failure'), {
      name: 'StoreError', code: 'ASSIGNMENT_GENERATION_EXHAUSTED',
    })],
    ['ShiftError', () => new ShiftError('ASSIGNMENT_GENERATION_EXHAUSTED', 'Late caller failure')],
    ['indeterminate StoreError', () => new StoreError('ASSIGNMENT_GENERATION_EXHAUSTED', 'Unconfirmed original result', {
      indeterminate: true, effect: 'unknown',
    })],
    ['known result then close', () => new StoreError('ASSIGNMENT_GENERATION_EXHAUSTED', 'Late close failure')],
  ]) test('assignment release outcome survives ' + label + ': ' + channel,
    { timeout: 15000 }, async t => {
      const f = fixture(t), task = f.claim(f.create()), closeOnly = label === 'known result then close';
      const input = operand(task, { ...fence(task),
        reason: 'One actual release before a later failure.', next: 'Keep the original release result.',
      });
      let opened = 0, closed = 0, calls = 0;
      const taskStore = options => {
        opened += 1;
        const store = openStore(options);
        return new Proxy(store, { get(target, key) {
          if (key === 'releaseTask') return (...args) => {
            calls += 1;
            const outcome = target.releaseTask(...args);
            if (!closeOnly) throw failure();
            return outcome;
          };
          if (key === 'close') return () => {
            closed += 1;
            target.close();
            if (closeOnly) throw failure();
          };
          return target[key];
        } });
      };
      const session = channel === 'CLI' ? null : await connect(f,
        createCallerBoundServer({ projectPath: f.root, actor: A, env: {}, taskStore }), channel);
      const result = channel === 'CLI' ? await cli(f, 'release', input, A, { openStore: taskStore })
        : await session.call(tool('release'), input);
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.requestId, input.requestId);
      assert.deepEqual([opened, closed, calls], [1, 1, 1]);
      const retained = f.store.getRequest(input.requestId);
      assert.ok(retained, 'The actual SQLite release committed before the injected failure.');
      const current = f.store.getTask(task.id);
      assert.equal(current.assignment, null);
      assert.equal(current.assignmentGeneration, task.assignmentGeneration + 1);
      assert.equal(current.state, 'open');
      if (closeOnly) {
        assert.equal(result.committed, true, JSON.stringify(result));
        assert.equal(result.error.code, 'STORE_CLOSE_FAILED');
        assert.equal(result.taskId, task.id);
        assert.equal(result.eventSeq, retained.result.eventSeq);
        assert.notEqual(result.effect, 'absent');
      } else {
        assert.equal(result.dispatched, true);
        assert.equal(result.effect, 'unknown', JSON.stringify(result));
        assert.notEqual(result.committed, true);
      }
      if (channel === 'CLI') assert.equal(result.exitCode, 1);
    });
}

for (const generation of [0, Number.MAX_SAFE_INTEGER - 2, Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER]) {
  test('ownership always leaves room for release at generation ' + generation, { timeout: 30000 }, async t => {
    const f = fixture(t);
    const max = Number.MAX_SAFE_INTEGER;
    f.create('free');
    if (generation < max) {
      f.claim(f.create('held'));
      f.claim(f.create('redirect'));
      f.claim(f.create('expired'), A, true);
    }
    const source = createSqliteClient(f.settings);
    let data;
    try { data = source.call('export'); } finally { source.close(); }
    for (const { task } of data.tasks) {
      task.assignmentGeneration = generation;
      if (task.assignment) task.assignment.generation = generation;
    }
    const root = path.join(f.root, 'edge');
    fs.mkdirSync(root);
    const settings = taskStoreOptions(initializeProject(root, { id: f.settings.projectId }));
    const db = createSqliteClient(settings);
    // Close before the fixture removes its directory, including on Windows.
    f.cleanup.push(() => db.close());
    db.call('import', { data });
    const store = f.open(settings);
    const roundTrip = () => {
      const copy = createSqliteClient({ ...settings, dbPath: path.join(root, randomUUID() + '.sqlite') });
      try {
        const exported = db.call('export');
        assert.equal(copy.call('import', { data: exported }).imported, true);
        assert.deepEqual(copy.call('export'), exported);
      } finally { copy.close(); }
    };
    const check = (id, method, input, actor) => {
      const task = store.getTask(id), ctx = context(actor, task);
      const before = db.call('export');
      const write = () => store[method](id, input, ctx);
      if (generation >= max - 1) {
        assert.throws(write, { code: 'ASSIGNMENT_GENERATION_EXHAUSTED' });
        assert.deepEqual(db.call('export'), before);
        assert.equal(store.getRequest(ctx.requestId), null);
      } else {
        write();
        assert.equal(store.getTask(id).assignment.generation, generation + 1);
        roundTrip();
      }
    };
    check('free', 'claimTask', {}, A);
    if (generation < max) {
      check('held', 'transferTask', { to: B, reason: 'Pass' }, A);
      check('expired', 'takeoverTask', { reason: 'Expired', nextAction: 'Inspect' }, B);
      check('redirect', 'reassignTask', { to: B, reason: 'Assign' }, A);
    }
    if (generation >= max - 1) {
      assert.equal(store.nextTask({ actor: B, includeExpired: true }), null);
      for (const channel of ['CLI', 'legacy', 'modern']) {
        const task = store.getTask('free'), request = operand(task, fence(task));
        const before = db.call('export');
        const result = channel === 'CLI' ? await cli({ root }, 'claim', {
          taskId: task.id, requestId: request.requestId })
          : await (await connect(f, createCallerBoundServer({ projectPath: root, actor: A, env: {} }),
            channel)).call(tool('claim'), request);
        assert.equal(result.error?.code, 'ASSIGNMENT_GENERATION_EXHAUSTED', JSON.stringify(result));
        assert.deepEqual(db.call('export'), before);
        assert.equal(store.getRequest(request.requestId), null);
      }
    }
    for (const { task } of db.call('export').tasks) {
      if (!task.assignment || (task.id === 'expired' && generation === max - 1)) continue;
      store.releaseTask(task.id, { reason: 'End', nextAction: 'Inspect' }, context(task.assignment.holder, task));
      assert.equal(store.getTask(task.id).assignmentGeneration, task.assignmentGeneration + 1);
      roundTrip();
    }
  });
}
