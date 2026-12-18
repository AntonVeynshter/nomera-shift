import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { readJsonFile } from '../src/paths.mjs';

const code = expected => error => error?.code === expected;
function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-json-reader-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'document.json');
  const value = { version: 1, title: 'Unicode: example 😀', rows: [true, null, 3] };
  const bytes = JSON.stringify(value);
  fs.writeFileSync(file, bytes);
  return { root, file, value, bytes };
}

function mutateOnRead(t, file, mutation, { before = false } = {}) {
  const identity = fs.statSync(file, { bigint: true });
  const original = fs.readSync;
  const observed = { changed: false, descriptor: null, buffers: [], bytesRead: 0 };
  t.mock.method(fs, 'readSync', function (...args) {
    const stat = fs.fstatSync(args[0], { bigint: true });
    const selected = stat.dev === identity.dev && stat.ino === identity.ino;
    if (selected) {
      observed.descriptor = args[0];
      observed.buffers.push(args[1].byteLength);
      if (before && !observed.changed) { observed.changed = true; mutation(); }
    }
    const count = original.apply(fs, args);
    if (selected) {
      observed.bytesRead += count;
      if (!before && !observed.changed && count > 0) { observed.changed = true; mutation(); }
    }
    return count;
  });
  return observed;
}

function assertClosed(observed) {
  assert.equal(observed.changed, true, 'the intended race was exercised');
  assert.notEqual(observed.descriptor, null);
  assert.throws(() => fs.fstatSync(observed.descriptor), code('EBADF'), 'the owned descriptor was closed');
}

test('UTF-8 decoding, JSON values and default root retain their parsing semantics', t => {
  const f = fixture(t);
  for (const value of [f.value, null, false, 42, 'example 😀', [1, null]]) {
    fs.writeFileSync(f.file, '\n' + JSON.stringify(value) + '\t');
    assert.deepEqual(readJsonFile(f.file), value);
    assert.deepEqual(readJsonFile(f.file, { root: f.root }), value);
  }
  fs.writeFileSync(f.file, Buffer.from([0x22, 0xff, 0x22]));
  assert.throws(() => readJsonFile(f.file), code('JSON_INVALID_UTF8'));
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift')), false);
});

test('custom maxBytes measures UTF-8 bytes and keeps an inclusive limit', t => {
  const f = fixture(t);
  const size = Buffer.byteLength(f.bytes);
  assert.ok(size > f.bytes.length);
  assert.deepEqual(readJsonFile(f.file, { maxBytes: size }), f.value);
  assert.deepEqual(readJsonFile(f.file, { maxBytes: size + 1 }), f.value);
  assert.throws(() => readJsonFile(f.file, { maxBytes: size + 0.5 }), code('JSON_FILE_INVALID'));
  assert.throws(() => readJsonFile(f.file, { maxBytes: size - 1 }), code('JSON_FILE_INVALID'));
  assert.throws(() => readJsonFile(f.file, { maxBytes: 0 }), code('JSON_FILE_INVALID'));
});

test('maxBytes requires a nonnegative safe integer before opening or reading', t => {
  const f = fixture(t);
  const originalOpen = fs.openSync, originalRead = fs.readSync;
  let opens = 0, reads = 0;
  t.mock.method(fs, 'openSync', function (...args) { opens += 1; return originalOpen.apply(fs, args); });
  t.mock.method(fs, 'readSync', function (...args) { reads += 1; return originalRead.apply(fs, args); });
  for (const maxBytes of [-1, 0.5, Buffer.byteLength(f.bytes) + 0.5, NaN, Infinity, -Infinity,
    Number.MAX_SAFE_INTEGER + 1, '1024', null]) {
    assert.throws(() => readJsonFile(f.file, { maxBytes }), code('JSON_FILE_INVALID'));
  }
  assert.equal(opens, 0);
  assert.equal(reads, 0);
});

test('the exact default 1 MiB boundary parses while oversize and directories fail before open', t => {
  const f = fixture(t);
  fs.writeFileSync(f.file, 'null' + ' '.repeat(1024 * 1024 - 4));
  assert.equal(readJsonFile(f.file), null);
  fs.appendFileSync(f.file, ' ');
  const directory = path.join(f.root, 'directory');
  fs.mkdirSync(directory);
  const original = fs.openSync;
  let opens = 0;
  t.mock.method(fs, 'openSync', function (...args) { opens += 1; return original.apply(fs, args); });
  assert.throws(() => readJsonFile(f.file), code('JSON_FILE_INVALID'));
  assert.throws(() => readJsonFile(directory), code('JSON_FILE_INVALID'));
  assert.equal(opens, 0);
});

test('explicit root, missing paths and junction or symlink refusals remain intact', t => {
  const f = fixture(t);
  const nested = path.join(f.root, 'nested');
  fs.mkdirSync(nested);
  assert.throws(() => readJsonFile(f.file, { root: nested }), code('PATH_OUTSIDE_ROOT'));
  assert.throws(() => readJsonFile(path.join(f.root, 'missing.json')), code('ENOENT'));
  fs.writeFileSync(path.join(nested, 'document.json'), f.bytes);
  const linked = path.join(f.root, 'linked');
  fs.symlinkSync(nested, linked, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => readJsonFile(path.join(linked, 'document.json'), { root: f.root }), code('SYMLINK_PATH_REFUSED'));
  assert.throws(() => readJsonFile(path.join(f.file, 'child.json'), { root: f.root }), code('PATH_NOT_DIRECTORY'));
});

