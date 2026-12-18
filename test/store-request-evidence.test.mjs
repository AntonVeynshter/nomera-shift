import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { openStore, canonicalJSON } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { createDeploymentCriterion } from '../src/verification.mjs';

const DAY_MS = 86400000;
const digest = value => createHash('sha256').update(value).digest('hex');
const person = name => ({ sessionUuid: randomUUID(), name });
const context = (actor, task, extra = {}) => ({
  requestId: randomUUID(), actor,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
  ...extra,
});
const reviewInput = {
  decision: 'accepted', rationale: 'Read the real fixture artifact and exact subject.',
  artifactRef: 'fixture:evidence',
};

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-pusk-request-evidence-'));
  const handles = new Set(), holder = person('holder'), reviewer = person('reviewer');
  const reviewers = new Set([reviewer.sessionUuid]), observations = [];
  const artifactPath = join(directory, 'evidence.txt'), subjectPath = join(directory, 'subject.txt');
  writeFileSync(artifactPath, 'Verified fixture evidence.\n');
  writeFileSync(subjectPath, 'Exact fixture subject.\n');
  const pin = (ref, file) => {
    const bytes = readFileSync(file);
    return { ref, realPath: realpathSync(file), sha256: digest(bytes), bytes: bytes.length };
  };
  const subject = { ...pin('fixture:subject', subjectPath), revision: 'fixture-source-1' };
  let clock = 2000000000000, inspections = 0;
  const settings = { dbPath: join(directory, 'coordination.sqlite'), projectId: 'request-evidence-fixture',
    leaseMs: 3 * DAY_MS, now: () => clock,
    authorize: ({ action, actor }) => action === 'technical_review' ? reviewers.has(actor.sessionUuid) : true,
    inspectReviewEvidence: () => {
      inspections++;
      return { ...pin('fixture:evidence', artifactPath), subject };
    },
    verifyEvidence: argument => {
      observations.push(argument);
      const current = pin('fixture:evidence', artifactPath);
      const currentSubject = pin('fixture:subject', subjectPath);
      return argument.reviewRecord?.artifact.sha256 === current.sha256 &&
        argument.reviewRecord?.artifact.bytes === current.bytes &&
        argument.reviewRecord?.subject?.sha256 === currentSubject.sha256;
    },
  };
  const open = more => { const handle = openStore({ ...settings, ...more }); handles.add(handle); return handle; };
  const store = open({ initialize: true });
  const native = createSqliteClient({ ...settings, readOnly: true }); handles.add(native);
  const id = 'subject';
  store.createTask({
    id, title: 'Store request evidence fixture', nextAction: 'Read the subject.',
    acceptance: { criterion: { type: 'manual', description: 'Inspect the real fixture subject.',
      independentReview: { authors: [holder.sessionUuid], subject: {
        ref: subject.ref, sha256: subject.sha256, revision: subject.revision,
      } } } },
  }, context(holder));
  const claimContext = context(holder, store.getTask(id));
  const initialClaim = { request: claimContext, result: store.claimTask(id, {}, claimContext) };
  t.after(() => {
    const failures = [];
    for (const handle of handles) {
      try { handle.close(); } catch (error) { failures.push(error); }
    }
    try { rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Request-evidence fixture cleanup failed.');
    t.diagnostic('Removed own request-evidence fixture: ' + directory);
  });
  return {
    directory, store, native, open, id, holder, reviewer, reviewers, observations, artifactPath, subjectPath, initialClaim,
    read: () => store.getTask(id), snapshot: () => native.call('export'),
    advance: ms => { clock += ms; }, inspections: () => inspections,
    cleanup() {
      const client = createSqliteClient(settings); handles.add(client);
      const result = client.call('cleanupReceipts', { maxBatches: 4 });
      assert.equal(result.error, null);
      return result;
    },
    review() {
      const task = store.getTask(id), request = context(reviewer, task);
      const result = store.reviewTask(id, reviewInput, request, { includeOutcome: true });
      const reviewed = store.getTask(id);
      assert.equal(result.replayed, false);
      assert.equal(result.result.result.reviewRef, 'review:' + request.requestId);
      assert.equal(reviewed.currentTechnicalReview.bindingVersion, 1);
      assert.deepEqual(store.events({ taskId: id }).items.at(-1).details.technicalReview,
        reviewed.currentTechnicalReview);
      return { task: reviewed, request, result };
    },
  };
}

test('Store returns a short immutable receipt and replays it after a later task change and reopen', t => {
  const f = fixture(t), observed = f.read(), request = context(f.holder, observed);
  const input = { text: 'Retained comment body. '.repeat(500) };
  const committed = f.store.commentTask(f.id, input, request, { includeOutcome: true });
  assert.equal(committed.replayed, false);
  const short = committed.result;
  assert.equal(short.operation, 'comment');
  assert.equal(short.revision, observed.revision + 1);
  assert.equal(short.target.id, f.id);
  assert.ok(Buffer.byteLength(JSON.stringify(short)) <= 2048);
  assert.equal(Object.hasOwn(short, 'task'), false);
  assert.equal(Object.hasOwn(short, 'request'), false);
  const wrapped = f.store.getRequest(request.requestId);
  assert.deepEqual(wrapped.result, short);
  assert.equal(Object.hasOwn(wrapped, 'request'), false);
  assert.deepEqual(f.store.getRequestEvidence(request.requestId),
    { receipt: wrapped, committed: null, journalChecked: false });
  f.store.commentTask(f.id, { text: 'A later observation.' }, context(f.holder, f.read()));
  const current = f.read(), before = f.snapshot();
  f.store.close();
  const reopened = f.open({ initialize: false, authorize: () => { throw new Error('Replay ran authorization'); } });
  assert.deepEqual(reopened.commentTask(f.id, input, request, { includeOutcome: true }),
    { result: short, replayed: true });
  assert.deepEqual(reopened.getTask(f.id), current);
  assert.deepEqual(f.snapshot(), before);
  assert.throws(() => reopened.commentTask(f.id, { text: 'Changed original intent.' }, request),
    { code: 'REQUEST_ID_CONFLICT' });
});

test('Store request evidence exposes checked absence without manufacturing an absent-effect receipt', t => {
  const f = fixture(t), requestId = randomUUID(), before = f.snapshot();
  assert.deepEqual(f.store.getRequestEvidence(requestId),
    { receipt: null, committed: null, journalChecked: true });
  assert.equal(f.store.getRequest(requestId), null);
  assert.deepEqual(f.snapshot(), before);
});

