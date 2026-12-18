import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants as bufferConstants } from 'node:buffer';
import { digestImportedJson } from '../src/sqlite-import-digest.mjs';

const nativeDigest = value => createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');

test('import digest preserves native primitive spelling and escaping', () => {
  const cases = [null, true, false, -0, 1.25, 1e-7, 1e21, 1e20,
    Number.MIN_VALUE, Number.MAX_VALUE, '', 'a\nb', '\t\u0000',
    'quote" slash\\', '❄\ud83d\ude00\u00e9', '\u2028\u2029', 'e\u0301'];
  for (const value of cases) assert.equal(digestImportedJson(value), nativeDigest(value));
});

test('import digest keeps ordinary numeric-key order, property order, and receipt order', () => {
  const first = { z: 1, '10': 'ten', '2': 'two', a: ['first', 'second'] };
  const reordered = { a: ['first', 'second'], '2': 'two', '10': 'ten', z: 1 };
  const receiptOrder = { ...first, a: ['second', 'first'] };
  for (const value of [first, reordered, receiptOrder])
    assert.equal(digestImportedJson(value), nativeDigest(value));
  assert.notEqual(digestImportedJson(first), digestImportedJson(reordered));
  assert.notEqual(digestImportedJson(first), digestImportedJson(receiptOrder));
  const names = JSON.parse('{"__proto__":{"keep":1},"toJSON":"data","constructor":false}');
  assert.equal(digestImportedJson(names), nativeDigest(names));
});

test('v1 v2 and v3 shaped documents retain the old whole-document digest', () => {
  for (const version of [1, 2, 3]) {
    const value = { format: 'shift.sqlite-export.v' + version, projectId: 'digest-test',
      tasks: [{ nativeRevision: '-90071992547409931234', task: { id: 'task', revision: 1,
        assignment: null, retainedExtension: { z: true, a: false } } }],
      resources: [], ledger: { seq: 0, nativeRevision: '90071992547409931234' },
      ...(version === 1 ? {} : { rolePolicy: { projectId: 'digest-test', header: null, roles: [] } }),
      events: [], receipts: [], ...(version === 3 ? { requestEvents: [] } : {}) };
    assert.equal(digestImportedJson(value), nativeDigest(value));
  }
});

test('bounded flushes preserve UTF8 across long escaped and astral scalar strings', () => {
  const value = { prefix: 'x'.repeat(65531), text: ('\ud83d\ude00"\\\n').repeat(9000),
    suffix: ['❄', 'e\u0301', '\u2028\u2029', 'y'.repeat(65535)] };
  assert.equal(digestImportedJson(value), nativeDigest(value));
});

test('native scalar quotation preserves lone UTF16 units without changing import admission', () => {
  // This is hash-byte parity only: prepareGrowthImport still rejects such input
  // before the production call site. Tokens are never sliced across a pair.
  for (const value of ['\ud800', '\udc00', '\ud800x\udc00',
    ['a'.repeat(65529), '\ud83d\ude00', '\ud800', '\udc00']]) {
    assert.equal(digestImportedJson(value), nativeDigest(value));
  }
});

test('shared ordinary objects remain valid and input is never changed', () => {
  const shared = Object.freeze({ z: 1, a: Object.freeze([true, null, '\ud83d\ude00']) });
  const value = Object.freeze({ second: shared, first: shared, empty: Object.freeze([]) });
  const before = JSON.stringify(value);
  assert.equal(digestImportedJson(value), nativeDigest(value));
  assert.equal(JSON.stringify(value), before);
});

test('the caller budget refusal escapes unchanged during a large traversal', () => {
  const refusal = Object.assign(new Error('original budget'), { code: 'RUN_DEADLINE_EXCEEDED' });
  let checks = 0;
  assert.throws(() => digestImportedJson(Array(4096).fill({ z: 'x'.repeat(128), a: 1 }), {
    checkBudget() { if (++checks === 2) throw refusal; },
  }), error => error === refusal);
  assert.equal(checks, 2);
});

test('the internal helper refuses values outside the admitted JSON domain', () => {
  const cyclic = {}; cyclic.self = cyclic;
  for (const value of [undefined, NaN, Infinity, 1n, () => {}, Symbol('x'),
    { missing: undefined }, new Array(1), cyclic, new Date(0)]) {
    assert.throws(() => digestImportedJson(value), TypeError);
  }
});

test('aggregate JSON beyond the V8 string limit hashes from bounded known chunks', { timeout: 60000 }, () => {
  // References repeat one small scalar: neither the input nor the independent
  // expected digest materializes the aggregate JSON string. The explicit old
  // path below must refuse instead of supplying an enormous expected string.
  const scalar = 'x'.repeat(16 * 1024);
  const quoted = JSON.stringify(scalar);
  const count = Math.floor((bufferConstants.MAX_STRING_LENGTH - 1) / (quoted.length + 1)) + 1;
  const aggregateCharacters = 1 + count * (quoted.length + 1);
  assert.ok(aggregateCharacters > bufferConstants.MAX_STRING_LENGTH);
  const input = new Array(count).fill(scalar);
  assert.throws(() => JSON.stringify(input), error => error instanceof RangeError &&
    /Invalid string length/.test(error.message));
  const expected = createHash('sha256').update('[', 'utf8');
  for (let index = 0; index < count; index++) {
    if (index) expected.update(',', 'utf8');
    expected.update(quoted, 'utf8');
  }
  expected.update(']', 'utf8');
  assert.equal(digestImportedJson(input), expected.digest('hex'));
});
