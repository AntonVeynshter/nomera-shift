import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createExecutionContext } from '../src/execution-context.mjs';
import { hashArtifact } from '../src/lifecycle-internal.mjs';

const ioError = (code, message) => Object.assign(new Error(message), { code });

function fixture(t, bytes = Buffer.alloc(3 * 65536 + 17, 0x6d)) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-hash-context-'));
  const ref = 'artifacts/result.bin', file = path.join(root, 'artifacts', 'result.bin');
  fs.mkdirSync(path.dirname(file));
  fs.writeFileSync(file, bytes);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let clock = 0;
  const operationContext = createExecutionContext({ deadlineMs: 100 }, { now: () => clock });
  return { root, ref, file, bytes, runtime: { operationContext },
    expire() { clock = 100; }, isExpired: () => clock === 100 };
}

// Wrap actual filesystem operations and restore them before assertions or cleanup.
async function observe(f, hooks = {}, action = () => hashArtifact(f.root, f.ref, f.runtime)) {
  const names = ['lstatSync', 'openSync', 'fstatSync', 'read', 'closeSync'];
  const originals = Object.fromEntries(names.map(name => [name, fs[name]]));
  const descriptors = new Map(), events = [];
  try {
    for (const method of names) fs[method] = (...input) => {
      const args = [...input];
      let call;
      if (method === 'read') {
        const callback = args[args.length - 1];
        args[args.length - 1] = (error, bytesRead, buffer) => {
          call.bytesRead = bytesRead;
          callback(error, bytesRead, buffer);
        };
      }
      call = { method, args, late: f.isExpired(),
        file: typeof args[0] === 'number' ? descriptors.get(args[0]) : args[0],
        original: (...replacement) => originals[method](...(replacement.length ? replacement : args)) };
      events.push(call);
      const value = hooks[method] ? hooks[method](call) : call.original();
      call.value = value;
      if (method === 'openSync') descriptors.set(value, call.file);
      return value;
    };
    try { return { value: await action(), error: undefined, events }; }
    catch (error) { return { value: undefined, error, events }; }
  } finally {
    for (const method of names) fs[method] = originals[method];
  }
}

