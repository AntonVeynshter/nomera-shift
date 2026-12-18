import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createExecutionContext, isExecutionControlError } from '../src/execution-context.mjs';
import { loadProject } from '../src/profile-composition.mjs';
import { checkProjectCommand } from '../src/command-preflight.mjs';
import { runCLI } from '../src/cli.mjs';
import { createReadOnlyServer } from '../src/mcp-server.mjs';

const PROJECT = 'm13-command-context';
const REF = 'command.json';
const RESOURCE = 'fixture-target';
const sha = value => createHash('sha256').update(value).digest('hex');
const key = file => typeof file !== 'string' ? null
  : process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
const frameBytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');

function clock() {
  let now = 0;
  const operationContext = createExecutionContext({ deadlineMs: 100 }, { now: () => now });
  return { operationContext, set(value) { now = value; }, get now() { return now; } };
}

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-command-context-')));
  const movedRoot = root + '-displaced';
  const cleanups = [];
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  const input = Buffer.from('Pinned ordinary input: Ø\u{1f600}\n', 'utf8');
  const command = {
    schemaVersion: 1, executable: path.join(root, 'inert-command.bin'), args: ['never-run'],
    cwd: '.', resourceId: RESOURCE,
    inputs: [{ ref: 'input.txt', sha256: sha(input), bytes: input.length }],
    artifacts: ['output.json'], resultRef: 'output.json',
  };
  const commandBytes = Buffer.from(JSON.stringify(command) + '\n');
  const profileBytes = Buffer.from(JSON.stringify({
    schemaVersion: 1, projectId: PROJECT,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite' },
    artifactRoots: ['.'],
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    runner: { adapter: 'local', commands: { [REF]: sha(commandBytes) } },
  }) + '\n');
  const files = new Map([
    ['input.txt', input], [REF, commandBytes],
    ['inert-command.bin', Buffer.from('Synthetic metadata-only file; never execute.\n')],
    ['.nomera-shift/profile.json', profileBytes],
  ]);
  for (const [ref, bytes] of files) fs.writeFileSync(path.join(root, ref), bytes, { flag: 'wx' });
  const f = {
    root, movedRoot, cleanups, files, input, digest: sha(commandBytes), moved: false,
    profileFile: path.join(root, '.nomera-shift', 'profile.json'),
    commandFile: path.join(root, REF), inputFile: path.join(root, 'input.txt'),
  };
  t.after(async () => {
    const failures = [];
    for (const close of cleanups.reverse()) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    try {
      const sourceRoot = f.moved ? movedRoot : root;
      for (const [ref, bytes] of files) assert.deepEqual(fs.readFileSync(path.join(sourceRoot, ref)), bytes);
      for (const ref of ['.nomera-shift/coordination.sqlite', '.nomera-shift/details', '.nomera-shift/operations', 'output.json'])
        assert.equal(fs.existsSync(path.join(sourceRoot, ref)), false, 'No Store, detail or operation publication.');
    } catch (error) { failures.push(error); }
    for (const owned of [root, ...(f.moved ? [movedRoot] : [])]) {
      try { fs.rmSync(owned, { recursive: true, force: true }); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Owned command-context cleanup failed.');
  });
  return f;
}

// Delegates every real operation. Expiry is caused by the original M12 clock,
// never by a fabricated I/O error, substitute file data or a fake command service.
function observeFiles(t, f, c, hooks = {}) {
  const opened = new Map(), opens = new Map(), closes = new Map(), mocks = [];
  const events = [], late = [];
  let completed, restored = false;
  const inside = file => {
    const p = key(file), root = key(f.root);
    return p !== null && (p === root || p.startsWith(root + path.sep));
  };
  const note = (name, file) => {
    if (!inside(file)) return;
    events.push({ name, file: key(file) });
    if (c.now >= 100 && name !== 'closeSync') late.push({ name, file: key(file) });
  };
  const install = (object, name, wrapper) => {
    const original = object[name];
    const mock = t.mock.method(object, name, wrapper(original));
    mocks.push(mock);
  };
  install(fs, 'openSync', original => function (file, ...args) {
    note('openSync', file);
    const descriptor = original.call(this, file, ...args);
    if (inside(file)) {
      opened.set(descriptor, key(file));
      opens.set(key(file), (opens.get(key(file)) ?? 0) + 1);
    }
    return descriptor;
  });
  install(fs, 'readSync', original => function (descriptor, ...args) {
    const file = opened.get(descriptor);
    note('readSync', file);
    const count = original.call(this, descriptor, ...args);
    if (file === key(f.inputFile) && count > 0) hooks.afterInputRead?.(count);
    return count;
  });
  install(fs, 'fstatSync', original => function (descriptor, ...args) {
    note('fstatSync', opened.get(descriptor));
    return original.call(this, descriptor, ...args);
  });
  install(fs, 'closeSync', original => function (descriptor, ...args) {
    const file = opened.get(descriptor);
    note('closeSync', file);
    const result = original.call(this, descriptor, ...args);
    if (file !== undefined) {
      opened.delete(descriptor);
      closes.set(file, (closes.get(file) ?? 0) + 1);
      hooks.afterClose?.(file, closes.get(file));
    }
    return result;
  });
  for (const name of ['lstatSync', 'statSync', 'existsSync', 'readFileSync', 'readdirSync',
    'writeFileSync', 'mkdirSync', 'renameSync', 'unlinkSync']) {
    install(fs, name, original => function (file, ...args) {
      note(name, file);
      return original.call(this, file, ...args);
    });
  }
  install(fs.realpathSync, 'native', original => function (file, ...args) {
    note('realpathSync.native', file);
    const result = original.call(this, file, ...args);
    if (completed !== undefined && key(file) === key(f.root)) hooks.afterCompletedRoot?.();
    return result;
  });
  install(JSON, 'stringify', original => function (value, ...args) {
    const result = original.call(this, value, ...args);
    if (completed === undefined && value?.kind === 'command-preflight' && value.status === 'files-verified') {
      completed = JSON.parse(result);
      hooks.afterCompletedEncoding?.(completed);
    }
    return result;
  });
  return {
    events, late, opened, opens, closes,
    get completed() { return completed; },
    count(map, file) { return map.get(key(file)) ?? 0; },
    restore() {
      if (restored) return;
      restored = true;
      for (const mock of mocks.reverse()) mock.mock.restore();
    },
  };
}

function assertComplete(value, f) {
  const { startedAt, observedAt, ...rest } = value;
  assert.equal(new Date(startedAt).toISOString(), startedAt);
  assert.equal(new Date(observedAt).toISOString(), observedAt);
  assert.deepEqual(rest, {
    ok: true, kind: 'command-preflight', status: 'files-verified',
    projectId: PROJECT, commandRef: REF, commandDigest: f.digest,
    resourceId: RESOURCE, resourceBoundByCommand: true, inputPinsDeclared: true,
    inputFiles: 1, inputBytes: f.input.length, outputFiles: 1, outputsAbsent: true,
    scope: 'declared-command-files', launchAuthorized: false, reservationCreated: false,
    taskStateChanged: false, filesFrozen: false, nativeCompatibilityChecked: false,
  });
}

function assertClosed(observed) {
  assert.equal(observed.opened.size, 0, 'All real producer descriptors closed.');
  for (const [file, count] of observed.opens) assert.equal(observed.closes.get(file), count, file);
  assert.deepEqual(observed.late, [], 'Expiry allows required close, not another file phase.');
}

function assertInputCutoff(observed, f, c) {
  assert.equal(observed.count(observed.opens, f.commandFile), 1, 'No second command read after input expiry.');
  assert.equal(observed.count(observed.opens, f.inputFile), 1);
  assert.equal(observed.count(observed.closes, f.inputFile), 1);
  assert.equal(observed.count(observed.opens, f.profileFile), 2, 'Current profile plus initial approval only.');
  assert.equal(observed.completed, undefined);
  assert.equal(c.operationContext.remainingMs(), 0);
  assertClosed(observed);
}

function phaseCutoff(f, c) {
  return {
    afterClose(file, count) {
      if (file === key(f.profileFile) && count === 1) c.set(30);
    },
    afterInputRead() { c.set(100); },
  };
}

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Command-context SDK fixture timed out.')), 5000);
    })]);
  } finally { clearTimeout(timer); }
}

