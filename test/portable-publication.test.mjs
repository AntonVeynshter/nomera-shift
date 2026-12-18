import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { writeJsonFile, writeImmutableJson } from '../src/paths.mjs';

const moduleUrl = new URL('../src/paths.mjs', import.meta.url).href;
function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-publish-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, file: path.join(root, 'record.json') };
}
const ioError = (code, message = code) => Object.assign(new Error(message), { code });

test('replaceable publication writes a complete same-directory temporary file before rename', t => {
  const f = fixture(t), old = '{"old":true}\n', value = { text: 'Hello, world 😀', list: [1, true] };
  fs.writeFileSync(f.file, old);
  const open = fs.openSync, write = fs.writeSync, rename = fs.renameSync;
  const temporaries = new Set();
  let writes = 0, renamed = false;
  t.mock.method(fs, 'openSync', function (file, ...args) {
    const fd = open.call(fs, file, ...args);
    if (String(file).endsWith('.tmp')) temporaries.add(fd);
    return fd;
  });
  t.mock.method(fs, 'writeSync', function (fd, buffer, offset, length, ...rest) {
    if (temporaries.has(fd)) { writes++; length = Math.min(length, 7); }
    return write.call(fs, fd, buffer, offset, length, ...rest);
  });
  t.mock.method(fs, 'renameSync', function (temporary, final) {
    assert.equal(path.dirname(temporary), f.root);
    assert.equal(fs.readFileSync(final, 'utf8'), old);
    assert.equal(fs.readFileSync(temporary, 'utf8'), JSON.stringify(value, null, 2) + '\n');
    renamed = true;
    return rename.call(fs, temporary, final);
  });
  const result = writeJsonFile(f.file, value);
  assert.equal(result.published, true);
  assert.equal(renamed, true);
  assert(writes > 1);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)), value);
  assert.deepEqual(fs.readdirSync(f.root), ['record.json']);
});

test('strict JSON publication rejects invalid data before any reservation or temporary file', t => {
  const f = fixture(t), open = fs.openSync;
  let opens = 0;
  t.mock.method(fs, 'openSync', function (...args) { opens++; return open.apply(fs, args); });
  assert.throws(() => writeJsonFile(f.file, { n: Infinity }, { immutable: true }), { code: 'CANONICAL_JSON_INVALID' });
  assert.equal(opens, 0);
  assert.deepEqual(fs.readdirSync(f.root), []);
});

test('legacy immutable serialization runs once and an explicit cap includes UTF-8 and final LF', t => {
  const f = fixture(t), expected = Buffer.from(JSON.stringify({ keep: '❄', list: [null, null] }, null, 2) + '\n');
  let calls = 0;
  const value = { toJSON() { calls++; return { keep: '❄', omit: undefined, list: [undefined, Infinity] }; } };
  const published = writeImmutableJson(f.root, value, { id: 'exact', maxBytes: expected.length });
  assert.equal(calls, 1);
  assert.deepEqual(fs.readFileSync(published.file), expected);
  assert.throws(() => writeImmutableJson(f.root, value, { id: 'short', maxBytes: expected.length - 1 }),
    { code: 'JSON_FILE_INVALID' });
  assert.equal(calls, 2, 'each attempted primary value is serialized exactly once');
  assert.deepEqual(fs.readdirSync(f.root), ['exact.json']);
});

test('legacy serialization failures preserve their identity without creating owned files', t => {
  const f = fixture(t), open = fs.openSync, sentinel = Error('own toJSON failure');
  let opens = 0;
  t.mock.method(fs, 'openSync', function (...args) { opens++; return open.apply(fs, args); });
  assert.throws(() => writeImmutableJson(f.root, { toJSON() { throw sentinel; } }), error => error === sentinel);
  assert.throws(() => writeImmutableJson(f.root, 1n), TypeError);
  const cycle = {}; cycle.self = cycle;
  assert.throws(() => writeImmutableJson(f.root, cycle), TypeError);
  assert.equal(opens, 0);
  assert.deepEqual(fs.readdirSync(f.root), []);
});

test('disk-full preserves the previous final and primary error while cleaning owned files', t => {
  const f = fixture(t), old = '{"old":true}', failure = ioError('ENOSPC');
  fs.writeFileSync(f.file, old);
  t.mock.method(fs, 'writeSync', () => { throw failure; });
  assert.throws(() => writeJsonFile(f.file, { next: true }), error => error === failure && error.details.effect === 'absent');
  assert.equal(fs.readFileSync(f.file, 'utf8'), old);
  assert.deepEqual(fs.readdirSync(f.root), ['record.json']);
});

