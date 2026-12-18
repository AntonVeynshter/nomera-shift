import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createExecutionContext } from '../src/execution-context.mjs';
import { runCLI } from '../src/cli.mjs';
import { createReadOnlyServer } from '../src/mcp-server.mjs';

const PROJECT = 'm13-source-context';
const REF = 'src/alpha.txt';
const CENSUS_REF = 'src/observation.json';
const AS_OF = '2026-12-07T06:45:00.000Z';
const BODY = 'alpha Ø\u{1f600} one\nalpha two\n';
const DENSE_LINE = 'alpha Ø\u{1f600}\n';
const sha = value => createHash('sha256').update(value).digest('hex');
const frameBytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const key = file => typeof file !== 'string' ? null
  : process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
const sortUtf8 = values => [...values].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));

function clock() {
  let now = 0;
  const operationContext = createExecutionContext({ deadlineMs: 100 }, { now: () => now });
  return { operationContext, set(value) { now = value; }, get now() { return now; } };
}

function fixture(t, { paging = false } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-m06-outer-')));
  const movedRoot = root + '-displaced', cleanups = [];
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  fs.mkdirSync(path.join(root, 'src', 'nested'), { recursive: true });
  const evidence = {
    schema: 'shift.agent-evidence.v1', projectId: PROJECT, asOf: AS_OF,
    timezone: 'UTC', machines: ['host-a'], identities: [], events: [], coverage: [], roles: [],
  };
  const profile = {
    schemaVersion: 1, projectId: PROJECT,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite' },
    artifactRoots: ['.'],
    sourceRead: { roots: ['src', ...(paging ? ['pages'] : [])] },
  };
  const files = new Map([
    ['.nomera-shift/profile.json', Buffer.from(JSON.stringify(profile) + '\n')],
    [REF, Buffer.from(BODY)],
    ['src/nested/alpha.txt', Buffer.from('nested alpha\n')],
    [CENSUS_REF, Buffer.from(JSON.stringify(evidence) + '\n')],
  ]);
  const pageNames = [];
  if (paging) {
    fs.mkdirSync(path.join(root, 'pages'));
    files.set('src/dense.txt', Buffer.from(DENSE_LINE.repeat(80)));
    for (let index = 0; index < 24; index += 1) {
      const name = String(index).padStart(2, '0') + '-alpha-' + 'Ø\u{1f600}'.repeat(12) + '.txt';
      pageNames.push(name);
      files.set('pages/' + name, Buffer.from('ordinary metadata-only entry\n'));
    }
  }
  for (const [ref, bytes] of files) fs.writeFileSync(path.join(root, ref), bytes, { flag: 'wx' });
  const f = { root, movedRoot, cleanups, files, pageNames, moved: false,
    profileFile: path.join(root, '.nomera-shift', 'profile.json'),
    sourceFile: path.join(root, REF), censusFile: path.join(root, CENSUS_REF),
    directory: path.join(root, 'src') };
  t.after(async () => {
    const failures = [];
    for (const close of cleanups.reverse()) {
      try { await close(); } catch (error) { failures.push(error); }
    }
    try {
      const sourceRoot = f.moved ? movedRoot : root;
      for (const [ref, bytes] of files) assert.deepEqual(fs.readFileSync(path.join(sourceRoot, ref)), bytes);
      for (const ref of ['.nomera-shift/coordination.sqlite', '.nomera-shift/details', '.nomera-shift/operations'])
        assert.equal(fs.existsSync(path.join(sourceRoot, ref)), false, 'Source observations publish no task/detail/operation data.');
    } catch (error) { failures.push(error); }
    for (const owned of [root, ...(f.moved ? [movedRoot] : [])]) {
      try { fs.rmSync(owned, { recursive: true, force: true }); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Owned source-context cleanup failed.');
  });
  return f;
}

const operations = [
  { name: 'read', tool: 'shift_source_read', args: { path: REF }, cli: ['read', REF], file: 'sourceFile' },
  { name: 'find', tool: 'shift_source_find', args: { path: REF, literal: 'alpha' }, cli: ['find', REF, '--literal', 'alpha'], file: 'sourceFile' },
  { name: 'list', tool: 'shift_source_list', args: { path: 'src' }, cli: ['list', 'src'], directory: true },
  { name: 'paths', tool: 'shift_source_paths', args: { path: 'src', literal: 'alpha' }, cli: ['paths', 'src', '--literal', 'alpha'], directory: true },
  { name: 'census', tool: 'shift_agents_census',
    args: { source: CENSUS_REF, view: 'page', section: 'roster' }, file: 'censusFile' },
];

function completePublicValue(value) {
  if (value?.ok !== true || value.projectId !== PROJECT || value.nextOffset !== null) return false;
  if (value.kind === 'source-page') return value.chunk === BODY;
  if (value.kind === 'source-list' || value.kind === 'source-paths')
    return value.entries.length === value.totalEntries;
  return value.schema === 'shift.agent-census-page.v1' && value.section === 'roster';
}

// Every filesystem wrapper delegates to the real operation and preserves its
// returned value. Hooks advance only the actual original M12 clock. Required
// close is allowed after expiry; a later acquisition or metadata phase is not.
function observeFiles(t, f, c, hooks = {}) {
  const opened = new Map(), opens = new Map(), closes = new Map();
  const directories = new Map(), directoryOpens = [], directoryCloses = [], mocks = [];
  const events = [], late = [];
  let completed, restored = false;
  const inside = file => {
    const p = key(file), root = key(f.root);
    return p !== null && (p === root || p.startsWith(root + path.sep));
  };
  const note = (name, file) => {
    if (!inside(file)) return;
    events.push({ name, file: key(file) });
    if ((!Number.isFinite(c.now) || c.now >= 100) && !['closeSync', 'Dir.closeSync'].includes(name))
      late.push({ name, file: key(file) });
  };
  const install = (object, name, wrapper) => {
    const original = object[name];
    mocks.push(t.mock.method(object, name, wrapper(original)));
  };
  install(fs, 'openSync', original => function (file, ...args) {
    note('openSync', file);
    const descriptor = original.call(this, file, ...args);
    if (inside(file)) {
      opened.set(descriptor, key(file));
      opens.set(key(file), (opens.get(key(file)) ?? 0) + 1);
      hooks.afterOpen?.(key(file), descriptor);
    }
    return descriptor;
  });
  for (const name of ['readSync', 'fstatSync']) {
    install(fs, name, original => function (descriptor, ...args) {
      note(name, opened.get(descriptor));
      return original.call(this, descriptor, ...args);
    });
  }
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
  install(fs, 'opendirSync', original => function (file, ...args) {
    note('opendirSync', file);
    const directory = original.call(this, file, ...args);
    if (inside(file)) { directories.set(directory, key(file)); directoryOpens.push(key(file)); }
    return directory;
  });
  install(fs.Dir.prototype, 'readSync', original => function (...args) {
    note('Dir.readSync', directories.get(this));
    return original.call(this, ...args);
  });
  install(fs.Dir.prototype, 'closeSync', original => function (...args) {
    const file = directories.get(this);
    note('Dir.closeSync', file);
    const result = original.call(this, ...args);
    if (file !== undefined) {
      directories.delete(this);
      directoryCloses.push(file);
      hooks.afterDirectoryClose?.(file);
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
    if (completed === undefined && completePublicValue(value)) {
      completed = JSON.parse(result);
      hooks.afterCompletedEncoding?.(completed);
    }
    return result;
  });
  return {
    events, late, opened, opens, closes, directories, directoryOpens, directoryCloses,
    get completed() { return completed; },
    count(map, file) { return map.get(key(file)) ?? 0; },
    restore() {
      if (restored) return;
      restored = true;
      for (const mock of mocks.reverse()) mock.mock.restore();
    },
  };
}

function assertClosed(observed) {
  assert.equal(observed.opened.size, 0);
  for (const [file, count] of observed.opens) assert.equal(observed.closes.get(file), count, file);
  assert.equal(observed.directories.size, 0);
  assert.deepEqual(observed.directoryCloses, observed.directoryOpens);
  assert.deepEqual(observed.late, [], 'No acquisition, metadata recheck, read or write after the original deadline.');
}

function phaseCutoff(f, c, operation) {
  return {
    afterClose(file, count) {
      if (file === key(f.profileFile) && count === 1) c.set(30);
    },
    afterOpen(file) {
      if (operation.file && file === key(f[operation.file])) {
        assert.equal(c.now, 30, 'The same clock already includes profile work.');
        c.set(100);
      }
    },
    afterDirectoryClose(file) {
      if (operation.directory && file === key(f.directory)) {
        assert.equal(c.now, 30);
        c.set(100);
      }
    },
  };
}

function assertCutoff(observed, f, c, operation) {
  assert.ok(observed.count(observed.opens, f.profileFile) >= 1);
  if (operation.file) {
    assert.equal(observed.count(observed.opens, f[operation.file]), 1);
    assert.equal(observed.count(observed.closes, f[operation.file]), 1);
    const start = observed.events.findIndex(e => e.name === 'openSync' && e.file === key(f[operation.file]));
    assert.deepEqual(observed.events.slice(start + 1).map(e => e.name), ['closeSync']);
  } else {
    assert.deepEqual(observed.directoryOpens, [key(f.directory)]);
    const closed = observed.events.findIndex(e => e.name === 'Dir.closeSync');
    assert.ok(closed >= 0);
    assert.deepEqual(observed.events.slice(closed + 1), [], 'No required directory recheck may begin after close consumes the budget.');
  }
  assert.equal(observed.completed, undefined, 'An incomplete source observation is never reported as complete.');
  assert.equal(c.operationContext.remainingMs(), 0);
  assertClosed(observed);
}

function assertRead(value) {
  assert.equal(value.ok, true);
  assert.equal(value.kind, 'source-page');
  assert.equal(value.projectId, PROJECT);
  assert.equal(value.chunk, BODY);
  assert.equal(value.offset, 0);
  assert.equal(value.nextOffset, null);
  assert.equal(value.totalBytes, Buffer.byteLength(BODY));
  assert.equal(value.sha256, sha(BODY));
  assert.match(value.snapshot, /^[0-9a-f]{64}$/);
}

function assertCensus(value) {
  assert.equal(value.ok, true);
  assert.equal(value.schema, 'shift.agent-census-page.v1');
  assert.equal(value.projectId, PROJECT);
  assert.equal(value.asOf, AS_OF);
  assert.equal(value.section, 'roster');
  assert.equal(value.nextOffset, null);
  assert.match(value.reportSnapshot, /^[0-9a-f]{64}$/);
  assert.deepEqual(JSON.parse(value.chunk), {
    schema: 'shift.agent-census-section.v1', projectId: PROJECT, asOf: AS_OF,
    reportSnapshot: value.reportSnapshot, section: 'roster', roster: [],
  });
}

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Source-context SDK fixture timed out.')), 5000);
    })]);
  } finally { clearTimeout(timer); }
}

