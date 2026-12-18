import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { openStore } from '../src/store.mjs';

const person = name => ({ sessionUuid: randomUUID(), name });
const context = (actor, task, extra = {}) => ({
  requestId: randomUUID(), actor,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
  ...extra,
});

function committedTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false, 'The committed reply is a short receipt.');
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-task-edits-'));
  const handles = new Set(), actor = person('Task owner'), reviewer = person('Fixture reviewer');
  let time = 2000000000000;
  t.after(() => {
    const errors = [];
    for (const handle of handles) { try { handle.close(); } catch (error) { errors.push(error); } }
    try { rmSync(directory, { recursive: true, force: true }); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Task-edit fixture cleanup failed.');
  });
  const bytes = Buffer.from('Temporary task-domain verification evidence.\n');
  const proof = {
    ref: 'fixture:task-edit-proof', realPath: join(directory, 'proof.txt'),
    bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
  };
  writeFileSync(proof.realPath, bytes);
  const settings = {
    adapter: 'sqlite', dbPath: join(directory, 'coordination.sqlite'),
    projectId: 'task-edit-fixture', leaseMs: 10000,
    authorize: ({ action, actor: caller }) => {
      if (action === 'technical_review') return caller.sessionUuid === reviewer.sessionUuid;
      if (['edit', 'cancel', 'finish', 'author_acceptance'].includes(action)) return caller.sessionUuid === actor.sessionUuid;
      return undefined;
    },
    inspectReviewEvidence: () => ({ ...proof }),
    verifyEvidence: ({ verification, reviewRecord }) => readFileSync(proof.realPath).equals(bytes) &&
      (verification?.ref === proof.ref || Boolean(reviewRecord &&
        verification?.ref === reviewRecord.ref && reviewRecord.artifact.sha256 === proof.sha256)),
    verifyInspection: () => true,
    ...options, now: () => time,
  };
  const open = extra => {
    const handle = openStore({ ...settings, initialize: false, ...extra });
    handles.add(handle); return handle;
  };
  const store = open({ initialize: true });
  assert.equal(readFileSync(settings.dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const create = (input = {}) => committedTask(store, store.createTask({
    title: 'Original task', source: 'fixture:original', nextAction: 'Original next action.',
    acceptance: { criterion: { type: 'manual', description: 'Read the temporary evidence.' },
      requiresAuthorAcceptance: false }, ...input,
  }, context(actor)));
  const claim = (task, holder = actor) => committedTask(store, store.claimTask(task.id, {}, context(holder, task)));
  const review = (task, decision = 'accepted') => store.reviewTask(task.id, {
    decision, artifactRef: proof.ref, rationale: 'Read the temporary task-domain evidence.',
  }, context(reviewer, task));
  const complete = input => {
    const task = claim(create(input));
    return committedTask(store, store.finishTask(task.id, { verification: { ref: proof.ref } }, context(actor, task)));
  };
  return { store, actor, reviewer, proof, create, claim, review, complete, open,
    now: () => time, advance: delta => { time += delta; },
    closeAll: () => { for (const handle of handles) handle.close(); handles.clear(); } };
}

function durable(store, id) {
  return { task: store.getTask(id), events: store.events({ limit: 1000 }).items };
}
function refused(store, task, method, input, request, code) {
  const before = durable(store, task.id);
  assert.throws(() => store[method](task.id, input, request), { code });
  assert.deepEqual(durable(store, task.id), before, method + ' refusal must not write task or history.');
  assert.equal(store.getRequest(request.requestId), null);
}
function rejectCreate(f, input, code) {
  const events = f.store.events({ limit: 1000 }), request = context(f.actor);
  assert.throws(() => f.store.createTask({ title: 'Invalid dependency fixture', acceptance: 'Fixture.', ...input }, request), { code });
  assert.throws(() => f.store.getTask(input.id), { code: 'TASK_NOT_FOUND' });
  assert.deepEqual(f.store.events({ limit: 1000 }), events);
  assert.equal(f.store.getRequest(request.requestId), null);
}
function observeDomainRun(f, task, state) {
  // A trusted domain fixture, not a claim about a real process or machine run.
  const run = { runId: 'edit-run-' + randomUUID(), resourceId: task.resource,
    receiptRef: 'fixture:domain-run', assignmentId: task.assignment.id };
  return committedTask(f.store, f.store.waitTask(task.id, { run,
    inspection: { ...run, state, observedAt: new Date(f.now()).toISOString() },
    nextAction: 'Reconcile the same fixture operation.', release: false,
  }, context(f.actor, task)));
}

test('editing changes requested fields, preserves omissions and retains the author-required flag', t => {
  const f = fixture(t), dependency = f.create();
  let task = f.create({ dependencies: [dependency.id], priority: 3,
    acceptance: { criterion: 'Original criterion.', requiresAuthorAcceptance: true } });
  const original = task;
  task = committedTask(f.store, f.store.editTask(task.id, { title: 'Edited title' }, context(f.actor, task)));
  for (const key of ['source', 'priority', 'acceptance', 'dependencies', 'nextAction', 'assignment', 'assignmentGeneration', 'run']) {
    assert.deepEqual(task[key], original[key], 'Omitted field must survive: ' + key);
  }
  const criterion = { type: 'manual', description: 'A new explicit criterion.' };
  const changes = { source: '', nextAction: '', priority: 0, criterion, dependencies: [] };
  const request = context(f.actor, task), result = f.store.editTask(task.id, changes, request);
  const changed = committedTask(f.store, result);
  assert.equal(changed.title, 'Edited title');
  assert.equal(changed.source, '');
  assert.equal(changed.nextAction, '');
  assert.equal(changed.priority, 0);
  assert.deepEqual(changed.dependencies, []);
  assert.deepEqual(changed.acceptance, { criterion, requiresAuthorAcceptance: true });
  assert.equal(changed.revision, task.revision + 1);
  assert.deepEqual(f.store.getRequest(request.requestId).result, result);
});

test('edit and cancellation require explicit authority and an unchanged task revision', t => {
  const f = fixture(t), task = f.claim(f.create());
  const noGrant = f.open({ authorize: undefined });
  refused(noGrant, task, 'editTask', { title: 'Denied' }, context(f.actor, task), 'NOT_AUTHORIZED');
  refused(f.store, task, 'editTask', { title: 'Denied' }, context(person('Other editor'), task), 'NOT_AUTHORIZED');
  refused(f.store, task, 'editTask', { title: 'Stale' },
    context(f.actor, task, { expectedRevision: task.revision - 1 }), 'REVISION_CONFLICT');
  for (const changes of [{}, { reason: 'Reason alone is not an edit.' }, { priority: 5 }, { assignment: null }]) {
    refused(f.store, task, 'editTask', changes, context(f.actor, task), 'INVALID_INPUT');
  }
  const cancellation = { reason: 'No longer needed.' };
  refused(noGrant, task, 'cancelTask', cancellation, context(f.actor, task), 'NOT_AUTHORIZED');
  refused(f.store, task, 'cancelTask', cancellation,
    context(f.actor, task, { expectedRevision: task.revision - 1 }), 'REVISION_CONFLICT');
});

test('create and edit reject missing, self and indirect cyclic dependencies without partial history', t => {
  const f = fixture(t), a = f.create(), b = f.create({ dependencies: [a.id] });
  const c = f.create({ dependencies: [b.id] });
  refused(f.store, a, 'editTask', { dependencies: ['missing-task'] }, context(f.actor, a), 'TASK_NOT_FOUND');
  refused(f.store, a, 'editTask', { dependencies: [a.id] }, context(f.actor, a), 'DEPENDENCY_CYCLE');
  refused(f.store, a, 'editTask', { dependencies: [c.id] }, context(f.actor, a), 'DEPENDENCY_CYCLE');
  const self = 'self-' + randomUUID();
  rejectCreate(f, { id: self, dependencies: [self] }, 'DEPENDENCY_CYCLE');
  rejectCreate(f, { id: 'missing-' + randomUUID(), dependencies: ['missing-task'] }, 'TASK_NOT_FOUND');
  assert.deepEqual(f.store.getTask(b.id).dependencies, [a.id]);
  assert.deepEqual(f.store.getTask(c.id).dependencies, [b.id]);
});

test('authorized administrative clearing preserves ownership and cannot erase unresolved run blockers', t => {
  const f = fixture(t);
  let task = f.claim(f.create());
  task = committedTask(f.store, f.store.editTask(task.id, { blocker: 'Waiting for an administrative answer.' }, context(f.actor, task)));
  assert.equal(task.state, 'blocked');
  refused(f.store, task, 'editTask', { blocker: null }, context(f.actor, task), 'INVALID_INPUT');
  const cleared = committedTask(f.store, f.store.editTask(task.id, { blocker: null, reason: 'The answer is recorded.' }, context(f.actor, task)));
  assert.equal(cleared.blocker, null);
  assert.equal(cleared.state, 'in_progress');
  assert.deepEqual(cleared.assignment, task.assignment);
  assert.deepEqual(cleared.run, task.run);
  for (const state of ['failed', 'unknown']) {
    let running = f.claim(f.create({ resource: 'blocked-' + state }));
    running = observeDomainRun(f, running, state);
    assert.ok(running.blocker);
    refused(f.store, running, 'editTask', { blocker: null, reason: 'Administrative edit cannot reconcile a run.' },
      context(f.actor, running), 'RUN_RECONCILIATION_REQUIRED');
  }
});

test('role and resource edits recheck capacity and move actual occupancy from old to new scope', t => {
  const f = fixture(t, { rolePolicies: {
    'old-role': { capacity: 1 }, 'new-role': { capacity: 1 }, 'busy-role': { capacity: 1 },
  } });
  const busy = f.claim(f.create({ role: 'busy-role', resource: 'busy-resource' }), person('Busy holder'));
  const owned = f.claim(f.create({ role: 'old-role', resource: 'old-resource' }));
  refused(f.store, owned, 'editTask', { role: 'busy-role' }, context(f.actor, owned), 'ROLE_BUSY');
  refused(f.store, owned, 'editTask', { resource: busy.resource }, context(f.actor, owned), 'RESOURCE_BUSY');
  const moved = committedTask(f.store, f.store.editTask(owned.id, { role: 'new-role', resource: 'new-resource' }, context(f.actor, owned)));
  assert.deepEqual(moved.assignment, owned.assignment);
  assert.equal(moved.assignmentGeneration, owned.assignmentGeneration);
  const oldScope = f.create({ role: 'old-role', resource: 'old-resource' });
  assert.equal(f.claim(oldScope, person('Old scope successor')).resource, 'old-resource');
  const occupiedRole = f.create({ role: 'new-role' }), occupiedResource = f.create({ resource: 'new-resource' });
  refused(f.store, occupiedRole, 'claimTask', {}, context(person('Role contender'), occupiedRole), 'ROLE_BUSY');
  refused(f.store, occupiedResource, 'claimTask', {}, context(person('Resource contender'), occupiedResource), 'RESOURCE_BUSY');
  assert.deepEqual(f.store.getTask(busy.id), busy);
});

for (const state of ['running', 'unknown']) {
  test(state + ' run cannot be retargeted and cancellation retains its original custody', t => {
    const f = fixture(t, { rolePolicies: { 'one-seat': { capacity: 1 } } });
    let task = f.claim(f.create({ role: 'one-seat', resource: 'kept-' + state }));
    task = observeDomainRun(f, task, state);
    refused(f.store, task, 'editTask', { resource: 'other-' + state }, context(f.actor, task), 'RUN_CONFLICT');
    const request = context(f.actor, task);
    const result = f.store.cancelTask(task.id, { reason: 'Work is no longer relevant.' }, request);
    const changed = committedTask(f.store, result);
    assert.equal(changed.state, 'cancelled');
    for (const key of ['assignment', 'assignmentGeneration', 'run', 'runHistory', 'resource', 'blocker', 'lastConfirmed']) {
      assert.deepEqual(changed[key], task[key], 'Cancellation must retain ' + key);
    }
    assert.equal(changed.cancellation.reason, 'not_relevant');
    assert.deepEqual(f.store.getRequest(request.requestId).result, result);
    const event = f.store.events({ taskId: task.id }).items.at(-1);
    assert.equal(event.details.assignmentCleared, false);
    assert.equal(event.details.retainedRunId, task.run.runId);
    const separateWork = f.create({ role: 'one-seat', resource: 'independent-' + state });
    assert.ok(f.claim(separateWork, person('Independent worker')).assignment,
      'Cancelled responsibility must not consume a productive seat.');
    f.advance(10001);
    const contender = f.create({ resource: task.resource });
    refused(f.store, contender, 'claimTask', {}, context(person('Resource contender'), contender), 'RESOURCE_BUSY');
    assert.deepEqual(f.store.getTask(task.id).run, task.run, 'Cancellation/expiry must not stop or replace the run.');
  });
}

test('idle cancellation records history, clears exact ownership and replays without satisfying dependencies', t => {
  const f = fixture(t, { rolePolicies: { 'one-seat': { capacity: 1 } } });
  let task = f.claim(f.create({ role: 'one-seat', resource: 'idle-resource' }));
  task = committedTask(f.store, f.store.commentTask(task.id, { text: 'Keep this pre-cancellation history.' }, context(f.actor, task)));
  const dependent = f.create({ dependencies: [task.id] });
  const input = { reason: 'The requested work is no longer needed.' };
  refused(f.store, task, 'cancelTask', input,
    context(f.actor, task, { assignmentGeneration: undefined }), 'INVALID_INPUT');
  refused(f.store, task, 'cancelTask', input,
    context(f.actor, task, { assignmentId: randomUUID() }), 'STALE_ASSIGNMENT');
  refused(f.store, task, 'cancelTask', input,
    context(f.actor, task, { assignmentGeneration: task.assignmentGeneration + 1 }), 'STALE_ASSIGNMENT');
  const request = context(f.actor, task), result = f.store.cancelTask(task.id, input, request);
  const changed = committedTask(f.store, result);
  const cancelled = changed;
  assert.equal(cancelled.state, 'cancelled');
  assert.equal(cancelled.assignment, null);
  assert.equal(cancelled.assignmentGeneration, task.assignmentGeneration + 1);
  assert.deepEqual(cancelled.comments, task.comments);
  assert.deepEqual(cancelled.runHistory, task.runHistory);
  assert.equal(cancelled.cancellation.reason, 'not_relevant');
  assert.equal(cancelled.cancellation.explanation, input.reason);
  assert.equal(cancelled.cancellation.by.sessionUuid, f.actor.sessionUuid);
  assert.equal(cancelled.cancellation.at, new Date(f.now()).toISOString());
  const event = f.store.events({ taskId: task.id }).items.at(-1);
  assert.equal(event.action, 'cancel');
  assert.equal(event.details.assignmentCleared, true);
  assert.deepEqual(event.details.previousAssignment, task.assignment);
  const receipt = f.store.getRequest(request.requestId);
  assert.deepEqual(receipt.result, result);
  refused(f.store, dependent, 'claimTask', {}, context(f.actor, dependent), 'DEPENDENCY_BLOCKED');
  refused(f.store, cancelled, 'cancelTask', { reason: 'A different fresh cancellation.' },
    context(f.actor, cancelled), 'TASK_FINALIZED');
  const replacement = f.create({ role: 'one-seat', resource: task.resource });
  assert.ok(f.claim(replacement, person('Replacement worker')).assignment);
  const later = committedTask(f.store, f.store.commentTask(task.id, { text: 'A later audit note.' }, context(f.actor, cancelled)));
  f.closeAll();
  const reopened = f.open(), beforeReplay = durable(reopened, task.id);
  assert.deepEqual(reopened.cancelTask(task.id, input, request), result);
  assert.deepEqual(reopened.getTask(task.id), later);
  assert.deepEqual(reopened.getRequest(request.requestId), receipt);
  assert.deepEqual(durable(reopened, task.id), beforeReplay);
  assert.throws(() => reopened.cancelTask(task.id, { ...input, reason: 'Changed request intent.' }, request),
    { code: 'REQUEST_ID_CONFLICT' });
  assert.deepEqual(durable(reopened, task.id), beforeReplay);
});

for (const requiresAuthorAcceptance of [false, true]) {
  test('neutral edit, note and renewal keep the original review usable; author-required=' + requiresAuthorAcceptance, t => {
    const f = fixture(t);
    const claimed = f.claim(f.create({ acceptance: {
      criterion: { type: 'manual', description: 'Read the temporary evidence.' }, requiresAuthorAcceptance,
    } }));
    const reviewed = f.review(claimed), reviewedTask = committedTask(f.store, reviewed);
    const record = reviewedTask.currentTechnicalReview;
    const originalReceipt = f.store.getRequest(reviewed.requestId);
    let task = committedTask(f.store, f.store.editTask(claimed.id, { title: 'Clarified title', source: '', nextAction: 'Continue.' },
      context(f.actor, reviewedTask)));
    task = committedTask(f.store, f.store.commentTask(task.id, { text: 'Progress note without changing the criterion.' }, context(f.actor, task)));
    f.advance(100);
    const renewalRequest = { ...context(f.actor, task), expectedRenewalNumber: task.assignment.renewalNumber };
    const beforeRenewal = task, beforeEvents = f.store.events({ taskId: task.id });
    const renewed = f.store.renewTask(task.id, { progress: 'Neutral progress.', evidence: f.proof.ref }, renewalRequest);
    task = committedTask(f.store, renewed);
    assert.equal(task.revision, beforeRenewal.revision);
    assert.equal(task.assignment.renewalNumber, beforeRenewal.assignment.renewalNumber + 1);
    assert.equal(renewed.eventSeq, null);
    assert.equal(renewed.result.renewalNumber, task.assignment.renewalNumber);
    assert.deepEqual(f.store.events({ taskId: task.id }), beforeEvents);
    assert.deepEqual(task.currentTechnicalReview, record);
    const finished = committedTask(f.store, f.store.finishTask(task.id, { verification: { ref: record.ref } }, context(f.actor, task)));
    assert.equal(finished.state, requiresAuthorAcceptance ? 'awaiting_author' : 'completed');
    assert.equal(finished.acceptance.requiresAuthorAcceptance, requiresAuthorAcceptance);
    assert.equal(finished.lastVerified.verification.ref, record.ref);
    assert.deepEqual(f.store.getRequest(reviewed.requestId), originalReceipt, 'The original review receipt stays immutable.');
    refused(f.store, finished, 'editTask', { criterion: 'A different material requirement.' },
      context(f.actor, finished), 'REOPEN_REQUIRED');
    const neutral = committedTask(f.store, f.store.editTask(finished.id, { title: 'Administrative title correction.' }, context(f.actor, finished)));
    assert.equal(neutral.state, finished.state);
    assert.deepEqual(neutral.lastVerified, finished.lastVerified);
    assert.deepEqual(neutral.currentTechnicalReview, finished.currentTechnicalReview);
    assert.equal(neutral.evidence, finished.evidence);
  });
}

for (const kind of ['criterion', 'dependencies', 'resource']) {
  test(kind + ' change archives acceptance and reverting cannot revive the old review', t => {
    const f = fixture(t), prerequisite = f.complete({ title: 'Completed prerequisite' });
    const claimed = f.claim(f.create({ resource: kind === 'resource' ? 'before-resource' : null,
      acceptance: { criterion: 'Original review criterion.', requiresAuthorAcceptance: true } }));
    const reviewed = f.review(claimed), original = committedTask(f.store, reviewed);
    const receipt = f.store.getRequest(reviewed.requestId);
    const changes = kind === 'criterion' ? { criterion: 'Changed review criterion.' }
      : kind === 'dependencies' ? { dependencies: [prerequisite.id] } : { resource: 'after-resource' };
    const revertedFields = kind === 'criterion' ? { criterion: original.acceptance.criterion }
      : kind === 'dependencies' ? { dependencies: original.dependencies } : { resource: original.resource };
    const edited = committedTask(f.store, f.store.editTask(original.id, changes, context(f.actor, original)));
    assert.equal(edited.currentTechnicalReview ?? null, null);
    for (const key of ['lastVerified', 'evidence', 'authorAcceptance']) assert.equal(edited[key], null);
    assert.equal(edited.acceptance.requiresAuthorAcceptance, true);
    const archive = f.store.events({ taskId: original.id }).items.at(-1).details.invalidatedAcceptance;
    assert.deepEqual(archive.acceptance, original.acceptance);
    assert.deepEqual(archive.currentTechnicalReview, original.currentTechnicalReview);
    const verification = { verification: { ref: original.currentTechnicalReview.ref } };
    refused(f.store, edited, 'finishTask', verification, context(f.actor, edited), 'VERIFICATION_STALE');
    const reverted = committedTask(f.store, f.store.editTask(original.id, revertedFields, context(f.actor, edited)));
    assert.equal(reverted.currentTechnicalReview ?? null, null);
    refused(f.store, reverted, 'finishTask', verification, context(f.actor, reverted), 'VERIFICATION_STALE');
    assert.deepEqual(f.store.getRequest(reviewed.requestId), receipt);
  });
}

test('a later rejected review is decisive and the previous accepted receipt remains only history', t => {
  const f = fixture(t), claimed = f.claim(f.create());
  const accepted = f.review(claimed), receipt = f.store.getRequest(accepted.requestId);
  const acceptedTask = committedTask(f.store, accepted);
  const rejected = committedTask(f.store, f.review(acceptedTask, 'rejected'));
  refused(f.store, rejected, 'finishTask', { verification: { ref: acceptedTask.currentTechnicalReview.ref } },
    context(f.actor, rejected), 'VERIFICATION_STALE');
  refused(f.store, rejected, 'finishTask', { verification: { ref: rejected.currentTechnicalReview.ref } },
    context(f.actor, rejected), 'EVIDENCE_UNVERIFIED');
  assert.deepEqual(f.store.getRequest(accepted.requestId), receipt);
  assert.equal(f.store.getTask(rejected.id).currentTechnicalReview.decision, 'rejected');
});