test('rename refusal preserves the previous final and records the attempted boundary', t => {
  const f = fixture(t), old = '{"old":true}', failure = ioError('EACCES');
  fs.writeFileSync(f.file, old);
  t.mock.method(fs, 'renameSync', () => { throw failure; });
  assert.throws(() => writeJsonFile(f.file, { next: true }), error =>
    error === failure && error.details.publicationAttempted === true && error.details.published === false);
  assert.equal(fs.readFileSync(f.file, 'utf8'), old);
  assert.deepEqual(fs.readdirSync(f.root), ['record.json']);
});

test('a secondary close failure cannot hide a write error or cause a second close', t => {
  const f = fixture(t), primary = ioError('ENOSPC'), open = fs.openSync, close = fs.closeSync;
  let descriptor, closes = 0;
  t.mock.method(fs, 'openSync', function (...args) { descriptor = open.apply(fs, args); return descriptor; });
  t.mock.method(fs, 'writeSync', () => { throw primary; });
  t.mock.method(fs, 'closeSync', function (fd) { closes++; close.call(fs, fd); throw ioError('EIO'); });
  assert.throws(() => writeJsonFile(f.file, {}), error => error === primary && error.cleanupErrors?.[0].code === 'EIO');
  assert.equal(closes, 1);
  assert.throws(() => fs.fstatSync(descriptor), { code: 'EBADF' });
  assert.deepEqual(fs.readdirSync(f.root), []);
});

test('a standalone temporary-file close failure prevents publication', t => {
  const f = fixture(t), close = fs.closeSync;
  let closes = 0, renames = 0;
  t.mock.method(fs, 'closeSync', function (fd) { closes++; close.call(fs, fd); throw ioError('EIO'); });
  t.mock.method(fs, 'renameSync', () => { renames++; });
  assert.throws(() => writeJsonFile(f.file, {}), { code: 'EIO' });
  assert.equal(closes, 1);
  assert.equal(renames, 0);
  assert.deepEqual(fs.readdirSync(f.root), []);
});

test('immutable publication conflicts without replacing an existing final', t => {
  const f = fixture(t), first = writeImmutableJson(f.root, { winner: 1 }, { id: 'one' });
  const before = fs.readFileSync(first.file);
  assert.deepEqual(first, { id: 'one', file: path.join(f.root, 'one.json') });
  assert.throws(() => writeImmutableJson(f.root, { winner: 2 }, { id: 'one' }), { code: 'EEXIST' });
  assert(fs.readFileSync(first.file).equals(before));
  assert.deepEqual(fs.readdirSync(f.root), ['one.json']);
});

test('failed reservation acquisition reports only confirmed collisions as EEXIST', async t => {
  for (const code of ['EACCES', 'EPERM']) {
    for (const existing of ['final', 'reservation', 'absent']) await t.test(code + ': ' + existing, child => {
      const f = fixture(child), reservation = f.file + '.lock', failure = ioError(code, 'own acquisition refusal');
      const previous = Buffer.from('existing cooperating owner\n');
      const existingFile = existing === 'final' ? f.file : reservation;
      if (existing !== 'absent') fs.writeFileSync(existingFile, previous);
      const open = fs.openSync;
      let acquisitions = 0;
      child.mock.method(fs, 'openSync', function (file, flags, ...rest) {
        if (file === reservation && flags === 'wx') { acquisitions++; throw failure; }
        return open.call(fs, file, flags, ...rest);
      });
      assert.throws(() => writeImmutableJson(f.root, { next: true }, { id: 'record' }), error =>
        existing === 'absent' ? error === failure :
          error.code === 'EEXIST' && error.details.originalCode === code && error.details.conflictPath === existingFile);
      assert.equal(acquisitions, 1, 'An acquisition failure is never retried');
      if (existing !== 'absent') assert.deepEqual(fs.readFileSync(existingFile), previous);
      assert.deepEqual(fs.readdirSync(f.root), existing === 'absent' ? [] : [path.basename(existingFile)]);
    });
  }
});

test('an inconclusive collision probe preserves the original acquisition failure', async t => {
  for (const mode of ['unreadable', 'expired']) await t.test(mode, child => {
    const f = fixture(child), reservation = f.file + '.lock', failure = ioError('EPERM', 'own acquisition refusal');
    const previous = Buffer.from('existing immutable owner\n');
    fs.writeFileSync(f.file, previous);
    const open = fs.openSync, stat = fs.lstatSync;
    let denied = false, remaining = 100, probes = 0;
    child.mock.method(fs, 'openSync', function (file, flags, ...rest) {
      if (file === reservation && flags === 'wx') {
        denied = true;
        if (mode === 'expired') remaining = 0;
        throw failure;
      }
      return open.call(fs, file, flags, ...rest);
    });
    child.mock.method(fs, 'lstatSync', function (file, ...rest) {
      if (denied && (file === f.file || file === reservation)) { probes++; throw ioError('EACCES'); }
      return stat.call(fs, file, ...rest);
    });
    assert.throws(() => writeImmutableJson(f.root, {}, { id: 'record',
      operationContext: { remainingMs: () => remaining } }), error => error === failure);
    assert.equal(probes, mode === 'expired' ? 0 : 2);
    assert.deepEqual(fs.readFileSync(f.file), previous);
    assert.deepEqual(fs.readdirSync(f.root), ['record.json']);
  });
});