test('expired event-backed requests preserve known completion and current revision after cleanup', t => {
  const f = fixture(t), request = context(f.holder, f.read()), input = { text: 'Original durable action.' };
  const first = f.store.commentTask(f.id, input, request);
  f.store.commentTask(f.id, { text: 'Later state differs from the committed receipt.' },
    context(f.holder, f.read()));
  const current = f.read();
  f.advance(DAY_MS + 1); f.cleanup();
  const evidence = f.store.getRequestEvidence(request.requestId), before = f.snapshot();
  assert.equal(evidence.receipt, null);
  assert.equal(evidence.journalChecked, true);
  assert.equal(evidence.committed.source, 'event');
  assert.equal(evidence.committed.eventSeq, first.eventSeq);
  assert.equal(evidence.committed.revision, first.revision);
  assert.equal(evidence.committed.digest, first.digest);
  const known = error => {
    assert.equal(error.code, 'ALREADY_COMMITTED');
    assert.equal(error.details.effect, 'committed');
    assert.equal(error.details.currentRevision, current.revision);
    assert.equal(error.details.committed.eventSeq, first.eventSeq);
    assert.equal(error.details.replayed, false);
    return true;
  };
  assert.throws(() => f.store.getRequest(request.requestId), known);
  assert.throws(() => f.store.commentTask(f.id, input, request), known);
  assert.throws(() => f.store.commentTask(f.id, { text: 'Changed intent.' }, request),
    { code: 'REQUEST_ID_CONFLICT' });
  assert.throws(() => f.store.getRequestEvidence(request.requestId, { expectedDigest: '0'.repeat(64) }),
    { code: 'REQUEST_ID_CONFLICT' });
  assert.deepEqual(f.snapshot(), before);
});

test('an expired eventless receipt still proves completion before its physical cleanup', t => {
  const f = fixture(t), task = f.read(), request = context(f.holder, task, {
    expectedRenewalNumber: task.assignment.renewalNumber,
  });
  const input = { progress: 'Recorded checkpoint.', evidence: 'fixture:progress' };
  f.store.renewTask(f.id, input, request);
  const current = f.read();
  f.advance(DAY_MS + 1);
  assert.throws(() => f.store.renewTask(f.id, input, request), error => {
    assert.equal(error.code, 'ALREADY_COMMITTED');
    assert.equal(error.details.effect, 'committed');
    assert.equal(error.details.committed.source, 'expired_receipt');
    assert.equal(error.details.committed.eventSeq, null);
    assert.equal(error.details.currentRevision, current.revision);
    return true;
  });
  assert.deepEqual(f.read(), current);
  assert.equal(f.store.events({ taskId: f.id }).items.some(event => event.action === 'renew'), false);
});

test('finish consumes the permanent review after receipt cleanup and neutral changes', t => {
  const f = fixture(t), reviewed = f.review();
  for (let index = 0; index < 3; index++) {
    f.store.commentTask(f.id, { text: 'Neutral observation ' + index }, context(f.holder, f.read()));
  }
  const beforeRenew = f.read();
  f.store.renewTask(f.id, { progress: 'Review remains bound.', evidence: 'fixture:review-checkpoint' },
    context(f.holder, beforeRenew, { expectedRenewalNumber: beforeRenew.assignment.renewalNumber }));
  assert.equal(f.read().revision, beforeRenew.revision);
  f.advance(DAY_MS + 1); f.cleanup();
  assert.equal(f.native.call('getRequest', { requestId: reviewed.request.requestId }).receipt, null);
  assert.equal(f.inspections(), 1);
  const current = f.read(), verification = { ref: reviewed.task.currentTechnicalReview.ref };
  const result = f.store.finishTask(f.id, { verification }, context(f.holder, current));
  assert.equal(result.operation, 'finish');
  assert.equal(result.result.state, 'completed');
  assert.equal(f.read().state, 'completed');
  assert.equal(f.observations.length, 1);
  assert.deepEqual(f.observations[0].reviewRecord, reviewed.task.currentTechnicalReview);
  assert.equal(f.observations[0].reviewedTask.revision, reviewed.task.revision);
  assert.equal(Object.hasOwn(f.observations[0].reviewedTask, 'assignment'), false);
  assert.equal(f.inspections(), 1, 'Consumption uses the permanent review and fresh verifier, not a new review.');
});

test('expired review consumption rechecks current reviewer authorization before verification', t => {
  const f = fixture(t), reviewed = f.review();
  f.advance(DAY_MS + 1); f.cleanup(); f.reviewers.clear();
  const before = f.snapshot();
  assert.throws(() => f.store.finishTask(f.id, {
    verification: { ref: reviewed.task.currentTechnicalReview.ref },
  }, context(f.holder, f.read())), { code: 'NOT_AUTHORIZED' });
  assert.equal(f.observations.length, 0);
  assert.deepEqual(f.snapshot(), before);
});

test('permanent review consumption retains fresh artifact validation after receipt cleanup', t => {
  const f = fixture(t), reviewed = f.review();
  f.advance(DAY_MS + 1); f.cleanup();
  writeFileSync(f.artifactPath, 'Artifact changed after the recorded review.\n');
  const before = f.snapshot();
  assert.throws(() => f.store.finishTask(f.id, {
    verification: { ref: reviewed.task.currentTechnicalReview.ref,
      reviewRecord: { ...reviewed.task.currentTechnicalReview, decision: 'accepted' } },
  }, context(f.holder, f.read())), { code: 'EVIDENCE_UNVERIFIED' });
  assert.equal(f.observations.length, 1);
  assert.deepEqual(f.observations[0].reviewRecord, reviewed.task.currentTechnicalReview);
  assert.deepEqual(f.snapshot(), before);
});