async function connect(f, c, era) {
  const contexts = [];
  const server = createReadOnlyServer({
    projectPath: f.root, env: {},
    createOperationContext() { contexts.push(c.operationContext); return c.operationContext; },
  });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], requests = [];
  const send = serverWire.send.bind(serverWire), request = wire.send.bind(wire);
  serverWire.send = (message, options) => { frames.push(structuredClone(message)); return send(message, options); };
  wire.send = (message, options) => { requests.push(structuredClone(message)); return request(message, options); };
  const client = new Client({ name: 'command-context-fixture', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  let serving, closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { await bounded(client.close()); }
    finally {
      try { if (serving) await bounded(serving.close()); }
      finally { try { await wire.close(); } finally { await serverWire.close(); } }
    }
  };
  try {
    serving = serveStdio(() => server, { transport: serverWire });
    await bounded(client.connect(wire));
    assert.equal(client.getProtocolEra(), era);
    assert.equal(contexts.length, 0, 'Startup and SDK negotiation have separate contexts.');
    f.cleanups.push(close);
    return { contexts, async call() {
      const result = await bounded(client.callTool({ name: 'shift_command_check',
        arguments: { commandRef: REF, resourceId: RESOURCE } }));
      assert.equal(result.content.length, 1);
      assert.equal(result.content[0].type, 'text');
      const sent = requests.filter(message => message.method === 'tools/call').at(-1);
      assert.ok(sent);
      const frame = frames.findLast(message => message.id === sent.id && message.result?.content);
      assert.ok(frame, 'The actual tool response frame is retained.');
      assert.ok(frameBytes(frame) <= 2048, 'The whole actual RPC frame fits its output cap.');
      assert.equal(contexts.length, 1);
      assert.equal(contexts[0], c.operationContext);
      return { result, payload: JSON.parse(result.content[0].text) };
    } };
  } catch (error) { await close(); throw error; }
}

