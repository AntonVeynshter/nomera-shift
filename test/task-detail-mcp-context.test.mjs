import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createReadOnlyServer } from '../src/mcp-server.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { detailWriter } from '../src/format.mjs';

const TOOL = 'shift_details_show';
const DURATION = 100;
const normalize = value => {
  if (typeof value !== 'string') return null;
  const absolute = path.resolve(value);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
};
const within = (file, root) => {
  const actual = normalize(file), base = normalize(root);
  return actual !== null && (actual === base || actual.startsWith(base + path.sep));
};
function files(root) {
  const result = [];
  const walk = (directory, prefix = '') => {
    for (const item of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const relative = prefix + item.name, file = path.join(directory, item.name);
      if (item.isSymbolicLink()) result.push([relative, 'link', fs.readlinkSync(file)]);
      else if (item.isDirectory()) { result.push([relative, 'directory']); walk(file, relative + '/'); }
      else result.push([relative, 'file', fs.readFileSync(file).toString('base64')]);
    }
  };
  walk(root);
  return result;
}
function fixture(t, text) {
  const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-task-detail-context-')));
  const root = path.join(parent, 'project');
  const profile = { root, privateRoot: path.join(root, '.nomera-shift'), projectId: 'task-detail-context' };
  const profileBytes = Buffer.from(JSON.stringify({
    schemaVersion: 1, projectId: profile.projectId,
    storage: { adapter: 'sqlite', file: 'unused.sqlite' }, artifactRoots: ['.'],
  }) + '\n');
  fs.mkdirSync(profile.privateRoot, { recursive: true });
  fs.writeFileSync(path.join(profile.privateRoot, 'profile.json'), profileBytes, { flag: 'wx' });
  const value = { kind: 'ordinary-task-detail', taskId: 'detail-context-task',
    text: text ?? 'Observed native page: Ø 😀 quoted "text" and \\ slash.', revision: 7 };
  const publications = [];
  const detail = detailWriter(profile, { onPublication: outcome => publications.push(outcome) })(value);
  assert.equal(publications.length, 1, 'Use an actual immutable detail publication.');
  const file = path.join(profile.privateRoot, 'details', detail.slice('details:'.length) + '.json');
  const original = fs.readFileSync(file);
  assert.deepEqual(original, Buffer.from(JSON.stringify(value, null, 2) + '\n'));
  if (text === undefined) assert.ok(original.length < 512, 'The context oracle is a single whole native page, not another reconstruction test.');
  const clock = { elapsed: 0, expiredChecks: 0, captures: 0 };
  const operationContext = createExecutionContext({ deadlineMs: DURATION }, {
    now() {
      if (clock.elapsed >= DURATION) clock.expiredChecks++;
      return clock.elapsed;
    },
  });
  const sessions = [], active = new Set();
  const originalClose = fs.closeSync;
  t.after(async () => {
    const errors = [];
    for (const { client, serving } of sessions.reverse()) {
      for (const close of [() => client.close(), () => serving.close()]) {
        try { await close(); } catch (error) { errors.push(error); }
      }
    }
    for (const descriptor of active) {
      try { originalClose(descriptor); } catch (error) { errors.push(error); }
    }
    active.clear();
    try { fs.rmSync(parent, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Owned task-detail context cleanup failed.');
  });
  return { parent, root, profile, profileBytes, detail, file, original, publications,
    clock, operationContext, sessions, active, initialFiles: files(parent) };
}
async function connect(f, era) {
  const server = createReadOnlyServer({
    projectPath: f.root, env: {},
    createOperationContext() { f.clock.captures++; return f.operationContext; },
  });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], sent = [], pending = new Map(), send = serverWire.send.bind(serverWire);
  const request = wire.send.bind(wire);
  wire.send = (...args) => { sent.push(structuredClone(args[0])); return request(...args); };
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'task-detail-context-test', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => server, { transport: serverWire });
  const session = { client, serving, frames, wire, sent, pending };
  f.sessions.push(session);
  await client.connect(wire);
  assert.equal(client.getProtocolEra(), era);
  const receive = wire.onmessage;
  wire.onmessage = (message, ...rest) => {
    if (pending.has(message.id)) { pending.get(message.id)(message); return; }
    return receive?.(message, ...rest);
  };
  return session;
}
async function call(session, input, requestId) {
  const before = session.frames.length;
  if (requestId === undefined) await session.client.callTool({ name: TOOL, arguments: input });
  else {
    const template = session.sent.findLast(message => message.method === 'tools/call');
    assert.ok(template, 'Keep the actual negotiated tools/call metadata.');
    const response = new Promise(resolve => session.pending.set(requestId, resolve));
    try {
      await session.wire.send({ ...structuredClone(template), id: requestId,
        params: { ...structuredClone(template.params), name: TOOL, arguments: input } });
      await response;
    } finally { session.pending.delete(requestId); }
  }
  const replies = session.frames.slice(before).filter(frame => frame.result?.content);
  assert.equal(replies.length, 1, 'One tool invocation produces one actual SDK result.');
  const frame = replies[0];
  if (requestId !== undefined) assert.equal(frame.id, requestId);
  assert.ok(Buffer.byteLength(JSON.stringify(frame) + '\n', 'utf8') <= 2048);
  const application = { content: frame.result.content, ...(frame.result.isError ? { isError: true } : {}) };
  assert.ok(Buffer.byteLength(JSON.stringify(application) + '\n', 'utf8') <= 1792);
  return { frame, result: frame.result, value: JSON.parse(frame.result.content[0].text) };
}

