import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createReadOnlyServer } from '../src/mcp-server.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const normalized = file => process.platform === 'win32'
  ? path.resolve(String(file)).toLowerCase() : path.resolve(String(file));
const definitions = [{ operation: 'status', description: 'Owned synthetic status metadata.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false }, writes: false }];

async function fixture(t, era) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-game-capabilities-context-')));
  const counterKey = 'game-capabilities-context:' + root, cleanups = [];
  t.after(async () => {
    t.mock.restoreAll();
    try { for (const close of cleanups.reverse()) await close(); }
    finally { delete globalThis[Symbol.for(counterKey)]; fs.rmSync(root, { recursive: true, force: true }); }
  });
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  fs.mkdirSync(path.join(root, 'artifacts'));
  const helper = 'Owned synthetic locator; never execute.\n';
  fs.writeFileSync(path.join(root, 'helper.exe'), helper);
  const module = [
    'const state = globalThis[Symbol.for(' + JSON.stringify(counterKey) + ')];',
    'state.imports++;',
    'export const gameProviderApiVersion = 1;',
    'export async function createGameProvider() {',
    '  state.factories++; state.afterFactory?.();',
    '  return {',
    '    parse() { state.parse++; throw new Error("Unexpected parse."); },',
    '    validate() { state.validate++; throw new Error("Unexpected validate."); },',
    '    execute() { state.execute++; throw new Error("Unexpected execute."); },',
    '    describe(operation) {',
    '      state.describes.push(operation); state.afterDescribe?.();',
    '      return structuredClone(state.definitions).filter(row => !operation || row.operation === operation);',
    '    }',
    '  };',
    '}',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(root, 'provider.mjs'), module);
  const profile = JSON.stringify({
    schemaVersion: 1, projectId: 'game-capabilities-context',
    artifactRoots: ['artifacts'],
    storage: { adapter: 'sqlite', file: 'coordination.sqlite',
      helperPath: path.join(root, 'helper.exe'), helperSha256: sha(helper) },
    game: { adapter: 'module', module: 'provider.mjs', sha256: sha(module), operations: ['status'] },
  });
  fs.writeFileSync(path.join(root, '.nomera-shift', 'profile.json'), profile);
  const hashes = { 'helper.exe': sha(helper), 'provider.mjs': sha(module), '.nomera-shift/profile.json': sha(profile) };
  const state = { imports: 0, factories: 0, describes: [], parse: 0, validate: 0, execute: 0,
    definitions, afterFactory: null, afterDescribe: null };
  globalThis[Symbol.for(counterKey)] = state;
  let remaining = 30000, invalidOnce = false, stopped = false, captures = 0;
  const operationContext = Object.freeze({ remainingMs() {
    if (invalidOnce) { invalidOnce = false; return NaN; }
    return remaining;
  } });
  const server = createReadOnlyServer({ projectPath: root, env: {},
    createOperationContext() { captures++; return operationContext; } });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], send = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'game-capabilities-context-test', version: '1' }, {
    capabilities: {}, ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => server, { transport: serverWire });
  cleanups.push(async () => {
    try { await client.close(); }
    finally { try { await serving.close(); }
      finally { try { await wire.close(); } finally { await serverWire.close(); } } }
  });
  await client.connect(wire);
  assert.equal(client.getProtocolEra(), era);
  return {
    root, state, isStopped: () => stopped,
    expire() { stopped = true; remaining = 0; },
    invalidateOnce() { stopped = true; invalidOnce = true; },
    async invoke(view) {
      const before = captures;
      await client.callTool({ name: 'shift_game_capabilities', arguments: { view, operation: 'status' } });
      assert.equal(captures, before + 1, 'One original context is captured per tool call.');
      const frame = frames.findLast(value => value.result?.content);
      assert.ok(frame?.result?.content, JSON.stringify(frame));
      const neutral = { content: frame.result.content, ...(frame.result.isError ? { isError: true } : {}) };
      assert.ok(bytes(frame) <= 2048);
      assert.ok(bytes(neutral) <= 1792);
      const value = JSON.parse(neutral.content[0].text);
      assert.equal(neutral.isError === true, value.ok === false);
      return value;
    },
    unchanged() {
      for (const [file, digest] of Object.entries(hashes))
        assert.equal(sha(fs.readFileSync(path.join(root, file))), digest, file);
      assert.deepEqual(fs.readdirSync(root).sort(), ['.nomera-shift', 'artifacts', 'helper.exe', 'provider.mjs']);
      assert.deepEqual(fs.readdirSync(path.join(root, '.nomera-shift')), ['profile.json']);
      assert.deepEqual(fs.readdirSync(path.join(root, 'artifacts')), []);
      for (const key of ['parse', 'validate', 'execute']) assert.equal(state[key], 0, key);
    },
  };
}

