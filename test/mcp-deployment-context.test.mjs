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

const actions = ['list', 'show', 'verify', 'compare'];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const encodedBytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');

async function fixture(t, era) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-mcp-deployment-context-')));
  const cleanups = [];
  t.after(async () => {
    t.mock.restoreAll();
    try { for (const close of cleanups.reverse()) await close(); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  for (const name of ['.nomera-shift', 'installed', 'source']) fs.mkdirSync(path.join(root, name));
  const members = [
    ['first.bin', Buffer.alloc(2 * 1024 * 1024 + 17, 0x61)],
    ['second.bin', Buffer.from('The next member must not be read after expiry.\n')],
  ];
  const files = {};
  for (const tree of ['installed', 'source']) for (const [name, bytes] of members) {
    const relative = tree + '/' + name;
    fs.writeFileSync(path.join(root, relative), bytes);
    files[relative] = sha(bytes);
  }
  const manifest = JSON.stringify({ files: members.map(([name, bytes]) =>
    ({ path: name, bytes: bytes.length, sha256: sha(bytes) })), release: 'context-fixture' });
  fs.writeFileSync(path.join(root, 'manifest.json'), manifest);
  files['manifest.json'] = sha(manifest);
  const profile = JSON.stringify({
    schemaVersion: 1, projectId: 'mcp-deployment-context',
    artifactRoots: ['.'],
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'absent-helper') },
    deployments: { game: { root: 'installed', sourceRoot: 'source',
      manifest: { path: 'manifest.json', sha256: sha(manifest), versions: { game: '/release' } } } },
  });
  fs.writeFileSync(path.join(root, '.nomera-shift', 'profile.json'), profile);
  files['.nomera-shift/profile.json'] = sha(profile);
  let remaining = 30000, invalidOnce = false, captures = 0;
  const operationContext = Object.freeze({ remainingMs() {
    if (invalidOnce) { invalidOnce = false; return NaN; }
    return remaining;
  } });
  const server = createReadOnlyServer({ projectPath: root, env: {},
    createOperationContext() { captures++; return operationContext; } });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], send = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'deployment-context-test', version: '1' }, {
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
    root,
    expire() { remaining = 0; },
    invalidateOnce() { invalidOnce = true; },
    async invoke(action) {
      const before = captures;
      await client.callTool({ name: 'shift_deployments', arguments: {
        view: action, ...(action === 'list' ? {} : { deploymentId: 'game' }),
      } });
      assert.equal(captures, before + 1, 'One original context is captured for the tool call.');
      const frame = frames.findLast(value => value.result?.content);
      assert.ok(frame?.result?.content, JSON.stringify(frame));
      const result = { content: frame.result.content, ...(frame.result.isError ? { isError: true } : {}) };
      assert.ok(encodedBytes(frame) <= 2048, JSON.stringify(frame));
      assert.ok(encodedBytes(result) <= 1792);
      const value = JSON.parse(result.content[0].text);
      assert.equal(result.isError === true, value.ok === false);
      return value;
    },
    unchanged() {
      for (const [file, digest] of Object.entries(files))
        assert.equal(sha(fs.readFileSync(path.join(root, file))), digest, file);
      assert.deepEqual(fs.readdirSync(path.join(root, '.nomera-shift')), ['profile.json']);
      assert.deepEqual(fs.readdirSync(root).sort(), ['.nomera-shift', 'installed', 'manifest.json', 'source']);
    },
  };
}

function stopAfterRealRead(t, f, target, invalid = false) {
  const selected = new Map(['manifest.json', 'installed/first.bin', 'installed/second.bin',
    'source/first.bin', 'source/second.bin'].map(name => [path.join(f.root, name), name]));
  const observed = Object.fromEntries([...selected.values()].map(name =>
    [name, { opens: 0, reads: 0, bytes: 0, closes: 0, closedDescriptor: false }]));
  const active = new Map();
  let stopped = false, readsAfterStop = 0;
  const open = fs.openSync, read = fs.readSync, close = fs.closeSync;
  t.mock.method(fs, 'openSync', function (file, ...args) {
    const descriptor = open.call(this, file, ...args);
    const name = selected.get(String(file));
    if (name) { active.set(descriptor, name); observed[name].opens++; }
    return descriptor;
  });
  t.mock.method(fs, 'readSync', function (...args) {
    const alreadyStopped = stopped;
    const count = read.apply(this, args);
    const name = active.get(args[0]);
    if (alreadyStopped) readsAfterStop++;
    if (name) {
      observed[name].reads++;
      observed[name].bytes += count;
      if (!stopped && name === target && count > 0) {
        stopped = true;
        if (invalid) f.invalidateOnce(); else f.expire();
      }
    }
    return count;
  });
  t.mock.method(fs, 'closeSync', function (descriptor) {
    const name = active.get(descriptor);
    const result = close.call(this, descriptor);
    if (name) {
      active.delete(descriptor);
      observed[name].closes++;
      try { fs.fstatSync(descriptor); }
      catch (error) { observed[name].closedDescriptor = error.code === 'EBADF'; }
    }
    return result;
  });
  return {
    observed,
    assertStopped() {
      assert.equal(stopped, true, 'A real selected read must reach the stop point.');
      assert.equal(readsAfterStop, 0);
      assert.equal(active.size, 0);
      assert.equal(observed[target].opens, 1);
      assert.equal(observed[target].reads, 1);
      assert.ok(observed[target].bytes > 0);
      assert.equal(observed[target].closes, 1);
      assert.equal(observed[target].closedDescriptor, true);
    },
  };
}