// Each hook delegates the real filesystem operation and returns its exact result.
// Only an actual owned descriptor boundary advances the original request clock.
function observeNative(f, { cutoff, afterClose } = {}) {
  const names = ['openSync', 'fstatSync', 'readSync', 'closeSync', 'realpathSync',
    'lstatSync', 'statSync', 'readFileSync', 'readdirSync', 'accessSync', 'existsSync',
    'writeFileSync', 'appendFileSync', 'writeSync', 'mkdirSync', 'renameSync',
    'unlinkSync', 'rmSync', 'rmdirSync', 'linkSync', 'symlinkSync', 'truncateSync'];
  const real = new Map(names.map(name => [name, fs[name]]));
  const realNativePath = fs.realpathSync.native;
  const counts = { open: 0, stat: 0, read: 0, close: 0, bytes: 0 };
  const events = [], lateIO = [], writes = [];
  let restored = false;
  const writeNames = new Set(['writeFileSync', 'appendFileSync', 'writeSync', 'mkdirSync',
    'renameSync', 'unlinkSync', 'rmSync', 'rmdirSync', 'linkSync', 'symlinkSync', 'truncateSync']);
  const note = (name, args) => {
    const owned = args.some(value => within(value, f.parent)) || f.active.has(args[0]);
    if (!owned) return;
    if (f.clock.elapsed >= DURATION && name !== 'closeSync') lateIO.push(name);
    if (writeNames.has(name)) writes.push(name);
  };
  const boundary = phase => {
    events.push(phase);
    if (cutoff === phase) f.clock.elapsed = DURATION;
  };
  for (const name of names) {
    if (['openSync', 'fstatSync', 'readSync', 'closeSync', 'realpathSync'].includes(name)) continue;
    fs[name] = function (...args) {
      note(name, args);
      return Reflect.apply(real.get(name), this, args);
    };
  }
  fs.realpathSync = function (...args) {
    note('realpathSync', args);
    return Reflect.apply(real.get('realpathSync'), this, args);
  };
  fs.realpathSync.native = function (...args) {
    note('realpathSync.native', args);
    return Reflect.apply(realNativePath, this, args);
  };
  fs.openSync = function (file, flags, ...args) {
    note('openSync', [file]);
    if (within(file, f.parent) && (typeof flags === 'string' ? /[wa+]/.test(flags)
      : (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT |
        fs.constants.O_TRUNC | fs.constants.O_APPEND)) !== 0)) writes.push('openSync:write');
    const descriptor = Reflect.apply(real.get('openSync'), this, [file, flags, ...args]);
    if (normalize(file) === normalize(f.file)) {
      f.active.add(descriptor);
      counts.open++;
      boundary('open');
    }
    return descriptor;
  };
  fs.fstatSync = function (descriptor, ...args) {
    note('fstatSync', [descriptor]);
    const value = Reflect.apply(real.get('fstatSync'), this, [descriptor, ...args]);
    if (f.active.has(descriptor)) { counts.stat++; boundary('stat'); }
    return value;
  };
  fs.readSync = function (descriptor, ...args) {
    note('readSync', [descriptor]);
    const count = Reflect.apply(real.get('readSync'), this, [descriptor, ...args]);
    if (f.active.has(descriptor)) {
      counts.read++;
      counts.bytes += count;
      boundary('read');
    }
    return count;
  };
  fs.closeSync = function (descriptor, ...args) {
    const owned = f.active.has(descriptor);
    note('closeSync', [descriptor]);
    const value = Reflect.apply(real.get('closeSync'), this, [descriptor, ...args]);
    if (owned) {
      f.active.delete(descriptor);
      counts.close++;
      boundary('close');
      afterClose?.(real);
    }
    return value;
  };
  return { counts, events, lateIO, writes, restore() {
    if (restored) return;
    restored = true;
    for (const [name, original] of real) fs[name] = original;
  } };
}
function refused(reply, code) {
  assert.equal(reply.result.isError, true);
  assert.equal(reply.value.ok, false);
  assert.equal(reply.value.error.code, code);
  for (const key of ['kind', 'detail', 'chunk', 'offset', 'nextOffset', 'totalBytes',
    'committed', 'runId', 'receiptRef']) {
    assert.equal(Object.hasOwn(reply.value, key), false, 'No unobserved or refused page fact: ' + key);
  }
}
function unchanged(f, observed) {
  assert.equal(f.active.size, 0, 'Every actual detail descriptor was closed.');
  assert.deepEqual(observed.writes, [], 'A detail read does not publish or mutate files.');
  assert.deepEqual(observed.lateIO, [], 'Expiry cannot grant fresh scope or detail I/O.');
  assert.equal(f.publications.length, 1, 'Only the fixture setup published a detail.');
  assert.deepEqual(files(f.parent), f.initialFiles);
}
function complete(reply, f) {
  assert.notEqual(reply.result.isError, true);
  assert.deepEqual(reply.value, {
    ok: true, kind: 'detail-page', detail: f.detail, offset: 0,
    nextOffset: null, totalBytes: f.original.length, chunk: f.original.toString('utf8'),
  });
}

