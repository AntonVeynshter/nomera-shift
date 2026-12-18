import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCallerBoundServer, createReadOnlyServer } from '../src/mcp-server.mjs';
import { initializeProject, initializeSourceProject, loadProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';
import { launchTask } from '../src/launch.mjs';
import { runCLI } from '../src/cli.mjs';
import { detailWriter, formatBounded } from '../src/format.mjs';
import { reserveRun, inspectRun } from '../src/lifecycle.mjs';
import { runIdFor } from '../src/lifecycle-internal.mjs';
import { ShiftError } from '../src/errors.mjs';
import { VERSION } from '../src/version.mjs';

const TOOL = 'shift_tasks_start';
const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Launch holder' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Later observer' };
const sha = value => createHash('sha256').update(value).digest('hex');
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n');
const ctx = (task, actor = A) => ({ actor, requestId: randomUUID(), ...(task ? {
  expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
  assignmentGeneration: task.assignmentGeneration,
} : {}) });

async function waitFor(probe, description, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  do {
    const value = await probe();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for ' + description);
}
function counter(root) {
  const directory = path.join(root, 'counter');
  if (!fs.existsSync(directory)) return { entries: [], exits: [] };
  const events = fs.readdirSync(directory).filter(name => name.endsWith('.jsonl')).flatMap(name => {
    const text = fs.readFileSync(path.join(directory, name), 'utf8');
    return text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map(JSON.parse);
  });
  return { entries: events.filter(e => e.event === 'entry'), exits: events.filter(e => e.event === 'exit') };
}
function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-mcp-task-start-')));
  const initial = initializeProject(root, { id: 'mcp-task-start', artifactRoots: ['.'] });
  const payload = [
    "import fs from 'node:fs';",
    "import path from 'node:path';",
    "import { randomUUID } from 'node:crypto';",
    "const root = process.argv[2], invocationId = randomUUID();",
    "const directory = path.join(root, 'counter');",
    "fs.mkdirSync(directory, { recursive: true });",
    "const file = path.join(directory, invocationId + '.jsonl');",
    "const record = (event, flags) => {",
    "  const fd = fs.openSync(file, flags, 0o600);",
    "  try { fs.writeFileSync(fd, JSON.stringify({ event, invocationId, pid: process.pid, at: new Date().toISOString() }) + '\\n'); fs.fsyncSync(fd); }",
    "  finally { fs.closeSync(fd); }",
    "};",
    "record('entry', 'wx');",
    "try {",
    "  const deadline = Date.now() + 60000;",
    "  while (!fs.existsSync(path.join(root, 'release.txt')) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));",
    "  if (!fs.existsSync(path.join(root, 'release.txt'))) throw Error('Fixture release was not received.');",
    "  fs.writeFileSync(path.join(root, 'artifact.txt'), 'Exactly one original payload.\\n', { flag: 'wx' });",
    "} catch { process.exitCode = 27; }",
    "finally { record('exit', 'a'); }",
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(root, 'payload.mjs'), payload);
  const command = Buffer.from(JSON.stringify({ schemaVersion: 1, executable: process.execPath,
    args: [path.join(root, 'payload.mjs'), root], cwd: '.', artifacts: ['artifact.txt'], resultRef: 'artifact.txt' }) + '\n');
  fs.writeFileSync(path.join(root, 'command.json'), command);
  const config = JSON.parse(fs.readFileSync(initial.profileFile));
  config.runner = { adapter: 'local', commands: { 'command.json': sha(command) } };
  fs.writeFileSync(initial.profileFile, JSON.stringify(config) + '\n');
  const profile = loadProject(root);
  const settings = taskStoreOptions(profile);
  assert.equal(settings.adapter, 'sqlite', 'Exercise the current native SQLite authority.');
  const store = openStore({ ...settings, initialize: true,
    authorize: () => true, verifyLaunch: () => true });
  assert.equal(fs.readFileSync(settings.dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const cleanup = [];
  let storeOpen = true;
  const closeStore = () => {
    if (!storeOpen) return;
    store.close();
    storeOpen = false;
  };
  const f = { root, profile, profileFile: initial.profileFile, store, command, cleanup, closeStore, passed: false };
  f.create = ({ actor = A, id = randomUUID(), resource = 'private-launch-cpu' } = {}) => {
    store.createTask({ id, title: 'Launch one private payload', resource,
      acceptance: { criterion: { type: 'sha256', artifact: 'artifact.txt',
        expectedSha256: sha('Exactly one original payload.\n') } } }, ctx());
    const created = store.getTask(id);
    store.claimTask(id, {}, ctx(created, actor));
    return store.getTask(id);
  };
  t.after(async () => {
    fs.writeFileSync(path.join(root, 'release.txt'), 'Release this test payload only.\n');
    for (const close of cleanup.reverse()) await close();
    let cleanupFailure;
    if (counter(root).entries.length > 0) {
      try {
        await waitFor(() => {
          const found = counter(root);
          return found.entries.every(entry => found.exits.some(exit => exit.invocationId === entry.invocationId));
        }, 'the private payload exit');
        const operations = path.join(root, '.nomera-shift', 'operations');
        for (const runId of fs.readdirSync(operations)) {
          const directory = path.join(operations, runId);
          if (!fs.existsSync(path.join(directory, 'launch-claim.json'))) continue;
          await waitFor(async () => {
            const observed = await inspectRun({ projectRoot: root, runId });
            if (!['succeeded', 'failed'].includes(observed.state)) return false;
            // The immutable terminal is authoritative; receipt.json is a best-effort display cache.
            const terminal = JSON.parse(fs.readFileSync(path.join(directory, 'terminal.json'), 'utf8'));
            return terminal.state === observed.state && terminal.finishedAt === observed.finishedAt;
          }, 'the private supervisor terminal and final record');
        }
      } catch (error) { f.passed = false; cleanupFailure = error; t.diagnostic(error.message); }
    }
    closeStore();
    if (f.passed) fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    else t.diagnostic('Failure evidence retained: ' + root);
    if (cleanupFailure) throw cleanupFailure;
  });
  return f;
}
async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Task-start SDK fixture timed out')), 30000);
  })]); } finally { clearTimeout(timer); }
}
async function connect(f, server, era = 'legacy') {
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], sent = [], pending = new Map();
  let loseNextReply = false, lost = false;
  const send = wire.send.bind(wire), reply = serverWire.send.bind(serverWire);
  wire.send = (...args) => { sent.push(structuredClone(args[0])); return send(...args); };
  serverWire.send = (...args) => {
    frames.push(structuredClone(args[0]));
    if (loseNextReply && args[0].result?.content) { loseNextReply = false; lost = true; return Promise.resolve(); }
    return reply(...args);
  };
  const client = new Client({ name: 'task-start-test', version: '1' }, {
    capabilities: {}, ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => server, { transport: serverWire });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { await bounded(client.close()); }
    finally {
      try { await bounded(serving.close()); }
      finally { await wire.close(); await serverWire.close(); }
    }
  };
  f.cleanup.push(close);
  await bounded(client.connect(wire));
  assert.equal(client.getProtocolEra(), era);
  const receive = wire.onmessage;
  wire.onmessage = (message, ...rest) => {
    if (pending.has(message.id)) { pending.get(message.id)(message); return; }
    return receive?.(message, ...rest);
  };
  const parse = frame => {
    assert.ok(frame?.result?.content, JSON.stringify(frame));
    assert.ok(bytes(frame) <= 2048, JSON.stringify(frame));
    if (era === 'modern') assert.equal(frame.result.resultType, 'complete');
    const value = JSON.parse(frame.result.content[0].text);
    assert.equal(Boolean(frame.result.isError), value.ok === false);
    return value;
  };
  return {
    async catalogue() {
      const tools = [];
      let cursor, pages = 0;
      do {
        assert.ok(pages++ < 100);
        const page = await bounded(client.listTools(cursor === undefined ? {} : { cursor }));
        tools.push(...page.tools); cursor = page.nextCursor;
        assert.ok(bytes(frames.at(-1)) <= 65536);
      } while (cursor !== undefined);
      return tools;
    },
    async call(input, maximumId = false) {
      let frame;
      if (maximumId) {
        const template = sent.findLast(value => value.method === 'tools/call');
        assert.ok(template);
        const id = '"'.repeat(255);
        const answer = new Promise(resolve => pending.set(id, resolve));
        try {
          await wire.send({ ...structuredClone(template), id, params: { ...structuredClone(template.params), name: TOOL, arguments: input } });
          frame = await bounded(answer);
          assert.equal(frame.id, id);
        } finally { pending.delete(id); }
      } else {
        await bounded(client.callTool({ name: TOOL, arguments: input }));
        frame = frames.findLast(value => value.result?.content);
      }
      return parse(frame);
    },
    async loseReply(input) {
      loseNextReply = true;
      const outstanding = client.callTool({ name: TOOL, arguments: input }).then(
        () => assert.fail('The intentionally lost reply must not reach its original client.'),
        error => error);
      await waitFor(() => lost, 'the actual MCP response to be withheld');
      const produced = parse(frames.findLast(value => value.result?.content));
      await close();
      const interrupted = await bounded(outstanding);
      assert.ok(interrupted instanceof Error);
      return produced;
    },
  };
}
const operand = task => ({
  taskId: task.id, requestId: randomUUID(), attemptId: randomUUID(), commandRef: 'command.json',
  expectedRevision: task.revision, assignmentId: task.assignment.id, assignmentGeneration: task.assignmentGeneration,
});
function unchanged(f, before, requestId) {
  assert.equal(f.store.getRequest(requestId), null);
  assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
}
function noSpawn(f) {
  assert.equal(counter(f.root).entries.length, 0);
  const directory = path.join(f.root, '.nomera-shift', 'operations');
  for (const run of fs.existsSync(directory) ? fs.readdirSync(directory) : []) {
    assert.equal(fs.existsSync(path.join(directory, run, 'launch-claim.json')), false);
  }
}
async function admittedGap(f) {
  const task = f.create(), input = operand(task);
  const returned = await reserveRun({ projectRoot: f.root, projectId: f.profile.projectId,
    taskId: task.id, resourceId: task.resource, taskRevision: task.revision,
    assignmentId: task.assignment.id, initiatingSessionId: A.sessionUuid,
    attemptId: input.attemptId, commandRef: input.commandRef, shiftVersion: VERSION });
  const { replayed, ...reservation } = returned;
  const committed = f.store.authorizeLaunchTask(task.id, { reservation }, {
    actor: A, requestId: input.requestId, expectedRevision: input.expectedRevision,
    assignmentId: input.assignmentId, assignmentGeneration: input.assignmentGeneration,
  });
  return { task, input, reservation, committed };
}

