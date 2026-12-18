import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCallerBoundServer, createReadOnlyServer } from '../src/mcp-server.mjs';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, initializeSourceProject, loadProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';
import { createDeploymentCriterion } from '../src/verification.mjs';
import { ShiftError } from '../src/errors.mjs';

const TOOL = 'shift_tasks_verify';
const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Verification holder' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Another holder' };
const sha = value => createHash('sha256').update(value).digest('hex');
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n');
const ctx = (task, actor = A) => ({ actor, requestId: randomUUID(), ...(task ? {
  expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
  assignmentGeneration: task.assignmentGeneration,
} : {}) });

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-task-verify-')));
  const profile = initializeProject(root, { id: 'task-verify', artifactRoots: ['.'] });
  const settings = taskStoreOptions(profile);
  assert.equal(settings.adapter, 'sqlite', 'Exercise the current native SQLite authority.');
  const store = openStore({ ...settings, initialize: true, authorize: () => true });
  assert.equal(fs.readFileSync(settings.dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const cleanup = [];
  const artifact = path.join(root, 'artifact.txt');
  const content = Buffer.from('Actual verification bytes: Ø \u{1f642}\n');
  fs.writeFileSync(artifact, content);
  const criterion = { type: 'sha256', artifact: 'artifact.txt', expectedSha256: sha(content), description: 'Match the agreed bytes.' };
  const create = (selected = criterion, { actor = A, id = randomUUID(), held = true } = {}) => {
    const created = store.createTask({ id, title: 'Verify actual evidence', acceptance: { criterion: selected } }, ctx());
    assert.equal(created.target.id, id);
    let task = store.getTask(id);
    assert.equal(task.revision, created.revision);
    if (held) {
      const claim = store.claimTask(id, {}, ctx(task, actor));
      task = store.getTask(id);
      assert.equal(task.revision, claim.revision);
      assert.equal(task.assignment.id, claim.result.assignmentId);
    }
    return task;
  };
  const proofs = () => {
    const directory = path.join(root, '.nomera-shift', 'verifications');
    return fs.existsSync(directory) ? fs.readdirSync(directory).filter(name => name.endsWith('.json')) : [];
  };
  const proof = ref => JSON.parse(fs.readFileSync(path.join(root, '.nomera-shift', 'verifications', ref.slice('verification:'.length) + '.json')));
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
    assert.equal(fs.existsSync(root), false);
  });
  return { root, profile, store, artifact, content, criterion, create, proofs, proof, cleanup };
}

async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Verification SDK fixture timed out')), 5000);
  })]); } finally { clearTimeout(timer); }
}
async function connect(f, server, era = 'legacy') {
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], sent = [], pending = new Map();
  const send = wire.send.bind(wire), reply = serverWire.send.bind(serverWire);
  wire.send = (...args) => { sent.push(structuredClone(args[0])); return send(...args); };
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return reply(...args); };
  const client = new Client({ name: 'task-verify-test', version: '1' }, {
    capabilities: {}, ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => server, { transport: serverWire });
  f.cleanup.push(async () => {
    try { await bounded(client.close()); }
    finally {
      try { await bounded(serving.close()); }
      finally { await wire.close(); await serverWire.close(); }
    }
  });
  await bounded(client.connect(wire));
  assert.equal(client.getProtocolEra(), era);
  const receive = wire.onmessage;
  wire.onmessage = (message, ...rest) => {
    if (pending.has(message.id)) { pending.get(message.id)(message); return; }
    return receive?.(message, ...rest);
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
      assert.ok(frame?.result?.content, JSON.stringify(frame));
      assert.ok(bytes(frame) <= 2048, JSON.stringify(frame));
      if (era === 'modern') assert.equal(frame.result.resultType, 'complete');
      const value = JSON.parse(frame.result.content[0].text);
      assert.equal(Boolean(frame.result.isError), value.ok === false);
      return value;
    },
  };
}

