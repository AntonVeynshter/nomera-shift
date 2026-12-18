import test from 'node:test';
import assert from 'node:assert/strict';
import { captureJsonData, renderCapturedJson, encodeJsonData, JsonDataRefusal } from '../src/json-data.mjs';

const refusal = reason => error => error instanceof JsonDataRefusal && error.reason === reason;
function chain(depth) {
  let value = 0;
  for (let i = 1; i < depth; i++) value = { a: value };
  return value;
}

test('snapshot is one detached deeply frozen ordinary JSON value', () => {
  const input = { block: { n: 1 }, items: [2, 3] };
  const captured = captureJsonData(input);
  input.block.n = 9;
  input.items.push(4);
  assert.deepEqual(captured.value, { block: { n: 1 }, items: [2, 3] });
  for (const value of [captured, captured.value, captured.value.block, captured.value.items]) {
    assert(Object.isFrozen(value));
  }
  assert(!Object.isFrozen(input));
  assert.equal(renderCapturedJson(captured, 'canonical'), '{"block":{"n":1},"items":[2,3]}');
  assert.equal(renderCapturedJson(captured, 'pretty'), JSON.stringify(captured.value, null, 2));
  assert.equal(captured.canonicalBytes, 31);
});

test('snapshot preserves ordinary object keys, order and negative zero', () => {
  const input = JSON.parse('{"__proto__":{"n":1},"toJSON":"data","2":-0,"10":3,"z":true}');
  const captured = captureJsonData(input, { rootKind: 'record' });
  assert(Object.is(captured.value['2'], -0));
  assert.deepEqual(Object.keys(captured.value), Object.keys(input));
  assert(Object.hasOwn(captured.value, '__proto__'));
  assert.strictEqual(Object.getPrototypeOf(captured.value), Object.prototype);
  assert.equal(renderCapturedJson(captured, 'canonical'),
    '{"10":3,"2":0,"__proto__":{"n":1},"toJSON":"data","z":true}');
});

test('record snapshots reject scalar and array roots while the general encoder accepts them', () => {
  for (const value of [null, [], 0, false, 'x']) {
    assert.equal(typeof encodeJsonData(value), 'string');
    assert.throws(() => captureJsonData(value, { rootKind: 'record' }), refusal('ROOT_KIND'));
  }
  assert.deepEqual(captureJsonData({}).value, {});
});

test('depth and node limits are inclusive and count repeated occurrences', () => {
  assert.equal(captureJsonData(chain(32), { maxDepth: 32 }).canonicalBytes, 187);
  assert.throws(() => captureJsonData(chain(33), { maxDepth: 32 }), refusal('DEPTH'));
  assert.equal(captureJsonData({}, { maxDepth: 1, maxNodes: 1 }).canonicalBytes, 2);
  assert.throws(() => captureJsonData({ a: 0 }, { maxDepth: 1 }), refusal('DEPTH'));
  const shared = { n: 0 };
  const captured = captureJsonData({ a: shared, b: shared }, { maxNodes: 5 });
  assert.equal(renderCapturedJson(captured, 'canonical'), '{"a":{"n":0},"b":{"n":0}}');
  assert.notStrictEqual(captured.value.a, captured.value.b);
  assert.throws(() => captureJsonData({ a: shared, b: shared }, { maxNodes: 4 }), refusal('NODES'));
});

test('snapshot byte count is canonical UTF-8 length and pretty rendering has its own cap', () => {
  const input = { 'é': '😀\n' };
  const canonical = '{"é":"😀\\n"}';
  const cap = Buffer.byteLength(canonical);
  const captured = captureJsonData(input, { maxCanonicalBytes: cap });
  assert.equal(captured.canonicalBytes, cap);
  assert.throws(() => captureJsonData(input, { maxCanonicalBytes: cap - 1 }), refusal('BYTES'));
  const pretty = JSON.stringify(input, null, 2);
  assert.equal(renderCapturedJson(captured, 'pretty', { maxBytes: Buffer.byteLength(pretty) }), pretty);
  assert.throws(() => renderCapturedJson(captured, 'pretty', { maxBytes: cap }), refusal('BYTES'));
});

test('normal malformed values and cycles use explicit refusals', () => {
  const cycle = []; cycle.push(cycle);
  for (const value of [undefined, 1n, { bad: NaN }, cycle, new Array(1), { bad: '\ud800' }]) {
    assert.throws(() => captureJsonData(value), refusal('VALUE'));
  }
  assert.throws(() => renderCapturedJson(null, 'canonical'), refusal('HANDLE'));
  assert.throws(() => renderCapturedJson(captureJsonData(0), 'unsupported'), refusal('STYLE'));
});

test('snapshot options reject invalid limits and unsupported fields', () => {
  for (const options of [null, [], { rootKind: 'array' }, { unknown: 1 }, { maxDepth: 0 },
    { maxNodes: 1.5 }, { maxCanonicalBytes: Infinity }, { maxCanonicalBytes: -1 }]) {
    assert.throws(() => captureJsonData(0, options), refusal('OPTIONS'));
  }
  assert.throws(() => captureJsonData(0, { maxCanonicalBytes: 0 }), refusal('BYTES'));
});