for (const era of ['legacy', 'modern']) test('task start uses real SQLite and M05; replay and another observer never respawn: ' + era,
  { timeout: 60000 }, async t => {
    const f = fixture(t), task = f.create(), input = operand(task), actor = { ...A };
    let reservation;
    const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor,
      env: { NOMERA_SHIFT_SESSION_ID: B.sessionUuid, NOMERA_SHIFT_AGENT: B.name },
      taskLaunch(options) {
        return launchTask({ ...options, onReservation(value) {
          reservation = value;
          options.onReservation?.(value);
        } });
      },
    }), era);
    actor.sessionUuid = B.sessionUuid;
    const definition = (await session.catalogue()).find(tool => tool.name === TOOL);
    assert.ok(definition);
    assert.equal(definition.inputSchema.additionalProperties, false);
    assert.equal(definition.annotations.readOnlyHint, false);
    assert.equal(definition.annotations.idempotentHint, true);
    const first = await session.call(input);
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(first.committed, true);
    assert.equal(first.replayed, false);
    assert.equal(first.observationOnly, false);
    const admission = f.store.getRequest(input.requestId).result;
    assert.equal(first.runId, admission.result.runId);
    assert.equal(first.receiptRef, reservation.receiptRef);
    assert.equal(reservation.initiatingSessionId, A.sessionUuid);
    assert.equal(admission.actorId, A.sessionUuid);
    assert.equal(first.revision, admission.revision);
    assert.equal(first.eventSeq, admission.eventSeq);
    await waitFor(() => counter(f.root).entries.length === 1, 'the independent payload entry');
    const historical = { ...input }; delete historical.assignmentGeneration;
    const again = await session.call(historical, true);
    assert.equal(again.ok, true, JSON.stringify(again));
    assert.equal(again.committed, true); assert.equal(again.replayed, true);
    assert.equal(again.observationOnly, true);
    assert.equal(again.runId, first.runId);
    assert.equal(again.revision, admission.revision); assert.equal(again.eventSeq, admission.eventSeq);
    const before = f.store.events({ limit: 1000 }).items;
    const observer = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: B, env: {} }), era);
    const follow = { ...historical, requestId: randomUUID() };
    const seen = await observer.call(follow);
    assert.equal(seen.ok, true, JSON.stringify(seen));
    assert.equal(seen.observationOnly, true);
    assert.equal(seen.runId, first.runId);
    for (const key of ['committed', 'replayed', 'revision', 'eventSeq', 'note']) assert.equal(Object.hasOwn(seen, key), false);
    unchanged(f, before, follow.requestId);
    assert.equal((await session.call({ ...input, attemptId: randomUUID(), requestId: randomUUID() })).error.code, 'RUN_CONFLICT');
    assert.equal(counter(f.root).entries.length, 1);
    assert.equal(f.store.events({ limit: 1000 }).items.filter(event => event.action === 'launch').length, 1);
    fs.writeFileSync(path.join(f.root, 'release.txt'), 'release');
    const final = await waitFor(async () => {
      const value = await inspectRun({ projectRoot: f.root, runId: first.runId });
      return ['succeeded', 'failed'].includes(value.state) ? value : false;
    }, 'the original operation result');
    assert.equal(final.state, 'succeeded');
    assert.equal(final.outcome.exitCode, 0);
    assert.equal(counter(f.root).entries.length, 1);
    assert.equal(counter(f.root).exits.length, 1);
    f.passed = true;
  });