for (const continuing of [false, true]) {
  test('original ' + (continuing ? 'continued' : 'fresh') +
    ' claim fences survive receipt cleanup and later ownership changes', t => {
      const f = fixture(t);
      const input = continuing ? { continueExisting: true } : {};
      const original = continuing ? (() => {
        const request = context(f.holder, f.read());
        return { request, result: f.store.claimTask(f.id, input, request) };
      })() : f.initialClaim;
      f.store.releaseTask(f.id, {
        reason: 'Original holder completed its fixture handoff.',
        nextAction: 'Let the next fixture holder claim.',
      }, context(f.holder, f.read()));
      const laterHolder = person('later-holder');
      f.store.claimTask(f.id, {}, context(laterHolder, f.read()));
      const current = f.read();
      assert.notEqual(current.assignmentGeneration, original.request.assignmentGeneration);
      assert.notEqual(current.assignment.id, original.request.assignmentId);
      f.advance(DAY_MS + 1); f.cleanup();
      const before = f.snapshot();
      const evidence = f.store.getRequestEvidence(original.request.requestId);
      assert.equal(evidence.receipt, null);
      assert.equal(evidence.committed.source, 'event');
      assert.equal(evidence.committed.eventSeq, original.result.eventSeq);
      assert.equal(evidence.committed.digest, original.result.digest);
      const event = f.store.events({ taskId: f.id }).items.find(item =>
        item.seq === evidence.committed.eventSeq);
      assert.equal(event.projectId, 'request-evidence-fixture');
      assert.equal(event.taskId, f.id);
      assert.equal(event.action, 'claim');
      assert.equal(event.details.requestId, original.request.requestId);
      assert.deepEqual(event.actor, { ...f.holder, role: null });
      assert.equal(event.beforeRevision, original.request.expectedRevision);
      assert.equal(event.details.assignmentBefore, original.request.assignmentId);
      assert.equal(event.details.assignmentGenerationBefore, original.request.assignmentGeneration);
      assert.equal(event.details.continued === true, continuing);
      const recovered = {
        projectId: event.projectId, operation: event.action, targetId: event.taskId,
        actor: event.actor, expectedRevision: event.beforeRevision,
        assignmentId: event.details.assignmentBefore,
        assignmentGeneration: event.details.assignmentGenerationBefore, input,
      };
      const expectedDigest = digest(canonicalJSON(recovered));
      assert.equal(expectedDigest, original.result.digest);
      assert.deepEqual(f.store.getRequestEvidence(original.request.requestId, { expectedDigest }), evidence);
      const currentFenceDigest = digest(canonicalJSON({
        ...recovered, assignmentId: current.assignment.id,
        assignmentGeneration: current.assignmentGeneration,
      }));
      assert.notEqual(currentFenceDigest, expectedDigest);
      assert.throws(() => f.store.getRequestEvidence(original.request.requestId,
        { expectedDigest: currentFenceDigest }), { code: 'REQUEST_ID_CONFLICT' });
      assert.deepEqual(f.snapshot(), before);
      assert.deepEqual(f.read(), current);
    });
}

test('original resume assignment generation remains bound after short receipt expiry and ownership change', t => {
  const f = fixture(t), runId = 'original-resume-run';
  let verificationCalls = 0;
  const writer = f.open({ verifyInspection: ({ inspection }) => {
    verificationCalls++;
    return inspection.runId === runId;
  } });
  writer.waitTask(f.id, { run: { runId, receiptRef: 'fixture:original-run' },
    nextAction: 'Observe the existing fixture run.' }, context(f.holder, f.read()));
  const request = context(f.holder, f.read());
  const input = { inspection: { runId, state: 'completed',
    finishedAt: new Date(2000000000000).toISOString(),
    observedAt: new Date(2000000000000).toISOString(), receiptRef: 'fixture:original-run' } };
  const first = writer.resumeTask(f.id, input, request, { includeOutcome: true });
  assert.equal(first.replayed, false);
  assert.equal(verificationCalls, 1);
  const event = f.store.events({ taskId: f.id }).items.find(item => item.seq === first.result.eventSeq);
  assert.equal(event.projectId, 'request-evidence-fixture');
  assert.equal(event.taskId, f.id);
  assert.equal(event.action, 'resume');
  assert.equal(event.details.requestId, request.requestId);
  assert.deepEqual(event.actor, { ...f.holder, role: null });
  assert.equal(event.beforeRevision, request.expectedRevision);
  assert.equal(event.details.assignmentBefore, request.assignmentId);
  assert.equal(event.details.assignmentGenerationBefore, request.assignmentGeneration);
  assert.equal(event.details.runId, runId);
  assert.equal(event.details.inspectedState, 'completed');
  assert.equal(Object.hasOwn(event.details, 'request'), false);
  const original = { projectId: event.projectId, operation: event.action, targetId: event.taskId,
    actor: event.actor, expectedRevision: event.beforeRevision,
    assignmentId: event.details.assignmentBefore,
    assignmentGeneration: event.details.assignmentGenerationBefore, input };
  const expectedDigest = digest(canonicalJSON(original));
  assert.equal(expectedDigest, first.result.digest);
  f.store.transferTask(f.id, { to: person('later-resume-holder'),
    reason: 'Continue after the original observation.' }, context(f.holder, f.read()));
  const current = f.read();
  assert.notEqual(current.assignmentGeneration, request.assignmentGeneration);
  assert.notEqual(current.assignment.id, request.assignmentId);
  const beforeReplay = f.snapshot();
  assert.deepEqual(writer.resumeTask(f.id, input, request, { includeOutcome: true }),
    { result: first.result, replayed: true });
  assert.equal(verificationCalls, 1, 'Replay must not repeat the original operation inspection.');
  assert.deepEqual(f.snapshot(), beforeReplay);
  f.advance(DAY_MS + 1); f.cleanup();
  const evidence = f.store.getRequestEvidence(request.requestId, { expectedDigest });
  assert.equal(evidence.receipt, null);
  assert.equal(evidence.committed.source, 'event');
  assert.equal(evidence.committed.eventSeq, event.seq);
  assert.equal(evidence.committed.digest, expectedDigest);
  assert.deepEqual(f.store.events({ taskId: f.id }).items.find(item => item.seq === event.seq), event);
  const beforeExpiredReplay = f.snapshot();
  assert.throws(() => writer.resumeTask(f.id, input, request), error => {
    assert.equal(error.code, 'ALREADY_COMMITTED');
    assert.equal(error.details.effect, 'committed');
    assert.equal(error.details.committed.eventSeq, event.seq);
    assert.equal(error.details.currentRevision, current.revision);
    return true;
  });
  assert.throws(() => writer.resumeTask(f.id, input,
    { ...request, assignmentGeneration: current.assignmentGeneration }), { code: 'REQUEST_ID_CONFLICT' });
  assert.throws(() => writer.resumeTask(f.id,
    { inspection: { ...input.inspection, state: 'failed' } }, request), { code: 'REQUEST_ID_CONFLICT' });
  assert.equal(verificationCalls, 1);
  assert.deepEqual(f.snapshot(), beforeExpiredReplay);
  assert.deepEqual(f.read(), current);
});

