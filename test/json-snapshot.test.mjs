import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto, { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { readJsonFile, readJsonSnapshot } from '../src/paths.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const fields = ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'];
function fixture(t, bytes = '{"ok":true}\n') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-snapshot-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'input.json');
  fs.writeFileSync(file, bytes);
  return { root, file, bytes: Buffer.from(bytes) };
}
function openedDescriptor(t, file) {
  const state = { descriptor: null, opened: 0, closed: 0 };
  const open = fs.openSync, close = fs.closeSync;
  t.mock.method(fs, 'openSync', function (name, ...args) {
    const fd = open.call(fs, name, ...args);
    if (name === file) { state.descriptor = fd; state.opened++; }
    return fd;
  });
  t.mock.method(fs, 'closeSync', function (fd) {
    if (fd === state.descriptor) state.closed++;
    return close.call(fs, fd);
  });
  return state;
}
function closed(state) {
  assert.equal(state.opened, 1);
  assert.equal(state.closed, 1);
  assert.throws(() => fs.fstatSync(state.descriptor), { code: 'EBADF' });
}

test('snapshot value, count, digest and identity describe the same original bytes', t => {
  const f = fixture(t, ' \r\n{ "text" : "Hello, world ☃ 😀", "n" : 7 }\n\t');
  const before = fs.lstatSync(f.file, { bigint: true }), state = openedDescriptor(t, f.file);
  const result = readJsonSnapshot(f.file, { root: f.root, maxBytes: f.bytes.length });
  assert.deepEqual(result.value, { text: 'Hello, world ☃ 😀', n: 7 });
  assert.equal(result.bytes, f.bytes.length);
  assert.equal(result.sha256, sha(f.bytes));
  assert.notEqual(result.sha256, sha(JSON.stringify(result.value)));
  assert.deepEqual(result.identity, Object.fromEntries(fields.map(key => [key, String(before[key])])));
  assert.deepEqual(Object.keys(result).sort(), ['bytes', 'identity', 'sha256', 'value']);
  closed(state);
});

test('snapshots preserve scalar, array, Unicode and empty-object values', t => {
  const f = fixture(t);
  for (const value of [null, true, false, -7.25, '❄😀', [1, null, 'x'], {}]) {
    const bytes = ' \n' + JSON.stringify(value) + '\t';
    fs.writeFileSync(f.file, bytes);
    const result = readJsonSnapshot(f.file, { root: f.root });
    assert.deepEqual(result.value, value);
    assert.equal(result.bytes, Buffer.byteLength(bytes));
    assert.equal(result.sha256, sha(bytes));
  }
});


test('value-only JSON reads do not construct a digest and close their descriptor', t => {
  const f = fixture(t, ' {"value":[0,false,null,"❄"]} \n'), state = openedDescriptor(t, f.file);
  const digest = t.mock.method(crypto, 'createHash', () => {
    throw Error('A value-only read must not construct a digest.');
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(readJsonFile(f.file, { root: f.root }), { value: [0, false, null, '❄'] });
    assert.equal(digest.mock.callCount(), 0);
    closed(state);
  } finally {
    digest.mock.restore();
    syncBuiltinESMExports();
  }
});

test('digest failure remains primary and its descriptor closes exactly once', t => {
  const f = fixture(t), state = openedDescriptor(t, f.file);
  const failure = Object.assign(Error('Digest finalization failed.'), { code: 'DIGEST_TEST_FAILURE' });
  const create = crypto.createHash, close = fs.closeSync;
  let finalizations = 0;
  const digest = t.mock.method(crypto, 'createHash', function (...args) {
    const hash = create.apply(crypto, args);
    t.mock.method(hash, 'digest', () => {
      finalizations++;
      assert.equal(fs.fstatSync(state.descriptor).isFile(), true);
      throw failure;
    });
    return hash;
  });
  t.mock.method(fs, 'closeSync', function (fd) {
    close.call(fs, fd);
    if (fd === state.descriptor) throw Object.assign(Error('Close acknowledgement failed.'), { code: 'EIO' });
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => readJsonSnapshot(f.file, { root: f.root }), error => {
      assert.equal(error, failure);
      assert.equal(error.cleanupErrors?.[0].code, 'EIO');
      return true;
    });
    assert.equal(digest.mock.callCount(), 1);
    assert.equal(finalizations, 1);
    closed(state);
  } finally {
    digest.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a replacement after the owned descriptor closes does not mix snapshot bytes', t => {
  const f = fixture(t, '{ "generation": "before" }\n'), before = fs.statSync(f.file, { bigint: true });
  const open = fs.openSync, close = fs.closeSync;
  let descriptor, replaced = false;
  t.mock.method(fs, 'openSync', function (name, ...args) {
    const fd = open.call(fs, name, ...args);
    if (name === f.file) descriptor = fd;
    return fd;
  });
  t.mock.method(fs, 'closeSync', function (fd) {
    close.call(fs, fd);
    if (fd === descriptor && !replaced) {
      replaced = true;
      fs.renameSync(f.file, f.file + '.before');
      fs.writeFileSync(f.file, '{"generation":"after"}');
    }
  });
  const result = readJsonSnapshot(f.file);
  assert.equal(replaced, true);
  assert.deepEqual(result.value, { generation: 'before' });
  assert.equal(result.sha256, sha(f.bytes));
  assert.equal(result.identity.ino, String(before.ino));
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)), { generation: 'after' });
});