test('task start survives a lost actual MCP response and reconnects to the same admitted run',
  { timeout: 60000 }, async t => {
    const f = fixture(t), task = f.create(), input = operand(task);
    const first = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {} }));
    const produced = await first.loseReply(input);
    assert.equal(produced.committed, true, JSON.stringify(produced));
    await waitFor(() => counter(f.root).entries.length === 1, 'the payload after caller disconnect');
    const later = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {} }), 'modern');
    const replay = await later.call(input);
    assert.equal(replay.ok, true, JSON.stringify(replay));
    assert.equal(replay.replayed, true); assert.equal(replay.runId, produced.runId);
    assert.equal(replay.receiptRef, produced.receiptRef);
    assert.equal(counter(f.root).entries.length, 1);
    assert.equal(f.store.events({ limit: 1000 }).items.filter(event => event.action === 'launch').length, 1);
    f.passed = true;
  });

test('task start rejects malformed operands and startup identity overrides before opening a Store', async t => {
  const f = fixture(t), task = f.create(), input = operand(task);
  let opens = 0;
  const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {},
    taskStore(options) { opens += 1; return openStore(options); } }));
  for (const value of [null, []]) {
    await assert.rejects(session.call(value), { code: -32602 });
    assert.equal(opens, 0);
  }
  for (const value of [{}, { ...input, taskId: ' ' }, { ...input, requestId: 'x'.repeat(201) },
    { ...input, commandRef: 'x'.repeat(513) }, { ...input, expectedRevision: 0 },
    { ...input, expectedRevision: 1.5 }, { ...input, assignmentGeneration: -1 },
    { ...input, actor: B }, { ...input, project: f.root }, { ...input, env: {} },
    { ...input, operationContext: {} }]) {
    const result = await session.call(value);
    assert.equal(result.error.code, 'MCP_INPUT_INVALID', JSON.stringify(value));
    assert.equal(result.effect, 'absent');
  }
  assert.equal(opens, 0);
  noSpawn(f);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'operations')), false);
  f.passed = true;
});