function assertControl(received, code) {
  assert.equal(received.result.isError, true);
  assert.equal(received.payload.ok, false);
  assert.equal(received.payload.error.code, code);
}

test('command preflight refuses an already expired original context before project I/O', t => {
  const f = fixture(t);
  const profile = loadProject(f.root, { capability: 'command', resolveTaskHelper: false, resolveArtifactRoots: false });
  const c = clock();
  c.set(100);
  const observed = observeFiles(t, f, c);
  try {
    assert.throws(() => checkProjectCommand(profile, REF, { resourceId: RESOURCE, operationContext: c.operationContext }),
      error => isExecutionControlError(error) && error.code === 'RUN_DEADLINE_EXCEEDED');
  } finally { observed.restore(); }
  assert.deepEqual(observed.events, []);
  assertClosed(observed);
});

test('CLI command check uses one context across profile, approval and the actual input read', async t => {
  const f = fixture(t), c = clock();
  const observed = observeFiles(t, f, c, phaseCutoff(f, c));
  let stores = 0, reply;
  try {
    reply = await runCLI(['command', 'check', REF, '--resource', RESOURCE, '--project', f.root], {
      env: {}, operationContext: c.operationContext,
      openStore() { stores += 1; throw new Error('Command checking must not open task authority.'); },
    });
  } finally { observed.restore(); }
  assert.equal(reply.exitCode, 1);
  assert.equal(JSON.parse(reply.output).error.code, 'RUN_DEADLINE_EXCEEDED');
  assert.ok(Buffer.byteLength(reply.output) <= 2048);
  assert.equal(stores, 0);
  assertInputCutoff(observed, f, c);
});

