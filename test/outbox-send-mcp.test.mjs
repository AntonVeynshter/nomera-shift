import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { createCallerBoundServer, createReadOnlyServer } from '../src/mcp-server.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

const TOOL = 'shift_outbox_send';
const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Bound OUTBOX sender' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Other sender' };
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const samePath = (a, b) => process.platform === 'win32' ? String(a).toLowerCase() === b.toLowerCase() : a === b;

async function bounded(promise) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('OUTBOX MCP fixture timed out')), 15000);
  })]); } finally { clearTimeout(timer); }
}

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-outbox-send-mcp-')));
  initializeProject(root, { id: 'outbox-send-mcp-fixture' });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  const outbox = path.join(root, 'OUTBOX'), cleanups = [], calls = { store: 0, detail: 0 };
  fs.mkdirSync(outbox);
  profile.outbox = { adapter: 'files', directory: outbox, recipient: 'configured-owner', ownerSessionIds: [B.sessionUuid] };
  const persist = () => fs.writeFileSync(profileFile, JSON.stringify(profile) + '\n');
  persist();
  t.after(async () => {
    const errors = [];
    for (const close of cleanups.reverse()) try { await close(); } catch (error) { errors.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Owned OUTBOX MCP fixture cleanup failed');
  });
  const noStorage = () => {
    assert.deepEqual(calls, { store: 0, detail: 0 });
    for (const name of ['beads', 'details', 'coordination.sqlite', 'state.sqlite']) {
      for (const suffix of ['', '-wal', '-shm', '-journal'])
        assert.equal(fs.existsSync(path.join(root, '.nomera-shift', name + suffix)), false, name + suffix);
    }
  };
  return { root, profile, profileFile, outbox, cleanups, persist, noStorage,
    store() { calls.store += 1; throw new Error('OUTBOX opened task storage'); },
    detail() { calls.detail += 1; throw new Error('OUTBOX created task details'); },
    snapshot() { return fs.readdirSync(outbox).sort().map(name => [name, fs.readFileSync(path.join(outbox, name))]); },
    record(id) {
      const file = path.join(outbox, id + '.json'), content = fs.readFileSync(file);
      return { file, content, data: JSON.parse(content.toString('utf8')), ino: fs.statSync(file, { bigint: true }).ino };
    },
  };
}

function caller(f, extra = {}) {
  return createCallerBoundServer({ projectPath: f.root, actor: A, env: {},
    taskStore: f.store, taskDetailWriter: f.detail, ...extra });
}
function receipt(f, messageId, replayed) {
  const { data, content } = f.record(messageId);
  return { ok: true, kind: 'outbox-written', messageId: data.messageId, requestId: data.requestId,
    requestDigest: data.requestDigest, recipient: data.recipient, createdAt: data.createdAt,
    bytes: content.length, replayed, written: true, delivery: 'local-file' };
}

