import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { canonicalJSON, openStore, readTaskHistoryPage } from '../src/store.mjs';

const ABSENT = Symbol('absent runHistory');
const unavailable = [['absent', ABSENT], ['null', null],
  ['non-array', { legacy: 'Retained history with an unavailable layout.' }]];
const actions = [
  { operation: 'reopen', runState: 'completed', reason: 'reopened' },
  { operation: 'reopen', runState: 'failed', reason: 'reopened' },
  { operation: 'author-reject', runState: 'completed', reason: 'author_rejected' },
];

function fixture(t, { operation, runState, history }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-run-history-archive-'));
  const handles = new Set();
  t.after(() => {
    const errors = [];
    for (const handle of handles) {
      try { handle.close(); } catch (error) { errors.push(error); }
    }
    try { fs.rmSync(root, { recursive: true, force: true }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Archive fixture cleanup failed.');
    assert.equal(fs.existsSync(root), false);
  });
  const actor = { sessionUuid: randomUUID(), name: 'Imported task coordinator', role: null };
  const time = Date.parse('2026-12-13T10:00:00.000Z'), at = new Date(time).toISOString();
  const projectId = 'imported-run-history-' + randomUUID();
  const options = { projectId, now: () => time, dbPath: path.join(root, 'target.sqlite') };
  const source = createSqliteClient({ ...options, dbPath: path.join(root, 'seed.sqlite') });
  const target = createSqliteClient(options);
  handles.add(source);
  handles.add(target);
  const task = {
    id: 'imported-archive-task', projectId, revision: 1, title: 'Imported terminal task',
    state: operation === 'reopen' ? 'cancelled' : 'awaiting_author', priority: 1,
    role: null, resource: null, dependencies: [], source: 'fixture:original-history',
    acceptance: { criterion: { type: 'manual', description: 'Preserve the retained operation history.' },
      requiresAuthorAcceptance: true },
    assignment: null, assignmentGeneration: 0, comments: [],
    run: runState === null ? null : { runId: 'original-run', state: runState, resourceId: null,
      receiptRef: 'fixture:retained-run', extension: { exact: true } },
    nextAction: 'Original checkpoint.', blocker: null, lastConfirmed: null,
    lastVerified: { ref: 'fixture:retained-verification', at },
    evidence: 'fixture:retained-verification', authorAcceptance: null,
    cancellation: operation === 'reopen'
      ? { reason: 'not_relevant', explanation: 'Old requirement.', by: actor, at } : null,
    createdAt: at, updatedAt: at,
  };
  if (history !== ABSENT) task.runHistory = structuredClone(history);

  // Seed the retained layout through the existing native planner, then use the
  // public export/import boundary. No exported document or SQL row is patched.
  // This historical fixture asserts no process launch or artifact verification.
  source.call('init');
  const snapshot = source.call('snapshot');
  const requestId = randomUUID(), eventSeq = snapshot.ledger.seq + 1;
  const request = { projectId, operation: 'create', targetId: null, actor,
    expectedRevision: null, assignmentId: null, input: { id: task.id, title: task.title } };
  const requestCanonical = canonicalJSON(request);
  source.call('commit', {
    expectedLedger: snapshot.ledger,
    target: { id: task.id, expectedNativeRevision: null, task },
    readGuards: [], resourceChanges: [],
    event: { seq: eventSeq, id: randomUUID(), projectId, taskId: task.id, action: 'create', at,
      actor, beforeRevision: 0, afterRevision: 1, details: { requestId, stateBefore: null,
        stateAfter: task.state, assignmentBefore: null, assignmentAfter: null } },
    receipt: { requestId, digest: createHash('sha256').update(requestCanonical).digest('hex'),
      operation: 'create', at, requestCanonical, result: { task, eventSeq, requestId } },
  });
  const data = source.call('export');
  target.call('init');
  assert.equal(target.call('import', { data }).imported, true);
  assert.deepEqual(target.call('export'), data);
  assert.deepEqual(target.call('getTask', { taskId: task.id }).task, task);
  source.close();
  handles.delete(source);

  const store = openStore({ ...options, adapter: 'sqlite', initialize: false,
    authorize: ({ action }) => ['reopen', 'author_acceptance'].includes(action) ? true : undefined });
  handles.add(store);
  const context = { requestId: randomUUID(), actor, expectedRevision: task.revision,
    assignmentId: null, assignmentGeneration: task.assignmentGeneration };
  const input = operation === 'reopen'
    ? { reason: 'Requirement is needed again.' }
    : { decision: 'rejected', evidence: 'fixture:author-feedback' };
  const invoke = () => operation === 'reopen'
    ? store.reopenTask(task.id, input, context, { includeOutcome: true })
    : store.recordAuthorAcceptance(task.id, input, context, { includeOutcome: true });
  return { store, task, options, context, invoke, at, exported: () => target.call('export') };
}

for (const action of actions) {
  for (const [fieldState, history] of unavailable) {
    test('archiving refuses unavailable history without partial writes: ' +
      action.operation + '/' + action.runState + '/' + fieldState, t => {
      const f = fixture(t, { ...action, history });
      assert.throws(() => readTaskHistoryPage(f.options, f.task.id, 'runHistory'),
        { code: 'HISTORY_FIELD_UNAVAILABLE' });
      const before = f.exported();
      assert.throws(f.invoke, error => {
        assert.equal(error.code, 'HISTORY_FIELD_UNAVAILABLE');
        assert.equal(error.details.taskId, f.task.id);
        assert.equal(error.details.kind, 'runHistory');
        assert.equal(error.details.fieldState, fieldState);
        return true;
      });
      assert.deepEqual(f.exported(), before, 'Refusal preserves the complete portable authority.');
      assert.deepEqual(f.store.getTask(f.task.id), f.task);
      assert.equal(f.store.getRequest(f.context.requestId), null);
      assert.throws(() => readTaskHistoryPage(f.options, f.task.id, 'runHistory'),
        { code: 'HISTORY_FIELD_UNAVAILABLE' });
    });
  }

  test('archiving preserves imported array entries and exact replay: ' +
    action.operation + '/' + action.runState, t => {
    const history = [{ runId: 'older-run', state: 'failed', preserved: true },
      { legacy: 'Opaque retained entry', extension: [null, 7] }];
    const f = fixture(t, { ...action, history });
    const first = f.invoke();
    assert.equal(first.replayed, false);
    const changed = f.store.getTask(f.task.id);
    assert.equal(changed.run, null);
    assert.equal(changed.runHistory.length, history.length + 1);
    assert.deepEqual(changed.runHistory.slice(0, -1), history);
    assert.deepEqual(changed.runHistory.at(-1), {
      ...f.task.run, archivedAt: f.at, reason: action.reason, verification: f.task.lastVerified,
    });
    const after = f.exported(), receipt = f.store.getRequest(f.context.requestId);
    assert.deepEqual(f.invoke(), { result: first.result, replayed: true });
    assert.deepEqual(f.exported(), after, 'Exact replay cannot append a second archived run.');
    assert.deepEqual(f.store.getRequest(f.context.requestId), receipt);
  });
}

for (const operation of ['reopen', 'author-reject']) {
  for (const [fieldState, history] of unavailable) {
    test('no-run transition retains unavailable history: ' + operation + '/' + fieldState, t => {
      const f = fixture(t, { operation, runState: null, history });
      assert.equal(f.invoke().replayed, false);
      const changed = f.store.getTask(f.task.id);
      assert.equal(changed.state, 'open');
      assert.equal(changed.run, null);
      assert.equal(Object.hasOwn(changed, 'runHistory'), Object.hasOwn(f.task, 'runHistory'));
      assert.deepEqual(changed.runHistory, f.task.runHistory);
      assert.throws(() => readTaskHistoryPage(f.options, f.task.id, 'runHistory'),
        { code: 'HISTORY_FIELD_UNAVAILABLE' });
    });
  }
}

for (const [fieldState, history] of unavailable) {
  test('reopening an unknown run preserves custody and unavailable history: ' + fieldState, t => {
    const f = fixture(t, { operation: 'reopen', runState: 'unknown', history });
    assert.equal(f.invoke().replayed, false);
    const changed = f.store.getTask(f.task.id);
    assert.equal(changed.state, 'open');
    assert.deepEqual(changed.run, f.task.run);
    assert.equal(Object.hasOwn(changed, 'runHistory'), Object.hasOwn(f.task, 'runHistory'));
    assert.deepEqual(changed.runHistory, f.task.runHistory);
    assert.throws(() => readTaskHistoryPage(f.options, f.task.id, 'runHistory'),
      { code: 'HISTORY_FIELD_UNAVAILABLE' });
  });
}
