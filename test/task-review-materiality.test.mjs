import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { openStore } from '../src/store.mjs';

const person = name => ({ sessionUuid: randomUUID(), name });
const context = (actor, task) => ({
  actor, requestId: randomUUID(),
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

const verification = task => ({ verification: { ref: task.currentTechnicalReview.ref } });

function fixture(t) {
  const directory = fs.mkdtempSync(join(tmpdir(), 'shift-review-materiality-'));
  const holder = person('holder'), reviewer = person('reviewer');
  const bytes = Buffer.from('The original review of the unchanged work.\n');
  const realPath = join(directory, 'review.txt');
  fs.writeFileSync(realPath, bytes);
  const artifact = { ref: 'fixture:review', realPath, bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex') };
  let clock = 2000000000000, store, verifications = 0;
  t.after(() => {
    try { store?.close(); }
    finally { fs.rmSync(directory, { recursive: true, force: true }); }
  });

  // Keep the established evidence-inspector seam; task state, history and
  // request receipts use the real temporary SQLite authority.
  const dbPath = join(directory, 'coordination.sqlite');
  store = openStore({ adapter: 'sqlite', dbPath, projectId: 'review-materiality-fixture',
    initialize: true, leaseMs: 10000, now: () => clock,
    authorize: ({ action, actor }) => action === 'technical_review'
      ? actor.sessionUuid === reviewer.sessionUuid : true,
    inspectReviewEvidence: () => ({ ...artifact }),
    verifyInspection: () => true,
    verifyEvidence: ({ verification: proof, reviewRecord }) => {
      verifications++;
      return fs.readFileSync(realPath).equals(bytes) &&
        proof?.ref === reviewRecord?.ref && reviewRecord?.artifact.sha256 === artifact.sha256;
    },
  });
  assert.equal(fs.readFileSync(dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const created = taskAfter(store, store.createTask({ title: 'Review the declared work',
    acceptance: 'The declared work matches the unchanged review.' }, context(holder)));
  const task = taskAfter(store, store.claimTask(created.id, {}, context(holder, created)));
  const reviewInput = { decision: 'accepted', artifactRef: artifact.ref,
    rationale: 'Checked the declared work.' };
  return { store, holder, reviewer, task, reviewInput, artifact, bytes,
    now: () => clock, advance: ms => { clock += ms; },
    verificationCount: () => verifications };
}

const durable = (store, id) => ({
  task: store.getTask(id), events: store.events({ taskId: id, limit: 1000 }).items,
});
function refused(f, task, actor, method, input, code) {
  const before = durable(f.store, task.id);
  const request = method === 'renewTask' ? renewalContext(actor, task) : context(actor, task);
  assert.throws(() => f.store[method](task.id, input, request), { code });
  assert.deepEqual(durable(f.store, task.id), before, 'A refusal must not write task or history.');
  assert.equal(f.store.getRequest(request.requestId), null);
  assert.equal(f.verificationCount(), 0, 'An ownership refusal must precede evidence verification.');
}
function sameMaterial(f, task, reviewed, receipt) {
  for (const key of ['acceptance', 'evidence', 'lastVerified', 'lastConfirmed', 'run', 'currentTechnicalReview']) {
    assert.deepEqual(task[key], reviewed.task[key], key + ' remains unchanged.');
  }
  assert.deepEqual(fs.readFileSync(f.artifact.realPath), f.bytes);
  assert.deepEqual(f.store.getRequest(reviewed.requestId), receipt);
}

for (const reviewAfterExpiry of [false, true]) {
  const timing = reviewAfterExpiry ? 'at the expiry boundary' : 'before expiry';
  test('a review recorded ' + timing + ' survives neutral notes but cannot cross ownership takeover', t => {
    const f = fixture(t), originalAssignment = structuredClone(f.task.assignment);
    if (reviewAfterExpiry) f.advance(10000);
    const reviewContext = context(f.reviewer, f.task);
    const reviewReceipt = f.store.reviewTask(f.task.id, f.reviewInput, reviewContext);
    const reviewed = { receipt: reviewReceipt, requestId: reviewReceipt.requestId,
      task: taskAfter(f.store, reviewReceipt) };
    const receipt = f.store.getRequest(reviewContext.requestId);
    let task = reviewed.task;
    assert.deepEqual(task.assignment, originalAssignment, 'A review must not renew the assignment.');
    task = taskAfter(f.store, f.store.commentTask(task.id,
      { kind: 'note', text: 'The reviewed work is unchanged.' }, context(f.holder, task)));
    sameMaterial(f, task, reviewed, receipt);
    assert.deepEqual(task.assignment, originalAssignment, 'A neutral note must not renew the assignment.');

    if (!reviewAfterExpiry) {
      f.advance(1000);
      const beforeRenewal = task, eventsBeforeRenewal = f.store.events({ taskId: task.id });
      const oldExpiry = Date.parse(task.assignment.expiresAt);
      const renewed = f.store.renewTask(task.id,
        { progress: 'Continue the same work.', evidence: 'fixture:progress-checkpoint' },
        renewalContext(f.holder, task));
      task = taskAfter(f.store, renewed);
      assert.ok(Date.parse(task.assignment.expiresAt) > oldExpiry);
      sameMaterial(f, task, reviewed, receipt);
      assert.equal(task.revision, beforeRenewal.revision);
      assert.equal(task.assignment.renewalNumber, beforeRenewal.assignment.renewalNumber + 1);
      assert.equal(task.assignment.progress, 'Continue the same work.');
      assert.equal(task.assignment.evidence, 'fixture:progress-checkpoint');
      assert.equal(renewed.eventSeq, null);
      assert.equal(renewed.result.renewalNumber, task.assignment.renewalNumber);
      assert.equal(renewed.result.expiresAt, task.assignment.expiresAt);
      assert.deepEqual(f.store.events({ taskId: task.id }), eventsBeforeRenewal);
      f.advance(Date.parse(task.assignment.expiresAt) - f.now());
    }

    assert.equal(Date.parse(task.assignment.expiresAt), f.now());
    const oldProof = verification(reviewed.task);
    refused(f, task, f.holder, 'finishTask', oldProof, 'ASSIGNMENT_EXPIRED');
    refused(f, task, f.holder, 'renewTask',
      { progress: 'Late progress.', evidence: 'fixture:late-checkpoint' }, 'ASSIGNMENT_EXPIRED');

    const beforeReplay = durable(f.store, task.id);
    assert.deepEqual(f.store.reviewTask(task.id, f.reviewInput, reviewContext), reviewed.receipt);
    assert.deepEqual(durable(f.store, task.id), beforeReplay,
      'Replaying the historical review must not restore ownership or discard the neutral note.');
    assert.deepEqual(f.store.getRequest(reviewContext.requestId), receipt);

    const successor = person('successor');
    task = taskAfter(f.store, f.store.takeoverTask(task.id,
      { reason: 'The observed assignment expired.', nextAction: 'Review the new ownership before finishing.' },
      context(successor, task)));
    assert.notEqual(task.assignment.id, originalAssignment.id);
    assert.equal(task.assignment.holder.sessionUuid, successor.sessionUuid);
    assert.equal(task.assignmentGeneration, reviewed.task.assignmentGeneration + 1);
    assert.equal(task.assignment.generation, task.assignmentGeneration);
    assert.ok(Date.parse(task.assignment.expiresAt) > f.now());
    refused(f, task, successor, 'finishTask', oldProof, 'VERIFICATION_STALE');
    assert.deepEqual(f.store.getRequest(reviewContext.requestId), receipt);

    const fresh = taskAfter(f.store, f.store.reviewTask(task.id, f.reviewInput, context(f.reviewer, task)));
    assert.notEqual(fresh.currentTechnicalReview.ref, reviewed.task.currentTechnicalReview.ref);
    assert.equal(fresh.currentTechnicalReview.assignmentId, task.assignment.id);
    assert.equal(fresh.currentTechnicalReview.assignmentGeneration, task.assignmentGeneration);
    assert.deepEqual(fresh.assignment, task.assignment);
    task = taskAfter(f.store, f.store.commentTask(task.id,
      { kind: 'note', text: 'The successor has observed the new review.' }, context(successor, fresh)));
    const finished = taskAfter(f.store, f.store.finishTask(task.id, verification(fresh), context(successor, task)));
    assert.equal(finished.state, 'completed');
    assert.equal(f.verificationCount(), 1);
    assert.deepEqual(f.store.getRequest(reviewContext.requestId), receipt,
      'The first review remains immutable history after the successor completes.');
    assert.deepEqual(fs.readFileSync(f.artifact.realPath), f.bytes);
  });
}