for (const variant of [
  { label: 'omitted fences', assignment: false, generation: false, kind: false },
  { label: 'assignment only', assignment: true, generation: false, kind: true },
  { label: 'generation only', assignment: false, generation: true, kind: false },
  { label: 'explicit fences', assignment: true, generation: true, kind: true },
]) {
  test('comment original ' + variant.label + ' survive receipt expiry without using the task owner fence', t => {
    const f = fixture(t), observed = f.read();
    const request = { requestId: randomUUID(), actor: f.reviewer, expectedRevision: observed.revision,
      ...(variant.assignment ? { assignmentId: observed.assignment.id } : {}),
      ...(variant.generation ? { assignmentGeneration: observed.assignmentGeneration } : {}) };
    const input = { text: 'Original comment with ' + variant.label,
      ...(variant.kind ? { kind: 'note' } : {}) };
    const first = f.store.commentTask(f.id, input, request, { includeOutcome: true });
    assert.equal(first.replayed, false);
    const event = f.store.events({ taskId: f.id }).items.find(item => item.seq === first.result.eventSeq);
    assert.equal(event.projectId, 'request-evidence-fixture');
    assert.equal(event.taskId, f.id);
    assert.equal(event.action, 'comment');
    assert.equal(event.beforeRevision, request.expectedRevision);
    assert.equal(event.details.requestId, request.requestId);
    assert.deepEqual(event.actor, { ...f.reviewer, role: null });
    assert.equal(event.details.assignmentBefore, observed.assignment.id);
    assert.ok(Object.hasOwn(event.details, 'requestAssignmentId'));
    assert.ok(Object.hasOwn(event.details, 'assignmentGenerationBefore'));
    assert.equal(event.details.requestAssignmentId, variant.assignment ? observed.assignment.id : null);
    assert.equal(event.details.assignmentGenerationBefore, variant.generation ? observed.assignmentGeneration : null);
    assert.equal(Object.hasOwn(event.details, 'request'), false);
    const comment = f.read().comments.find(item => item.id === event.details.commentId);
    assert.equal(comment.text, input.text);
    const base = { projectId: event.projectId, operation: event.action, targetId: event.taskId,
      actor: event.actor, expectedRevision: event.beforeRevision,
      assignmentId: event.details.requestAssignmentId,
      ...(event.details.assignmentGenerationBefore === null ? {} :
        { assignmentGeneration: event.details.assignmentGenerationBefore }) };
    const candidates = [{ text: comment.text }, { text: comment.text, kind: event.details.kind }]
      .map(candidate => ({ input: candidate, digest: digest(canonicalJSON({ ...base, input: candidate })) }));
    const matching = candidates.filter(candidate => candidate.digest === first.result.digest);
    assert.equal(matching.length, 1, 'Only the original omitted or explicit kind has the original digest.');
    assert.deepEqual(matching[0].input, input);
    const expectedDigest = matching[0].digest;
    f.store.transferTask(f.id, { to: person('later-comment-holder'),
      reason: 'Move ownership after the original independent comment.' }, context(f.holder, f.read()));
    const current = f.read();
    assert.notEqual(current.assignment.id, observed.assignment.id);
    let authorizations = 0;
    const replayStore = f.open({ authorize: () => { authorizations++; throw new Error('Historical replay authorized again'); } });
    const beforeLive = f.snapshot();
    assert.deepEqual(replayStore.commentTask(f.id, input, request, { includeOutcome: true }),
      { result: first.result, replayed: true });
    const changedGeneration = { ...request };
    if (variant.generation) delete changedGeneration.assignmentGeneration;
    else changedGeneration.assignmentGeneration = observed.assignmentGeneration;
    const conflicts = [
      { input, request: { ...request, assignmentId: variant.assignment ? null : observed.assignment.id } },
      { input, request: changedGeneration },
      { input, request: { ...request, actor: { ...request.actor, name: request.actor.name + '-changed' } } },
      { input: candidates.find(candidate => candidate.digest !== expectedDigest).input, request },
    ];
    for (const changed of conflicts) assert.throws(() =>
      replayStore.commentTask(f.id, changed.input, changed.request), { code: 'REQUEST_ID_CONFLICT' });
    assert.deepEqual(f.snapshot(), beforeLive);
    f.advance(DAY_MS + 1); f.cleanup();
    const evidence = f.store.getRequestEvidence(request.requestId, { expectedDigest });
    assert.equal(evidence.receipt, null);
    assert.equal(evidence.committed.source, 'event');
    assert.equal(evidence.committed.eventSeq, event.seq);
    assert.equal(evidence.committed.digest, expectedDigest);
    assert.deepEqual(f.store.events({ taskId: f.id }).items.find(item => item.seq === event.seq), event);
    const beforeExpired = f.snapshot();
    assert.throws(() => replayStore.commentTask(f.id, input, request), error => {
      assert.equal(error.code, 'ALREADY_COMMITTED');
      assert.equal(error.details.effect, 'committed');
      assert.equal(error.details.currentRevision, current.revision);
      assert.equal(error.details.committed.eventSeq, event.seq);
      return true;
    });
    for (const changed of conflicts) assert.throws(() =>
      replayStore.commentTask(f.id, changed.input, changed.request), { code: 'REQUEST_ID_CONFLICT' });
    assert.equal(authorizations, 0);
    assert.deepEqual(f.snapshot(), beforeExpired);
    assert.deepEqual(f.read(), current);
  });
}