async function connect(f, c, era) {
  const contexts = [];
  let taskCalls = 0;
  const server = createReadOnlyServer({
    projectPath: f.root, env: {},
    createOperationContext() { contexts.push(c.operationContext); return c.operationContext; },
    inventoryReader() { taskCalls += 1; throw new Error('Source calls must not inspect task inventory.'); },
    taskReader() { taskCalls += 1; throw new Error('Source calls must not inspect task state.'); },
  });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], requests = [], manual = new Map();
  const send = serverWire.send.bind(serverWire), request = wire.send.bind(wire);
  serverWire.send = (message, options) => { frames.push(structuredClone(message)); return send(message, options); };
  wire.send = (message, options) => { requests.push(structuredClone(message)); return request(message, options); };
  const client = new Client({ name: 'm06-outer-fixture', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  let serving, closed = false, calls = 0, seed;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { await bounded(client.close()); }
    finally {
      try { if (serving) await bounded(serving.close()); }
      finally { try { await wire.close(); } finally { await serverWire.close(); } }
    }
  };
  const decode = frame => {
    assert.ok(frame?.result?.content, 'An actual successful protocol response carries the tool result.');
    assert.ok(frameBytes(frame) <= 2048, 'The complete real RPC frame fits the unchanged byte cap.');
    assert.equal(frame.result.content.length, 1);
    assert.equal(frame.result.content[0].type, 'text');
    assert.equal(contexts.length, calls);
    assert.ok(contexts.every(value => value === c.operationContext));
    assert.equal(taskCalls, 0);
    return { result: frame.result, payload: JSON.parse(frame.result.content[0].text), frame };
  };
  try {
    serving = serveStdio(() => server, { transport: serverWire });
    await bounded(client.connect(wire));
    assert.equal(client.getProtocolEra(), era);
    assert.equal(contexts.length, 0, 'Startup and negotiation do not consume the tool request clock.');
    const onmessage = wire.onmessage;
    wire.onmessage = (message, ...rest) => {
      const pending = manual.get(message.id);
      if (pending) { manual.delete(message.id); pending.resolve(message); return; }
      return onmessage?.call(wire, message, ...rest);
    };
    f.cleanups.push(close);
    return {
      async call(operation, args = operation.args) {
        calls += 1;
        await bounded(client.callTool({ name: operation.tool, arguments: args }));
        const sent = requests.findLast(message => message.method === 'tools/call');
        assert.ok(sent);
        seed = structuredClone(sent);
        const frame = frames.findLast(message => message.id === sent.id && message.result?.content);
        return decode(frame);
      },
      async raw(operation, args, id) {
        assert.ok(seed, 'Use the real negotiated SDK request envelope.');
        const message = structuredClone(seed);
        message.id = id;
        message.params = { ...message.params, name: operation.tool, arguments: args };
        calls += 1;
        const result = new Promise((resolve, reject) => {
          manual.set(id, { resolve, reject });
          Promise.resolve(wire.send(message)).catch(error => { manual.delete(id); reject(error); });
        });
        try {
          const frame = await bounded(result);
          assert.equal(frame.id, id, 'The complete RPC ID is retained.');
          return decode(frame);
        } finally { manual.delete(id); }
      },
    };
  } catch (error) { await close(); throw error; }
}

