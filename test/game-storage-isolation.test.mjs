import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { runCLI } from '../src/cli.mjs';
import { loadProject } from '../src/profile-composition.mjs';
import { createReadOnlyServer, createCallerBoundServer } from '../src/mcp-server.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const actor = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'game-storage-fixture' };
const definitions = [{ operation: 'status', description: 'Synthetic status metadata.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false }, writes: false }];
const canonical = value => {
  const resolved = path.resolve(String(value));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

function fixture(t, broken) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-game-storage-')));
  const key = 'game-storage:' + root, closes = [];
  t.after(async () => {
    t.mock.restoreAll();
    try { for (const close of closes.reverse()) await close(); }
    finally { delete globalThis[Symbol.for(key)]; fs.rmSync(root, { recursive: true, force: true }); }
  });
  for (const name of ['.nomera-shift', 'artifacts', 'descriptors']) fs.mkdirSync(path.join(root, name));
  const parent = path.join(root, '.nomera-shift', 'task-db');
  const db = path.join(parent, 'tasks.sqlite');
  const sentinel = 'Unrelated task storage component; do not replace.\n';
  if (broken === 'parent-file') fs.writeFileSync(parent, sentinel);
  const providerFile = path.join(root, 'provider.mjs');
  const descriptor = path.join(root, 'descriptors', 'missing.observer.json');
  const provider = [
    'const state = globalThis[Symbol.for(' + JSON.stringify(key) + ')];',
    'state.imports++;',
    'export const gameProviderApiVersion = 1;',
    'export async function createGameProvider() {',
    '  state.factories++;',
    '  return {',
    '    parse() { state.parse++; throw new Error("Unexpected parse."); },',
    '    validate() { state.validate++; throw new Error("Unexpected validate."); },',
    '    execute() { state.execute++; throw new Error("Unexpected execute."); },',
    '    describe(operation) { state.describes.push(operation); return structuredClone(state.definitions); }',
    '  };',
    '}',
    '',
  ].join('\n');
  fs.writeFileSync(providerFile, provider);
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const profile = { schemaVersion: 1, projectId: 'game-storage-fixture',
    storage: { adapter: 'sqlite', file: 'task-db/tasks.sqlite' }, artifactRoots: ['artifacts'],
    game: { adapter: 'module', module: 'provider.mjs', sha256: sha(provider), operations: ['status'],
      observer: { protocol: 'ordinary-v2', descriptorFile: descriptor,
        allowedRoots: [path.join(root, 'descriptors')],
        expectedSession: { pid: 12345, owner: actor.sessionUuid, label: 'synthetic-only',
          sessionId: '22222222-2222-4222-8222-222222222222' },
        commands: ['observer_status'] } } };
  const profileBytes = JSON.stringify(profile);
  fs.writeFileSync(profileFile, profileBytes);
  const state = { imports: 0, factories: 0, describes: [], parse: 0, validate: 0, execute: 0, definitions };
  globalThis[Symbol.for(key)] = state;
  const taskIO = [], descriptorIO = [], network = [];
  for (const method of ['lstatSync', 'statSync', 'openSync', 'readFileSync']) {
    const original = fs[method];
    t.mock.method(fs, method, function (...args) {
      if (typeof args[0] === 'string') {
        const file = canonical(args[0]);
        if (file === canonical(parent) || file === canonical(db)) taskIO.push(method);
        if (file === canonical(descriptor)) descriptorIO.push(method);
      }
      return original.apply(this, args);
    });
  }
  t.mock.method(globalThis, 'fetch', (...args) => {
    network.push(args);
    throw new Error('Synthetic capabilities must not contact a game.');
  });
  const call = (args, operationContext) => runCLI([...args, '--project', root],
    { cwd: root, env: {}, ...(operationContext ? { operationContext } : {}) });
  const unchanged = () => {
    assert.equal(fs.readFileSync(profileFile, 'utf8'), profileBytes);
    assert.equal(fs.readFileSync(providerFile, 'utf8'), provider);
    assert.deepEqual(fs.readdirSync(path.join(root, '.nomera-shift')).sort(),
      broken === 'parent-file' ? ['profile.json', 'task-db'] : ['profile.json']);
    if (broken === 'parent-file') assert.equal(fs.readFileSync(parent, 'utf8'), sentinel);
    assert.deepEqual(fs.readdirSync(path.join(root, 'descriptors')), []);
    assert.deepEqual(fs.readdirSync(path.join(root, 'artifacts')), []);
  };
  return { root, closes, call, state, taskIO, descriptorIO, network, unchanged,
    profileFile, profileBytes, providerFile, provider,
    discovery(count) {
      assert.equal(state.imports, count);
      assert.equal(state.factories, count);
      assert.deepEqual(state.describes, count ? ['status'] : []);
      assert.equal(state.parse, 0);
      assert.equal(state.validate, 0);
      assert.equal(state.execute, 0);
      assert.deepEqual(taskIO, []);
      assert.deepEqual(descriptorIO, []);
      assert.deepEqual(network, []);
    },
    strictStorage() {
      for (const capability of ['task', 'roles']) assert.throws(() =>
        loadProject(root, { capability }), { code: broken === 'parent-file' ? 'PATH_NOT_DIRECTORY' : 'ENOENT' });
    } };
}

function capabilities(value) {
  assert.equal(value.ok, true);
  assert.equal(value.kind, 'game-capabilities');
  assert.equal(value.projectId, 'game-storage-fixture');
  assert.deepEqual(value.enabledOperations, ['status']);
  assert.deepEqual(value.definitions, definitions);
}

for (const broken of ['missing-parent', 'parent-file']) {
  test('CLI provider discovery ignores unrelated task storage: ' + broken, async t => {
    const f = fixture(t, broken);
    const result = await f.call(['game', 'capabilities', '--operation', 'status']);
    assert.equal(result.exitCode, 0, result.output);
    capabilities(JSON.parse(result.output));
    f.discovery(1);
    f.strictStorage();

    fs.appendFileSync(f.providerFile, '// changed entry bytes\n');
    const changed = await f.call(['game', 'capabilities', '--operation', 'status']);
    assert.equal(changed.exitCode, 1);
    assert.equal(JSON.parse(changed.output).error.code, 'GAME_PROVIDER_CHANGED');
    fs.writeFileSync(f.providerFile, f.provider);
    const expired = await f.call(['game', 'capabilities'], { remainingMs: () => 0 });
    assert.equal(expired.exitCode, 1);
    assert.equal(JSON.parse(expired.output).error.code, 'RUN_DEADLINE_EXCEEDED');
    fs.writeFileSync(f.profileFile, JSON.stringify({
      schemaVersion: 1, kind: 'source-only', projectId: 'game-storage-fixture',
    }));
    const sourceOnly = await f.call(['game', 'capabilities']);
    assert.equal(sourceOnly.exitCode, 1);
    assert.equal(JSON.parse(sourceOnly.output).error.code, 'SOURCE_ONLY_OPERATION_REFUSED');
    fs.writeFileSync(f.profileFile, f.profileBytes);
    assert.equal(f.state.factories, 1);
    assert.equal(f.state.execute, 0);
    f.unchanged();
  });

  test('CLI observer capabilities ignore unrelated task storage without descriptor or network: ' + broken, async t => {
    const f = fixture(t, broken);
    const result = await f.call(['game', 'observer', 'capabilities']);
    assert.equal(result.exitCode, 0, result.output);
    const value = JSON.parse(result.output);
    assert.equal(value.ok, true);
    assert.equal(value.kind, 'game-observer-capabilities');
    assert.deepEqual(value.commands, ['observer_status']);
    for (const flag of ['requestAttempted', 'responseReceived', 'responseBodyReceived',
      'nativeAcceptance', 'nativeOwnershipVerified', 'processIdentityVerified']) assert.equal(value[flag], false);
    f.discovery(0);
    f.strictStorage();
    f.unchanged();
  });

  for (const mode of ['readonly', 'caller']) for (const era of ['legacy', 'modern']) {
    test('MCP ' + mode + '/' + era + ' provider discovery ignores unrelated task storage: ' + broken, async t => {
      const f = fixture(t, broken);
      const unexpected = () => assert.fail('Capabilities must not use task storage or launch.');
      let captures = 0;
      const operationContext = Object.freeze({ remainingMs: () => 30000 });
      const options = { projectPath: f.root, env: {}, inventoryReader: unexpected, taskReader: unexpected,
        createOperationContext() { captures++; return operationContext; } };
      const server = mode === 'caller'
        ? createCallerBoundServer({ ...options, actor, taskStore: unexpected, taskLaunch: unexpected })
        : createReadOnlyServer(options);
      const [wire, serverWire] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: 'game-storage-test', version: '1' }, {
        capabilities: {}, ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
      });
      const serving = await serveStdio(() => server, { transport: serverWire });
      f.closes.push(async () => {
        try { await client.close(); }
        finally { try { await serving.close(); }
          finally { try { await wire.close(); } finally { await serverWire.close(); } } }
      });
      await client.connect(wire);
      assert.equal(client.getProtocolEra(), era);
      const before = captures;
      const reply = await client.callTool({ name: 'shift_game_capabilities', arguments: { operation: 'status' } });
      assert.notEqual(reply.isError, true, JSON.stringify(reply));
      assert.equal(captures, before + 1, 'One original context is captured for this tool call.');
      assert.equal(reply.content.length, 1);
      capabilities(JSON.parse(reply.content[0].text));
      f.discovery(1);
      f.unchanged();
    });
  }
}