for (const variant of [
  { label: 'omitted fields', bound: false, receipt: {}, release: {}, public: true },
  { label: 'explicit false with an already bound run', bound: true, receipt: {}, release: { release: false }, public: true },
  { label: 'submitted receipt and true release', bound: true, receipt: { receiptRef: 'fixture:submitted-run' },
    release: { release: true }, public: true },
  { label: 'nonpublic null fields', bound: true, receipt: { receiptRef: null }, release: { release: null }, public: false },
  { label: 'nonpublic object fields', bound: true, receipt: { receiptRef: { private: 'NONPUBLIC_RECEIPT_BODY' } },
    release: { release: { private: 'NONPUBLIC_RELEASE_BODY' } }, public: false },
]) {
  test('wait original ' + variant.label + ' remain distinguishable after release, later changes and receipt expiry', t => {
    const f = fixture(t), runId = 'original-wait-run';
    if (variant.bound) f.store.waitTask(f.id, { run: { runId, receiptRef: 'fixture:already-bound' },
      nextAction: 'Earlier action for the already bound run.' }, context(f.holder, f.read()));
    const request = context(f.holder, f.read());
    const input = { run: { runId, ...variant.receipt },
      nextAction: '  Original exact next action: ' + variant.label + '  ', ...variant.release };
    const first = f.store.waitTask(f.id, input, request, { includeOutcome: true });
    assert.equal(first.replayed, false);
    const event = f.store.events({ taskId: f.id }).items.find(item => item.seq === first.result.eventSeq);
    assert.equal(event.projectId, 'request-evidence-fixture');
    assert.equal(event.taskId, f.id);
    assert.equal(event.action, 'wait');
    assert.equal(event.beforeRevision, request.expectedRevision);
    assert.deepEqual(event.actor, { ...f.holder, role: null });
    assert.equal(event.details.requestId, request.requestId);
    assert.equal(event.details.assignmentBefore, request.assignmentId);
    assert.equal(event.details.assignmentGenerationBefore, request.assignmentGeneration);
    assert.equal(event.details.runId, runId);
    assert.equal(event.details.nextAction, input.nextAction);
    assert.equal(event.details.released, input.release === true);
    assert.ok(Object.hasOwn(event.details, 'requestRunReceiptRefPresent'));
    assert.ok(Object.hasOwn(event.details, 'requestRunReceiptRef'));
    assert.ok(Object.hasOwn(event.details, 'requestReleasePresent'));
    assert.ok(Object.hasOwn(event.details, 'requestRelease'));
    assert.equal(event.details.requestRunReceiptRefPresent, Object.hasOwn(input.run, 'receiptRef'));
    assert.equal(event.details.requestRunReceiptRef, typeof input.run.receiptRef === 'string' ? input.run.receiptRef : null);
    assert.equal(event.details.requestReleasePresent, Object.hasOwn(input, 'release'));
    assert.equal(event.details.requestRelease, typeof input.release === 'boolean' ? input.release : null);
    for (const field of ['request', 'run', 'inspection', 'attempt', 'instance']) {
      assert.equal(Object.hasOwn(event.details, field), false);
    }
    assert.equal(JSON.stringify(event.details).includes('NONPUBLIC_'), false);
    const afterWait = f.read();
    if (variant.bound) assert.equal(afterWait.run.receiptRef, 'fixture:already-bound',
      'An existing run may keep its original receipt; event recovery must use submitted data.run.');
    else assert.equal(Object.hasOwn(afterWait.run, 'receiptRef'), false);
    if (input.release === true) {
      assert.equal(afterWait.assignment, null);
      assert.equal(afterWait.assignmentGeneration, request.assignmentGeneration + 1);
      assert.equal(event.details.assignmentAfter, null);
    }
    const canRecoverPublic = (!event.details.requestRunReceiptRefPresent ||
      typeof event.details.requestRunReceiptRef === 'string') &&
      (!event.details.requestReleasePresent || typeof event.details.requestRelease === 'boolean');
    assert.equal(canRecoverPublic, variant.public);
    const base = { projectId: event.projectId, operation: event.action, targetId: event.taskId,
      actor: event.actor, expectedRevision: event.beforeRevision,
      assignmentId: event.details.assignmentBefore,
      assignmentGeneration: event.details.assignmentGenerationBefore };
    let expectedDigest = first.result.digest;
    if (canRecoverPublic) {
      const recoveredInput = { run: { runId: event.details.runId,
        ...(event.details.requestRunReceiptRefPresent ? { receiptRef: event.details.requestRunReceiptRef } : {}) },
      nextAction: event.details.nextAction,
      ...(event.details.requestReleasePresent ? { release: event.details.requestRelease } : {}) };
      assert.deepEqual(recoveredInput, input);
      expectedDigest = digest(canonicalJSON({ ...base, input: recoveredInput }));
      assert.equal(expectedDigest, first.result.digest);
    }
    const laterHolder = person('later-wait-holder');
    if (afterWait.assignment === null) f.store.claimTask(f.id, {}, context(laterHolder, afterWait));
    else f.store.transferTask(f.id, { to: laterHolder, reason: 'Continue after the original wait.' },
      context(f.holder, afterWait));
    f.store.waitTask(f.id, { run: { runId, receiptRef: 'fixture:later-submitted' },
      nextAction: 'Later action differs from the original wait.' }, context(laterHolder, f.read()));
    const current = f.read();
    assert.notEqual(current.assignmentGeneration, request.assignmentGeneration);
    assert.notEqual(current.nextAction, input.nextAction);
    let authorizations = 0;
    const replayStore = f.open({ authorize: () => { authorizations++; throw new Error('Historical wait authorized again'); } });
    const beforeLive = f.snapshot();
    assert.deepEqual(replayStore.waitTask(f.id, input, request, { includeOutcome: true }),
      { result: first.result, replayed: true });
    const changedInputs = [
      { ...input, nextAction: current.nextAction },
      { ...input, run: { ...input.run, receiptRef: 'fixture:different-submitted' } },
      { ...input, release: input.release === true ? false : true },
    ];
    if (!variant.public) {
      for (const receipt of [{}, { receiptRef: 'fixture:already-bound' }]) {
        for (const release of [{}, { release: false }, { release: true }]) {
          const candidate = { run: { runId, ...receipt }, nextAction: input.nextAction, ...release };
          assert.notEqual(digest(canonicalJSON({ ...base, input: candidate })), expectedDigest);
          changedInputs.push(candidate);
        }
      }
    }
    for (const changed of changedInputs) assert.throws(() =>
      replayStore.waitTask(f.id, changed, request), { code: 'REQUEST_ID_CONFLICT' });
    assert.throws(() => replayStore.waitTask(f.id, input,
      { ...request, assignmentGeneration: current.assignmentGeneration }), { code: 'REQUEST_ID_CONFLICT' });
    assert.deepEqual(f.snapshot(), beforeLive);
    f.advance(DAY_MS + 1); f.cleanup();
    const evidence = f.store.getRequestEvidence(request.requestId, { expectedDigest });
    assert.equal(evidence.receipt, null);
    assert.equal(evidence.committed.source, 'event');
    assert.equal(evidence.committed.eventSeq, event.seq);
    assert.equal(evidence.committed.digest, expectedDigest);
    assert.deepEqual(f.store.events({ taskId: f.id }).items.find(item => item.seq === event.seq), event);
    const beforeExpired = f.snapshot();
    assert.throws(() => replayStore.waitTask(f.id, input, request), error => {
      assert.equal(error.code, 'ALREADY_COMMITTED');
      assert.equal(error.details.effect, 'committed');
      assert.equal(error.details.currentRevision, current.revision);
      assert.equal(error.details.committed.eventSeq, event.seq);
      return true;
    });
    for (const changed of changedInputs) assert.throws(() =>
      replayStore.waitTask(f.id, changed, request), { code: 'REQUEST_ID_CONFLICT' });
    assert.throws(() => replayStore.waitTask(f.id, input,
      { ...request, assignmentGeneration: current.assignmentGeneration }), { code: 'REQUEST_ID_CONFLICT' });
    assert.equal(authorizations, 0);
    assert.deepEqual(f.snapshot(), beforeExpired);
    assert.deepEqual(f.read(), current);
  });
}

