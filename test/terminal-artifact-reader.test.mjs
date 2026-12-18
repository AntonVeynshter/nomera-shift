import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { hashArtifact } from '../src/lifecycle-internal.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const code = expected => error => error?.code === expected;
function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-terminal-artifact-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ref = 'output.bin', file = path.join(root, ref);
  const bytes = Buffer.alloc(3 * 65536 + 37, 0x5a);
  fs.writeFileSync(file, bytes);
  return { root, ref, file, bytes };
}

function mutateOnStream(t, file, mutation, { afterData = false } = {}) {
  const originalOpen = fs.openSync, originalRead = fs.read;
  const observed = { changed: false, descriptor: null, bytesRead: 0 };
  t.mock.method(fs, 'openSync', function (candidate, ...args) {
    const descriptor = originalOpen.call(fs, candidate, ...args);
    if (candidate === file && observed.descriptor === null) observed.descriptor = descriptor;
    return descriptor;
  });
  // Observe the real asynchronous read boundary used by either a ReadStream
  // or the budget-aware descriptor loop; retain the same race and byte limit.
  t.mock.method(fs, 'read', function (descriptor, buffer, offset, length, position, callback) {
    if (descriptor !== observed.descriptor) {
      return originalRead.call(fs, descriptor, buffer, offset, length, position, callback);
    }
    if (!afterData && !observed.changed) { observed.changed = true; mutation(); }
    return originalRead.call(fs, descriptor, buffer, offset, length, position, (error, bytesRead, ...rest) => {
      if (!error) observed.bytesRead += bytesRead;
      if (afterData && !observed.changed && !error && bytesRead > 0) {
        observed.changed = true; mutation();
      }
      callback(error, bytesRead, ...rest);
    });
  });
  return observed;
}

function assertClosed(observed) {
  assert.equal(observed.changed, true, 'the intended race was exercised');
  assert.notEqual(observed.descriptor, null);
  assert.throws(() => fs.fstatSync(observed.descriptor), code('EBADF'), 'the owned descriptor was closed');
}

test('ordinary and empty outputs retain the async digest, byte count and exact result schema', async t => {
  const f = fixture(t);
  const original = fs.openSync;
  const descriptors = [];
  t.mock.method(fs, 'openSync', function (file, ...args) {
    const descriptor = original.call(fs, file, ...args);
    if (file === f.file) descriptors.push(descriptor);
    return descriptor;
  });
  for (const bytes of [f.bytes, Buffer.alloc(0)]) {
    fs.writeFileSync(f.file, bytes);
    const pending = hashArtifact(f.root, f.ref);
    assert.ok(pending instanceof Promise);
    assert.deepEqual(await pending, { ref: f.ref, sha256: sha(bytes), bytes: bytes.length });
    assert.throws(() => fs.fstatSync(descriptors.at(-1)), code('EBADF'));
  }
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift')), false);
});

test('a nonregular output is refused before opening it', async t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, 'directory'));
  const original = fs.openSync;
  let opens = 0;
  t.mock.method(fs, 'openSync', function (...args) { opens += 1; return original.apply(fs, args); });
  await assert.rejects(() => hashArtifact(f.root, 'directory'), code('ARTIFACT_INVALID'));
  assert.equal(opens, 0);
});

test('the existing safe-integer byte ceiling is applied before opening', async t => {
  const f = fixture(t);
  const originalStat = fs.lstatSync, originalOpen = fs.openSync;
  let opens = 0;
  t.mock.method(fs, 'lstatSync', function (file, ...args) {
    const stat = originalStat.call(fs, file, ...args);
    if (file === f.file) Object.defineProperty(stat, 'size', { value: BigInt(Number.MAX_SAFE_INTEGER) + 1n });
    return stat;
  });
  t.mock.method(fs, 'openSync', function (...args) { opens += 1; return originalOpen.apply(fs, args); });
  await assert.rejects(() => hashArtifact(f.root, f.ref), code('ARTIFACT_INVALID'));
  assert.equal(opens, 0);
});

test('a replacement between lstat and open is refused before streaming and closed', async t => {
  const f = fixture(t);
  const replacement = path.join(f.root, 'replacement.bin');
  fs.writeFileSync(replacement, f.bytes);
  const originalOpen = fs.openSync, originalRead = fs.read;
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
  t.mock.method(fs, 'read', function (...args) { reads += 1; return originalRead.apply(fs, args); });
  await assert.rejects(() => hashArtifact(f.root, f.ref), code('ARTIFACT_CHANGED'));
  assert.equal(changed, true);
  assert.equal(reads, 0);
  assert.throws(() => fs.fstatSync(descriptor), code('EBADF'));
});

test('growth before streaming cannot read beyond the original size plus one', async t => {
  const f = fixture(t);
  const observed = mutateOnStream(t, f.file, () => fs.appendFileSync(f.file, Buffer.alloc(1024 * 1024, 0x62)));
  await assert.rejects(() => hashArtifact(f.root, f.ref), code('ARTIFACT_CHANGED'));
  assertClosed(observed);
  assert.ok(observed.bytesRead <= f.bytes.length + 1);
});

test('an empty output becoming nonempty is measured at most one byte and refused', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.file, '');
  const observed = mutateOnStream(t, f.file, () => fs.appendFileSync(f.file, Buffer.alloc(1024 * 1024, 0x62)));
  await assert.rejects(() => hashArtifact(f.root, f.ref), code('ARTIFACT_CHANGED'));
  assertClosed(observed);
  assert.equal(observed.bytesRead, 1);
});