function assertControl(received, code) {
  assert.equal(received.result.isError, true);
  assert.equal(received.payload.ok, false);
  assert.equal(received.payload.error.code, code);
}

for (const operation of operations.slice(0, 4)) {
  test('CLI source ' + operation.name + ' carries the original context through its real file phase', async t => {
    const f = fixture(t), c = clock();
    const observed = observeFiles(t, f, c, phaseCutoff(f, c, operation));
    let stores = 0, reply;
    try {
      reply = await runCLI(['source', ...operation.cli, '--project', f.root], {
        env: {}, operationContext: c.operationContext,
        openStore() { stores += 1; throw new Error('Source commands must not open task authority.'); },
      });
    } finally { observed.restore(); }
    assert.equal(reply.exitCode, 1);
    assert.equal(JSON.parse(reply.output).error.code, 'RUN_DEADLINE_EXCEEDED');
    assert.ok(Buffer.byteLength(reply.output) <= 2048);
    assert.equal(stores, 0);
    assertCutoff(observed, f, c, operation);
  });
}

test('CLI source read preserves the complete page when its real final close consumes the budget', async t => {
  const f = fixture(t), c = clock();
  const observed = observeFiles(t, f, c, { afterClose(file) { if (file === key(f.sourceFile)) c.set(100); } });
  let reply;
  try {
    reply = await runCLI(['source', 'read', REF, '--project', f.root], { env: {}, operationContext: c.operationContext });
  } finally { observed.restore(); }
  assert.equal(reply.exitCode, 0, reply.output);
  assertRead(JSON.parse(reply.output));
  assert.equal(observed.count(observed.opens, f.sourceFile), 1);
  assert.equal(c.operationContext.remainingMs(), 0);
  assert.ok(Buffer.byteLength(reply.output) <= 2048);
  assertClosed(observed);
});

