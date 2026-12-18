import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { beadsOptions } from './support/beads.mjs';

const person = name => ({ sessionUuid: randomUUID(), name, role: 'fixture' });
const context = (actor, task, extra = {}) => ({
  requestId: randomUUID(), actor,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
  ...extra,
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

const input = (decision = 'accepted') => ({
  decision, rationale: 'Checked the stated fixture criterion.', artifactRef: 'fixture:evidence',
});
const digest = value => createHash('sha256').update(canonicalJSON(value)).digest('hex');
const proof = task => ({ verification: { ref: task.currentTechnicalReview.ref } });

function fixture(t, acceptance = 'Match the fixture note.') {
  const dir = mkdtempSync(join(tmpdir(), 'shift-manual-review-'));
  const holder = person('holder'), reviewer = person('reviewer'), coordinator = person('coordinator');
  const reviewers = new Set([reviewer.sessionUuid]);
  const artifact = {
    ref: 'fixture:evidence', realPath: join(dir, 'evidence.txt'), sha256: digest('fixture'), bytes: 7,
  };
  let clock = 2000000000000;
  // Store tests use a trusted synthetic inspector. Filesystem confinement and
  // real hashing are exercised by manual-review-verification.test.mjs.
  const controls = {
    inspections: 0, verifications: [], inspect: () => ({ ...artifact, identity: { fixture: true } }),
    verify: () => true,
  };
  const handles = [];
  const settings = {
    dbPath: join(dir, 'beads'), projectId: 'manual-review-fixture', ...beadsOptions(),
    leaseMs: 10000, now: () => clock,
    authorize: ({ action, actor }) => {
      if (action === 'technical_review') return reviewers.has(actor.sessionUuid);
      if (action === 'finish') return true;
      if (action === 'reassign') return actor.sessionUuid === coordinator.sessionUuid;
      if (action === 'author_acceptance') return false;
      return undefined;
    },
    inspectReviewEvidence: argument => { controls.inspections++; return controls.inspect(argument); },
    verifyEvidence: argument => { controls.verifications.push(argument); return controls.verify(argument); },
    verifyInspection: () => true,
  };
  const open = (more = {}) => {
    const handle = openStore({ ...settings, ...more }); handles.push(handle); return handle;
  };
  t.after(() => {
    for (const handle of handles) { try { handle.close(); } catch {} }
    rmSync(dir, { recursive: true, force: true });
  });
  const store = open({ initialize: true });
  const create = (criterion = acceptance) => {
    const created = taskAfter(store, store.createTask({ title: 'Review fixture', acceptance: criterion }, context(holder)));
    const receipt = store.claimTask(created.id, {}, context(holder, created));
    return { receipt, requestId: receipt.requestId, task: taskAfter(store, receipt) };
  };
  const claimed = create();
  return { store, open, create, holder, reviewer, coordinator, reviewers, artifact, controls,
    task: claimed.task, claimRequestId: claimed.requestId, dbPath: settings.dbPath,
    now: () => clock, advance: ms => { clock += ms; } };
}

test('technical review needs explicit authority and current assignment before inspecting evidence', t => {
  const f = fixture(t);
  const deny = actor => f.store.reviewTask(f.task.id, input(), context(actor, f.task));
  for (const actor of [f.holder, f.coordinator, person('unlisted')]) {
    assert.throws(() => deny(actor), { code: 'NOT_AUTHORIZED' });
  }
  const noPolicy = f.open({ authorize: undefined });
  assert.throws(() => noPolicy.reviewTask(f.task.id, input(), context(f.reviewer, f.task)),
    { code: 'NOT_AUTHORIZED' });
  assert.throws(() => f.store.reviewTask(f.task.id, input(),
    context(f.reviewer, f.task, { assignmentId: randomUUID() })), { code: 'STALE_ASSIGNMENT' });
  assert.throws(() => f.store.reviewTask(f.task.id, input(),
    context(f.reviewer, f.task, { expectedRevision: f.task.revision - 1 })), { code: 'REVISION_CONFLICT' });
  assert.throws(() => f.store.reviewTask(f.task.id, { ...input(), rationale: ' ' },
    context(f.reviewer, f.task)), { code: 'INVALID_INPUT' });
  const noInspector = f.open({ inspectReviewEvidence: undefined });
  assert.throws(() => noInspector.reviewTask(f.task.id, input(), context(f.reviewer, f.task)),
    { code: 'EVIDENCE_UNVERIFIED' });
  assert.equal(f.controls.inspections, 0);
  assert.deepEqual(f.store.getTask(f.task.id), f.task);
  assert.equal(f.store.events({}).items.length, 2);
  // Fresh builtin manual criteria must be valid before they enter the store.
  // Historical reads and request replay preserve their original stored records.
  for (const criterion of [{ type: 'manual' }, { type: 'manual', description: ' ' },
    { type: 'manual', description: 17 }]) {
    assert.throws(() => f.create({ criterion }), { code: 'INVALID_MANUAL_CRITERION' });
    assert.deepEqual(f.store.getTask(f.task.id), f.task);
    assert.equal(f.store.events({}).items.length, 2);
  }
  assert.equal(f.controls.inspections, 0);
});

test('admitted holder review persists exact receipt and event while author acceptance remains separate', t => {
  const f = fixture(t, {
    criterion: { type: 'manual', description: 'Read the fixture note.' }, requiresAuthorAcceptance: true,
  });
  f.reviewers.add(f.holder.sessionUuid);
  const ctx = context(f.holder, f.task);
  const reviewed = f.store.reviewTask(f.task.id, input(), ctx);
  const task = taskAfter(f.store, reviewed), record = task.currentTechnicalReview;
  assert.equal(record.ref, 'review:' + ctx.requestId);
  assert.equal(record.reviewedRevision, f.task.revision);
  assert.equal(record.committedRevision, f.task.revision + 1);
  assert.equal(record.criterionSha256, digest(f.task.acceptance.criterion));
  assert.equal(record.runSha256, digest(null));
  assert.equal(record.assignmentId, f.task.assignment.id);
  assert.equal(record.assignmentGeneration, f.task.assignment.generation);
  assert.equal(record.holderSessionUuid, f.holder.sessionUuid);
  assert.deepEqual(record.reviewer, f.holder);
  assert.deepEqual(record.artifact, f.artifact);
  assert.deepEqual(task.assignment, f.task.assignment);
  assert.deepEqual(task.run, f.task.run);
  assert.deepEqual(task.acceptance, f.task.acceptance);
  assert.equal(task.state, 'in_progress');
  for (const key of ['lastVerified', 'lastConfirmed', 'evidence', 'authorAcceptance']) assert.equal(task[key], null);
  const receipt = f.store.getRequest(ctx.requestId);
  assert.deepEqual(receipt.result, reviewed);
  assert.equal(receipt.result.operation, 'technical_review');
  assert.equal(receipt.result.result.reviewRef, record.ref);
  assert.equal(receipt.result.result.decision, record.decision);
  assert.equal(receipt.result.digest, record.requestDigest);
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  const events = f.store.events({ taskId: task.id }).items;
  assert.equal(events.at(-1).action, 'technical_review');
  assert.deepEqual(events.at(-1).details.technicalReview, record);
  assert.equal(events.some(event => event.action === 'technical_acceptance'), false);
  const data = { verification: { ref: record.ref, reviewRecord: { decision: 'rejected', taskId: 'forged' } } };
  const finished = taskAfter(f.store, f.store.finishTask(task.id, data, context(f.holder, task)));
  assert.deepEqual(f.controls.verifications.at(-1).reviewRecord, record);
  assert.equal(finished.state, 'awaiting_author');
  assert.equal(finished.authorAcceptance, null);
  assert.equal(finished.evidence, record.ref);
  assert.throws(() => f.store.recordAuthorAcceptance(task.id,
    { decision: 'accepted', evidence: 'fixture:author' }, context(f.holder, finished)),
  { code: 'NOT_AUTHORIZED' });
});

test('immediate finish survives physical deletion of a fresh review receipt under live ownership', t => {
  const f = fixture(t), ctx = context(f.reviewer, f.task), now = f.now();
  const reviewed = taskAfter(f.store, f.store.reviewTask(f.task.id, input(), ctx));
  const record = reviewed.currentTechnicalReview;
  const receipt = f.store.getRequest(ctx.requestId);
  assert.ok(receipt);
  assert.equal(record.decision, 'accepted');
  assert.equal(reviewed.state, 'in_progress');
  assert.equal(record.assignmentId, reviewed.assignment.id);
  assert.equal(receipt.result.digest, record.requestDigest);
  assert.equal(record.ref, 'review:' + ctx.requestId);
  assert.equal(record.reviewer.sessionUuid, f.reviewer.sessionUuid);
  assert.ok(Date.parse(reviewed.assignment.expiresAt) > now);
  const events = f.store.events({ taskId: reviewed.id }).items;
  assert.equal(events.at(-1).action, 'technical_review');
  assert.deepEqual(events.at(-1).details.technicalReview, record);
  assert.ok(statSync(f.dbPath).isFile());
  const db = new DatabaseSync(f.dbPath);
  try {
    const row = db.prepare('SELECT digest, expires_ms FROM receipts WHERE request_id=?').get(ctx.requestId);
    assert.ok(row);
    assert.equal(row.digest, record.requestDigest);
    assert.ok(row.expires_ms > now, 'The deleted receipt must still be fresh.');
    assert.equal(db.prepare('DELETE FROM receipts WHERE request_id=?').run(ctx.requestId).changes, 1);
    assert.equal(db.prepare('SELECT request_id FROM receipts WHERE request_id=?').get(ctx.requestId), undefined);
  } finally {
    db.close();
  }
  assert.equal(f.now(), now);
  const evidence = f.store.getRequestEvidence(ctx.requestId);
  assert.equal(evidence.receipt, null);
  assert.equal(evidence.committed.requestId, ctx.requestId);
  assert.equal(evidence.committed.digest, record.requestDigest);
  assert.equal(evidence.committed.operation, 'technical_review');
  assert.equal(evidence.committed.actorId, f.reviewer.sessionUuid);
  assert.equal(evidence.committed.target.kind, 'task');
  assert.equal(evidence.committed.target.id, reviewed.id);
  assert.equal(evidence.committed.source, 'event');
  assert.throws(() => f.store.getRequest(ctx.requestId), { code: 'ALREADY_COMMITTED' });
  assert.deepEqual(f.store.getTask(reviewed.id), reviewed);
  assert.deepEqual(f.store.events({ taskId: reviewed.id }).items, events);
  assert.ok(Date.parse(reviewed.assignment.expiresAt) > f.now());
  const finished = taskAfter(f.store, f.store.finishTask(reviewed.id, proof(reviewed),
    context(f.holder, reviewed)));
  assert.equal(finished.state, 'completed');
  assert.equal(finished.evidence, record.ref);
  assert.equal(f.controls.inspections, 1);
  assert.equal(f.controls.verifications.length, 1);
  assert.deepEqual(f.controls.verifications[0].reviewRecord, record);
  assert.equal(f.now(), now);
});

test('lost review reply replays before policy, changed task and artifact inspection; input conflict remains', t => {
  const f = fixture(t), ctx = context(f.reviewer, f.task), data = input();
  const reviewed = f.store.reviewTask(f.task.id, data, ctx);
  const reviewedTask = taskAfter(f.store, reviewed);
  f.reviewers.clear();
  f.controls.inspect = () => { throw new Error('Artifact is no longer readable'); };
  const changed = taskAfter(f.store, f.store.commentTask(f.task.id, { text: 'Later observation.' },
    context(f.holder, reviewedTask)));
  const replay = f.store.reviewTask(f.task.id, data, ctx);
  assert.deepEqual(replay, reviewed);
  assert.equal(f.controls.inspections, 1);
  assert.deepEqual(f.store.getTask(f.task.id), changed);
  assert.deepEqual(f.store.getRequest(ctx.requestId).result, reviewed);
  assert.equal(f.store.events({ taskId: f.task.id }).items.filter(x => x.action === 'technical_review').length, 1);
  assert.throws(() => f.store.reviewTask(f.task.id, { ...data, rationale: 'Different judgment.' }, ctx),
    { code: 'REQUEST_ID_CONFLICT' });
});

test('fresh consumption rechecks the recorded reviewer and rejects forged or unrelated review references', t => {
  const f = fixture(t);
  const reviewed = taskAfter(f.store, f.store.reviewTask(f.task.id, input(), context(f.reviewer, f.task)));
  f.reviewers.clear();
  f.reviewers.add(f.holder.sessionUuid); // Finisher admission cannot substitute for the recorded reviewer.
  assert.throws(() => f.store.finishTask(reviewed.id, proof(reviewed), context(f.holder, reviewed)),
    { code: 'NOT_AUTHORIZED' });
  assert.equal(f.controls.verifications.length, 0);
  f.reviewers.add(f.reviewer.sessionUuid);
  for (const ref of ['review:missing-request', 'review:' + f.claimRequestId]) {
    assert.throws(() => f.store.finishTask(reviewed.id,
      { verification: { ref, reviewRecord: reviewed.currentTechnicalReview } }, context(f.holder, reviewed)),
    { code: 'VERIFICATION_RECORD_INVALID' });
  }
  const other = f.create().task;
  assert.throws(() => f.store.finishTask(other.id, proof(reviewed), context(f.holder, other)),
    { code: 'VERIFICATION_RECORD_INVALID' });
  assert.deepEqual(f.store.getTask(reviewed.id), reviewed);
  assert.deepEqual(f.store.getTask(other.id), other);
  const ctx = context(f.holder, reviewed), data = proof(reviewed);
  const finished = f.store.finishTask(reviewed.id, data, ctx);
  assert.equal(taskAfter(f.store, finished).state, 'completed');
  assert.equal(f.controls.verifications.at(-1).reviewRecord.reviewer.sessionUuid, f.reviewer.sessionUuid);
  f.reviewers.clear();
  f.controls.verify = () => { throw new Error('Fresh verification would fail now'); };
  assert.deepEqual(f.store.finishTask(reviewed.id, data, ctx), finished);
  assert.equal(f.controls.verifications.length, 1);
});

test('rejected reviews cannot finish; renewal preserves review and reassignment invalidates it', t => {
  const f = fixture(t);
  let task = taskAfter(f.store, f.store.reviewTask(f.task.id, input('rejected'), context(f.reviewer, f.task)));
  assert.throws(() => f.store.finishTask(task.id, proof(task), context(f.holder, task)),
    { code: 'EVIDENCE_UNVERIFIED' });
  task = taskAfter(f.store, f.store.reviewTask(task.id, input(), context(f.reviewer, task)));
  const firstRef = proof(task), acceptedReview = task.currentTechnicalReview;
  const beforeRenewal = task, renewalEvents = f.store.events({ taskId: task.id });
  task = taskAfter(f.store, f.store.renewTask(task.id, { progress: 'A later fixture checkpoint.', evidence: 'fixture:checkpoint' },
    renewalContext(f.holder, task)));
  assert.equal(task.revision, beforeRenewal.revision);
  assert.equal(task.assignment.renewalNumber, beforeRenewal.assignment.renewalNumber + 1);
  assert.deepEqual(f.store.events({ taskId: task.id }), renewalEvents);
  // Neutral progress preserves the review without a task revision or event.
  assert.deepEqual(task.currentTechnicalReview, acceptedReview);
  assert.equal(taskAfter(f.store, f.store.finishTask(task.id, firstRef, context(f.holder, task))).state, 'completed');
  assert.equal(f.controls.verifications.length, 1);

  task = f.create().task;
  task = taskAfter(f.store, f.store.reviewTask(task.id, input(), context(f.reviewer, task)));
  const secondRef = proof(task), before = task, successor = person('successor');
  task = taskAfter(f.store, f.store.reassignTask(task.id, { to: successor, reason: 'Fixture handoff.' },
    context(f.coordinator, task)));
  assert.equal(task.assignment.generation, before.assignment.generation + 1);
  assert.throws(() => f.store.finishTask(task.id, secondRef, context(f.holder, before)),
    { code: 'REVISION_CONFLICT' });
  assert.throws(() => f.store.finishTask(task.id, secondRef,
    context(f.holder, task, { assignmentId: before.assignment.id })), { code: 'STALE_ASSIGNMENT' });
  assert.throws(() => f.store.finishTask(task.id, secondRef, context(successor, task)),
    { code: 'VERIFICATION_STALE' });
  assert.equal(f.controls.verifications.length, 1, 'Stale ownership must not invoke evidence verification.');
});

test('review does not renew an expired assignment or bypass pending run and question fences', t => {
  const f = fixture(t);
  let task = taskAfter(f.store, f.store.waitTask(f.task.id, {
    run: { runId: 'fixture-run', instance: { runnerKind: 'fixture', runnerId: 'fixture-runner',
      processId: null, startFingerprint: null } },
    nextAction: 'Inspect the existing fixture operation.', release: false,
  }, context(f.holder, f.task)));
  const run = structuredClone(task.run), assignment = structuredClone(task.assignment);
  task = taskAfter(f.store, f.store.reviewTask(task.id, input(), context(f.reviewer, task)));
  assert.deepEqual(task.run, run);
  assert.deepEqual(task.assignment, assignment);
  assert.equal(task.state, 'waiting');
  assert.equal(task.currentTechnicalReview.runId, run.runId);
  assert.equal(task.currentTechnicalReview.runSha256, digest(run));
  assert.throws(() => f.store.finishTask(task.id, proof(task), context(f.holder, task)),
    { code: 'RUN_NOT_COMPLETED' });
  f.advance(10001);
  task = taskAfter(f.store, f.store.reviewTask(task.id, input(), context(f.reviewer, task)));
  assert.deepEqual(task.assignment, assignment);
  assert.throws(() => f.store.finishTask(task.id, proof(task), context(f.holder, task)),
    { code: 'ASSIGNMENT_EXPIRED' });
  let questioned = f.create().task;
  questioned = taskAfter(f.store, f.store.commentTask(questioned.id, { kind: 'question', text: 'Unresolved fixture question?' },
    context(f.holder, questioned)));
  questioned = taskAfter(f.store, f.store.reviewTask(questioned.id, input(), context(f.reviewer, questioned)));
  assert.throws(() => f.store.finishTask(questioned.id, proof(questioned), context(f.holder, questioned)),
    { code: 'OPEN_QUESTIONS' });
  assert.equal(f.controls.verifications.length, 0);
});

test('a concurrent second client wins the revision CAS without an orphan review receipt or retry', t => {
  const f = fixture(t), peer = f.open(), ctx = context(f.reviewer, f.task);
  let competitor;
  f.controls.inspect = ({ task }) => {
    competitor = taskAfter(peer, peer.commentTask(task.id, { text: 'Concurrent native authority mutation.' },
      context(f.holder, task)));
    return f.artifact;
  };
  assert.throws(() => f.store.reviewTask(f.task.id, input(), ctx), { code: 'REVISION_CONFLICT' });
  assert.equal(f.controls.inspections, 1);
  assert.equal(f.store.getRequest(ctx.requestId), null);
  assert.deepEqual(f.store.getTask(f.task.id), competitor);
  assert.equal(competitor.currentTechnicalReview, undefined);
  assert.equal(f.store.events({ taskId: f.task.id }).items.some(event => event.action === 'technical_review'), false);
});

test('trusted embedding keeps legacy verification refs but cannot bypass the review reference protocol', t => {
  const f = fixture(t);
  assert.throws(() => f.store.finishTask(f.task.id,
    { verification: { ref: 'review:forged', reviewRecord: { decision: 'accepted' } } },
    context(f.holder, f.task)), { code: 'VERIFICATION_RECORD_INVALID' });
  assert.equal(f.controls.verifications.length, 0);
  const finished = taskAfter(f.store, f.store.finishTask(f.task.id,
    { verification: { ref: 'custom:trusted-embedding-proof' } }, context(f.holder, f.task)));
  assert.equal(finished.state, 'completed');
  assert.equal(f.controls.verifications.length, 1);
  assert.equal(f.controls.verifications[0].reviewRecord, undefined);
});
