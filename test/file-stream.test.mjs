import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { hashFileSnapshot } from '../src/paths.mjs';

function fixture(t, bytes = Buffer.from('raw\0bytes\n')) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-stream-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'input.bin');
  fs.writeFileSync(file, bytes);
  return { root, file, bytes };
}
test('streamed digest and byte count describe exact raw bytes with a 64 KiB buffer', t => {
  const f = fixture(t, Buffer.alloc(1024 * 1024 + 31, 0x93)), read = fs.readSync;
  const reads = [];
  t.mock.method(fs, 'readSync', function (fd, buffer, offset, length, position) {
    reads.push({ bufferBytes: buffer.byteLength, length });
    return read.call(fs, fd, buffer, offset, Math.min(length, 11731), position);
  });
  const result = hashFileSnapshot(f.file, { root: f.root, maxBytes: f.bytes.length });
  assert.equal(result.bytes, f.bytes.length);
  assert.equal(result.sha256, createHash('sha256').update(f.bytes).digest('hex'));
  assert(reads.length > 1 && reads.every(x => x.bufferBytes <= 65536 && x.length <= 65536));
  assert.equal(result.identity.size, String(f.bytes.length));
});
test('zero cap admits an empty file without a body read, while excess refuses before open', t => {
  const f = fixture(t, Buffer.alloc(0)), read = fs.readSync, open = fs.openSync;
  let reads = 0, opens = 0;
  t.mock.method(fs, 'readSync', function (...args) { reads++; return read.apply(fs, args); });
  t.mock.method(fs, 'openSync', function (...args) { opens++; return open.apply(fs, args); });
  assert.equal(hashFileSnapshot(f.file, { maxBytes: 0 }).sha256, createHash('sha256').digest('hex'));
  assert.equal(reads, 0);
  assert.equal(opens, 1);
  fs.writeFileSync(f.file, 'x');
  const before = opens;
  assert.throws(() => hashFileSnapshot(f.file, { maxBytes: 0 }), { code: 'FILE_SNAPSHOT_TOO_LARGE' });
  assert.equal(opens, before);
});
test('stream limits and nonregular input have ordinary typed refusals', t => {
  const f = fixture(t);
  for (const options of [{ maxBytes: -1 }, { maxBytes: 1.5 }, { maxBytes: 20, bufferBytes: 65537 },
    { maxBytes: 20, bufferBytes: 0 }, { maxBytes: 20, algorithm: 'md5' }]) {
    assert.throws(() => hashFileSnapshot(f.file, options), { code: 'FILE_SNAPSHOT_INVALID' });
  }
  assert.throws(() => hashFileSnapshot(f.root, { maxBytes: 0 }), { code: 'FILE_SNAPSHOT_INVALID' });
});
test('growth during observation yields a changed result and never a complete digest', t => {
  const f = fixture(t), read = fs.readSync, open = fs.openSync;
  let changed = false, descriptor, consumed = 0;
  t.mock.method(fs, 'openSync', function (...args) { descriptor = open.apply(fs, args); return descriptor; });
  t.mock.method(fs, 'readSync', function (...args) {
    const n = read.apply(fs, args); consumed += n;
    if (!changed) { changed = true; fs.appendFileSync(f.file, 'growth'); }
    return n;
  });
  assert.throws(() => hashFileSnapshot(f.file, { maxBytes: f.bytes.length }), { code: 'FILE_SNAPSHOT_CHANGED' });
  assert(consumed <= f.bytes.length);
  assert.throws(() => fs.fstatSync(descriptor), { code: 'EBADF' });
});
test('expiry stops further stream work and required close still occurs exactly once', t => {
  const f = fixture(t), read = fs.readSync, open = fs.openSync, close = fs.closeSync;
  let remaining = 100, descriptor, closes = 0, reads = 0;
  t.mock.method(fs, 'openSync', function (...args) { descriptor = open.apply(fs, args); return descriptor; });
  t.mock.method(fs, 'readSync', function (...args) { reads++; const n = read.apply(fs, args); remaining = 0; return n; });
  t.mock.method(fs, 'closeSync', function (fd) { closes++; return close.call(fs, fd); });
  assert.throws(() => hashFileSnapshot(f.file, { maxBytes: f.bytes.length, operationContext: { remainingMs: () => remaining } }),
    { code: 'RUN_DEADLINE_EXCEEDED' });
  assert.equal(reads, 1);
  assert.equal(closes, 1);
  assert.throws(() => fs.fstatSync(descriptor), { code: 'EBADF' });
});
test('an I/O failure remains primary when close also fails', t => {
  const f = fixture(t), primary = Object.assign(Error('read failed'), { code: 'EIO' }), close = fs.closeSync;
  let closes = 0;
  t.mock.method(fs, 'readSync', () => { throw primary; });
  t.mock.method(fs, 'closeSync', function (fd) { closes++; close.call(fs, fd); throw Object.assign(Error('close failed'), { code: 'EBADF' }); });
  assert.throws(() => hashFileSnapshot(f.file, { maxBytes: f.bytes.length }), error =>
    error === primary && error.cleanupErrors?.[0].code === 'EBADF');
  assert.equal(closes, 1);
});
