import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createReadOnlyServer, MCP_APPLICATION_RESULT_BYTES } from '../src/mcp-server.mjs';
import { VERSION } from '../src/version.mjs';

const TOOL = 'shift_game_capabilities';
const PROJECT = 'game-capabilities-mcp-fixture';
const PRIVATE = 'SYNTHETIC_PRIVATE_GAME_METADATA_5774';
const OPERATIONS = [
  'builds', 'status', 'owner-status', 'owner-claim', 'compare', 'run-report', 'start', 'attach', 'observe',
  'snapshot', 'input', 'focus', 'ping', 'capture', 'logs', 'memory', 'stop', 'close-abandoned',
];
const SOURCE_TOOLS = ['shift_doctor', 'shift_source_read', 'shift_source_list', 'shift_source_find', 'shift_source_paths'];
const ORDINARY_TOOLS = [...SOURCE_TOOLS, 'shift_roles_list', 'shift_roles_show', 'shift_roles_next',
  'shift_usage_status', 'shift_usage_summary', 'shift_usage_page', 'shift_usage_compare',
  'shift_tasks_list', 'shift_agents_census', TOOL, 'shift_tasks_show', 'shift_requests_show', 'shift_history', 'shift_command_check', 'shift_deployments', 'shift_tasks_next', 'shift_tasks_acceptance', 'shift_tasks_text', 'shift_details_show'];
const FIXED = {
  MCP_INPUT_INVALID: 'The tool arguments do not match its closed input schema.',
  MCP_TOOL_NOT_FOUND: 'This MCP server does not provide the requested tool.',
  MCP_PROJECT_CHANGED: 'The selected project identity changed. Restart the server for the intended project.',
  MCP_OUTPUT_TOO_LARGE: 'A complete result item cannot fit the MCP output budget.',
  GAME_NOT_CONFIGURED: 'Configure a trusted game provider for the selected project.',
  GAME_PROFILE_CHANGED: 'The project game policy changed during capability discovery.',
  GAME_PROVIDER_CHANGED: 'The configured game provider no longer matches its pinned entry.',
  GAME_PROVIDER_RESULT_INVALID: 'The configured game provider returned invalid capability metadata.',
  GAME_PROVIDER_FAILED: 'The game provider failed.',
};
const NEXT = {
  GAME_NOT_CONFIGURED: 'Ask the project owner to configure a trusted game provider.',
  GAME_PROFILE_CHANGED: 'Check the current project policy before another action.',
  GAME_PROVIDER_CHANGED: 'Ask the owner to verify the installed package and its pin.',
  GAME_PROVIDER_FAILED: 'Check the provider logs and its local dependencies before another action.',
  GAME_PROVIDER_RESULT_INVALID: 'Check the provider logs and result format.',
};
const QUALIFICATION = 'Configured operations do not prove native readiness or platform support.';
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const rpcIdBytes = id => Buffer.byteLength(JSON.stringify(id), 'utf8');
const sha = value => createHash('sha256').update(value).digest('hex');
const textResult = (value, isError = false) => ({
  content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError ? { isError: true } : {}),
});
const modernFrame = (result, id) => ({
  jsonrpc: '2.0', id, result: { ...result, resultType: 'complete',
    _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'nomera-shift-mcp', version: VERSION } } },
});

function definitions() {
  return [
    { operation: 'status', description: 'Read synthetic status metadata.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false }, writes: false },
    { operation: 'start', description: 'Describe a synthetic start; do not execute it.',
      inputSchema: { type: 'object', properties: {
        agentId: { type: 'string' }, sessionId: { type: 'string' },
      }, required: ['agentId', 'sessionId'], additionalProperties: false }, writes: true },
  ];
}

// This trusted fixture module has real import/factory/describe boundaries.
// Its only observations are in-memory counters; execution methods are traps.
function providerSource() {
  return [
    'export const gameProviderApiVersion = 1;',
    'export async function createGameProvider(context) {',
    '  const state = globalThis[Symbol.for(context.configuration.counterKey)];',
    '  if (!state) throw new Error("Missing owned Game fixture state.");',
    '  state.factories++; state.contexts.push(structuredClone(context));',
    '  return {',
    '    parse() { state.parse++; throw new Error("Capabilities reached parse."); },',
    '    validate() { state.validate++; throw new Error("Capabilities reached validate."); },',
    '    execute() { state.execute++; throw new Error("Capabilities reached execute."); },',
    '    describe(operation) {',
    '      state.describes.push(operation === undefined ? null : operation);',
    '      if (context.configuration.mode === "throw") {',
    '        const error = new Error(state.privateValue);',
    '        error.code = "SOURCE_READ_CREDENTIAL_CONTENT";',
    '        error.details = { private: state.privateValue }; error.stack = state.privateValue;',
    '        error.phase = "dispatch"; error.originalCode = "PRIVATE_GAME_ORIGINAL";',
    '        error.dispatchResultReceived = true; throw error;',
    '      }',
    '      if (context.configuration.mode === "invalid") return undefined;',
    '      const result = structuredClone(state.definitions)',
    '        .filter(row => operation === undefined || row.operation === operation);',
    '      if (context.configuration.mode === "large")',
    '        result[0].description = "\\u00d8\\u{1f600}\\"\\\\".repeat(1000);',
    '      if (state.afterDescribe) state.afterDescribe();',
    '      return result;',
    '    }',
    '  };',
    '}',
    '',
  ].join('\n');
}

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-game-capabilities-mcp-')));
  const cleanups = [];
  const counterKey = 'shift-game-capabilities:' + root;
  t.after(async () => {
    const errors = [];
    for (const close of cleanups.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    delete globalThis[Symbol.for(counterKey)];
    try { fs.rmSync(root, { recursive: true, force: true }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Owned Game capabilities MCP cleanup failed.');
  });
  const projectRoot = path.join(root, 'ordinary'), sourceRoot = path.join(root, 'source-only');
  fs.mkdirSync(path.join(projectRoot, '.nomera-shift'), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, 'artifacts'));
  fs.mkdirSync(path.join(sourceRoot, '.nomera-shift'), { recursive: true });
  const helper = path.join(root, 'synthetic-helper.exe');
  const helperBytes = Buffer.from('Synthetic locator only; never execute this file.\n');
  fs.writeFileSync(helper, helperBytes, { flag: 'wx' });
  const moduleFile = path.join(projectRoot, 'provider.mjs');
  const moduleBytes = Buffer.from(providerSource());
  fs.writeFileSync(moduleFile, moduleBytes, { flag: 'wx' });
  const profile = {
    schemaVersion: 1, projectId: PROJECT,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: helper, helperSha256: sha(helperBytes) },
    artifactRoots: ['artifacts'],
    game: { adapter: 'module', module: 'provider.mjs', sha256: sha(moduleBytes),
      operations: ['status'], configuration: { counterKey } },
  };
  const profileFile = path.join(projectRoot, '.nomera-shift', 'profile.json');
  const profileBytes = Buffer.from(JSON.stringify(profile) + '\n');
  fs.writeFileSync(profileFile, profileBytes, { flag: 'wx' });
  fs.writeFileSync(path.join(sourceRoot, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, kind: 'source-only', projectId: 'game-capabilities-source-only',
  }) + '\n', { flag: 'wx' });
  const state = { factories: 0, describes: [], parse: 0, validate: 0, execute: 0,
    contexts: [], definitions: definitions(), privateValue: PRIVATE, afterDescribe: null };
  globalThis[Symbol.for(counterKey)] = state;
  return { root, projectRoot, sourceRoot, helper, helperBytes, moduleFile, moduleBytes,
    profile, profileFile, profileBytes, state, cleanups,
    dbPath: path.join(projectRoot, '.nomera-shift', 'coordination.sqlite'),
    detailsPath: path.join(projectRoot, '.nomera-shift', 'details') };
}

