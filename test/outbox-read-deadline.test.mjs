import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { createCallerBoundServer } from '../src/mcp-server.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

const require = createRequire(new URL('../package.json', import.meta.url));
const { Client } = await import(pathToFileURL(require.resolve('@modelcontextprotocol/client')).href);
const { InMemoryTransport } = await import(pathToFileURL(require.resolve('@modelcontextprotocol/server')).href);
const { serveStdio } = await import(pathToFileURL(require.resolve('@modelcontextprotocol/server/stdio')).href);
const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Kedr read deadline fixture' };
const canonicalPath = value => typeof value !== 'string' ? null
  : process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
const samePath = (left, right) => canonicalPath(left) === canonicalPath(right);

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Owned SDK fixture operation timed out')), 15000);
    })]);
  } finally { clearTimeout(timer); }
}

async function fixture(t, action, surface) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-outbox-read-deadline-')));
  const closers = [], calls = { store: 0, detail: 0 };
  t.after(async () => {
    try {
      for (const close of closers.reverse()) await close();
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      t.diagnostic(JSON.stringify({ phase: 'cleanup', action, surface, fixture: root, removed: !fs.existsSync(root) }));
    }
  });
  initializeProject(root, { id: 'outbox-read-deadline-diagnostic' });
  const outbox = path.join(root, 'OUTBOX');
  fs.mkdirSync(outbox);
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  profile.outbox = { adapter: 'files', directory: outbox, recipient: 'fixture-recipient', ownerSessionIds: [] };
  fs.writeFileSync(profileFile, JSON.stringify(profile) + '\n');
  const store = () => { calls.store++; throw new Error('Unexpected task store'); };
  const detail = () => { calls.detail++; throw new Error('Unexpected task details'); };
  // Seed a real immutable record through the actual CLI before the test clock or I/O probes exist.
  const seeded = await runCLI(['outbox', 'send', '--project', root,
    '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name,
    '--request-id', 'read-deadline-fixture', '--title', 'Owned read deadline fixture',
    '--text', 'One real immutable message for the original request budget.'],
  { cwd: root, env: {}, openStore: store });
  assert.equal(seeded.exitCode, 0, seeded.output);
  const receipt = JSON.parse(seeded.output);
  assert.equal(receipt.written, true);
  const file = path.join(outbox, receipt.messageId + '.json');
  assert.equal(fs.existsSync(file), true);
  return { root, outbox, file, messageId: receipt.messageId, closers, calls, store, detail };
}

async function modernSession(f, originalContext, countFactory) {
  const server = createCallerBoundServer({
    projectPath: f.root, actor: ACTOR, env: {},
    taskStore: f.store, taskDetailWriter: f.detail,
    createOperationContext() { countFactory(); return originalContext; },
  });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'kedr-outbox-read-deadline', version: '1' }, {
    capabilities: {}, versionNegotiation: { mode: { pin: '2026-07-28' } },
  });
  const serving = await serveStdio(() => server, { transport: serverWire });
  f.closers.push(async () => {
    try { await bounded(client.close()); }
    finally {
      try { await bounded(serving.close()); }
      finally { try { await wire.close(); } finally { await serverWire.close(); } }
    }
  });
  await bounded(client.connect(wire));
  assert.equal(client.getProtocolEra(), 'modern');
  return client;
}

