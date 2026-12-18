import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalJSON, openStore } from '../src/store.mjs';

const projectId = 'metadata-edit-fixture';
const person = name => ({ sessionUuid: randomUUID(), name, role: 'fixture' });
const context = (actor, task, extra = {}) => ({
  requestId: randomUUID(), actor,
  ...(task ? {
    expectedRevision: task.revision,
    assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration,
  } : {}),
  ...extra,
});
const sha256 = value => createHash('sha256').update(value).digest('hex');

function freshTask(store, result) {
  assert.equal(result.target.kind, 'task');
  const task = store.getTask(result.target.id);
  assert.equal(task.revision, result.revision);
  assert.equal(task.state, result.result.state);
  return task;
}

function fixture(t) {
  const directory = mkdtempSync(join(realpathSync.native(tmpdir()), 'shift-metadata-edit-'));
  const handles = new Set();
  const holder = person('Task holder'), editor = person('Metadata editor'), reviewer = person('Evidence reviewer');
  const proofBytes = Buffer.from('Actual temporary evidence for the metadata-edit M04 control.\n');
  const proofPath = join(directory, 'proof.txt');
  writeFileSync(proofPath, proofBytes);
  const proof = { ref: 'fixture:metadata-proof', realPath: proofPath, bytes: proofBytes.length, sha256: sha256(proofBytes) };
  let clock = 2000000000000;
  const settings = {
    adapter: 'sqlite', dbPath: join(directory, 'coordination.sqlite'), projectId, leaseMs: 10000,
    now: () => clock,
    authorize: ({ action, actor }) => {
      if (action === 'edit') return actor.sessionUuid === editor.sessionUuid;
      if (action === 'technical_review') return actor.sessionUuid === reviewer.sessionUuid;
      if (action === 'finish') return actor.sessionUuid === holder.sessionUuid;
      return undefined;
    },
    inspectReviewEvidence: () => {
      const actual = readFileSync(proofPath);
      return { ...proof, bytes: actual.length, sha256: sha256(actual) };
    },
    verifyEvidence: ({ verification, reviewRecord }) => Boolean(reviewRecord &&
      verification?.ref === reviewRecord.ref && reviewRecord.artifact.realPath === proofPath &&
      reviewRecord.artifact.sha256 === sha256(readFileSync(proofPath))),
    // Used only by the explicitly synthetic public waitTask domain fixture below.
    verifyInspection: () => true,
  };
  const open = (extra = {}) => {
    const handle = openStore({ ...settings, initialize: false, ...extra });
    handles.add(handle);
    return handle;
  };
  const closeAll = () => {
    for (const handle of handles) handle.close();
    handles.clear();
  };
  t.after(() => {
    const errors = [];
    for (const handle of handles) {
      try { handle.close(); } catch (error) { errors.push(error); }
    }
    try { rmSync(directory, { recursive: true, force: true }); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Metadata-edit fixture cleanup failed.');
  });
  const store = open({ initialize: true });
  assert.equal(readFileSync(settings.dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const create = (input = {}) => freshTask(store, store.createTask({
    title: 'Original task', source: 'fixture:original', nextAction: 'Original next action.', priority: 2,
    acceptance: { criterion: { type: 'manual', description: 'Read the temporary evidence.' },
      requiresAuthorAcceptance: false },
    ...input,
  }, context(holder)));
  const claim = task => freshTask(store, store.claimTask(task.id, {}, context(holder, task)));
  return { store, open, closeAll, create, claim, holder, editor, reviewer, proof,
    now: () => clock, advance: ms => { clock += ms; } };
}

function durable(store, id) {
  return { task: store.getTask(id), events: store.events({ limit: 1000 }).items };
}

function withoutInstructionUpdate(task) {
  const expected = { ...task };
  delete expected.nextUpdate;
  return expected;
}

function unchangedExcept(before, after, fields) {
  const mutable = new Set([...fields, 'revision', 'updatedAt']);
  assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort(), 'The task must have exactly the expected fields after the edit.');
  for (const key of Object.keys(before)) {
    if (!mutable.has(key)) assert.deepEqual(after[key], before[key], 'Unchanged task field: ' + key);
  }
}

function refused(store, task, input, request, code = 'INVALID_INPUT') {
  const before = durable(store, task.id);
  assert.throws(() => store.editTask(task.id, input, request), { code });
  assert.deepEqual(durable(store, task.id), before, 'A rejected edit must not change task or history.');
  assert.equal(store.getRequest(request.requestId), null, 'A rejected edit must not leave a receipt.');
}

function assertCanonicalReceipt(store, operation, task, input, request, result) {
  const expected = {
    projectId, operation, targetId: task?.id ?? null, actor: request.actor,
    expectedRevision: request.expectedRevision ?? null,
    assignmentId: request.assignmentId ?? null,
    ...(request.assignmentGeneration === undefined
      ? {}
      : { assignmentGeneration: request.assignmentGeneration }),
    input,
  };
  const receipt = store.getRequest(request.requestId);
  assert.equal(receipt.operation, operation);
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.equal(receipt.digest, sha256(canonicalJSON(expected)));
  assert.deepEqual(receipt.result, result);
  return receipt;
}

test('metadata priority edit changes the next actionable selection and commits its reason', t => {
  const f = fixture(t), earlier = f.create({ priority: 2 }), later = f.create({ priority: 4 });
  assert.equal(f.store.nextTask().id, earlier.id);
  const request = context(f.editor, later), reason = '  Bring the newly urgent work forward.  ';
  const result = f.store.editTask(later.id, { priority: 0, reason }, request);
  assert.equal(f.store.nextTask().id, later.id);
  const updated = freshTask(f.store, result);
  assert.equal(updated.priority, 0);
  assert.equal(updated.revision, later.revision + 1);
  unchangedExcept(later, updated, ['priority']);
  const event = f.store.events({ taskId: later.id }).items.at(-1);
  assert.equal(event.action, 'edit');
  assert.deepEqual(event.details.changedFields, ['priority']);
  assert.equal(event.details.reason, reason);
  assert.equal(event.details.stateBefore, 'open');
  assert.equal(event.details.stateAfter, 'open');
  assert.deepEqual(f.store.getRequest(request.requestId).result, result);
});

test('metadata edit preserves exact text, omitted fields and UTF-16 boundary values', t => {
  const f = fixture(t), dependency = f.create();
  const original = f.create({ dependencies: [dependency.id],
    acceptance: { criterion: 'Original criterion.', requiresAuthorAcceptance: true } });
  const exactTitle = '  Title 🛠️ e\u0301\n';
  let task = freshTask(f.store, f.store.editTask(original.id, { title: exactTitle }, context(f.editor, original)));
  assert.equal(task.title, exactTitle);
  unchangedExcept(original, task, ['title']);
  const boundary = '🧩'.repeat(5000);
  assert.equal(boundary.length, 10000);
  const beforeBoundary = task, request = context(f.editor, task);
  const result = f.store.editTask(task.id,
    { title: boundary, source: boundary, nextAction: boundary, priority: 4, reason: boundary }, request);
  task = freshTask(f.store, result);
  for (const field of ['title', 'source', 'nextAction']) assert.equal(task[field], boundary);
  assert.equal(task.priority, 4);
  unchangedExcept({ ...beforeBoundary, nextUpdate: null }, task, ['title', 'source', 'nextAction', 'priority']);
  assert.equal(f.store.events({ taskId: task.id }).items.at(-1).details.reason, boundary);
  const beforeEmpty = task;
  task = freshTask(f.store, f.store.editTask(task.id, { source: '', nextAction: '' }, context(f.editor, task)));
  assert.equal(task.source, '');
  assert.equal(task.nextAction, '');
  unchangedExcept(withoutInstructionUpdate(beforeEmpty), task, ['source', 'nextAction']);
});

test('an explicitly authorized non-holder can edit metadata without an assignment fence or lease renewal', t => {
  const f = fixture(t), original = f.claim(f.create({ role: 'metadata-role', resource: 'metadata-resource' }));
  f.advance(100);
  const request = { requestId: randomUUID(), actor: f.editor, expectedRevision: original.revision };
  const input = { title: 'Clarified by another editor.' };
  const result = f.store.editTask(original.id, input, request);
  const updated = freshTask(f.store, result);
  assert.notEqual(f.editor.sessionUuid, original.assignment.holder.sessionUuid);
  assert.equal(updated.title, 'Clarified by another editor.');
  unchangedExcept(original, updated, ['title']);
  assert.equal(updated.assignment.expiresAt, original.assignment.expiresAt);
  assertCanonicalReceipt(f.store, 'edit', original, input, request, result);
});

test('metadata edit preserves a public Store wait fixture and its unresolved resource custody', t => {
  const f = fixture(t), claimed = f.claim(f.create({ resource: 'metadata-run-resource' }));
  // Synthetic trusted domain observation only: no process is started or claimed as tested.
  const run = { runId: 'metadata-domain-run', resourceId: claimed.resource,
    receiptRef: 'fixture:domain-observation', assignmentId: claimed.assignment.id };
  const waiting = freshTask(f.store, f.store.waitTask(claimed.id, { run,
    inspection: { ...run, state: 'unknown', observedAt: new Date(f.now()).toISOString() },
    nextAction: 'Reconcile the same domain fixture.', release: false,
  }, context(f.holder, claimed)));
  assert.equal(waiting.run.state, 'unknown');
  const edited = freshTask(f.store, f.store.editTask(waiting.id, { source: 'Updated source only.' },
    { requestId: randomUUID(), actor: f.editor, expectedRevision: waiting.revision }));
  unchangedExcept(waiting, edited, ['source']);
  const competitor = f.create({ resource: claimed.resource }), request = context(f.holder, competitor);
  const before = durable(f.store, competitor.id);
  assert.throws(() => f.store.claimTask(competitor.id, {}, request), { code: 'RESOURCE_BUSY' });
  assert.deepEqual(durable(f.store, competitor.id), before);
  assert.equal(f.store.getRequest(request.requestId), null);
});

for (const requiresAuthorAcceptance of [false, true]) {
  test('neutral metadata retains the actual M04 review and finished state; author-required=' + requiresAuthorAcceptance, t => {
    const f = fixture(t), claimed = f.claim(f.create({ acceptance: {
      criterion: { type: 'manual', description: 'Read the temporary evidence.' }, requiresAuthorAcceptance,
    } }));
    const reviewed = f.store.reviewTask(claimed.id, {
      decision: 'accepted', artifactRef: f.proof.ref, rationale: 'Read the actual temporary proof file.',
    }, context(f.reviewer, claimed));
    const reviewedTask = freshTask(f.store, reviewed);
    const reviewRecord = reviewedTask.currentTechnicalReview;
    assert.equal(reviewed.result.reviewRef, reviewRecord.ref);
    assert.equal(reviewRecord.artifact.sha256, f.proof.sha256);
    const reviewReceipt = f.store.getRequest(reviewed.requestId);
    const edited = freshTask(f.store, f.store.editTask(claimed.id, {
      title: 'Clarified task title.', source: '', priority: 1, nextAction: 'Finish the reviewed work.',
    }, context(f.editor, reviewedTask)));
    assert.deepEqual(reviewedTask.nextUpdate, { source: 'review', at: reviewRecord.reviewedAt, excerpt: 'accepted' });
    unchangedExcept({ ...reviewedTask, nextUpdate: null }, edited, ['title', 'source', 'priority', 'nextAction']);
    assert.deepEqual(edited.currentTechnicalReview, reviewRecord);
    const finished = freshTask(f.store, f.store.finishTask(edited.id, { verification: { ref: reviewRecord.ref } },
      context(f.holder, edited)));
    assert.equal(finished.state, requiresAuthorAcceptance ? 'awaiting_author' : 'completed');
    assert.equal(finished.lastVerified.verification.ref, reviewRecord.ref);
    assert.equal(finished.acceptance.requiresAuthorAcceptance, requiresAuthorAcceptance);
    const finalRequest = context(f.editor, finished);
    const neutral = f.store.editTask(finished.id, { title: 'Administrative spelling correction.', nextAction: '' }, finalRequest);
    const finalTask = freshTask(f.store, neutral);
    assert.equal(finalTask.nextAction, '');
    unchangedExcept(withoutInstructionUpdate(finished), finalTask, ['title', 'nextAction']);
    assert.deepEqual(f.store.getRequest(reviewed.requestId), reviewReceipt);
    f.closeAll();
    const reopened = f.open();
    assert.deepEqual(reopened.getTask(finished.id), finalTask);
    assert.deepEqual(reopened.getRequest(reviewed.requestId), reviewReceipt);
    assert.deepEqual(reopened.getRequest(finalRequest.requestId).result, neutral);
  });
}

test('native metadata edit requires a strict true grant and does not let ownership bypass it', t => {
  const f = fixture(t), task = f.claim(f.create());
  refused(f.store, task, { title: 'Owner has no edit grant in this fixture.' },
    context(f.holder, task), 'NOT_AUTHORIZED');
  refused(f.open({ authorize: undefined }), task, { title: 'Missing grant.' },
    context(f.editor, task), 'NOT_AUTHORIZED');
  for (const answer of [undefined, false, null, 0, 1, 'true', {}]) {
    const denied = f.open({ authorize: () => answer });
    refused(denied, task, { title: 'Not an explicit true.' }, context(f.editor, task), 'NOT_AUTHORIZED');
  }
  const calls = [], arbitraryEditor = person('Explicitly granted editor');
  const granted = f.open({ authorize: argument => { calls.push(argument); return true; } });
  const result = granted.editTask(task.id, { title: 'Explicit grant.' }, context(arbitraryEditor, task));
  assert.equal(freshTask(granted, result).title, 'Explicit grant.');
  assert.ok(calls.length > 0);
  for (const call of calls) {
    assert.equal(call.action, 'edit');
    assert.equal(call.projectId, projectId);
    assert.deepEqual(call.actor, arbitraryEditor);
    assert.deepEqual(call.task, task);
    assert.deepEqual(call.input, { title: 'Explicit grant.' });
  }
});

test('metadata edit refuses missing revision and a revision made stale by another SQLite writer atomically', t => {
  const f = fixture(t), task = f.create();
  refused(f.store, task, { title: 'No observed revision.' },
    { requestId: randomUUID(), actor: f.editor }, 'REVISION_REQUIRED');
  const peer = f.open();
  const changed = freshTask(peer, peer.commentTask(task.id, { text: 'A separate writer advanced this task.' },
    context(f.holder, task)));
  assert.equal(changed.revision, task.revision + 1);
  refused(f.store, task, { title: 'Stale edit must not land.' }, context(f.editor, task), 'REVISION_CONFLICT');
  assert.deepEqual(f.store.getTask(task.id), changed);
});

for (const includeGeneration of [false, true]) {
  test('metadata replay precedes current authority and preserves optional generation identity; supplied=' + includeGeneration, t => {
    const f = fixture(t), original = f.create();
    const input = { priority: 1, reason: 'Original edit intent.' };
    const request = context(f.editor, original, {
      assignmentGeneration: original.assignmentGeneration,
    });
    if (!includeGeneration) delete request.assignmentGeneration;
    assert.equal(Object.hasOwn(request, 'assignmentGeneration'), includeGeneration);
    const result = f.store.editTask(original.id, input, request);
    const receipt = assertCanonicalReceipt(f.store, 'edit', original, input, request, result);
    const edited = freshTask(f.store, result);
    if (includeGeneration) assert.equal(request.assignmentGeneration, 0);
    const current = freshTask(f.store, f.store.commentTask(original.id, { text: 'Later history.' },
      context(f.holder, edited)));
    f.advance(20000);
    f.closeAll();
    const reopened = f.open({ authorize: () => { throw new Error('Replay must not consult current authority.'); } });
    const before = durable(reopened, original.id);
    assert.deepEqual(reopened.editTask(original.id, input, request), result);
    assert.deepEqual(reopened.getTask(original.id), current);
    assert.deepEqual(reopened.getRequest(request.requestId), receipt);
    assert.deepEqual(durable(reopened, original.id), before);
    assert.throws(() => reopened.editTask(original.id, { ...input, priority: 0 }, request),
      { code: 'REQUEST_ID_CONFLICT' });
    const differentGeneration = { ...request, assignmentGeneration: includeGeneration ? 1 : 0 };
    assert.throws(() => reopened.editTask(original.id, input, differentGeneration),
      { code: 'REQUEST_ID_CONFLICT' });
    if (includeGeneration) {
      const omitted = { ...request };
      delete omitted.assignmentGeneration;
      assert.throws(() => reopened.editTask(original.id, input, omitted), { code: 'REQUEST_ID_CONFLICT' });
    } else {
      assert.deepEqual(reopened.editTask(original.id, input, { ...request, assignmentGeneration: undefined }), result);
    }
    assert.deepEqual(durable(reopened, original.id), before);
    assert.deepEqual(reopened.getRequest(request.requestId), receipt);
  });
}

test('an admitted metadata no-op has empty changedFields and one durable replayable receipt', t => {
  const f = fixture(t), original = f.create(), before = durable(f.store, original.id);
  const input = { title: original.title, source: original.source, priority: original.priority,
    nextAction: original.nextAction, reason: 'Confirmed current metadata.' };
  const request = context(f.editor, original);
  f.advance(1);
  const result = f.store.editTask(original.id, input, request);
  const updated = freshTask(f.store, result);
  unchangedExcept(original, updated, []);
  assert.equal(updated.revision, original.revision + 1);
  assert.notEqual(updated.updatedAt, original.updatedAt);
  const events = f.store.events({ limit: 1000 }).items;
  assert.equal(events.length, before.events.length + 1);
  assert.equal(events.at(-1).action, 'edit');
  assert.deepEqual(events.at(-1).details.changedFields, []);
  assert.equal(events.at(-1).details.reason, input.reason);
  const receipt = f.store.getRequest(request.requestId);
  assert.deepEqual(receipt.result, result);
  f.closeAll();
  const reopened = f.open({ authorize: undefined }), persisted = durable(reopened, original.id);
  assert.deepEqual(reopened.editTask(original.id, input, request), result);
  assert.deepEqual(reopened.getRequest(request.requestId), receipt);
  assert.deepEqual(durable(reopened, original.id), persisted);
});

test('native edit rejects forged fields and malformed metadata without changing receipt history', t => {
  const f = fixture(t), task = f.claim(f.create({ resource: 'invalid-edit-resource' }));
  const oversized = '🧩'.repeat(5000) + 'x';
  assert.equal(oversized.length, 10001);
  const invalid = [null, [], 'edit', {}, { reason: 'A reason alone is not an edit.' }];
  for (const title of ['', ' \n', null, 17, oversized]) invalid.push({ title });
  for (const field of ['source', 'nextAction']) {
    for (const value of [null, 17, {}, [], oversized]) invalid.push({ [field]: value });
  }
  for (const reason of ['', ' \t', null, 17, oversized]) invalid.push({ title: 'Otherwise valid.', reason });
  for (const priority of [-1, 5, 1.5, '1', null]) invalid.push({ priority });
  const forbidden = {
    acceptance: {}, state: 'completed', assignment: null,
    assignmentGeneration: 0, run: null, revision: 500, evidence: 'fabricated',
    currentTechnicalReview: null, lastVerified: null, authorAcceptance: null,
    id: 'replacement-id', unknown: true,
  };
  for (const [field, value] of Object.entries(forbidden)) invalid.push({ title: 'Otherwise valid.', [field]: value });
  for (const input of invalid) refused(f.store, task, input, context(f.editor, task));
});

test('native create claim and comment preserve supplied generation request identities', t => {
  const f = fixture(t);
  const createInput = {
    id: 'native-metadata-control', title: 'Native canonical request.', acceptance: 'Original criterion.',
  };
  const createRequest = context(f.holder, null, { assignmentGeneration: 91 });
  const created = f.store.createTask(createInput, createRequest);
  const createReceipt = assertCanonicalReceipt(f.store, 'create', null, createInput, createRequest, created);
  const initial = freshTask(f.store, created);
  assert.equal(initial.assignmentGeneration, 0);
  assert.equal(initial.assignment, null);

  const claimRequest = context(f.holder, initial);
  assert.equal(claimRequest.assignmentGeneration, initial.assignmentGeneration);
  const claimed = f.store.claimTask(initial.id, {}, claimRequest);
  const claimReceipt = assertCanonicalReceipt(f.store, 'claim', initial, {}, claimRequest, claimed);
  const held = freshTask(f.store, claimed);

  const note = { text: 'Native comment identity remains intact.' };
  const commentRequest = context(f.holder, held, { assignmentGeneration: 93 });
  const commented = f.store.commentTask(held.id, note, commentRequest);
  const commentReceipt = assertCanonicalReceipt(f.store, 'comment', held, note, commentRequest, commented);
  const afterComment = freshTask(f.store, commented);
  assert.equal(afterComment.assignmentGeneration, held.assignmentGeneration);
  assert.deepEqual(afterComment.assignment, held.assignment);

  const before = durable(f.store, initial.id);
  const cases = [
    { request: createRequest, result: created, receipt: createReceipt,
      call: request => f.store.createTask(createInput, request) },
    { request: claimRequest, result: claimed, receipt: claimReceipt,
      call: request => f.store.claimTask(initial.id, {}, request) },
    { request: commentRequest, result: commented, receipt: commentReceipt,
      call: request => f.store.commentTask(held.id, note, request) },
  ];
  for (const { request, result, call } of cases) {
    assert.deepEqual(call(request), result);
    assert.deepEqual(durable(f.store, initial.id), before);
    const omitted = { ...request };
    delete omitted.assignmentGeneration;
    assert.equal(Object.hasOwn(omitted, 'assignmentGeneration'), false);
    for (const changed of [
      { ...request, assignmentGeneration: request.assignmentGeneration + 1 },
      omitted,
      { ...request, assignmentGeneration: undefined },
    ]) {
      assert.throws(() => call(changed), { code: 'REQUEST_ID_CONFLICT' });
      assert.deepEqual(durable(f.store, initial.id), before);
    }
  }

  const staleClaim = context(f.holder, before.task, {
    assignmentGeneration: before.task.assignmentGeneration + 1,
  });
  assert.throws(() => f.store.claimTask(initial.id, {}, staleClaim), { code: 'STALE_ASSIGNMENT' });
  assert.equal(f.store.getRequest(staleClaim.requestId), null);
  assert.deepEqual(durable(f.store, initial.id), before);
  for (const { request, receipt } of cases) {
    assert.deepEqual(f.store.getRequest(request.requestId), receipt);
  }
  assert.deepEqual(durable(f.store, initial.id), before);
});