const operand = task => ({ taskId: task.id, requestId: randomUUID(), expectedRevision: task.revision, assignmentId: task.assignment.id });
function noStoreReceipt(f, before, requestId) {
  assert.equal(f.store.getRequest(requestId), null);
  assert.deepEqual(f.store.events({ limit: 1000 }).items, before);
}
function dispatchedWithoutProof(value, effect = 'absent', checkDispatch = true) {
  assert.equal(value.ok, false, JSON.stringify(value));
  if (checkDispatch) assert.equal(value.dispatched, true);
  assert.equal(value.effect, effect);
  assert.equal(Object.hasOwn(value, 'verificationRef'), false);
  for (const key of ['committed', 'eventSeq', 'replayed']) assert.equal(Object.hasOwn(value, key), false);
  return value;
}
function verified(f, task, value, requestId) {
  assert.equal(value.ok, true, JSON.stringify(value));
  assert.equal(value.requestId, requestId);
  assert.equal(value.requestRecorded, false);
  assert.equal(value.taskId, task.id);
  assert.equal(value.revision, task.revision);
  assert.equal(value.assignmentId, task.assignment.id);
  assert.match(value.verificationRef, /^verification:[0-9a-f-]{36}$/);
  for (const key of ['committed', 'eventSeq', 'replayed']) assert.equal(Object.hasOwn(value, key), false);
  const record = f.proof(value.verificationRef);
  assert.equal(record.taskId, task.id);
  assert.equal(record.taskRevision, task.revision);
  assert.equal(record.assignmentId, task.assignment.id);
  assert.equal(record.assignmentGeneration, task.assignment.generation);
  assert.equal(record.actorSessionId, A.sessionUuid);
  assert.equal(Object.hasOwn(record, 'operationContext'), false);
  return record;
}
async function cli(f, task, input = {}, runtime = {}) {
  const args = ['task', 'verify', task.id, '--project', f.root, '--agent-id', A.sessionUuid, '--agent', A.name];
  for (const [key, flag] of [['requestId', 'request-id'], ['expectedRevision', 'revision'], ['assignmentId', 'assignment']]) {
    if (Object.hasOwn(input, key)) args.push('--' + flag, String(input[key]));
  }
  const response = await runCLI(args, { cwd: f.root, env: {}, ...runtime });
  assert.ok(Buffer.byteLength(response.output) <= 2048, response.output);
  return { ...JSON.parse(response.output), exitCode: response.exitCode };
}

function countedVerifyReader() {
  const calls = { opens: 0, closes: 0, readOnly: [] };
  return { calls, openStore(options) {
    calls.opens += 1; calls.readOnly.push(options.readOnly);
    const store = openStore(options);
    return new Proxy(store, { get(target, key) {
      if (key === 'close') return () => { calls.closes += 1; return target.close(); };
      return target[key];
    } });
  } };
}

for (const operands of [[], ['verify-arity-target', 'extra']])
test('CLI verify rejects ' + (operands.length ? 'extra operands' : 'a missing task ID') + ' before acquiring a reader', async t => {
  const f = fixture(t), task = f.create(f.criterion, { id: 'verify-arity-target' });
  const reader = countedVerifyReader(), requestId = randomUUID();
  const before = f.store.events({ limit: 1000 }).items;
  const response = await runCLI(['task', 'verify', ...operands, '--project', f.root,
    '--agent-id', A.sessionUuid, '--agent', A.name, '--request-id', requestId],
  { cwd: f.root, env: {}, openStore: reader.openStore });
  const result = JSON.parse(response.output);
  assert.equal(response.exitCode, 1);
  assert.equal(result.error?.code, 'ARGUMENT_INVALID', response.output);
  assert.equal(result.error.message, 'The command requires the task ID.');
  assert.deepEqual(f.proofs(), []);
  assert.deepEqual(f.store.getTask(task.id), task);
  noStoreReceipt(f, before, requestId);
  t.diagnostic(JSON.stringify(reader.calls));
  assert.deepEqual(reader.calls, { opens: 0, closes: 0, readOnly: [] });
});

test('CLI verify arity keeps earlier source-only and actor refusals', async t => {
  const f = fixture(t), reader = countedVerifyReader();
  const source = path.join(f.root, 'source-only'); fs.mkdirSync(source);
  initializeSourceProject(source, { id: 'verify-arity-source-only' });
  for (const operands of [[], ['verify-arity-target', 'extra']]) {
    for (const [project, identity, code] of [
      [source, ['--agent-id', 'invalid-actor'], 'SOURCE_ONLY_OPERATION_REFUSED'],
      [f.root, ['--agent-id', 'invalid-actor'], 'AGENT_ID_REQUIRED'],
      [f.root, [], 'AGENT_ID_REQUIRED'],
    ]) {
      const response = await runCLI(['task', 'verify', ...operands, '--project', project, ...identity],
        { cwd: f.root, env: {}, openStore: reader.openStore });
      assert.equal(response.exitCode, 1);
      assert.equal(JSON.parse(response.output).error?.code, code, response.output);
    }
  }
  assert.deepEqual(reader.calls, { opens: 0, closes: 0, readOnly: [] });
  assert.deepEqual(f.proofs(), []);
});