for (const era of ['legacy', 'modern']) {
  for (const cutoff of ['open', 'stat']) test(
    'MCP ordinary details keeps the original deadline after actual ' + cutoff + ': ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), session = await connect(f, era);
      const observed = observeNative(f, { cutoff });
      let reply;
      try { reply = await call(session, { detail: f.detail }); }
      finally { observed.restore(); }
      refused(reply, 'RUN_DEADLINE_EXCEEDED');
      assert.equal(f.clock.captures, 1);
      assert.ok(f.clock.expiredChecks > 0);
      assert.equal(f.operationContext.remainingMs(), 0);
      assert.deepEqual(observed.counts, {
        open: 1, stat: cutoff === 'stat' ? 1 : 0, read: 0, close: 1, bytes: 0,
      });
      assert.deepEqual(observed.events, cutoff === 'open'
        ? ['open', 'close'] : ['open', 'stat', 'close']);
      unchanged(f, observed);
    });

  test('MCP ordinary details retains the actual final read after nominal expiry: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), session = await connect(f, era);
      const observed = observeNative(f, { cutoff: 'read' });
      let reply;
      try { reply = await call(session, { detail: f.detail }); }
      finally { observed.restore(); }
      complete(reply, f);
      assert.equal(f.clock.captures, 1);
      assert.ok(f.clock.expiredChecks > 0, 'The terminal scope check sees the same exhausted context.');
      assert.equal(f.operationContext.remainingMs(), 0);
      assert.deepEqual(observed.counts, { open: 1, stat: 1, read: 1, close: 1, bytes: f.original.length });
      assert.deepEqual(observed.events, ['open', 'stat', 'read', 'close']);
      unchanged(f, observed);
    });

  test('MCP ordinary details rejects an actual project replacement after its completed read: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), session = await connect(f, era);
      const replacement = path.join(f.parent, 'replacement'), parked = path.join(f.parent, 'original');
      fs.mkdirSync(path.join(replacement, '.nomera-shift'), { recursive: true });
      fs.writeFileSync(path.join(replacement, '.nomera-shift', 'profile.json'), f.profileBytes, { flag: 'wx' });
      const originalIdentity = fs.statSync(f.root, { bigint: true });
      let changed = 0;
      const observed = observeNative(f, { afterClose(real) {
        assert.equal(changed++, 0);
        real.get('renameSync')(f.root, parked);
        real.get('renameSync')(replacement, f.root);
      } });
      let reply;
      try { reply = await call(session, { detail: f.detail }); }
      finally { observed.restore(); }
      refused(reply, 'MCP_PROJECT_CHANGED');
      assert.equal(changed, 1);
      const newIdentity = fs.statSync(f.root, { bigint: true });
      assert.notDeepEqual([newIdentity.dev, newIdentity.ino, newIdentity.birthtimeNs],
        [originalIdentity.dev, originalIdentity.ino, originalIdentity.birthtimeNs]);
      assert.equal(f.clock.captures, 1);
      assert.equal(f.operationContext.remainingMs(), DURATION);
      assert.deepEqual(observed.counts, { open: 1, stat: 1, read: 1, close: 1, bytes: f.original.length });
      assert.deepEqual(observed.events, ['open', 'stat', 'read', 'close']);
      assert.equal(f.active.size, 0);
      assert.deepEqual(observed.writes, [], 'Only the test replaces its own project directory.');
      assert.deepEqual(fs.readFileSync(path.join(parked, '.nomera-shift', 'details', path.basename(f.file))), f.original);
      assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'details')), false);
    });

  test('MCP ordinary details refuses invalid offsets and missing references without another read: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), session = await connect(f, era);
      const middle = f.original.indexOf(Buffer.from('Ø', 'utf8')) + 1;
      assert.ok(middle > 0);
      const cases = [
        [{ detail: f.detail, offset: -1 }, 'MCP_INPUT_INVALID', 0],
        [{ detail: f.detail, offset: Number.MAX_SAFE_INTEGER + 1 }, 'MCP_INPUT_INVALID', 0],
        [{ detail: f.detail, offset: '1' }, 'MCP_INPUT_INVALID', 0],
        [{ detail: 'details:not-a-uuid' }, 'MCP_INPUT_INVALID', 0],
        [{ detail: f.detail, offset: middle }, 'DETAIL_OFFSET_INVALID', 1],
        [{ detail: f.detail, offset: f.original.length + 1 }, 'DETAIL_OFFSET_INVALID', 0],
        [{ detail: 'details:' + randomUUID() }, 'DETAIL_EXPIRED', 0],
      ];
      for (const [input, code, reads] of cases) {
        const observed = observeNative(f);
        let reply;
        try { reply = await call(session, input); }
        finally { observed.restore(); }
        refused(reply, code);
        assert.equal(observed.counts.read, reads);
        assert.equal(observed.counts.close, observed.counts.open);
        assert.equal(JSON.stringify(reply.value).includes(f.parent), false, 'Filesystem refusals expose no private path.');
        unchanged(f, observed);
      }
      assert.equal(f.clock.captures, cases.length);
      assert.equal(f.operationContext.remainingMs(), DURATION);
    });

  test('MCP ordinary details refuses a real linked detail directory before native page I/O: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), session = await connect(f, era);
      const directory = path.dirname(f.file), detached = path.join(f.parent, 'detached-details');
      fs.renameSync(directory, detached);
      fs.symlinkSync(detached, directory, process.platform === 'win32' ? 'junction' : 'dir');
      const before = files(f.parent);
      const observed = observeNative(f);
      let reply;
      try { reply = await call(session, { detail: f.detail }); }
      finally { observed.restore(); }
      refused(reply, 'MCP_INTERNAL_ERROR');
      assert.deepEqual(observed.counts, { open: 0, stat: 0, read: 0, close: 0, bytes: 0 });
      assert.deepEqual(observed.writes, []);
      assert.deepEqual(observed.lateIO, []);
      assert.equal(f.active.size, 0);
      assert.equal(f.clock.captures, 1);
      assert.equal(JSON.stringify(reply.value).includes(f.parent), false);
      assert.deepEqual(files(f.parent), before);
      assert.deepEqual(fs.readFileSync(path.join(detached, path.basename(f.file))), f.original);
    });
}