const phase = (io, method) => io.events.filter(call => call.method === method);
function deadline(io) {
  assert.equal(io.error?.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(io.value, undefined);
}
function onlyCleanupLate(io) {
  assert.deepEqual(io.events.filter(call => call.late && call.method !== 'closeSync')
    .map(call => call.method), []);
}
function closedOnce(io) {
  const opened = phase(io, 'openSync').filter(call => typeof call.args[1] === 'number');
  assert.equal(opened.length, 1, 'one artifact descriptor was opened');
  const descriptor = opened[0].value;
  assert.equal(phase(io, 'closeSync').filter(call => call.args[0] === descriptor).length, 1,
    'exactly one close attempt for the artifact descriptor');
  assert.throws(() => fs.fstatSync(descriptor), error => error.code === 'EBADF');
}
function boundedReads(io, maximumBytes) {
  const reads = phase(io, 'read');
  assert.ok(reads.length > 0);
  assert.ok(reads.every(call => call.args[1].byteLength <= 65536 &&
    call.args[3] > 0 && call.args[3] <= 65536),
  'each asynchronous read uses a buffer of at most 64 KiB');
  assert.ok(reads.reduce((sum, call) => sum + (call.bytesRead ?? 0), 0) <= maximumBytes,
    'reading remains bounded by the observed file size plus one');
}

test('hashArtifact retains its two-argument async result for empty and multi-chunk files',
  { concurrency: false }, async t => {
    for (const bytes of [Buffer.alloc(0), Buffer.alloc(3 * 65536 + 17, 0x37)]) {
      const f = fixture(t, bytes);
      const io = await observe(f, {}, () => {
        const pending = hashArtifact(f.root, f.ref);
        assert.equal(typeof pending.then, 'function');
        return pending;
      });
      assert.equal(io.error, undefined);
      assert.deepEqual(io.value, { ref: f.ref,
        sha256: createHash('sha256').update(bytes).digest('hex'), bytes: bytes.length });
      boundedReads(io, bytes.length + 1);
      closedOnce(io);
    }
  });

test('hashArtifact rejects an expired supplied context before filesystem work',
  { concurrency: false }, async t => {
    const f = fixture(t);
    f.expire();
    const io = await observe(f);
    deadline(io);
    assert.deepEqual(io.events, []);
  });

test('hashArtifact passes its context through path observations without a fresh budget',
  { concurrency: false }, async t => {
    const f = fixture(t);
    const io = await observe(f, { lstatSync(call) {
      const value = call.original();
      f.expire();
      return value;
    } });
    deadline(io);
    assert.equal(phase(io, 'lstatSync').length, 1);
    assert.equal(phase(io, 'openSync').length, 0);
    onlyCleanupLate(io);
  });

test('hashArtifact closes its descriptor when opening exhausts the shared budget',
  { concurrency: false }, async t => {
    const f = fixture(t);
    const io = await observe(f, { openSync(call) {
      const descriptor = call.original();
      f.expire();
      return descriptor;
    } });
    deadline(io);
    assert.equal(phase(io, 'fstatSync').length, 0);
    assert.equal(phase(io, 'read').length, 0);
    closedOnce(io);
    onlyCleanupLate(io);
  });

test('hashArtifact checks the shared budget after an awaited read before another chunk',
  { concurrency: false }, async t => {
    const f = fixture(t);
    const io = await observe(f, { read(call) {
      const args = [...call.args], callback = args.pop();
      return call.original(...args, (error, bytesRead, buffer) => {
        if (!error) f.expire();
        callback(error, bytesRead, buffer);
      });
    } });
    deadline(io);
    assert.equal(phase(io, 'read').length, 1);
    boundedReads(io, 65536);
    closedOnce(io);
    onlyCleanupLate(io);
  });

test('hashArtifact retains the shared budget during final identity verification',
  { concurrency: false }, async t => {
    const f = fixture(t);
    let observations = 0;
    const io = await observe(f, { fstatSync(call) {
      const value = call.original();
      if (++observations === 2) f.expire();
      return value;
    } });
    deadline(io);
    assert.equal(observations, 2);
    closedOnce(io);
    onlyCleanupLate(io);
  });

test('hashArtifact does not report success when descriptor cleanup exhausts its budget',
  { concurrency: false }, async t => {
    const f = fixture(t);
    const io = await observe(f, { closeSync(call) {
      const value = call.original();
      f.expire();
      return value;
    } });
    deadline(io);
    closedOnce(io);
    onlyCleanupLate(io);
  });

test('hashArtifact rejects a file changed between its named observation and first read',
  { concurrency: false }, async t => {
    const f = fixture(t);
    const io = await observe(f, { openSync(call) {
      const descriptor = call.original();
      if (typeof call.args[1] === 'number') fs.appendFileSync(f.file, Buffer.from('changed'));
      return descriptor;
    } });
    assert.equal(io.error?.code, 'ARTIFACT_CHANGED');
    assert.equal(phase(io, 'read').length, 0);
    closedOnce(io);
  });

test('hashArtifact bounds a growing real file and retains changed-file refusal',
  { concurrency: false }, async t => {
    const f = fixture(t);
    let appended = false;
    const io = await observe(f, { read(call) {
      const args = [...call.args], callback = args.pop();
      return call.original(...args, (error, bytesRead, buffer) => {
        if (!error && bytesRead > 0 && !appended) {
          appended = true;
          fs.appendFileSync(f.file, Buffer.alloc(65536, 0x44));
        }
        callback(error, bytesRead, buffer);
      });
    } });
    assert.equal(appended, true);
    assert.equal(io.error?.code, 'ARTIFACT_CHANGED');
    boundedReads(io, f.bytes.length + 1);
    closedOnce(io);
  });

test('hashArtifact retains a primary observation failure when required close also fails',
  { concurrency: false }, async t => {
    const f = fixture(t);
    const primary = ioError('EIO', 'artifact observation failed');
    const secondary = ioError('EIO', 'artifact close failed');
    const io = await observe(f, {
      fstatSync(call) { call.original(); f.expire(); throw primary; },
      closeSync(call) { call.original(); throw secondary; },
    });
    assert.equal(io.error, primary);
    assert.equal(primary.cleanupErrors?.length, 1);
    assert.equal(primary.cleanupErrors[0].file, f.file);
    assert.equal(primary.cleanupErrors[0].message, secondary.message);
    closedOnce(io);
    onlyCleanupLate(io);
  });

test('hashArtifact attempts descriptor cleanup once when close itself reports failure',
  { concurrency: false }, async t => {
    const f = fixture(t);
    const failure = ioError('EIO', 'artifact close reported failure after closing');
    const io = await observe(f, { closeSync(call) {
      call.original();
      throw failure;
    } });
    assert.equal(io.error, failure);
    assert.equal(failure.cleanupErrors, undefined);
    closedOnce(io);
  });
