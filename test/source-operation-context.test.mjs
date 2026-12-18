import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { createExecutionContext, isExecutionControlError } from '../src/execution-context.mjs';
import { readSourcePage } from '../src/source-read.mjs';
import { findSourcePage } from '../src/source-find.mjs';
import { listSourcePage } from '../src/source-list.mjs';
import { findSourcePathsPage } from '../src/source-paths.mjs';

const REFERENCE = 'src/alpha.txt';
const BODY = 'alpha \u03bb one\nalpha two\n';
const BODY_SHA256 = createHash('sha256').update(BODY, 'utf8').digest('hex');

function fixture(t) {
  const outer = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-source-context-')));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
  const root = path.join(outer, 'project');
  const directory = path.join(root, 'src');
  fs.mkdirSync(path.join(directory, 'nested'), { recursive: true });
  const file = path.join(root, REFERENCE);
  fs.writeFileSync(file, BODY, 'utf8');
  fs.writeFileSync(path.join(directory, 'nested', 'alpha.txt'), 'nested alpha\n', 'utf8');
  const profile = {
    schemaVersion: 1, projectId: 'source-context-fixture', root,
    privateRoot: path.join(root, '.nomera-shift'), artifactRoots: ['absent-artifacts'],
    sourceRead: { roots: ['src'] },
  };
  return { profile, file, directory };
}

function clock() {
  let tick = 0;
  const operationContext = createExecutionContext({ deadlineMs: 10 }, { now: () => tick });
  return { operationContext, runtime: { operationContext }, expire() { tick = 10; } };
}

function expectDeadline(invoke) {
  assert.throws(invoke, error => {
    assert.equal(isExecutionControlError(error), true, 'The refusal must retain the nominal execution-control error.');
    assert.equal(error.code, 'RUN_DEADLINE_EXCEEDED');
    return true;
  });
}

// Only the synchronous API call is observed. Fixture setup, integrity reads and
// cleanup run outside these wrappers. Every wrapper calls the real method and
// returns its exact result; the hook only advances the clock and records phases.
function observeFilesystem(after, invoke) {
  const events = [];
  const originals = [];
  const wrap = (phase, original) => function (...args) {
    const event = { phase, target: args[0], completed: false };
    events.push(event);
    const result = Reflect.apply(original, this, args);
    event.completed = true;
    after?.(event, result, this);
    return result;
  };
  const replace = (object, name, replacement) => {
    originals.push([object, name, object[name]]);
    object[name] = replacement;
  };
  const nativeRealpath = fs.realpathSync.native;
  try {
    for (const name of [
      'accessSync', 'existsSync', 'lstatSync', 'statSync', 'realpathSync',
      'openSync', 'fstatSync', 'readSync', 'readFileSync', 'closeSync',
      'opendirSync', 'readdirSync',
    ]) replace(fs, name, wrap(name, fs[name]));
    fs.realpathSync.native = wrap('realpathSync.native', nativeRealpath);
    replace(fs.Dir.prototype, 'readSync', wrap('Dir.readSync', fs.Dir.prototype.readSync));
    replace(fs.Dir.prototype, 'closeSync', wrap('Dir.closeSync', fs.Dir.prototype.closeSync));
    syncBuiltinESMExports();
    return { result: invoke(), events };
  } finally {
    for (const [object, name, original] of originals.reverse()) object[name] = original;
    syncBuiltinESMExports();
  }
}

const operations = [
  { name: 'read', invoke: (profile, runtime) => readSourcePage(profile, { path: REFERENCE }, runtime) },
  { name: 'find', invoke: (profile, runtime) => findSourcePage(profile, { path: REFERENCE, literal: 'alpha' }, runtime) },
  { name: 'list', invoke: (profile, runtime) => listSourcePage(profile, { path: 'src' }, runtime) },
  { name: 'paths', invoke: (profile, runtime) => findSourcePathsPage(profile, { path: 'src', literal: 'alpha' }, runtime) },
];
const phasesAfter = (events, phase) => events.slice(events.findIndex(event => event.phase === phase) + 1)
  .map(event => event.phase);

for (const operation of operations) {
  test('source ' + operation.name + ' refuses an initially expired shared context before filesystem work', { concurrency: false }, t => {
    const { profile } = fixture(t);
    const budget = clock();
    budget.expire();
    const observed = observeFilesystem(null, () => expectDeadline(() => operation.invoke(profile, budget.runtime)));
    assert.deepEqual(observed.events, []);
  });
}

