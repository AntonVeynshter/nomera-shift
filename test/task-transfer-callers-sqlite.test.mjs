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
import { normalizeTaskOperationCLI, normalizeTaskOperationMCP } from '../src/task-operations.mjs';

const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Transfer sender' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: '  Recipient 😀  ' };
const C = { sessionUuid: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'Another recipient' };
const TOOL = 'shift_tasks_transfer';
const context = (actor, task) => ({ actor, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}) });

const renewContext = (actor, task, extra = {}) => ({
  ...context(actor, task), expectedRenewalNumber: task.assignment?.renewalNumber, ...extra,
});

const operand = (task, extra = {}) => ({ taskId: task.id, requestId: randomUUID(),
  expectedRevision: task.revision, assignmentId: task.assignment.id,
  assignmentGeneration: task.assignmentGeneration, to: B, reason: 'Continue the existing work', ...extra });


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

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-transfer-callers-')));
  const settings = taskStoreOptions(initializeProject(root, { id: 'transfer-callers' }));
  const store = openStore({ ...settings, initialize: true, authorize: () => true });
  const cleanup = [];
  t.after(async () => {
    try { for (const close of cleanup.reverse()) await close(); }
    finally { store.close(); fs.rmSync(root, { recursive: true, force: true }); }
  });
  const create = (extra = {}) => currentTask(store, store.createTask({
    id: randomUUID(), title: 'Transfer retained work', acceptance: 'Inspect the existing result', ...extra,
  }, context(A)));
  const claim = (task, expired = false) => {
    if (!expired) return currentTask(store, store.claimTask(task.id, {}, context(A, task)));
    const past = openStore({ ...settings, authorize: () => true, now: () => Date.now() - 86400000 });
    try { return currentTask(past, past.claimTask(task.id, {}, context(A, task))); } finally { past.close(); }
  };
  return { root, store, create, claim, cleanup };
}

async function cli(f, input, actor = A, { action = 'transfer', open } = {}) {
  const args = ['task', action, input.taskId, '--project', f.root,
    '--agent-id', actor.sessionUuid, '--agent', actor.name,
    '--to-agent-id', input.to.sessionUuid, '--to-agent', input.to.name, '--reason', input.reason];
  if (Object.hasOwn(input.to, 'role')) args.push('--to-role', input.to.role);
  for (const [field, flag] of Object.entries({
    requestId: 'request-id', expectedRevision: 'revision', assignmentId: 'assignment',
    assignmentGeneration: 'generation',
  })) if (Object.hasOwn(input, field)) args.push('--' + flag, String(input[field]));
  const result = await runCLI(args, { cwd: f.root, env: {}, openStore: open });
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  return { ...JSON.parse(result.output), exitCode: result.exitCode };
}

test('CLI handoff skips the caller snapshot only with complete fences', async t => {
  const f = fixture(t);
  const task = f.claim(f.create());
  const reads = [];
  const call = (input, action = 'transfer') => {
    reads.push(0);
    return cli(f, input, A, { action, open(options) {
      const store = openStore(options);
      const get = store.getTask.bind(store);
      store.getTask = (...args) => { reads[reads.length - 1]++; return get(...args); };
      return store;
    } });
  };
  const denied = operand(task);
  assert.equal((await call(denied, 'reassign')).error.code, 'NOT_AUTHORIZED');
  const stale = operand(task, { assignmentGeneration: task.assignmentGeneration + 1 });
  assert.equal((await call(stale)).error.code, 'STALE_ASSIGNMENT');
  for (const item of [denied, stale]) assert.equal(f.store.getRequest(item.requestId), null);
  assert.deepEqual(f.store.getTask(task.id), task);

  const input = operand(task);
  const result = await call(input);
  assert.equal(result.ok, true, JSON.stringify(result));
  const replay = await call(input);
  assert.equal(replay.replayed, true, JSON.stringify(replay));
  assert.equal(replay.eventSeq, result.eventSeq);
  assert.equal(f.store.getTask(task.id).assignment.holder.sessionUuid, B.sessionUuid);
  for (const field of ['expectedRevision', 'assignmentId', 'assignmentGeneration']) {
    const other = f.claim(f.create());
    const partial = operand(other);
    delete partial[field];
    const transferred = await call(partial);
    assert.equal(transferred.ok, true, JSON.stringify(transferred));
    assert.equal(f.store.getTask(other.id).assignment.holder.sessionUuid, B.sessionUuid);
  }
  t.diagnostic('Prereads [denied, stale, fresh, replay, missing revision/assignment/generation] ' + reads);
  assert.deepEqual(reads, [0, 0, 0, 0, 1, 1, 1]);
});