test('task start delegates generation, revision, holder and command approval to the existing service', async t => {
  const f = fixture(t), task = f.create(), input = operand(task);
  const own = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {} }));
  const foreign = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: B, env: {} }));
  for (const session of [own, foreign]) {
    const call = session.call.bind(session);
    session.call = async (...args) => {
      const result = await call(...args);
      assert.equal(result.dispatched, true);
      // COMMAND_CHANGED can also follow reservation; its code alone does not establish absence.
      assert.equal(result.effect, result.error.code === 'COMMAND_CHANGED' ? 'unknown' : 'absent');
      assert.equal(Object.hasOwn(result, 'committed'), false);
      return result;
    };
  }
  const before = f.store.events({ limit: 1000 }).items;
  assert.equal((await foreign.call(input)).error.code, 'STALE_ASSIGNMENT');
  assert.equal((await own.call({ ...input, expectedRevision: input.expectedRevision + 1 })).error.code, 'REVISION_CONFLICT');
  assert.equal((await own.call({ ...input, assignmentId: 'another-assignment' })).error.code, 'STALE_ASSIGNMENT');
  assert.equal((await own.call({ ...input, assignmentGeneration: input.assignmentGeneration + 1 })).error.code, 'STALE_ASSIGNMENT');
  const omitted = { ...input }; delete omitted.assignmentGeneration;
  assert.equal((await own.call(omitted)).error.code, 'INVALID_INPUT');
  assert.equal((await own.call({ ...input, commandRef: 'not-approved.json' })).error.code, 'COMMAND_NOT_APPROVED');
  fs.appendFileSync(path.join(f.root, 'command.json'), ' ');
  assert.equal((await own.call(input)).error.code, 'COMMAND_CHANGED');
  unchanged(f, before, input.requestId);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'operations')), false);
  assert.equal(f.store.getTask(task.id).run, null);
  noSpawn(f);
  f.passed = true;
});

test('task start is absent from ordinary read-only and source-only servers', async t => {
  const f = fixture(t), task = f.create(), source = path.join(f.root, 'source');
  fs.mkdirSync(source);
  initializeSourceProject(source, { id: 'start-source-only' });
  for (const server of [createReadOnlyServer({ projectPath: f.root, env: {} }),
    createCallerBoundServer({ projectPath: source, actor: A, env: {} })]) {
    const session = await connect(f, server, 'modern');
    assert.equal((await session.catalogue()).some(tool => tool.name === TOOL), false);
    assert.equal((await session.call(operand(task))).error.code, 'MCP_TOOL_NOT_FOUND');
  }
  noSpawn(f);
  f.passed = true;
});

test('task start refuses an unreportable full RPC identity before reservation or admission', async t => {
  const f = fixture(t), task = f.create({ id: '"'.repeat(200) }), input = {
    ...operand(task), requestId: '"'.repeat(200),
  };
  let calls = 0;
  const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {},
    taskLaunch(options) { calls += 1; return launchTask(options); } }), 'modern');
  assert.equal((await session.call({})).error.code, 'MCP_INPUT_INVALID');
  const before = f.store.events({ limit: 1000 }).items;
  const result = await session.call(input, true);
  assert.equal(result.error.code, 'MCP_TASK_OUTPUT_TOO_LARGE');
  assert.equal(result.effect, 'absent');
  assert.equal(calls, 0);
  unchanged(f, before, input.requestId);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'operations')), false);
  noSpawn(f);
  f.passed = true;
});

for (const failure of ['formatter', 'close']) test('task start retains a real historical admission after ' + failure + ' failure',
  async t => {
    const f = fixture(t), { input, committed, reservation } = await admittedGap(f);
    const before = f.store.events({ limit: 1000 }).items;
    let calls = 0, closes = 0;
    const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {},
      taskLaunch(options) { calls += 1; return launchTask(options); },
      ...(failure === 'formatter' ? { taskDetailWriter() { throw new ShiftError('START_RENDER_FAILED', 'Owned formatter error'); } } : {}),
      taskStore(options) {
        const store = openStore(options);
        return new Proxy(store, { get(target, key) {
          if (key === 'close') return () => { closes += 1; target.close(); if (failure === 'close') throw new Error('Owned close failure after closure'); };
          return target[key];
        } });
      },
    }));
    const original = { ...input }; delete original.assignmentGeneration;
    const result = await session.call(original);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, failure === 'formatter' ? 'RESULT_COMMITTED_OUTPUT_FAILED' : 'STORE_CLOSE_FAILED');
    if (failure === 'formatter') assert.equal(result.error.causeCode, 'START_RENDER_FAILED');
    assert.equal(result.committed, true); assert.equal(result.replayed, true);
    assert.equal(result.revision, committed.revision); assert.equal(result.eventSeq, committed.eventSeq);
    assert.equal(result.runId, reservation.runId); assert.equal(result.receiptRef, reservation.receiptRef);
    assert.equal(result.runState, 'reserved');
    assert.equal(result.observationOnly, true);
    assert.equal(calls, 1); assert.equal(closes, 1);
    assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
    assert.deepEqual(f.store.getRequest(input.requestId).result, committed);
    noSpawn(f);
    f.passed = true;
  });