test('invalid caps cause no open; zero reaches the ordinary empty-JSON refusal', t => {
  const f = fixture(t, ''), open = fs.openSync;
  let opens = 0;
  t.mock.method(fs, 'openSync', function (...args) { opens++; return open.apply(fs, args); });
  for (const maxBytes of [NaN, Infinity, -1, 0.5, '1024', null, true, 1n, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => readJsonSnapshot(f.file, { maxBytes }), { code: 'JSON_FILE_INVALID' });
  }
  assert.equal(opens, 0);
  assert.throws(() => readJsonSnapshot(f.file, { maxBytes: 0 }), { code: 'JSON_INVALID' });
  assert.equal(opens, 1);
});

test('malformed JSON remains the primary error when required close also fails', t => {
  const f = fixture(t, '{"unfinished":'), state = openedDescriptor(t, f.file);
  const close = fs.closeSync;
  t.mock.method(fs, 'closeSync', function (fd) {
    close.call(fs, fd);
    if (fd === state.descriptor) throw Object.assign(Error('close acknowledgement failed'), { code: 'EIO' });
  });
  assert.throws(() => readJsonSnapshot(f.file), error =>
    error.code === 'JSON_INVALID' && error.cleanupErrors?.[0].code === 'EIO');
  closed(state);
});

test('a standalone close failure refuses a complete read without another close', t => {
  const f = fixture(t), state = openedDescriptor(t, f.file), close = fs.closeSync;
  t.mock.method(fs, 'closeSync', function (fd) {
    close.call(fs, fd);
    if (fd === state.descriptor) throw Object.assign(Error('close failed'), { code: 'EIO' });
  });
  assert.throws(() => readJsonFile(f.file), { code: 'EIO' });
  closed(state);
});

test('one supplied budget stops further reads and still closes an adopted descriptor', t => {
  const f = fixture(t), state = openedDescriptor(t, f.file), read = fs.readSync;
  let remaining = 100;
  const operationContext = { remainingMs: () => remaining };
  t.mock.method(fs, 'readSync', function (...args) {
    const n = read.apply(fs, args);
    if (args[0] === state.descriptor) remaining = 0;
    return n;
  });
  assert.throws(() => readJsonSnapshot(f.file, { operationContext }), { code: 'RUN_DEADLINE_EXCEEDED' });
  closed(state);
});

test('expired input budget refuses metadata and content access', t => {
  const f = fixture(t);
  t.mock.method(fs, 'lstatSync', () => { throw Error('metadata was admitted'); });
  assert.throws(() => readJsonFile(f.file, { operationContext: { remainingMs: () => 0 } }),
    { code: 'RUN_DEADLINE_EXCEEDED' });
});