function normalized(file) {
  if (typeof file !== 'string') return null;
  const value = path.resolve(file);
  return process.platform === 'win32' ? value.toLowerCase() : value;
}
function guardSubprocesses() {
  const calls = [], names = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const originals = new Map(names.map(name => [name, childProcess[name]]));
  let restored = false;
  for (const name of names) childProcess[name] = () => {
    calls.push(name);
    throw new Error('Game capabilities must not start a helper or native child.');
  };
  syncBuiltinESMExports();
  return { calls, restore() {
    if (restored) return;
    restored = true;
    for (const [name, original] of originals) childProcess[name] = original;
    syncBuiltinESMExports();
  } };
}
function guardAuthorityAndDetails(f) {
  const names = ['lstatSync', 'statSync', 'openSync', 'readFileSync', 'writeFileSync',
    'appendFileSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'rmSync'];
  const originals = new Map(names.map(name => [name, fs[name]]));
  const denied = [f.helper, f.dbPath, f.detailsPath].map(normalized);
  const forbidden = [];
  let absentDbPathChecks = 0, restored = false;
  for (const [name, original] of originals) fs[name] = function (file, ...args) {
    const resolved = normalized(file);
    if (name === 'lstatSync' && resolved === normalized(f.dbPath)) {
      // Record any unrelated task-storage metadata access during discovery.
      try { original.call(fs, file, ...args); }
      catch (error) {
        if (error?.code === 'ENOENT') absentDbPathChecks++;
        throw error;
      }
      forbidden.push(name);
      throw new Error('The owned synthetic database path must remain absent.');
    }
    const destinations = name === 'renameSync' ? [resolved, normalized(args[0])] : [resolved];
    if (destinations.some(value => value && denied.some(target =>
      value === target || value.startsWith(target + path.sep)))) {
      forbidden.push(name);
      throw new Error('Capabilities attempted helper, task-store or detail access.');
    }
    return original.call(fs, file, ...args);
  };
  syncBuiltinESMExports();
  return { forbidden, get absentDbPathChecks() { return absentDbPathChecks; }, restore() {
    if (restored) return;
    restored = true;
    for (const [name, original] of originals) fs[name] = original;
    syncBuiltinESMExports();
  } };
}
async function withoutProjectReads(f, operation) {
  const names = ['lstatSync', 'statSync', 'openSync', 'readFileSync'];
  const originals = new Map(names.map(name => [name, fs[name]]));
  const reads = [], root = normalized(f.root);
  for (const [name, original] of originals) fs[name] = function (file, ...args) {
    const resolved = normalized(file);
    if (resolved && (resolved === root || resolved.startsWith(root + path.sep))) {
      reads.push(name);
      throw new Error('Closed or hidden capability arguments reached project I/O.');
    }
    return original.call(fs, file, ...args);
  };
  syncBuiltinESMExports();
  try {
    await operation();
    assert.deepEqual(reads, []);
  } finally {
    for (const [name, original] of originals) fs[name] = original;
    syncBuiltinESMExports();
  }
}
async function withProfile(f, profile, operation) {
  fs.writeFileSync(f.profileFile, JSON.stringify(profile) + '\n');
  try { return await operation(); }
  finally { fs.writeFileSync(f.profileFile, f.profileBytes); }
}
async function withModule(f, data, operation) {
  fs.writeFileSync(f.moduleFile, data);
  try { return await operation(); }
  finally { fs.writeFileSync(f.moduleFile, f.moduleBytes); }
}
function tree(root) {
  const rows = [];
  function walk(directory, relative = '') {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name), entry = relative ? relative + '/' + name : name;
      const stat = fs.lstatSync(file);
      assert.equal(stat.isSymbolicLink(), false);
      if (stat.isDirectory()) {
        rows.push({ path: entry, type: 'directory' });
        walk(file, entry);
      } else {
        assert.equal(stat.isFile(), true);
        const data = fs.readFileSync(file);
        rows.push({ path: entry, type: 'file', bytes: data.length, sha256: sha(data) });
      }
    }
  }
  walk(root);
  return rows;
}
async function deadline(promise, milliseconds = 15000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Game capabilities fixture operation timed out.')), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

// The already-qualified official serveStdio / InMemoryTransport pattern selects
// the real legacy or modern codec; a bare Server transport is not a modern proof.
async function connect(root, era) {
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const incoming = [], outgoing = [], manual = new Map();
  const observed = new Proxy(wire, {
    set(target, property, value) {
      if (property === 'onmessage') {
        target.onmessage = (message, ...rest) => {
          incoming.push(structuredClone(message));
          if (manual.has(message.id)) {
            manual.get(message.id)(message);
            manual.delete(message.id);
            return;
          }
          return value?.(message, ...rest);
        };
      } else Reflect.set(target, property, value, target);
      return true;
    },
    get(target, property) {
      if (property === 'send') return (...args) => {
        outgoing.push(structuredClone(args[0]));
        return target.send(...args);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const options = { capabilities: {} };
  if (era === 'modern') options.versionNegotiation = { mode: { pin: '2026-07-28' } };
  const client = new Client({ name: 'game-capabilities-inmemory-consumer', version: '1' }, options);
  let serving, closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { await deadline(client.close()); }
    finally {
      try { if (serving) await deadline(serving.close()); }
      finally {
        try { await wire.close(); }
        finally { await serverWire.close(); }
      }
    }
  };
  try {
    serving = await serveStdio(() => createReadOnlyServer({ projectPath: root, env: {} }),
      { transport: serverWire });
    await deadline(client.connect(observed));
    const negotiatedEra = client.getProtocolEra();
    assert.equal(negotiatedEra, era);
    let protocolVersion;
    if (era === 'modern') {
      const discovery = outgoing.find(message => message.method === 'server/discover');
      assert.ok(discovery, 'Observe official modern discovery.');
      assert.equal(discovery.params?._meta?.['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
      const response = incoming.find(message => message.id === discovery.id);
      assert.equal(response?.error, undefined);
      assert.ok(response?.result?.supportedVersions.includes('2026-07-28'));
      assert.equal(response.result.resultType, 'complete');
      assert.deepEqual(response.result._meta?.['io.modelcontextprotocol/serverInfo'],
        { name: 'nomera-shift-mcp', version: VERSION });
      protocolVersion = client.getNegotiatedProtocolVersion();
      assert.equal(protocolVersion, '2026-07-28');
      assert.equal(outgoing.some(message => message.method === 'initialize'), false);
    } else {
      const response = incoming.find(message => message.result?.serverInfo &&
        typeof message.result.protocolVersion === 'string');
      assert.ok(response, 'Observe the actual legacy initialization.');
      protocolVersion = response.result.protocolVersion;
      assert.equal(protocolVersion, '2025-11-25');
      assert.deepEqual(response.result.serverInfo, { name: 'nomera-shift-mcp', version: VERSION });
    }
    const inspect = frame => {
      assert.equal(frame.error, undefined);
      const raw = frame.result;
      assert.equal(raw.content.length, 1);
      assert.deepEqual(Object.keys(raw.content[0]).sort(), ['text', 'type']);
      assert.equal(raw.content[0].type, 'text');
      assert.equal(Object.hasOwn(raw, 'structuredContent'), false);
      if (era === 'modern') {
        assert.equal(raw.resultType, 'complete');
        assert.deepEqual(raw._meta?.['io.modelcontextprotocol/serverInfo'],
          { name: 'nomera-shift-mcp', version: VERSION });
      } else {
        assert.equal(Object.hasOwn(raw, 'resultType'), false);
        assert.equal(raw._meta?.['io.modelcontextprotocol/serverInfo'], undefined);
      }
      const neutral = { content: raw.content, ...(Object.hasOwn(raw, 'isError') ? { isError: raw.isError } : {}) };
      assert.ok(bytes(neutral) <= MCP_APPLICATION_RESULT_BYTES);
      assert.ok(bytes(frame) <= 2048, 'This observed frame, including its actual ID, must fit.');
      return { payload: JSON.parse(raw.content[0].text), frame, neutral,
        neutralBytes: bytes(neutral), frameBytes: bytes(frame) };
    };
    const call = async (name, args = {}) => {
      const start = incoming.length;
      const value = await deadline(client.callTool({ name, arguments: args }));
      const frame = incoming.slice(start).findLast(message => Array.isArray(message.result?.content));
      assert.ok(frame);
      assert.deepEqual(value.content, frame.result.content);
      assert.equal(value.isError ?? false, frame.result.isError ?? false);
      return inspect(frame);
    };
    const sendWithId = async (name, args, id) => {
      const pending = new Promise(resolve => { manual.set(id, resolve); });
      try {
        let request = { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } };
        if (era === 'modern') {
          const template = outgoing.findLast(message => message.method === 'tools/call');
          assert.ok(template?.params?._meta);
          request = { ...structuredClone(template), id,
            params: { ...structuredClone(template.params), name, arguments: args } };
          assert.equal(request.params._meta['io.modelcontextprotocol/protocolVersion'], protocolVersion);
          assert.deepEqual(request.params._meta['io.modelcontextprotocol/clientInfo'],
            { name: 'game-capabilities-inmemory-consumer', version: '1' });
        }
        await observed.send(request);
        const frame = await deadline(pending);
        assert.equal(frame.id, id);
        return frame;
      } finally { manual.delete(id); }
    };
    const callWithId = async (...args) => inspect(await sendWithId(...args));
    const protocolRefusalWithId = async (...args) => {
      const frame = await sendWithId(...args);
      assert.equal(frame.jsonrpc, '2.0');
      assert.equal(Object.hasOwn(frame, 'result'), false);
      assert.equal(frame.error?.code, -32602);
      assert.equal(typeof frame.error.message, 'string');
      assert.equal(JSON.stringify(frame).includes(PRIVATE), false);
      assert.ok(bytes(frame) <= 2048, 'The actual protocol refusal frame must fit.');
      return { frame, frameBytes: bytes(frame), protocolError: frame.error.code };
    };
    const protocolIdRefusalWithId = async (name, args, id) => {
      assert.ok(rpcIdBytes(id) > 512, 'This retained vector exceeds RPC-ID admission.');
      const frame = await sendWithId(name, args, id);
      assert.equal(frame.jsonrpc, '2.0');
      assert.equal(frame.id, id, 'Protocol refusal preserves the complete correlation ID.');
      assert.equal(Object.hasOwn(frame, 'result'), false);
      assert.equal(frame.error?.code, -32600);
      assert.equal(frame.error.message, 'The JSON-RPC request ID exceeds 512 encoded bytes.');
      assert.equal(JSON.stringify(frame).includes(PRIVATE), false);
      assert.ok(bytes(frame) <= 2048, 'This bounded protocol refusal fits the actual frame.');
      return { frame, frameBytes: bytes(frame), protocolError: frame.error.code };
    };
    const catalogue = async () => {
      const tools = [];
      let cursor, count = 0;
      do {
        assert.ok(count++ < ORDINARY_TOOLS.length);
        const page = await deadline(client.listTools(cursor === undefined ? {} : { cursor }));
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return tools;
    };
    return { call, callWithId, protocolRefusalWithId, protocolIdRefusalWithId, catalogue, close, negotiatedEra, protocolVersion };
  } catch (error) {
    await close();
    throw error;
  }
}

function expectedValue(enabledOperations = ['status'], operation) {
  return { ok: true, kind: 'game-capabilities', projectId: PROJECT, provider: 'module',
    enabledOperations,
    ...(operation !== undefined && { operationAccess: enabledOperations.includes(operation) ? { allowed: true } :
      { allowed: false, code: 'GAME_OPERATION_NOT_ALLOWED', message: 'The project does not permit this operation.',
        next: 'Check enabledOperations or ask the owner to review game.operations.' } }),
    qualification: QUALIFICATION,
    definitions: definitions().filter(row => operation === undefined || row.operation === operation) };
}
function assertSuccess(observation, value) {
  assert.equal(observation.frame.result.isError ?? false, false);
  assert.deepEqual(observation.payload, value);
}
function assertError(observation, code, game = false) {
  const error = { code, message: FIXED[code], ...(game ? {
    next: NEXT[code],
    details: { operation: 'capabilities', providerCalled: false, retryOperation: false },
  } : {}) };
  assert.equal(typeof error.message, 'string');
  assert.equal(observation.frame.result.isError, true);
  assert.deepEqual(observation.payload, { ok: false, error });
  const encoded = JSON.stringify(observation.payload);
  for (const privateText of [PRIVATE, 'PRIVATE_GAME_ORIGINAL', 'SOURCE_READ_CREDENTIAL_CONTENT'])
    assert.equal(encoded.includes(privateText), false);
}
function escapedIds(value) {
  const success = textResult(value);
  const refusal = textResult({ ok: false, error: {
    code: 'MCP_OUTPUT_TOO_LARGE', message: FIXED.MCP_OUTPUT_TOO_LARGE,
  } }, true);
  let fitting, refusing;
  for (let count = 1; count <= 256; count++) {
    const id = 'game-id:' + '"\\\u{1f600}'.repeat(count);
    if (bytes(modernFrame(success, id)) <= 2048) fitting = id;
    else if (bytes(modernFrame(refusal, id)) <= 2048) { refusing = id; break; }
  }
  assert.ok(fitting && refusing, 'Retain the original response-sized vectors for RPC admission refusal.');
  assert.ok(rpcIdBytes(fitting) > 512 && rpcIdBytes(refusing) > 512);
  assert.ok(bytes(success) <= MCP_APPLICATION_RESULT_BYTES);
  assert.ok(bytes(modernFrame(success, fitting)) <= 2048);
  assert.ok(bytes(modernFrame(success, refusing)) > 2048);
  assert.ok(bytes(modernFrame(refusal, refusing)) <= 2048);
  return { fitting, refusing };
}

for (const era of ['legacy', 'modern']) {
  test(era + ' MCP game capabilities preserve the trusted provider metadata boundary',
    { timeout: 45000, concurrency: false }, async t => {
      const f = fixture(t), beforeTree = tree(f.root);
      const subprocess = guardSubprocesses();
      f.cleanups.push(() => subprocess.restore());
      const io = guardAuthorityAndDetails(f);
      f.cleanups.push(() => io.restore());
      const session = await connect(f.projectRoot, era);
      f.cleanups.push(() => session.close());
      const requests = [];
      const query = async (args, expected = { factories: 1, describes: 1 }, id, protocolRefusal = false) => {
        const before = { factories: f.state.factories, describes: f.state.describes.length };
        if (protocolRefusal) assert.notEqual(id, undefined);
        const response = protocolRefusal ? await session.protocolRefusalWithId(TOOL, args, id)
          : id === undefined ? await session.call(TOOL, args)
            : await session.callWithId(TOOL, args, id);
        const observed = { factories: f.state.factories - before.factories,
          describes: f.state.describes.length - before.describes };
        assert.deepEqual(observed, expected, 'Each request has one producer description or a pre-producer refusal.');
        assert.deepEqual([f.state.parse, f.state.validate, f.state.execute], [0, 0, 0]);
        requests.push({ ...observed, responseKind: protocolRefusal ? 'protocol-error' : 'tool-result',
          ...(protocolRefusal ? { protocolError: response.protocolError } : { neutralBytes: response.neutralBytes }),
          frameBytes: response.frameBytes });
        return response;
      };
      const none = { factories: 0, describes: 0 };
      const tools = await session.catalogue();
      assert.deepEqual(tools.map(tool => tool.name), ORDINARY_TOOLS);
      const descriptor = tools.find(tool => tool.name === TOOL);
      assert.equal(descriptor.inputSchema.type, 'object');
      assert.equal(descriptor.inputSchema.additionalProperties, false);
      assert.deepEqual(Object.keys(descriptor.inputSchema.properties), ['operation', 'view', 'offset', 'snapshot', 'limitBytes']);
      assert.deepEqual(descriptor.inputSchema.required ?? [], []);
      assert.equal(descriptor.inputSchema.properties.operation.type, 'string');
      assert.deepEqual(descriptor.inputSchema.properties.operation.enum, OPERATIONS);
      assert.equal(descriptor.annotations.readOnlyHint, true);
      assert.equal(f.state.factories, 0);
      assert.equal(f.state.describes.length, 0);

      assertSuccess(await query({}), expectedValue());
      assert.equal(f.state.describes.at(-1), null);
      // A disabled operation is still valid metadata, without an actor argument.
      assertSuccess(await query({ operation: 'start' }), expectedValue(['status'], 'start'));
      assert.equal(f.state.describes.at(-1), 'start');
      assert.deepEqual(Object.keys(f.state.contexts[0]).sort(), ['configuration', 'projectId', 'projectRoot']);
      assert.equal(f.state.contexts[0].projectId, PROJECT);
      assert.equal(f.state.contexts[0].projectRoot, f.projectRoot);
      assert.equal(Object.hasOwn(f.state.contexts[0].configuration, 'actor'), false);

      const nonrecords = [null, [], PRIVATE, 7, false];
      const invalidObjects = [{ operation: 'unknown-operation' }, { operation: 7 },
        { actor: PRIVATE }, { project: PRIVATE }, { operation: 'status', extra: PRIVATE }];
      await withoutProjectReads(f, async () => {
        // The SDK rejects non-record tool arguments before the application handler.
        for (let index = 0; index < nonrecords.length; index++)
          await query(nonrecords[index], none, 'invalid-game-rpc-' + index, true);
        for (let index = 0; index < invalidObjects.length; index++)
          assertError(await query(invalidObjects[index], none, 'invalid-game-schema-' + index), 'MCP_INPUT_INVALID');
      });

      const maximumId = 'game-id:' + '"\\\u{1f600}'.repeat(62) + 'x'.repeat(6);
      assert.equal(rpcIdBytes(maximumId), 512);
      assertSuccess(await query({}, undefined, maximumId), expectedValue());
      const oldIds = escapedIds(expectedValue());
      await withoutProjectReads(f, async () => {
        const before = { factories: f.state.factories, describes: f.state.describes.length };
        for (const id of [oldIds.fitting, oldIds.refusing])
          await session.protocolIdRefusalWithId(TOOL, {}, id);
        assert.deepEqual({ factories: f.state.factories, describes: f.state.describes.length }, before,
          'Oversized IDs never import, construct or describe a provider.');
      });

      // Keep the normal metadata fixture intact; enlarge only this independent
      // output-boundary scenario using an ordinary legal provider description.
      const ordinaryDefinitions = f.state.definitions;
      try {
        f.state.definitions = definitions();
        const fittingId = 'game-id:' + '"\\\u{1f600}'.repeat(62) + 'x'.repeat(5);
        const refusingId = fittingId + 'x';
        const boundaryValue = { ...expectedValue(), definitions: f.state.definitions };
        const padding = 2048 - bytes(modernFrame(textResult(boundaryValue), fittingId));
        assert.ok(padding > 0);
        f.state.definitions[0].description += 'x'.repeat(padding);
        boundaryValue.definitions = structuredClone(f.state.definitions);
        assert.equal(rpcIdBytes(fittingId), 511);
        assert.equal(rpcIdBytes(refusingId), 512);
        assert.ok(bytes(textResult(boundaryValue)) <= MCP_APPLICATION_RESULT_BYTES);
        assert.equal(bytes(modernFrame(textResult(boundaryValue), fittingId)), 2048);
        assert.equal(bytes(modernFrame(textResult(boundaryValue), refusingId)), 2049);
        assertSuccess(await query({}, undefined, fittingId), boundaryValue);
        assertError(await query({}, undefined, refusingId), 'MCP_OUTPUT_TOO_LARGE');
      } finally { f.state.definitions = ordinaryDefinitions; }
      const largeProfile = structuredClone(f.profile);
      largeProfile.game.configuration.mode = 'large';
      await withProfile(f, largeProfile, async () => {
        assertError(await query({}), 'MCP_OUTPUT_TOO_LARGE');
      });

      const noGame = structuredClone(f.profile);
      delete noGame.game;
      await withProfile(f, noGame, async () => {
        assertError(await query({}, none), 'GAME_NOT_CONFIGURED', true);
      });
      await withModule(f, Buffer.concat([f.moduleBytes, Buffer.from('// changed owned entry\n')]), async () => {
        assertError(await query({}, none), 'GAME_PROVIDER_CHANGED', true);
      });
      const throwing = structuredClone(f.profile);
      throwing.game.configuration.mode = 'throw';
      await withProfile(f, throwing, async () => {
        // A provider's globally known code is not admitted to this route's finite map.
        assertError(await query({}), 'GAME_PROVIDER_FAILED', true);
      });
      const invalidResult = structuredClone(f.profile);
      invalidResult.game.configuration.mode = 'invalid';
      await withProfile(f, invalidResult, async () => {
        assertError(await query({}), 'GAME_PROVIDER_RESULT_INVALID', true);
      });

      const revoked = structuredClone(f.profile);
      revoked.game.operations = [];
      await withProfile(f, revoked, async () => {
        assertSuccess(await query({ operation: 'start' }), expectedValue([], 'start'));
      });
      try {
        f.state.afterDescribe = () => fs.writeFileSync(f.profileFile, JSON.stringify(revoked) + '\n');
        assertError(await query({}), 'GAME_PROFILE_CHANGED', true);
      } finally {
        f.state.afterDescribe = null;
        fs.writeFileSync(f.profileFile, f.profileBytes);
      }
      const changedProject = { ...f.profile, projectId: PROJECT + '-changed' };
      await withProfile(f, changedProject, async () => {
        assertError(await query({}, none), 'MCP_PROJECT_CHANGED');
      });
      await withProfile(f, { schemaVersion: 1, kind: 'source-only', projectId: PROJECT }, async () => {
        assertError(await query({}, none), 'MCP_PROJECT_CHANGED');
      });

      const sourceSession = await connect(f.sourceRoot, era);
      f.cleanups.push(() => sourceSession.close());
      assert.deepEqual((await sourceSession.catalogue()).map(tool => tool.name), SOURCE_TOOLS);
      const beforeHidden = { factories: f.state.factories, describes: f.state.describes.length };
      await withoutProjectReads(f, async () => {
        assertError(await sourceSession.call(TOOL, {}), 'MCP_TOOL_NOT_FOUND');
      });
      assert.deepEqual({ factories: f.state.factories, describes: f.state.describes.length }, beforeHidden);

      // Record actual negotiation before close; closing can clear client state.
      const negotiated = { era: session.negotiatedEra, version: session.protocolVersion,
        sourceEra: sourceSession.negotiatedEra, sourceVersion: sourceSession.protocolVersion };
      await sourceSession.close();
      await session.close();
      assert.deepEqual([f.state.parse, f.state.validate, f.state.execute], [0, 0, 0]);
      assert.equal(f.state.factories, requests.reduce((total, item) => total + item.factories, 0));
      assert.equal(f.state.describes.length, requests.reduce((total, item) => total + item.describes, 0));
      assert.deepEqual(io.forbidden, []);
      assert.equal(io.absentDbPathChecks, 0, 'Game discovery must not inspect unrelated task storage.');
      assert.deepEqual(subprocess.calls, []);
      io.restore();
      subprocess.restore();
      assert.deepEqual(tree(f.root), beforeTree, 'Restore exact profile/provider bytes and create no task/detail files.');
      t.diagnostic('GAME_CAPABILITIES_MCP_WIRE ' + JSON.stringify({
        ...negotiated, requests: requests.length, factories: f.state.factories,
        descriptions: f.state.describes.length, parse: f.state.parse, validate: f.state.validate,
        execute: f.state.execute, absentDbPathMetadataChecks: io.absentDbPathChecks,
        protocolRefusals: requests.filter(item => item.responseKind === 'protocol-error').length,
        toolResults: requests.filter(item => item.responseKind === 'tool-result').length,
        maxNeutralBytes: Math.max(...requests.filter(item => item.responseKind === 'tool-result')
          .map(item => item.neutralBytes)),
        maxFrameBytes: Math.max(...requests.map(item => item.frameBytes)),
      }));
    });
}


// Page-only synthetic metadata; this is not a recreation of a real host provider.
const PAGE_FIXED = {
  GAME_CAPABILITIES_PAGE_INVALID: 'Use page-only options with the page view and a valid UTF-8 byte offset.',
  GAME_CAPABILITIES_SNAPSHOT_REQUIRED: 'Continue with the snapshot returned by the first capability page.',
  GAME_CAPABILITIES_SNAPSHOT_MISMATCH: 'The capability document changed. Restart from offset zero.',
};
function pageDefinitions() {
  const escaped = 'Ø\u{1f600}"\\';
  return {
    description: 'Synthetic metadata for paging only. ' + escaped.repeat(8),
    actions: Array.from({ length: 11 }, (_, index) => ({
      name: 'synthetic-action-' + index,
      description: 'Action metadata ' + escaped.repeat(6),
      inputSchema: { type: 'object', properties: { value: { type: 'string' } }, additionalProperties: false },
    })),
    keys: Array.from({ length: 35 }, (_, index) => ({
      name: 'synthetic-key-' + index,
      description: 'Key metadata ' + escaped.repeat(3),
    })),
  };
}
function pageProviderSource() {
  return [
    'export const gameProviderApiVersion = 1;',
    'export async function createGameProvider(context) {',
    '  const state = globalThis[Symbol.for(context.configuration.counterKey)];',
    '  if (!state) throw new Error("Missing owned page fixture state.");',
    '  state.factories++; state.contexts.push(structuredClone(context));',
    '  return {',
    '    parse() { state.parse++; throw new Error("Page reached parse."); },',
    '    validate() { state.validate++; throw new Error("Page reached validate."); },',
    '    execute() { state.execute++; throw new Error("Page reached execute."); },',
    '    describe(operation) {',
    '      state.describes.push(operation === undefined ? null : operation);',
    '      if (context.configuration.mode === "throw") {',
    '        const error = new Error(state.privateValue);',
    '        error.code = "SOURCE_READ_CREDENTIAL_CONTENT";',
    '        error.details = { private: state.privateValue }; throw error;',
    '      }',
    // Deliberately identical metadata for different filters: the wrapper must bind the filter.
    '      const value = structuredClone(state.definitions);',
    '      if (state.afterDescribe) state.afterDescribe();',
    '      return value;',
    '    }',
    '  };',
    '}',
    '',
  ].join('\n');
}
function pageFixture(t) {
  const f = fixture(t);
  f.moduleFile = path.join(f.projectRoot, 'page-provider.mjs');
  f.moduleBytes = Buffer.from(pageProviderSource());
  fs.writeFileSync(f.moduleFile, f.moduleBytes, { flag: 'wx' });
  f.profile.game.module = 'page-provider.mjs';
  f.profile.game.sha256 = sha(f.moduleBytes);
  f.profileBytes = Buffer.from(JSON.stringify(f.profile) + '\n');
  fs.writeFileSync(f.profileFile, f.profileBytes);
  f.state.definitions = pageDefinitions();
  return f;
}
function pageDocument(f, operation = null) {
  const value = { ...expectedValue(['status'], operation ?? undefined), definitions: structuredClone(f.state.definitions) };
  return Buffer.from(JSON.stringify({ projectId: PROJECT, operation, value }) + '\n');
}
function assertCapabilityPage(observation, document, offset, limitBytes) {
  assert.equal(observation.frame.result.isError ?? false, false);
  const page = observation.payload;
  assert.deepEqual(Object.keys(page).sort(),
    ['ok', 'schemaVersion', 'format', 'snapshot', 'offset', 'nextOffset', 'totalBytes', 'chunk'].sort());
  assert.equal(page.ok, true);
  assert.equal(page.schemaVersion, 1);
  assert.equal(page.format, 'json');
  assert.match(page.snapshot, /^[a-f0-9]{64}$/);
  assert.equal(page.snapshot, sha(document));
  assert.equal(page.offset, offset);
  assert.equal(page.totalBytes, document.length);
  assert.equal(typeof page.chunk, 'string');
  const chunk = Buffer.from(page.chunk, 'utf8');
  assert.ok(chunk.length <= limitBytes, 'The actual UTF-8 chunk respects the requested limit.');
  assert.deepEqual(chunk, document.subarray(offset, offset + chunk.length));
  const end = offset + chunk.length;
  assert.ok(end > offset || offset === document.length, 'Every non-EOF page makes exact byte progress.');
  assert.equal(page.nextOffset, end < document.length ? end : null);
  return chunk;
}
function assertCapabilityPageError(observation, code) {
  const message = PAGE_FIXED[code];
  assert.equal(typeof message, 'string');
  assert.equal(observation.frame.result.isError, true);
  assert.deepEqual(observation.payload, { ok: false, error: { code, message } });
  assert.equal(JSON.stringify(observation.payload).includes(PRIVATE), false);
}
function pageIds(firstPage, document) {
  // The first 64 document bytes are ASCII header bytes, so the minimum prefix is exact.
  const prefix = document.subarray(0, 64);
  assert.equal(Buffer.byteLength(prefix.toString('utf8')), 64);
  const minimumPage = { ...firstPage, chunk: prefix.toString('utf8'), nextOffset: 64 };
  const normal = textResult(firstPage), minimum = textResult(minimumPage);
  const refusal = textResult({ ok: false, error: {
    code: 'MCP_OUTPUT_TOO_LARGE', message: FIXED.MCP_OUTPUT_TOO_LARGE,
  } }, true);
  assert.ok(bytes(minimum) <= MCP_APPLICATION_RESULT_BYTES);
  let reduced, refusing;
  for (let count = 1; count <= 512; count++) {
    const id = 'game-page-id:' + '"\\\u{1f600}'.repeat(count);
    if (!reduced && bytes(modernFrame(normal, id)) > 2048 &&
        bytes(modernFrame(minimum, id)) <= 2048) reduced = id;
    if (bytes(modernFrame(minimum, id)) > 2048 &&
        bytes(modernFrame(refusal, id)) <= 2048) {
      refusing = id;
      break;
    }
  }
  assert.ok(reduced && refusing, 'Retain measured page vectors without querying the provider.');
  assert.ok(rpcIdBytes(reduced) <= 512);
  assert.ok(rpcIdBytes(refusing) > 512);
  assert.ok(bytes(modernFrame(normal, reduced)) > 2048);
  assert.ok(bytes(modernFrame(minimum, reduced)) <= 2048);
  assert.ok(bytes(modernFrame(minimum, refusing)) > 2048);
  assert.ok(bytes(modernFrame(refusal, refusing)) <= 2048);
  return { reduced, refusing };
}

for (const era of ['legacy', 'modern']) {
  test(era + ' MCP game capability pages reconstruct complete metadata within the actual response budget',
    { timeout: 45000, concurrency: false }, async t => {
      const f = pageFixture(t), beforeTree = tree(f.root);
      const document = pageDocument(f), originalDefinitions = structuredClone(f.state.definitions);
      assert.equal(Array.isArray(originalDefinitions), false);
      assert.equal(originalDefinitions.actions.length, 11);
      assert.equal(originalDefinitions.keys.length, 35);
      assert.ok(bytes(textResult(JSON.parse(document).value)) > MCP_APPLICATION_RESULT_BYTES);
      const subprocess = guardSubprocesses();
      f.cleanups.push(() => subprocess.restore());
      const io = guardAuthorityAndDetails(f);
      f.cleanups.push(() => io.restore());
      const session = await connect(f.projectRoot, era);
      f.cleanups.push(() => session.close());
      const requests = [];
      const none = { factories: 0, describes: 0 };
      const query = async (args, expected = { factories: 1, describes: 1 }, id) => {
        const before = { factories: f.state.factories, describes: f.state.describes.length };
        const response = id === undefined ? await session.call(TOOL, args)
          : await session.callWithId(TOOL, args, id);
        const observed = { factories: f.state.factories - before.factories,
          describes: f.state.describes.length - before.describes };
        assert.deepEqual(observed, expected, 'Each admitted page describes once; fitting does not reread.');
        assert.deepEqual([f.state.parse, f.state.validate, f.state.execute], [0, 0, 0]);
        requests.push({ ...observed, neutralBytes: response.neutralBytes, frameBytes: response.frameBytes });
        return response;
      };

      const tools = await session.catalogue();
      assert.deepEqual(tools.map(tool => tool.name), ORDINARY_TOOLS);
      const schema = tools.find(tool => tool.name === TOOL).inputSchema;
      assert.deepEqual(Object.keys(schema.properties), ['operation', 'view', 'offset', 'snapshot', 'limitBytes']);
      assert.equal(schema.additionalProperties, false);
      assert.deepEqual(schema.required ?? [], []);
      assert.deepEqual(schema.properties.view.enum, ['full', 'page']);
      assert.equal(schema.properties.offset.minimum, 0);
      assert.equal(schema.properties.offset.maximum, Number.MAX_SAFE_INTEGER);
      assert.equal(schema.properties.snapshot.pattern, '^[a-f0-9]{64}$');
      assert.equal(schema.properties.limitBytes.minimum, 64);
      assert.equal(schema.properties.limitBytes.maximum, 900);
      assert.deepEqual([f.state.factories, f.state.describes.length], [0, 0]);

      await withoutProjectReads(f, async () => {
        for (const args of [
          { view: 'other' }, { view: 'page', limitBytes: 63 }, { view: 'page', limitBytes: 901 },
          { view: 'page', offset: Number.MAX_SAFE_INTEGER + 1 },
          { view: 'page', snapshot: 'A'.repeat(64) }, { view: 'page', extra: PRIVATE },
        ]) assertError(await query(args, none), 'MCP_INPUT_INVALID');
        for (const field of [{ offset: 0 }, { snapshot: '0'.repeat(64) }, { limitBytes: 64 }])
          assertCapabilityPageError(await query({ view: 'full', ...field }, none),
            'GAME_CAPABILITIES_PAGE_INVALID');
        assertCapabilityPageError(await query({ offset: 0 }, none), 'GAME_CAPABILITIES_PAGE_INVALID');
        assertCapabilityPageError(await query({ view: 'page', offset: 1 }, none),
          'GAME_CAPABILITIES_SNAPSHOT_REQUIRED');
      });

      // Full remains whole-value-or-error, including an admitted maximum ID.
      const maximumId = 'game-page-id:' + '"\\\u{1f600}'.repeat(62) + 'x';
      assert.equal(rpcIdBytes(maximumId), 512);
      assertError(await query({}), 'MCP_OUTPUT_TOO_LARGE');
      assertError(await query({ view: 'full' }, undefined, maximumId), 'MCP_OUTPUT_TOO_LARGE');

      const first = await query({ view: 'page' });
      const firstChunk = assertCapabilityPage(first, document, 0, 900);
      const chunks = [firstChunk];
      let offset = first.payload.nextOffset, pages = 1;
      while (offset !== null) {
        assert.ok(pages < 128, 'Owned synthetic traversal is finite.');
        const response = await query({ view: 'page', offset, snapshot: first.payload.snapshot, limitBytes: 900 });
        chunks.push(assertCapabilityPage(response, document, offset, 900));
        offset = response.payload.nextOffset;
        pages++;
      }
      const reconstructed = Buffer.concat(chunks);
      assert.deepEqual(reconstructed, document);
      assert.equal(sha(reconstructed), first.payload.snapshot);
      assert.equal(reconstructed.at(-1), 10);
      assert.deepEqual(JSON.parse(reconstructed), {
        projectId: PROJECT, operation: null,
        value: { ...expectedValue(), definitions: originalDefinitions },
      });

      const limits = [];
      for (const limitBytes of [64, 112, 111]) {
        const response = await query({ view: 'page', limitBytes });
        const chunk = assertCapabilityPage(response, document, 0, limitBytes);
        limits.push({ requested: limitBytes, returned: chunk.length });
      }
      assertCapabilityPage(await query({ view: 'page', offset: document.length,
        snapshot: first.payload.snapshot }), document, document.length, 900);
      const emoji = document.indexOf(Buffer.from('\u{1f600}', 'utf8'));
      assert.ok(emoji > 0);
      assertCapabilityPageError(await query({ view: 'page', offset: emoji + 1,
        snapshot: first.payload.snapshot }), 'GAME_CAPABILITIES_PAGE_INVALID');

      try {
        // Change only a late same-length value; the first-page prefix remains identical.
        f.state.definitions.keys[34].name = 'synthetic-key-ZZ';
        const changed = pageDocument(f);
        assert.equal(changed.length, document.length);
        assert.deepEqual(changed.subarray(0, firstChunk.length), document.subarray(0, firstChunk.length));
        assert.notEqual(sha(changed), first.payload.snapshot);
        assertCapabilityPageError(await query({ view: 'page', offset: first.payload.nextOffset,
          snapshot: first.payload.snapshot }), 'GAME_CAPABILITIES_SNAPSHOT_MISMATCH');
      } finally { f.state.definitions = structuredClone(originalDefinitions); }

      const statusDocument = pageDocument(f, 'status'), startDocument = pageDocument(f, 'start');
      const inputDocument = pageDocument(f, 'input');
      assert.deepEqual(JSON.parse(inputDocument).value, JSON.parse(startDocument).value);
      const inputPage = await query({ view: 'page', operation: 'input' });
      assertCapabilityPage(inputPage, inputDocument, 0, 900);
      assertCapabilityPageError(await query({ view: 'page', operation: 'start',
        offset: inputPage.payload.nextOffset, snapshot: inputPage.payload.snapshot }),
      'GAME_CAPABILITIES_SNAPSHOT_MISMATCH');
      const statusPage = await query({ view: 'page', operation: 'status' });
      assertCapabilityPage(statusPage, statusDocument, 0, 900);
      const startPage = await query({ view: 'page', operation: 'start' });
      assertCapabilityPage(startPage, startDocument, 0, 900);
      assert.equal(f.state.describes.at(-1), 'start');
      assert.notEqual(statusPage.payload.snapshot, startPage.payload.snapshot);
      assertCapabilityPageError(await query({ view: 'page', operation: 'start',
        offset: statusPage.payload.nextOffset, snapshot: statusPage.payload.snapshot }),
      'GAME_CAPABILITIES_SNAPSHOT_MISMATCH');

      const ids = pageIds(first.payload, document);
      const reduced = await query({ view: 'page', limitBytes: 900 }, undefined, ids.reduced);
      const reducedChunk = assertCapabilityPage(reduced, document, 0, 900);
      assert.ok(reducedChunk.length < firstChunk.length, 'Actual-ID overhead requires a smaller complete UTF-8 prefix.');
      const maximum = await query({ view: 'page', limitBytes: 900 }, undefined, maximumId);
      const maximumChunk = assertCapabilityPage(maximum, document, 0, 900);
      assert.ok(maximumChunk.length < firstChunk.length, 'An admitted 512-byte ID also shrinks a positive page.');
      await withoutProjectReads(f, async () => {
        const before = { factories: f.state.factories, describes: f.state.describes.length };
        await session.protocolIdRefusalWithId(TOOL, { view: 'page', limitBytes: 900 }, ids.refusing);
        assert.deepEqual({ factories: f.state.factories, describes: f.state.describes.length }, before,
          'The retained oversized page ID refuses before provider or project I/O.');
      });

      const throwing = structuredClone(f.profile);
      throwing.game.configuration.mode = 'throw';
      await withProfile(f, throwing, async () => {
        assertError(await query({ view: 'page' }), 'GAME_PROVIDER_FAILED', true);
      });
      const revoked = structuredClone(f.profile);
      revoked.game.operations = [];
      try {
        f.state.afterDescribe = () => fs.writeFileSync(f.profileFile, JSON.stringify(revoked) + '\n');
        assertError(await query({ view: 'page' }), 'GAME_PROFILE_CHANGED', true);
      } finally {
        f.state.afterDescribe = null;
        fs.writeFileSync(f.profileFile, f.profileBytes);
      }

      const sourceSession = await connect(f.sourceRoot, era);
      f.cleanups.push(() => sourceSession.close());
      assert.deepEqual((await sourceSession.catalogue()).map(tool => tool.name), SOURCE_TOOLS);
      const beforeHidden = { factories: f.state.factories, describes: f.state.describes.length };
      await withoutProjectReads(f, async () => {
        assertError(await sourceSession.call(TOOL, { view: 'page', limitBytes: 64 }), 'MCP_TOOL_NOT_FOUND');
      });
      assert.deepEqual({ factories: f.state.factories, describes: f.state.describes.length }, beforeHidden);

      const negotiated = { era: session.negotiatedEra, version: session.protocolVersion,
        sourceEra: sourceSession.negotiatedEra, sourceVersion: sourceSession.protocolVersion };
      await sourceSession.close();
      await session.close();
      assert.deepEqual([f.state.parse, f.state.validate, f.state.execute], [0, 0, 0]);
      assert.equal(f.state.factories, requests.reduce((sum, row) => sum + row.factories, 0));
      assert.equal(f.state.describes.length, requests.reduce((sum, row) => sum + row.describes, 0));
      assert.deepEqual(io.forbidden, []);
      const metadataChecks = io.absentDbPathChecks;
      assert.equal(metadataChecks, 0);
      assert.deepEqual(subprocess.calls, []);
      io.restore();
      subprocess.restore();
      assert.deepEqual(tree(f.root), beforeTree, 'Restore exact fixture bytes with no cache, detail or store spill.');
      t.diagnostic('GAME_CAPABILITIES_PAGE_MCP_WIRE ' + JSON.stringify({
        ...negotiated, requests: requests.length,
        factories: requests.reduce((sum, row) => sum + row.factories, 0),
        descriptions: requests.reduce((sum, row) => sum + row.describes, 0),
        preProviderRefusals: requests.filter(row => row.describes === 0).length,
        requestAccounting: requests,
        recoveredBytes: reconstructed.length, recoveredSha256: sha(reconstructed), pages,
        requestedLimitChecks: [{ requested: 900, returned: firstChunk.length }, ...limits],
        reducedIdChunkBytes: reducedChunk.length, absentDbPathMetadataChecks: metadataChecks,
        maxNeutralBytes: Math.max(...requests.map(row => row.neutralBytes)),
        maxFrameBytes: Math.max(...requests.map(row => row.frameBytes)),
        parse: f.state.parse, validate: f.state.validate, execute: f.state.execute,
        forbiddenAuthorityOrDetailAccess: io.forbidden.length, nativeOrHelperChildren: subprocess.calls.length,
      }));
    });
}