async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Transfer MCP fixture timed out')), 5000);
  })]); } finally { clearTimeout(timer); }
}
async function connect(f, server, era = 'legacy') {
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [];
  const send = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'transfer-callers-test', version: '1' }, {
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
  return {
    client,
    async call(input) {
      await bounded(client.callTool({ name: TOOL, arguments: input }));
      const frame = frames.findLast(value => value.result?.content);
      assert.ok(frame?.result?.content);
      assert.ok(Buffer.byteLength(JSON.stringify(frame) + '\n') <= 2048, JSON.stringify(frame));
      return JSON.parse(frame.result.content[0].text);
    },
  };
}

test('transfer normalization keeps the CLI recipient and omitted historical generation', () => {
  const input = { taskId: 'task-1', requestId: 'transfer-1', expectedRevision: 7,
    assignmentId: 'assignment-1', to: { ...B, sessionUuid: B.sessionUuid.toUpperCase(), role: 'integration' },
    reason: '  Exact handoff reason  ' };
  const expected = { operation: 'transfer', ...input, to: { ...input.to, sessionUuid: B.sessionUuid } };
  assert.deepEqual(normalizeTaskOperationMCP(TOOL, input), expected);
  assert.deepEqual(normalizeTaskOperationCLI({
    positional: ['task', 'transfer', input.taskId], flags: {
      'request-id': input.requestId, revision: '7', assignment: input.assignmentId,
      'to-agent-id': input.to.sessionUuid, 'to-agent': input.to.name,
      'to-role': input.to.role, reason: input.reason,
    },
  }), expected);
  assert.equal(Object.hasOwn(expected, 'assignmentGeneration'), false);
  assert.equal(input.to.sessionUuid, B.sessionUuid.toUpperCase(), 'normalization must not alter caller data');
});

