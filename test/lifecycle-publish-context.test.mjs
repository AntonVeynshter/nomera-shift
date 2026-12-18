import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { ShiftError } from '../src/errors.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { publishOnce } from '../src/lifecycle-internal.mjs';

const record = { kind: 'publisher-context-fixture', revision: 1 };
const digest = createHash('sha256').update(JSON.stringify(record)).digest('hex');
const expected = Buffer.from(JSON.stringify({ ...record, recordDigest: digest }, null, 2) + '\n');
const ioError = (code, message) => Object.assign(new Error(message), { code });

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-publish-context-'));
  const directory = path.join(root, 'records');
  fs.mkdirSync(directory);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let now = 0;
  const operationContext = createExecutionContext({ deadlineMs: 100 }, { now: () => now });
  return { root, directory, runtime: { operationContext },
    expire() { now = 100; }, isExpired: () => now === 100 };
}

// Only the fixed synchronous publisher phases are wrapped. Every wrapper is
// restored before assertions and fixture cleanup, including after a thrown error.
function observe(f, hooks, action) {
  const names = ['lstatSync', 'openSync', 'writeFileSync', 'fsyncSync',
    'closeSync', 'linkSync', 'unlinkSync'];
  const originals = Object.fromEntries(names.map(name => [name, fs[name]]));
  const descriptors = new Map(), events = [];
  try {
    for (const method of names) fs[method] = (...args) => {
      const file = typeof args[0] === 'number' ? descriptors.get(args[0]) : args[0];
      const call = { method, args, file, late: f.isExpired(),
        original: (...replacement) => originals[method](...(replacement.length ? replacement : args)) };
      events.push(call);
      const value = hooks[method] ? hooks[method](call) : call.original();
      if (method === 'openSync') descriptors.set(value, file);
      return value;
    };
    try { return { value: action(), error: undefined, events }; }
    catch (error) { return { value: undefined, error, events }; }
  } finally {
    for (const name of names) fs[name] = originals[name];
  }
}

function deadline(error) {
  assert.ok(error instanceof ShiftError);
  assert.equal(error.code, 'RUN_DEADLINE_EXCEEDED');
}
function phase(io, method) { return io.events.filter(call => call.method === method); }
function temporary(io) {
  const opened = phase(io, 'openSync').find(call => call.args[1] === 'wx');
  assert.ok(opened, 'one owned temporary file was opened');
  return opened.file;
}
function onlyCleanupLate(io) {
  assert.deepEqual(io.events.filter(call => call.late &&
    !['closeSync', 'unlinkSync'].includes(call.method)).map(call => call.method), []);
}
function closedOnce(io, file) {
  const closes = phase(io, 'closeSync').filter(call => call.file === file);
  assert.equal(closes.length, 1, 'exactly one close attempt for the owned descriptor');
  assert.throws(() => fs.fstatSync(closes[0].args[0]), error => error.code === 'EBADF');
}
function outcome(error, target, published, attempted, effect) {
  assert.equal(error.details.file, target);
  assert.equal(error.details.published, published);
  assert.equal(error.details.publicationAttempted, attempted);
  assert.equal(error.details.effect, effect);
}

test('publishOnce refuses an expired supplied context before filesystem work', { concurrency: false }, t => {
  const f = fixture(t);
  f.expire();
  const io = observe(f, {}, () => publishOnce(f.directory, 'entry.json', record, f.runtime));
  deadline(io.error);
  assert.deepEqual(io.events, []);
  assert.deepEqual(fs.readdirSync(f.directory), []);
});

test('publishOnce closes once and refuses the link when temporary close exhausts the budget', { concurrency: false }, t => {
  const f = fixture(t), target = path.join(f.directory, 'close.json');
  const io = observe(f, { closeSync(call) {
    const value = call.original();
    f.expire();
    return value;
  } }, () => publishOnce(f.directory, 'close.json', record, f.runtime));
  deadline(io.error);
  outcome(io.error, target, false, false, 'absent');
  closedOnce(io, temporary(io));
  assert.equal(phase(io, 'linkSync').length, 0);
  onlyCleanupLate(io);
  assert.deepEqual(fs.readdirSync(f.directory), []);
});

test('publishOnce retains a successful link when its return exhausts the budget', { concurrency: false }, t => {
  const f = fixture(t), target = path.join(f.directory, 'published.json');
  const io = observe(f, { linkSync(call) {
    const value = call.original();
    f.expire();
    return value;
  } }, () => publishOnce(f.directory, 'published.json', record, f.runtime));
  deadline(io.error);
  outcome(io.error, target, true, true, 'published');
  closedOnce(io, temporary(io));
  assert.equal(phase(io, 'linkSync').length, 1);
  assert.equal(phase(io, 'openSync').filter(call => call.file === f.directory).length, 0);
  onlyCleanupLate(io);
  assert.deepEqual(fs.readFileSync(target), expected);
  assert.deepEqual(fs.readdirSync(f.directory), ['published.json']);
});

test('publishOnce reports an uncertain link without erasing the possibly published target', { concurrency: false }, t => {
  const f = fixture(t), target = path.join(f.directory, 'unknown.json');
  const primary = ioError('EIO', 'link returned an uncertain result');
  const io = observe(f, { linkSync(call) {
    call.original();
    throw primary;
  } }, () => publishOnce(f.directory, 'unknown.json', record, f.runtime));
  assert.equal(io.error, primary);
  outcome(primary, target, false, true, 'unknown');
  closedOnce(io, temporary(io));
  assert.equal(phase(io, 'linkSync').length, 1);
  assert.deepEqual(fs.readFileSync(target), expected);
  assert.deepEqual(fs.readdirSync(f.directory), ['unknown.json']);
});

