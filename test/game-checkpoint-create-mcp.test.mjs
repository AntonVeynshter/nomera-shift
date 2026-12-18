import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCallerBoundServer, createReadOnlyServer } from '../src/mcp-server.mjs';
import { createGameTestCheckpoint } from '../src/game-test-checkpoint.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

const TOOL = 'shift_game_checkpoint_create';
const ACTOR = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'Q' };
const CONTEXT = { taskId: 't', sessionId: 's', lastStep: 'L', nextAction: 'N' };
const MAX_ID = '"\\'.repeat(127) + 'ab';
const DURATION = 1000;
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const providerSource = [
  "import fs from 'node:fs';",
  'export const gameProviderApiVersion = 1;',
  'export function createGameProvider({configuration:c}) { return {',
  "parse(){throw Object.assign(new Error('Unexpected parser'),{code:'GAME_ARGUMENTS_INVALID'});},",
  'validate(operation,args){',
  " if(operation!=='status'||!args||Object.keys(args).some(k=>!['view','offset','limit'].includes(k)))",
  "  throw Object.assign(new Error('Unexpected operation'),{code:'GAME_ARGUMENTS_INVALID'});",
  ' return {...args};',
  '},',
  'describe(){return [];},',
  'async execute(operation,args){',
  " fs.appendFileSync(c.log,JSON.stringify({operation,args})+'\\n');",
  " return {code:0,text:'status',structuredContent:{schema:'shift.game-status.v1',sessions:[]}};",
  '}',
  '}; }',
].join('\n');

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Checkpoint MCP fixture timed out.')), 15000);
    })]);
  } finally { clearTimeout(timer); }
}

