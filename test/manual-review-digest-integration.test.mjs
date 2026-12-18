import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openStore } from '../src/store.mjs';
import { inspectTaskReviewEvidence, validateTaskVerification } from '../src/verification.mjs';


test('a reopened store finishes an independently reviewed numeric-key criterion through the real verifier', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-review-digest-')));
  const artifacts = path.join(root, 'artifacts');
  fs.mkdirSync(artifacts);
  fs.writeFileSync(path.join(artifacts, 'review.txt'), 'Independent fixture review.\n');
  const holder = { sessionUuid: randomUUID(), name: 'fixture-holder' };
  const reviewer = { sessionUuid: randomUUID(), name: 'fixture-reviewer' };
  const profile = {
    projectId: 'review-digest-integration', root, privateRoot: path.join(root, '.nomera-shift'),
    resolvedArtifactRoots: [{ declared: artifacts, real: fs.realpathSync.native(artifacts) }],
    acceptance: { technicalAcceptance: 'current-holder', manualReviewerSessionIds: [reviewer.sessionUuid] },
  };
  const handles = [];
  t.after(() => {
    for (const handle of handles) { try { handle.close(); } catch {} }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const settings = {
    dbPath: path.join(root, 'store.sqlite'), projectId: profile.projectId,
    leaseMs: 300000,
    authorize: ({ action, actor }) => {
      if (action === 'technical_review') return actor.sessionUuid === reviewer.sessionUuid;
      if (action === 'finish') return actor.sessionUuid === holder.sessionUuid;
      return undefined;
    },
    inspectReviewEvidence: args => inspectTaskReviewEvidence(profile, args),
    verifyEvidence: args => validateTaskVerification(profile, args),
  };
  const context = (actor, task) => ({
    requestId: randomUUID(), actor,
    ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
      assignmentGeneration: task.assignmentGeneration } : {}),
  });
  const store = openStore({ ...settings, initialize: true });
  handles.push(store);
  const criterion = {
    type: 'manual', description: 'The independent evidence confirms both numbered milestones.',
    metadata: { '2': 'second', '10': 'tenth' },
  };
  const created = store.createTask({
    title: 'Numeric-key acceptance fixture', acceptance: { criterion },
  }, context(holder));
  const initial = store.getTask(created.target.id);
  assert.equal(initial.revision, created.revision);
  const claim = store.claimTask(initial.id, {}, context(holder, initial));
  const claimed = store.getTask(initial.id);
  assert.equal(claimed.revision, claim.revision);
  const reviewed = store.reviewTask(claimed.id, {
    decision: 'accepted', rationale: 'Both numbered fixture milestones were checked.',
    artifactRef: 'artifacts/review.txt',
  }, context(reviewer, claimed));
  const reviewRef = reviewed.result.reviewRef;
  assert.equal(reviewRef, 'review:' + reviewed.requestId);
  assert.equal(Object.hasOwn(reviewed, 'task'), false);
  store.close();

  // Resolve the permanent technical review event in a new handle, not a synthetic
  // review projection supplied to the verifier by this test.
  const resumed = openStore(settings);
  handles.push(resumed);
  const current = resumed.getTask(claimed.id);
  assert.equal(current.revision, reviewed.revision);
  const events = resumed.events({ taskId: current.id }).items;
  const review = events.find(event => event.seq === reviewed.eventSeq);
  assert.equal(review.action, 'technical_review');
  assert.equal(review.details.requestId, reviewed.requestId);
  assert.deepEqual(review.details.technicalReview, current.currentTechnicalReview);
  assert.equal(current.currentTechnicalReview.requestDigest, reviewed.digest);
  assert.deepEqual(current.acceptance.criterion, criterion);
  const finished = resumed.finishTask(current.id, {
    verification: { ref: reviewRef },
  }, context(holder, current));
  const completed = resumed.getTask(current.id);
  assert.equal(completed.revision, finished.revision);
  assert.equal(completed.state, 'completed');
  assert.equal(completed.evidence, reviewRef);
  assert.deepEqual(completed.acceptance.criterion, criterion);
});