for (const era of ['legacy', 'modern']) test('actual MCP and CLI transfer share receipts, generation and retained run: ' + era,
  { timeout: 15000 }, async t => {
    const f = fixture(t);
    let task = f.claim(f.create());
    task = currentTask(f.store, f.store.waitTask(task.id, { run: { runId: 'existing-run', attemptId: 'existing-attempt' },
      nextAction: 'Inspect this same run' }, context(A, task)));
    const actor = { ...A };
    const server = createCallerBoundServer({ projectPath: f.root, actor,
      env: { NOMERA_SHIFT_SESSION_ID: C.sessionUuid, NOMERA_SHIFT_AGENT: C.name } });
    actor.sessionUuid = C.sessionUuid;
    const session = await connect(f, server, era);
    let cursor, found;
    do {
      const page = await bounded(session.client.listTools(cursor === undefined ? {} : { cursor }));
      found ??= page.tools.find(tool => tool.name === TOOL);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    assert.ok(found, 'caller mode must discover the transfer tool');
    assert.equal(found.inputSchema.properties.to.additionalProperties, false);
    const input = operand(task, { to: { ...B, sessionUuid: B.sessionUuid.toUpperCase(), role: 'integration' } });
    const moved = await session.call(input);
    assert.equal(moved.ok, true, JSON.stringify(moved));
    assert.equal(moved.committed, true);
    assert.equal(moved.replayed, false);
    let current = f.store.getTask(task.id);
    assert.notEqual(current.assignment.id, task.assignment.id);
    assert.equal(current.assignmentGeneration, task.assignmentGeneration + 1);
    assert.deepEqual(current.assignment.holder, { ...B, role: 'integration' });
    assert.equal(current.state, task.state);
    assert.deepEqual(current.run, task.run);
    assert.deepEqual(current.runHistory, task.runHistory);
    const receipt = f.store.getRequest(input.requestId);
    assertRequestIdentity(receipt, {
      projectId: task.projectId, operation: 'transfer', targetId: task.id,
      actor: { ...A, role: null }, expectedRevision: input.expectedRevision,
      assignmentId: input.assignmentId, assignmentGeneration: input.assignmentGeneration,
      input: { to: { ...B, role: 'integration' }, reason: input.reason },
    });
    assert.equal(receipt.result.eventSeq, moved.eventSeq);
    current = currentTask(f.store, f.store.renewTask(task.id, { progress: 'Recipient inspected existing work',
      evidence: 'fixture:recipient-progress' }, renewContext(B, current)));
    const before = f.store.events({ limit: 1000 }).items;
    for (const replay of [await cli(f, input), await session.call(input)]) {
      assert.equal(replay.ok, true, JSON.stringify(replay));
      assert.equal(replay.replayed, true);
      assert.equal(replay.eventSeq, receipt.result.eventSeq);
    }
    const formerHolder = operand(current, { to: C });
    assert.equal((await session.call(formerHolder)).error.code, 'STALE_ASSIGNMENT');
    assert.equal(f.store.getRequest(formerHolder.requestId), null);
    assert.equal((await session.call({ ...input, to: C })).error.code, 'REQUEST_ID_CONFLICT');
    assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
    assert.deepEqual(f.store.getTask(task.id), current);

    const other = f.claim(f.create());
    const convenience = { taskId: other.id, requestId: randomUUID(), to: B, reason: 'CLI observed handoff' };
    const first = await cli(f, convenience);
    assert.equal(first.exitCode, 0, JSON.stringify(first));
    const retained = f.store.getRequest(convenience.requestId);
    // The fixture retained these operands before the call. Never recover old
    // intent from a newer task or expect a short receipt to contain its body.
    assertRequestIdentity(retained, {
      projectId: other.projectId, operation: 'transfer', targetId: other.id,
      actor: { ...A, role: null }, expectedRevision: other.revision,
      assignmentId: other.assignment.id, assignmentGeneration: other.assignmentGeneration,
      input: { to: { ...B }, reason: convenience.reason },
    });
    assert.deepEqual(f.store.getTask(other.id).assignment.holder, { ...B, role: null });
    const exact = { ...convenience, expectedRevision: other.revision,
      assignmentId: other.assignment.id, assignmentGeneration: other.assignmentGeneration };
    const replay = await session.call(exact);
    assert.equal(replay.replayed, true, JSON.stringify(replay));
    assert.equal(replay.eventSeq, first.eventSeq);
    assert.equal((await cli(f, convenience)).replayed, true);
  });

test('CLI transfer names invalid recipient fields without changing the live assignment', { timeout: 15000 }, async t => {
  const f = fixture(t), task = f.claim(f.create());
  const before = f.store.events({ limit: 1000 }).items;
  const cases = [
    ['invalid recipient UUID', ['--to-agent-id', 'not-a-uuid', '--to-agent', B.name],
      'input.to.sessionUuid', '--to-agent-id', /UUID/i],
    ['missing recipient name', ['--to-agent-id', B.sessionUuid],
      'input.to.name', '--to-agent', /required|missing/i],
    ['empty recipient name', ['--to-agent-id', B.sessionUuid, '--to-agent', ''],
      'input.to.name', '--to-agent', /required|nonblank|non-blank|empty/i],
    ['blank recipient name', ['--to-agent-id', B.sessionUuid, '--to-agent', ' \t '],
      'input.to.name', '--to-agent', /required|nonblank|non-blank|empty/i],
    ['overlong recipient name', ['--to-agent-id', B.sessionUuid, '--to-agent', 'x'.repeat(201)],
      'input.to.name', '--to-agent', /200|length|bound/i],
  ];
  for (const [label, recipient, field, flag, explanation] of cases) {
    const requestId = randomUUID();
    const args = ['task', 'transfer', task.id, '--project', f.root,
      '--agent-id', A.sessionUuid, '--agent', A.name, '--request-id', requestId,
      '--revision', String(task.revision), '--assignment', task.assignment.id,
      '--generation', String(task.assignmentGeneration), '--reason', 'Continue the existing work',
      ...recipient];
    const result = await runCLI(args, { cwd: f.root, env: {} });
    const diagnostic = label + ': ' + result.output;
    assert.equal(result.exitCode, 1, diagnostic);
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048, diagnostic);
    const reply = JSON.parse(result.output);
    assert.equal(reply.ok, false, diagnostic);
    assert.equal(reply.error.code, 'TASK_OPERATION_INPUT_INVALID', diagnostic);
    assert.equal(reply.error.details?.field, field, diagnostic);
    assert.equal(reply.error.details?.retrySafe, false, diagnostic);
    assert.equal(reply.error.details?.effect, 'absent', diagnostic);
    assert.ok(reply.error.message.startsWith(field + ':'), diagnostic);
    assert.ok(reply.error.message.includes(flag), diagnostic);
    assert.match(reply.error.message, explanation, diagnostic);
    assert.doesNotMatch(reply.error.message, /--agent-id|NOMERA_SHIFT_SESSION_ID/, diagnostic);
    assert.equal(f.store.getRequest(requestId), null, diagnostic);
    assert.deepEqual(f.store.getTask(task.id), task, diagnostic);
    assert.deepEqual(f.store.events({ limit: 1000 }).items, before, diagnostic);
  }
});

