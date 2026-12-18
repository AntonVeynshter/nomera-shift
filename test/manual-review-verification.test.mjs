import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { inspectTaskReviewEvidence, validateTaskVerification, verifyTaskCriterion } from '../src/verification.mjs';

const HOLDER = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'holder' };
const REVIEWER = { sessionUuid: '22222222-2222-4222-8222-222222222222', name: 'reviewer' };
const TEXT = 'The evidence demonstrates the agreed result.';
const BODY = 'Reviewed evidence A\n';
const ARTIFACT = 'artifacts/result.txt';
const sha = value => createHash('sha256').update(value).digest('hex');
const code = expected => error => error?.code === expected;

function fixture(t, criterion = TEXT, criterionJson = JSON.stringify(TEXT)) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-review-verification-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const declared = path.join(root, 'artifacts');
  fs.mkdirSync(declared);
  const file = path.join(root, ARTIFACT);
  fs.writeFileSync(file, BODY);
  const profile = {
    projectId: 'review-verification-fixture', root, privateRoot: path.join(root, '.nomera-shift'),
    resolvedArtifactRoots: [{ declared, real: fs.realpathSync.native(declared) }],
    acceptance: { technicalAcceptance: 'current-holder', manualReviewerSessionIds: [REVIEWER.sessionUuid] },
  };
  const task = {
    id: 'manual-task', revision: 8, state: 'in_progress', acceptance: { criterion },
    assignment: { id: '33333333-3333-4333-8333-333333333333', generation: 2,
      holder: { ...HOLDER }, expiresAt: '2035-01-01T00:00:00.000Z' }, run: null,
  };
  return { root, file, profile, task, criterionJson, runJson: 'null' };
}

// A test double for the immutable record supplied by the store. Its authority
// is exercised separately by store tests; these tests check evidence validation.
function reviewRecord(f, reviewer = REVIEWER) {
  const input = { decision: 'accepted', rationale: 'Checked the artifact against the stored text.', artifactRef: ARTIFACT };
  const pins = inspectTaskReviewEvidence(f.profile, { task: { ...f.task, revision: 7 }, actor: reviewer, input });
  return {
    schemaVersion: 1, ref: 'review:verification-fixture', requestId: 'verification-fixture',
    projectId: f.profile.projectId, taskId: f.task.id, reviewer: { ...reviewer },
    decision: input.decision, rationale: input.rationale, reviewedAt: '2026-12-07T01:00:00.000Z',
    reviewedRevision: 7, committedRevision: 8, criterionSha256: sha(f.criterionJson),
    assignmentId: f.task.assignment.id, assignmentGeneration: f.task.assignment.generation,
    holderSessionUuid: HOLDER.sessionUuid, runId: f.task.run?.runId ?? null, runSha256: sha(f.runJson),
    artifact: { ref: pins.ref, realPath: pins.realPath, sha256: pins.sha256, bytes: pins.bytes },
  };
}

function argumentsFor(f, record) {
  return { task: f.task, actor: HOLDER, verification: { ref: record.ref }, reviewRecord: record };
}

test('manual evidence requires explicit reviewer admission and keeps existing artifact confinement', t => {
  const f = fixture(t);
  f.profile.acceptance.manualReviewerSessionIds = [];
  f.profile.acceptance.authorSessionIds = [HOLDER.sessionUuid];
  f.profile.policy = { coordinatorSessionUuids: [HOLDER.sessionUuid] };
  const args = { task: f.task, actor: HOLDER, input: { artifactRef: ARTIFACT } };
  assert.throws(() => inspectTaskReviewEvidence(f.profile, args), code('NOT_AUTHORIZED'));
  f.profile.acceptance.manualReviewerSessionIds = [HOLDER.sessionUuid];
  const pins = inspectTaskReviewEvidence(f.profile, args);
  assert.equal(pins.sha256, sha(BODY));
  assert.equal(pins.bytes, Buffer.byteLength(BODY));
  assert.equal(validateTaskVerification(f.profile, argumentsFor(f, reviewRecord(f, HOLDER))), true);
  assert.throws(() => inspectTaskReviewEvidence(f.profile,
    { ...args, input: { artifactRef: '../outside.txt' } }), code('ARTIFACT_OUTSIDE_ROOTS'));
  assert.equal(fs.existsSync(f.profile.privateRoot), false);
});

test('raw TEXT and manual object criteria consume their exact stored digest without sidecar verification files', t => {
  const cases = [
    [TEXT, JSON.stringify(TEXT)],
    [{ type: 'manual', description: TEXT }, JSON.stringify({ description: TEXT, type: 'manual' })],
  ];
  for (const [criterion, criterionJson] of cases) {
    const originalCriterion = structuredClone(criterion);
    const f = fixture(t, criterion, criterionJson);
    const record = reviewRecord(f);
    assert.equal(validateTaskVerification(f.profile, argumentsFor(f, record)), true);
    assert.equal(fs.existsSync(f.profile.privateRoot), false);
    assert.deepEqual(f.task.acceptance.criterion, originalCriterion);
  }
});

test('client input and the task projection cannot replace the store-resolved review record', t => {
  const f = fixture(t), record = reviewRecord(f);
  f.task.currentTechnicalReview = record;
  assert.throws(() => validateTaskVerification(f.profile, {
    task: f.task, actor: HOLDER, verification: { ref: record.ref, reviewRecord: record },
  }), code('VERIFICATION_RECORD_INVALID'));
  assert.throws(() => validateTaskVerification(f.profile, {
    ...argumentsFor(f, record), reviewRecord: { ...record, decision: 'rejected' },
    verification: { ref: record.ref, reviewRecord: record },
  }), code('EVIDENCE_UNVERIFIED'));
});

