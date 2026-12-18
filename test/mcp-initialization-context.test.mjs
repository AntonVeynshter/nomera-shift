import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createInitializationServer } from '../src/mcp-server.mjs';
import { initializeProjectState } from '../src/project-initialization.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { openStore, StoreError } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';

const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const canonical = value => {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
};

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Initialization context SDK fixture timed out.')), 15000);
    })]);
  } finally { clearTimeout(timer); }
}

function fixture(t, mode, storeFailure) {
  const root = fs.realpathSync.native(fs.mkdtempSync(
    path.join(fs.realpathSync.native(os.tmpdir()), 'shift-init-mcp-context-')));
  const f = { root, mode, file: path.join(root, '.nomera-shift', 'profile.json'),
    db: path.join(root, '.nomera-shift', 'coordination.sqlite'), sessions: [], handles: [],
    now: 0, factories: 0, initializers: 0, opens: 0, closes: 0, handleCloses: 0 };
  f.context = createExecutionContext({ deadlineMs: 1000 }, { now: () => f.now });
  f.initializer = async (selectedRoot, options, runtime) => {
    f.initializers++;
    assert.equal(selectedRoot, f.root);
    assert.equal(runtime.sourceOnly, mode === 'source-only');
    assert.strictEqual(runtime.operationContext, f.context, 'The original request object reaches the shared helper.');
    f.nativeOptions = structuredClone(options);
    f.outcome = await initializeProjectState(selectedRoot, options, {
      ...runtime,
      openStore(settings) {
        f.opens++;
        assert.equal(mode, 'task', 'Source-only initialization must never open Store.');
        assert.equal(settings.initialize, true);
        assert.equal(settings.dbPath, f.db);
        assert.strictEqual(settings.operationContext, f.context, 'SQLite receives the same original object.');
        f.publishedBytes = fs.readFileSync(f.file);
        const actual = openStore(settings);
        let closed = false;
        f.handles.push(() => { if (!closed) { closed = true; actual.close(); } });
        const closeActual = () => {
          assert.equal(f.closes, 0, 'The actual SQLite handle closes exactly once.');
          f.closes++;
          closed = true;
          actual.close();
        };
        if (storeFailure === 'acknowledgement') {
          closeActual();
          f.injected = new StoreError('BACKEND_ERROR', 'Controlled lost acknowledgement after actual SQLite initialization.');
          throw f.injected;
        }
        return new Proxy(actual, {
          get(target, property) {
            if (property === 'close') return () => {
              f.handleCloses++;
              closeActual();
              if (storeFailure === 'close') {
                f.injected = new StoreError('STORE_CLOSE_FAILED', 'Controlled failure after the actual SQLite close.');
                throw f.injected;
              }
            };
            const value = Reflect.get(target, property, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
      },
    });
    return f.outcome;
  };
  t.after(async () => {
    const failures = [];
    for (const close of f.sessions.reverse()) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    for (const close of f.handles.reverse()) {
      try { close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Owned MCP cleanup failed; retain fixture.');
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  return f;
}

async function connect(f, era) {
  const server = createInitializationServer({ projectPath: f.root, initializationMode: f.mode,
    createOperationContext() { f.factories++; return f.context; },
    projectInitializer: f.initializer });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], sent = [];
  const reply = serverWire.send.bind(serverWire), send = wire.send.bind(wire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return reply(...args); };
  wire.send = (...args) => { sent.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'init-context-fixture', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => server, { transport: serverWire });
  let closing;
  f.sessions.push(() => closing ??= (async () => {
    try { await bounded(client.close()); }
    finally {
      try { await bounded(serving.close()); }
      finally { await wire.close(); await serverWire.close(); }
    }
  })());
  await bounded(client.connect(wire));
  assert.equal(client.getProtocolEra(), era);
  const tool = f.mode === 'task' ? 'shift_init' : 'shift_init_source_only';
  assert.deepEqual((await bounded(client.listTools({}))).tools.map(value => value.name), [tool]);
  assert.equal(f.factories, 0, 'Startup and discovery do not manufacture a tool-operation context.');
  return async input => {
    const before = frames.length, requests = sent.length;
    const normalized = await bounded(client.callTool({ name: tool, arguments: input }));
    assert.equal(sent.slice(requests).filter(value => value.method === 'tools/call').length, 1);
    const frame = frames.slice(before).findLast(value => value.result?.content);
    assert.ok(frame);
    assert.equal(frame.error, undefined);
    assert.ok(bytes(frame) <= 2048);
    assert.equal(frame.result.content.length, 1);
    assert.equal(frame.result.content[0].type, 'text');
    assert.deepEqual(normalized.content, frame.result.content);
    return { frame, value: JSON.parse(frame.result.content[0].text) };
  };
}

function refusal(response, code, started, initialization, id) {
  assert.equal(response.frame.result.isError, true);
  assert.equal(response.value.ok, false);
  assert.equal(response.value.error?.code, code);
  assert.equal(typeof response.value.error.message, 'string');
  assert.equal(response.value.initializationStarted, started);
  assert.equal(response.value.retryOperation, false);
  if (initialization === undefined) {
    for (const field of ['initialization', 'profile', 'projectId'])
      assert.equal(Object.hasOwn(response.value, field), false);
  } else {
    assert.deepEqual(response.value.initialization, initialization);
    assert.equal(response.value.profile, '.nomera-shift/profile.json');
    assert.equal(response.value.projectId, id);
  }
}

function emptyAuthority(f, id) {
  assert.equal(fs.readFileSync(f.db).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const client = createSqliteClient({ dbPath: f.db, projectId: id, readOnly: true });
  let exported;
  try { exported = client.call('export'); } finally { client.close(); }
  assert.equal(exported.projectId, id);
  assert.equal(exported.ledger.seq, 0);
  for (const field of ['tasks', 'resources', 'events', 'receipts']) assert.deepEqual(exported[field], []);
}

for (const era of ['legacy', 'modern']) {
  test(era + ' initializer receives the original context; expired entry performs no project I/O',
    { concurrency: false, timeout: 30000 }, async t => {
      for (const mode of ['task', 'source-only']) {
        const f = fixture(t, mode), call = await connect(f, era), id = 'original-' + mode + '-' + era;
        const response = await call({ id });
        assert.equal(response.frame.result.isError ?? false, false);
        assert.equal(response.value.ok, true);
        assert.equal(response.value.projectId, id);
        assert.deepEqual(f.nativeOptions, { id });
        assert.equal(f.factories, 1);
        assert.equal(f.initializers, 1);
        assert.equal(f.outcome.ok, true);
        assert.equal(f.opens, mode === 'task' ? 1 : 0);
        assert.equal(f.closes, mode === 'task' ? 1 : 0);
        if (mode === 'task') emptyAuthority(f, id);
        else assert.deepEqual(fs.readdirSync(path.dirname(f.file)), ['profile.json']);

        const expired = fixture(t, mode), expiredCall = await connect(expired, era);
        expired.now = 1000;
        const root = canonical(expired.root), patches = [];
        let ownIO = 0, refused;
        const within = value => typeof value === 'string' &&
          (canonical(value) === root || canonical(value).startsWith(root + path.sep));
        try {
          for (const name of ['lstatSync', 'statSync', 'existsSync', 'openSync', 'readFileSync',
            'readdirSync', 'mkdirSync', 'writeFileSync', 'renameSync', 'unlinkSync']) {
            const original = fs[name];
            patches.push(t.mock.method(fs, name, function (file, ...rest) {
              if (within(file)) ownIO++;
              return original.call(this, file, ...rest);
            }));
          }
          const original = fs.realpathSync.native;
          patches.push(t.mock.method(fs.realpathSync, 'native', function (file, ...rest) {
            if (within(file)) ownIO++;
            return original.call(this, file, ...rest);
          }));
          refused = await expiredCall({ id: 'expired-' + mode + '-' + era });
        } finally { for (const patch of patches.reverse()) patch.mock.restore(); }
        refusal(refused, 'RUN_DEADLINE_EXCEEDED', false);
        assert.equal(ownIO, 0);
        assert.equal(expired.factories, 1);
        assert.equal(expired.initializers, 0);
        assert.equal(expired.opens, 0);
        assert.deepEqual(fs.readdirSync(expired.root), []);
      }
    });

  test(era + ' actual profile rename expiry preserves publication and prevents SQLite initialization',
    { concurrency: false, timeout: 30000 }, async t => {
      for (const mode of ['task', 'source-only']) {
        const f = fixture(t, mode), call = await connect(f, era), id = 'published-' + mode + '-' + era;
        const rename = fs.renameSync;
        let publications = 0, publishedBytes, response;
        const hook = t.mock.method(fs, 'renameSync', function (from, to, ...rest) {
          const result = rename.call(this, from, to, ...rest);
          if (typeof to === 'string' && canonical(to) === canonical(f.file)) {
            publications++;
            publishedBytes = fs.readFileSync(f.file);
            f.now = 1000;
          }
          return result;
        });
        try { response = await call({ id }); } finally { hook.mock.restore(); }
        refusal(response, 'RUN_DEADLINE_EXCEEDED', true,
          { profile: 'published', storage: 'not-started' }, id);
        assert.equal(f.factories, 1);
        assert.equal(f.initializers, 1);
        assert.equal(publications, 1);
        assert.equal(f.opens, 0);
        assert.equal(f.closes, 0);
        assert.equal(f.outcome.ok, false);
        assert.equal(f.outcome.error.code, 'RUN_DEADLINE_EXCEEDED');
        assert.equal(f.outcome.error.details.effect, 'committed');
        assert.equal(f.outcome.error.details.published, true);
        assert.equal(f.outcome.error.result.profileFile, f.file);
        assert.equal(f.outcome.error.result.projectId, id);
        assert.equal(f.outcome.error.result.publication.published, true);
        assert.deepEqual(fs.readFileSync(f.file), publishedBytes);
        assert.equal(JSON.parse(publishedBytes).projectId, id);
        assert.deepEqual(fs.readdirSync(path.dirname(f.file)), ['profile.json']);
        assert.equal(fs.existsSync(f.db), false);
      }
    });

  test(era + ' real SQLite initialization retains unconfirmed acknowledgement and initialized close outcomes',
    { concurrency: false, timeout: 30000 }, async t => {
      for (const failure of ['acknowledgement', 'close']) {
        const f = fixture(t, 'task', failure), call = await connect(f, era);
        const id = 'storage-' + failure + '-' + era, rename = fs.renameSync;
        let publications = 0, response;
        const hook = t.mock.method(fs, 'renameSync', function (from, to, ...rest) {
          const result = rename.call(this, from, to, ...rest);
          if (typeof to === 'string' && canonical(to) === canonical(f.file)) publications++;
          return result;
        });
        try { response = await call({ id }); } finally { hook.mock.restore(); }
        const storage = failure === 'close' ? 'initialized' : 'unconfirmed';
        refusal(response, failure === 'close' ? 'STORE_CLOSE_FAILED' : 'BACKEND_ERROR', true,
          { profile: 'published', storage }, id);
        assert.equal(f.factories, 1);
        assert.equal(f.initializers, 1);
        assert.equal(publications, 1);
        assert.equal(f.opens, 1);
        assert.equal(f.closes, 1, 'The actual initialized handle is closed once even after acknowledgement loss.');
        assert.equal(f.handleCloses, failure === 'close' ? 1 : 0);
        assert.equal(f.outcome.ok, false);
        if (failure === 'acknowledgement') assert.strictEqual(f.outcome.error, f.injected);
        assert.deepEqual(f.outcome.initialization, { profile: 'published', storage });
        assert.deepEqual(fs.readFileSync(f.file), f.publishedBytes);
        assert.equal(JSON.parse(f.publishedBytes).projectId, id);
        emptyAuthority(f, id);
        assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'details')), false);
      }
    });

  test(era + ' ordinary init reuses an empty private directory while source-only preserves its refusal',
    { concurrency: false, timeout: 30000 }, async t => {
      for (const mode of ['task', 'source-only']) {
        const f = fixture(t, mode), id = 'empty-' + mode + '-' + era;
        const privateRoot = path.join(f.root, '.nomera-shift');
        fs.mkdirSync(privateRoot);
        const call = await connect(f, era);
        assert.deepEqual(fs.readdirSync(privateRoot), [], 'Startup does not apply a global namespace-absence policy.');
        const response = await call({ id });
        assert.equal(f.factories, 1);
        assert.equal(f.initializers, 1, 'The owning native initializer decides this existing-namespace distinction.');
        if (mode === 'source-only') {
          refusal(response, 'PROJECT_ALREADY_INITIALIZED', true);
          assert.equal(f.outcome.ok, false);
          assert.equal(f.outcome.error.code, 'PROJECT_ALREADY_INITIALIZED');
          assert.equal(f.opens, 0);
          assert.equal(f.closes, 0);
          assert.deepEqual(fs.readdirSync(privateRoot), []);
        } else {
          assert.equal(response.frame.result.isError ?? false, false);
          assert.equal(response.value.ok, true);
          assert.equal(response.value.projectId, id);
          assert.equal(f.outcome.ok, true);
          assert.equal(f.opens, 1);
          assert.equal(f.closes, 1);
          assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).projectId, id);
          emptyAuthority(f, id);
        }
      }
    });
}
