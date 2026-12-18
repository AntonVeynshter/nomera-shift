import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readJsonFile, readJsonSnapshot, hashFileSnapshot } from '../src/paths.mjs';

function fixture(t, value) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-read-result-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'input.json');
  const bytes = Buffer.from(JSON.stringify(value) + '\n');
  fs.writeFileSync(file, bytes);
  return { root, file, bytes };
}

function expireAfterClose(t, file, { closeFailure, readFailure } = {}) {
  const originalOpen = fs.openSync, originalClose = fs.closeSync, originalRead = fs.readSync;
  const state = { descriptor: null, opened: 0, closed: 0, reads: 0, remaining: 100 };
  t.mock.method(fs, 'openSync', function (name, ...args) {
    const fd = originalOpen.call(fs, name, ...args);
    if (name === file) { state.descriptor = fd; state.opened++; }
    return fd;
  });
  t.mock.method(fs, 'readSync', function (fd, ...args) {
    if (fd === state.descriptor) {
      assert.equal(state.closed, 0, 'completed content must not be read again');
      state.reads++;
      if (readFailure) throw readFailure;
    }
    return originalRead.call(fs, fd, ...args);
  });
  t.mock.method(fs, 'closeSync', function (fd) {
    originalClose.call(fs, fd);
    if (fd === state.descriptor) {
      state.closed++;
      if (closeFailure) throw closeFailure;
      state.remaining = 0;
    }
  });
  return { state, operationContext: { remainingMs: () => state.remaining } };
}

function completedFailure(invoke, state) {
  let failure;
  try { invoke(); } catch (error) { failure = error; }
  assert.equal(failure?.code, 'RUN_DEADLINE_EXCEEDED', 'the expired operation still refuses');
  assert.equal(state.opened, 1);
  assert.equal(state.closed, 1);
  assert.ok(state.reads > 0);
  assert.throws(() => fs.fstatSync(state.descriptor), { code: 'EBADF' });
  assert.equal(Object.hasOwn(failure, 'result'), true, 'the completed file phase remains available');
  return failure;
}

function failAfterClose(t, file, readFailure) {
  const closeFailure = Object.assign(new Error('Closing the observed file failed.'), { code: 'EIO' });
  const observed = expireAfterClose(t, file, { closeFailure, readFailure });
  return { ...observed, closeFailure };
}

function completedCloseFailure(invoke, observed) {
  let failure;
  try { invoke(); } catch (error) { failure = error; }
  assert.equal(failure, observed.closeFailure, 'the original close failure remains the error');
  assert.equal(observed.state.opened, 1);
  assert.equal(observed.state.closed, 1, 'cleanup must not retry the descriptor close');
  assert.ok(observed.state.reads > 0);
  assert.throws(() => fs.fstatSync(observed.state.descriptor), { code: 'EBADF' });
  assert.equal(Object.hasOwn(failure, 'result'), true, 'the completed file phase remains available');
  return failure;
}

for (const value of [0, false, null, '']) {
  test('late value-only JSON read retains ' + JSON.stringify(value), t => {
    const f = fixture(t, value);
    const { state, operationContext } = expireAfterClose(t, f.file);
    const failure = completedFailure(() => readJsonFile(f.file, { operationContext }), state);
    assert.deepEqual(failure.result, value);
  });
}

test('late JSON snapshot retains the same value, bytes, digest and identity', t => {
  const f = fixture(t, { text: 'Hello, world 😀', generation: 1 });
  const expected = readJsonSnapshot(f.file);
  const { state, operationContext } = expireAfterClose(t, f.file);
  const failure = completedFailure(() => readJsonSnapshot(f.file, { operationContext }), state);
  assert.deepEqual(failure.result, expected);
  assert.equal(failure.result.bytes, f.bytes.length);
  assert.equal(failure.result.sha256, createHash('sha256').update(f.bytes).digest('hex'));
});

test('late bounded file digest retains its completed observation', t => {
  const f = fixture(t, { completed: true });
  const expected = hashFileSnapshot(f.file, { maxBytes: f.bytes.length });
  const { state, operationContext } = expireAfterClose(t, f.file);
  const failure = completedFailure(() => hashFileSnapshot(f.file,
    { maxBytes: f.bytes.length, operationContext }), state);
  assert.deepEqual(failure.result, expected);
});

for (const value of [0, false, null, '']) {
  test('close failure preserves completed JSON value ' + JSON.stringify(value), t => {
    const f = fixture(t, value);
    const observed = failAfterClose(t, f.file);
    const failure = completedCloseFailure(() => readJsonFile(f.file,
      { operationContext: observed.operationContext }), observed);
    assert.deepEqual(failure.result, value);
  });
}

test('close failure preserves completed JSON snapshot bytes, digest and identity', t => {
  const f = fixture(t, { text: 'Hello, world 😀', generation: 1 });
  const expected = readJsonSnapshot(f.file);
  const observed = failAfterClose(t, f.file);
  const failure = completedCloseFailure(() => readJsonSnapshot(f.file,
    { operationContext: observed.operationContext }), observed);
  assert.deepEqual(failure.result, expected);
  assert.equal(failure.result.bytes, f.bytes.length);
  assert.equal(failure.result.sha256, createHash('sha256').update(f.bytes).digest('hex'));
});

test('close failure preserves the completed bounded file digest', t => {
  const f = fixture(t, { completed: true });
  const expected = hashFileSnapshot(f.file, { maxBytes: f.bytes.length });
  const observed = failAfterClose(t, f.file);
  const failure = completedCloseFailure(() => hashFileSnapshot(f.file,
    { maxBytes: f.bytes.length, operationContext: observed.operationContext }), observed);
  assert.deepEqual(failure.result, expected);
});

test('read failure stays primary when descriptor cleanup also fails', t => {
  const f = fixture(t, { completed: false });
  const readFailure = Object.assign(new Error('The file could not be read.'), { code: 'EIO' });
  const observed = failAfterClose(t, f.file, readFailure);
  let failure;
  try { readJsonSnapshot(f.file, { operationContext: observed.operationContext }); }
  catch (error) { failure = error; }
  assert.equal(failure, readFailure);
  assert.equal(Object.hasOwn(failure, 'result'), false, 'a failed read has no completed result');
  assert.deepEqual(failure.cleanupErrors, [{
    phase: 'close', file: f.file, code: 'EIO', message: observed.closeFailure.message,
  }]);
  assert.equal(observed.state.opened, 1);
  assert.equal(observed.state.closed, 1);
  assert.throws(() => fs.fstatSync(observed.state.descriptor), { code: 'EBADF' });
});

test('expiry during a read closes once without inventing a completed result', t => {
  const f = fixture(t, { completed: false });
  const { state, operationContext } = expireAfterClose(t, f.file);
  const read = fs.readSync;
  t.mock.method(fs, 'readSync', function (fd, ...args) {
    const count = read.call(fs, fd, ...args);
    if (fd === state.descriptor) state.remaining = 0;
    return count;
  });
  let failure;
  try { readJsonSnapshot(f.file, { operationContext }); } catch (error) { failure = error; }
  assert.equal(failure?.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(Object.hasOwn(failure, 'result'), false);
  assert.equal(state.reads, 1);
  assert.equal(state.opened, 1);
  assert.equal(state.closed, 1);
  assert.throws(() => fs.fstatSync(state.descriptor), { code: 'EBADF' });
});
