import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createExecutionContext } from '../src/execution-context.mjs';
import { runCLI } from '../src/cli.mjs';
import { createReadOnlyServer } from '../src/mcp-server.mjs';

const PROJECT = 'doctor-caller-context';
const key = value => typeof value !== 'string' ? null
  : process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-doctor-caller-')));
  const privateRoot = path.join(root, '.nomera-shift');
  fs.mkdirSync(privateRoot);
  fs.mkdirSync(path.join(root, 'src'));
  const profileFile = path.join(privateRoot, 'profile.json');
  const bytes = JSON.stringify({ schemaVersion: 1, projectId: PROJECT,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite' }, artifactRoots: ['.'],
    sourceRead: { roots: ['src'] } }) + '\n';
  fs.writeFileSync(profileFile, bytes);
  const f = { root, profileFile, sourceRoot: path.join(root, 'src'), close: [], storeCalls: 0 };
  t.after(async () => {
    try {
      for (const close of f.close.reverse()) await close();
      assert.equal(fs.readFileSync(profileFile, 'utf8'), bytes);
      assert.deepEqual(fs.readdirSync(privateRoot), ['profile.json']);
      assert.deepEqual(fs.readdirSync(f.sourceRoot), []);
      assert.equal(f.storeCalls, 0, 'Diagnostics never opens task authority.');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  return f;
}

function clock() {
  let elapsed = 0;
  return { context: createExecutionContext({ deadlineMs: 100 }, { now: () => elapsed }),
    get now() { return elapsed; }, set(value) { elapsed = value; } };
}

function observeMetadata(t, f, c, expire) {
  const mocks = [], profileDescriptors = new Set(), late = [];
  let profiles = 0, reachedSource = false;
  const note = (name, filename) => {
    const file = key(filename), root = key(f.root);
    if (c.now >= 100 && file !== null && (file === root || file.startsWith(root + path.sep)))
      late.push({ name, file });
  };
  const install = (object, name, wrap) => {
    const original = object[name];
    mocks.push(t.mock.method(object, name, wrap(original)));
  };
  install(fs, 'openSync', original => function (filename, ...args) {
    note('openSync', filename);
    const descriptor = original.call(this, filename, ...args);
    if (key(filename) === key(f.profileFile)) profileDescriptors.add(descriptor);
    return descriptor;
  });
  install(fs, 'closeSync', original => function (descriptor, ...args) {
    const result = original.call(this, descriptor, ...args);
    if (profileDescriptors.delete(descriptor) && ++profiles === 1) c.set(20);
    return result;
  });
  install(fs, 'lstatSync', original => function (filename, ...args) {
    note('lstatSync', filename);
    const result = original.call(this, filename, ...args);
    if (key(filename) === key(f.sourceRoot) && !reachedSource) {
      assert.ok(profiles > 0, 'The real profile read completed before diagnostic metadata.');
      assert.equal(c.now, 20, 'The original clock already includes profile work.');
      reachedSource = true;
      if (expire) c.set(100);
    }
    return result;
  });
  for (const name of ['statSync', 'existsSync', 'readFileSync', 'readdirSync']) {
    install(fs, name, original => function (filename, ...args) {
      note(name, filename);
      return original.call(this, filename, ...args);
    });
  }
  install(fs.realpathSync, 'native', original => function (filename, ...args) {
    note('realpathSync.native', filename);
    return original.call(this, filename, ...args);
  });
  return { late, get reachedSource() { return reachedSource; },
    restore() { for (const mock of mocks.reverse()) mock.mock.restore(); } };
}

function check(value, error, observed, c, expire) {
  assert.equal(observed.reachedSource, true, 'The test reached a real doctor metadata phase.');
  assert.deepEqual(observed.late, [], 'No new project metadata or reads after the original deadline.');
  if (expire) {
    assert.equal(error, true);
    assert.equal(value.ok, false);
    assert.equal(value.error.code, 'RUN_DEADLINE_EXCEEDED');
    assert.equal(c.context.remainingMs(), 0);
  } else {
    assert.equal(error, false);
    assert.equal(value.ok, true);
    assert.equal(value.kind, 'project-diagnostics');
    assert.equal(value.projectId, PROJECT);
    assert.equal(value.readOnly, true);
    assert.equal(value.task.storeOpened, false);
    assert.equal(value.task.operationTested, false);
    assert.equal(value.sourceRead.roots.present, 1);
    assert.equal(value.sourceRead.operationTested, false);
    assert.equal(c.context.remainingMs(), 80);
  }
}

for (const expire of [true, false]) {
  test('CLI doctor ' + (expire ? 'stops after real metadata exhausts the original deadline' : 'retains ordinary diagnostics'),
    { timeout: 10000 }, async t => {
      const f = fixture(t), c = clock(), observed = observeMetadata(t, f, c, expire);
      let reply;
      try {
        reply = await runCLI(['doctor', '--project', f.root], { env: {}, operationContext: c.context,
          openStore() { f.storeCalls += 1; throw new Error('Doctor must not open the task store.'); } });
      } finally { observed.restore(); }
      assert.ok(Buffer.byteLength(reply.output) <= 2048);
      check(JSON.parse(reply.output), reply.exitCode !== 0, observed, c, expire);
    });

  for (const era of ['legacy', 'modern']) {
    test('MCP doctor ' + (expire ? 'stops after real metadata exhausts the original deadline: ' : 'retains ordinary diagnostics: ') + era,
      { timeout: 10000 }, async t => {
        const f = fixture(t), c = clock();
        let contexts = 0;
        const server = createReadOnlyServer({ projectPath: f.root, env: {},
          createOperationContext() { contexts += 1; return c.context; },
          inventoryReader() { f.storeCalls += 1; throw new Error('Doctor must not read task inventory.'); },
          taskReader() { f.storeCalls += 1; throw new Error('Doctor must not read tasks.'); } });
        const [wire, serverWire] = InMemoryTransport.createLinkedPair();
        const frames = [], send = serverWire.send.bind(serverWire);
        serverWire.send = (message, options) => {
          frames.push(structuredClone(message));
          return send(message, options);
        };
        const client = new Client({ name: 'doctor-caller-context', version: '1' }, { capabilities: {},
          ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}) });
        const serving = serveStdio(() => server, { transport: serverWire });
        f.close.push(async () => {
          try { await client.close(); }
          finally {
            try { await serving.close(); }
            finally { try { await wire.close(); } finally { await serverWire.close(); } }
          }
        });
        await client.connect(wire);
        assert.equal(client.getProtocolEra(), era);
        assert.equal(contexts, 0);
        const observed = observeMetadata(t, f, c, expire);
        let reply;
        try { reply = await client.callTool({ name: 'shift_doctor', arguments: {} }); }
        finally { observed.restore(); }
        assert.equal(contexts, 1, 'Each real tool call captures the original context once.');
        const frame = frames.findLast(message => message.result?.content);
        assert.ok(frame);
        assert.ok(Buffer.byteLength(JSON.stringify(frame) + '\n') <= 2048);
        check(JSON.parse(reply.content[0].text), reply.isError === true, observed, c, expire);
      });
  }
}
