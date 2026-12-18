import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeSourceProject } from '../src/profile.mjs';
import { ShiftError } from '../src/errors.mjs';
import { safeDiagnostic } from '../src/platform-primitives.mjs';

const fixtureParent = fileURLToPath(new URL('../../fixtures/', import.meta.url));
function fixture(t) {
  fs.mkdirSync(fixtureParent, { recursive: true });
  const root = fs.mkdtempSync(path.join(fixtureParent, 'known-outcome-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: false }));
  return root;
}
function publishedFailure(t, failure) {
  const root = fixture(t);
  let caught, callbacks = 0;
  try {
    initializeSourceProject(root, { id: 'known-outcome' }, undefined, {
      prepareProfile() { callbacks++; throw failure; },
    });
  } catch (error) { caught = error; }
  assert.equal(callbacks, 1);
  assert.equal(caught, failure, 'the original error remains the operation handle');
  const file = path.join(root, '.nomera-shift', 'profile.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')),
    { schemaVersion: 1, kind: 'source-only', projectId: 'known-outcome' });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['profile.json']);
  assert.equal(caught.details.effect, 'committed');
  assert.equal(caught.details.published, true);
  assert.equal(caught.result.publication.published, true);
  assert.equal(caught.result.profileFile, file);
  return caught;
}
function bounded(error, maxBytes) {
  const report = safeDiagnostic(error, { maxBytes });
  const raw = JSON.stringify(report);
  assert.ok(Buffer.byteLength(raw, 'utf8') <= maxBytes);
  assert.equal(Object.hasOwn(report, 'result'), false);
  assert.equal(Object.hasOwn(report, 'stack'), false);
  assert.equal(Object.hasOwn(report, 'cause'), false);
  assert.equal(raw.includes('private-test-token'), false);
  return report;
}

test('ordinary source initialization publishes a usable profile without a task store', t => {
  const root = fixture(t);
  const profile = initializeSourceProject(root, { id: 'ordinary-control' });
  assert.equal(profile.projectId, 'ordinary-control');
  assert.equal(profile.kind, 'source-only');
  assert.equal(Object.isFrozen(profile), true);
  assert.deepEqual(fs.readdirSync(path.join(root, '.nomera-shift')), ['profile.json']);
});

test('a domain refusal after publication retains its committed diagnostic control', t => {
  const error = publishedFailure(t, new ShiftError('PROFILE_PROVIDER_REFUSED', 'The selected service refused.'));
  const report = bounded(error, 128);
  assert.equal(report.code, 'PROFILE_PROVIDER_REFUSED');
  assert.equal(report.effect, 'committed');
});

test('an ordinary error after publication retains its committed effect in bounded diagnostics', t => {
  const original = new Error('private-test-token: post-publication service failure');
  original.details = { password: 'private-test-token', receiptId: 'receipt-001' };
  const error = publishedFailure(t, original);
  const knownResult = error.result, knownDetails = error.details;
  const reports = [128, 512, 2048].map(maxBytes => ({ maxBytes, report: bounded(error, maxBytes) }));
  t.diagnostic(JSON.stringify({ published: error.result.publication.published,
    storedEffect: error.details.effect, reports }));
  assert.equal(error.result, knownResult);
  assert.equal(error.details, knownDetails);
  assert.equal(error.message, 'private-test-token: post-publication service failure');
  for (const { report } of reports) {
    assert.equal(report.code, 'INTERNAL_ERROR');
    assert.equal(report.effect, 'committed');
    assert.equal(report.receiptId, 'receipt-001');
  }
});

test('an oversized ordinary-error identity is omitted explicitly without losing the committed effect', t => {
  const original = new Error('private-test-token');
  original.details = { receiptId: 'receipt-' + 'x'.repeat(200) };
  const error = publishedFailure(t, original);
  const report = bounded(error, 128);
  t.diagnostic(JSON.stringify({ published: true, report }));
  assert.equal(report.code, 'INTERNAL_ERROR');
  assert.equal(report.effect, 'committed');
  assert.equal(report.detailsOmitted, true);
  assert.equal(Object.hasOwn(report, 'receiptId'), false);
  assert.equal(error.details.receiptId, 'receipt-' + 'x'.repeat(200));
});

test('a real filesystem failure before publication does not acquire a committed effect', t => {
  const root = fixture(t);
  const missing = path.join(root, 'missing-project');
  let error;
  try { initializeSourceProject(missing, { id: 'not-created' }); } catch (caught) { error = caught; }
  assert.ok(error instanceof Error);
  assert.equal(error.code, 'ENOENT');
  assert.equal(fs.existsSync(missing), false);
  const report = bounded(error, 128);
  assert.equal(report.code, 'INTERNAL_ERROR');
  assert.equal(Object.hasOwn(report, 'effect'), false);
  assert.equal(Object.hasOwn(report, 'committed'), false);
  assert.equal(Object.hasOwn(report, 'receiptId'), false);
});