test('fresh validation checks the recorded reviewer against the loaded policy before reading evidence', t => {
  const f = fixture(t), record = reviewRecord(f);
  f.profile.acceptance.manualReviewerSessionIds = [HOLDER.sessionUuid];
  fs.unlinkSync(f.file);
  assert.throws(() => validateTaskVerification(f.profile, argumentsFor(f, record)), code('NOT_AUTHORIZED'));
});

test('raw criterion representation, strict revision and the full run snapshot stay bound', t => {
  const f = fixture(t), record = reviewRecord(f);
  f.task.acceptance.criterion = { type: 'manual', description: TEXT };
  assert.throws(() => validateTaskVerification(f.profile, argumentsFor(f, record)), code('VERIFICATION_STALE'));
  f.task.acceptance.criterion = TEXT;
  f.task.revision = 9;
  assert.throws(() => validateTaskVerification(f.profile, argumentsFor(f, record)), code('VERIFICATION_STALE'));
  f.task.revision = 8;
  f.task.run = { runId: 'existing-run', state: 'completed', outcome: { exitCode: 0 } };
  f.runJson = '{"outcome":{"exitCode":0},"runId":"existing-run","state":"completed"}';
  const withRun = reviewRecord(f);
  assert.equal(validateTaskVerification(f.profile, argumentsFor(f, withRun)), true);
  f.task.run.outcome.exitCode = 1;
  assert.throws(() => validateTaskVerification(f.profile, argumentsFor(f, withRun)), code('VERIFICATION_STALE'));
});

test('manual finish validation rehashes same-size changed bytes and reapplies configured artifact roots', t => {
  const f = fixture(t), record = reviewRecord(f);
  fs.writeFileSync(f.file, 'Reviewed evidence B\n');
  assert.equal(fs.statSync(f.file).size, record.artifact.bytes);
  assert.throws(() => validateTaskVerification(f.profile, argumentsFor(f, record)), code('ARTIFACT_HASH_MISMATCH'));
  fs.writeFileSync(f.file, BODY);
  const other = path.join(f.root, 'other-artifacts');
  fs.mkdirSync(other);
  f.profile.resolvedArtifactRoots = [{ declared: other, real: fs.realpathSync.native(other) }];
  assert.throws(() => validateTaskVerification(f.profile, argumentsFor(f, record)), code('ARTIFACT_OUTSIDE_ROOTS'));
});

test('ordinary SHA verification still uses its existing record path without reviewer admission', t => {
  const f = fixture(t);
  f.profile.acceptance.manualReviewerSessionIds = [];
  f.task.acceptance.criterion = { type: 'sha256', artifact: ARTIFACT,
    expectedSha256: sha(BODY), description: 'Exact artifact bytes.' };
  const verification = verifyTaskCriterion(f.profile, f.task, HOLDER);
  assert.equal(verification.kind, 'technical-sha256');
  assert.equal(validateTaskVerification(f.profile,
    { task: f.task, actor: HOLDER, verification: { ref: verification.ref } }), true);
});

test('the review protocol rejects blank or absent manual text without normalizing stored criteria', t => {
  const f = fixture(t), accepted = reviewRecord(f);
  // Object keys are deliberately in canonical order for independent digest pins.
  const invalid = ['', ' \t\n', { type: 'manual' },
    { description: '', type: 'manual' }, { description: ' \t ', type: 'manual' },
    { description: 17, type: 'manual' }, { text: TEXT, type: 'manual' }];
  for (const criterion of invalid) {
    const original = JSON.stringify(criterion);
    f.task.acceptance.criterion = criterion;
    assert.throws(() => inspectTaskReviewEvidence(f.profile, {
      task: f.task, actor: REVIEWER, input: { artifactRef: ARTIFACT },
    }), code('INVALID_MANUAL_CRITERION'));
    const record = { ...accepted, criterionSha256: sha(original) };
    assert.throws(() => validateTaskVerification(f.profile, argumentsFor(f, record)),
      code('INVALID_MANUAL_CRITERION'));
    assert.equal(JSON.stringify(f.task.acceptance.criterion), original);
  }
});

test('manual review consumes historical lexical digests for nested integer-like criterion keys', t => {
  const criterion = {
    type: 'manual', description: TEXT,
    metadata: { '2': 'second', '10': 'tenth' },
    checks: [{ '9': 'nine', '11': 'eleven', '01': 'leading' }],
  };
  // Independently pinned historical wire representation, not the verifier's serializer.
  const criterionJson = '{"checks":[{"01":"leading","11":"eleven","9":"nine"}],"description":' +
    JSON.stringify(TEXT) + ',"metadata":{"10":"tenth","2":"second"},"type":"manual"}';
  const f = fixture(t, criterion, criterionJson);
  const record = reviewRecord(f);
  assert.equal(validateTaskVerification(f.profile, argumentsFor(f, record)), true);
  f.task.acceptance.criterion.metadata['2'] = 'changed';
  assert.throws(() => validateTaskVerification(f.profile, argumentsFor(f, record)), code('VERIFICATION_STALE'));
});

test('manual review consumes historical lexical digests for nested integer-like run keys', t => {
  const f = fixture(t);
  f.task.run = { runId: 'existing-run', state: 'completed',
    outcome: { exitCode: 0, steps: { '2': 'second', '10': 'tenth' } } };
  f.runJson = '{"outcome":{"exitCode":0,"steps":{"10":"tenth","2":"second"}},"runId":"existing-run","state":"completed"}';
  const record = reviewRecord(f);
  assert.equal(validateTaskVerification(f.profile, argumentsFor(f, record)), true);
  f.task.run.outcome.steps['10'] = 'changed';
  assert.throws(() => validateTaskVerification(f.profile, argumentsFor(f, record)), code('VERIFICATION_STALE'));
});