test('CLI preserves the complete preflight value when its pure response encoding crosses the deadline', async t => {
  const f = fixture(t), c = clock();
  const observed = observeFiles(t, f, c, { afterCompletedEncoding() { c.set(100); } });
  let stores = 0, reply;
  try {
    reply = await runCLI(['command', 'check', REF, '--resource', RESOURCE, '--project', f.root], {
      env: {}, operationContext: c.operationContext,
      openStore() { stores += 1; throw new Error('Command checking must not open task authority.'); },
    });
  } finally { observed.restore(); }
  assert.equal(reply.exitCode, 0, reply.output);
  const value = JSON.parse(reply.output);
  assertComplete(value, f);
  assert.deepEqual(value, observed.completed);
  assert.ok(Buffer.byteLength(reply.output) <= 2048);
  assert.equal(observed.count(observed.opens, f.commandFile), 2);
  assert.equal(observed.count(observed.opens, f.profileFile), 3);
  assert.equal(stores, 0);
  assert.equal(c.operationContext.remainingMs(), 0);
  assertClosed(observed);
});

for (const era of ['legacy', 'modern']) {
  test('MCP command check rejects initial expiry before any request file phase: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), c = clock(), session = await connect(f, c, era);
      c.set(100);
      const observed = observeFiles(t, f, c);
      let received;
      try { received = await session.call(); } finally { observed.restore(); }
      assertControl(received, 'RUN_DEADLINE_EXCEEDED');
      assert.deepEqual(observed.events, []);
      assertClosed(observed);
    });

  test('MCP command check preserves the nominal input-read deadline and closes its descriptor: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), c = clock(), session = await connect(f, c, era);
      const observed = observeFiles(t, f, c, phaseCutoff(f, c));
      let received;
      try { received = await session.call(); } finally { observed.restore(); }
      assertControl(received, 'RUN_DEADLINE_EXCEEDED');
      assertInputCutoff(observed, f, c);
    });

  for (const cutoff of ['encoding', 'post-scope']) {
    test('MCP retains the actual completed command observation after ' + cutoff + ' expiry: ' + era,
      { timeout: 15000 }, async t => {
        const f = fixture(t), c = clock(), session = await connect(f, c, era);
        let postRoots = 0;
        const observed = observeFiles(t, f, c, {
          afterCompletedEncoding() { if (cutoff === 'encoding') c.set(100); },
          afterCompletedRoot() { postRoots += 1; c.set(100); },
        });
        let received;
        try { received = await session.call(); } finally { observed.restore(); }
        assert.notEqual(received.result.isError, true);
        assertComplete(received.payload, f);
        assert.deepEqual(received.payload, observed.completed);
        assert.equal(observed.count(observed.opens, f.commandFile), 2);
        assert.equal(observed.count(observed.opens, f.inputFile), 1);
        assert.equal(observed.count(observed.opens, f.profileFile), 3);
        assert.equal(postRoots, cutoff === 'post-scope' ? 1 : 0);
        assert.equal(c.operationContext.remainingMs(), 0);
        assertClosed(observed);
      });
  }

  test('MCP does not suppress an invalid original context after a complete command result: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), c = clock(), session = await connect(f, c, era);
      const observed = observeFiles(t, f, c, { afterCompletedEncoding() { c.set(NaN); } });
      let received;
      try { received = await session.call(); } finally { observed.restore(); }
      assert.ok(observed.completed);
      assertControl(received, 'RUN_CONTEXT_INVALID');
      assert.equal(observed.count(observed.opens, f.commandFile), 2);
      assertClosed(observed);
    });

  test('MCP still refuses a real selected-directory identity change after command completion: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), c = clock(), session = await connect(f, c, era);
      const observed = observeFiles(t, f, c, {
        afterCompletedEncoding() {
          fs.renameSync(f.root, f.movedRoot);
          f.moved = true;
          fs.mkdirSync(f.root);
        },
      });
      let received;
      try { received = await session.call(); } finally { observed.restore(); }
      assert.ok(observed.completed);
      assertControl(received, 'MCP_PROJECT_CHANGED');
      assert.equal(c.operationContext.remainingMs(), 100);
      assert.equal(observed.count(observed.opens, f.commandFile), 2);
      assertClosed(observed);
    });
}