for (const action of ['list', 'show']) {
  for (const surface of ['CLI', 'modern MCP']) {
    test('OUTBOX ' + action + ' stops new body I/O at the original deadline: ' + surface,
      { timeout: 30000, concurrency: false }, async t => {
        const f = await fixture(t, action, surface);
        let elapsed = 0, factories = 0;
        const originalContext = createExecutionContext({ deadlineMs: 10 }, { now: () => elapsed });
        const client = surface === 'modern MCP'
          ? await modernSession(f, originalContext, () => { factories++; }) : null;
        const nativeOpendir = fs.opendirSync, nativeOpen = fs.openSync;
        const nativeRead = fs.readSync, nativeClose = fs.closeSync;
        const expiries = [], opens = [], reads = [], liveDescriptors = new Map(), mocks = [];
        let reply, exitCode = null;
        try {
          mocks.push(t.mock.method(fs, 'opendirSync', function (...args) {
            const directory = Reflect.apply(nativeOpendir, fs, args);
            if (action === 'list' && samePath(args[0], f.outbox)) {
              const nativeDirectoryRead = directory.readSync;
              let entries = 0;
              mocks.push(t.mock.method(directory, 'readSync', function (...readArgs) {
                const startedElapsed = elapsed;
                const entry = Reflect.apply(nativeDirectoryRead, directory, readArgs);
                if (entry === null) {
                  expiries.push({ phase: 'after-native-mailbox-eof', startedElapsed, entries });
                  elapsed = 10;
                } else entries++;
                return entry;
              }));
            }
            return directory;
          }));
          mocks.push(t.mock.method(fs, 'openSync', function (...args) {
            const startedElapsed = elapsed;
            const descriptor = Reflect.apply(nativeOpen, fs, args);
            if (samePath(args[0], f.file)) {
              const owned = { descriptor, startedElapsed, closed: false, closedElapsed: null };
              opens.push(owned);
              liveDescriptors.set(descriptor, owned);
              if (action === 'show') {
                expiries.push({ phase: 'after-native-target-open', startedElapsed, descriptor });
                elapsed = 10;
              }
            }
            return descriptor;
          }));
          mocks.push(t.mock.method(fs, 'readSync', function (...args) {
            const owned = liveDescriptors.get(args[0]), startedElapsed = elapsed;
            const count = Reflect.apply(nativeRead, fs, args);
            if (owned) reads.push({ descriptor: args[0], startedElapsed, bytes: count });
            return count;
          }));
          mocks.push(t.mock.method(fs, 'closeSync', function (...args) {
            const owned = liveDescriptors.get(args[0]), startedElapsed = elapsed;
            const result = Reflect.apply(nativeClose, fs, args);
            if (owned) {
              owned.closed = true;
              owned.closedElapsed = startedElapsed;
              liveDescriptors.delete(args[0]);
            }
            return result;
          }));
          if (surface === 'CLI') {
            const args = ['outbox', action, ...(action === 'show' ? [f.messageId] : []),
              '--project', f.root, '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name];
            const response = await runCLI(args, {
              cwd: f.root, env: {}, openStore: f.store, operationContext: originalContext,
            });
            exitCode = response.exitCode;
            assert.ok(Buffer.byteLength(response.output, 'utf8') <= 2048);
            reply = JSON.parse(response.output);
          } else {
            const response = await bounded(client.callTool({
              name: 'shift_outbox_' + action,
              arguments: action === 'list' ? { limit: 20 } : { messageId: f.messageId },
            }));
            reply = JSON.parse(response.content[0].text);
          }
        } finally {
          for (const mocked of mocks.reverse()) mocked.mock.restore();
        }
        const observed = {
          ok: reply.ok,
          errorCode: reply.error?.code ?? null,
          bodyOpensAfterExpiry: opens.filter(value => value.startedElapsed >= 10).length,
          bodyReadsAfterExpiry: reads.filter(value => value.startedElapsed >= 10).length,
          allOwnedDescriptorsClosed: opens.every(value => value.closed) && liveDescriptors.size === 0,
        };
        t.diagnostic(JSON.stringify({
          action, surface, fixture: f.root, elapsed, factories, exitCode,
          expiries, opens, reads, observed, reply,
        }));
        assert.equal(expiries.length, 1, 'Exactly one actual native operation must establish the expiry boundary');
        assert.equal(elapsed, 10, 'The original clock must reach exactly zero remaining budget');
        if (action === 'show') assert.equal(opens.length, 1, 'Show must acquire the actual owned descriptor before expiry');
        if (surface === 'modern MCP') assert.equal(factories, 1, 'One real MCP request must keep its original context');
        assert.deepEqual(f.calls, { store: 0, detail: 0 });
        assert.deepEqual(observed, {
          ok: false,
          errorCode: 'RUN_DEADLINE_EXCEEDED',
          bodyOpensAfterExpiry: 0,
          bodyReadsAfterExpiry: 0,
          allOwnedDescriptorsClosed: true,
        }, 'Expiry must stop new message-body I/O while preserving closure of the owned descriptor');
        if (surface === 'CLI') assert.equal(exitCode, 1);
      });
  }
}