for (const caller of ['CLI', 'MCP']) test('transfer refuses stale revision, assignment, generation, foreign holder and expiry: ' + caller,
  { timeout: 15000 }, async t => {
    const f = fixture(t), task = f.claim(f.create()), expired = f.claim(f.create(), true);
    const session = caller === 'MCP'
      ? await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {} })) : null;
    const foreign = caller === 'MCP'
      ? await connect(f, createCallerBoundServer({ projectPath: f.root, actor: C, env: {} })) : null;
    const call = (input, actor = A) => caller === 'CLI' ? cli(f, input, actor)
      : (actor === A ? session : foreign).call(input);
    const before = f.store.events({ limit: 1000 }).items;
    const cases = [
      [operand(task, { expectedRevision: task.revision + 1 }), A, 'REVISION_CONFLICT'],
      [operand(task, { assignmentId: randomUUID() }), A, 'STALE_ASSIGNMENT'],
      [operand(task, { assignmentGeneration: task.assignmentGeneration + 1 }), A, 'STALE_ASSIGNMENT'],
      [operand(task), C, 'STALE_ASSIGNMENT'],
      [operand(expired), A, 'ASSIGNMENT_EXPIRED'],
    ];
    if (caller === 'MCP') {
      const missingGeneration = operand(task);
      delete missingGeneration.assignmentGeneration;
      cases.push([missingGeneration, A, 'INVALID_INPUT']);
    }
    for (const [input, actor, code] of cases) {
      const result = await call(input, actor);
      assert.equal(result.ok, false, JSON.stringify(result));
      assert.equal(result.error.code, code);
      assert.equal(f.store.getRequest(input.requestId), null);
    }
    assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
    assert.deepEqual(f.store.getTask(task.id), task);
  });

test('MCP transfer applies the existing recipient claim authorization hook', { timeout: 15000 }, async t => {
  const f = fixture(t), task = f.claim(f.create()), seen = [];
  const session = await connect(f, createCallerBoundServer({
    projectPath: f.root, actor: A, env: {},
    taskStore(options) {
      return openStore({ ...options, authorize(argument) {
        seen.push({ action: argument.action, actor: argument.actor });
        return argument.action === 'claim' && argument.actor.sessionUuid === B.sessionUuid
          ? false : options.authorize(argument);
      } });
    },
  }));
  const before = f.store.events({ limit: 1000 }).items, input = operand(task);
  const result = await session.call(input);
  assert.equal(result.error.code, 'NOT_AUTHORIZED');
  assert.ok(seen.some(value => value.action === 'claim' &&
    value.actor.sessionUuid === B.sessionUuid && value.actor.name === B.name));
  assert.equal(f.store.getRequest(input.requestId), null);
  assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
  assert.deepEqual(f.store.getTask(task.id), task);
});