test('CLI source live counterparts keep all four ordinary projections without task or detail work', async t => {
  const f = fixture(t);
  for (const operation of operations.slice(0, 4)) {
    const c = clock(), observed = observeFiles(t, f, c);
    let reply;
    try {
      reply = await runCLI(['source', ...operation.cli, '--project', f.root], { env: {}, operationContext: c.operationContext });
    } finally { observed.restore(); }
    assert.equal(reply.exitCode, 0, reply.output);
    const value = JSON.parse(reply.output);
    assert.equal(value.ok, true);
    assert.equal(value.projectId, PROJECT);
    assert.equal(value.kind, operation.name === 'read' ? 'source-page' : 'source-' + operation.name);
    assert.equal(c.operationContext.remainingMs(), 100);
    assert.ok(Buffer.byteLength(reply.output) <= 2048);
    assertClosed(observed);
  }
});

for (const era of ['legacy', 'modern']) {
  for (const operation of operations) {
    test('MCP ' + operation.name + ' retains the original file-phase deadline: ' + era,
      { timeout: 15000 }, async t => {
        const f = fixture(t), c = clock(), session = await connect(f, c, era);
        const observed = observeFiles(t, f, c, phaseCutoff(f, c, operation));
        let received;
        try { received = await session.call(operation); } finally { observed.restore(); }
        assertControl(received, 'RUN_DEADLINE_EXCEEDED');
        assertCutoff(observed, f, c, operation);
      });
  }

  for (const operation of [operations[0], operations[4]]) {
    test('MCP ' + operation.name + ' keeps the completed observation after real final file close: ' + era,
      { timeout: 15000 }, async t => {
        const f = fixture(t), c = clock(), session = await connect(f, c, era);
        const observed = observeFiles(t, f, c, {
          afterClose(file) { if (file === key(f[operation.file])) c.set(100); },
        });
        let received;
        try { received = await session.call(operation); } finally { observed.restore(); }
        assert.notEqual(received.result.isError, true);
        if (operation.name === 'read') assertRead(received.payload);
        else assertCensus(received.payload);
        assert.deepEqual(received.payload, observed.completed);
        assert.equal(observed.count(observed.opens, f[operation.file]), 1);
        assert.equal(c.operationContext.remainingMs(), 0);
        assertClosed(observed);
      });
  }

  test('MCP source paths keeps completed rechecks and pure encoding after expiry: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), c = clock(), session = await connect(f, c, era);
      const observed = observeFiles(t, f, c, { afterCompletedEncoding() { c.set(100); } });
      let received;
      try { received = await session.call(operations[3]); } finally { observed.restore(); }
      assert.notEqual(received.result.isError, true);
      assert.equal(received.payload.kind, 'source-paths');
      assert.deepEqual(received.payload.entries, [
        { path: 'alpha.txt', type: 'file' }, { path: 'nested/alpha.txt', type: 'file' },
      ]);
      assert.deepEqual(received.payload, observed.completed);
      assert.equal(c.operationContext.remainingMs(), 0);
      assert.equal(observed.directoryOpens.length, 2);
      assertClosed(observed);
    });

  test('MCP completed source read survives expiry in the final real scope check: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), c = clock(), session = await connect(f, c, era);
      let postRoots = 0;
      const observed = observeFiles(t, f, c, { afterCompletedRoot() { postRoots += 1; c.set(100); } });
      let received;
      try { received = await session.call(operations[0]); } finally { observed.restore(); }
      assert.notEqual(received.result.isError, true);
      assertRead(received.payload);
      assert.equal(postRoots, 1);
      assert.deepEqual(received.payload, observed.completed);
      assert.equal(c.operationContext.remainingMs(), 0);
      assertClosed(observed);
    });

  test('MCP completed source result does not suppress an invalid original clock: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), c = clock(), session = await connect(f, c, era);
      const observed = observeFiles(t, f, c, { afterCompletedEncoding() { c.set(NaN); } });
      let received;
      try { received = await session.call(operations[0]); } finally { observed.restore(); }
      assertRead(observed.completed);
      assertControl(received, 'RUN_CONTEXT_INVALID');
      assert.equal(observed.count(observed.opens, f.sourceFile), 1);
      assertClosed(observed);
    });

  test('MCP completed source result still refuses an actual selected-directory replacement: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), c = clock(), session = await connect(f, c, era);
      const observed = observeFiles(t, f, c, { afterCompletedEncoding() {
        fs.renameSync(f.root, f.movedRoot);
        f.moved = true;
        fs.mkdirSync(f.root);
      } });
      let received;
      try { received = await session.call(operations[0]); } finally { observed.restore(); }
      assertRead(observed.completed);
      assertControl(received, 'MCP_PROJECT_CHANGED');
      assert.equal(c.operationContext.remainingMs(), 100);
      assert.equal(observed.count(observed.opens, f.sourceFile), 1);
      assertClosed(observed);
    });

  test('MCP list/find/paths repage and reconstruct with an exact 512-byte RPC ID: ' + era,
    { timeout: 30000 }, async t => {
      const f = fixture(t, { paging: true }), c = clock(), session = await connect(f, c, era);
      const cases = [
        { operation: operations[2], args: { path: 'pages', limit: 100 }, field: 'name' },
        { operation: operations[1], args: { path: 'src/dense.txt', literal: 'alpha', limit: 100 } },
        { operation: operations[3], args: { path: 'pages', literal: 'alpha', limit: 100 }, field: 'path' },
      ];
      let sequence = 0;
      for (const item of cases) {
        const ordinary = await session.call(item.operation, item.args);
        assert.notEqual(ordinary.result.isError, true);
        const originalCount = (ordinary.payload.entries ?? ordinary.payload.matches).length;
        const collected = [];
        let offset = 0, snapshot, pages = 0;
        for (;;) {
          assert.ok(pages < 100, 'Pagination is finitely bounded by the owned fixture.');
          const prefix = 'source-page-' + (++sequence) + '-';
          const id = prefix + 'x'.repeat(510 - prefix.length);
          assert.equal(Buffer.byteLength(JSON.stringify(id)), 512);
          const received = await session.raw(item.operation, {
            ...item.args, offset, ...(snapshot === undefined ? {} : { snapshot }),
          }, id);
          assert.notEqual(received.result.isError, true, JSON.stringify(received.payload));
          const page = received.payload, rows = page.entries ?? page.matches;
          assert.ok(rows.length > 0);
          if (pages === 0) {
            assert.ok(rows.length < originalCount, 'The supported longer ID requires genuine wrapper repaging.');
            snapshot = page.snapshot;
          }
          assert.equal(page.snapshot, snapshot);
          assert.equal(page.snapshot, ordinary.payload.snapshot);
          assert.equal(page.offset, offset);
          collected.push(...rows);
          pages += 1;
          if (page.nextOffset === null) break;
          assert.ok(page.nextOffset > offset);
          offset = page.nextOffset;
        }
        assert.ok(pages > 1);
        if (item.field) {
          assert.deepEqual(collected, sortUtf8(f.pageNames).map(name => ({ [item.field]: name, type: 'file' })));
        } else {
          const stride = Buffer.byteLength(DENSE_LINE);
          assert.deepEqual(collected, Array.from({ length: 80 }, (_, index) => ({
            start: index * stride, end: index * stride + 5,
          })));
        }
      }
      assert.equal(c.operationContext.remainingMs(), 100);
    });
}