for (const operation of operations.slice(0, 2)) {
  test('source ' + operation.name + ' closes the real descriptor once when its open consumes the shared budget', { concurrency: false }, t => {
    const { profile, file } = fixture(t);
    const budget = clock();
    let descriptor;
    const observed = observeFilesystem((event, result) => {
      if (event.phase === 'openSync') {
        descriptor = result;
        budget.expire();
      }
    }, () => expectDeadline(() => operation.invoke(profile, budget.runtime)));
    assert.ok(Number.isInteger(descriptor), 'The boundary must follow a successful real open.');
    assert.equal(observed.events.filter(event => event.phase === 'openSync').length, 1);
    assert.equal(observed.events.find(event => event.phase === 'openSync').target, file);
    assert.deepEqual(phasesAfter(observed.events, 'openSync'), ['closeSync']);
    assert.deepEqual(observed.events.filter(event => event.phase === 'closeSync').map(event => event.target), [descriptor]);
    assert.ok(observed.events.every(event => event.completed), 'Every observed filesystem call, including close, returned normally.');
    assert.equal(fs.readFileSync(file, 'utf8'), BODY);
  });
}

for (const operation of operations.slice(2)) {
  test('source ' + operation.name + ' closes the real directory once when its first Dirent consumes the shared budget', { concurrency: false }, t => {
    const { profile, directory } = fixture(t);
    const budget = clock();
    let stream;
    let firstEntry;
    let readStream;
    let closedStream;
    const observed = observeFilesystem((event, result, receiver) => {
      if (event.phase === 'opendirSync') stream = result;
      if (event.phase === 'Dir.readSync' && firstEntry === undefined && result !== null) {
        firstEntry = result;
        readStream = receiver;
        budget.expire();
      }
      if (event.phase === 'Dir.closeSync') closedStream = receiver;
    }, () => expectDeadline(() => operation.invoke(profile, budget.runtime)));
    assert.ok(firstEntry instanceof fs.Dirent, 'The boundary must follow an actual ordinary directory entry.');
    assert.equal(readStream, stream);
    assert.equal(closedStream, stream);
    assert.equal(observed.events.filter(event => event.phase === 'opendirSync').length, 1);
    assert.equal(observed.events.find(event => event.phase === 'opendirSync').target, directory);
    assert.equal(observed.events.filter(event => event.phase === 'Dir.readSync').length, 1);
    assert.deepEqual(phasesAfter(observed.events, 'Dir.readSync'), ['Dir.closeSync']);
    assert.ok(observed.events.every(event => event.completed), 'The real entry read and mandatory close both returned normally.');
  });
}

test('source read finishes pure UTF-8 and SHA projection when the successful final file close consumes the budget', { concurrency: false }, t => {
  const { profile, file } = fixture(t);
  const budget = clock();
  let descriptor;
  const observed = observeFilesystem((event, result) => {
    if (event.phase === 'openSync') descriptor = result;
    if (event.phase === 'closeSync') budget.expire();
  }, () => readSourcePage(profile, { path: REFERENCE, sha256: BODY_SHA256 }, budget.runtime));
  assert.ok(Number.isInteger(descriptor));
  assert.equal(observed.events.filter(event => event.phase === 'openSync').length, 1);
  assert.deepEqual(observed.events.filter(event => event.phase === 'closeSync').map(event => event.target), [descriptor]);
  assert.deepEqual(phasesAfter(observed.events, 'closeSync'), [], 'No more I/O is needed after the successful final file close.');
  assert.ok(observed.events.every(event => event.completed));
  assert.equal(budget.operationContext.remainingMs(), 0);
  const page = observed.result;
  assert.equal(page.ok, true);
  assert.equal(page.kind, 'source-page');
  assert.equal(page.projectId, profile.projectId);
  assert.equal(page.offset, 0);
  assert.equal(page.nextOffset, null);
  assert.equal(page.totalBytes, Buffer.byteLength(BODY, 'utf8'));
  assert.equal(page.sha256, BODY_SHA256);
  assert.equal(page.chunk, BODY);
  assert.match(page.snapshot, /^[0-9a-f]{64}$/);
  assert.ok(Buffer.byteLength(JSON.stringify(page) + '\n', 'utf8') <= 2048);
  assert.equal(fs.readFileSync(file, 'utf8'), BODY);
});

test('source list refuses before its required metadata recheck when a successful directory close consumes the budget', { concurrency: false }, t => {
  const { profile } = fixture(t);
  const budget = clock();
  let stream;
  let closedStream;
  let entries = 0;
  let reachedEnd = false;
  const observed = observeFilesystem((event, result, receiver) => {
    if (event.phase === 'opendirSync') stream = result;
    if (event.phase === 'Dir.readSync') {
      if (result === null) reachedEnd = true;
      else entries += 1;
    }
    if (event.phase === 'Dir.closeSync') {
      closedStream = receiver;
      budget.expire();
    }
  }, () => expectDeadline(() => listSourcePage(profile, { path: 'src' }, budget.runtime)));
  assert.ok(entries > 0 && reachedEnd, 'The real directory enumeration completed before close.');
  assert.equal(closedStream, stream);
  assert.equal(observed.events.filter(event => event.phase === 'opendirSync').length, 1);
  assert.equal(observed.events.filter(event => event.phase === 'Dir.closeSync').length, 1);
  assert.deepEqual(phasesAfter(observed.events, 'Dir.closeSync'), [], 'Expired work must not begin the remaining path/entry recheck.');
  assert.ok(observed.events.every(event => event.completed));
});
