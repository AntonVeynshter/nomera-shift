import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { importStore } from '../src/sqlite-import.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { canonicalJSON, openStore } from '../src/store.mjs';

const portable = JSON.parse(readFileSync(new URL('./fixtures/beads-export-v1.json', import.meta.url), 'utf8'));
const TASK_ID = 'fixture-legacy-task-a';
const HOLDER = portable.tasks.find(row => row.task.id === TASK_ID).task.assignment.holder;
const CLOCK = Date.parse('2026-12-10T15:30:00.000Z');
const QUESTION_ID = 'retained-question';
const opaqueRows = [null, 'Old string', 17, false, [], { retained: 'opaque object' }];
const context = (actor, task, extra = {}) => ({
  actor, requestId: randomUUID(), expectedRevision: task.revision,
  assignmentId: task.assignment?.id ?? null, assignmentGeneration: task.assignmentGeneration, ...extra,
});
const question = () => ({
  id: QUESTION_ID, kind: 'question', text: 'Was the retained result checked?',
  author: structuredClone(HOLDER), createdAt: '2026-12-10T15:29:00.000Z',
  readBy: [], resolved: false, resolution: null,
});
const resolvedQuestion = () => ({
  ...question(), resolved: true,
  resolution: { text: 'The retained result was checked.', by: structuredClone(HOLDER),
    at: '2026-12-10T15:29:30.000Z' },
});

