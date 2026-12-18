import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listOutbox } from '../src/outbox.mjs';

const actor = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'bounded-list fixture' };
const NAME_LIMIT = 10000;
const NAME_BYTE_LIMIT = 2 * 1024 * 1024;

function fixture(t) {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-outbox-list-limits-'));
  t.after(() => fs.rmSync(temporary, { recursive: true, force: true }));
  const root = fs.realpathSync.native(temporary);
  const directory = path.join(root, 'OUTBOX');
  fs.mkdirSync(directory);
  return { root, directory, profile: { root, projectId: 'outbox-list-limits-fixture',
    outbox: { adapter: 'files', directory, recipient: 'owner', ownerSessionIds: [actor.sessionUuid] } } };
}

function namesWithBytes(total) {
  const names = [];
  let remaining = total;
  while (remaining > 0) {
    const bytes = Math.min(255, remaining);
    const prefix = 'n' + names.length + '-';
    const available = bytes - Buffer.byteLength(prefix, 'utf8');
    assert.ok(available >= 0);
    const name = prefix + 'ø'.repeat(Math.floor(available / 2)) + 'a'.repeat(available % 2);
    assert.equal(Buffer.byteLength(name, 'utf8'), bytes);
    names.push(name);
    remaining -= bytes;
  }
  assert.equal(new Set(names).size, names.length);
  assert.ok(names.length < NAME_LIMIT, 'The byte-limit case must not hit the count limit.');
  assert.equal(names.reduce((sum, name) => sum + Buffer.byteLength(name, 'utf8'), 0), total);
  assert.ok(names.reduce((sum, name) => sum + name.length, 0) < total,
    'Unicode makes UTF-8 bytes different from JavaScript character counts.');
  return names;
}

// Supply bounded virtual entries through a real directory handle. This avoids
// manufacturing thousands of files while still checking actual handle closure.
function observeEnumeration(f, names, { readError, readErrorAt = 1, closeError } = {}) {
  const original = { opendirSync: fs.opendirSync, readdirSync: fs.readdirSync };
  const handles = [];
  let opens = 0, reads = 0, closes = 0, entries = 0, threw = false, error, result;
  try {
    fs.readdirSync = function (directory, ...args) {
      if (directory === f.directory) throw new Error('OUTBOX listing attempted an unbounded directory read.');
      return original.readdirSync.call(fs, directory, ...args);
    };
    fs.opendirSync = function (directory, ...args) {
      const handle = original.opendirSync.call(fs, directory, ...args);
      if (directory !== f.directory) return handle;
      opens += 1;
      const realRead = handle.readSync.bind(handle);
      const realClose = handle.closeSync.bind(handle);
      handles.push({ realRead, realClose });
      handle.readSync = function () {
        reads += 1;
        if (readError !== undefined && reads === readErrorAt) throw readError;
        if (entries === names.length) return null;
        return { name: names[entries++] };
      };
      handle.closeSync = function () {
        closes += 1;
        realClose();
        if (closeError !== undefined) throw closeError;
      };
      return handle;
    };
    try { result = listOutbox(f.profile, {}, { actor }); }
    catch (caught) { threw = true; error = caught; }
  } finally {
    Object.assign(fs, original);
  }

  let allClosed = handles.length > 0;
  for (const handle of handles) {
    let closed = false;
    try { handle.realRead(); }
    catch (caught) {
      if (caught.code !== 'ERR_DIR_CLOSED') throw caught;
      closed = true;
    }
    allClosed = allClosed && closed;
    // Clean a regression's leak without reporting that the operation closed it.
    if (!closed) handle.realClose();
  }
  assert.deepEqual(fs.readdirSync(f.directory), [], 'Listing creates no mailbox files.');
  assert.deepEqual(fs.readdirSync(f.root), ['OUTBOX'], 'Listing creates no task store or detail artifact.');
  return { result, threw, error, opens, reads, closes, entries, allClosed };
}

function assertClosed(observed) {
  assert.equal(observed.opens, 1, 'One configured directory is opened.');
  assert.equal(observed.closes, 1, 'The directory is closed once on every exit.');
  assert.equal(observed.allClosed, true, 'The actual directory handle is closed.');
}

function assertLegacyList(observed, count) {
  assertClosed(observed);
  assert.equal(observed.threw, false);
  assert.equal(observed.result.ok, true);
  assert.equal(observed.result.kind, 'outbox-list');
  assert.equal(observed.result.snapshot, false);
  assert.equal(observed.result.legacy.count, count);
  assert.equal(observed.result.legacy.read, false);
  assert.equal(observed.result.complete, false, 'Legacy names remain explicitly unverified.');
  assert.deepEqual(observed.result.items, []);
  assert.equal(observed.result.hasMore, false);
  assert.equal(observed.result.nextAfter, null);
}

