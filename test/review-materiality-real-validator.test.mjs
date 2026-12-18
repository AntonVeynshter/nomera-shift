import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openStore } from '../src/store.mjs';
import { inspectTaskReviewEvidence, validateTaskVerification } from '../src/verification.mjs';

const context = (actor, task) => ({
  requestId: randomUUID(), actor,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});

const renewalContext = (actor, task) => ({
  ...context(actor, task), expectedRenewalNumber: task.assignment.renewalNumber,
});

// Read state only after a fresh mutation; retain its short receipt for replay.
function taskAfter(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.id, receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

const BODY = 'Actual review evidence A\n';

function fixture(t, requiresAuthorAcceptance = false) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-real-materiality-')));
  const actor = { sessionUuid: randomUUID(), name: 'Task holder' };
  const reviewer = { sessionUuid: randomUUID(), name: 'Admitted reviewer' };
  const artifact = path.join(root, 'review.txt'), dbPath = path.join(root, 'coordination.sqlite');
  fs.writeFileSync(artifact, BODY);
  let time = 2000000000000, validations = 0;
  const profile = {
    projectId: 'real-materiality-fixture', root, privateRoot: path.join(root, '.nomera-shift'),
    resolvedArtifactRoots: [{ declared: root, real: root }],
    acceptance: { technicalAcceptance: 'current-holder', manualReviewerSessionIds: [reviewer.sessionUuid] },
  };
  const store = openStore({
    adapter: 'sqlite', dbPath, initialize: true, projectId: profile.projectId,
    leaseMs: 10000, now: () => time,
    authorize: ({ action, actor: caller }) => {
      if (action === 'technical_review') return caller.sessionUuid === reviewer.sessionUuid;
      if (['edit', 'finish'].includes(action)) return caller.sessionUuid === actor.sessionUuid;
      return undefined;
    },
    inspectReviewEvidence: argument => inspectTaskReviewEvidence(profile, argument),
    verifyEvidence: argument => {
      validations++;
      return validateTaskVerification(profile, argument);
    },
  });
  t.after(() => {
    const errors = [];
    try { store.close(); } catch (error) { errors.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Real-materiality fixture cleanup failed.');
  });
  assert.equal(fs.readFileSync(dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  let task = taskAfter(store, store.createTask({
    title: 'Review an actual confined artifact', resource: 'materiality-resource',
    nextAction: 'Review evidence and finish.',
    acceptance: { criterion: { type: 'manual', description: 'The file demonstrates the agreed result.' },
      requiresAuthorAcceptance },
  }, context(actor)));
  task = taskAfter(store, store.claimTask(task.id, {}, context(actor, task)));
  const review = store.reviewTask(task.id, {
    decision: 'accepted', artifactRef: 'review.txt', rationale: 'Inspected the actual confined evidence file.',
  }, context(reviewer, task));
  const reviewedTask = taskAfter(store, review);
  const record = reviewedTask.currentTechnicalReview, receipt = store.getRequest(review.requestId);
  return { store, actor, artifact, task: reviewedTask, record, receipt, review,
    advance: delta => { time += delta; }, validations: () => validations };
}

function finish(f, task) {
  const result = f.store.finishTask(task.id, { verification: { ref: f.record.ref } }, context(f.actor, task));
  const finished = taskAfter(f.store, result);
  assert.equal(finished.state, task.acceptance.requiresAuthorAcceptance ? 'awaiting_author' : 'completed');
  assert.equal(finished.lastVerified.verification.ref, f.record.ref);
  assert.deepEqual(f.store.getRequest(f.review.requestId), f.receipt, 'The authoritative review receipt stays immutable.');
  assert.deepEqual(finished.currentTechnicalReview, f.record);
  assert.equal(f.validations(), 1, 'The real production validator was called.');
}

for (const requiresAuthorAcceptance of [false, true]) {
  test('real validator completes an unchanged review; author-required=' + requiresAuthorAcceptance, t => {
    const f = fixture(t, requiresAuthorAcceptance);
    finish(f, f.task);
  });

  for (const neutral of ['note', 'title', 'renewal']) {
    test('real validator preserves review after neutral ' + neutral + '; author-required=' + requiresAuthorAcceptance, t => {
      const f = fixture(t, requiresAuthorAcceptance);
      let task = f.task;
      const events = f.store.events({ taskId: task.id });
      if (neutral === 'note') {
        task = taskAfter(f.store, f.store.commentTask(task.id, { text: 'Progress note; the criterion and evidence are unchanged.' },
          context(f.actor, task)));
      } else if (neutral === 'title') {
        task = taskAfter(f.store, f.store.editTask(task.id, { title: 'Clarified administrative title' }, context(f.actor, task)));
      } else {
        f.advance(100);
        task = taskAfter(f.store, f.store.renewTask(task.id, {
          progress: 'The same evidence is ready for completion.', evidence: 'review.txt',
        }, renewalContext(f.actor, task)));
      }
      if (neutral === 'renewal') {
        assert.equal(task.revision, f.task.revision);
        assert.equal(task.assignment.renewalNumber, f.task.assignment.renewalNumber + 1);
        assert.deepEqual(f.store.events({ taskId: task.id }), events);
      } else assert.equal(task.revision, f.task.revision + 1);
      assert.deepEqual(task.currentTechnicalReview, f.record);
      assert.deepEqual(f.store.getRequest(f.review.requestId), f.receipt);
      finish(f, task);
    });
  }
}

for (const field of ['criterion', 'resource']) {
  test('real verifier integration keeps ' + field + ' change-and-reversion invalidation', t => {
    const f = fixture(t), original = f.task;
    const change = field === 'criterion'
      ? { criterion: { type: 'manual', description: 'A different material requirement.' } }
      : { resource: 'different-materiality-resource' };
    const restore = field === 'criterion' ? { criterion: original.acceptance.criterion } : { resource: original.resource };
    let task = taskAfter(f.store, f.store.editTask(original.id, change, context(f.actor, original)));
    task = taskAfter(f.store, f.store.editTask(task.id, restore, context(f.actor, task)));
    assert.equal(task.currentTechnicalReview ?? null, null);
    const request = context(f.actor, task), events = f.store.events({ taskId: task.id });
    assert.throws(() => f.store.finishTask(task.id, { verification: { ref: f.record.ref } }, request),
      { code: 'VERIFICATION_STALE' });
    assert.equal(f.validations(), 0, 'Store rejects the invalidated review before the evidence hook.');
    assert.deepEqual(f.store.getTask(task.id), task);
    assert.deepEqual(f.store.events({ taskId: task.id }), events);
    assert.equal(f.store.getRequest(request.requestId), null);
    assert.deepEqual(f.store.getRequest(f.review.requestId), f.receipt);
  });
}

test('real validator still rehashes same-size changed evidence', t => {
  const f = fixture(t);
  fs.writeFileSync(f.artifact, 'Actual review evidence B\n');
  assert.equal(fs.statSync(f.artifact).size, f.record.artifact.bytes);
  const request = context(f.actor, f.task), events = f.store.events({ taskId: f.task.id });
  assert.throws(() => f.store.finishTask(f.task.id, { verification: { ref: f.record.ref } }, request),
    { code: 'ARTIFACT_HASH_MISMATCH' });
  assert.equal(f.validations(), 1);
  assert.deepEqual(f.store.getTask(f.task.id), f.task);
  assert.deepEqual(f.store.events({ taskId: f.task.id }), events);
  assert.equal(f.store.getRequest(request.requestId), null);
  assert.deepEqual(f.store.getRequest(f.review.requestId), f.receipt);
});
