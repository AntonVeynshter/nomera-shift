import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const bin = fileURLToPath(new URL('../bin/nomera-shift-mcp.mjs', import.meta.url));
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const controlBytes = 65536;
const maximumId = 'Ø'.repeat(127) + '\\'.repeat(64) + '"'.repeat(64);
assert.equal(Buffer.byteLength(JSON.stringify(maximumId), 'utf8'), 512);
const actor = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

function snapshot(root) {
  const result = [];
  function visit(directory, prefix = '') {
    for (const name of fs.readdirSync(directory).sort()) {
      const relative = prefix ? prefix + '/' + name : name, file = path.join(directory, name);
      if (fs.lstatSync(file).isDirectory()) {
        result.push([relative, 'directory']); visit(file, relative);
      } else result.push([relative, createHash('sha256').update(fs.readFileSync(file)).digest('hex')]);
    }
  }
  visit(root); return result;
}

function fixture(t, mode) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-catalogue-budget-')));
  const cleanups = [];
  t.after(async () => {
    for (const close of cleanups.reverse()) await close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    assert.equal(fs.existsSync(root), false);
  });
  fs.mkdirSync(path.join(root, 'src'));
  fs.writeFileSync(path.join(root, 'src', 'sentinel.mjs'), '// Preserve these fixture bytes.\n');
  if (mode !== 'initialize') {
    fs.mkdirSync(path.join(root, '.nomera-shift'));
    const profile = {
      schemaVersion: 1, projectId: 'catalogue-budget-fixture',
      ...(mode === 'source-only' ? { kind: 'source-only' } :
        { storage: { adapter: 'sqlite', file: 'coordination.sqlite' }, artifactRoots: ['src'] }),
      sourceRead: { roots: ['src'] },
    };
    fs.writeFileSync(path.join(root, '.nomera-shift', 'profile.json'), JSON.stringify(profile) + '\n');
  }
  return { root, cleanups };
}

async function deadline(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Catalogue SDK operation timed out.')), 20000);
    })]);
  } finally { clearTimeout(timer); }
}

