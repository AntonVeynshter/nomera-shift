import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { canonicalJson, digestJson, prettyJson } from '../src/canonical-json.mjs';

const code = expected => error => error?.name === 'ShiftError' && error.code === expected;
const invalid = call => assert.throws(call, code('CANONICAL_JSON_INVALID'));
const digest = (domain, text) => createHash('sha256').update(domain + '\n' + text, 'utf8').digest('hex');

test('canonical JSON keeps ECMAScript primitive spelling and well-formed Unicode', () => {
  const cases = [
    [null, 'null'], [true, 'true'], [false, 'false'], [-0, '0'], [1.25, '1.25'],
    [1e-7, '1e-7'], [1e21, '1e+21'], [1e20, '100000000000000000000'],
    [Number.MIN_VALUE, '5e-324'], [Number.MAX_VALUE, '1.7976931348623157e+308'],
    ['', '""'], ['a\nb', '"a\\nb"'], ['\t\u0000', '"\\t\\u0000"'],
    ['❄😀é', '"❄😀é"'], ['\u2028\u2029', '"\u2028\u2029"'],
  ];
  for (const [value, golden] of cases) {
    assert.equal(canonicalJson(value), golden);
    assert.equal(prettyJson(value), golden);
  }
});

test('canonical object keys use UTF-16 order including numeric-looking keys', () => {
  const first = { '2': [3, { '3': 'three', '11': 'eleven' }],
    '10': { '2': 'two', '10': 'ten' }, a: true };
  const second = { a: true, '10': { '10': 'ten', '2': 'two' },
    '2': [3, { '11': 'eleven', '3': 'three' }] };
  const golden = '{"10":{"10":"ten","2":"two"},"2":[3,{"11":"eleven","3":"three"}],"a":true}';
  assert.equal(canonicalJson(first), golden);
  assert.equal(canonicalJson(second), golden);
  assert.equal(canonicalJson({ '\ue000': 4, '😀': 3, 'é': 2, 'e\u0301': 1, a: 0, Z: -0 }),
    '{"Z":0,"a":0,"e\u0301":1,"é":2,"😀":3,"\ue000":4}');
});

test('arrays keep order and ordinary data keys remain data', () => {
  const value = JSON.parse('{"__proto__":{"a":1},"toJSON":"data","constructor":false}');
  assert.equal(canonicalJson(value), '{"__proto__":{"a":1},"constructor":false,"toJSON":"data"}');
  assert.equal(canonicalJson([2, 10, { z: false, a: null }, []]), '[2,10,{"a":null,"z":false},[]]');
  assert.equal(canonicalJson([10, 2]), '[10,2]');
  assert.deepEqual(Object.keys(value), ['__proto__', 'toJSON', 'constructor']);
});

test('pretty output preserves ordinary key order, two spaces and no final LF', () => {
  const value = { z: [2, { b: true, a: null }], '10': { b: 'x', a: 0 }, '2': false, a: {} };
  const expected = [
    '{', '  "2": false,', '  "10": {', '    "b": "x",', '    "a": 0', '  },',
    '  "z": [', '    2,', '    {', '      "b": true,', '      "a": null', '    }',
    '  ],', '  "a": {}', '}',
  ].join('\n');
  assert.equal(prettyJson(value), expected);
  assert.equal(prettyJson(value), JSON.stringify(value, null, 2));
  assert.equal(prettyJson({}), '{}');
  assert.equal(prettyJson([]), '[]');
  assert.deepEqual(Object.keys(value), ['2', '10', 'z', 'a']);
});

test('new digest domains retain exact domain-LF-canonical UTF-8 bytes', () => {
  const value = { '2': '😀', '10': -0 };
  const golden = '{"10":0,"2":"😀"}';
  for (const domain of ['shift.request.v1', 'shift.acceptance-subject.v1', 'x', 'x'.repeat(128), ' padded ']) {
    assert.deepEqual(digestJson(value, { domain }), {
      version: 'shift.canonical-json.v1', domain, sha256: digest(domain, golden),
    });
  }
  assert.notEqual(digestJson(value, { domain: 'one' }).sha256, digestJson(value, { domain: 'two' }).sha256);
  assert.notEqual(digestJson(value, { domain: 'one' }).sha256,
    createHash('sha256').update(golden).digest('hex'));
});

