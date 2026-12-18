import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ShiftError } from '../src/errors.mjs';
import { hashArtifact } from '../src/lifecycle-internal.mjs';

const ioError = message => Object.assign(new Error(message), { code: 'EIO' });

function fixture(t, bytes = Buffer.from('lifecycle artifact close fixture\n')) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-artifact-close-'));
  const ref = 'result.txt', file = path.join(root, ref);
  fs.writeFileSync(file, bytes);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, ref, file, bytes };
}

// Keep the real file, stream and descriptor. Inject only an ordinary failure at
// the selected artifact's boundary; restore wrappers before assertions/cleanup.
async function observeArtifact(f, { statError, streamError, closeError, changeAfterRead = false } = {}) {
  const names = ['openSync', 'fstatSync', 'read', 'closeSync'];
  const originals = Object.fromEntries(names.map(name => [name, fs[name]]));
  let descriptor, closeAttempts = 0, streamReads = 0, changedAfterRead = false, value, error;
  fs.openSync = (file, ...args) => {
    const fd = originals.openSync(file, ...args);
    if (path.resolve(String(file)) === f.file) descriptor = fd;
    return fd;
  };
  fs.fstatSync = (fd, ...args) => {
    if (fd === descriptor && statError) throw statError;
    return originals.fstatSync(fd, ...args);
  };
  fs.read = (fd, ...args) => {
    if (fd === descriptor) {
      streamReads++;
      if (streamError) {
        queueMicrotask(() => args.at(-1)(streamError));
        return;
      }
    }
    if (fd === descriptor && changeAfterRead) {
      const callback = args.at(-1);
      args[args.length - 1] = (error, ...values) => {
        // Mutate after actual I/O for both stream and explicit chunk readers.
        if (!error && !changedAfterRead) {
          changedAfterRead = true;
          fs.appendFileSync(f.file, 'changed');
        }
        callback(error, ...values);
      };
    }
    return originals.read(fd, ...args);
  };
  fs.closeSync = fd => {
    if (fd !== descriptor) return originals.closeSync(fd);
    closeAttempts++;
    originals.closeSync(fd);
    if (closeError) throw closeError;
  };
  try { value = await hashArtifact(f.root, f.ref); }
  catch (thrown) { error = thrown; }
  finally { for (const name of names) fs[name] = originals[name]; }
  assert.notEqual(descriptor, undefined, 'the artifact descriptor was acquired');
  assert.equal(closeAttempts, 1, 'one close attempt for the owned descriptor');
  assert.throws(() => fs.fstatSync(descriptor), thrown => thrown.code === 'EBADF',
    'the fixture has no retained artifact descriptor');
  return { value, error, streamReads };
}

function secondary(f, error) {
  return { phase: 'close-artifact', file: f.file, code: error.code, message: error.message };
}

test('artifact hashing preserves normal and empty-file digests and closes once', { concurrency: false }, async t => {
  for (const bytes of [Buffer.from('normal artifact\n'), Buffer.alloc(0)]) {
    const f = fixture(t, bytes);
    const observed = await observeArtifact(f);
    assert.equal(observed.error, undefined);
    assert.deepEqual(observed.value, { ref: f.ref,
      sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length });
    assert.deepEqual(fs.readFileSync(f.file), bytes);
  }
});

test('artifact metadata failure keeps its exact identity when cleanup succeeds', { concurrency: false }, async t => {
  const f = fixture(t), primary = ioError('artifact metadata read failed');
  const observed = await observeArtifact(f, { statError: primary });
  assert.equal(observed.error, primary);
  assert.equal(observed.value, undefined);
  assert.equal(observed.streamReads, 0);
  assert.equal(primary.cleanupErrors, undefined);
});

test('artifact metadata failure remains primary when descriptor close also fails', { concurrency: false }, async t => {
  const f = fixture(t), primary = ioError('artifact metadata read failed');
  const closeError = ioError('artifact close failed');
  const previous = { phase: 'earlier-cleanup', code: 'EIO', message: 'prior detail' };
  primary.cleanupErrors = [previous];
  const observed = await observeArtifact(f, { statError: primary, closeError });
  assert.equal(observed.error, primary);
  assert.equal(observed.value, undefined);
  assert.equal(observed.streamReads, 0);
  assert.deepEqual(primary.cleanupErrors, [previous, secondary(f, closeError)]);
});

test('artifact stream failure remains the exact primary error after close failure', { concurrency: false }, async t => {
  const f = fixture(t), primary = ioError('artifact stream read failed');
  const closeError = ioError('artifact close failed');
  const observed = await observeArtifact(f, { streamError: primary, closeError });
  assert.equal(observed.error, primary);
  assert.equal(observed.value, undefined);
  assert.ok(observed.streamReads > 0, 'the real read stream reached its read boundary');
  assert.deepEqual(primary.cleanupErrors, [secondary(f, closeError)]);
});

test('artifact changed-during-read refusal survives a secondary close failure', { concurrency: false }, async t => {
  const f = fixture(t), closeError = ioError('artifact close failed');
  const observed = await observeArtifact(f, { changeAfterRead: true, closeError });
  assert.ok(observed.error instanceof ShiftError);
  assert.equal(observed.error.code, 'ARTIFACT_CHANGED');
  assert.equal(observed.value, undefined);
  assert.ok(fs.statSync(f.file).size > f.bytes.length, 'the owned artifact actually changed');
  assert.deepEqual(observed.error.cleanupErrors, [secondary(f, closeError)]);
});

test('a sole artifact close failure remains visible without a successful return', { concurrency: false }, async t => {
  const f = fixture(t), closeError = ioError('artifact close failed');
  const observed = await observeArtifact(f, { closeError });
  assert.equal(observed.error, closeError);
  assert.equal(observed.value, undefined);
  assert.ok(observed.streamReads > 0);
  assert.equal(closeError.cleanupErrors, undefined, 'no retry or replacement EBADF');
});
