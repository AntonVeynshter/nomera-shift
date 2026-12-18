import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createExecutionContext, isExecutionControlError } from '../src/execution-context.mjs';
import { readSourcePage } from '../src/source-read.mjs';

function fixture(t, body) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-source-line-context-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bytes = Buffer.from(body, 'utf8');
  fs.writeFileSync(path.join(root, 'lines.txt'), bytes);
  return { bytes, profile: { root, projectId: 'source-line-context', sourceRead: { roots: ['.'] } } };
}

function clock() {
  let tick = 0;
  const operationContext = createExecutionContext({ deadlineMs: 10 }, { now: () => tick });
  return { runtime: { operationContext }, expire() { tick = 10; } };
}

function expectDeadline(invoke) {
  assert.throws(invoke, error => {
    assert.equal(isExecutionControlError(error), true);
    assert.equal(error.code, 'RUN_DEADLINE_EXCEEDED');
    return true;
  });
}

// Keep the real byte search and result. Only the caller's clock advances.
function observeLineSearch(bytes, after, invoke) {
  const original = Buffer.prototype.indexOf;
  let calls = 0;
  try {
    Buffer.prototype.indexOf = function (...args) {
      const result = Reflect.apply(original, this, args);
      if (args[0] === 0x0a && this.length === bytes.length) after(++calls, result);
      return result;
    };
    return { result: invoke(), calls };
  } finally { Buffer.prototype.indexOf = original; }
}

function expireAfterClose(budget, invoke) {
  const original = fs.closeSync;
  try {
    fs.closeSync = function (...args) {
      const result = Reflect.apply(original, this, args);
      budget.expire();
      return result;
    };
    return invoke();
  } finally { fs.closeSync = original; }
}

test('source line seeking stops within the caller budget before scanning every LF', { concurrency: false }, t => {
  const f = fixture(t, 'row\n'.repeat(4096) + 'final λ\n');
  const budget = clock();
  const observed = observeLineSearch(f.bytes, calls => { if (calls === 3) budget.expire(); },
    () => expectDeadline(() => readSourcePage(f.profile, { path: 'lines.txt', line: 4097 }, budget.runtime)));
  assert.ok(observed.calls >= 3 && observed.calls < 4096,
    'An expired seek must stop before finishing the remaining line scan.');
});

test('source line seeking checks the caller budget after its final LF', { concurrency: false }, t => {
  const f = fixture(t, 'first\nsecond λ\n');
  const budget = clock();
  const observed = observeLineSearch(f.bytes, () => budget.expire(),
    () => expectDeadline(() => readSourcePage(f.profile, { path: 'lines.txt', line: 2 }, budget.runtime)));
  assert.equal(observed.calls, 1);
});

test('source line seeking does not start when final file close exhausted the caller budget', { concurrency: false }, t => {
  const f = fixture(t, 'first\nsecond\n');
  const budget = clock();
  const observed = observeLineSearch(f.bytes, () => {},
    () => expireAfterClose(budget, () => expectDeadline(
      () => readSourcePage(f.profile, { path: 'lines.txt', line: 2 }, budget.runtime))));
  assert.equal(observed.calls, 0);
});

test('source line seeking retains original offsets, UTF-8 bytes, digest and snapshot with remaining budget', { concurrency: false }, t => {
  const prefix = 'row\r\n'.repeat(4096);
  const suffix = 'final λ😀\n';
  const f = fixture(t, prefix + suffix);
  const budget = clock();
  const first = readSourcePage(f.profile, { path: 'lines.txt' }, budget.runtime);
  const actual = readSourcePage(f.profile, { path: 'lines.txt', line: 4097 }, budget.runtime);
  const byOffset = readSourcePage(f.profile, {
    path: 'lines.txt', offset: Buffer.byteLength(prefix), snapshot: first.snapshot,
  }, budget.runtime);
  assert.deepEqual(actual, byOffset);
  assert.equal(actual.offset, Buffer.byteLength(prefix));
  assert.equal(actual.chunk, suffix);
  assert.equal(actual.totalBytes, f.bytes.length);
  assert.equal(actual.sha256, createHash('sha256').update(f.bytes).digest('hex'));
  assert.equal(actual.snapshot, first.snapshot);
  assert.equal(actual.nextOffset, null);
});

test('source line one retains completed pure projection when final close exhausts the budget', { concurrency: false }, t => {
  const body = 'first λ\r\nsecond😀\n';
  const f = fixture(t, body);
  const ordinary = readSourcePage(f.profile, { path: 'lines.txt' });
  const budget = clock();
  const actual = expireAfterClose(budget,
    () => readSourcePage(f.profile, { path: 'lines.txt', line: 1 }, budget.runtime));
  assert.deepEqual(actual, ordinary);
  assert.equal(actual.chunk, body);
  assert.equal(budget.runtime.operationContext.remainingMs(), 0);
});