test('truncation before streaming cannot return a digest for only the remaining bytes', async t => {
  const f = fixture(t);
  const observed = mutateOnStream(t, f.file, () => fs.truncateSync(f.file, 1));
  await assert.rejects(() => hashArtifact(f.root, f.ref), code('ARTIFACT_CHANGED'));
  assertClosed(observed);
  assert.equal(observed.bytesRead, 1);
});

test('a same-size edit after the first chunk invalidates terminal artifact proof', async t => {
  const f = fixture(t);
  const observed = mutateOnStream(t, f.file, () => {
    fs.writeFileSync(f.file, Buffer.alloc(f.bytes.length, 0x61));
    fs.utimesSync(f.file, new Date('2000-01-01T00:00:00Z'), new Date('2000-01-01T00:00:00Z'));
  }, { afterData: true });
  await assert.rejects(() => hashArtifact(f.root, f.ref), code('ARTIFACT_CHANGED'));
  assertClosed(observed);
});

test('a same-content pathname replacement after the first chunk is refused', async t => {
  const f = fixture(t);
  const replacement = path.join(f.root, 'replacement.bin');
  fs.writeFileSync(replacement, f.bytes);
  const observed = mutateOnStream(t, f.file, () => {
    fs.renameSync(f.file, f.file + '.before');
    fs.renameSync(replacement, f.file);
  }, { afterData: true });
  await assert.rejects(() => hashArtifact(f.root, f.ref), code('ARTIFACT_CHANGED'));
  assertClosed(observed);
});

test('short asynchronous reads preserve the full digest and actual byte count', async t => {
  const f = fixture(t);
  const bytes = Buffer.from('small output with several asynchronous reads');
  fs.writeFileSync(f.file, bytes);
  const originalRead = fs.read;
  let reads = 0;
  t.mock.method(fs, 'read', function (descriptor, buffer, offset, length, position, callback) {
    reads += 1;
    return originalRead.call(fs, descriptor, buffer, offset, Math.min(length, 7), position, callback);
  });
  assert.deepEqual(await hashArtifact(f.root, f.ref), { ref: f.ref, sha256: sha(bytes), bytes: bytes.length });
  assert.ok(reads > 2);
});

test('a stream read error propagates unchanged and closes its descriptor', async t => {
  const f = fixture(t);
  const originalOpen = fs.openSync, originalRead = fs.read;
  const failure = Object.assign(new Error('fixture stream read failure'), { code: 'EIO' });
  let descriptor;
  t.mock.method(fs, 'openSync', function (file, ...args) {
    const opened = originalOpen.call(fs, file, ...args);
    if (file === f.file) descriptor = opened;
    return opened;
  });
  t.mock.method(fs, 'read', function (fd, buffer, offset, length, position, callback) {
    if (fd !== descriptor) return originalRead.call(fs, fd, buffer, offset, length, position, callback);
    queueMicrotask(() => callback(failure));
  });
  await assert.rejects(() => hashArtifact(f.root, f.ref), error => error === failure);
  assert.throws(() => fs.fstatSync(descriptor), code('EBADF'));
});

test('POSIX terminal output FIFOs and a FIFO substituted at open fail without waiting for a writer',
  { skip: process.platform === 'win32' }, t => {
    const f = fixture(t);
    const moduleUrl = new URL('../src/lifecycle-internal.mjs', import.meta.url).href;
    for (const race of [false, true]) {
      const fifo = path.join(f.root, 'fifo-' + race);
      const made = spawnSync('mkfifo', [fifo], { encoding: 'utf8', timeout: 3000, shell: false });
      assert.equal(made.status, 0, made.stderr || made.error?.message);
      const ref = race ? f.ref : path.basename(fifo);
      const script = [
        "import fs from 'node:fs'; import path from 'node:path';",
        'const { hashArtifact } = await import(' + JSON.stringify(moduleUrl) + ');',
        'const [root, ref, fifo, race] = process.argv.slice(1);',
        'const candidate = path.join(root, ref);',
        "if (race === 'true') { const original = fs.openSync; let changed = false;",
        'fs.openSync = function(file, ...args) { if (file === candidate && !changed) { changed = true;',
        "fs.renameSync(candidate, candidate + '.before'); fs.renameSync(fifo, candidate); }",
        'return original.call(fs, file, ...args); }; }',
        'try { await hashArtifact(root, ref); process.exitCode = 3; }',
        "catch (error) { process.stdout.write(error.code || 'NO_CODE');",
        "process.exitCode = error.code === (race === 'true' ? 'ARTIFACT_CHANGED' : 'ARTIFACT_INVALID') ? 0 : 4; }",
      ].join('\n');
      const checked = spawnSync(process.execPath, ['--input-type=module', '-e', script, f.root, ref, fifo, String(race)],
        { encoding: 'utf8', timeout: 3000, shell: false });
      assert.equal(checked.error, undefined, 'terminal artifact proof must not wait for a FIFO writer');
      assert.equal(checked.status, 0, checked.stderr);
      assert.equal(checked.stdout, race ? 'ARTIFACT_CHANGED' : 'ARTIFACT_INVALID');
    }
  });