test('task start retains admission coordinates when its original deadline expires before an observation', async t => {
  const f = fixture(t), { input, committed, reservation } = await admittedGap(f);
  let remaining = 30000, calls = 0;
  const operationContext = Object.freeze({ remainingMs: () => remaining });
  const before = f.store.events({ limit: 1000 }).items;
  const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {},
    createOperationContext: () => operationContext,
    taskLaunch(options) {
      calls += 1;
      assert.equal(options.operationContext, operationContext);
      return launchTask({ ...options, onCommitted(value, metadata) {
        options.onCommitted(value, metadata); remaining = 0;
      } });
    },
  }));
  const result = await session.call(input);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(result.committed, true); assert.equal(result.replayed, true);
  assert.equal(result.revision, committed.revision); assert.equal(result.eventSeq, committed.eventSeq);
  assert.equal(result.runId, reservation.runId);
  assert.equal(Object.hasOwn(result, 'receiptRef'), false,
    'A short admission alone supplies no receipt path before an actual reservation or run observation.');
  for (const field of ['runState', 'observedAt', 'observationRef']) assert.equal(Object.hasOwn(result, field), false);
  assert.equal(calls, 1);
  assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
  noSpawn(f);
  f.passed = true;
});

test('task start carries the original deadline through an actual approved command read', async t => {
  const f = fixture(t), task = f.create(), input = operand(task), commandFile = path.join(f.root, 'command.json');
  let remaining = 30000, reads = 0;
  const operationContext = Object.freeze({ remainingMs: () => remaining });
  const inode = fs.statSync(commandFile, { bigint: true }).ino, read = fs.readSync;
  t.mock.method(fs, 'readSync', function (...args) {
    const count = read.apply(fs, args);
    if (count > 0 && fs.fstatSync(args[0], { bigint: true }).ino === inode) { reads += 1; remaining = 0; }
    return count;
  });
  const before = f.store.events({ limit: 1000 }).items;
  const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {},
    createOperationContext: () => operationContext }));
  const result = await session.call(input);
  assert.equal(result.error.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(reads, 1);
  assert.equal(Object.hasOwn(result, 'committed'), false);
  unchanged(f, before, input.requestId);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'operations')), false);
  noSpawn(f);
  f.passed = true;
});


