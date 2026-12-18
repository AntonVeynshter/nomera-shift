import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { hashConfinedArtifact } from '../src/artifacts.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const code = expected => error => error?.code === expected;
function fixture(t, bytes = Buffer.alloc(8192, 0x61)) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-confined-growth-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ref = 'input.bin', file = path.join(root, ref);
  fs.writeFileSync(file, bytes);
  const profile = { root, resolvedArtifactRoots: [{ declared: root, real: root }] };
  return { root, ref, file, bytes, profile };
}

function traceReads(t, read) {
  const original = fs.readSync;
  const observed = { descriptor: null, calls: 0, requests: [], buffers: [], counts: [], bytesRead: 0 };
  t.mock.method(fs, 'readSync', function (...args) {
    observed.descriptor = args[0]; observed.calls += 1;
    observed.requests.push(args[3]); observed.buffers.push(args[1].byteLength);
    const count = read ? read(original, args, observed) : original.apply(fs, args);
    observed.counts.push(count); observed.bytesRead += count;
    return count;
  });
  return observed;
}

function assertClosed(descriptor) {
  assert.equal(Number.isInteger(descriptor), true);
  assert.throws(() => fs.fstatSync(descriptor), code('EBADF'), 'the owned descriptor was closed');
}

function neverEofProducer(file) {
  return (original, args, observed) => {
    // Append at least the requested read length before every actual read, so
    // EOF never supplies termination. The fixture guard caps a regression's
    // disk use at four 1 MiB appends instead of letting an old reader run forever.
    if (observed.calls > 4) throw Object.assign(new Error('fixture read budget exhausted'), { code: 'FIXTURE_READ_BUDGET' });
    fs.appendFileSync(file, Buffer.alloc(args[3], 0x62));
    return original.apply(fs, args);
  };
}

test('a producer that keeps EOF out of reach is refused after the original size plus one', t => {
  const f = fixture(t);
  const observed = traceReads(t, neverEofProducer(f.file));
  assert.throws(() => hashConfinedArtifact(f.profile, f.ref), code('ARTIFACT_CHANGED'));
  assert.ok(observed.calls <= 4);
  assert.ok(observed.counts.every(count => count > 0), 'the reader ended without observing EOF');
  assert.equal(observed.bytesRead, f.bytes.length + 1);
  assert.ok(observed.buffers.every(size => size <= 1024 * 1024));
  assertClosed(observed.descriptor);
});

test('an initially empty file that keeps growing is refused after one probe byte', t => {
  const f = fixture(t, Buffer.alloc(0));
  const observed = traceReads(t, neverEofProducer(f.file));
  assert.throws(() => hashConfinedArtifact(f.profile, f.ref), code('ARTIFACT_CHANGED'));
  assert.equal(observed.calls, 1);
  assert.deepEqual(observed.requests, [1]);
  assert.deepEqual(observed.counts, [1]);
  assertClosed(observed.descriptor);
});

test('a stable multi-chunk artifact keeps the result shape and fixed-size read buffer', t => {
  const f = fixture(t, Buffer.alloc(2 * 1024 * 1024 + 37, 0x5a));
  const before = fs.statSync(f.file, { bigint: true });
  const observed = traceReads(t);
  const result = hashConfinedArtifact(f.profile, f.ref);
  assert.deepEqual(result, {
    ref: f.ref, realPath: f.file, sha256: sha(f.bytes), bytes: f.bytes.length,
    identity: Object.fromEntries(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].map(key => [key, String(before[key])])),
  });
  assert.equal(typeof result.bytes, 'number');
  assert.equal(typeof result.then, 'undefined');
  assert.equal(observed.bytesRead, f.bytes.length);
  assert.ok(observed.calls > 2);
  assert.ok(observed.buffers.every(size => size <= 1024 * 1024));
  assert.ok(observed.requests.every(size => size <= 1024 * 1024));
  assert.equal(observed.counts.at(-1), 0);
  assertClosed(observed.descriptor);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift')), false);
});