test('CLI verify valid arity retains one reader, cleanup and the actual proof', async t => {
  const f = fixture(t), task = f.create(), input = operand(task), reader = countedVerifyReader();
  const before = f.store.events({ limit: 1000 }).items;
  const result = await cli(f, task, input, { openStore: reader.openStore });
  assert.equal(result.exitCode, 0, JSON.stringify(result));
  verified(f, task, result, input.requestId);
  assert.deepEqual(reader.calls, { opens: 1, closes: 1, readOnly: [true] });
  assert.equal(f.proofs().length, 1);
  assert.deepEqual(f.store.getTask(task.id), task);
  noStoreReceipt(f, before, input.requestId);
});

for (const era of ['legacy', 'modern']) test('verify real SHA through bound MCP without a Store receipt or replay: ' + era, { timeout: 15000 }, async t => {
  const f = fixture(t), task = f.create(), actor = { ...A };
  const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor,
    env: { NOMERA_SHIFT_SESSION_ID: B.sessionUuid, NOMERA_SHIFT_AGENT: B.name } }), era);
  actor.sessionUuid = B.sessionUuid;
  const definition = (await session.catalogue()).find(value => value.name === TOOL);
  assert.ok(definition);
  assert.equal(definition.annotations.readOnlyHint, false);
  assert.equal(definition.annotations.idempotentHint, false);
  assert.equal(definition.inputSchema.additionalProperties, false);
  assert.deepEqual(definition.inputSchema.required, ['taskId', 'requestId']);
  const input = operand(task), before = f.store.events({ limit: 1000 }).items;
  const first = await session.call(input);
  const record = verified(f, task, first, input.requestId);
  assert.equal(record.artifact.sha256, sha(f.content));
  assert.equal(first.sha256, record.artifact.sha256);
  assert.equal(first.bytes, f.content.length);
  const repeat = await session.call(input, true);
  verified(f, task, repeat, input.requestId);
  assert.notEqual(repeat.verificationRef, first.verificationRef, 'Native verify makes another proof; it has no request replay.');
  assert.equal(f.proofs().length, 2);
  assert.deepEqual(f.store.getTask(task.id), task);
  noStoreReceipt(f, before, input.requestId);
});

for (const channel of ['CLI', 'legacy', 'modern']) test('verify publishes only its proof on a cold DELETE authority: ' + channel, async t => {
  const f = fixture(t), task = f.create(), input = operand(task);
  f.store.close();
  const file = taskStoreOptions(f.profile).dbPath;
  const writer = new DatabaseSync(file);
  try {
    assert.equal(writer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
    assert.equal(writer.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete');
  } finally { writer.close(); }
  const original = fs.readFileSync(file);
  const session = channel === 'CLI' ? null : await connect(f,
    createCallerBoundServer({ projectPath: f.root, actor: A, env: {} }), channel);
  const verify = args => session ? session.call(args) : cli(f, task, args);
  const refused = await verify({ ...input, expectedRevision: task.revision + 1 });
  assert.equal(refused.error.code, 'REVISION_CONFLICT');
  assert.deepEqual(f.proofs(), []);
  const result = await verify(input);
  verified(f, task, result, input.requestId);
  assert.equal(f.proofs().length, 1);
  const reader = new DatabaseSync(file, { readOnly: true });
  try { assert.equal(reader.prepare('PRAGMA journal_mode').get().journal_mode, 'delete'); }
  finally { reader.close(); }
  assert.ok(fs.readFileSync(file).equals(original), 'Verification cannot modify the coordination database.');
  for (const suffix of ['-wal', '-shm', '-journal']) assert.equal(fs.existsSync(file + suffix), false);
});

test('verify preserves CLI omitted request/fences and exact shared SHA result', async t => {
  const f = fixture(t), task = f.create(), before = f.store.events({ limit: 1000 }).items;
  const legacy = await cli(f, task);
  assert.equal(legacy.exitCode, 0, JSON.stringify(legacy));
  assert.equal(typeof legacy.requestId, 'string');
  verified(f, task, legacy, legacy.requestId);
  const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {} }));
  const mcp = await session.call({ taskId: task.id, requestId: legacy.requestId });
  verified(f, task, mcp, legacy.requestId);
  for (const key of ['kind', 'requestRecorded', 'taskId', 'revision', 'assignmentId', 'sha256', 'bytes', 'next']) assert.deepEqual(mcp[key], legacy[key]);
  assert.notEqual(mcp.verificationRef, legacy.verificationRef);
  noStoreReceipt(f, before, legacy.requestId);
});

