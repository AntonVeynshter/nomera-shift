import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createCallerBoundServer, createReadOnlyServer } from '../src/mcp-server.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { detailWriter, formatBounded } from '../src/format.mjs';
import { writeImmutableJson } from '../src/paths.mjs';
import { openStore } from '../src/store.mjs';

const TOOL = 'shift_details_show';
const ACTOR = { sessionUuid: 'ad010007-1111-4111-8111-111111111111', name: 'Task detail reader' };
const MAX_ID = '"\\'.repeat(127) + 'ab';
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const PAGE_KEYS = ['chunk', 'detail', 'kind', 'nextOffset', 'offset', 'ok', 'totalBytes'];

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Task detail MCP fixture timed out.')), 15000);
    })]);
  } finally { clearTimeout(timer); }
}

async function connect(root, era, sessions, caller = false) {
  const server = caller
    ? createCallerBoundServer({ projectPath: root, actor: ACTOR, env: {} })
    : createReadOnlyServer({ projectPath: root, env: {} });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const sent = [], frames = [], pending = new Map();
  const send = wire.send.bind(wire), reply = serverWire.send.bind(serverWire);
  wire.send = (...args) => { sent.push(structuredClone(args[0])); return send(...args); };
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return reply(...args); };
  const client = new Client({ name: 'task-detail-mcp-test', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => server, { transport: serverWire });
  sessions.push(async () => {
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
    assert.ok(frame, 'The official transport delivered the actual reply.');
    assert.equal(frame.error, undefined);
    assert.ok(bytes(frame) <= 2048, 'Complete SDK frame, actual RPC ID and LF must fit.');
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
        assert.ok(pages++ < 100, 'The finite existing catalogue must terminate.');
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
      // Negotiate through the official Client, then preserve its actual metadata
      // while choosing a boundary-size ID on that same official transport.
      const template = sent.findLast(message => message.method === 'tools/call');
      assert.ok(template);
      const response = new Promise(resolve => pending.set(id, resolve));
      try {
        await bounded(wire.send({ ...structuredClone(template), id,
          params: { ...structuredClone(template.params), name: TOOL, arguments: input } }));
        const frame = await bounded(response);
        assert.equal(frame.id, id, 'RPC identity is returned intact.');
        return inspect(frame);
      } finally { pending.delete(id); }
    },
  };
}

function assertPage(observed, record, offset) {
  assert.notEqual(observed.frame.result.isError, true, JSON.stringify(observed.value));
  const page = observed.value;
  assert.deepEqual(Object.keys(page).sort(), PAGE_KEYS);
  assert.equal(page.ok, true);
  assert.equal(page.kind, 'detail-page');
  assert.equal(page.detail, record.reference);
  assert.equal(page.offset, offset);
  assert.equal(page.totalBytes, record.original.length);
  const chunk = Buffer.from(page.chunk, 'utf8');
  assert.deepEqual(chunk, record.original.subarray(offset, offset + chunk.length));
  const end = offset + chunk.length;
  assert.equal(page.nextOffset, end < record.original.length ? end : null);
  if (page.nextOffset !== null) assert.ok(page.nextOffset > offset, 'Continuation advances by returned UTF-8 bytes.');
  return chunk;
}