for (const era of ['legacy', 'modern']) test(
  'MCP ordinary details retains completed page on close failure: ' + era,
  { timeout: 15000 }, async t => {
    const f = fixture(t), session = await connect(f, era);
    const closeError = Object.assign(new Error('PRIVATE_CLOSE_DIAGNOSTIC'), { code: 'EIO' });
    const observed = observeNative(f, { afterClose() { throw closeError; } });
    let reply;
    try { reply = await call(session, { detail: f.detail }); }
    finally { observed.restore(); }
    const expected = {
      ok: true, kind: 'detail-page', detail: f.detail, offset: 0,
      nextOffset: null, totalBytes: f.original.length, chunk: f.original.toString('utf8'),
    };
    assert.deepEqual(closeError.result, expected, 'The unchanged native reader retained its completed page.');
    assert.equal(reply.result.isError, true);
    assert.equal(reply.value.ok, false);
    assert.equal(reply.value.error.code, 'MCP_INTERNAL_ERROR');
    assert.equal(JSON.stringify(reply.value).includes('PRIVATE_CLOSE_DIAGNOSTIC'), false);
    assert.deepEqual(observed.counts, { open: 1, stat: 1, read: 1, close: 1, bytes: f.original.length });
    unchanged(f, observed);
    assert.deepEqual(reply.value.result, expected, 'The ordinary MCP caller must retain the completed page.');
  });