test('short reads preserve multibyte text by decoding only the complete bounded buffer', t => {
  const f = fixture(t);
  const original = fs.readSync;
  let reads = 0;
  t.mock.method(fs, 'readSync', function (descriptor, buffer, offset, length, position) {
    reads += 1;
    return original.call(fs, descriptor, buffer, offset, Math.min(length, 3), position);
  });
  assert.deepEqual(readJsonFile(f.file), f.value);
  assert.ok(reads > 2);
});

test('a replacement between lstat and open is refused before reading and closed', t => {
  const f = fixture(t);
  const replacement = path.join(f.root, 'replacement.json');
  fs.writeFileSync(replacement, f.bytes);
  const originalOpen = fs.openSync, originalRead = fs.readSync;
  let descriptor, changed = false, reads = 0;
  t.mock.method(fs, 'openSync', function (file, ...args) {
    if (file === f.file && !changed) {
      changed = true;
      fs.renameSync(f.file, f.file + '.before');
      fs.renameSync(replacement, f.file);
      descriptor = originalOpen.call(fs, file, ...args);
      return descriptor;
    }
    return originalOpen.call(fs, file, ...args);
  });
  t.mock.method(fs, 'readSync', function (...args) { reads += 1; return originalRead.apply(fs, args); });
  assert.throws(() => readJsonFile(f.file), code('JSON_FILE_CHANGED'));
  assert.equal(changed, true);
  assert.equal(reads, 0);
  assert.throws(() => fs.fstatSync(descriptor), code('EBADF'));
});

test('growth at the first read cannot allocate or read beyond observed size plus one', t => {
  const f = fixture(t);
  const size = fs.statSync(f.file).size;
  const observed = mutateOnRead(t, f.file, () => fs.appendFileSync(f.file, ' '.repeat(1024 * 1024)), { before: true });
  assert.throws(() => readJsonFile(f.file), code('JSON_FILE_CHANGED'));
  assertClosed(observed);
  assert.ok(observed.buffers.length > 0);
  assert.ok(observed.buffers.every(bytes => bytes <= size + 1));
  assert.ok(observed.bytesRead <= size + 1);
});

test('truncation before the first read reports change instead of parsing partial JSON', t => {
  const f = fixture(t);
  const observed = mutateOnRead(t, f.file, () => fs.truncateSync(f.file, 1), { before: true });
  assert.throws(() => readJsonFile(f.file), code('JSON_FILE_CHANGED'));
  assertClosed(observed);
});

test('a same-size edit after the read cannot return the earlier JSON snapshot', t => {
  const f = fixture(t);
  const changedBytes = f.bytes.replace('"version":1', '"version":2');
  assert.equal(Buffer.byteLength(changedBytes), Buffer.byteLength(f.bytes));
  const observed = mutateOnRead(t, f.file, () => {
    fs.writeFileSync(f.file, changedBytes);
    fs.utimesSync(f.file, new Date('2000-01-01T00:00:00Z'), new Date('2000-01-01T00:00:00Z'));
  });
  assert.throws(() => readJsonFile(f.file), code('JSON_FILE_CHANGED'));
  assertClosed(observed);
});

test('a same-content pathname replacement after the read is rejected', t => {
  const f = fixture(t);
  const replacement = path.join(f.root, 'replacement.json');
  fs.writeFileSync(replacement, f.bytes);
  const observed = mutateOnRead(t, f.file, () => {
    fs.renameSync(f.file, f.file + '.before');
    fs.renameSync(replacement, f.file);
  });
  assert.throws(() => readJsonFile(f.file), code('JSON_FILE_CHANGED'));
  assertClosed(observed);
});

test('stable malformed JSON retains JSON_INVALID and closes its descriptor', t => {
  const f = fixture(t);
  const original = fs.openSync;
  let descriptor;
  t.mock.method(fs, 'openSync', function (file, ...args) {
    const fd = original.call(fs, file, ...args);
    if (file === f.file) descriptor = fd;
    return fd;
  });
  for (const bytes of ['', '{', '\uFEFF' + f.bytes, f.bytes + 'null']) {
    fs.writeFileSync(f.file, bytes);
    assert.throws(() => readJsonFile(f.file), code('JSON_INVALID'));
    assert.throws(() => fs.fstatSync(descriptor), code('EBADF'));
  }
});

test('a read error propagates unchanged and closes its descriptor', t => {
  const f = fixture(t);
  const original = fs.openSync;
  const failure = Object.assign(new Error('fixture read failure'), { code: 'EIO' });
  let descriptor;
  t.mock.method(fs, 'openSync', function (...args) { descriptor = original.apply(fs, args); return descriptor; });
  t.mock.method(fs, 'readSync', () => { throw failure; });
  assert.throws(() => readJsonFile(f.file), error => error === failure);
  assert.throws(() => fs.fstatSync(descriptor), code('EBADF'));
});

// Ordinary nonregular files are still refused. The cancelled hostile model's
// FIFO substitution between metadata and open is deliberately not reproduced.
test('POSIX JSON FIFOs are refused as nonregular input', { skip: process.platform === 'win32' }, t => {
  const f = fixture(t), fifo = path.join(f.root, 'fifo');
  const made = spawnSync('mkfifo', [fifo], { encoding: 'utf8', timeout: 3000, shell: false });
  assert.equal(made.status, 0, made.stderr || made.error?.message);
  assert.throws(() => readJsonFile(fifo, { root: f.root }), code('JSON_FILE_INVALID'));
});
