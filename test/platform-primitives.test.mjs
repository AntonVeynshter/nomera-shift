import test from 'node:test';
import assert from 'node:assert/strict';
import { ShiftError, requireValue } from '../src/errors.mjs';
import { ShiftError as FoundationError, requireValue as foundationRequire, safeDiagnostic,
  parseUtcInstant, truncateUtf8, isResourceId } from '../src/platform-primitives.mjs';

test('foundation retains shared error identity and existing required-condition outcomes', () => {
  assert.equal(FoundationError, ShiftError);
  assert.equal(foundationRequire, requireValue);
  for (const valid of [true, 'present', 1, {}, []]) requireValue(valid, 'DOMAIN_REFUSAL', 'Missing value');
  for (const invalid of [false, '', 0, null, undefined, NaN]) {
    assert.throws(() => foundationRequire(invalid, 'DOMAIN_REFUSAL', 'Missing value', { field: 'example' }),
      error => error instanceof ShiftError && error.code === 'DOMAIN_REFUSAL' && error.details.field === 'example');
  }
});

test('UTC parser preserves milliseconds and rejects impossible dates instead of normalizing them', () => {
  assert.equal(parseUtcInstant('2024-02-29T23:30:10.123-02:00').iso, '2024-03-01T01:30:10.123Z');
  assert.equal(parseUtcInstant('0099-01-01T00:00:00.1Z').iso, '0099-01-01T00:00:00.100Z');
  for (const invalid of ['2023-02-29T00:00:00Z', '2024-04-31T00:00:00Z', '2024-01-01T24:00:00Z',
    '2024-01-01T00:00:60Z', '2024-01-01T00:00:00.1234Z', '2024-01-01T00:00:00', '2024-01-01T00:00:00Z\n']) {
    assert.throws(() => parseUtcInstant(invalid), { code: 'UTC_INSTANT_INVALID' });
  }
});

test('UTF-8 truncation keeps complete characters and resource IDs retain their complete ASCII domain', () => {
  assert.deepEqual(truncateUtf8('a🌍ð', 5), { text: 'a🌍', bytes: 5, truncated: true });
  assert.deepEqual(truncateUtf8('a🌍ð', 7), { text: 'a🌍ð', bytes: 7, truncated: false });
  assert.equal(isResourceId('a'.repeat(128)), true);
  assert.equal(isResourceId('a'.repeat(129)), false);
  assert.equal(isResourceId('resource:name-1.2_3'), true);
  assert.equal(isResourceId('resource\n'), false);
  assert.equal(isResourceId('resource-ø'), false);
});

test('diagnostics are byte bounded and preserve complete known effect identifiers', () => {
  const receipt = 'receipt-001';
  const error = new ShiftError('WRITE_CLEANUP_FAILED', '🌍\n\"'.repeat(300),
    { effect: 'committed', receiptId: receipt, password: 'do-not-publish', internal: { secret: true } });
  const report = safeDiagnostic(error, { maxBytes: 256 });
  assert.ok(Buffer.byteLength(JSON.stringify(report), 'utf8') <= 256);
  assert.equal(report.code, 'WRITE_CLEANUP_FAILED');
  assert.equal(report.effect, 'committed');
  assert.equal(report.receiptId, receipt);
  assert.equal(JSON.stringify(report).includes('do-not-publish'), false);
  assert.equal(report.message.isWellFormed(), true);
  assert.equal(error.details.receiptId, receipt);
  const limitedError = new ShiftError('WRITE_DONE', 'done', { receiptId: 'r'.repeat(200), effect: 'committed' });
  const limited = safeDiagnostic(limitedError, { maxBytes: 128 });
  assert.ok(Buffer.byteLength(JSON.stringify(limited), 'utf8') <= 128);
  assert.equal(limited.code, 'WRITE_DONE');
  assert.equal(limited.effect, 'committed');
  assert.equal(limited.detailsOmitted, true);
  assert.equal(Object.hasOwn(limited, 'receiptId'), false);
  assert.equal(limitedError.details.receiptId.length, 200);
});

test('unknown errors do not leak arbitrary messages and diagnostic caps are explicit', () => {
  assert.equal(safeDiagnostic(new Error('password=secret')).code, 'INTERNAL_ERROR');
  assert.equal(JSON.stringify(safeDiagnostic(new Error('password=secret'))).includes('secret'), false);
  for (const maxBytes of [127, 2049, 128.5, NaN]) assert.throws(() => safeDiagnostic(new ShiftError('X', 'x'), { maxBytes }), TypeError);
});
