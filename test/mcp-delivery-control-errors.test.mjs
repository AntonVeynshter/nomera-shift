// Nominal M12 controls through the actual Delivery consumer, MCP adapter and SDK.
// Source-only preparation: no provider process, Store or other test module is used.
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
import { createDeliveryMcpAdapter } from '../src/mcp-delivery-adapter.mjs';
import { createDeliveryCommand } from '../src/delivery.mjs';
import { createExecutionContext, requireExecutionBudget } from '../src/execution-context.mjs';
import { initializeProject, loadProject } from '../src/profile-composition.mjs';
import { ShiftError } from '../src/errors.mjs';
import { VERSION } from '../src/version.mjs';

const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Delivery control fixture' };
const SERVER_INFO = { name: 'nomera-shift-mcp', version: VERSION };
const RPC_ID = 'x'.repeat(510);
const size = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const samePath = (a, b) => process.platform === 'win32' ? String(a).toLowerCase() === String(b).toLowerCase() : a === b;

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-delivery-control-')));
  assert.equal(fs.realpathSync.native(path.dirname(root)), parent);
  initializeProject(root, { id: 'delivery-control-fixture' });
  const key = 'deliveryControl_' + randomUUID().replaceAll('-', '');
  const state = {
    now: 0, mode: '', operationContext: null, commands: 0, loads: 0, imports: 0,
    effects: 0, details: 0, contexts: [], loadContexts: [], request: null, providerContext: null,
    execute: () => ({ code: 0, text: 'One owned Delivery result.' }),
  };
  globalThis[key] = state;
  const cleanup = [];
  t.after(async () => {
    try { for (const close of cleanup.reverse()) await close(); }
    finally { delete globalThis[key]; fs.rmSync(root, { recursive: true, force: true }); }
  });
  const module = path.join(root, 'provider.mjs');
  const source = [
    'const state = globalThis[' + JSON.stringify(key) + '];',
    'export const deliveryApiVersion = 1;',
    'export function executeDelivery(request, context) {',
    '  state.effects++; state.request = request; state.providerContext = context;',
    '  return state.execute(request, context);',
    '}',
    '',
  ].join('\n');
  fs.writeFileSync(module, source);
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const original = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  fs.writeFileSync(profileFile, JSON.stringify({ ...original, delivery: {
    adapter: 'module', module, sha256: createHash('sha256').update(source).digest('hex'),
    operations: ['release-prepare'], configuration: { fixture: true },
  } }) + '\n');
  const profile = loadProject(root, { capability: 'delivery', resolveTaskHelper: false, resolveArtifactRoots: false });
  const input = { requestId: randomUUID() };
  const makeContext = () => {
    state.now = 0;
    state.operationContext = createExecutionContext({ deadlineMs: 10 }, { now: () => state.now });
    return state.operationContext;
  };
  makeContext();
  const command = createDeliveryCommand({
    loadCurrentProfile(selectedRoot, runtime) {
      state.loads++;
      state.loadContexts.push(runtime.operationContext);
      assert.equal(selectedRoot, root);
      assert.equal(runtime.operationContext, state.operationContext);
      assert.deepEqual(Object.keys(runtime), ['operationContext']);
      // A real lower-level M12 validation refusal, not a fabricated error code.
      if (state.mode === 'deadline-invalid') createExecutionContext({ deadlineMs: 0 });
      return loadProject(selectedRoot,
        { capability: 'delivery', resolveTaskHelper: false, resolveArtifactRoots: false }, runtime);
    },
    importModule(url) { state.imports++; return import(url); },
  });
  const run = (selected, operation, raw, options) => {
    state.commands++;
    state.contexts.push(options.operationContext);
    assert.equal(options.operationContext, state.operationContext);
    assert.deepEqual(options.actor, ACTOR);
    if (state.mode === 'expired') state.now = 10;
    if (state.mode === 'invalid-clock') state.now = NaN;
    return command(selected, operation, raw, options);
  };
  const noDetails = () => { state.details++; throw new Error('Unexpected detail I/O.'); };
  const adapter = createDeliveryMcpAdapter({
    actor: ACTOR, serverInfo: SERVER_INFO,
    isDeliveryError: error => error instanceof ShiftError,
    runDeliveryCommand: (selected, operation, raw, options) =>
      run(selected, operation, raw, { ...options, operationContext: state.operationContext }),
    detailWriter: noDetails, readDetailPage: noDetails,
  });
  return { root, profile, input, profileFile, state, cleanup, makeContext, run, noDetails, adapter };
}