for (const mismatchKind of ['files', 'binding'])
test('verify uses real deployment binding and never claims runtime or full-tree observation: ' + mismatchKind, async t => {
  const f = fixture(t), installed = path.join(f.root, 'installed');
  fs.mkdirSync(installed);
  fs.writeFileSync(path.join(installed, 'one.txt'), f.content);
  const manifest = JSON.stringify({ files: [{ path: 'one.txt', bytes: f.content.length, sha256: sha(f.content) }], release: 'fixture-v1' });
  fs.writeFileSync(path.join(f.root, 'manifest.json'), manifest);
  const file = path.join(f.root, '.nomera-shift', 'profile.json'), config = JSON.parse(fs.readFileSync(file));
  config.deployments = { game: { root: 'installed', manifest: { path: 'manifest.json', sha256: sha(manifest), versions: { game: '/release' } } } };
  fs.writeFileSync(file, JSON.stringify(config));
  const criterion = createDeploymentCriterion(loadProject(f.root), 'game', 'Match one agreed installed file.');
  const task = f.create(criterion), input = operand(task), before = f.store.events({ limit: 1000 }).items;
  const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {} }), 'modern');
  const result = await session.call(input), record = verified(f, task, result, input.requestId);
  assert.equal(result.verificationKind, 'technical-deployment-manifest');
  assert.equal(record.kind, result.verificationKind);
  assert.equal(result.manifestSha256, criterion.manifestSha256);
  assert.equal(result.bindingSha256, criterion.bindingSha256);
  assert.equal(result.files, 1);
  assert.equal(result.bytes, f.content.length);
  assert.equal(result.coverage, 'manifest-files-only');
  for (const key of ['extraFilesChecked', 'runtimeObserved', 'atomicSnapshot']) assert.equal(result[key], false);
  const fromCLI = await cli(f, task, input);
  assert.equal(fromCLI.exitCode, 0);
  for (const key of ['verificationKind', 'deploymentId', 'manifestSha256', 'bindingSha256', 'files', 'bytes', 'coverage']) assert.equal(fromCLI[key], result[key]);
  const proofSnapshot = () => f.proofs().sort().map(name => [name,
    fs.readFileSync(path.join(f.root, '.nomera-shift', 'verifications', name))]);
  const historicalProofs = proofSnapshot(), beforeMismatch = f.store.getTask(task.id);
  assert.equal(historicalProofs.length, 2);
  if (mismatchKind === 'files') fs.writeFileSync(path.join(installed, 'one.txt'), 'Changed installed bytes');
  else {
    fs.writeFileSync(path.join(f.root, 'manifest-copy.json'), manifest);
    config.deployments.game.manifest.path = 'manifest-copy.json';
    fs.writeFileSync(file, JSON.stringify(config));
    const current = createDeploymentCriterion(loadProject(f.root), 'game', 'Valid current fixture selection.');
    assert.equal(current.manifestSha256, criterion.manifestSha256);
    assert.notEqual(current.bindingSha256, criterion.bindingSha256);
    assert.deepEqual(fs.readFileSync(path.join(installed, 'one.txt')), Buffer.from(f.content));
  }
  const mismatch = await session.call(input);
  assert.deepEqual(proofSnapshot(), historicalProofs, 'A new refusal preserves both historical proof files exactly.');
  assert.equal(f.proofs().length, 2);
  assert.deepEqual(f.store.getTask(task.id), beforeMismatch);
  noStoreReceipt(f, before, input.requestId);
  const expectedCode = mismatchKind === 'files' ? 'DEPLOYMENT_FILES_MISMATCH' : 'DEPLOYMENT_BINDING_MISMATCH';
  assert.equal(mismatch.error.code, expectedCode);
  if (mismatchKind === 'binding') {
    assert.deepEqual(fs.readFileSync(path.join(installed, 'one.txt')), Buffer.from(f.content));
    t.diagnostic('BINDING_REFUSAL ' + JSON.stringify({ result: mismatch,
      historicalProofs: historicalProofs.length, proofBytesPreserved: true,
      taskUnchanged: true, eventsUnchanged: true, requestRecorded: false, installedBytesUnchanged: true }));
  }
  dispatchedWithoutProof(mismatch, 'absent');
});