async function connect(f, server, era) {
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], sent = [], pending = new Map();
  const send = wire.send.bind(wire), reply = serverWire.send.bind(serverWire);
  wire.send = (...args) => { sent.push(structuredClone(args[0])); return send(...args); };
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return reply(...args); };
  const client = new Client({ name: 'outbox-send-mcp-test', version: '1' }, {
    capabilities: {}, ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => server, { transport: serverWire });
  f.cleanups.push(async () => {
    try { await bounded(client.close()); }
    finally { try { await bounded(serving.close()); }
      finally { try { await wire.close(); } finally { await serverWire.close(); } } }
  });
  await bounded(client.connect(wire));
  assert.equal(client.getProtocolEra(), era);
  const receive = wire.onmessage;
  wire.onmessage = (message, ...rest) => {
    if (pending.has(message.id)) { pending.get(message.id)(message); return; }
    return receive?.(message, ...rest);
  };
  return {
    async tools() {
      const result = [];
      let cursor;
      do {
        const page = await bounded(client.listTools(cursor === undefined ? {} : { cursor }));
        assert.ok(bytes(frames.at(-1)) <= 65536);
        result.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return result;
    },
    async call(input, maximum = false) {
      let frame;
      if (maximum) {
        const template = sent.findLast(value => value.method === 'tools/call');
        assert.ok(template, 'A real SDK call must establish the negotiated wire shape');
        const id = '"'.repeat(255);
        assert.equal(Buffer.byteLength(JSON.stringify(id), 'utf8'), 512);
        const answer = new Promise(resolve => pending.set(id, resolve));
        try {
          await wire.send({ ...structuredClone(template), id,
            params: { ...structuredClone(template.params), name: TOOL, arguments: input } });
          frame = await bounded(answer);
          assert.equal(frame.id, id);
        } finally { pending.delete(id); }
      } else {
        await bounded(client.callTool({ name: TOOL, arguments: input }));
        frame = frames.findLast(value => value.result?.content);
      }
      assert.ok(frame?.result?.content, JSON.stringify(frame));
      assert.ok(bytes(frame) <= 2048, JSON.stringify(frame));
      const neutral = { content: frame.result.content, ...(frame.result.isError ? { isError: true } : {}) };
      assert.ok(bytes(neutral) <= 1792);
      const value = JSON.parse(frame.result.content[0].text);
      assert.equal(frame.result.isError === true, value.ok === false);
      f.noStorage();
      return value;
    },
  };
}

async function cli(f, input) {
  const response = await runCLI(['outbox', 'send', '--project', f.root,
    '--agent-id', A.sessionUuid, '--agent', A.name, '--request-id', input.requestId,
    '--title', input.title, '--text', input.text], { cwd: f.root, env: {}, openStore: f.store });
  assert.ok(Buffer.byteLength(response.output, 'utf8') <= 2048);
  f.noStorage();
  return JSON.parse(response.output);
}

for (const era of ['legacy', 'modern']) {
  test('OUTBOX rejects unpaired stored text before publication and preserves valid Unicode: ' + era,
    { timeout: 60000 }, async t => {
      const f = fixture(t);
      const actor = { ...A, name: '  Sender \uD83D\uDCDD \uFFFD  ' };
      const invalidActor = { ...A, name: 'OUTBOX_UNICODE_SECRET_\ud800' };
      const session = await connect(f, caller(f, { actor }), era);
      const actorSession = await connect(f, caller(f, { actor: invalidActor }), era);
      const callCLI = async (input, sender, exitCode) => {
        const response = await runCLI(['outbox', 'send', '--project', f.root,
          '--agent-id', sender.sessionUuid, '--agent', sender.name, '--request-id', input.requestId,
          '--title', input.title, '--text', input.text], { cwd: f.root, env: {}, openStore: f.store });
        assert.equal(response.exitCode, exitCode, response.output);
        assert.ok(Buffer.byteLength(response.output, 'utf8') <= 2048);
        f.noStorage();
        return JSON.parse(response.output);
      };
      const snapshot = () => {
        const root = fs.lstatSync(f.root, { bigint: true });
        return { identity: [root.dev, root.ino, root.birthtimeNs],
          entries: fs.readdirSync(f.root, { recursive: true }).sort().map(name => {
            const file = path.join(f.root, name);
            return [name, fs.lstatSync(file).isDirectory() ? null : fs.readFileSync(file)];
          }) };
      };
      const before = snapshot(), writes = { temporary: 0, publication: 0 };
      const open = fs.openSync, rename = fs.renameSync;
      fs.openSync = function (...args) {
        if (typeof args[0] === 'string' && samePath(path.dirname(args[0]), f.outbox) && args[1] === 'wx')
          writes.temporary++;
        return Reflect.apply(open, this, args);
      };
      fs.renameSync = function (...args) {
        if (typeof args[1] === 'string' && samePath(path.dirname(args[1]), f.outbox))
          writes.publication++;
        return Reflect.apply(rename, this, args);
      };
      try {
        for (const [field, input, sender, peer] of [
          ['input.title', { requestId: 'bad-title-' + era, title: 'OUTBOX_UNICODE_SECRET_\ud800', text: 'Body' }, actor, session],
          ['input.text', { requestId: 'bad-text-' + era, title: 'Title', text: 'OUTBOX_UNICODE_SECRET_\udc00' }, actor, session],
          ['actor.name', { requestId: 'bad-actor-' + era, title: 'Title', text: 'Body' }, invalidActor, actorSession],
        ]) {
          const expected = { ok: false, dispatched: false, effect: 'absent',
            error: { code: 'UTF8_TEXT_INVALID', field, message: field + ': unpaired UTF-16 surrogate.' } };
          for (const value of [await callCLI(input, sender, 1), await peer.call(input), await peer.call(input, true)]) {
            assert.deepEqual(value, expected);
            assert.doesNotMatch(JSON.stringify(value), /OUTBOX_UNICODE_SECRET/);
          }
          assert.deepEqual(writes, { temporary: 0, publication: 0 });
          assert.deepEqual(snapshot(), before, 'A malformed external input must not change any fixture path or byte.');
          f.noStorage();
        }
      } finally {
        fs.openSync = open;
        fs.renameSync = rename;
      }
      const valid = { title: '  Note \uD83D\uDCDD \uFFFD  ', text: '\tBody \uD83D\uDCDD \uFFFD literal \\ud800\n' };
      for (const [surface, send] of [
        ['mcp', input => session.call(input)],
        ['cli', input => callCLI(input, actor, 0)],
      ]) {
        const input = { ...valid, requestId: 'valid-unicode-' + surface + '-' + era };
        const value = await send(input);
        assert.equal(value.ok, true, JSON.stringify(value));
        assert.deepEqual(value, receipt(f, value.messageId, false));
        const saved = f.record(value.messageId);
        assert.equal(saved.data.title, valid.title);
        assert.equal(saved.data.text, valid.text);
        assert.equal(saved.data.sender.name, actor.name);
        const replay = await send(input);
        assert.deepEqual(replay, receipt(f, value.messageId, true));
        assert.deepEqual(f.record(value.messageId).content, saved.content);
      }
      assert.equal(f.snapshot().length, 2);
      f.noStorage();
    });

  test('caller-bound OUTBOX send preserves wire, identity and CLI replay: ' + era, { timeout: 60000 }, async t => {
    const f = fixture(t), launchActor = { ...A };
    const sourceRoot = path.join(f.root, 'source-only');
    fs.mkdirSync(path.join(sourceRoot, '.nomera-shift'), { recursive: true });
    fs.mkdirSync(path.join(sourceRoot, 'src'));
    fs.writeFileSync(path.join(sourceRoot, '.nomera-shift', 'profile.json'), JSON.stringify({
      schemaVersion: 1, kind: 'source-only', projectId: 'other-source-project', sourceRead: { roots: ['src'], files: [] },
    }) + '\n');
    const session = await connect(f, caller(f, { actor: launchActor,
      env: { NOMERA_SHIFT_SESSION_ID: B.sessionUuid, NOMERA_SHIFT_AGENT: B.name } }), era);
    Object.assign(launchActor, B);
    const definition = (await session.tools()).find(value => value.name === TOOL);
    assert.ok(definition);
    assert.deepEqual(definition.annotations, {
      readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    assert.equal(definition.inputSchema.additionalProperties, false);
    assert.deepEqual(Object.keys(definition.inputSchema.properties).sort(), ['requestId', 'text', 'title']);
    assert.deepEqual([...definition.inputSchema.required].sort(), ['requestId', 'text', 'title']);
    const input = { title: 'Exact heading 🌿', text: 'Immutable private text Ø😀\n', requestId: 'bound-send' };
    const first = await session.call(input);
    assert.deepEqual(first, receipt(f, first.messageId, false));
    const saved = f.record(first.messageId);
    assert.deepEqual(saved.data.sender, A);
    assert.equal(saved.data.projectId, f.profile.projectId);
    assert.equal(saved.data.recipient, 'configured-owner');
    assert.equal(saved.data.title, input.title);
    assert.equal(saved.data.text, input.text);
    assert.equal(saved.data.requestId, input.requestId);
    assert.deepEqual(await cli(f, input), { ...first, replayed: true });
    assert.deepEqual(await session.call(input, true), { ...first, replayed: true });
    for (const changed of [{ ...input, title: 'Different title' }, { ...input, text: 'Different text' }]) {
      const conflict = await session.call(changed, true);
      assert.equal(conflict.ok, false);
      assert.equal(conflict.error.code, 'REQUEST_ID_CONFLICT');
    }
    assert.deepEqual(f.record(first.messageId).content, saved.content);
    assert.equal(f.record(first.messageId).ino, saved.ino);
    assert.equal(f.snapshot().length, 1);

    const largest = { title: '🌿'.repeat(128), text: '🌿'.repeat(8192), requestId: 'r'.repeat(128) };
    const large = await session.call(largest, true);
    assert.deepEqual(large, receipt(f, large.messageId, false));
    assert.equal(f.record(large.messageId).data.title, largest.title);
    assert.equal(f.record(large.messageId).data.text, largest.text);
    const before = f.snapshot(), { title: _title, ...missingTitle } = input;
    const invalid = [
      ...[{ actor: B }, { project: sourceRoot }, { recipient: 'other' }, { path: f.outbox },
        { env: {} }, { deadlineMs: 1 }].map(extra => [{ ...input, ...extra }, 'MCP_INPUT_INVALID']),
      [missingTitle, 'MCP_INPUT_INVALID'], [{ ...input, title: 7 }, 'MCP_INPUT_INVALID'],
      [{ ...input, text: null }, 'MCP_INPUT_INVALID'], [{ ...input, requestId: 7 }, 'MCP_INPUT_INVALID'],
      ...['', 'not/allowed', 'r'.repeat(129)].map(requestId => [{ ...input, requestId }, 'OUTBOX_REQUEST_ID_REQUIRED']),
      ...[{ title: ' \t' }, { text: '\n\t' }, { title: largest.title + '🌿' }, { text: largest.text + '🌿' }]
        .map(extra => [{ ...input, ...extra }, 'OUTBOX_INPUT_INVALID']),
    ];
    for (const [argumentsValue, code] of invalid) {
      const refused = await session.call(argumentsValue, true);
      assert.equal(refused.ok, false);
      assert.equal(refused.error.code, code);
    }
    assert.deepEqual(f.snapshot(), before);
    for (const server of [createReadOnlyServer({ projectPath: f.root, env: {} }),
      createCallerBoundServer({ projectPath: sourceRoot, actor: A, env: {} })]) {
      const excluded = await connect(f, server, era);
      assert.equal((await excluded.tools()).some(value => value.name === TOOL), false);
      assert.equal((await excluded.call({ ...input, requestId: 'forbidden-send' })).error.code, 'MCP_TOOL_NOT_FOUND');
      assert.deepEqual(f.snapshot(), before);
    }
    assert.equal(fs.existsSync(path.join(sourceRoot, '.nomera-shift', 'coordination.sqlite')), false);
    f.profile.outbox.recipient = 'current-configured-owner';
    f.persist();
    const current = await session.call({ ...input, requestId: 'current-policy' }, true);
    assert.deepEqual(current, receipt(f, current.messageId, false));
    assert.equal(f.record(current.messageId).data.recipient, 'current-configured-owner');
    assert.equal(f.snapshot().length, 3);
  });

  test('caller-bound OUTBOX retains unknown publication and recovers the same request: ' + era,
    { timeout: 30000 }, async t => {
      const f = fixture(t), session = await connect(f, caller(f), era);
      const input = { title: 'Lost confirmation', text: 'Actually published immutable Ø🌿\n', requestId: 'lost-confirmation'.padEnd(128, 'r') };
      assert.equal((await session.call({ ...input, actor: B })).error.code, 'MCP_INPUT_INVALID');
      const normalRename = fs.renameSync;
      let renames = 0, publishedFile, publishedBytes, failed;
      const fault = t.mock.method(fs, 'renameSync', function (source, destination) {
        const ownPublication = samePath(path.dirname(destination), f.outbox);
        const temporaryBytes = ownPublication ? fs.readFileSync(source) : null;
        const result = Reflect.apply(normalRename, fs, [source, destination]);
        if (ownPublication) {
          renames += 1; publishedFile = destination; publishedBytes = fs.readFileSync(destination);
          assert.deepEqual(publishedBytes, temporaryBytes);
          throw Object.assign(new Error('Lost confirmation after actual atomic publication'), { code: 'EIO' });
        }
        return result;
      });
      try { failed = await session.call(input, true); } finally { fault.mock.restore(); }
      assert.equal(renames, 1);
      assert.equal(failed.ok, false);
      assert.equal(failed.error.code, 'OUTBOX_PUBLICATION_UNKNOWN');
      assert.equal(failed.error.causeCode, 'EIO');
      assert.equal(failed.requestId, input.requestId);
      assert.equal(failed.mayHavePublished, true);
      assert.notEqual(failed.written, true);
      assert.notEqual(failed.effect, 'absent');
      const stored = JSON.parse(publishedBytes.toString('utf8'));
      assert.equal(failed.messageId, stored.messageId);
      assert.equal(stored.title, input.title);
      assert.equal(stored.text, input.text);
      assert.equal(JSON.stringify(failed).includes(input.text.trim()), false);
      assert.deepEqual(fs.readFileSync(publishedFile), publishedBytes);
      const before = f.snapshot(), ino = f.record(stored.messageId).ino;
      assert.deepEqual(await session.call(input, true), receipt(f, stored.messageId, true));
      assert.deepEqual(f.snapshot(), before);
      assert.equal(f.snapshot().length, 1);
      assert.equal(f.record(stored.messageId).ino, ino);
    });

  test('caller-bound OUTBOX retains known receipt across scope failure and deadline: ' + era,
    { timeout: 30000 }, async t => {
      const f = fixture(t), session = await connect(f, caller(f), era);
      const input = { title: 'Known receipt', text: 'Retained before later scope failure.\n', requestId: 'scope-after-send'.padEnd(128, 'r') };
      assert.equal((await session.call({ ...input, actor: B })).error.code, 'MCP_INPUT_INVALID');
      const native = fs.realpathSync.native, normalRename = fs.renameSync;
      let renames = 0, scopeChecks = 0, failed;
      const observeRename = t.mock.method(fs, 'renameSync', function (...args) {
        const result = Reflect.apply(normalRename, fs, args);
        if (samePath(path.dirname(args[1]), f.outbox)) renames += 1;
        return result;
      });
      const scopeFault = t.mock.method(fs.realpathSync, 'native', function (...args) {
        const result = Reflect.apply(native, fs.realpathSync, args);
        if (renames > 0 && samePath(args[0], f.root)) { scopeChecks += 1; return f.root + '-changed'; }
        return result;
      });
      try { failed = await session.call(input, true); }
      finally { scopeFault.mock.restore(); observeRename.mock.restore(); }
      assert.equal(renames, 1);
      assert.ok(scopeChecks > 0, 'The fault must reach the post-send scope check');
      assert.equal(failed.ok, false);
      assert.ok([failed.error.code, failed.error.causeCode].includes('MCP_PROJECT_CHANGED'));
      const { error: _error, ...known } = failed;
      assert.deepEqual(known, { ...receipt(f, failed.messageId, false), ok: false });
      const saved = f.snapshot();
      assert.deepEqual(await session.call(input, true), receipt(f, failed.messageId, true));
      assert.deepEqual(f.snapshot(), saved);

      let clock = 0, factories = 0;
      const expiredContext = createExecutionContext({ deadlineMs: 1 }, { now: () => clock });
      clock = 1;
      const expired = await connect(f, caller(f, { createOperationContext() { factories += 1; return expiredContext; } }), era);
      const absent = await expired.call({ ...input, requestId: 'expired-before-send' });
      assert.equal(absent.ok, false);
      assert.equal(absent.error.code, 'RUN_DEADLINE_EXCEEDED');
      assert.equal(factories, 1);
      assert.deepEqual(f.snapshot(), saved);

      let elapsed = 0, published = false, expiryChecks = 0, lateFactories = 0;
      const originalContext = createExecutionContext({ deadlineMs: 10 }, { now: () => elapsed });
      const late = await connect(f, caller(f, { createOperationContext() { lateFactories += 1; return originalContext; } }), era);
      const afterRename = t.mock.method(fs, 'renameSync', function (...args) {
        const result = Reflect.apply(normalRename, fs, args);
        if (samePath(path.dirname(args[1]), f.outbox)) published = true;
        return result;
      });
      const expireAfterDispatch = t.mock.method(fs.realpathSync, 'native', function (...args) {
        const result = Reflect.apply(native, fs.realpathSync, args);
        if (published && samePath(args[0], f.root)) { elapsed = 10; expiryChecks += 1; }
        return result;
      });
      let retained;
      try { retained = await late.call({ ...input, requestId: 'deadline-after-send' }); }
      finally { expireAfterDispatch.mock.restore(); afterRename.mock.restore(); }
      assert.equal(published, true);
      assert.ok(expiryChecks > 0, 'The original request expires during its actual post-dispatch scope check');
      assert.equal(lateFactories, 1);
      assert.deepEqual(retained, receipt(f, retained.messageId, false));
      assert.equal(f.snapshot().length, 2);
    });
}

for (const surface of ['modern MCP', 'CLI']) {
  test('OUTBOX stops final publication when the original deadline expires during temporary fsync: ' + surface,
    { timeout: 30000 }, async t => {
      const f = fixture(t);
      const input = { title: 'Expiry before publication', text: 'Keep the flushed record temporary.',
        requestId: 'expiry-after-temporary-fsync' };
      let elapsed = 0, factories = 0, flushed = 0, temporary;
      const originalContext = createExecutionContext({ deadlineMs: 10 }, { now: () => elapsed });
      const session = surface === 'modern MCP' ? await connect(f, caller(f, {
        createOperationContext() { factories += 1; return originalContext; },
      }), 'modern') : null;
      const normalFsync = fs.fsyncSync, normalRename = fs.renameSync;
      const finalRenames = [];
      let flush, rename, refused;
      try {
        flush = t.mock.method(fs, 'fsyncSync', function (...args) {
          const result = Reflect.apply(normalFsync, fs, args);
          const descriptor = fs.fstatSync(args[0], { bigint: true });
          if (descriptor.isFile()) {
            const pending = fs.readdirSync(f.outbox).filter(name => name.startsWith('.om-') && name.endsWith('.tmp'));
            if (pending.length === 0) return result; // The reservation is flushed before the message temporary exists.
            assert.equal(pending.length, 1, 'The completed native fsync must belong to this temporary record');
            temporary = path.join(f.outbox, pending[0]);
            const named = fs.lstatSync(temporary, { bigint: true });
            assert.equal(named.dev, descriptor.dev);
            assert.equal(named.ino, descriptor.ino);
            assert.equal(JSON.parse(fs.readFileSync(temporary, 'utf8')).requestId, input.requestId);
            flushed += 1;
            elapsed = 10;
          }
          return result;
        });
        rename = t.mock.method(fs, 'renameSync', function (source, destination) {
          if (samePath(path.dirname(destination), f.outbox)) finalRenames.push({ elapsed, destination });
          return Reflect.apply(normalRename, fs, [source, destination]);
        });
        if (surface === 'modern MCP') refused = await session.call(input);
        else {
          const response = await runCLI(['outbox', 'send', '--project', f.root,
            '--agent-id', A.sessionUuid, '--agent', A.name, '--request-id', input.requestId,
            '--title', input.title, '--text', input.text], {
            cwd: f.root, env: {}, openStore: f.store, operationContext: originalContext,
          });
          assert.equal(response.exitCode, 1);
          assert.ok(Buffer.byteLength(response.output, 'utf8') <= 2048);
          refused = JSON.parse(response.output);
        }
      } finally {
        try { rename?.mock.restore(); } finally { flush?.mock.restore(); }
      }
      assert.equal(flushed, 1, 'The real temporary-file fsync must complete before expiry is injected');
      if (surface === 'modern MCP') assert.equal(factories, 1, 'The service must retain the original request budget');
      assert.equal(elapsed, 10, 'Expiry is exact, with no remaining request budget');
      assert.equal(finalRenames.length, 0, 'No final-publication call may begin after the temporary flush expires the request');
      assert.equal(refused.ok, false);
      assert.equal(refused.error.code, 'RUN_DEADLINE_EXCEEDED');
      assert.notEqual(refused.written, true);
      assert.notEqual(refused.mayHavePublished, true);
      assert.equal(fs.existsSync(temporary), false, 'Owned temporary cleanup must still run after expiry');
      assert.deepEqual(fs.readdirSync(f.outbox), [], 'Neither an immutable message nor an owned temporary file may remain');
      f.noStorage();
    });
}