// Exercise the applied M05 producer with the native short admission shape at
// the Store boundary. The real SQLite authority still commits the admission;
// this fixture observes its receipt without rebuilding a historical task or replay protocol.
function shortLaunchConnection(options, seen, { closeFailure = false } = {}) {
  const connection = openStore(options);
  seen.opens += 1;
  const receipt = raw => {
    if (raw === null || raw.operation !== 'launch') return raw;
    const saved = seen.receipts.get(raw.requestId);
    if (saved) return saved;
    assert.equal(Object.hasOwn(raw, 'request'), false);
    assert.equal(Object.hasOwn(raw.result, 'task'), false);
    seen.originals.set(raw.requestId, structuredClone(raw));
    seen.receipts.set(raw.requestId, raw);
    return raw;
  };
  return new Proxy(connection, { get(target, key) {
    if (key === 'getRequest') return id => receipt(target.getRequest(id));
    if (key === 'authorizeLaunchTask') return (...args) => {
      seen.admissions += 1;
      const outcome = target.authorizeLaunchTask(...args);
      const retained = receipt(target.getRequest(outcome.result.requestId));
      assert.equal(Object.hasOwn(retained, 'request'), false);
      assert.equal(Object.hasOwn(retained.result, 'task'), false);
      assert.deepEqual(outcome.result, retained.result);
      seen.admission = outcome.result;
      return outcome;
    };
    if (key === 'close') return () => {
      seen.closes += 1;
      target.close();
      if (closeFailure) throw new Error('Owned close failure after actual Store closure');
    };
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}
function shortStartSeen() {
  return { opens: 0, closes: 0, admissions: 0, calls: 0, callbacks: 0,
    receipts: new Map(), originals: new Map(), taskDetails: [] };
}
function advanceCurrentTask(f, input) {
  const current = f.store.getTask(input.taskId);
  f.store.commentTask(current.id, { text: 'A separate current-task revision after admission.' }, ctx(current));
  return f.store.getTask(current.id);
}
function realShortStart(f, seen, input, operationContext, options, { expire, advance = false } = {}) {
  seen.calls += 1;
  assert.equal(options.operationContext, operationContext);
  return launchTask({ ...options,
    onReservation(value) {
      seen.reservation = value;
      options.onReservation?.(value);
    },
    onCommitted(value, metadata) {
      seen.callbacks += 1;
      assert.equal(value, metadata.replayed ? seen.receipts.get(input.requestId).result : seen.admission);
      seen.committed = value; seen.metadata = metadata;
      options.onCommitted?.(value, metadata);
      expire?.();
    },
    onObserved(value, metadata) {
      seen.observation = value; seen.observationMetadata = metadata;
      options.onObserved?.(value, metadata);
      if (advance) seen.current = advanceCurrentTask(f, input);
    },
    onRecovery(value, metadata) {
      seen.observation = value; seen.observationMetadata = metadata;
      options.onRecovery?.(value, metadata);
    },
  });
}
function assertShortAdmission(value, f, input, seen, replayed) {
  const receipt = seen.committed;
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(value.requestId, input.requestId);
  assert.equal(value.taskId, receipt.target.id);
  assert.equal(value.revision, receipt.revision);
  assert.equal(value.eventSeq, receipt.eventSeq);
  assert.equal(value.committed, true);
  assert.equal(value.replayed, replayed);
  assert.equal(value.runId, receipt.result.runId);
  assert.equal(Object.hasOwn(value, 'effect'), false);
  assert.equal(seen.calls, 1); assert.equal(seen.callbacks, 1);
  assert.equal(seen.opens, 1); assert.equal(seen.closes, 1);
  assert.deepEqual(seen.metadata, { replayed });
  assert.deepEqual(f.store.getRequest(input.requestId), seen.originals.get(input.requestId),
    'The caller must not rewrite the original committed admission.');
  assert.equal(f.store.events({ limit: 1000 }).items.filter(item => item.action === 'launch').length, 1);
}
function readStartDetail(f, ref) {
  assert.match(ref, /^details:[0-9a-f-]{36}$/);
  return JSON.parse(fs.readFileSync(path.join(f.profile.privateRoot, 'details', ref.slice(8) + '.json'), 'utf8'));
}
function fullStartDetails(f, input) {
  const directory = path.join(f.profile.privateRoot, 'details');
  return fs.existsSync(directory) ? fs.readdirSync(directory).filter(name => name.endsWith('.json'))
    .map(name => JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8')))
    .filter(value => value.task?.id === input.taskId && value.requestId === input.requestId) : [];
}

for (const era of ['legacy', 'modern']) for (const mode of ['success', 'formatter', 'close', 'deadline']) {
  test('short M05 callback retains original admission through MCP ' + mode + ': ' + era,
    { timeout: 60000 }, async t => {
    const f = fixture(t), seen = shortStartSeen();
    const input = mode === 'success' ? operand(f.create()) : (await admittedGap(f)).input;
    if (mode !== 'success') seen.current = advanceCurrentTask(f, input);
    let remaining = 30000;
    const operationContext = Object.freeze({ remainingMs: () => remaining });
    const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {},
      createOperationContext: () => operationContext,
      taskStore: options => shortLaunchConnection(options, seen, { closeFailure: mode === 'close' }),
      taskLaunch: options => realShortStart(f, seen, input, operationContext, options, {
        advance: mode === 'success', ...(mode === 'deadline' ? { expire: () => { remaining = 0; } } : {}),
      }),
      taskDetailWriter(profile, options) {
        if (mode === 'formatter') throw new ShiftError('SHORT_START_RENDER_FAILED', 'Owned formatter failure');
        const write = detailWriter(profile, options);
        return value => {
          const reference = write(value);
          seen.taskDetails.push({ value: structuredClone(value), reference });
          return reference;
        };
      },
    }), era);
    if (mode === 'success' && era === 'modern') {
      assert.equal((await session.call({})).error.code, 'MCP_INPUT_INVALID');
    }
    const result = await session.call(input, mode === 'success' && era === 'modern');
    assertShortAdmission(result, f, input, seen, mode !== 'success');
    assert.equal(seen.admissions, mode === 'success' ? 1 : 0);
    assert.ok(seen.current.revision > seen.committed.revision,
      'The separately read current task must differ from the original admission revision.');
    if (mode === 'success') {
      assert.equal(result.ok, true);
      if (result.task) assert.equal(result.task.revision, seen.current.revision);
      assert.equal(result.observationOnly, false);
      assert.equal(seen.taskDetails.length, 1);
      const detail = readStartDetail(f, result.detail);
      assert.deepEqual(detail, seen.taskDetails[0].value);
      assert.equal(detail.task.revision, seen.current.revision);
      assert.equal(detail.revision, seen.committed.revision);
      assert.equal(detail.runId, seen.committed.result.runId);
      assert.equal(fullStartDetails(f, input).length, 1);
      await waitFor(() => counter(f.root).entries.length === 1, 'one short-admission payload entry');
    } else {
      assert.equal(result.ok, false);
      const expected = mode === 'formatter' ? 'RESULT_COMMITTED_OUTPUT_FAILED'
        : mode === 'close' ? 'STORE_CLOSE_FAILED' : 'RUN_DEADLINE_EXCEEDED';
      assert.equal(result.error.code, expected);
      if (mode === 'formatter') assert.equal(result.error.causeCode, 'SHORT_START_RENDER_FAILED');
      if (mode === 'deadline') {
        assert.equal(seen.observation, undefined);
        for (const field of ['runState', 'observedAt', 'observationRef']) {
          assert.equal(Object.hasOwn(result, field), false, field + ' cannot be invented after expiry');
        }
        assert.equal(Object.hasOwn(result, 'receiptRef'), false,
          'A short receipt run ID alone does not establish a receipt path.');
      } else {
        assert.equal(result.runState, seen.observation.state);
        assert.equal(result.receiptRef, seen.observation.receiptRef);
        assert.equal(result.observationRef, seen.observation.detailsRef);
        assert.equal(result.observedAt, seen.observation.observedAt);
      }
      assert.equal(seen.taskDetails.length, mode === 'close' ? 1 : 0);
      noSpawn(f);
    }
    f.passed = true;
  });
}


function fillCliStartProjection(f, input, seen, launched) {
  // Select an actual current-task title that fits the generic projection but
  // leaves no room for the additional immutable admission coordinates.
  // These two pure previews publish nothing; the real CLI publishes once.
  const placeholder = 'details:00000000-0000-4000-8000-000000000000';
  const value = { ok: true, task: { ...launched.task, revision: launched.task.revision + 1, title: '' },
    requestId: input.requestId, eventSeq: seen.committed.eventSeq, replayed: false,
    runId: seen.committed.result.runId, receiptRef: seen.reservation.receiptRef,
    observationOnly: launched.observationOnly,
    next: 'Inspect this existing run. A reserved or unknown state never authorizes a replacement start.' };
  for (const [field, target] of [['runId', 'runId'], ['state', 'runState'],
    ['runnerState', 'runnerState'], ['receiptRef', 'receiptRef'],
    ['observationRef', 'observationRef'], ['observedAt', 'observedAt']]) {
    if (launched.observation[field] !== undefined) value[target] = launched.observation[field];
  }
  const preview = candidate => formatBounded(candidate, {
    actorId: A.sessionUuid, writeDetail: () => placeholder,
  });
  const empty = preview(value), view = JSON.parse(empty);
  assert.equal(view.task.title, '');
  assert.equal(Object.hasOwn(view, 'shortened'), false);
  const titleBytes = 2028 - Buffer.byteLength(empty, 'utf8');
  assert.ok(titleBytes > 0 && titleBytes <= 10000);
  f.store.editTask(input.taskId, { title: 'T'.repeat(titleBytes) }, ctx(launched.task));
  const current = f.store.getTask(input.taskId);
  launched.task = current; seen.current = current;
  const projected = preview({ ...value, task: current });
  seen.projectedBytes = Buffer.byteLength(projected, 'utf8');
  assert.equal(seen.projectedBytes, 2028, 'The generic current-task projection fits before the admission overlay.');
  assert.ok(bytes({ ...JSON.parse(projected), taskId: seen.committed.target.id,
    revision: seen.committed.revision, committed: true, replayed: false }) > 2048,
  'The mandatory admission coordinates must force the compact reply branch.');
}

for (const mode of ['success', 'formatter', 'close', 'deadline']) {
  test('fresh short M05 callback retains original admission through CLI ' + mode,
    { timeout: 60000 }, async t => {
    const f = fixture(t), seen = shortStartSeen(), input = operand(f.create());
    input.requestId = '  start-' + mode + '-key-ø-😀  ';
    let remaining = 30000;
    const operationContext = Object.freeze({ remainingMs: () => remaining });
    const response = await runCLI(['task', 'start', input.taskId,
      '--project', f.root, '--agent-id', A.sessionUuid, '--agent', A.name,
      '--request-id', input.requestId, '--command', input.commandRef, '--attempt', input.attemptId,
      '--revision', String(input.expectedRevision), '--assignment', input.assignmentId,
      '--generation', String(input.assignmentGeneration)], {
      cwd: f.root, env: {}, operationContext,
      openStore: options => shortLaunchConnection(options, seen, { closeFailure: mode === 'close' }),
      async launch(options) {
        const result = await realShortStart(f, seen, input, operationContext, options, {
          advance: mode !== 'deadline', ...(mode === 'deadline' ? { expire: () => { remaining = 0; } } : {}),
        });
        if (mode === 'success') fillCliStartProjection(f, input, seen, result);
        if (mode === 'formatter') Object.defineProperty(result.task, 'title', {
          configurable: true, get() { throw new ShiftError('SHORT_START_RENDER_FAILED', 'Owned current-task projection failure'); },
        });
        return result;
      },
    });
    assert.ok(response.output.endsWith('\n'));
    assert.equal(response.output.endsWith('\n\n'), false);
    assert.ok(Buffer.byteLength(response.output, 'utf8') <= 2048);
    const result = JSON.parse(response.output);
    assertShortAdmission(result, f, input, seen, false);
    assert.equal(seen.admissions, 1);
    if (mode === 'success') {
      assert.equal(response.exitCode, 0); assert.equal(result.ok, true);
      assert.equal(seen.projectedBytes, 2028);
      assert.equal(Object.hasOwn(result, 'task'), false, 'This response must exercise overlay compaction.');
      assert.equal(result.shortened, true);
      assert.ok(seen.current.revision > seen.committed.revision);
      const detail = readStartDetail(f, result.detail);
      assert.equal(detail.requestId, input.requestId);
      assert.equal(detail.task.revision, seen.current.revision);
      assert.equal(detail.task.title, seen.current.title);
      assert.equal(detail.revision, seen.committed.revision);
      assert.equal(detail.taskId, input.taskId);
      assert.equal(detail.runId, seen.committed.result.runId);
      assert.equal(fullStartDetails(f, input).length, 1,
        'The whole-result detail is published at most once in this output.');
    } else {
      assert.equal(response.exitCode, 1); assert.equal(result.ok, false);
      assert.equal(result.error.code, mode === 'close' ? 'STORE_CLOSE_FAILED' : 'RESULT_COMMITTED_OUTPUT_FAILED');
      if (mode !== 'close') assert.equal(result.error.causeCode,
        mode === 'deadline' ? 'RUN_DEADLINE_EXCEEDED' : 'SHORT_START_RENDER_FAILED');
    }
    const observed = seen.observation;
    if (observed) {
      for (const [source, target] of [['state', 'runState'], ['runnerState', 'runnerState'],
        ['observationRef', 'observationRef'], ['observedAt', 'observedAt']]) {
        if (observed[source] !== undefined) assert.equal(result[target], observed[source]);
        else assert.equal(Object.hasOwn(result, target), false);
      }
    } else for (const field of ['runState', 'runnerState', 'observationRef', 'observedAt']) {
      assert.equal(Object.hasOwn(result, field), false, field + ' needs an actual observation.');
    }
    assert.equal(result.receiptRef, observed?.receiptRef ?? seen.reservation.receiptRef);
    if (mode === 'deadline') noSpawn(f);
    else await waitFor(() => counter(f.root).entries.length === 1, 'one short-admission CLI payload entry');
    f.passed = true;
  });
}


for (const scenario of [
  { name: 'missing command', command: undefined, field: 'command', code: 'ARGUMENT_MISSING' },
  { name: 'empty command', command: '', field: 'command', code: 'ARGUMENT_MISSING' },
  { name: 'missing attempt', attempt: undefined, field: 'attempt', code: 'ARGUMENT_MISSING' },
  { name: 'empty attempt', attempt: '', field: 'attempt', code: 'ARGUMENT_MISSING' },
  { name: 'malformed nonempty attempt', attempt: 'bad attempt', field: 'attempt', code: 'ARGUMENT_INVALID' },
]) {
  test('CLI start input admission rejects ' + scenario.name + ' before opening SQLite', async t => {
    const f = fixture(t), input = operand(f.create());
    f.closeStore();
    const dbPath = taskStoreOptions(f.profile).dbPath;
    const cold = new DatabaseSync(dbPath);
    try { assert.equal(cold.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete'); }
    finally { cold.close(); }
    const sidecars = () => ['-wal', '-shm', '-journal'].filter(suffix => fs.existsSync(dbPath + suffix));
    assert.deepEqual(sidecars(), []);
    const pins = [
      ['database', dbPath], ['profile', f.profileFile],
      ['command', path.join(f.root, 'command.json')], ['payload', path.join(f.root, 'payload.mjs')],
    ].map(([name, file]) => ({ name, file, before: fs.readFileSync(file) }));
    const command = Object.hasOwn(scenario, 'command') ? scenario.command : input.commandRef;
    const attempt = Object.hasOwn(scenario, 'attempt') ? scenario.attempt : input.attemptId;
    const argv = ['task', 'start', input.taskId,
      '--project', f.root, '--agent-id', A.sessionUuid, '--agent', A.name,
      '--request-id', input.requestId, '--revision', String(input.expectedRevision),
      '--assignment', input.assignmentId, '--generation', String(input.assignmentGeneration)];
    for (const [flag, value] of [['--command', command], ['--attempt', attempt]]) {
      if (value !== undefined) argv.push(flag, value);
    }
    let opens = 0, launches = 0;
    const response = await runCLI(argv, {
      cwd: f.root, env: {},
      openStore(options) { opens++; return openStore(options); },
      async launch() {
        launches++;
        throw new ShiftError('START_INPUT_LAUNCH_FORBIDDEN', 'Invalid start input reached launch.');
      },
    });
    // Capture every cold-state observation before an assertion can end this case.
    const postCallSidecars = sidecars();
    const bytePins = Object.fromEntries(pins.map(({ name, file, before }) =>
      [name, fs.readFileSync(file).equals(before)]));
    const probe = new DatabaseSync(dbPath, { readOnly: true });
    let journalMode;
    try { journalMode = probe.prepare('PRAGMA journal_mode').get().journal_mode; }
    finally { probe.close(); }
    const observed = { opens, launches, journalMode, sidecars: postCallSidecars,
      sidecarsAfterProbe: sidecars(), bytePins,
      operations: fs.existsSync(path.join(f.root, '.nomera-shift', 'operations')),
      payloadEntries: counter(f.root).entries.length };
    t.diagnostic('Cold post-call: ' + JSON.stringify({ ...observed,
      exitCode: response.exitCode, output: response.output }));
    assert.deepEqual(observed, { opens: 0, launches: 0, journalMode: 'delete',
      sidecars: [], sidecarsAfterProbe: [],
      bytePins: { database: true, profile: true, command: true, payload: true },
      operations: false, payloadEntries: 0 });
    assert.equal(response.exitCode, 1);
    assert.ok(Buffer.byteLength(response.output, 'utf8') <= 2048);
    const result = JSON.parse(response.output);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, scenario.code);
    assert.match(result.error.message, new RegExp(scenario.field, 'i'));
    f.passed = true;
  });
}


test('CLI start input admission keeps output-budget refusal ahead of required operands', async t => {
  const f = fixture(t);
  const input = operand(f.create({ id: 't' + '\u0001'.repeat(199) }));
  input.requestId = 'r' + '\u0001'.repeat(199);
  const before = f.store.events({ limit: 1000 }).items;
  let opens = 0, launches = 0;
  const response = await runCLI(['task', 'start', input.taskId,
    '--project', f.root, '--agent-id', A.sessionUuid, '--agent', A.name,
    '--request-id', input.requestId, '--attempt', 'bad attempt',
    '--revision', String(input.expectedRevision), '--assignment', input.assignmentId,
    '--generation', String(input.assignmentGeneration)], {
    cwd: f.root, env: {},
    openStore(options) { opens++; return openStore(options); },
    async launch() {
      launches++;
      throw new ShiftError('START_INPUT_LAUNCH_FORBIDDEN', 'Invalid start input reached launch.');
    },
  });
  assert.deepEqual({ opens, launches }, { opens: 0, launches: 0 });
  assert.equal(response.exitCode, 1);
  assert.ok(Buffer.byteLength(response.output, 'utf8') <= 65536);
  const result = JSON.parse(response.output);
  assert.equal(result.ok, false);
  assert.equal(result.kind, 'task-operation-control-refusal');
  assert.equal(result.error.code, 'OUTPUT_ID_BUDGET_EXCEEDED');
  assert.equal(result.dispatched, false);
  assert.equal(result.effect, 'absent');
  assert.equal(result.requestId, input.requestId);
  assert.equal(result.taskId, input.taskId);
  assert.equal(Object.hasOwn(result, 'committed'), false);
  unchanged(f, before, input.requestId);
  noSpawn(f);
  f.passed = true;
});