async function connect(t, f, era, mode) {
  const incoming = [], outgoing = [], errors = [], ids = new Map();
  let wireId = maximumId, stderr = '';
  const args = [bin, '--project', f.root,
    ...(mode === 'caller' ? ['--agent-id', actor, '--agent', 'Catalogue fixture'] : []),
    ...(mode === 'initialize' ? ['--initialize', 'source-only'] : [])];
  const transport = new StdioClientTransport({
    command: process.execPath, args, cwd: f.root, stderr: 'pipe',
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) =>
      ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'WINDIR'].includes(key))),
  });
  // Record complete official transport messages before Client aggregation.
  // Only map request IDs to exercise the actual server's maximum admitted ID.
  const observed = new Proxy(transport, {
    set(target, property, value) {
      if (property === 'onmessage') {
        target.onmessage = (message, ...rest) => {
          incoming.push(structuredClone(message));
          if (ids.has(message.id)) {
            const originalId = ids.get(message.id); ids.delete(message.id);
            return value?.({ ...message, id: originalId }, ...rest);
          }
          return value?.(message, ...rest);
        };
      } else if (property === 'onerror') {
        target.onerror = error => { errors.push(error); return value?.(error); };
      } else Reflect.set(target, property, value, target);
      return true;
    },
    get(target, property) {
      if (property === 'send') return (message, ...rest) => {
        let wire = message;
        if (message.method === 'tools/list') {
          assert.equal(ids.has(wireId), false);
          ids.set(wireId, message.id);
          wire = { ...message, id: wireId };
        }
        outgoing.push(structuredClone(wire));
        return target.send(wire, ...rest);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const options = { capabilities: {} };
  if (era === 'modern') options.versionNegotiation = { mode: { pin: '2026-07-28' } };
  const client = new Client({ name: 'catalogue-budget-fixture', version: '1' }, options);
  let closing;
  const close = () => closing ??= deadline(client.close());
  f.cleanups.push(close);
  const pending = client.connect(observed);
  transport.stderr?.on('data', chunk => { stderr += chunk.toString(); });
  try { await deadline(pending); }
  catch (error) { t.diagnostic(JSON.stringify({ era, mode, stderr })); throw error; }
  assert.equal(client.getProtocolEra(), era);
  function modernFrame(frame, tools, nextCursor) {
    const serverInfo = frame.result?._meta?.['io.modelcontextprotocol/serverInfo']
      ?? incoming.map(message => message.result?.serverInfo
        ?? message.result?._meta?.['io.modelcontextprotocol/serverInfo']).find(value => value !== undefined);
    assert.ok(serverInfo, 'Use the observed server identity when measuring the modern envelope.');
    // Preserve the observed envelope and ID. Both eras use the modern catalogue
    // overhead; product identity comes from the real handshake or catalogue.
    const result = { ...frame.result, tools, resultType: 'complete', ttlMs: 0, cacheScope: 'private',
      _meta: { ...frame.result._meta, 'io.modelcontextprotocol/serverInfo': serverInfo } };
    delete result.nextCursor;
    if (nextCursor !== undefined) result.nextCursor = nextCursor;
    return { ...frame, result };
  }
  async function list(params = {}) {
    const start = incoming.length;
    const result = await deadline(client.listTools(params));
    const frames = incoming.slice(start).filter(message => Array.isArray(message.result?.tools));
    assert.ok(frames.length);
    for (const frame of frames) {
      assert.equal(frame.id, wireId);
      assert.ok(bytes(frame) <= controlBytes, 'The complete catalogue frame including ID and LF fits.');
    }
    assert.equal(ids.size, 0);
    return { result, frames };
  }
  async function refusal(cursor, code = -32602) {
    const start = incoming.length;
    await assert.rejects(() => list({ cursor }), error => {
      assert.equal(error.code, code, 'Preserve the exact server/framework refusal code.');
      return true;
    });
    const frame = incoming.slice(start).find(message => message.error);
    assert.ok(frame, 'The server, rather than client-side validation, refused the request.');
    assert.equal(frame.id, wireId);
    assert.equal(frame.error.code, code);
    assert.ok(bytes(frame) <= controlBytes);
    assert.equal(Object.hasOwn(frame, 'result'), false);
    assert.equal(ids.size, 0);
    return frame;
  }
  return { list, refusal, close, modernFrame, setWireId(value) { wireId = value; },
    checkTransport() { assert.equal(stderr, ''); assert.deepEqual(errors, []); },
  };
}

for (const era of ['legacy', 'modern']) {
  for (const mode of ['read-only', 'caller', 'source-only']) {
    test(era + ' ' + mode + ' catalogue fills whole contiguous wire pages within the control budget',
      { timeout: 60000 }, async t => {
        const f = fixture(t, mode), before = snapshot(f.root);
        const session = await connect(t, f, era, mode);
        const { result, frames } = await session.list();
        const all = result.tools;
        t.diagnostic('CATALOGUE_WIRE ' + JSON.stringify({
          era, mode, definitions: all.length, pages: frames.length,
          pageDefinitions: frames.map(frame => frame.result.tools.length),
          pageBytes: frames.map(bytes), completeCatalogueBytes: bytes({ tools: all }),
          encodedRpcIdBytes: Buffer.byteLength(JSON.stringify(maximumId), 'utf8'),
        }));
        assert.deepEqual(frames.flatMap(frame => frame.result.tools), all,
          'Client aggregation must contain exactly the original wire descriptors in order.');
        assert.equal(new Set(all.map(tool => tool.name)).size, all.length);
        assert.ok(all.length > 1);
        if (mode === 'source-only') assert.deepEqual(all.map(tool => tool.name),
          ['shift_doctor', 'shift_source_read', 'shift_source_list', 'shift_source_find', 'shift_source_paths']);
        if (mode === 'caller') {
          for (const name of ['shift_tasks_create', 'shift_tasks_start', 'shift_tasks_verify', 'shift_roles_retire'])
            assert.ok(all.some(tool => tool.name === name), name);
        }
        let index = 0;
        for (const frame of frames) {
          const page = frame.result;
          assert.ok(page.tools.length > 0);
          assert.deepEqual(page.tools, all.slice(index, index + page.tools.length));
          index += page.tools.length;
          assert.ok(bytes(session.modernFrame(frame, page.tools, page.nextCursor)) <= controlBytes);
          assert.equal(page.nextCursor, index < all.length ? String(index) : undefined);
          if (index < all.length) {
            const enlarged = session.modernFrame(frame, [...page.tools, all[index]],
              index + 1 < all.length ? String(index + 1) : undefined);
            assert.ok(bytes(enlarged) > controlBytes, 'No next whole descriptor could fit in this page.');
          }
          for (const tool of page.tools) {
            assert.equal(tool.inputSchema.type, 'object');
            assert.equal(typeof tool.description, 'string');
          }
        }
        assert.equal(index, all.length);
        if (bytes(session.modernFrame(frames[0], all)) <= controlBytes) assert.equal(frames.length, 1);
        const first = await session.list({ cursor: '0' });
        assert.equal(first.frames.length, 1);
        assert.deepEqual(first.result.tools, frames[0].result.tools);
        const offset = await session.list({ cursor: '1' });
        assert.equal(offset.frames.length, 1);
        assert.deepEqual(offset.result.tools, all.slice(1, 1 + offset.result.tools.length));
        const end = await session.list({ cursor: String(all.length) });
        assert.deepEqual(end.result.tools, []);
        assert.equal(end.result.nextCursor, undefined);
        for (const cursor of ['', '00', '01', '-1', '1.0', ' 1', String(all.length + 1)])
          await session.refusal(cursor);
        // SDK 2.4 validates the spec request before the catalogue handler:
        // its schema Error is encoded as InternalError, not our cursor error.
        const numeric = await session.refusal(0, -32603);
        const issue = JSON.parse(numeric.error.message).find(item =>
          item.path?.join('.') === 'params.cursor');
        assert.equal(issue?.code, 'invalid_type');
        assert.equal(issue?.expected, 'string');
        session.setWireId(maximumId + 'A');
        assert.equal(Buffer.byteLength(JSON.stringify(maximumId + 'A'), 'utf8'), 513);
        await session.refusal('0', -32600);
        session.checkTransport();
        await session.close();
        assert.deepEqual(snapshot(f.root), before, 'Catalogue traffic must not create a Store or change project files.');
      });
  }
  test(era + ' initializer keeps its one-tool catalogue and terminal cursor', { timeout: 60000 }, async t => {
    const f = fixture(t, 'initialize'), before = snapshot(f.root);
    const session = await connect(t, f, era, 'initialize');
    const first = await session.list();
    assert.equal(first.frames.length, 1);
    assert.deepEqual(first.result.tools.map(tool => tool.name), ['shift_init_source_only']);
    assert.equal(first.result.nextCursor, undefined);
    assert.deepEqual((await session.list({ cursor: '0' })).result.tools, first.result.tools);
    const end = await session.list({ cursor: '1' });
    assert.deepEqual(end.result.tools, []);
    assert.equal(end.result.nextCursor, undefined);
    await session.refusal('2');
    session.checkTransport();
    await session.close();
    assert.deepEqual(snapshot(f.root), before);
  });
}