function payload(result) {
  assert.equal(result.isError, true);
  assert.equal(result.content.length, 1);
  assert.deepEqual(Object.keys(result.content[0]).sort(), ['text', 'type']);
  assert.equal(result.content[0].type, 'text');
  assert.ok(size(result) <= 1792);
  assert.equal(Buffer.byteLength(JSON.stringify(RPC_ID)), 512);
  // Include the actual fixed modern metadata and a maximum admitted RPC ID.
  const frame = { jsonrpc: '2.0', id: RPC_ID, result: {
    ...result, resultType: 'complete', _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO },
  } };
  assert.ok(size(frame) <= 2048, JSON.stringify(frame));
  return JSON.parse(result.content[0].text);
}
function refusal(value, code, input) {
  assert.equal(value.ok, false);
  assert.equal(value.error.code, code, JSON.stringify(value));
  assert.equal(value.error.details.operation, 'release-prepare');
  assert.equal(value.error.details.requestId, input.requestId);
  assert.equal(value.error.details.jobId, 'rj1_' + input.requestId.replaceAll('-', ''));
  assert.equal(value.error.details.providerCalled, false);
  assert.equal(value.error.details.moduleImportEntered, false);
  assert.equal(value.error.details.retryOperation, false);
  assert.equal(Object.hasOwn(value.error.details, 'operationOutcome'), false);
  assert.equal(Object.hasOwn(value.error.details, 'detail'), false);
}
const CONTROLS = [
  ['expired', 'RUN_DEADLINE_EXCEEDED'],
  ['invalid-clock', 'RUN_CONTEXT_INVALID'],
  ['deadline-invalid', 'RUN_DEADLINE_INVALID'],
];

test('Delivery MCP adapter preserves genuine M12 controls and original recovery identifiers',
  { concurrency: false }, async t => {
    for (const [mode, code] of CONTROLS) {
      const f = fixture(t);
      f.state.mode = mode;
      const result = await f.adapter.execute(f.profile, 'release-prepare', f.input, RPC_ID);
      refusal(payload(result), code, f.input);
      assert.equal(f.state.commands, 1);
      assert.deepEqual(f.state.contexts, [f.state.operationContext]);
      assert.equal(f.state.loads, mode === 'deadline-invalid' ? 1 : 0);
      assert.equal(f.state.imports, 0);
      assert.equal(f.state.effects, 0);
      assert.equal(f.state.details, 0);
    }
  });

test('Delivery MCP adapter refuses nonnominal RUN-code lookalikes',
  { concurrency: false }, async t => {
    const f = fixture(t);
    let entered = 0;
    for (const [, code] of CONTROLS) {
      const adapter = createDeliveryMcpAdapter({
        actor: ACTOR, serverInfo: SERVER_INFO,
        isDeliveryError: error => error instanceof ShiftError,
        runDeliveryCommand() {
          entered++;
          throw Object.assign(new Error('Untrusted message must not become public.'), { code });
        },
        detailWriter: f.noDetails, readDetailPage: f.noDetails,
      });
      const value = payload(await adapter.execute(f.profile, 'release-prepare', f.input, RPC_ID));
      assert.equal(value.error.code, 'MCP_DELIVERY_EXECUTION_FAILED');
      assert.equal(value.error.details.requestId, f.input.requestId);
      assert.equal(value.error.details.jobId, 'rj1_' + f.input.requestId.replaceAll('-', ''));
      assert.equal(value.error.details.providerCalled, null);
      assert.equal(value.error.details.retryOperation, false);
      assert.equal(JSON.stringify(value).includes('Untrusted message'), false);
    }
    assert.equal(entered, 3);
    assert.equal(f.state.loads, 0);
    assert.equal(f.state.imports, 0);
    assert.equal(f.state.effects, 0);
    assert.equal(f.state.details, 0);
  });