function deploymentCriterionFixture(f, description = 'Original deployment description.') {
  const profilePath = join(f.directory, '.nomera-shift', 'profile.json');
  const manifestPath = join(f.directory, 'deployment-manifest.json');
  mkdirSync(join(f.directory, '.nomera-shift'));
  const manifest = JSON.stringify({ files: [{ path: 'game.dat', bytes: 3, sha256: digest('abc') }] });
  writeFileSync(manifestPath, manifest);
  const profile = { root: f.directory, projectId: 'request-evidence-fixture',
    deployments: { game: { root: 'installed',
      manifest: { path: 'deployment-manifest.json', sha256: digest(manifest) } } } };
  writeFileSync(profilePath, JSON.stringify({ schemaVersion: 1, ...profile }));
  return { profilePath, manifestPath,
    criterion: createDeploymentCriterion(profile, 'game', description) };
}

test('deployment create retains original derived pins after mapping deletion, criterion edit and receipt expiry', t => {
  const f = fixture(t), original = deploymentCriterionFixture(f);
  const input = { id: 'deployment-subject', title: 'Original deployment title.', priority: 1,
    source: 'fixture:original-source', nextAction: 'Original deployment next action.',
    acceptance: { criterion: original.criterion, requiresAuthorAcceptance: false } };
  const request = context(f.holder);
  const first = f.store.createTask(input, request, { includeOutcome: true });
  assert.equal(first.replayed, false);
  const event = f.store.events({ taskId: input.id }).items.find(item => item.seq === first.result.eventSeq);
  const pins = event.details.requestDeploymentPins;
  assert.deepEqual(pins, { expectedBinding: original.criterion.expectedBinding,
    manifestSha256: original.criterion.manifestSha256, bindingSha256: original.criterion.bindingSha256 });
  assert.equal(event.action, 'create');
  assert.equal(event.taskId, input.id);
  assert.equal(event.beforeRevision, 0); // Create event baseline; omitted canonical request revision remains null.
  assert.deepEqual(event.actor, { ...f.holder, role: null });
  assert.equal(event.details.requestId, request.requestId);
  assert.equal(Object.hasOwn(event.details, 'request'), false);
  assert.equal(Object.hasOwn(event.details, 'input'), false);
  assert.equal(Object.hasOwn(event.details, 'task'), false);
  assert.equal(JSON.stringify(event.details).includes(input.title), false);
  assert.equal(JSON.stringify(event.details).includes(original.criterion.description), false);
  assert.ok(Buffer.byteLength(JSON.stringify(first.result)) <= 2048);
  assert.equal(Object.hasOwn(first.result, 'task'), false);
  const reconstructed = { ...input, acceptance: { ...input.acceptance,
    criterion: { type: 'deployment-manifest', deploymentId: 'game',
      description: 'Original deployment description.', ...pins } } };
  const expectedDigest = digest(canonicalJSON({ projectId: event.projectId, operation: 'create',
    targetId: null, actor: event.actor, expectedRevision: null, assignmentId: null, input: reconstructed }));
  assert.equal(expectedDigest, first.result.digest);
  f.store.editTask(input.id, { criterion: { type: 'manual', description: 'Later independent criterion.' } },
    context(f.holder, f.store.getTask(input.id)));
  const current = f.store.getTask(input.id);
  assert.notDeepEqual(current.acceptance.criterion, original.criterion);
  rmSync(original.profilePath); rmSync(original.manifestPath);
  let authorizations = 0;
  const replayStore = f.open({ authorize: () => { authorizations++; throw new Error('Historical create authorized again'); } });
  const changedInputs = [
    { ...input, title: 'Changed explicit title.' },
    { ...input, priority: 2 },
    { ...input, source: 'fixture:changed-source' },
    { ...input, acceptance: { ...input.acceptance,
      criterion: { ...reconstructed.acceptance.criterion, description: 'Changed explicit description.' } } },
    { ...input, acceptance: { ...input.acceptance,
      criterion: { ...reconstructed.acceptance.criterion, deploymentId: 'different' } } },
    { ...input, acceptance: current.acceptance },
  ];
  const checkConflicts = () => {
    for (const changed of changedInputs) assert.throws(() => replayStore.createTask(changed, request),
      { code: 'REQUEST_ID_CONFLICT' });
    assert.throws(() => replayStore.createTask(reconstructed,
      { ...request, actor: { ...request.actor, name: 'Changed original actor name.' } }),
    { code: 'REQUEST_ID_CONFLICT' });
  };
  const beforeLive = f.snapshot();
  assert.deepEqual(replayStore.createTask(reconstructed, request, { includeOutcome: true }),
    { result: first.result, replayed: true });
  checkConflicts();
  assert.deepEqual(f.snapshot(), beforeLive);
  f.advance(DAY_MS + 1); f.cleanup();
  const evidence = f.store.getRequestEvidence(request.requestId, { expectedDigest });
  assert.equal(evidence.receipt, null);
  assert.equal(evidence.committed.source, 'event');
  assert.equal(evidence.committed.eventSeq, event.seq);
  assert.equal(evidence.committed.digest, expectedDigest);
  assert.deepEqual(f.store.events({ taskId: input.id }).items.find(item => item.seq === event.seq), event);
  const beforeExpired = f.snapshot();
  assert.throws(() => replayStore.createTask(reconstructed, request), error => {
    assert.equal(error.code, 'ALREADY_COMMITTED');
    assert.equal(error.details.effect, 'committed');
    assert.equal(error.details.currentRevision, current.revision);
    assert.equal(error.details.committed.eventSeq, event.seq);
    return true;
  });
  checkConflicts();
  assert.equal(authorizations, 0);
  assert.deepEqual(f.snapshot(), beforeExpired);
  assert.deepEqual(f.store.getTask(input.id), current);
});


