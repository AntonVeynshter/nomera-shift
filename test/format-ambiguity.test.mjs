import assert from 'node:assert/strict';
import test from 'node:test';
import { formatBounded, MAX_OUTPUT_BYTES } from '../src/format.mjs';

const message = 'More than one ancestor project profile exists. Select --project PATH explicitly.';
const encode = value => JSON.stringify(value) + '\n';
const bytes = value => Buffer.byteLength(value, 'utf8');
const ambiguity = (candidates, total = candidates.length) => ({
  ok: false, requestId: null,
  error: { code: 'AMBIGUOUS_PROJECT', message,
    details: { candidates, totalCandidates: total, omittedCandidates: total - candidates.length } },
});
function bounded(output, maxBytes = MAX_OUTPUT_BYTES) {
  assert.ok(bytes(output) <= maxBytes);
  assert.ok(output.endsWith('\n') && !output.endsWith('\n\n'));
  return JSON.parse(output);
}

test('small ambiguity stays byte-identical without publishing details', () => {
  const value = ambiguity(['C:\\work\\project\\child', 'C:\\work\\project']);
  const before = structuredClone(value);
  let writes = 0;
  const output = formatBounded(value, { writeDetail() { writes++; return 'details:unused'; } });
  assert.equal(output, encode(value));
  assert.deepEqual(bounded(output), value);
  assert.deepEqual(value, before);
  assert.equal(writes, 0);
});

test('large ambiguity keeps whole Unicode paths, order, counts and observation facts within JSON plus LF', () => {
  const root = 'C:\\tmp\\project-ø\\' + 'ø'.repeat(24);
  const candidates = Array.from({ length: 24 }, (_, i) => root + '\\n'.repeat(23 - i));
  const value = ambiguity(candidates);
  Object.assign(value, { observationOnly: true, runId: 'run-known', runState: 'reserved',
    runnerState: 'not-started', receiptRef: 'receipt:known', observationRef: 'observation:known',
    observedAt: '2026-12-11T01:00:00.000Z', next: 'Select an explicit project.' });
  value.error.causeCode = 'DISCOVERY_REQUIRES_SELECTION';
  const before = structuredClone(value);
  assert.ok(bytes(encode(value)) > MAX_OUTPUT_BYTES);
  for (const maxBytes of [1024, MAX_OUTPUT_BYTES]) {
    let writes = 0;
    const output = formatBounded(value, { maxBytes, writeDetail() { writes++; return 'details:unused'; } });
    const result = bounded(output, maxBytes), d = result.error.details;
    assert.equal(result.error.code, 'AMBIGUOUS_PROJECT');
    assert.equal(result.error.causeCode, value.error.causeCode);
    assert.ok(d.candidates.length > 0 && d.candidates.length < candidates.length);
    assert.equal(new Set(d.candidates).size, d.candidates.length);
    const positions = d.candidates.map(p => candidates.indexOf(p));
    assert.ok(positions.every((position, i) => position >= 0 && (i === 0 || position > positions[i - 1])));
    assert.equal(d.totalCandidates, 24);
    assert.equal(d.omittedCandidates, 24 - d.candidates.length);
    for (const key of ['observationOnly', 'runId', 'runState', 'runnerState', 'receiptRef',
      'observationRef', 'observedAt', 'next']) assert.deepEqual(result[key], value[key]);
    assert.equal(Object.hasOwn(result, 'detail'), false);
    assert.equal(writes, 0);
    assert.deepEqual(value, before);
  }
});

test('already-redacted ambiguity remains byte-identical with no candidate disclosure', () => {
  const value = { ok: false, requestId: null, error: { code: 'AMBIGUOUS_PROJECT', message } };
  const output = formatBounded(value);
  assert.equal(output, encode(value));
  assert.equal(Object.hasOwn(bounded(output).error, 'details'), false);
});

test('a whole candidate that cannot fit is omitted with truthful existing total and no truncated path', () => {
  const candidate = '/tmp/rooms-ø/' + Array.from({ length: 14 },
    (_, i) => 'section-ø-' + i + '-' + 'ø'.repeat(24)).join('/');
  const value = ambiguity([candidate], 5), before = structuredClone(value), maxBytes = 1024;
  assert.ok(bytes(encode(value)) > maxBytes);
  let writes = 0;
  const result = bounded(formatBounded(value, {
    maxBytes, writeDetail() { writes++; return 'details:unused'; },
  }), maxBytes);
  assert.equal(result.error.code, 'AMBIGUOUS_PROJECT');
  assert.deepEqual(result.error.details, { candidates: [], totalCandidates: 5, omittedCandidates: 5 });
  assert.equal(Object.hasOwn(result, 'detail'), false);
  assert.equal(writes, 0);
  assert.deepEqual(value, before);
});