test('Delivery MCP adapter preserves real post-entry unknown outcome over its RUN cause',
  { concurrency: false }, async t => {
    const f = fixture(t);
    f.state.execute = () => {
      f.state.now = 10;
      requireExecutionBudget(f.state.operationContext);
    };
    const value = payload(await f.adapter.execute(f.profile, 'release-prepare', f.input, RPC_ID));
    assert.equal(value.error.code, 'DELIVERY_OPERATION_OUTCOME_UNKNOWN');
    assert.equal(value.error.details.requestId, f.input.requestId);
    assert.equal(value.error.details.jobId, 'rj1_' + f.input.requestId.replaceAll('-', ''));
    assert.equal(value.error.details.providerCalled, true);
    assert.equal(value.error.details.moduleImportEntered, true);
    assert.equal(value.error.details.dispatchResultReceived, false);
    assert.equal(value.error.details.operationOutcome, 'unknown');
    assert.equal(value.error.details.retryOperation, false);
    assert.deepEqual(f.state.loadContexts, [f.state.operationContext, f.state.operationContext]);
    assert.deepEqual(f.state.request, { operation: 'release-prepare', input: f.input });
    assert.equal(Object.hasOwn(f.state.providerContext, 'operationContext'), false);
    assert.equal(f.state.commands, 1);
    assert.equal(f.state.loads, 2);
    assert.equal(f.state.imports, 1);
    assert.equal(f.state.effects, 1);
    assert.equal(f.state.details, 0);
  });

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Owned Delivery control fixture timed out.')), 15000);
    })]);
  } finally { clearTimeout(timer); }
}
async function connect(f, era) {
  const requestContexts = [];
  const server = createCallerBoundServer({
    projectPath: f.root, actor: ACTOR, env: {},
    deliveryCommand: f.run, deliveryDetailWriter: f.noDetails, deliveryDetailReader: f.noDetails,
    createOperationContext() {
      const context = f.makeContext();
      requestContexts.push(context);
      return context;
    },
  });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const incoming = [], outgoing = [];
  const send = wire.send.bind(wire), reply = serverWire.send.bind(serverWire);
  wire.send = (...args) => { outgoing.push(structuredClone(args[0])); return send(...args); };
  serverWire.send = (...args) => { incoming.push(structuredClone(args[0])); return reply(...args); };
  const client = new Client({ name: 'delivery-control-consumer', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  let serving, closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { await bounded(client.close()); }
    finally {
      try { if (serving) await bounded(serving.close()); else await bounded(server.close()); }
      finally { try { await wire.close(); } finally { await serverWire.close(); } }
    }
  };
  f.cleanup.push(close);
  serving = await serveStdio(() => server, { transport: serverWire });
  await bounded(client.connect(wire));
  assert.equal(client.getProtocolEra(), era);
  if (era === 'modern') assert.equal(client.getNegotiatedProtocolVersion(), '2026-07-28');
  else assert.equal(incoming.find(message => message.result?.serverInfo)?.result.protocolVersion, '2025-11-25');
  return {
    requestContexts,
    async call() {
      const startIncoming = incoming.length, startOutgoing = outgoing.length;
      const value = await bounded(client.callTool({ name: 'shift_release_prepare', arguments: f.input }));
      const requests = outgoing.slice(startOutgoing).filter(message => message.method === 'tools/call');
      assert.equal(requests.length, 1, 'One actual MCP request without retry.');
      const frames = incoming.slice(startIncoming).filter(message => message.id === requests[0].id);
      assert.equal(frames.length, 1, 'One actual response, not a duplicate observer callback.');
      const frame = frames[0];
      assert.equal(frame.error, undefined);
      assert.ok(size(frame) <= 2048, JSON.stringify(frame));
      if (era === 'modern') {
        assert.equal(frame.result.resultType, 'complete');
        assert.deepEqual(frame.result._meta?.['io.modelcontextprotocol/serverInfo'], SERVER_INFO);
      }
      assert.equal(frame.result.isError, true);
      assert.equal(value.isError, true);
      assert.deepEqual(value.content, frame.result.content);
      assert.equal(frame.result.content.length, 1);
      assert.deepEqual(Object.keys(frame.result.content[0]).sort(), ['text', 'type']);
      assert.equal(Object.hasOwn(frame.result, 'structuredContent'), false);
      return JSON.parse(frame.result.content[0].text);
    },
  };
}

for (const era of ['legacy', 'modern']) {
  test('Delivery MCP preserves genuine scope-phase execution controls: ' + era,
    { timeout: 45000, concurrency: false }, async t => {
      const f = fixture(t), session = await connect(f, era);
      const originalProfile = fs.readFileSync(f.profileFile);
      for (const [mode, code] of CONTROLS.slice(0, 2)) {
        const realpath = fs.realpathSync.native, open = fs.openSync;
        let rootReads = 0, profileOpens = 0;
        const probes = [
          t.mock.method(fs.realpathSync, 'native', (file, ...args) => {
            const actual = realpath(file, ...args);
            if (samePath(file, f.root)) {
              rootReads++;
              f.state.now = mode === 'expired' ? 10 : NaN;
            }
            return actual;
          }),
          t.mock.method(fs, 'openSync', (file, ...args) => {
            if (samePath(file, f.profileFile)) profileOpens++;
            return open(file, ...args);
          }),
        ];
        let value;
        try { value = await session.call(); }
        finally { for (const probe of probes) probe.mock.restore(); }
        refusal(value, code, f.input);
        assert.equal(rootReads, 1, 'Cut off after the actual root read, before another scope phase.');
        assert.equal(profileOpens, 0);
      }
      assert.equal(session.requestContexts.length, 2);
      assert.equal(f.state.commands, 0);
      assert.equal(f.state.loads, 0);
      assert.equal(f.state.imports, 0);
      assert.equal(f.state.effects, 0);
      assert.equal(f.state.details, 0);
      assert.deepEqual(fs.readFileSync(f.profileFile), originalProfile);
    });

  test('Delivery MCP relays the original context into genuine consumer refusals: ' + era,
    { timeout: 45000, concurrency: false }, async t => {
      const f = fixture(t), session = await connect(f, era);
      for (const [mode, code] of CONTROLS) {
        f.state.mode = mode;
        refusal(await session.call(), code, f.input);
        assert.equal(f.state.contexts.at(-1), session.requestContexts.at(-1));
      }
      assert.equal(session.requestContexts.length, 3);
      assert.deepEqual(f.state.contexts, session.requestContexts);
      assert.equal(f.state.commands, 3);
      assert.equal(f.state.loads, 1);
      assert.deepEqual(f.state.loadContexts, [session.requestContexts[2]]);
      assert.equal(f.state.imports, 0);
      assert.equal(f.state.effects, 0);
      assert.equal(f.state.details, 0);
    });
}