test('publishOnce preserves a known collision with both remaining and exhausted budgets', { concurrency: false }, t => {
  for (const exhaust of [false, true]) {
    const f = fixture(t), target = path.join(f.directory, 'collision.json');
    const winner = Buffer.from('{"winner":"pre-existing"}\n');
    fs.writeFileSync(target, winner, { flag: 'wx' });
    const io = observe(f, { linkSync(call) {
      try { return call.original(); }
      catch (error) {
        assert.equal(error.code, 'EEXIST', 'the fixture must produce a real hard-link collision');
        if (exhaust) f.expire();
        throw error;
      }
    } }, () => publishOnce(f.directory, 'collision.json', record, f.runtime));
    if (exhaust) {
      deadline(io.error);
      outcome(io.error, target, false, true, 'absent');
    } else {
      assert.equal(io.error, undefined);
      assert.equal(io.value, false);
    }
    closedOnce(io, temporary(io));
    assert.equal(phase(io, 'linkSync').length, 1);
    onlyCleanupLate(io);
    assert.deepEqual(fs.readFileSync(target), winner);
    assert.deepEqual(fs.readdirSync(f.directory), ['collision.json']);
  }
});

test('publishOnce keeps the primary write failure while recording late cleanup failures', { concurrency: false }, t => {
  const f = fixture(t), target = path.join(f.directory, 'cleanup.json');
  const primary = ioError('ENOSPC', 'write reported a failure');
  const closeError = ioError('EIO', 'close reported a failure');
  const unlinkError = ioError('EPERM', 'unlink reported a failure');
  const io = observe(f, {
    writeFileSync(call) { call.original(); f.expire(); throw primary; },
    closeSync(call) { call.original(); throw closeError; },
    unlinkSync(call) { call.original(); throw unlinkError; },
  }, () => publishOnce(f.directory, 'cleanup.json', record, f.runtime));
  assert.equal(io.error, primary);
  outcome(primary, target, false, false, 'absent');
  const temp = temporary(io);
  closedOnce(io, temp);
  assert.deepEqual(primary.cleanupErrors, [
    { phase: 'close-temporary', file: temp, code: closeError.code, message: closeError.message },
    { phase: 'unlink-temporary', file: temp, code: unlinkError.code, message: unlinkError.message },
  ]);
  assert.equal(phase(io, 'linkSync').length, 0);
  onlyCleanupLate(io);
  assert.deepEqual(fs.readdirSync(f.directory), []);
});

test('publishOnce relinquishes temporary descriptor ownership before a failed close', { concurrency: false }, t => {
  const f = fixture(t), target = path.join(f.directory, 'close-failure.json');
  const primary = ioError('EIO', 'close completed but reported failure');
  const io = observe(f, { closeSync(call) {
    call.original();
    throw primary;
  } }, () => publishOnce(f.directory, 'close-failure.json', record, f.runtime));
  assert.equal(io.error, primary);
  outcome(primary, target, false, false, 'absent');
  closedOnce(io, temporary(io));
  assert.equal(primary.cleanupErrors, undefined, 'there must be no second close or replacement EBADF');
  assert.equal(phase(io, 'linkSync').length, 0);
  assert.deepEqual(fs.readdirSync(f.directory), []);
});

test('publishOnce keeps directory sync primary and close secondary after a successful link', { concurrency: false }, t => {
  const f = fixture(t), target = path.join(f.directory, 'directory-sync.json');
  const sentinel = path.join(f.root, 'directory-fd-sentinel');
  const sentinelBytes = Buffer.from('owned portable directory-sync phase fixture\n');
  fs.writeFileSync(sentinel, sentinelBytes, { flag: 'wx' });
  const primary = ioError('EIO', 'directory sync reported failure');
  const secondary = ioError('EIO', 'directory close reported failure');
  const io = observe(f, {
    // Windows can refuse directory opens. This one helper-branch control uses an
    // owned real file descriptor for that phase; it is not a directory-durability test.
    openSync(call) {
      return call.file === f.directory && call.args[1] === 'r'
        ? call.original(sentinel, 'r') : call.original();
    },
    fsyncSync(call) {
      if (call.file === f.directory) throw primary;
      return call.original();
    },
    closeSync(call) {
      const value = call.original();
      if (call.file === f.directory) throw secondary;
      return value;
    },
  }, () => publishOnce(f.directory, 'directory-sync.json', record, f.runtime));
  assert.equal(io.error, primary);
  outcome(primary, target, true, true, 'published');
  closedOnce(io, temporary(io));
  closedOnce(io, f.directory);
  assert.deepEqual(primary.cleanupErrors, [
    { phase: 'close-directory', file: f.directory, code: secondary.code, message: secondary.message },
  ]);
  assert.equal(phase(io, 'linkSync').length, 1);
  assert.deepEqual(fs.readFileSync(target), expected);
  assert.deepEqual(fs.readFileSync(sentinel), sentinelBytes);
  assert.deepEqual(fs.readdirSync(f.directory), ['directory-sync.json']);
});