test('shared references are encoded per occurrence without mutating input', () => {
  const leaf = Object.freeze({ z: 1, a: Object.freeze([false]) });
  const value = Object.freeze({ right: leaf, left: leaf });
  assert.equal(canonicalJson(value), '{"left":{"a":[false],"z":1},"right":{"a":[false],"z":1}}');
  assert.strictEqual(value.left, value.right);
  assert.deepEqual(Object.keys(leaf), ['z', 'a']);
});

test('unsupported data, cycles and malformed Unicode fail with the JSON error code', () => {
  for (const value of [undefined, 1n, Symbol('x'), () => 1, NaN, Infinity, -Infinity,
    new Date(0), new Map(), new Set(), Buffer.from('x')]) {
    invalid(() => canonicalJson(value));
    invalid(() => prettyJson({ value }));
    invalid(() => digestJson([value], { domain: 'test' }));
  }
  const cycle = {}; cycle.self = cycle;
  invalid(() => canonicalJson(cycle));
  invalid(() => prettyJson(new Array(1)));
  for (const bad of ['\ud800', '\udc00', 'a\ud800b']) {
    invalid(() => canonicalJson(bad));
    invalid(() => prettyJson({ [bad]: 1 }));
  }
});

test('byte caps include UTF-8, escapes and pretty whitespace', () => {
  const value = { 'é': '😀\n' };
  const canonical = '{"é":"😀\\n"}';
  const canonicalBytes = Buffer.byteLength(canonical);
  assert.equal(canonicalJson(value, { maxBytes: canonicalBytes }), canonical);
  invalid(() => canonicalJson(value, { maxBytes: canonicalBytes - 1 }));
  const pretty = JSON.stringify(value, null, 2);
  assert.equal(prettyJson(value, { maxBytes: Buffer.byteLength(pretty) }), pretty);
  invalid(() => prettyJson(value, { maxBytes: Buffer.byteLength(pretty) - 1 }));
  assert.equal(canonicalJson('\u0000', { maxBytes: 8 }), '"\\u0000"');
  invalid(() => canonicalJson('\u0000', { maxBytes: 7 }));
  invalid(() => canonicalJson(0, { maxBytes: 0 }));
});

test('default 1 MiB encoding bound is inclusive and callers may choose a larger finite cap', () => {
  const cap = 1024 * 1024;
  const exact = 'x'.repeat(cap - 2);
  assert.equal(Buffer.byteLength(canonicalJson(exact)), cap);
  invalid(() => canonicalJson(exact + 'x'));
  assert.equal(Buffer.byteLength(canonicalJson(exact + 'x', { maxBytes: cap + 1 })), cap + 1);
});

test('canonical and digest options validate their ordinary public fields', () => {
  for (const options of [null, [], 1, true, 'options']) {
    assert.throws(() => canonicalJson(0, options), code('CANONICAL_JSON_OPTIONS_INVALID'));
    assert.throws(() => digestJson(0, options), code('DIGEST_JSON_OPTIONS_INVALID'));
  }
  for (const maxBytes of [NaN, Infinity, -1, 0.5, '10']) {
    assert.throws(() => prettyJson(0, { maxBytes }), code('CANONICAL_JSON_OPTIONS_INVALID'));
  }
  assert.equal(canonicalJson(0, { version: 'shift.canonical-json.v1' }), '0');
  assert.throws(() => canonicalJson(0, { version: 'v2' }), code('CANONICAL_JSON_OPTIONS_INVALID'));
  assert.throws(() => digestJson(0, { domain: 'x', algorithm: 'sha512' }), code('DIGEST_JSON_OPTIONS_INVALID'));
  for (const domain of [undefined, null, '', ' ', '\n', 'x\n', 'x\r', 'é', 'x'.repeat(129)]) {
    assert.throws(() => digestJson(0, { domain }), code('DIGEST_JSON_OPTIONS_INVALID'));
  }
});

test('deep bounded JSON is encoded iteratively rather than overflowing the call stack', () => {
  const depth = 6000;
  let value = 0;
  for (let i = 0; i < depth; i++) value = { a: [value] };
  assert.equal(canonicalJson(value), '{"a":['.repeat(depth) + '0' + ']}'.repeat(depth));
});