function fixture(t) {
  const parentBase = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parentBase, { recursive: true });
  const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(parentBase, 'shift-checkpoint-mcp-')));
  const root = path.join(parent, 'project'), sourceRoot = path.join(parent, 'source-only');
  const privateRoot = path.join(root, '.nomera-shift');
  fs.mkdirSync(privateRoot, { recursive: true });
  const provider = path.join(root, 'provider.mjs'), log = path.join(root, 'status.jsonl');
  fs.writeFileSync(provider, providerSource);
  const profileFile = path.join(privateRoot, 'profile.json');
  fs.writeFileSync(profileFile, JSON.stringify({
    schemaVersion: 1, projectId: 'cp',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper.exe') },
    artifactRoots: ['.'],
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: { allowWaitRelease: false },
    game: { adapter: 'module', module: 'provider.mjs',
      sha256: createHash('sha256').update(providerSource).digest('hex'),
      operations: ['status'], configuration: { log } },
  }) + '\n');
  fs.mkdirSync(path.join(sourceRoot, '.nomera-shift'), { recursive: true });
  fs.writeFileSync(path.join(sourceRoot, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, kind: 'source-only', projectId: 'checkpoint-source-only',
  }) + '\n');
  const f = {
    parent, root, sourceRoot, privateRoot, profileFile, log,
    sessions: [], contexts: [], entries: [], activeNative: null, afterNative: null,
    forbidden: { store: 0, taskDetail: 0, gameCommand: 0, gameDetail: 0, deliveryCommand: 0, deliveryDetail: 0 },
  };
  f.checkpointFile = id => path.join(privateRoot, 'game-checkpoints', id + '.json');
  f.statusCalls = () => fs.existsSync(log)
    ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
  f.createOperationContext = () => {
    const clock = { elapsed: 0, expiredChecks: 0 };
    const context = createExecutionContext({ deadlineMs: DURATION }, {
      now() {
        if (clock.elapsed >= DURATION) clock.expiredChecks += 1;
        return clock.elapsed;
      },
    });
    f.contexts.push({ context, clock });
    return context;
  };
  f.creator = async (project, context, options) => {
    const current = f.contexts.at(-1);
    const entry = { project, context: structuredClone(context), options, current };
    f.entries.push(entry);
    try {
      assert.ok(current, 'The request captured one original operation context.');
      assert.equal(options.operationContext, current.context, 'The exact captured context reaches the native creator.');
      assert.deepEqual(options.actor, ACTOR, 'The launch-bound actor reaches the native service.');
      assert.equal(typeof project === 'string' ? path.resolve(project) : project.root, root);
      if (typeof project === 'object') assert.equal(project.projectId, 'cp');
      f.activeNative = entry;
      const value = await createGameTestCheckpoint(project, context, options);
      entry.value = value;
      f.afterNative?.(entry);
      return value;
    } catch (error) {
      entry.error = error;
      throw error;
    } finally { f.activeNative = null; }
  };
  f.denied = key => () => {
    f.forbidden[key] += 1;
    throw Object.assign(new Error('Unexpected checkpoint dependency: ' + key), { code: 'TEST_UNEXPECTED_DEPENDENCY' });
  };
  t.after(async () => {
    const errors = [];
    for (const close of f.sessions.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    try { fs.rmSync(parent, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Owned checkpoint MCP cleanup failed.');
  });
  return f;
}

async function connect(f, era, { caller = true, root = f.root } = {}) {
  const options = { projectPath: root, env: {}, createOperationContext: f.createOperationContext };
  const server = caller ? createCallerBoundServer({
    ...options, actor: ACTOR, gameCheckpointCreator: f.creator,
    taskStore: f.denied('store'), taskDetailWriter: f.denied('taskDetail'),
    gameCommand: f.denied('gameCommand'), gameDetailWriter: f.denied('gameDetail'),
    deliveryCommand: f.denied('deliveryCommand'), deliveryDetailWriter: f.denied('deliveryDetail'),
  }) : createReadOnlyServer(options);
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const sent = [], frames = [], pending = new Map();
  const send = wire.send.bind(wire), reply = serverWire.send.bind(serverWire);
  wire.send = (...args) => { sent.push(structuredClone(args[0])); return send(...args); };
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return reply(...args); };
  const client = new Client({ name: 'checkpoint-mcp-test', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => server, { transport: serverWire });
  f.sessions.push(async () => {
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
  const inspect = frame => {
    assert.ok(frame, 'The official SDK transport delivered a reply.');
    assert.equal(frame.error, undefined);
    assert.ok(bytes(frame) <= 2048, 'The complete actual-ID SDK frame plus LF fits 2048 bytes.');
    const result = frame.result;
    assert.equal(result.content.length, 1);
    assert.equal(result.content[0].type, 'text');
    assert.equal(Object.hasOwn(result, 'structuredContent'), false);
    assert.ok(bytes({ content: result.content, ...(Object.hasOwn(result, 'isError')
      ? { isError: result.isError } : {}) }) <= 1792);
    if (era === 'modern') {
      assert.equal(result.resultType, 'complete');
      assert.equal(result._meta?.['io.modelcontextprotocol/serverInfo']?.name, 'nomera-shift-mcp');
    } else assert.equal(Object.hasOwn(result, 'resultType'), false);
    return { frame, value: JSON.parse(result.content[0].text) };
  };
  return {
    async catalogue() {
      const tools = [];
      let cursor, pages = 0;
      do {
        assert.ok(pages++ < 100);
        const page = await bounded(client.listTools(cursor === undefined ? {} : { cursor }));
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return tools;
    },
    async call(input, id) {
      if (id === undefined) {
        const before = frames.length;
        await bounded(client.callTool({ name: TOOL, arguments: input }));
        return inspect(frames.slice(before).findLast(frame => frame.result?.content));
      }
      const template = sent.findLast(message => message.method === 'tools/call');
      assert.ok(template, 'A real official-client call supplies negotiated request metadata.');
      const response = new Promise(resolve => pending.set(id, resolve));
      try {
        await bounded(wire.send({ ...structuredClone(template), id,
          params: { ...structuredClone(template.params), name: TOOL, arguments: input } }));
        const frame = await bounded(response);
        assert.equal(frame.id, id);
        return inspect(frame);
      } finally { pending.delete(id); }
    },
  };
}

function assertNoOtherServices(f, ids) {
  assert.deepEqual(f.forbidden, {
    store: 0, taskDetail: 0, gameCommand: 0, gameDetail: 0, deliveryCommand: 0, deliveryDetail: 0,
  });
  assert.deepEqual(fs.readdirSync(f.privateRoot).sort(),
    ids.length ? ['game-checkpoints', 'profile.json'] : ['profile.json'],
    'No Store, details publication or Game/Delivery admission files are created.');
  if (ids.length) assert.deepEqual(fs.readdirSync(path.join(f.privateRoot, 'game-checkpoints')).sort(),
    ids.map(id => id + '.json').sort());
  assert.equal(fs.existsSync(path.join(f.root, 'missing-helper.exe')), false);
}

function assertCreated(reply, entry, requestId) {
  assert.notEqual(reply.frame.result.isError, true, JSON.stringify(reply.value));
  assert.ok(entry.value, 'The delegated real native call returned its own result.');
  const full = { ...entry.value, requestId };
  const neutral = { content: [{ type: 'text', text: JSON.stringify(full) }] };
  const fullFrame = { ...reply.frame, result: { ...reply.frame.result, ...neutral } };
  delete fullFrame.result.isError;
  const fullFits = bytes(neutral) <= 1792 && bytes(fullFrame) <= 2048;
  if (fullFits) {
    assert.deepEqual(reply.value, full, 'A fitting native result must be returned without shortening.');
    return;
  }
  const value = reply.value;
  assert.equal(value.ok, true);
  assert.equal(value.kind, 'game-test-checkpoint-created');
  assert.equal(value.reference, entry.value.reference);
  assert.equal(value.replayed, entry.value.replayed);
  assert.equal(value.requestId, requestId);
  assert.equal(value.shortened, true);
  assert.equal(value.nativeControlTransferred, false);
  assert.equal(value.taskAssignmentVerified, false);
  assert.match(value.next, /game checkpoint show/);
  assert.equal(Object.hasOwn(value, 'checkpoint'), false);
  assert.equal(Object.hasOwn(value, 'detail'), false, 'The native complete reference is the recovery path.');
}

for (const era of ['legacy', 'modern']) {
  test('MCP checkpoint create shares real native success, replay and conflict with bounded complete references: ' + era,
    { timeout: 30000 }, async t => {
      const f = fixture(t), session = await connect(f, era);
      const id = randomUUID();
      const first = await session.call({ requestId: id, context: CONTEXT });
      assert.equal(f.entries.length, 1);
      assertCreated(first, f.entries[0], id);
      const original = fs.readFileSync(f.checkpointFile(id));
      const stored = JSON.parse(original.toString('utf8'));
      assert.deepEqual(stored.recordedBy, ACTOR);
      assert.deepEqual(stored.reported, { ...CONTEXT, notes: '', claimedBuild: null, evidence: [] });
      assert.equal(f.statusCalls().length, 1);
      assert.deepEqual(f.statusCalls()[0], { operation: 'status', args: { view: 'sessions', offset: 0, limit: 8 } });

      const replay = await session.call({
        requestId: id, context: { ...CONTEXT, notes: '', claimedBuild: null, evidence: [] },
      });
      assert.equal(f.entries.length, 2);
      assertCreated(replay, f.entries[1], id);
      assert.equal(replay.value.replayed, true);
      assert.equal(replay.value.reference, first.value.reference);
      assert.equal(f.statusCalls().length, 1, 'Replay does not request another provider observation.');
      assert.deepEqual(fs.readFileSync(f.checkpointFile(id)), original);

      const conflict = await session.call({ requestId: id, context: { ...CONTEXT, nextAction: 'Changed action' } });
      assert.equal(f.entries.length, 3);
      assert.equal(conflict.frame.result.isError, true);
      assert.equal(conflict.value.error.code, 'GAME_CHECKPOINT_CONFLICT');
      assert.equal(conflict.value.error.details.requestId, id);
      assert.equal(conflict.value.error.details.createInvoked, true);
      assert.equal(conflict.value.error.details.retryOperation, false);
      assert.equal(f.statusCalls().length, 1);
      assert.deepEqual(fs.readFileSync(f.checkpointFile(id)), original);

      assert.equal(Buffer.byteLength(JSON.stringify(MAX_ID), 'utf8'), 512);
      const longId = randomUUID();
      const longContext = { ...CONTEXT,
        lastStep: 'L'.repeat(1000), nextAction: 'N'.repeat(1000),
        notes: 'Ø😀 "\\\\\r\n\t'.repeat(300),
        evidence: [{ ref: 'reported-only:' + 'e'.repeat(1400), sha256: 'A'.repeat(64) }],
      };
      const long = await session.call({ requestId: longId, context: longContext }, MAX_ID);
      assert.equal(f.entries.length, 4);
      assertCreated(long, f.entries[3], longId);
      assert.equal(long.value.shortened, true);
      assert.match(long.value.reference, new RegExp('^game-checkpoint:' + longId + ':[a-f0-9]{64}$'));
      const longRecord = JSON.parse(fs.readFileSync(f.checkpointFile(longId), 'utf8'));
      assert.equal(long.value.reference, 'game-checkpoint:' + longId + ':' + longRecord.sha256);
      assert.equal(longRecord.reported.notes, longContext.notes);
      assert.equal(longRecord.reported.evidence[0].sha256, 'a'.repeat(64));
      assert.equal(f.statusCalls().length, 2);
      assertNoOtherServices(f, [id, longId]);
    });

  test('MCP checkpoint create keeps mode and closed-input authority boundaries: ' + era,
    { timeout: 30000 }, async t => {
      const f = fixture(t), bound = await connect(f, era);
      const readonly = await connect(f, era, { caller: false });
      const sourceRead = await connect(f, era, { caller: false, root: f.sourceRoot });
      const sourceCaller = await connect(f, era, { root: f.sourceRoot });
      const definition = (await bound.catalogue()).find(tool => tool.name === TOOL);
      assert.ok(definition);
      assert.equal(definition.annotations.readOnlyHint, false);
      assert.equal(definition.annotations.idempotentHint, true);
      assert.equal(definition.inputSchema.additionalProperties, false);
      assert.deepEqual(Object.keys(definition.inputSchema.properties).sort(), ['context', 'requestId']);
      assert.deepEqual([...definition.inputSchema.required].sort(), ['context', 'requestId']);
      assert.equal(definition.inputSchema.properties.context.additionalProperties, false);
      for (const session of [readonly, sourceRead, sourceCaller]) {
        assert.equal((await session.catalogue()).some(tool => tool.name === TOOL), false);
        const absent = await session.call({ requestId: randomUUID(), context: CONTEXT });
        assert.equal(absent.frame.result.isError, true);
        assert.equal(absent.value.error.code, 'MCP_TOOL_NOT_FOUND');
      }
      assert.equal(f.entries.length, 0);
      const valid = { requestId: randomUUID(), context: CONTEXT };
      const structural = [
        {}, { context: CONTEXT }, { requestId: valid.requestId },
        { ...valid, requestId: 'not-a-uuid' }, { ...valid, context: [] },
        { ...valid, actor: { sessionUuid: randomUUID(), name: 'FORGED_ACTOR' } },
        { ...valid, projectPath: f.sourceRoot }, { ...valid, operationContext: { deadlineMs: 60000 } },
        { ...valid, gameCheckpointCreator: 'caller-supplied' }, { ...valid, maxOutputBytes: 65536 },
        { ...valid, context: { ...CONTEXT, actor: ACTOR } },
        { ...valid, context: { ...CONTEXT, projectPath: f.sourceRoot } },
        { ...valid, context: { ...CONTEXT, unknownField: true } },
        { ...valid, context: { ...CONTEXT, taskId: 5 } },
        { ...valid, context: { ...CONTEXT, lastStep: 'L'.repeat(4097) } },
        { ...valid, context: { ...CONTEXT, evidence: [{ ref: 'report', unknownField: true }] } },
        { ...valid, context: { ...CONTEXT, evidence: [{ ref: 'report', sha256: 'not-a-digest' }] } },
        { ...valid, context: { ...CONTEXT, evidence: Array.from({ length: 33 }, () => ({ ref: 'report' })) } },
      ];
      for (const invalid of structural) {
        const refused = await bound.call(invalid);
        assert.equal(refused.frame.result.isError, true);
        assert.equal(refused.value.error.code, 'MCP_INPUT_INVALID');
      }
      assert.equal(f.entries.length, 0, 'Closed/type/schema refusals occur before the trusted creator.');

      // Exact UTF-8 and normalized-object budgets belong to the native API,
      // whose own validation must run once before profile/status/publication.
      const nativeLimitCases = [
        { ...CONTEXT, notes: '😀'.repeat(2049) },
        { ...CONTEXT, evidence: Array.from({ length: 17 }, () => ({ ref: 'e'.repeat(2000) })) },
      ];
      const read = fs.readFileSync;
      let nativeProfileReads = 0;
      const hook = t.mock.method(fs, 'readFileSync', function (file, ...args) {
        if (f.activeNative && typeof file === 'string' && path.resolve(file) === f.profileFile) nativeProfileReads += 1;
        return read.call(this, file, ...args);
      });
      try {
        for (const context of nativeLimitCases) {
          const before = f.entries.length;
          const id = randomUUID();
          const refused = await bound.call({ requestId: id, context });
          assert.equal(f.entries.length, before + 1, 'One real native validation, not duplicated business policy.');
          assert.equal(refused.frame.result.isError, true);
          assert.equal(refused.value.error.code, 'GAME_CHECKPOINT_ARGUMENTS_INVALID');
          assert.equal(refused.value.error.details.requestId, id);
          assert.equal(refused.value.error.details.createInvoked, true);
          assert.equal(refused.value.error.details.retryOperation, false);
        }
      } finally { hook.mock.restore(); }
      assert.equal(nativeProfileReads, 0);
      assert.deepEqual(f.statusCalls(), []);
      assertNoOtherServices(f, []);
    });

  test('MCP checkpoint retains a known native result when the original clock expires after native return: ' + era,
    { timeout: 30000 }, async t => {
      const f = fixture(t);
      f.afterNative = entry => { entry.current.clock.elapsed = DURATION; };
      const session = await connect(f, era), id = randomUUID();
      const reply = await session.call({ requestId: id, context: CONTEXT });
      assert.equal(f.entries.length, 1);
      assertCreated(reply, f.entries[0], id);
      assert.equal(reply.value.replayed, false);
      assert.equal(reply.value.reference, f.entries[0].value.reference);
      assert.equal(f.entries[0].current.clock.elapsed, DURATION);
      assert.equal(f.statusCalls().length, 1);
      const record = JSON.parse(fs.readFileSync(f.checkpointFile(id), 'utf8'));
      assert.equal(reply.value.reference, 'game-checkpoint:' + id + ':' + record.sha256);
      assertNoOtherServices(f, [id]);
    });

  test('MCP checkpoint preserves real publication facts after rename expiry without inventing success: ' + era,
    { timeout: 30000 }, async t => {
      const f = fixture(t), session = await connect(f, era), id = randomUUID();
      const finalFile = f.checkpointFile(id);
      // Prime the negotiated official-client call metadata without entering native create.
      const invalid = await session.call({});
      assert.equal(invalid.value.error.code, 'MCP_INPUT_INVALID');
      assert.equal(f.entries.length, 0);
      const rename = fs.renameSync;
      let publications = 0;
      const hook = t.mock.method(fs, 'renameSync', function (from, to) {
        const value = rename.call(this, from, to);
        if (typeof to === 'string' && path.resolve(to) === finalFile) {
          publications += 1;
          assert.ok(f.activeNative);
          f.activeNative.current.clock.elapsed = DURATION;
        }
        return value;
      });
      let reply;
      try { reply = await session.call({ requestId: id, context: CONTEXT }, MAX_ID); }
      finally { hook.mock.restore(); }
      assert.equal(publications, 1, 'The genuine immutable-publication rename completed.');
      assert.equal(f.entries.length, 1);
      assert.equal(f.entries[0].error?.code, 'GAME_CHECKPOINT_SAVE_UNVERIFIED');
      assert.equal(reply.frame.result.isError, true);
      assert.equal(reply.value.ok, false);
      assert.equal(reply.value.error.code, 'GAME_CHECKPOINT_SAVE_UNVERIFIED');
      const details = reply.value.error.details;
      assert.equal(details.requestId, id);
      assert.equal(details.createInvoked, true);
      assert.equal(details.retryOperation, false);
      assert.equal(details.checkpointPublished, true);
      assert.match(details.reference, new RegExp('^game-checkpoint:' + id + ':[a-f0-9]{64}$'));
      const record = JSON.parse(fs.readFileSync(finalFile, 'utf8'));
      assert.equal(details.reference, 'game-checkpoint:' + id + ':' + record.sha256);
      assert.equal(details.reference, f.entries[0].error.details.reference);
      assert.equal(f.statusCalls().length, 1);
      assertNoOtherServices(f, [id]);
    });
}