function fixture(t, change) {
  const root = mkdtempSync(join(tmpdir(), 'shift-legacy-question-mutations-'));
  const data = structuredClone(portable);
  const original = data.tasks.find(row => row.task.id === TASK_ID).task;
  original.acceptance = {
    criterion: { type: 'manual', description: 'Preserve the retained question history.' },
    requiresAuthorAcceptance: false,
  };
  change(original);
  const reviewer = { sessionUuid: randomUUID(), name: 'Isolated question reviewer', role: null };
  const bytes = Buffer.from('Reviewed the unchanged retained work.\n');
  const realPath = join(root, 'review.txt');
  writeFileSync(realPath, bytes);
  const artifact = { ref: 'fixture:review', realPath, bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex') };
  const controls = { allowed: true };
  const options = { dbPath: join(root, 'imported.sqlite'), projectId: data.projectId };
  const settings = { now: () => CLOCK, authorize: () => controls.allowed,
    inspectReviewEvidence: () => ({ ...artifact }), verifyEvidence: () => true };
  const handles = [];
  let store, importNumber = 0;
  t.after(() => {
    for (const handle of handles) handle.close();
    rmSync(root, { recursive: true, force: true });
  });
  const open = () => {
    store = openStore({ ...options, ...settings });
    handles.push(store);
  };
  assert.deepEqual(importStore({ ...options, data }), { projectId: data.projectId, imported: true });
  open();
  const exported = () => {
    const client = createSqliteClient({ ...options, readOnly: true });
    try { return client.call('export'); } finally { client.close(); }
  };
  return {
    get store() { return store; },
    get task() { return store.getTask(TASK_ID); },
    holder: structuredClone(HOLDER), reviewer, controls, artifact, exported,
    reimport(document) {
      store.close();
      options.dbPath = join(root, 'retained-review-' + (++importNumber) + '.sqlite');
      assert.deepEqual(importStore({ ...options, data: document }), { projectId: data.projectId, imported: true });
      open();
    },
  };
}

function freshTask(f, result) {
  assert.deepEqual(result.target, { kind: 'task', id: TASK_ID });
  const task = f.task;
  assert.equal(task.revision, result.revision);
  assert.equal(task.state, result.result.state);
  return task;
}

function refused(f, request, invoke, code) {
  const before = f.exported();
  assert.throws(invoke, { name: 'StoreError', code });
  assert.deepEqual(f.exported(), before, 'A refusal preserves the entire imported authority.');
  assert.equal(f.store.getRequest(request.requestId), null, 'A refused operation has no new receipt.');
}

for (const operation of ['read', 'resolve']) {
  test('a known imported question can be ' + operation + ' among opaque comment rows without rewriting them', t => {
    const f = fixture(t, task => { task.comments = [...structuredClone(opaqueRows), question()]; });
    const before = f.task, request = context(f.holder, before);
    const invoke = () => operation === 'read'
      ? f.store.markQuestionRead(before.id, QUESTION_ID, request)
      : f.store.resolveQuestion(before.id, QUESTION_ID, { resolution: 'Checked the existing result.' }, request);
    const result = invoke(), task = freshTask(f, result), current = task.comments.at(-1);
    assert.equal(JSON.stringify(task.comments.slice(0, -1)), JSON.stringify(opaqueRows));
    if (operation === 'read') {
      assert.deepEqual(current, { ...before.comments.at(-1),
        readBy: [{ sessionUuid: f.holder.sessionUuid, at: new Date(CLOCK).toISOString() }] });
    } else {
      assert.deepEqual(current, { ...before.comments.at(-1), resolved: true,
        resolution: { text: 'Checked the existing result.', by: f.holder, at: new Date(CLOCK).toISOString() } });
    }
    const committed = f.exported();
    assert.deepEqual(invoke(), result, 'The same original request replays its exact committed result.');
    assert.deepEqual(f.exported(), committed, 'Replay adds no event, receipt or data change.');
    assert.deepEqual(f.store.getRequest(request.requestId).result, result);
  });
}

test('question-read preserves opaque and foreign reader rows while replacing uppercase own marks once', t => {
  const foreign = { sessionUuid: 'E4B4638C-C8D8-4793-9A2D-204837A86DD9',
    at: '2026-12-10T15:27:00.000Z', retained: 'foreign bytes' };
  const retained = [null, 23, foreign, 'old reader row', false, [], { retained: 'unknown reader' }];
  const oldOwn = { sessionUuid: HOLDER.sessionUuid.toUpperCase(), at: '2026-12-10T15:26:00.000Z' };
  const duplicateOwn = { sessionUuid: HOLDER.sessionUuid, at: '2026-12-10T15:28:00.000Z' };
  const f = fixture(t, task => {
    task.comments = [{ ...question(), readBy: [retained[0], oldOwn, ...retained.slice(1), duplicateOwn] }];
  });
  const before = f.task;
  const request = context({ ...f.holder, sessionUuid: f.holder.sessionUuid.toUpperCase() }, before);
  const result = f.store.markQuestionRead(before.id, QUESTION_ID, request);
  const task = freshTask(f, result);
  assert.deepEqual(task.comments, [{ ...before.comments[0], readBy: [
    ...retained, { sessionUuid: f.holder.sessionUuid, at: new Date(CLOCK).toISOString() },
  ] }]);
  assert.equal(task.comments[0].resolved, false);
  const committed = f.exported();
  assert.deepEqual(f.store.markQuestionRead(before.id, QUESTION_ID, request), result);
  assert.deepEqual(f.exported(), committed);
});

for (const guard of ['stale revision', 'authority', 'missing question']) {
  test('legacy question mutation retains the ' + guard + ' refusal and writes nothing', t => {
    const f = fixture(t, task => { task.comments = [null, 'legacy', question()]; });
    const task = f.task, request = context(f.holder, task);
    let id = QUESTION_ID, code;
    if (guard === 'stale revision') {
      request.expectedRevision--;
      code = 'REVISION_CONFLICT';
    } else if (guard === 'authority') {
      f.controls.allowed = false;
      code = 'NOT_AUTHORIZED';
    } else {
      id = 'missing-question';
      code = 'QUESTION_NOT_FOUND';
    }
    refused(f, request, () => f.store.markQuestionRead(task.id, id, request), code);
  });
}

const unavailable = [
  { name: 'absent', apply: (object, field) => { delete object[field]; } },
  { name: 'null', apply: (object, field) => { object[field] = null; } },
  { name: 'non-array', apply: (object, field) => { object[field] = { retained: 'unavailable history' }; } },
];
for (const variant of unavailable) {
  for (const operation of ['comment', 'read', 'resolve', 'finish']) {
    test(operation + ' refuses ' + variant.name + ' imported comments without fabricating an empty array', t => {
      const f = fixture(t, task => variant.apply(task, 'comments'));
      const task = f.task, request = context(f.holder, task);
      const invoke = () => {
        if (operation === 'comment') return f.store.commentTask(task.id, { text: 'Another retained note.' }, request);
        if (operation === 'read') return f.store.markQuestionRead(task.id, QUESTION_ID, request);
        if (operation === 'resolve') return f.store.resolveQuestion(task.id, QUESTION_ID, { resolution: 'Checked.' }, request);
        return f.store.finishTask(task.id, { verification: { ref: 'fixture:approved' } }, request);
      };
      refused(f, request, invoke, 'HISTORY_FIELD_UNAVAILABLE');
    });
  }
  test('question-read refuses ' + variant.name + ' imported readBy without discarding unknown awareness', t => {
    const f = fixture(t, task => {
      const retained = question();
      variant.apply(retained, 'readBy');
      task.comments = [retained];
    });
    const task = f.task, request = context(f.holder, task);
    refused(f, request, () => f.store.markQuestionRead(task.id, QUESTION_ID, request), 'HISTORY_FIELD_UNAVAILABLE');
  });
}

for (const rows of [[null], ['opaque retained row'], [[]],
  [{ retained: 'opaque object' }], [{ kind: 'legacy', text: 'Unknown retained discriminator.' }]]) {
  test('finish refuses unknown question coverage for ' + JSON.stringify(rows), t => {
    const f = fixture(t, task => { task.comments = structuredClone(rows); });
    const task = f.task, request = context(f.holder, task);
    refused(f, request, () => f.store.finishTask(task.id,
      { verification: { ref: 'fixture:approved' } }, request), 'HISTORY_FIELD_UNAVAILABLE');
  });
}

test('a complete known unresolved question still blocks finish with OPEN_QUESTIONS', t => {
  const f = fixture(t, task => { task.comments = [question()]; });
  const task = f.task, request = context(f.holder, task);
  refused(f, request, () => f.store.finishTask(task.id,
    { verification: { ref: 'fixture:approved' } }, request), 'OPEN_QUESTIONS');
});

const reviewInput = { decision: 'accepted', artifactRef: 'fixture:review',
  rationale: 'Checked the retained work against its criterion.' };
test('complete known question history still supports a real stored review and finish', t => {
  const f = fixture(t, task => { task.comments = [resolvedQuestion()]; });
  const request = context(f.reviewer, f.task);
  const reviewed = f.store.reviewTask(TASK_ID, reviewInput, request);
  const retainedReceipt = f.store.getRequest(request.requestId);
  const current = freshTask(f, reviewed);
  assert.equal(current.currentTechnicalReview.ref, reviewed.result.reviewRef);
  const finished = f.store.finishTask(TASK_ID,
    { verification: { ref: reviewed.result.reviewRef } }, context(f.holder, current));
  const completed = freshTask(f, finished);
  assert.equal(completed.state, 'completed');
  assert.deepEqual(completed.comments, [resolvedQuestion()]);
  assert.deepEqual(f.store.getRequest(request.requestId), retainedReceipt);
});

function legacyReview(f, request, result) {
  // v3 receipts deliberately have no task history. Exercise the old payload at
  // its actual input boundary, using the fixture and its real review event.
  const document = structuredClone(portable);
  const { ledger, tasks, resources, events } = f.exported();
  const event = events.at(-1);
  assert.equal(event.seq, result.eventSeq);
  assert.equal(event.details.requestId, request.requestId);
  const task = tasks.find(row => row.task.id === TASK_ID).task;
  assert.deepEqual(task.currentTechnicalReview, event.details.technicalReview);
  const record = task.currentTechnicalReview;
  for (const field of ['bindingVersion', 'requestDigest', 'requestAssignmentGeneration',
    'resource', 'dependenciesSha256', 'questionsSha256']) delete record[field];
  event.details.technicalReview = structuredClone(record);
  const original = { projectId: document.projectId, operation: 'technical_review',
    targetId: TASK_ID, actor: request.actor, expectedRevision: request.expectedRevision,
    assignmentId: request.assignmentId, assignmentGeneration: request.assignmentGeneration, input: reviewInput };
  assert.equal(createHash('sha256').update(canonicalJSON(original)).digest('hex'), result.digest);
  Object.assign(document, { ledger, tasks, resources });
  document.events.push(event);
  document.receipts.push({ requestId: request.requestId, digest: result.digest, request: original,
    at: event.at, operation: original.operation, result: {
      requestId: request.requestId, eventSeq: result.eventSeq, task: structuredClone(task),
    } });
  return document;
}

test('a complete v1 review binds to its original event and remains consumable after import', t => {
  const f = fixture(t, task => { task.comments = [resolvedQuestion()]; });
  const request = context(f.reviewer, f.task);
  const result = f.store.reviewTask(TASK_ID, reviewInput, request);
  const reviewed = freshTask(f, result);
  f.reimport(legacyReview(f, request, result));
  assert.deepEqual(f.task.currentTechnicalReview, reviewed.currentTechnicalReview);
  const finished = f.store.finishTask(TASK_ID, { verification: { ref: result.result.reviewRef } },
    context(f.holder, f.task));
  assert.equal(freshTask(f, finished).state, 'completed');
});

for (const historicalComments of [null, [null], ['opaque retained row'],
  [{ retained: 'opaque object' }], [{ kind: 'legacy', text: 'Unknown retained discriminator.' }]]) {
  test('review consumption refuses unknown retained question coverage: ' + JSON.stringify(historicalComments), t => {
    const f = fixture(t, task => { task.comments = [resolvedQuestion()]; });
    const reviewRequest = context(f.reviewer, f.task);
    const reviewed = f.store.reviewTask(TASK_ID, reviewInput, reviewRequest);
    const current = freshTask(f, reviewed);
    const document = f.exported();
    const legacy = legacyReview(f, reviewRequest, reviewed);
    // Unknown historical comments must block enrichment even when today's task is complete.
    legacy.receipts.at(-1).result.task.comments = structuredClone(historicalComments);
    assert.deepEqual(legacy.tasks.find(row => row.task.id === TASK_ID).task.comments, [resolvedQuestion()]);
    assert.throws(() => f.reimport(legacy), error => error.code === 'HISTORY_FIELD_UNAVAILABLE'
      && error.details.taskId === TASK_ID && error.details.kind === 'comments');
    // In v3 keep the original event and prove that incomplete *current* history
    // cannot consume it either, without depending on retention of the receipt.
    document.tasks.find(row => row.task.id === TASK_ID).task.comments = structuredClone(historicalComments);
    f.reimport(document);
    assert.deepEqual(f.task.comments, historicalComments);
    assert.deepEqual(f.task.currentTechnicalReview, current.currentTechnicalReview);
    const task = f.task, request = context(f.holder, task);
    refused(f, request, () => f.store.finishTask(TASK_ID,
      { verification: { ref: reviewed.result.reviewRef } }, request), 'HISTORY_FIELD_UNAVAILABLE');
  });
}


test('a retained question with a non-boolean resolved flag can be explicitly resolved before finishing', t => {
  const f = fixture(t, task => { task.comments = [{ ...question(), resolved: 'retained flag' }]; });
  const before = f.task, blocked = context(f.holder, before);
  refused(f, blocked, () => f.store.finishTask(before.id,
    { verification: { ref: 'fixture:approved' } }, blocked), 'OPEN_QUESTIONS');
  const resolved = freshTask(f, f.store.resolveQuestion(before.id, QUESTION_ID,
    { resolution: 'Explicitly checked the retained question.' }, context(f.holder, before)));
  assert.equal(resolved.comments[0].resolved, true);
  assert.equal(resolved.comments[0].resolution.text, 'Explicitly checked the retained question.');
  const finished = f.store.finishTask(resolved.id,
    { verification: { ref: 'fixture:approved' } }, context(f.holder, resolved));
  const completed = freshTask(f, finished);
  assert.equal(completed.state, 'completed');
  assert.deepEqual(completed.comments, resolved.comments);
});


test('explicitly identified retained notes allow finish and preserve their original fields', t => {
  const comments = [{ kind: 'note', text: 'A retained note.', retained: 'original field' }];
  const f = fixture(t, task => { task.comments = structuredClone(comments); });
  const task = f.task;
  const result = f.store.finishTask(task.id,
    { verification: { ref: 'fixture:approved' } }, context(f.holder, task));
  const completed = freshTask(f, result);
  assert.equal(completed.state, 'completed');
  assert.deepEqual(completed.comments, comments);
});
