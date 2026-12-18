import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';

const DAY = 86400000, projectId = 'question-original-fences';
const actor = name => ({ sessionUuid: randomUUID(), name });
const heldContext = (person, task) => ({
  requestId: randomUUID(), actor: person, expectedRevision: task.revision,
  assignmentId: task.assignment?.id ?? null, assignmentGeneration: task.assignmentGeneration,
});
const invoke = (store, operation, id, questionId, request) => operation === 'question_read'
  ? store.markQuestionRead(id, questionId, request, { includeOutcome: true })
  : store.resolveQuestion(id, questionId, { resolution: 'Original resolution.' }, request, { includeOutcome: true });

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-question-original-'));
  const holder = actor('Question holder'), handles = new Set();
  let now = 2000000000000;
  const settings = { dbPath: join(directory, 'coordination.sqlite'), projectId,
    leaseMs: 3 * DAY, now: () => now, authorize: () => true };
  const open = extra => { const store = openStore({ ...settings, ...extra }); handles.add(store); return store; };
  const store = open({ initialize: true });
  const native = createSqliteClient({ ...settings, readOnly: true }); handles.add(native);
  const id = 'question-task';
  store.createTask({ id, title: 'Retain original question conditions.',
    acceptance: 'Historical replay does not borrow current ownership.' }, { actor: holder, requestId: randomUUID() });
  store.claimTask(id, {}, heldContext(holder, store.getTask(id)));
  const question = store.commentTask(id, { kind: 'question', text: 'Which original conditions were submitted?' },
    heldContext(holder, store.getTask(id)));
  const questionId = question.result.commentId;
  assert.equal(typeof questionId, 'string');
  t.after(() => {
    const failures = [];
    for (const handle of handles) { try { handle.close(); } catch (error) { failures.push(error); } }
    try { rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Question fixture cleanup failed.');
  });
  return { store, native, holder, id, questionId, open,
    advance: ms => { now += ms; },
    snapshot: () => native.call('export'),
    cleanupReceipts() {
      const client = createSqliteClient(settings); handles.add(client);
      assert.equal(client.call('cleanupReceipts', { maxBatches: 4 }).error, null);
    },
  };
}

for (const operation of ['question_read', 'question_resolve']) {
  for (const conditions of ['omitted', 'explicit-null', 'held']) {
    test(operation + ' retains ' + conditions + ' original conditions across reassignment, reopen and receipt expiry', t => {
      const f = fixture(t), original = f.store.getTask(f.id);
      const request = { requestId: randomUUID(), actor: f.holder, expectedRevision: original.revision,
        ...(conditions === 'explicit-null' ? { assignmentId: null } : {}),
        ...(conditions === 'held' ? { assignmentId: original.assignment.id,
          assignmentGeneration: original.assignmentGeneration } : {}) };
      const first = invoke(f.store, operation, f.id, f.questionId, request);
      assert.equal(first.replayed, false);
      assert.equal(first.result.operation, operation);
      assert.equal(Object.hasOwn(first.result, 'task'), false);
      assert.equal(Object.hasOwn(first.result, 'request'), false);
      assert.ok(Buffer.byteLength(JSON.stringify(first.result)) <= 2048);
      const event = f.store.events({ taskId: f.id }).items.find(e => e.details.requestId === request.requestId);
      assert.ok(event);
      assert.equal(event.action, operation);
      assert.equal(event.details.questionId, f.questionId);
      assert.equal(event.details.assignmentBefore, original.assignment.id);
      assert.equal(Object.hasOwn(event.details, 'requestAssignmentId'), true);
      assert.equal(event.details.requestAssignmentId, conditions === 'held' ? original.assignment.id : null);
      assert.equal(Object.hasOwn(event.details, 'assignmentGenerationBefore'), true);
      assert.equal(event.details.assignmentGenerationBefore,
        conditions === 'held' ? original.assignmentGeneration : null);
      assert.equal(Object.hasOwn(event.details, 'request'), false);
      const recovered = { requestId: request.requestId, actor: request.actor,
        expectedRevision: event.beforeRevision, assignmentId: event.details.requestAssignmentId,
        ...(event.details.assignmentGenerationBefore === null ? {} :
          { assignmentGeneration: event.details.assignmentGenerationBefore }) };
      assert.equal(Object.hasOwn(recovered, 'assignmentGeneration'), conditions === 'held');
      const input = operation === 'question_read' ? { questionId: f.questionId }
        : { resolution: 'Original resolution.', questionId: f.questionId };
      const canonical = canonicalJSON({ projectId, operation, targetId: f.id,
        actor: { ...request.actor, role: null }, expectedRevision: recovered.expectedRevision,
        assignmentId: recovered.assignmentId,
        ...(Object.hasOwn(recovered, 'assignmentGeneration') ? { assignmentGeneration: recovered.assignmentGeneration } : {}),
        input });
      assert.equal(createHash('sha256').update(canonical).digest('hex'), first.result.digest);
      f.store.reassignTask(f.id, { to: actor('Later holder'), reason: 'Later ownership is different.' },
        heldContext(actor('Coordinator'), f.store.getTask(f.id)));
      const current = f.store.getTask(f.id);
      assert.notEqual(current.assignment.id, original.assignment.id);
      assert.notEqual(current.assignmentGeneration, original.assignmentGeneration);
      const beforeReplay = f.snapshot();
      f.store.close();
      const reopened = f.open({ initialize: false, authorize: () => { throw new Error('Replay ran current authorization.'); } });
      assert.deepEqual(invoke(reopened, operation, f.id, f.questionId, recovered),
        { result: first.result, replayed: true });
      assert.throws(() => invoke(reopened, operation, f.id, f.questionId,
        { ...recovered, assignmentId: randomUUID() }), { code: 'REQUEST_ID_CONFLICT' });
      assert.throws(() => invoke(reopened, operation, f.id, f.questionId,
        { ...recovered, assignmentGeneration: (recovered.assignmentGeneration ?? -1) + 1 }),
      { code: 'REQUEST_ID_CONFLICT' });
      assert.deepEqual(reopened.getTask(f.id), current);
      assert.deepEqual(f.snapshot(), beforeReplay);
      f.advance(DAY + 1); f.cleanupReceipts();
      const evidence = reopened.getRequestEvidence(request.requestId), afterCleanup = f.snapshot();
      assert.equal(evidence.receipt, null);
      assert.equal(evidence.journalChecked, true);
      assert.equal(evidence.committed.source, 'event');
      assert.equal(evidence.committed.eventSeq, first.result.eventSeq);
      assert.equal(evidence.committed.digest, first.result.digest);
      assert.throws(() => invoke(reopened, operation, f.id, f.questionId, recovered), { code: 'ALREADY_COMMITTED' });
      assert.deepEqual(reopened.events({ taskId: f.id }).items.find(e => e.details.requestId === request.requestId), event);
      assert.deepEqual(reopened.getTask(f.id), current);
      assert.deepEqual(f.snapshot(), afterCleanup);
    });
  }

  test(operation + ' rejects explicit null generation without task, event or receipt effects', t => {
    const f = fixture(t), before = f.snapshot(), current = f.store.getTask(f.id);
    const request = { actor: f.holder, requestId: randomUUID(), expectedRevision: current.revision,
      assignmentGeneration: null };
    assert.throws(() => invoke(f.store, operation, f.id, f.questionId, request), { code: 'INVALID_INPUT' });
    assert.equal(f.store.getRequest(request.requestId), null);
    assert.deepEqual(f.snapshot(), before);
  });
}
