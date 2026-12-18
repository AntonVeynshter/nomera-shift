import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createExecutionContext } from '../src/execution-context.mjs';
import { listOutbox } from '../src/outbox.mjs';

const actor = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'OUTBOX list path budget fixture' };
const samePath = (a, b) => typeof a === 'string' && typeof b === 'string' &&
  (process.platform === 'win32' ? path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
    : path.resolve(a) === path.resolve(b));

function fixture(t, withEntries) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-outbox-list-path-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const directory = path.join(root, 'OUTBOX');
  fs.mkdirSync(directory);
  const files = withEntries ? [['a.txt', 'First legacy note.\n'], ['b.txt', 'Second legacy note.\n']] : [];
  for (const [name, content] of files) fs.writeFileSync(path.join(directory, name), content);
  const profile = { root, projectId: 'outbox-list-path-budget',
    outbox: { adapter: 'files', directory, recipient: 'owner', ownerSessionIds: [actor.sessionUuid] } };
  return { root, directory, profile, files };
}

function observeExpiry(t, phase, { closeError } = {}) {
  const f = fixture(t, phase === 'directory read');
  let elapsed = 0, expired = false, profileObserved = false, eof = false;
  const operationContext = createExecutionContext({ deadlineMs: 10 }, { now: () => elapsed });
  const native = { lstat: fs.lstatSync, stat: fs.statSync, realpath: fs.realpathSync.native,
    opendir: fs.opendirSync, readdir: fs.readdirSync, open: fs.openSync, fstat: fs.fstatSync, read: fs.readSync };
  const afterExpiry = [], owned = new Map(), closed = new Set(), mocks = [];
  let directoryReads = 0, directoryCloses = 0, bodyOpens = 0, failure;
  const observe = name => { if (elapsed >= 10) afterExpiry.push(name); };
  const expire = () => { if (!expired) { expired = true; elapsed = 10; } };
  try {
    mocks.push(t.mock.method(fs, 'lstatSync', function (file, ...args) {
      observe('lstat');
      const result = native.lstat.call(fs, file, ...args);
      const boundary = phase === 'profile directory' ? samePath(file, f.directory)
        : phase === 'intermediate root identity' ? profileObserved && samePath(file, path.parse(f.root).root)
          : phase === 'final root identity' && eof && samePath(file, f.directory);
      if (boundary) expire();
      return result;
    }));
    mocks.push(t.mock.method(fs, 'statSync', function (...args) {
      observe('stat');
      return native.stat.apply(fs, args);
    }));
    mocks.push(t.mock.method(fs.realpathSync, 'native', function (file, ...args) {
      observe('realpath');
      const result = native.realpath.call(fs.realpathSync, file, ...args);
      if (samePath(file, f.directory)) profileObserved = true;
      return result;
    }));
    mocks.push(t.mock.method(fs, 'readdirSync', function (...args) {
      observe('readdir');
      return native.readdir.apply(fs, args);
    }));
    mocks.push(t.mock.method(fs, 'opendirSync', function (file, ...args) {
      observe('opendir');
      const directory = native.opendir.call(fs, file, ...args);
      if (!samePath(file, f.directory)) return directory;
      const read = directory.readSync, close = directory.closeSync;
      owned.set(directory, { read, close });
      mocks.push(t.mock.method(directory, 'readSync', function (...readArgs) {
        observe('directory-read');
        directoryReads++;
        const entry = read.apply(this, readArgs);
        if (entry === null) eof = true;
        if (phase === 'directory read' && entry !== null) expire();
        return entry;
      }));
      mocks.push(t.mock.method(directory, 'closeSync', function (...closeArgs) {
        directoryCloses++;
        const result = close.apply(this, closeArgs);
        closed.add(directory);
        if (closeError !== undefined) throw closeError;
        return result;
      }));
      if (phase === 'directory acquisition') expire();
      return directory;
    }));
    mocks.push(t.mock.method(fs, 'openSync', function (...args) {
      observe('open');
      bodyOpens++;
      return native.open.apply(fs, args);
    }));
    mocks.push(t.mock.method(fs, 'fstatSync', function (...args) {
      observe('fstat');
      return native.fstat.apply(fs, args);
    }));
    mocks.push(t.mock.method(fs, 'readSync', function (...args) {
      observe('read');
      return native.read.apply(fs, args);
    }));
    try { listOutbox(f.profile, {}, { actor, operationContext }); }
    catch (error) { failure = error; }
  } finally {
    for (const mock of mocks.reverse()) mock.mock.restore();
    // Rescue a leaked test-owned handle without crediting its cleanup to LIST.
    for (const [directory, original] of owned) if (!closed.has(directory)) {
      try { original.close.call(directory); }
      catch (error) { if (error.code !== 'ERR_DIR_CLOSED') throw error; }
    }
  }

  t.diagnostic(JSON.stringify({ phase, expired, afterExpiry, opened: owned.size,
    reads: directoryReads, closes: directoryCloses, closed: closed.size, bodyOpens,
    errorCode: failure?.code ?? null, secondaryClose: closeError?.code ?? null }));
  assert.equal(expired, true, 'An actual successful path or directory observation must exhaust the original budget.');
  assert.equal(failure?.code, 'RUN_DEADLINE_EXCEEDED');
  if (closeError !== undefined) assert.notStrictEqual(failure, closeError, 'Cleanup must not replace the original timeout.');
  assert.deepEqual(afterExpiry, [], 'No new path, directory or body observation may start after expiry.');
  const expectsDirectory = ['final root identity', 'directory acquisition', 'directory read'].includes(phase);
  assert.equal(owned.size, expectsDirectory ? 1 : 0);
  assert.equal(directoryReads, phase === 'final root identity' || phase === 'directory read' ? 1 : 0);
  if (phase === 'final root identity') assert.equal(eof, true, 'The final path check follows an actual empty enumeration.');
  assert.equal(directoryCloses, owned.size, 'The owned directory closes exactly once, including after expiry.');
  assert.equal(closed.size, owned.size);
  assert.equal(bodyOpens, 0, 'Empty or legacy-only listing must not open message bodies.');
  for (const [directory, original] of owned) {
    assert.throws(() => original.read.call(directory), { code: 'ERR_DIR_CLOSED' });
  }
  assert.deepEqual(fs.readdirSync(f.directory).sort(), f.files.map(([name]) => name));
  for (const [name, content] of f.files) assert.equal(fs.readFileSync(path.join(f.directory, name), 'utf8'), content);
  assert.deepEqual(fs.readdirSync(f.root), ['OUTBOX'], 'The read creates no store, cache or detail artifact.');
  const live = listOutbox(f.profile, {}, { actor,
    operationContext: createExecutionContext({ deadlineMs: 10 }, { now: () => 0 }) });
  assert.deepEqual(live, listOutbox(f.profile, {}, { actor }),
    'A live original context retains the existing scoped list result.');
}

for (const phase of ['profile directory', 'intermediate root identity', 'final root identity']) {
  test('OUTBOX LIST stops path I/O at the original deadline during ' + phase,
    { concurrency: false }, t => observeExpiry(t, phase));
}

test('OUTBOX LIST closes an acquired directory without a first read when acquisition exhausts the budget',
  { concurrency: false }, t => observeExpiry(t, 'directory acquisition'));

test('OUTBOX LIST closes after an expiring directory read without reading the next entry',
  { concurrency: false }, t => observeExpiry(t, 'directory read'));

test('OUTBOX LIST retains its original timeout when the required directory close also fails',
  { concurrency: false }, t => {
    const secondary = Object.assign(new Error('Secondary close failure after the original timeout.'), { code: 'EIO' });
    observeExpiry(t, 'directory read', { closeError: secondary });
  });