test('deployment create retains exact whitespace description through live and expired replay', t => {
  const f = fixture(t), description = ' \t\r\n\u2003 ';
  assert.ok(description.length > 0);
  assert.equal(description.trim(), '');
  const original = deploymentCriterionFixture(f, description);
  assert.equal(original.criterion.description, description);
  const input = { id: 'whitespace-deployment', title: 'Preserve accepted description bytes.',
    acceptance: { criterion: original.criterion, requiresAuthorAcceptance: false } };
  const request = context(f.holder), first = f.store.createTask(input, request);
  const event = f.store.events({ taskId: input.id }).items.find(item => item.seq === first.eventSeq);
  assert.deepEqual(event.details.requestDeploymentPins, {
    expectedBinding: original.criterion.expectedBinding,
    manifestSha256: original.criterion.manifestSha256, bindingSha256: original.criterion.bindingSha256,
  });
  assert.equal(f.store.getTask(input.id).acceptance.criterion.description, description);
  const reconstructed = { ...input, acceptance: { ...input.acceptance,
    criterion: { type: 'deployment-manifest', deploymentId: 'game', description,
      ...event.details.requestDeploymentPins } } };
  const expectedDigest = digest(canonicalJSON({ projectId: event.projectId, operation: 'create',
    targetId: null, actor: event.actor, expectedRevision: null, assignmentId: null, input: reconstructed }));
  assert.equal(expectedDigest, first.digest);
  f.store.editTask(input.id, { criterion: { type: 'manual', description: 'A later criterion.' } },
    context(f.holder, f.store.getTask(input.id)));
  const current = f.store.getTask(input.id);
  rmSync(original.profilePath); rmSync(original.manifestPath);
  let authorizations = 0;
  const replayStore = f.open({ authorize: () => { authorizations++; throw new Error('Whitespace replay authorized again'); } });
  const checkConflicts = () => {
    for (const changedDescription of ['', ' ', 'Different description.']) {
      assert.notEqual(changedDescription, description);
      const changed = { ...input, acceptance: { ...input.acceptance,
        criterion: { ...reconstructed.acceptance.criterion, description: changedDescription } } };
      assert.throws(() => replayStore.createTask(changed, request), { code: 'REQUEST_ID_CONFLICT' });
    }
  };
  const beforeLive = f.snapshot();
  assert.deepEqual(replayStore.createTask(reconstructed, request, { includeOutcome: true }),
    { result: first, replayed: true });
  checkConflicts();
  assert.deepEqual(f.snapshot(), beforeLive);
  f.advance(DAY_MS + 1); f.cleanup();
  const evidence = f.store.getRequestEvidence(request.requestId, { expectedDigest });
  assert.equal(evidence.receipt, null);
  assert.equal(evidence.committed.source, 'event');
  assert.equal(evidence.committed.eventSeq, event.seq);
  assert.equal(evidence.committed.digest, expectedDigest);
  const beforeExpired = f.snapshot();
  assert.throws(() => replayStore.createTask(reconstructed, request), error => {
    assert.equal(error.code, 'ALREADY_COMMITTED');
    assert.equal(error.details.effect, 'committed');
    assert.equal(error.details.currentRevision, current.revision);
    assert.equal(error.details.committed.eventSeq, event.seq);
    return true;
  });
  checkConflicts();
  assert.equal(authorizations, 0);
  assert.deepEqual(f.snapshot(), beforeExpired);
  assert.deepEqual(f.store.getTask(input.id), current);
  assert.deepEqual(f.store.events({ taskId: input.id }).items.find(item => item.seq === event.seq), event);
});

test('deployment replay pins honor the exact 16 KiB UTF-8 binding boundary without rejecting native create', t => {
  const f = fixture(t), original = deploymentCriterionFixture(f);
  for (const bytes of [16384, 16385]) {
    const criterion = structuredClone(original.criterion), binding = criterion.expectedBinding;
    const padding = bytes - Buffer.byteLength(JSON.stringify(binding));
    assert.ok(padding > 0);
    binding.targetRoot += 'Ø'.repeat(Math.floor(padding / 2)) + (padding % 2 ? 'x' : '');
    assert.equal(Buffer.byteLength(JSON.stringify(binding)), bytes);
    criterion.bindingSha256 = digest(canonicalJSON(binding));
    const input = { id: 'deployment-bound-' + bytes, title: 'Native binding byte boundary.',
      acceptance: { criterion } };
    const first = f.store.createTask(input, context(f.holder));
    assert.deepEqual(f.store.getTask(input.id).acceptance.criterion, criterion);
    const event = f.store.events({ taskId: input.id }).items.find(item => item.seq === first.eventSeq);
    assert.ok(Object.hasOwn(event.details, 'requestDeploymentPins'));
    if (bytes === 16384) assert.deepEqual(event.details.requestDeploymentPins.expectedBinding, binding);
    else {
      assert.equal(event.details.requestDeploymentPins, null);
      assert.equal(JSON.stringify(event.details).includes(binding.targetRoot), false);
    }
    assert.ok(Buffer.byteLength(JSON.stringify(first)) <= 2048);
  }
});

test('arbitrary native deployment criteria remain accepted while incompatible replay pins stay unavailable', t => {
  const f = fixture(t), original = deploymentCriterionFixture(f);
  const variants = [
    { type: 'deployment-manifest', native: { body: 'NONPUBLIC_NATIVE_CRITERION' } },
    { ...original.criterion, bindingSha256: '0'.repeat(64) },
    { ...original.criterion, native: { body: 'NONPUBLIC_NATIVE_CRITERION' } },
    { ...original.criterion, expectedBinding: { ...original.criterion.expectedBinding,
      native: { body: 'NONPUBLIC_NATIVE_BINDING' } } },
  ];
  for (const [index, criterion] of variants.entries()) {
    const input = { id: 'native-deployment-' + index, title: 'Native criterion remains supported.',
      acceptance: { criterion } }, request = context(f.holder);
    const first = f.store.createTask(input, request);
    const event = f.store.events({ taskId: input.id }).items.find(item => item.seq === first.eventSeq);
    assert.deepEqual(f.store.getTask(input.id).acceptance.criterion, criterion);
    assert.ok(Object.hasOwn(event.details, 'requestDeploymentPins'));
    assert.equal(event.details.requestDeploymentPins, null);
    assert.equal(JSON.stringify(event.details).includes('NONPUBLIC_'), false);
    const beforeReplay = f.snapshot();
    assert.deepEqual(f.store.createTask(input, request), first);
    assert.deepEqual(f.snapshot(), beforeReplay);
  }
  const ordinaryCreate = f.store.events({ taskId: f.id }).items.find(item => item.action === 'create');
  assert.equal(Object.hasOwn(ordinaryCreate.details, 'requestDeploymentPins'), false);
});