for (const era of ['legacy', 'modern']) test(
  'MCP task details reconstruct actual immutable publications in both modes: ' + era,
  { timeout: 30000 }, async t => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-task-detail-mcp-')));
    const projectRoot = path.join(root, 'project'), foreignRoot = path.join(root, 'foreign');
    const sourceRoot = path.join(root, 'source-only'), sessions = [];
    fs.mkdirSync(projectRoot);
    fs.mkdirSync(foreignRoot);
    const profile = initializeProject(projectRoot, { id: 'task-detail-mcp' });
    const store = openStore({ ...taskStoreOptions(profile), initialize: true });
    t.after(async () => {
      const failures = [];
      for (const close of sessions.reverse()) {
        try { await close(); } catch (error) { failures.push(error); }
      }
      try { store.close(); } catch (error) { failures.push(error); }
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
      catch (error) { failures.push(error); }
      if (failures.length) throw new AggregateError(failures, 'Owned task-detail fixture cleanup failed.');
    });
    const requestId = randomUUID();
    const created = store.createTask({
      id: 'detail-' + era,
      title: '\\'.repeat(600) + ' Ø😀 "quoted" \r\n\t \u0001 \uFEFF '.repeat(80),
      acceptance: 'Recover the complete original result from its immutable publication.',
    }, { actor: ACTOR, requestId });
    assert.deepEqual(created.target, { kind: 'task', id: 'detail-' + era });
    // Publish a separate current task read while retaining the authentic receipt.
    const task = store.getTask(created.target.id);
    assert.equal(task.revision, created.revision);
    const output = JSON.parse(formatBounded(task, {
      actorId: ACTOR.sessionUuid, writeDetail: detailWriter(profile),
    }));
    assert.match(output.detail, /^details:[0-9a-f-]{36}$/);
    const details = path.join(profile.privateRoot, 'details');
    const file = path.join(details, output.detail.slice('details:'.length) + '.json');
    const record = { reference: output.detail, original: fs.readFileSync(file) };
    assert.deepEqual(JSON.parse(record.original.toString('utf8')), task);
    assert.ok(record.original.length > 2048);
    assert.equal(fs.readFileSync(profile.dbPath).subarray(0, 16).toString(), 'SQLite format 3\u0000');

    // Native grammar permits upper-case spelling and non-v4 UUID groups.
    // Publish that exact filename with the existing immutable JSON writer:
    // this makes no assumption about case aliases on POSIX filesystems.
    const upperId = 'ABCDEF01-2345-0123-0123-ABCDEFABCDEF';
    const upperPublication = writeImmutableJson(details, task, { id: upperId });
    const upper = { reference: 'DETAILS:' + upperId, original: fs.readFileSync(upperPublication.file) };
    const foreignProfile = initializeProject(foreignRoot, { id: 'foreign-task-detail' });
    const foreignReference = detailWriter(foreignProfile)({ message: 'FOREIGN_DETAIL_MUST_NOT_ESCAPE' });
    fs.mkdirSync(path.join(sourceRoot, '.nomera-shift'), { recursive: true });
    fs.writeFileSync(path.join(sourceRoot, '.nomera-shift', 'profile.json'), JSON.stringify({
      schemaVersion: 1, kind: 'source-only', projectId: 'task-detail-source-only',
    }) + '\n');
    const beforeFiles = fs.readdirSync(details).sort();
    const beforeBytes = beforeFiles.map(name => fs.readFileSync(path.join(details, name)));
    const beforeTask = store.getTask(task.id);
    const beforeReceipt = store.getRequest(requestId);
    const beforeEvents = store.events({ taskId: task.id, limit: 1000 }).items;

    const readonly = await connect(projectRoot, era, sessions);
    const bound = await connect(projectRoot, era, sessions, true);
    const source = await connect(sourceRoot, era, sessions);
    for (const session of [readonly, bound]) {
      const definition = (await session.catalogue()).find(tool => tool.name === TOOL);
      assert.ok(definition, 'Ordinary read-only and caller-bound modes expose the native reader.');
      assert.equal(definition.annotations.readOnlyHint, true);
      assert.equal(definition.inputSchema.additionalProperties, false);
      assert.deepEqual(Object.keys(definition.inputSchema.properties).sort(), ['detail', 'offset']);
      assert.deepEqual(definition.inputSchema.required, ['detail']);
    }
    assert.equal((await source.catalogue()).some(tool => tool.name === TOOL), false);
    const absent = await source.call({ detail: record.reference });
    assert.equal(absent.value.error.code, 'MCP_TOOL_NOT_FOUND');
    assert.equal(absent.frame.result.isError, true);

    const descriptors = new Set();
    const counts = { open: 0, read: 0, close: 0 };
    const open = fs.openSync, read = fs.readSync, close = fs.closeSync;
    const hooks = [
      t.mock.method(fs, 'openSync', function (target, ...args) {
        const fd = open.call(this, target, ...args);
        if (typeof target === 'string' && path.dirname(path.resolve(target)) === details) {
          descriptors.add(fd); counts.open += 1;
        }
        return fd;
      }),
      t.mock.method(fs, 'readSync', function (fd, ...args) {
        if (descriptors.has(fd)) counts.read += 1;
        return read.call(this, fd, ...args);
      }),
      t.mock.method(fs, 'closeSync', function (fd, ...args) {
        if (descriptors.delete(fd)) counts.close += 1;
        return close.call(this, fd, ...args);
      }),
    ];
    const pageCall = async (session, selected, input, offset, id) => {
      const before = { ...counts };
      const observed = await session.call(input, id);
      const chunk = assertPage(observed, selected, offset);
      assert.deepEqual(counts, { open: before.open + 1, read: before.read + 1, close: before.close + 1 },
        'Exactly one actual native read and close supplies each page; fitting performs no reread.');
      return { observed, chunk };
    };
    try {
      assert.equal(Buffer.byteLength(JSON.stringify(MAX_ID), 'utf8'), 512);
      for (const session of [readonly, bound]) {
        await pageCall(session, record, { detail: record.reference }, 0);
        const first = await pageCall(session, record, { detail: record.reference }, 0, MAX_ID);
        const explicit = await pageCall(session, record, { detail: record.reference, offset: 0 }, 0, MAX_ID);
        assert.deepEqual(explicit.observed.value, first.observed.value);
        let offset = 0, pages = 0;
        const chunks = [];
        for (;;) {
          assert.ok(pages++ < record.original.length + 1, 'Byte continuation must terminate.');
          const { observed, chunk } = await pageCall(session, record,
            { detail: record.reference, offset }, offset, MAX_ID);
          chunks.push(chunk);
          if (observed.value.nextOffset === null) break;
          offset = observed.value.nextOffset;
        }
        assert.ok(pages > 1);
        assert.deepEqual(Buffer.concat(chunks), record.original);
        assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString('utf8')), task);
        const eof = await pageCall(session, record,
          { detail: record.reference, offset: record.original.length }, record.original.length, MAX_ID);
        assert.equal(eof.chunk.length, 0);
        assert.equal(eof.observed.value.nextOffset, null);
        const escapedOffset = record.original.indexOf(Buffer.from('\\'.repeat(64)));
        assert.ok(escapedOffset >= 0);
        const dense = await pageCall(session, record,
          { detail: record.reference, offset: escapedOffset }, escapedOffset, MAX_ID);
        assert.ok(dense.chunk.length > 0 && dense.chunk.length < 512,
          'Actual nested escaping and maximum RPC ID require a shorter native page.');
        await pageCall(session, upper, { detail: upper.reference }, 0, MAX_ID);
        const upperPrefix = { ...record, reference: 'DETAILS:' + record.reference.slice(8) };
        await pageCall(session, upperPrefix, { detail: upperPrefix.reference }, 0, MAX_ID);

        const beforeRefusals = { ...counts };
        for (const invalid of [
          {}, { detail: '../private.json' }, { detail: 'details:not-a-uuid' },
          { detail: record.reference, offset: -1 }, { detail: record.reference, offset: 0.5 },
          { detail: record.reference, offset: Number.MAX_SAFE_INTEGER + 1 },
          { detail: record.reference, offset: null }, { detail: record.reference, offset: '0' },
          { detail: record.reference, projectPath: foreignRoot },
          { detail: record.reference, actor: ACTOR },
          { detail: record.reference, maxOutputBytes: 2048 },
          { detail: record.reference, taskId: task.id },
        ]) {
          const refused = await session.call(invalid);
          assert.equal(refused.frame.result.isError, true);
          assert.equal(refused.value.error.code, 'MCP_INPUT_INVALID');
        }
        assert.deepEqual(counts, beforeRefusals, 'Closed input refusals do not open or read a detail.');
        const foreign = await session.call({ detail: foreignReference }, MAX_ID);
        assert.equal(foreign.frame.result.isError, true);
        assert.equal(foreign.value.error.code, 'DETAIL_EXPIRED');
        assert.equal(JSON.stringify(foreign.value).includes('FOREIGN_DETAIL_MUST_NOT_ESCAPE'), false);
        assert.deepEqual(counts, beforeRefusals, 'A reference from another project is not opened there.');
      }
      assert.equal(descriptors.size, 0);
    } finally { for (const hook of hooks.reverse()) hook.mock.restore(); }
    assert.deepEqual(fs.readdirSync(details).sort(), beforeFiles, 'Reading publishes no new details.');
    assert.deepEqual(beforeFiles.map(name => fs.readFileSync(path.join(details, name))), beforeBytes);
    assert.deepEqual(store.getTask(task.id), beforeTask);
    assert.deepEqual(store.getRequest(requestId), beforeReceipt);
    assert.deepEqual(store.events({ taskId: task.id, limit: 1000 }).items, beforeEvents);
  });

for (const era of ['legacy', 'modern']) test(
  'MCP temporary detail expiry remains explicit without opening task storage: ' + era,
  { timeout: 30000 }, async t => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-detail-expiry-mcp-')));
    const sessions = [];
    t.after(async () => {
      for (const close of sessions.reverse()) await close();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    });
    const profile = initializeProject(root, { id: 'detail-expiry-mcp' });
    const reference = detailWriter(profile)({ text: 'Expired output, durable result is elsewhere.' });
    const file = path.join(profile.privateRoot, 'details', reference.slice(8) + '.json');
    const old = new Date(Date.now() - 60 * 60 * 1000 - 1000);
    fs.utimesSync(file, old, old);
    for (const caller of [false, true]) {
      const session = await connect(root, era, sessions, caller);
      const response = await session.call({ detail: reference });
      assert.equal(response.frame.result.isError, true);
      assert.equal(response.value.error.code, 'DETAIL_EXPIRED');
      assert.equal(response.value.error.message, 'The temporary detail has expired or was evicted.');
      assert.equal(Object.hasOwn(response.value, 'chunk'), false);
    }
    assert.ok(fs.existsSync(file), 'Read expiry never performs cleanup.');
  });