test('verify rejects malformed input and identity overrides before acquiring a Store', async t => {
  const f = fixture(t), task = f.create(), input = operand(task);
  let opens = 0;
  const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {},
    taskStore(options) { opens += 1; return openStore(options); } }));
  for (const value of [null, []]) {
    await assert.rejects(session.call(value), { code: -32602 });
    assert.equal(opens, 0, 'The SDK rejects non-object arguments before the tool handler.');
  }
  const bad = [{}, { ...input, taskId: ' ' }, { ...input, requestId: '\u{1f642}'.repeat(101) },
    { ...input, expectedRevision: 0 }, { ...input, expectedRevision: 1.5 }, { ...input, expectedRevision: Number.MAX_SAFE_INTEGER + 1 },
    { ...input, assignmentId: null }, { ...input, assignmentGeneration: 1 }, { ...input, actor: B },
    { ...input, project: f.root }, { ...input, env: {} }, { ...input, operationContext: {} }, { ...input, text: 'x'.repeat(65536) }];
  for (const value of bad) {
    const result = await session.call(value);
    assert.equal(result.ok, false, JSON.stringify(value));
    assert.equal(result.error.code, 'MCP_INPUT_INVALID');
  }
  assert.equal(opens, 0);
  assert.deepEqual(f.proofs(), []);
  assert.equal(f.store.getRequest(input.requestId), null);
});

test('verify enforces holder, optional fences and actual criterion without changing tasks', async t => {
  const f = fixture(t), task = f.create(), input = operand(task);
  const session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {} }));
  const other = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: B, env: {} }));
  const modern = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {} }), 'modern');
  assert.equal(dispatchedWithoutProof(await other.call(input)).error.code, 'NOT_CURRENT_HOLDER');
  const unassigned = f.create(f.criterion, { held: false });
  assert.equal(dispatchedWithoutProof(await session.call({ taskId: unassigned.id, requestId: randomUUID() })).error.code, 'NOT_CURRENT_HOLDER');
  const manual = f.create('Inspect this manually.');
  for (const [selected, changes, code] of [
    [task, { expectedRevision: task.revision + 1 }, 'REVISION_CONFLICT'],
    [task, { assignmentId: 'another-assignment' }, 'STALE_ASSIGNMENT'],
    [manual, {}, 'UNSUPPORTED_CRITERION'],
  ]) {
    const before = f.store.events({ limit: 1000 }).items;
    for (const channel of ['CLI', 'legacy', 'modern']) {
      const request = { ...operand(selected), ...changes };
      const result = dispatchedWithoutProof(channel === 'CLI'
        ? await cli(f, selected, request) : await (channel === 'modern' ? modern : session).call(request), 'absent', channel !== 'CLI');
      assert.equal(result.error.code, code);
      if (channel === 'CLI') assert.equal(result.exitCode, 1);
      assert.deepEqual(f.store.getTask(selected.id), selected);
      assert.deepEqual(f.proofs(), []);
      noStoreReceipt(f, before, request.requestId);
    }
  }
  fs.writeFileSync(f.artifact, 'Different evidence');
  assert.equal(dispatchedWithoutProof(await session.call(input), 'absent').error.code, 'ARTIFACT_HASH_MISMATCH');
  assert.deepEqual(f.proofs(), []);
  assert.deepEqual(f.store.getTask(task.id), task);
  assert.equal(f.store.getRequest(input.requestId), null);
});

test('verify is absent from read-only and source-only discovery and calls', async t => {
  const f = fixture(t), task = f.create();
  const source = path.join(f.root, 'source-only'); fs.mkdirSync(source);
  initializeSourceProject(source, { id: 'verify-source-only' });
  for (const server of [createReadOnlyServer({ projectPath: f.root, env: {} }),
    createCallerBoundServer({ projectPath: source, actor: A, env: {} })]) {
    const session = await connect(f, server, 'modern');
    assert.equal((await session.catalogue()).some(tool => tool.name === TOOL), false);
    assert.equal((await session.call(operand(task))).error.code, 'MCP_TOOL_NOT_FOUND');
  }
  assert.deepEqual(f.proofs(), []);
});