test('both transfer callers enforce the recipient role capacity in the same Store', { timeout: 15000 }, async t => {
  const f = fixture(t);
  const file = path.join(f.root, '.nomera-shift', 'profile.json');
  const profile = JSON.parse(fs.readFileSync(file));
  profile.roles = [{ id: 'integration', criticality: 'critical', capacity: 1 }];
  fs.writeFileSync(file, JSON.stringify(profile) + '\n');
  const task = f.claim(f.create({ role: 'integration' }));
  f.claim(f.create({ role: 'integration' }));
  const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {} }));
  const before = f.store.events({ limit: 1000 }).items;
  for (const call of [input => cli(f, input), input => session.call(input)]) {
    const input = operand(task), result = await call(input);
    assert.equal(result.error.code, 'ROLE_BUSY', JSON.stringify(result));
    assert.equal(f.store.getRequest(input.requestId), null);
  }
  assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
  assert.deepEqual(f.store.getTask(task.id), task);
});

test('read-only mode and closed transfer inputs cannot create a recipient assignment', { timeout: 15000 }, async t => {
  const f = fixture(t), task = f.claim(f.create());
  const readonly = await connect(f, createReadOnlyServer({ projectPath: f.root, env: {} }));
  const caller = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {} }));
  const input = operand(task), before = f.store.events({ limit: 1000 }).items;
  const unavailable = await readonly.call(input);
  assert.equal(unavailable.error.code, 'MCP_TOOL_NOT_FOUND');
  assert.equal(Object.hasOwn(unavailable.error, 'field'), false);
  for (const [extra, field] of [
    [{ actor: C }, 'input'],
    [{ project: f.root }, 'input'],
    [{ env: { NOMERA_SHIFT_SESSION_ID: C.sessionUuid } }, 'input'],
    [{ to: 'not an object' }, 'input.to'],
    [{ to: null }, 'input.to'],
    [{ to: { ...B, extra: true } }, 'input.to'],
    [{ to: { sessionUuid: B.sessionUuid } }, 'input.to.name'],
    [{ to: { ...B, sessionUuid: 'not-a-uuid' } }, 'input.to.sessionUuid'],
    [{ to: { ...B, role: '' } }, 'input.to.role'],
    [{ to: { ...B, name: ' ' } }, 'input.to.name'],
    [{ assignmentId: null }, 'input.assignmentId'],
  ]) {
    const invalid = { ...input, requestId: randomUUID(), ...extra };
    const result = await caller.call(invalid);
    assert.equal(result.error.code, 'TASK_OPERATION_INPUT_INVALID', JSON.stringify(result));
    assert.equal(result.error.field, field, JSON.stringify(result));
    assert.equal(result.effect, 'absent');
    assert.equal(f.store.getRequest(invalid.requestId), null);
  }
  const missingFence = { taskId: task.id, requestId: randomUUID(),
    expectedRevision: task.revision, reason: 'Required assignment observation is absent' };
  const closed = await bounded(caller.client.callTool({
    name: 'shift_tasks_close_as_not_relevant', arguments: missingFence,
  }));
  const refusedClose = JSON.parse(closed.content[0].text);
  assert.equal(refusedClose.error.code, 'TASK_OPERATION_INPUT_INVALID');
  assert.equal(refusedClose.error.field, 'input.assignmentId');
  assert.equal(refusedClose.effect, 'absent');
  assert.equal(f.store.getRequest(missingFence.requestId), null);
  assert.equal(f.store.getRequest(input.requestId), null);
  assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
  assert.deepEqual(f.store.getTask(task.id), task);
});