test('a stable empty file returns its empty digest and numeric zero byte count', t => {
  const f = fixture(t, Buffer.alloc(0));
  const observed = traceReads(t);
  const result = hashConfinedArtifact(f.profile, f.ref);
  assert.equal(result.sha256, sha(Buffer.alloc(0)));
  assert.equal(result.bytes, 0);
  assert.equal(result.identity.size, '0');
  assert.deepEqual(observed.requests, [1]);
  assert.deepEqual(observed.counts, [0]);
  assertClosed(observed.descriptor);
});

test('short reads are counted from actual bytes and preserve the complete digest', t => {
  const f = fixture(t, Buffer.from('small artifact split across several short reads'));
  const observed = traceReads(t, (original, args) => {
    const next = [...args]; next[3] = Math.min(next[3], 7);
    return original.apply(fs, next);
  });
  const result = hashConfinedArtifact(f.profile, f.ref);
  assert.equal(result.sha256, sha(f.bytes));
  assert.equal(result.bytes, f.bytes.length);
  assert.equal(observed.bytesRead, f.bytes.length);
  assert.ok(observed.calls > 2);
  assertClosed(observed.descriptor);
});

test('an early end of read cannot claim the unchanged file size as measured bytes', t => {
  const f = fixture(t);
  const observed = traceReads(t, (original, args, state) => {
    if (state.calls > 1) return 0;
    const next = [...args]; next[3] = 7;
    return original.apply(fs, next);
  });
  assert.throws(() => hashConfinedArtifact(f.profile, f.ref), code('ARTIFACT_CHANGED'));
  assert.equal(observed.bytesRead, 7);
  assert.equal(fs.statSync(f.file).size, f.bytes.length);
  assertClosed(observed.descriptor);
});

test('a partial-read error propagates unchanged and closes the descriptor', t => {
  const f = fixture(t);
  const failure = Object.assign(new Error('fixture partial read failure'), { code: 'EIO' });
  const observed = traceReads(t, (original, args, state) => {
    if (state.calls > 1) throw failure;
    const next = [...args]; next[3] = 7;
    return original.apply(fs, next);
  });
  assert.throws(() => hashConfinedArtifact(f.profile, f.ref), error => error === failure);
  assert.equal(observed.calls, 2);
  assert.equal(observed.bytesRead, 7);
  assertClosed(observed.descriptor);
});

test('a same-size edit between named metadata and open is refused before hashing', t => {
  const f = fixture(t);
  const originalOpen = fs.openSync;
  const observed = traceReads(t);
  let changed = false, descriptor;
  t.mock.method(fs, 'openSync', function (file, ...args) {
    if (file === f.file && !changed) {
      changed = true;
      fs.writeFileSync(f.file, Buffer.alloc(f.bytes.length, 0x63));
      fs.utimesSync(f.file, new Date('2000-01-01T00:00:00Z'), new Date('2000-01-01T00:00:00Z'));
      descriptor = originalOpen.call(fs, file, ...args);
      return descriptor;
    }
    return originalOpen.call(fs, file, ...args);
  });
  assert.throws(() => hashConfinedArtifact(f.profile, f.ref), code('ARTIFACT_CHANGED'));
  assert.equal(changed, true);
  assert.equal(observed.calls, 0);
  assertClosed(descriptor);
});

test('a pathname metadata change after final fd stat is caught by the final path check', t => {
  const f = fixture(t);
  const observed = traceReads(t);
  const original = fs.fstatSync;
  let changed = false;
  t.mock.method(fs, 'fstatSync', function (...args) {
    const stat = original.apply(fs, args);
    if (observed.calls > 0 && !changed) {
      changed = true;
      fs.utimesSync(f.file, new Date('2000-01-01T00:00:00Z'), new Date('2000-01-01T00:00:00Z'));
    }
    return stat;
  });
  assert.throws(() => hashConfinedArtifact(f.profile, f.ref), code('ARTIFACT_CHANGED'));
  assert.equal(changed, true);
  assert.equal(observed.bytesRead, f.bytes.length);
  assertClosed(observed.descriptor);
});