for (const era of ['legacy', 'modern']) {
  test('MCP close failure pages preserve byte continuation under the complete RPC budget: ' + era,
    { timeout: 30000 }, async t => {
      const text = '\\'.repeat(900) + ' Ø\u{1f600}\uFEFF\r\n\t" '.repeat(30);
      const f = fixture(t, text), session = await connect(f, era);
      // Seed a tools/call through the official Client, retaining its negotiated metadata.
      await call(session, { detail: f.detail });
      const requestId = String.fromCharCode(34, 92).repeat(127) + 'ab';
      const failures = [];
      const observed = observeNative(f, { afterClose() {
        const error = Object.assign(new Error('PRIVATE_CLOSE_DIAGNOSTIC'), { code: 'EIO' });
        failures.push(error);
        throw error;
      } });
      const chunks = [];
      let offset = 0, pages = 0, shortened = 0, needed = 0;
      try {
        do {
          assert.ok(pages++ < 100, 'The actual finite detail must terminate.');
          const reply = await call(session, { detail: f.detail, offset }, requestId);
          assert.equal(reply.result.isError, true);
          assert.equal(reply.value.ok, false);
          assert.equal(reply.value.error.code, 'MCP_INTERNAL_ERROR');
          assert.equal(reply.value.error.phase, 'close');
          assert.equal(JSON.stringify(reply.value).includes('PRIVATE_CLOSE_DIAGNOSTIC'), false);
          const page = reply.value.result, native = failures.at(-1).result;
          assert.deepEqual(Object.keys(page).sort(),
            ['chunk', 'detail', 'kind', 'nextOffset', 'offset', 'ok', 'totalBytes']);
          assert.equal(page.ok, true);
          assert.equal(page.kind, 'detail-page');
          assert.equal(page.detail, f.detail);
          assert.equal(page.offset, offset);
          assert.equal(page.totalBytes, f.original.length);
          const chunk = Buffer.from(page.chunk, 'utf8'), nativeBytes = Buffer.byteLength(native.chunk, 'utf8');
          assert.ok(chunk.length > 0 && chunk.length <= nativeBytes);
          assert.deepEqual(chunk, f.original.subarray(offset, offset + chunk.length));
          const end = offset + chunk.length;
          assert.equal(page.nextOffset, end < f.original.length ? end : null);
          if (chunk.length < nativeBytes) {
            shortened++;
            const fullResult = { ...reply.result, content: [{ type: 'text',
              text: JSON.stringify({ ...reply.value, result: native }) }] };
            const fullFrame = { ...reply.frame, result: fullResult };
            if (Buffer.byteLength(JSON.stringify(fullFrame) + '\n', 'utf8') > 2048 ||
                Buffer.byteLength(JSON.stringify({ content: fullResult.content, isError: true }) + '\n', 'utf8') > 1792)
              needed++;
            // Legacy replies may also reserve the existing pinned modern codec overhead.
          }
          chunks.push(chunk);
          offset = page.nextOffset;
        } while (offset !== null);
        const eof = await call(session, { detail: f.detail, offset: f.original.length }, requestId);
        assert.equal(eof.result.isError, true);
        assert.equal(eof.value.error.phase, 'close');
        assert.deepEqual(eof.value.result, { ok: true, kind: 'detail-page', detail: f.detail,
          offset: f.original.length, nextOffset: null, totalBytes: f.original.length, chunk: '' });
      } finally { observed.restore(); }
      assert.ok(shortened > 0, 'At least one actual RPC reply exercised prefix repackaging.');
      assert.ok(needed > 0, 'At least one untrimmed failure envelope exceeded its actual RPC or application budget.');
      assert.deepEqual(Buffer.concat(chunks), f.original);
      assert.equal(failures.length, pages + 1);
      for (const key of ['open', 'stat', 'read', 'close']) assert.equal(observed.counts[key], pages + 1);
      unchanged(f, observed);
    });

  test('MCP ordinary detail read refusal remains primary over close failure: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), session = await connect(f, era);
      const middle = f.original.indexOf(Buffer.from('Ø', 'utf8')) + 1;
      assert.ok(middle > 0);
      const closeError = Object.assign(new Error('PRIVATE_CLOSE_DIAGNOSTIC'), {
        code: 'EIO', result: { privateResult: 'PRIVATE_CLOSE_RESULT' },
      });
      const observed = observeNative(f, { afterClose() { throw closeError; } });
      let reply;
      try { reply = await call(session, { detail: f.detail, offset: middle }); }
      finally { observed.restore(); }
      refused(reply, 'DETAIL_OFFSET_INVALID');
      assert.equal(Object.hasOwn(reply.value, 'result'), false);
      assert.equal(Object.hasOwn(reply.value.error, 'phase'), false);
      assert.equal(JSON.stringify(reply.value).includes('PRIVATE_CLOSE'), false);
      assert.deepEqual(observed.counts, { open: 1, stat: 1, read: 1, close: 1,
        bytes: f.original.length - middle });
      unchanged(f, observed);
    });

  test('MCP completed detail close failure keeps the original exhausted context: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), session = await connect(f, era);
      const error = Object.assign(new Error('PRIVATE_CLOSE_DIAGNOSTIC'), { code: 'EIO' });
      const observed = observeNative(f, { cutoff: 'read', afterClose() { throw error; } });
      let reply;
      try { reply = await call(session, { detail: f.detail }); }
      finally { observed.restore(); }
      assert.equal(reply.result.isError, true);
      assert.equal(reply.value.error.code, 'MCP_INTERNAL_ERROR');
      assert.equal(reply.value.error.phase, 'close');
      assert.deepEqual(reply.value.result, error.result);
      assert.equal(reply.value.result.chunk, f.original.toString('utf8'));
      assert.equal(f.clock.captures, 1);
      assert.ok(f.clock.expiredChecks > 0);
      assert.equal(f.operationContext.remainingMs(), 0);
      assert.deepEqual(observed.counts, { open: 1, stat: 1, read: 1, close: 1, bytes: f.original.length });
      unchanged(f, observed);
    });

  test('MCP completed detail close failure retains the post-dispatch project check: ' + era,
    { timeout: 15000 }, async t => {
      const f = fixture(t), session = await connect(f, era);
      const replacement = path.join(f.parent, 'replacement'), parked = path.join(f.parent, 'original');
      fs.mkdirSync(path.join(replacement, '.nomera-shift'), { recursive: true });
      fs.writeFileSync(path.join(replacement, '.nomera-shift', 'profile.json'), f.profileBytes, { flag: 'wx' });
      const originalIdentity = fs.statSync(f.root, { bigint: true });
      const error = Object.assign(new Error('PRIVATE_CLOSE_DIAGNOSTIC'), { code: 'EIO' });
      let changed = 0;
      const observed = observeNative(f, { afterClose(real) {
        assert.equal(changed++, 0);
        real.get('renameSync')(f.root, parked);
        real.get('renameSync')(replacement, f.root);
        throw error;
      } });
      let reply;
      try { reply = await call(session, { detail: f.detail }); }
      finally { observed.restore(); }
      refused(reply, 'MCP_PROJECT_CHANGED');
      assert.equal(Object.hasOwn(reply.value, 'result'), false, 'The replaced project cannot expose its old page.');
      assert.equal(error.result.chunk, f.original.toString('utf8'), 'The native read had completed before replacement.');
      assert.equal(changed, 1);
      const newIdentity = fs.statSync(f.root, { bigint: true });
      assert.notDeepEqual([newIdentity.dev, newIdentity.ino, newIdentity.birthtimeNs],
        [originalIdentity.dev, originalIdentity.ino, originalIdentity.birthtimeNs]);
      assert.equal(f.clock.captures, 1);
      assert.deepEqual(observed.counts, { open: 1, stat: 1, read: 1, close: 1, bytes: f.original.length });
      assert.equal(f.active.size, 0);
      assert.deepEqual(observed.writes, [], 'Only the test replaces its own project directory.');
      assert.deepEqual(fs.readFileSync(path.join(parked, '.nomera-shift', 'details', path.basename(f.file))), f.original);
      assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'details')), false);
    });
}