test('permission failure after reservation ownership remains the primary failure', async t => {
  for (const code of ['EACCES', 'EPERM']) await t.test(code, child => {
    const f = fixture(child), failure = ioError(code, 'own reservation write failure');
    const open = fs.openSync, close = fs.closeSync;
    let descriptor, opens = 0, closes = 0;
    child.mock.method(fs, 'openSync', function (...args) { opens++; descriptor = open.apply(fs, args); return descriptor; });
    child.mock.method(fs, 'writeSync', () => { throw failure; });
    child.mock.method(fs, 'closeSync', function (fd) { closes++; return close.call(fs, fd); });
    assert.throws(() => writeImmutableJson(f.root, {}, { id: 'record' }), error => error === failure);
    assert.equal(opens, 1); assert.equal(closes, 1);
    assert.throws(() => fs.fstatSync(descriptor), { code: 'EBADF' });
    assert.deepEqual(fs.readdirSync(f.root), [], 'Only the operation-owned reservation is removed');
  });
});

test('an interrupted reservation is refused without blind takeover', t => {
  const f = fixture(t), lock = path.join(f.root, 'one.json.lock'), claim = '{"pid":123,"interrupted":true}\n';
  fs.writeFileSync(lock, claim);
  assert.throws(() => writeImmutableJson(f.root, {}, { id: 'one' }), { code: 'EEXIST' });
  assert.equal(fs.readFileSync(lock, 'utf8'), claim);
  assert.deepEqual(fs.readdirSync(f.root), ['one.json.lock']);
});

test('cleanup after successful rename retains the known published record', t => {
  const f = fixture(t), unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', function (file) {
    if (file.endsWith('.lock')) throw ioError('EACCES');
    return unlink.call(fs, file);
  });
  const result = writeImmutableJson(f.root, { committed: true }, { id: 'one' });
  assert.equal(result.published, true);
  assert.equal(result.cleanupErrors[0].code, 'EACCES');
  assert.deepEqual(JSON.parse(fs.readFileSync(result.file)), { committed: true });
  assert(fs.existsSync(result.file + '.lock'));
});

test('expiry after rename retains the completed result and releases its reservation', t => {
  const f = fixture(t), rename = fs.renameSync;
  let remaining = 100;
  t.mock.method(fs, 'renameSync', function (...args) { rename.apply(fs, args); remaining = 0; });
  const result = writeImmutableJson(f.root, { committed: true }, { id: 'one', operationContext: { remainingMs: () => remaining } });
  assert.equal(result.published, true);
  assert.equal(result.warning.code, 'RUN_DEADLINE_EXCEEDED');
  assert.deepEqual(JSON.parse(fs.readFileSync(result.file)), { committed: true });
  assert.deepEqual(fs.readdirSync(f.root), ['one.json']);
});

test('expiry during a write removes only the owned temporary file', t => {
  const f = fixture(t), write = fs.writeSync;
  fs.writeFileSync(f.file, '{"old":true}');
  let remaining = 100, renames = 0;
  t.mock.method(fs, 'writeSync', function (fd, buffer, offset, length) {
    const n = write.call(fs, fd, buffer, offset, Math.min(3, length));
    remaining = 0;
    return n;
  });
  t.mock.method(fs, 'renameSync', () => { renames++; });
  assert.throws(() => writeJsonFile(f.file, { next: true }, { operationContext: { remainingMs: () => remaining } }),
    { code: 'RUN_DEADLINE_EXCEEDED' });
  assert.equal(renames, 0);
  assert.equal(fs.readFileSync(f.file, 'utf8'), '{"old":true}');
  assert.deepEqual(fs.readdirSync(f.root), ['record.json']);
});

