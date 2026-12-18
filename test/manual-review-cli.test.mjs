import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';
import { normalizeManualReviewerSessionIds, isManualReviewer, isManualCriterion, assertManualCriterion } from '../src/manual-review-policy.mjs';
import { beadsOptions } from './support/beads.mjs';

const HOLDER = 'a1111111-1111-4111-8111-111111111111';

test('manual reviewer policy is explicit, case-normalized, strict and bounded', () => {
  const unrelatedGrants = { acceptance: { authorSessionIds: [HOLDER] },
    policy: { coordinatorSessionUuids: [HOLDER] }, role: 'reviewer', holderSessionUuid: HOLDER };
  assert.deepEqual(normalizeManualReviewerSessionIds(undefined), []);
  assert.equal(isManualReviewer(unrelatedGrants, HOLDER), false);
  assert.equal(isManualReviewer({ acceptance: { manualReviewerSessionIds: [] } }, HOLDER), false);
  assert.deepEqual(normalizeManualReviewerSessionIds([HOLDER.toUpperCase()]), [HOLDER]);
  assert.equal(isManualReviewer({ acceptance: { manualReviewerSessionIds: [HOLDER.toUpperCase()] } }, HOLDER), true);
  assert.equal(isManualReviewer({ acceptance: { manualReviewerSessionIds: [HOLDER] } }, HOLDER + '\n'), false);
  for (const raw of [null, {}, false, HOLDER, [null], ['not-a-uuid'], [HOLDER + '\n'],
    [HOLDER, HOLDER.toUpperCase()]]) {
    assert.throws(() => normalizeManualReviewerSessionIds(raw),
      error => error.code === 'INVALID_MANUAL_REVIEW_POLICY');
    assert.equal(isManualReviewer({ acceptance: { manualReviewerSessionIds: raw } }, HOLDER), false);
  }
  const ids = Array.from({ length: 257 }, (_, i) =>
    i.toString(16).padStart(8, '0') + '-0000-4000-8000-000000000000');
  assert.equal(normalizeManualReviewerSessionIds(ids.slice(0, 256)).length, 256);
  assert.throws(() => normalizeManualReviewerSessionIds(ids),
    error => error.code === 'INVALID_MANUAL_REVIEW_POLICY');
});

test('manual review requires nonblank stored text without rewriting its bytes', () => {
  const text = '  Review the agreed result.\n';
  const object = { type: 'manual', description: text };
  assert.equal(assertManualCriterion(text), text);
  assert.equal(assertManualCriterion(object), object);
  for (const criterion of ['', ' \t\n', { type: 'manual' },
    { type: 'manual', description: '' }, { type: 'manual', description: ' \n' },
    { type: 'manual', description: 1 }]) {
    assert.equal(isManualCriterion(criterion), true);
    assert.throws(() => assertManualCriterion(criterion),
      error => error.code === 'INVALID_MANUAL_CRITERION');
  }
});