for (const era of ['legacy', 'modern']) {
  for (const action of actions) {
    test('MCP deployment ' + action + ' preserves ordinary observations: ' + era, { timeout: 15000 }, async t => {
      const f = await fixture(t, era), value = await f.invoke(action);
      assert.equal(value.ok, true, JSON.stringify(value));
      assert.equal(value.runtimeObserved, false);
      if (action === 'list') {
        assert.deepEqual(value.items, ['game']);
        assert.equal(value.configurationOnly, true);
      } else {
        assert.equal(value.files, 2);
        assert.equal(value.filesVerified, action !== 'show');
        if (action !== 'show') assert.equal(value.installed.matched, 2);
        if (action === 'compare') assert.equal(value.source.matched, 2);
      }
      f.unchanged();
    });

    test('expired MCP deployment ' + action + ' stops before project I/O: ' + era, { timeout: 15000 }, async t => {
      const f = await fixture(t, era);
      let io = 0;
      const open = fs.openSync, realpath = fs.realpathSync.native;
      t.mock.method(fs, 'openSync', function (...args) { io++; return open.apply(this, args); });
      t.mock.method(fs.realpathSync, 'native', function (...args) { io++; return realpath.apply(this, args); });
      f.expire();
      let value;
      try { value = await f.invoke(action); } finally { t.mock.restoreAll(); }
      assert.equal(value.error?.code, 'RUN_DEADLINE_EXCEEDED', JSON.stringify(value));
      assert.equal(io, 0);
      f.unchanged();
    });
  }

  for (const action of ['show', 'verify', 'compare']) {
    test('MCP deployment ' + action + ' retains expiry during manifest read: ' + era, { timeout: 15000 }, async t => {
      const f = await fixture(t, era), watch = stopAfterRealRead(t, f, 'manifest.json');
      let value;
      try { value = await f.invoke(action); } finally { t.mock.restoreAll(); }
      t.diagnostic(JSON.stringify({ action, error: value.error?.code, observed: watch.observed }));
      assert.equal(value.error?.code, 'RUN_DEADLINE_EXCEEDED', JSON.stringify(value));
      watch.assertStopped();
      for (const tree of ['installed', 'source']) for (const name of ['first.bin', 'second.bin'])
        assert.equal(watch.observed[tree + '/' + name].opens, 0);
      f.unchanged();
    });
  }

  test('MCP deployment preserves a one-time context failure from the manifest read: ' + era,
    { timeout: 15000 }, async t => {
      const f = await fixture(t, era), watch = stopAfterRealRead(t, f, 'manifest.json', true);
      let value;
      try { value = await f.invoke('verify'); } finally { t.mock.restoreAll(); }
      assert.equal(value.error?.code, 'RUN_CONTEXT_INVALID', JSON.stringify(value));
      watch.assertStopped();
      for (const tree of ['installed', 'source']) for (const name of ['first.bin', 'second.bin'])
        assert.equal(watch.observed[tree + '/' + name].opens, 0);
      f.unchanged();
    });

  for (const action of ['verify', 'compare']) {
    test('MCP deployment ' + action + ' stops subsequent member reads: ' + era, { timeout: 15000 }, async t => {
      const f = await fixture(t, era), watch = stopAfterRealRead(t, f, 'installed/first.bin');
      let value;
      try { value = await f.invoke(action); } finally { t.mock.restoreAll(); }
      t.diagnostic(JSON.stringify({ action, error: value.error?.code, observed: watch.observed }));
      assert.equal(value.error?.code, 'RUN_DEADLINE_EXCEEDED', JSON.stringify(value));
      watch.assertStopped();
      assert.equal(watch.observed['installed/first.bin'].bytes, 1024 * 1024);
      for (const name of ['installed/second.bin', 'source/first.bin', 'source/second.bin'])
        assert.equal(watch.observed[name].opens, 0);
      f.unchanged();
    });
  }
}