test('CLI verify preserves exact nonblank S00 keys without recording Store requests', async t => {
  const f = fixture(t), task = f.create(), before = f.store.events({ limit: 1000 }).items;
  for (const requestId of [' verification key ø ', 'a'.repeat(129), '\u{1f642}'.repeat(100)]) {
    const result = await cli(f, task, { requestId });
    verified(f, task, result, requestId);
    noStoreReceipt(f, before, requestId);
  }
  assert.equal(f.proofs().length, 3);
});

test('CLI verify refuses malformed request keys before publishing a proof', async t => {
  const f = fixture(t), task = f.create();
  for (const requestId of ['', '   ', '\u{1f642}'.repeat(100) + 'x']) {
    const result = await cli(f, task, { requestId });
    assert.equal(result.ok, false);
    assert.equal(result.error.code, 'ARGUMENT_INVALID');
  }
  assert.deepEqual(f.proofs(), []);
});

function verificationStore(failClose) {
  return options => {
    const store = openStore(options);
    if (failClose) {
      const close = store.close;
      store.close = () => { close(); throw new Error('Store closed, cleanup failed'); };
    }
    return store;
  };
}

for (const failClose of [false, true]) test('CLI verify refuses unreportable identifiers before verification; close failure=' + failClose, async t => {
  const f = fixture(t), task = f.create(f.criterion, { id: 't' + '\u0001'.repeat(199) });
  const requestId = 'r' + '\u0001'.repeat(199);
  const response = await runCLI(['task', 'verify', task.id, '--project', f.root, '--agent-id', A.sessionUuid,
    '--request-id', requestId], { cwd: f.root, env: {}, openStore: verificationStore(failClose) });
  const result = JSON.parse(response.output);
  assert.equal(response.exitCode, 1);
  assert.equal(result.error.code, 'OUTPUT_ID_BUDGET_EXCEEDED');
  assert.equal(result.dispatched, false);
  assert.equal(result.effect, 'absent');
  assert.ok(Buffer.byteLength(response.output) <= 65536);
  assert.deepEqual(f.proofs(), []);
});

for (const failClose of [false, true]) test('CLI verify keeps a real proof at the output boundary; close failure=' + failClose, async t => {
  const f = fixture(t), task = f.create(f.criterion, { id: 't' + '\u0001'.repeat(173) });
  const requestId = 'r' + '\u0001'.repeat(108);
  const before = f.store.events({ limit: 1000 }).items;
  const result = await cli(f, task, { requestId }, { openStore: verificationStore(failClose) });
  assert.equal(result.ok, !failClose);
  if (failClose) assert.equal(result.error.code, 'STORE_CLOSE_FAILED');
  assert.equal(result.requestId, requestId);
  assert.equal(result.requestRecorded, false);
  assert.equal(result.taskId, task.id);
  assert.equal(result.revision, task.revision);
  assert.equal(result.assignmentId, task.assignment.id);
  assert.match(result.verificationRef, /^verification:[0-9a-f-]{36}$/);
  assert.equal(f.proof(result.verificationRef).taskId, task.id);
  if (!failClose) {
    assert.match(result.detail, /^details:[0-9a-f-]{36}$/);
    const full = JSON.parse(fs.readFileSync(path.join(f.profile.privateRoot, 'details', result.detail.slice(8) + '.json')));
    assert.equal(full.verificationRef, result.verificationRef);
    assert.equal(full.sha256, sha(f.content));
  }
  assert.equal(f.proofs().length, 1);
  noStoreReceipt(f, before, requestId);
});

test('verify refuses unreportable complete identities before evidence publication', async t => {
  const f = fixture(t), task = f.create(), session = await connect(f, createCallerBoundServer({ projectPath: f.root, actor: A, env: {} }), 'modern');
  assert.equal((await session.call(operand(task))).ok, true);
  const huge = f.create(f.criterion, { id: '"'.repeat(200) });
  const before = f.store.events({ limit: 1000 }).items;
  const input = { ...operand(huge), requestId: '"'.repeat(200) };
  const refused = await session.call(input, true);
  assert.equal(refused.error.code, 'MCP_TASK_OUTPUT_TOO_LARGE');
  assert.equal(refused.effect, 'absent');
  assert.equal(f.proofs().length, 1);
  noStoreReceipt(f, before, input.requestId);
});