function assertScanRefusal(observed) {
  assertClosed(observed);
  assert.equal(observed.threw, true);
  assert.equal(observed.error.code, 'OUTBOX_SCAN_LIMIT');
  assert.equal(observed.result, undefined, 'An over-limit scan cannot return a complete or empty mailbox.');
}

test('OUTBOX list accepts exactly 10000 directory names and closes after EOF', { concurrency: false }, t => {
  const f = fixture(t);
  const names = Array.from({ length: NAME_LIMIT }, (_, i) => 'legacy-' + i);
  const observed = observeEnumeration(f, names);
  assertLegacyList(observed, NAME_LIMIT);
  assert.equal(observed.entries, NAME_LIMIT);
  assert.equal(observed.reads, NAME_LIMIT + 1, 'One final read establishes EOF.');
});

test('OUTBOX list refuses the 10001st name without enumerating the remaining tail', { concurrency: false }, t => {
  const f = fixture(t);
  const names = Array.from({ length: NAME_LIMIT + 20 }, (_, i) => 'legacy-' + i);
  const observed = observeEnumeration(f, names);
  assertScanRefusal(observed);
  assert.equal(observed.entries, NAME_LIMIT + 1, 'Only the overflow sentinel is inspected.');
  assert.equal(observed.reads, NAME_LIMIT + 1, 'No read follows the first over-limit name.');
});

test('OUTBOX list accepts exactly 2 MiB of UTF-8 names below the count limit', { concurrency: false }, t => {
  const f = fixture(t);
  const names = namesWithBytes(NAME_BYTE_LIMIT);
  const observed = observeEnumeration(f, names);
  assertLegacyList(observed, names.length);
  assert.equal(observed.entries, names.length);
  assert.equal(observed.reads, names.length + 1);
});

test('OUTBOX list refuses one excess UTF-8 byte without reading a later name', { concurrency: false }, t => {
  const f = fixture(t);
  const names = namesWithBytes(NAME_BYTE_LIMIT + 1);
  const overflowCount = names.length;
  names.push('unread-tail-a', 'unread-tail-b');
  const observed = observeEnumeration(f, names);
  assertScanRefusal(observed);
  assert.equal(observed.entries, overflowCount);
  assert.equal(observed.reads, overflowCount);
});

test('OUTBOX list closes the directory and preserves the exact enumeration error', { concurrency: false }, t => {
  const f = fixture(t);
  const primary = Object.assign(new Error('Directory read failed.'), { code: 'EACCES' });
  const observed = observeEnumeration(f, ['legacy-a', 'legacy-b', 'unread-tail'], {
    readError: primary, readErrorAt: 3,
  });
  assertClosed(observed);
  assert.equal(observed.threw, true);
  assert.strictEqual(observed.error, primary);
  assert.equal(observed.entries, 2);
  assert.equal(observed.reads, 3);
});

test('OUTBOX list retains its primary enumeration error when directory close also fails', { concurrency: false }, t => {
  const f = fixture(t);
  const primary = Object.assign(new Error('Primary directory read failed.'), { code: 'EACCES' });
  const secondary = Object.assign(new Error('Secondary directory close failed.'), { code: 'EIO' });
  const observed = observeEnumeration(f, ['unread-tail'], { readError: primary, closeError: secondary });
  assertClosed(observed);
  assert.equal(observed.threw, true);
  assert.strictEqual(observed.error, primary);
  assert.equal(observed.entries, 0);
  assert.equal(observed.reads, 1);
});

test('OUTBOX list retains its scan-limit refusal when directory close also fails', { concurrency: false }, t => {
  const f = fixture(t);
  const secondary = Object.assign(new Error('Secondary directory close failed.'), { code: 'EIO' });
  const names = Array.from({ length: NAME_LIMIT + 2 }, (_, i) => 'legacy-' + i);
  const observed = observeEnumeration(f, names, { closeError: secondary });
  assertScanRefusal(observed);
  assert.notStrictEqual(observed.error, secondary);
  assert.equal(observed.reads, NAME_LIMIT + 1);
});

test('OUTBOX list exposes a sole directory close failure after successful enumeration', { concurrency: false }, t => {
  const f = fixture(t);
  const secondary = Object.assign(new Error('Directory close failed after EOF.'), { code: 'EIO' });
  const observed = observeEnumeration(f, ['legacy-a'], { closeError: secondary });
  assertClosed(observed);
  assert.equal(observed.threw, true);
  assert.strictEqual(observed.error, secondary);
  assert.equal(observed.entries, 1);
  assert.equal(observed.reads, 2);
});
