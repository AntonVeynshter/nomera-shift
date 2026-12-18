import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { openStore } from '../src/store.mjs';
import { inspectTaskReviewEvidence, validateTaskVerification } from '../src/verification.mjs';

const BODY = 'Actual review evidence A\n';
const person = name => ({ sessionUuid: randomUUID(), name, role: 'fixture' });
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

function fixture(t, { requiresAuthorAcceptance = false, resource = 'review-resource' } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-metadata-real-review-')));
  const holder = person('Task holder'), reviewer = person('Admitted reviewer'), coordinator = person('Coordinator');
  const artifact = path.join(root, 'review.txt'), dbPath = path.join(root, 'coordination.sqlite');
  fs.writeFileSync(artifact, BODY);
  let time = 2000000000000;
  const validations = [];
  const profile = {
    projectId: 'metadata-real-review-fixture', root, privateRoot: path.join(root, '.nomera-shift'),
    resolvedArtifactRoots: [{ declared: root, real: root }],
    acceptance: { technicalAcceptance: 'current-holder', manualReviewerSessionIds: [reviewer.sessionUuid] },
  };
  const store = openStore({
    adapter: 'sqlite', dbPath, initialize: true, projectId: profile.projectId,
    leaseMs: 10000, now: () => time,
    authorize: ({ action, actor, task }) => {
      if (action === 'technical_review') return actor.sessionUuid === reviewer.sessionUuid;
      if (action === 'edit') return actor.sessionUuid === holder.sessionUuid;
      if (action === 'finish') return actor.sessionUuid === task?.assignment?.holder?.sessionUuid;
      if (action === 'reassign') return actor.sessionUuid === coordinator.sessionUuid;
      return undefined;
    },
    inspectReviewEvidence: argument => inspectTaskReviewEvidence(profile, argument),
    verifyEvidence: argument => {
      validations.push(structuredClone(argument));
      return validateTaskVerification(profile, argument);
    },
  });
  t.after(() => {
    const errors = [];
    try { store.close(); } catch (error) { errors.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Metadata real-verifier fixture cleanup failed.');
  });
  assert.equal(fs.readFileSync(dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  let task = taskAfter(store, store.createTask({
    title: 'Review an actual confined artifact', source: 'fixture:original-source', resource,
    priority: 2, nextAction: 'Review evidence and finish.',
    acceptance: { criterion: { type: 'manual', description: 'The file demonstrates the agreed result.' },
      requiresAuthorAcceptance },
  }, context(holder)));
  task = taskAfter(store, store.claimTask(task.id, {}, context(holder, task)));
  const review = (current, decision = 'accepted') => {
    const receipt = store.reviewTask(current.id, {
      decision, artifactRef: 'review.txt', rationale: 'Inspected the actual confined evidence file.',
    }, context(reviewer, current));
    return { receipt, requestId: receipt.requestId, task: taskAfter(store, receipt) };
  };
  const reviewed = review(task);
  return { store, holder, reviewer, coordinator, artifact, profile, validations, review,
    task: reviewed.task, reviewed, record: reviewed.task.currentTechnicalReview,
    receipt: store.getRequest(reviewed.requestId), advance: ms => { time += ms; } };
}

function durable(store, taskId) {
  return { task: store.getTask(taskId), events: store.events({ limit: 1000 }).items };
}

function finish(f, task, actor = f.holder, reviewed = f.reviewed) {
  const record = reviewed.task.currentTechnicalReview, receipt = f.store.getRequest(reviewed.requestId);
  const count = f.validations.length, request = context(actor, task);
  const result = f.store.finishTask(task.id, { verification: { ref: record.ref } }, request);
  const finished = taskAfter(f.store, result);
  assert.equal(finished.state, task.acceptance.requiresAuthorAcceptance ? 'awaiting_author' : 'completed');
  assert.equal(finished.lastVerified.verification.ref, record.ref);
  assert.deepEqual(finished.currentTechnicalReview, record);
  assert.deepEqual(f.store.getRequest(reviewed.requestId), receipt, 'The original review receipt is immutable.');
  assert.deepEqual(f.store.getRequest(request.requestId).result, result);
  assert.equal(f.validations.length, count + 1, 'The real production validator was invoked.');
  const argument = f.validations.at(-1);
  assert.deepEqual(argument.task, task, 'The verifier receives the actual current task, not a rewritten revision.');
  assert.deepEqual(argument.reviewedTask, {
    projectId: reviewed.task.projectId, id: reviewed.task.id,
    revision: record.committedRevision, currentTechnicalReview: record,
  }, 'Historical review identity comes from the permanent event, without a task snapshot.');
  assert.deepEqual(argument.reviewRecord, record);
  return finished;
}

function refusedFinish(f, task, ref, code, actor = f.holder, expectedValidations = 0) {
  const request = context(actor, task), before = durable(f.store, task.id);
  const count = f.validations.length;
  assert.throws(() => f.store.finishTask(task.id, { verification: { ref } }, request), { code });
  assert.deepEqual(durable(f.store, task.id), before);
  assert.equal(f.store.getRequest(request.requestId), null);
  assert.equal(f.validations.length, count + expectedValidations);
  assert.deepEqual(f.store.getRequest(f.reviewed.requestId), f.receipt);
}

for (const requiresAuthorAcceptance of [false, true]) {
  test('real verifier consumes an unchanged authoritative review; author-required=' + requiresAuthorAcceptance, t => {
    const f = fixture(t, { requiresAuthorAcceptance });
    finish(f, f.task);
  });

  for (const neutral of ['metadata', 'note', 'renewal']) {
    test('real verifier preserves review after neutral ' + neutral + '; author-required=' + requiresAuthorAcceptance, t => {
      const f = fixture(t, { requiresAuthorAcceptance });
      let task = f.task;
      const events = f.store.events({ taskId: task.id });
      if (neutral === 'metadata') {
        task = taskAfter(f.store, f.store.editTask(task.id, {
          title: 'Clarified administrative title', source: '', priority: 0,
          nextAction: 'Finish the same reviewed work.', reason: 'Clarified metadata only.',
        }, context(f.holder, task)));
      } else if (neutral === 'note') {
        task = taskAfter(f.store, f.store.commentTask(task.id,
          { text: 'Progress note; the criterion and evidence are unchanged.' }, context(f.holder, task)));
      } else {
        f.advance(100);
        task = taskAfter(f.store, f.store.renewTask(task.id, {
          progress: 'The same evidence is ready.', evidence: 'review.txt',
          nextAction: 'Finish under the current lease.',
        }, renewalContext(f.holder, task)));
        assert.ok(Date.parse(task.assignment.expiresAt) > Date.parse(f.task.assignment.expiresAt));
      }
      if (neutral === 'renewal') {
        assert.equal(task.revision, f.task.revision);
        assert.equal(task.assignment.renewalNumber, f.task.assignment.renewalNumber + 1);
        assert.deepEqual(f.store.events({ taskId: task.id }), events);
      } else assert.equal(task.revision, f.task.revision + 1);
      assert.deepEqual(task.currentTechnicalReview, f.record);
      assert.deepEqual(task.acceptance, f.task.acceptance);
      assert.deepEqual(task.run, f.task.run);
      assert.equal(task.resource, f.task.resource);
      assert.equal(task.assignment.id, f.task.assignment.id);
      assert.equal(task.assignment.generation, f.task.assignment.generation);
      assert.deepEqual(f.store.getRequest(f.reviewed.requestId), f.receipt);
      finish(f, task);
    });
  }
}

test('real verifier rehashes same-size changed evidence after a neutral metadata edit', t => {
  const f = fixture(t);
  const task = taskAfter(f.store, f.store.editTask(f.task.id, { title: 'Clarified unchanged criterion.' },
    context(f.holder, f.task)));
  fs.writeFileSync(f.artifact, 'Actual review evidence B\n');
  assert.equal(fs.statSync(f.artifact).size, f.record.artifact.bytes);
  refusedFinish(f, task, f.record.ref, 'ARTIFACT_HASH_MISMATCH', f.holder, 1);
});

test('a newer real rejected review defeats the earlier acceptance and both receipts remain immutable', t => {
  const f = fixture(t), rejected = f.review(f.task, 'rejected');
  const rejectedReceipt = f.store.getRequest(rejected.requestId);
  assert.notEqual(rejected.task.currentTechnicalReview.ref, f.record.ref);
  assert.equal(rejected.task.currentTechnicalReview.decision, 'rejected');
  refusedFinish(f, rejected.task, f.record.ref, 'VERIFICATION_STALE');
  refusedFinish(f, rejected.task, rejected.task.currentTechnicalReview.ref, 'EVIDENCE_UNVERIFIED');
  assert.deepEqual(f.store.getRequest(rejected.requestId), rejectedReceipt);
  assert.deepEqual(f.store.getTask(rejected.task.id), rejected.task);
});

test('public resource binding makes an old review stale and cannot be used for change-and-revert', t => {
  const f = fixture(t, { resource: null });
  assert.equal(f.task.resource, null);
  const bound = taskAfter(f.store, f.store.bindResource(f.task.id, { resource: 'after-review-resource' },
    context(f.holder, f.task)));
  assert.equal(bound.resource, 'after-review-resource');
  refusedFinish(f, bound, f.record.ref, 'VERIFICATION_STALE');

  // Current public API binds once: an already named resource cannot be replaced,
  // and null is not a valid binding. There is no two-bind ABA route to fabricate.
  for (const [input, code] of [
    [{ resource: 'another-resource' }, 'RESOURCE_ALREADY_BOUND'],
    [{ resource: 'after-review-resource' }, 'RESOURCE_ALREADY_BOUND'],
    [{ resource: null }, 'INVALID_INPUT'],
  ]) {
    const request = context(f.holder, bound), before = durable(f.store, bound.id);
    assert.throws(() => f.store.bindResource(bound.id, input, request), { code });
    assert.deepEqual(durable(f.store, bound.id), before);
    assert.equal(f.store.getRequest(request.requestId), null);
  }
  const fresh = f.review(bound);
  assert.notEqual(fresh.task.currentTechnicalReview.ref, f.record.ref);
  finish(f, fresh.task, f.holder, fresh);
  assert.deepEqual(f.store.getRequest(f.reviewed.requestId), f.receipt);
});

for (const operation of ['transfer', 'reassign']) {
  test('public ' + operation + ' prevents the successor from consuming the previous holder review', t => {
    const f = fixture(t), successor = person('Successor');
    const actor = operation === 'transfer' ? f.holder : f.coordinator;
    const method = operation === 'transfer' ? 'transferTask' : 'reassignTask';
    const transferred = taskAfter(f.store, f.store[method](f.task.id,
      { to: successor, reason: 'Explicit public ownership handoff.' }, context(actor, f.task)));
    assert.equal(transferred.assignment.holder.sessionUuid, successor.sessionUuid);
    assert.notEqual(transferred.assignment.id, f.task.assignment.id);
    assert.equal(transferred.assignment.generation, f.task.assignment.generation + 1);
    refusedFinish(f, transferred, f.record.ref, 'VERIFICATION_STALE', successor);
    const fresh = f.review(transferred);
    assert.equal(fresh.task.currentTechnicalReview.assignmentId, transferred.assignment.id);
    assert.notEqual(fresh.task.currentTechnicalReview.ref, f.record.ref);
    finish(f, fresh.task, successor, fresh);
    assert.deepEqual(f.store.getRequest(f.reviewed.requestId), f.receipt);
  });
}