for (const channel of ['CLI', 'MCP']) test('verify retains its original deadline during actual artifact reads: ' + channel, async t => {
  const f = fixture(t), task = f.create(), input = operand(task);
  let remaining = 30000, reads = 0;
  const operationContext = Object.freeze({ remainingMs: () => remaining });
  const inode = fs.statSync(f.artifact, { bigint: true }).ino, read = fs.readSync;
  t.mock.method(fs, 'readSync', function (...args) {
    const count = read.apply(fs, args);
    if (count > 0 && fs.fstatSync(args[0], { bigint: true }).ino === inode) { reads += 1; remaining = 0; }
    return count;
  });
  const before = f.store.events({ limit: 1000 }).items;
  const result = channel === 'CLI' ? await cli(f, task, input, { operationContext }) : await (await connect(f,
    createCallerBoundServer({ projectPath: f.root, actor: A, env: {}, createOperationContext: () => operationContext }))).call(input);
  assert.equal(reads, 1, 'The original context expires during a real selected-file read.');
  if (channel === 'MCP') dispatchedWithoutProof(result, 'unknown');
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(Object.hasOwn(result, 'verificationRef'), false);
  assert.deepEqual(f.proofs(), []);
  assert.deepEqual(f.store.getTask(task.id), task);
  noStoreReceipt(f, before, input.requestId);
});

for (const channel of ['CLI', 'MCP']) test('verify retains the actual reference after publication and deadline expiry: ' + channel, async t => {
  const f = fixture(t), task = f.create(), input = operand(task);
  let remaining = 30000, publications = 0;
  const operationContext = Object.freeze({ remainingMs: () => remaining });
  const rename = fs.renameSync, directory = path.join(f.root, '.nomera-shift', 'verifications') + path.sep;
  t.mock.method(fs, 'renameSync', function (...args) {
    const result = rename.apply(fs, args);
    if (String(args[1]).startsWith(directory) && String(args[1]).endsWith('.json')) { publications += 1; remaining = 0; }
    return result;
  });
  const result = channel === 'CLI' ? await cli(f, task, input, { operationContext }) : await (await connect(f,
    createCallerBoundServer({ projectPath: f.root, actor: A, env: {}, createOperationContext: () => operationContext }))).call(input);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(result.requestRecorded, false);
  assert.equal(result.requestId, input.requestId);
  assert.equal(result.taskId, task.id);
  assert.equal(result.revision, task.revision);
  assert.equal(f.proof(result.verificationRef).actorSessionId, A.sessionUuid);
  assert.notEqual(result.effect, 'unknown', 'The actual published proof is already known.');
  assert.equal(publications, 1);
  assert.equal(f.proofs().length, 1);
  assert.equal(f.store.getRequest(input.requestId), null);
});

test('verify preserves one real published proof through formatter and SQLite close failures', async t => {
  for (const failure of ['formatter', 'MCP-close', 'CLI-close']) {
    const f = fixture(t), task = f.create(), input = operand(task);
    let opens = 0, closes = 0;
    const acquire = options => {
      opens += 1;
      const store = openStore(options);
      return new Proxy(store, { get(target, key) {
        if (key === 'close') return () => { closes += 1; target.close(); if (failure !== 'formatter') throw new Error('Owned close failed after actual closure'); };
        return target[key];
      } });
    };
    const before = f.store.events({ limit: 1000 }).items;
    const result = failure === 'CLI-close' ? await cli(f, task, input, { openStore: acquire }) : await (await connect(f,
      createCallerBoundServer({ projectPath: f.root, actor: A, env: {}, taskStore: acquire,
        ...(failure === 'formatter' ? { taskDetailWriter() { throw new ShiftError('VERIFY_RENDER_FAILED', 'Injected rendering failure after proof'); } } : {}) }))).call(input);
    assert.equal(result.ok, false);
    assert.equal(result.error.code, failure === 'formatter' ? 'VERIFY_RENDER_FAILED' : 'STORE_CLOSE_FAILED');
    assert.equal(result.requestRecorded, false);
    assert.equal(result.committed === true, false);
    assert.equal(result.replayed, undefined);
    assert.equal(f.proof(result.verificationRef).taskId, task.id);
    assert.notEqual(result.effect, 'unknown', 'The actual published proof survives caller output and cleanup failures.');
    assert.equal(f.proofs().length, 1);
    assert.equal(opens, 1); assert.equal(closes, 1);
    noStoreReceipt(f, before, input.requestId);
  }
});
