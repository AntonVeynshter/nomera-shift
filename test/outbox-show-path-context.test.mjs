import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createExecutionContext } from '../src/execution-context.mjs';
import { sendOutbox, showOutbox } from '../src/outbox.mjs';

const actor = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'OUTBOX path budget fixture' };
const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' &&
  (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b));

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-outbox-show-path-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const directory = path.join(root, 'OUTBOX');
  fs.mkdirSync(directory);
  const profile = { root, projectId: 'outbox-show-path-budget',
    outbox: { adapter: 'files', directory, recipient: 'owner', ownerSessionIds: [] } };
  const sent = sendOutbox(profile, { title: 'Path observation', text: 'Original immutable content.\n' },
    { actor, requestId: 'path-budget' });
  const file = path.join(directory, sent.messageId + '.json');
  return { root, directory, profile, file, messageId: sent.messageId, bytes: fs.readFileSync(file) };
}

for (const phase of ['profile directory', 'root identity', 'message identity']) {
  test('OUTBOX SHOW stops path I/O at the original deadline during ' + phase,
    { concurrency: false }, t => {
      const f = fixture(t);
      let elapsed = 0, profileObserved = false, eof = false, expired = false;
      const operationContext = createExecutionContext({ deadlineMs: 10 }, { now: () => elapsed });
      const native = { lstat: fs.lstatSync, realpath: fs.realpathSync.native,
        open: fs.openSync, fstat: fs.fstatSync, read: fs.readSync, close: fs.closeSync };
      const afterExpiry = [], owned = new Set(), closed = new Set(), mocks = [];
      const observe = name => { if (elapsed === 10) afterExpiry.push(name); };
      let failure;
      try {
        mocks.push(t.mock.method(fs, 'lstatSync', function (file, ...args) {
          observe('lstat');
          const result = native.lstat.call(fs, file, ...args);
          const boundary = phase === 'profile directory' ? samePath(file, f.directory)
            : phase === 'root identity' ? profileObserved && samePath(file, path.parse(f.root).root)
              : eof && samePath(file, f.directory);
          if (!expired && boundary) { expired = true; elapsed = 10; }
          return result;
        }));
        mocks.push(t.mock.method(fs.realpathSync, 'native', function (file, ...args) {
          observe('realpath');
          const result = native.realpath.call(fs.realpathSync, file, ...args);
          if (samePath(file, f.directory)) profileObserved = true;
          return result;
        }));
        mocks.push(t.mock.method(fs, 'openSync', function (file, ...args) {
          observe('open');
          const descriptor = native.open.call(fs, file, ...args);
          if (samePath(file, f.file)) owned.add(descriptor);
          return descriptor;
        }));
        mocks.push(t.mock.method(fs, 'fstatSync', function (...args) {
          observe('fstat');
          return native.fstat.apply(fs, args);
        }));
        mocks.push(t.mock.method(fs, 'readSync', function (descriptor, ...args) {
          observe('read');
          const count = native.read.call(fs, descriptor, ...args);
          if (owned.has(descriptor) && count === 0) eof = true;
          return count;
        }));
        mocks.push(t.mock.method(fs, 'closeSync', function (descriptor, ...args) {
          const result = native.close.call(fs, descriptor, ...args);
          if (owned.has(descriptor)) closed.add(descriptor);
          return result;
        }));
        try { showOutbox(f.profile, f.messageId, {}, { actor, operationContext }); }
        catch (error) { failure = error; }
      } finally {
        for (const mock of mocks.reverse()) mock.mock.restore();
        // Clean a leaked owned descriptor without converting that regression into success.
        for (const descriptor of owned) if (!closed.has(descriptor)) native.close.call(fs, descriptor);
      }
      t.diagnostic(JSON.stringify({ phase, expired, afterExpiry, opened: owned.size, closed: closed.size }));
      assert.equal(expired, true, 'A real successful path observation must exhaust the original budget.');
      assert.equal(failure?.code, 'RUN_DEADLINE_EXCEEDED');
      assert.deepEqual(afterExpiry, [], 'No new path or body observation may start after expiry.');
      assert.equal(owned.size, phase === 'message identity' ? 1 : 0);
      assert.equal(closed.size, owned.size, 'Required descriptor cleanup remains allowed after expiry.');
      for (const descriptor of closed) assert.throws(() => native.fstat.call(fs, descriptor), { code: 'EBADF' });
      assert.deepEqual(fs.readFileSync(f.file), f.bytes);
      const live = showOutbox(f.profile, f.messageId, {}, { actor,
        operationContext: createExecutionContext({ deadlineMs: 10 }, { now: () => 0 }) });
      assert.deepEqual(live, showOutbox(f.profile, f.messageId, {}, { actor }));
    });
}