const clientSource = "\nconst { parentPort, workerData } = require('node:worker_threads');\n(async () => {\n  const fs = require('node:fs');\n  const { writeImmutableJson } = await import(workerData.moduleUrl);\n  const gate = new Int32Array(workerData.gate);\n  if (workerData.interrupt) {\n    fs.renameSync = function (temporary, final) {\n      parentPort.postMessage({ ready: true, temporary, final });\n      Atomics.wait(gate, 0, 0);\n      throw Error('interruption gate unexpectedly released');\n    };\n    writeImmutableJson(workerData.root, { interrupted: true }, { id: 'interrupted' });\n  } else {\n    parentPort.postMessage({ ready: true });\n    Atomics.wait(gate, 0, 0);\n    let contested;\n    try { contested = { record: writeImmutableJson(workerData.root, { client: workerData.slot }, { id: 'contested' }) }; }\n    catch (error) { contested = { code: error.code, message: error.message, details: error.details }; }\n    const distinct = writeImmutableJson(workerData.root, { client: workerData.slot }, { id: 'client-' + workerData.slot });\n    parentPort.postMessage({ result: { slot: workerData.slot, contested, distinct } });\n  }\n})().catch(error => { parentPort.postMessage({ failure: error.stack || String(error) }); process.exitCode = 1; });\n";

function client(t, data) {
  const worker = new Worker(clientSource, { eval: true, workerData: { moduleUrl, ...data } });
  t.after(() => worker.terminate());
  let readyResolve, readyReject, doneResolve, doneReject, result, readySeen = false;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const done = new Promise((resolve, reject) => { doneResolve = resolve; doneReject = reject; });
  worker.on('message', message => {
    if (message.ready) { readySeen = true; readyResolve(message); }
    if (message.result) result = message.result;
    if (message.failure) { readyReject(Error(message.failure)); doneReject(Error(message.failure)); }
  });
  worker.on('error', error => { readyReject(error); doneReject(error); });
  worker.on('exit', code => {
    if (!readySeen) readyReject(Error('Client exited before ready: ' + code));
    if (data.interrupt) doneResolve({ exitCode: code });
    else if (code === 0 && result) doneResolve(result);
    else doneReject(Error('Client exited without a completed result: ' + code));
  });
  return { worker, ready, done };
}

test('thirty cooperating clients keep distinct records and exactly one contested winner', { timeout: 30000 }, async t => {
  const f = fixture(t), gate = new SharedArrayBuffer(4);
  const clients = Array.from({ length: 30 }, (_, slot) => client(t, { root: f.root, gate, slot }));
  await Promise.all(clients.map(c => c.ready));
  Atomics.store(new Int32Array(gate), 0, 1);
  Atomics.notify(new Int32Array(gate), 0, 30);
  const rows = await Promise.all(clients.map(c => c.done));
  const winners = rows.filter(x => x.contested.record);
  const losers = rows.filter(x => !x.contested.record);
  const unexpected = losers.filter(x => x.contested.code !== 'EEXIST');
  t.diagnostic(JSON.stringify({ clients: rows.length, winners: winners.map(x => x.slot),
    loserCodes: losers.reduce((counts, x) => {
      const code = String(x.contested.code); counts[code] = (counts[code] ?? 0) + 1; return counts;
    }, {}), unexpected }));
  assert.equal(winners.length, 1);
  assert.deepEqual(unexpected, [], 'Unexpected immutable-publication refusal: ' + JSON.stringify(unexpected));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root, 'contested.json'))), { client: winners[0].slot });
  for (const row of rows) assert.deepEqual(JSON.parse(fs.readFileSync(row.distinct.file)), { client: row.slot });
  assert.equal(fs.readdirSync(f.root).length, 31);
});

test('interruption before rename leaves an explicit reservation and never a partial final', { timeout: 10000 }, async t => {
  const f = fixture(t), c = client(t, { root: f.root, gate: new SharedArrayBuffer(4), interrupt: true });
  const checkpoint = await c.ready;
  await c.worker.terminate();
  await c.done;
  assert.equal(fs.existsSync(checkpoint.final), false);
  assert.deepEqual(JSON.parse(fs.readFileSync(checkpoint.temporary)), { interrupted: true });
  const claim = fs.readFileSync(checkpoint.final + '.lock');
  assert.throws(() => writeImmutableJson(f.root, { next: true }, { id: 'interrupted' }), { code: 'EEXIST' });
  assert(fs.readFileSync(checkpoint.final + '.lock').equals(claim));
  assert.equal(fs.existsSync(checkpoint.final), false);
});


test('a legacy value with no JSON representation never publishes an invalid record', t => {
  const f = fixture(t);
  for (const value of [undefined, Symbol('unsupported'), () => {}, { toJSON() { return undefined; } }]) {
    assert.throws(() => writeImmutableJson(f.root, value, { id: 'absent' }), TypeError);
    assert.deepEqual(fs.readdirSync(f.root), []);
  }
});