for (const variant of [
  { label: 'complete initial arrays', compatible: true, shape: roles => ({ upsert: roles, remove: [] }) },
  { label: 'omitted remove', compatible: false, shape: roles => ({ upsert: roles }) },
  { label: 'omitted upsert on an existing policy', compatible: false, preseed: true,
    shape: () => ({ remove: [] }) },
  { label: 'empty arrays on an existing policy', compatible: false, preseed: true,
    shape: () => ({ upsert: [], remove: [] }) },
  { label: 'extra native grant field', compatible: false,
    shape: roles => ({ upsert: roles, remove: [], coordinatorSessionUuids: [] }) },
  { label: 'requested removal with no existing row', compatible: false,
    shape: roles => ({ upsert: roles, remove: ['never-present'] }) },
  { label: 'noninitial policy revision', compatible: false, preseed: true,
    shape: roles => ({ upsert: roles, remove: [] }) },
]) {
  test('policy event retains original seed compatibility for ' + variant.label + ' through receipt expiry', t => {
    const f = fixture(t), roleId = 'fixture-policy-authority';
    const writer = f.open({ rolePolicies: { [roleId]: { capacity: 1 } },
      rolePolicyAuthority: { roleIds: [roleId] } });
    const authorityId = 'policy-authority-task';
    writer.createTask({ id: authorityId, title: 'Hold the configured policy authority.',
      role: roleId, acceptance: 'Keep native policy authority and original intent.' }, context(f.holder));
    writer.claimTask(authorityId, {}, context(f.holder, writer.getTask(authorityId)));
    const roles = [{ id: roleId, capacity: 1, criticality: 'critical' },
      { id: 'fixture-worker', capacity: 2, criticality: 'critical' }];
    if (variant.preseed) writer.updateRolePolicy({ upsert: roles, remove: [] },
      { requestId: randomUUID(), actor: f.holder, expectedPolicyRevision: null });
    const input = variant.shape(roles), request = { requestId: randomUUID(), actor: f.holder,
      expectedPolicyRevision: variant.preseed ? 1 : null };
    const first = writer.updateRolePolicy(input, request, { includeOutcome: true });
    assert.equal(first.replayed, false);
    const event = writer.events({ limit: 1000 }).items.find(item => item.seq === first.result.eventSeq);
    assert.equal(event.subjectKind, 'role_policy');
    assert.equal(event.taskId, null);
    assert.equal(event.action, 'role_policy_update');
    assert.equal(event.beforeRevision, request.expectedPolicyRevision);
    assert.equal(event.afterRevision, first.result.revision);
    assert.deepEqual(event.actor, { ...f.holder, role: null });
    assert.equal(event.details.requestId, request.requestId);
    assert.ok(Object.hasOwn(event.details, 'requestSeedCompatible'));
    assert.equal(event.details.requestSeedCompatible, variant.compatible);
    assert.deepEqual(event.details.changedRoleIds, (input.upsert ?? []).map(role => role.id));
    assert.deepEqual(event.details.removedRoleIds, []);
    for (const key of ['request', 'input', 'roles', 'upsert', 'remove', 'catalogue']) {
      assert.equal(Object.hasOwn(event.details, key), false);
    }
    assert.equal(JSON.stringify(event.details).includes('"capacity"'), false);
    assert.ok(Buffer.byteLength(JSON.stringify(first.result)) <= 2048);
    const expectedDigest = digest(canonicalJSON({ projectId: event.projectId,
      operation: 'role_policy_update', actor: event.actor,
      expectedPolicyRevision: event.beforeRevision, input }));
    assert.equal(first.result.digest, expectedDigest);
    const afterPolicy = writer.getRolePolicy();
    if (afterPolicy.header.roleCount > 0) {
      writer.updateRolePolicy({ upsert: [{ ...roles[1], capacity: 3 }] },
        { requestId: randomUUID(), actor: f.holder, expectedPolicyRevision: afterPolicy.header.revision });
      assert.notDeepEqual(writer.getRolePolicy(), afterPolicy);
    }
    writer.editTask(authorityId, { title: 'Later authority task state.' },
      context(f.holder, writer.getTask(authorityId)));
    const current = writer.getRolePolicy(), currentTask = writer.getTask(authorityId);
    let authorizations = 0;
    const replayStore = f.open({ authorize: () => { authorizations++; throw new Error('Historical policy authorized again'); } });
    const changedInput = { ...input, remove: input.remove?.length ? [] : ['different-removal'] };
    const checkConflicts = () => {
      assert.throws(() => replayStore.updateRolePolicy(changedInput, request), { code: 'REQUEST_ID_CONFLICT' });
      for (const actor of [
        { ...request.actor, name: 'Changed original full actor name.' },
        { ...request.actor, role: 'different-declared-role' },
        person('different actor session'),
      ]) assert.throws(() => replayStore.updateRolePolicy(input, { ...request, actor }),
        { code: 'REQUEST_ID_CONFLICT' });
      assert.throws(() => replayStore.updateRolePolicy(input,
        { ...request, expectedPolicyRevision: request.expectedPolicyRevision === null ? 1 : null }),
      { code: 'REQUEST_ID_CONFLICT' });
    };
    const beforeLive = f.snapshot();
    assert.deepEqual(replayStore.updateRolePolicy(input, request, { includeOutcome: true }),
      { result: first.result, replayed: true });
    checkConflicts();
    assert.deepEqual(f.snapshot(), beforeLive);
    f.advance(DAY_MS + 1); f.cleanup();
    const evidence = writer.getRequestEvidence(request.requestId, { expectedDigest });
    assert.equal(evidence.receipt, null);
    assert.equal(evidence.committed.source, 'event');
    assert.equal(evidence.committed.eventSeq, event.seq);
    assert.equal(evidence.committed.digest, expectedDigest);
    assert.deepEqual(writer.events({ limit: 1000 }).items.find(item => item.seq === event.seq), event);
    const beforeExpired = f.snapshot();
    assert.throws(() => replayStore.updateRolePolicy(input, request), error => {
      assert.equal(error.code, 'ALREADY_COMMITTED');
      assert.equal(error.details.effect, 'committed');
      assert.equal(error.details.committed.eventSeq, event.seq);
      assert.equal(error.details.currentRevision, current.header.revision);
      return true;
    });
    checkConflicts();
    assert.equal(authorizations, 0);
    assert.deepEqual(f.snapshot(), beforeExpired);
    assert.deepEqual(writer.getRolePolicy(), current);
    assert.deepEqual(writer.getTask(authorityId), currentTask);
  });
}