function watchFiles(t, f, onModuleRead) {
  const target = normalized(path.join(f.root, 'provider.mjs')), active = new Set();
  const observed = { opens: 0, reads: 0, bytes: 0, closes: 0, closedDescriptor: false, ioAfterStop: 0 };
  const open = fs.openSync, read = fs.readSync, close = fs.closeSync;
  t.mock.method(fs, 'openSync', function (file, ...args) {
    if (f.isStopped()) observed.ioAfterStop++;
    const fd = open.call(this, file, ...args);
    if (normalized(file) === target) { active.add(fd); observed.opens++; }
    return fd;
  });
  t.mock.method(fs, 'readSync', function (...args) {
    if (f.isStopped()) observed.ioAfterStop++;
    const count = read.apply(this, args);
    if (active.has(args[0])) {
      observed.reads++; observed.bytes += count;
      if (count > 0 && onModuleRead) { const stop = onModuleRead; onModuleRead = null; stop(); }
    }
    return count;
  });
  t.mock.method(fs, 'closeSync', function (fd) {
    const selected = active.has(fd), result = close.call(this, fd);
    if (selected) {
      active.delete(fd); observed.closes++;
      try { fs.fstatSync(fd); }
      catch (error) { observed.closedDescriptor = error.code === 'EBADF'; }
    }
    return result;
  });
  return { observed, assertClosed() {
    assert.equal(active.size, 0);
    assert.equal(observed.opens, observed.closes);
    assert.equal(observed.closedDescriptor, true);
    assert.equal(observed.ioAfterStop, 0);
  } };
}

for (const era of ['legacy', 'modern']) for (const view of ['full', 'page']) {
  const suffix = view + ': ' + era;
  test('MCP game capabilities retain ordinary metadata and pages ' + suffix, { timeout: 15000 }, async t => {
    const f = await fixture(t, era), response = await f.invoke(view);
    let value = response;
    if (view === 'page') {
      assert.equal(response.nextOffset, null);
      const document = JSON.parse(response.chunk);
      assert.equal(document.projectId, 'game-capabilities-context');
      assert.equal(document.operation, 'status');
      value = document.value;
    }
    assert.equal(value.ok, true, JSON.stringify(value));
    assert.equal(value.kind, 'game-capabilities');
    assert.equal(value.provider, 'module');
    assert.deepEqual(value.enabledOperations, ['status']);
    assert.deepEqual(value.definitions, definitions);
    assert.equal(f.state.imports, 1);
    assert.equal(f.state.factories, 1);
    assert.deepEqual(f.state.describes, ['status']);
    f.unchanged();
  });

  test('expired MCP game capabilities stop before project I/O ' + suffix, { timeout: 15000 }, async t => {
    const f = await fixture(t, era), watch = watchFiles(t, f);
    f.expire();
    let value;
    try { value = await f.invoke(view); } finally { t.mock.restoreAll(); }
    assert.equal(value.error?.code, 'RUN_DEADLINE_EXCEEDED', JSON.stringify(value));
    assert.equal(watch.observed.ioAfterStop, 0);
    assert.equal(f.state.imports, 0);
    assert.equal(f.state.factories, 0);
    assert.deepEqual(f.state.describes, []);
    f.unchanged();
  });

  for (const invalid of [false, true]) {
    test('MCP game capabilities preserve ' + (invalid ? 'context failure' : 'expiry') +
      ' during the real module read ' + suffix, { timeout: 15000 }, async t => {
      const f = await fixture(t, era);
      const watch = watchFiles(t, f, invalid ? f.invalidateOnce : f.expire);
      let value;
      try { value = await f.invoke(view); } finally { t.mock.restoreAll(); }
      t.diagnostic(JSON.stringify({ view, error: value.error?.code, observed: watch.observed,
        imports: f.state.imports, factories: f.state.factories, describes: f.state.describes.length }));
      assert.equal(value.error?.code, invalid ? 'RUN_CONTEXT_INVALID' : 'RUN_DEADLINE_EXCEEDED',
        JSON.stringify(value));
      watch.assertClosed();
      assert.equal(watch.observed.opens, 1);
      assert.equal(watch.observed.reads, 1);
      assert.ok(watch.observed.bytes > 0);
      assert.equal(f.state.imports, 0);
      assert.equal(f.state.factories, 0);
      assert.deepEqual(f.state.describes, []);
      f.unchanged();
    });
  }

  for (const phase of ['Factory', 'Describe']) {
    test('MCP game capabilities stop further reads after synthetic ' + phase + ' ' + suffix,
      { timeout: 15000 }, async t => {
      const f = await fixture(t, era), watch = watchFiles(t, f);
      f.state['after' + phase] = f.expire;
      let value;
      try { value = await f.invoke(view); } finally { t.mock.restoreAll(); }
      assert.equal(value.error?.code, 'RUN_DEADLINE_EXCEEDED', JSON.stringify(value));
      watch.assertClosed();
      assert.equal(f.state.imports, 1);
      assert.equal(f.state.factories, 1);
      assert.deepEqual(f.state.describes, phase === 'Describe' ? ['status'] : []);
      f.unchanged();
    });
  }
}
