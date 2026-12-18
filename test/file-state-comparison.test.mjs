import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { compareObservedFileState } from '../src/file-state-comparison.mjs';
import { hashConfinedArtifact } from '../src/artifacts.mjs';

const file = bytes => ({ kind: 'file', bytes: bytes.length,
  sha256: createHash('sha256').update(bytes).digest('hex') });
const absent = Object.freeze({ kind: 'absent' });
const before = Object.freeze(file(Buffer.from('before')));
const desired = Object.freeze(file(Buffer.from('desired')));
const expected = Object.freeze({ before, desired });

test('file facts distinguish desired, preimage and unrelated bytes without inferring completion', () => {
  assert.deepEqual(compareObservedFileState(desired, expected),
    { observedKind: 'file', desiredMatches: true, preimageMatches: false });
  assert.deepEqual(compareObservedFileState(before, expected),
    { observedKind: 'file', desiredMatches: false, preimageMatches: true });
  assert.deepEqual(compareObservedFileState(file(Buffer.from('other')), expected),
    { observedKind: 'file', desiredMatches: false, preimageMatches: false });
  assert.deepEqual(compareObservedFileState({ ...desired, bytes: desired.bytes + 1 }, expected),
    { observedKind: 'file', desiredMatches: false, preimageMatches: false });
});

test('unchanged pins can both match and missing files are distinct from empty files', () => {
  assert.deepEqual(compareObservedFileState(before, { before, desired: before }),
    { observedKind: 'file', desiredMatches: true, preimageMatches: true });
  const empty = file(Buffer.alloc(0));
  assert.deepEqual(compareObservedFileState(absent, { before: empty, desired: absent }),
    { observedKind: 'absent', desiredMatches: true, preimageMatches: false });
  assert.deepEqual(compareObservedFileState(empty, { before: empty, desired: absent }),
    { observedKind: 'file', desiredMatches: false, preimageMatches: true });
  assert.deepEqual(compareObservedFileState(absent, { before: absent, desired: absent }),
    { observedKind: 'absent', desiredMatches: true, preimageMatches: true });
});

test('unavailable or changed observations never turn stale matching hashes into byte claims', () => {
  for (const kind of ['unavailable', 'changed']) {
    const input = Object.freeze({ ...desired, kind, path: '/private/fixture/only', error: 'PRIVATE_FIXTURE_ERROR' });
    const output = compareObservedFileState(input, expected);
    assert.deepEqual(output, { observedKind: kind, desiredMatches: null, preimageMatches: null });
    assert.equal(JSON.stringify(output).includes('PRIVATE_FIXTURE_ERROR'), false);
    assert.equal(JSON.stringify(output).includes('/private/fixture/only'), false);
  }
});

test('malformed facts fail with one fixed typed error and no raw payload exposure', () => {
  const invalid = [null, [], {}, { kind: 'absent', bytes: 0 }, { kind: 'absent', sha256: desired.sha256 },
    { kind: 'file', bytes: -1, sha256: desired.sha256 },
    { kind: 'file', bytes: 0.5, sha256: desired.sha256 },
    { kind: 'file', bytes: Number.MAX_SAFE_INTEGER + 1, sha256: desired.sha256 },
    { kind: 'file', bytes: 0, sha256: 'bad PRIVATE_FIXTURE_ERROR' },
    { kind: 'file', bytes: 0, sha256: desired.sha256.toUpperCase() },
    { kind: 'unknown', bytes: 0, sha256: desired.sha256 }];
  const check = error => error.code === 'FILE_STATE_FACT_INVALID' &&
    !error.message.includes('PRIVATE_FIXTURE_ERROR');
  for (const bad of invalid) {
    assert.throws(() => compareObservedFileState(bad, expected), check);
    assert.throws(() => compareObservedFileState(desired, { before: bad, desired }), check);
    assert.throws(() => compareObservedFileState({ kind: 'unavailable' }, { before, desired: bad }), check);
  }
  for (const bad of [null, [], {}]) assert.throws(() => compareObservedFileState(desired, bad), check);
});

test('comparison accepts frozen data facts without mutating them or evaluating accessor values', () => {
  const snapshot = JSON.stringify(expected);
  assert.equal(compareObservedFileState(Object.freeze({ ...desired }), expected).desiredMatches, true);
  assert.equal(JSON.stringify(expected), snapshot);
  let calls = 0;
  const accessor = { get kind() { calls++; throw Error('ACCESSOR_MUST_NOT_RUN'); } };
  assert.throws(() => compareObservedFileState(accessor, expected), { code: 'FILE_STATE_FACT_INVALID' });
  assert.equal(calls, 0);
});

test('existing confined artifact hashes compose into before and desired comparisons on own files', t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-file-facts-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bytes = Buffer.from('new own artifact bytes\n'), ref = 'artifact.bin';
  fs.writeFileSync(path.join(root, ref), bytes);
  const profile = { root, resolvedArtifactRoots: [{ declared: root, real: root }] };
  const desired = file(bytes), observed = hashConfinedArtifact(profile, ref);
  assert.deepEqual(compareObservedFileState({ kind: 'file', ...observed }, { before, desired }),
    { observedKind: 'file', desiredMatches: true, preimageMatches: false });
  assert.deepEqual(fs.readFileSync(path.join(root, ref)), bytes);
});