test('public CLI requires explicit manual admission and replays one accepted holder review before finish', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-manual-review-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const initialized = initializeProject(root, { id: 'manual-review-cli', ...beadsOptions() });
  openStore({ dbPath: initialized.dbPath, projectId: initialized.projectId, initialize: true }).close();
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const configure = (manualReviewerSessionIds) => {
    const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    profile.acceptance = { ...profile.acceptance, authorSessionIds: [HOLDER] };
    if (manualReviewerSessionIds === undefined) delete profile.acceptance.manualReviewerSessionIds;
    else profile.acceptance.manualReviewerSessionIds = manualReviewerSessionIds;
    profile.policy = { ...profile.policy, coordinatorSessionUuids: [HOLDER] };
    fs.writeFileSync(profileFile, JSON.stringify(profile));
  };
  const call = async (args) => {
    const result = await runCLI(args, { cwd: root,
      env: { NOMERA_SHIFT_SESSION_ID: HOLDER, NOMERA_SHIFT_AGENT: 'Explicitly admitted holder' } });
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    return { exitCode: result.exitCode, ...JSON.parse(result.output) };
  };
  configure(undefined);
  const blank = await call(['task', 'create', '--id', 'blank-manual', '--title', 'Empty manual fixture',
    '--acceptance', '   ', '--request-id', 'manual-blank-create']);
  assert.equal(blank.ok, false, JSON.stringify(blank));
  assert.equal(blank.error.code, 'INVALID_MANUAL_CRITERION');
  const created = await call(['task', 'create', '--id', 'manual-task', '--title', 'Manual fixture',
    '--acceptance', 'The agreed artifact should explain the observed result.',
    '--next', 'Review the fixture artifact', '--request-id', 'manual-create']);
  assert.equal(created.ok, true, JSON.stringify(created));
  const claimed = await call(['task', 'claim', 'manual-task', '--request-id', 'manual-claim',
    '--revision', String(created.revision), '--generation', '0']);
  assert.equal(claimed.ok, true, JSON.stringify(claimed));
  const claimedView = await call(['task', 'show', 'manual-task']);
  assert.equal(claimedView.ok, true, JSON.stringify(claimedView));
  assert.equal(claimedView.task.revision, claimed.revision);

  const artifact = path.join(root, 'manual-evidence.txt');
  const artifactBytes = Buffer.from('The fixture artifact explains its observed result.\n');
  fs.writeFileSync(artifact, artifactBytes);
  const review = ['task', 'review', 'manual-task', '--decision', 'accepted',
    '--artifact', 'manual-evidence.txt', '--reason', 'Inspected the evidence against the existing text criterion.',
    '--revision', String(claimed.revision), '--assignment', claimedView.task.assignment.id,
    '--generation', String(claimedView.task.generation)];
  const denied = await call([...review, '--request-id', 'manual-denied']);
  assert.equal(denied.ok, false, JSON.stringify(denied));
  assert.equal(denied.error.code, 'NOT_AUTHORIZED');
  configure([HOLDER, HOLDER.toUpperCase()]);
  const malformedPolicy = await call([...review, '--request-id', 'manual-malformed-policy']);
  assert.equal(malformedPolicy.error.code, 'INVALID_MANUAL_REVIEW_POLICY');

  configure([HOLDER.toUpperCase()]);
  const reviewArgs = [...review, '--request-id', 'manual-review-once'];
  const accepted = await call(reviewArgs);
  assert.equal(accepted.ok, true, JSON.stringify(accepted));
  assert.equal(accepted.reviewRef, 'review:manual-review-once');
  assert.equal(accepted.reviewDecision, 'accepted');
  assert.equal(accepted.revision, claimed.revision + 1);
  const reviewedView = await call(['task', 'show', 'manual-task']);
  assert.equal(reviewedView.ok, true, JSON.stringify(reviewedView));
  assert.equal(reviewedView.task.revision, accepted.revision);
  assert.equal(reviewedView.task.assignment.id, claimedView.task.assignment.id);

  // A committed lost-reply replay returns the same judgment without reading
  // the artifact again. Fresh finish still rechecks the restored exact bytes.
  fs.unlinkSync(artifact);
  const replay = await call(reviewArgs);
  assert.equal(replay.ok, true, JSON.stringify(replay));
  assert.equal(replay.replayed, true);
  assert.equal(replay.reviewRef, accepted.reviewRef);
  assert.equal(replay.revision, accepted.revision);
  fs.writeFileSync(artifact, artifactBytes);
  const finished = await call(['task', 'finish', 'manual-task',
    '--evidence', accepted.reviewRef, '--request-id', 'manual-finish',
    '--revision', String(accepted.revision), '--assignment', reviewedView.task.assignment.id,
    '--generation', String(reviewedView.task.generation)]);
  assert.equal(finished.ok, true, JSON.stringify(finished));
  const finishedView = await call(['task', 'show', 'manual-task']);
  assert.equal(finishedView.ok, true, JSON.stringify(finishedView));
  assert.equal(finishedView.task.revision, finished.revision);
  assert.equal(finishedView.task.state, 'completed');
});
