import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { openStore, canonicalJSON } from '../src/store.mjs';

const PROJECT = 'sqlite-resource-view-fixture';
const NOW = Date.UTC(2026, 11, 12, 12);
const AT = new Date(NOW).toISOString();
const ACTOR = { sessionUuid: '80e05f04-774c-48b1-9a50-356f78514b70', name: 'Resource view fixture', role: null };
const RESOURCE = 'fixture:resource-a';
const OTHER = 'fixture:resource-b';
const HISTORY = 'RESOURCE_VIEW_HISTORY_MUST_NOT_BE_FETCHED';
const PRIVATE_META = 'RESOURCE_VIEW_UNRELATED_METADATA_MUST_NOT_BE_FETCHED';
const PRIVATE_RESOURCE = 'RESOURCE_VIEW_UNRELATED_RESOURCE_MUST_NOT_BE_FETCHED';
const code = expected => error => error?.code === expected;

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-resource-view-'));
  const options = { dbPath: join(directory, 'coordination.sqlite'), projectId: PROJECT, now: () => NOW };
  const handles = [];
  let complete = false;
  const f = { directory, options, markComplete() { complete = true; } };
  f.track = (handle, label, native = false) => {
    handles.push({ handle, label, native });
    return handle;
  };
  t.after(() => {
    const failures = [];
    function attempt(step, work) {
      try { work(); return true; }
      catch (error) { failures.push({ step, error }); return false; }
    }
    let allClosed = true;
    for (const { handle, label, native } of [...handles].reverse()) {
      if (native) attempt('rollback-' + label, () => {
        if (handle.isTransaction) handle.exec('ROLLBACK');
      });
      const closed = attempt('close-' + label, () => handle.close());
      allClosed = closed && allClosed;
    }
    attempt('restore-test-mocks', () => t.mock.restoreAll());
    let removed = false;
    if (complete && allClosed && failures.length === 0) {
      removed = attempt('remove-completed-owned-fixture', () =>
        rmSync(directory, { recursive: true, force: true }));
    }
    if (!removed) t.diagnostic('RETAINED_RESOURCE_VIEW_FIXTURE ' + directory);
    if (failures.length) {
      const error = new AggregateError(failures.map(item => item.error),
        'Resource-view fixture teardown failed; retained ' + directory);
      error.fixtureDirectory = directory;
      error.steps = failures.map(item => item.step);
      throw error;
    }
  });
  f.writer = f.track(createSqliteClient(options), 'writer');
  f.writer.call('init');
  f.reader = f.track(createSqliteClient({ ...options, readOnly: true }), 'reader');
  f.raw = () => {
    const db = f.track(new DatabaseSync(options.dbPath, { allowExtension: false }), 'owned-native', true);
    db.exec('PRAGMA synchronous=FULL');
    return db;
  };
  return f;
}

// Actual production client commits maintain authoritative rows, split history,
// indexes, event fingerprints and short receipts. No SQL seeding of task_meta.
function seedTask(f, id, patch = {}, resourceRecord) {
  const before = f.writer.call('snapshot');
  assert.equal(before.tasks.some(entry => entry.task.id === id), false);
  const task = JSON.parse(JSON.stringify({
    id, projectId: PROJECT, revision: 1, title: 'Selected resource fixture',
    state: 'open', role: null, resource: RESOURCE, priority: 2,
    dependencies: [], assignment: null, assignmentGeneration: 0,
    acceptance: { criterion: 'Keep selected resource semantics complete.' },
    comments: [], runHistory: [], run: null, blocker: null, nextAction: '',
    createdAt: AT, updatedAt: AT, ...patch,
  }));
  const requestId = randomUUID(), seq = before.ledger.seq + 1;
  const request = { projectId: PROJECT, operation: 'create', targetId: null, actor: ACTOR,
    expectedRevision: null, assignmentId: null, input: { id, patch } };
  const requestCanonical = canonicalJSON(JSON.parse(JSON.stringify(request)));
  const resourceChanges = resourceRecord === undefined ? [] : [{
    resourceId: resourceRecord.resourceId,
    expectedNativeRevision: before.resources.find(row => row.resourceId === resourceRecord.resourceId)?.nativeRevision ?? null,
    record: resourceRecord,
  }];
  f.writer.call('commit', {
    expectedLedger: before.ledger, expectedPolicyRevision: before.rolePolicy.header?.revision ?? null,
    target: { id, expectedNativeRevision: null, task }, readGuards: [], resourceChanges,
    event: { seq, id: randomUUID(), projectId: PROJECT, taskId: id, action: 'create', at: AT, actor: ACTOR,
      beforeRevision: 0, afterRevision: 1, details: { requestId } },
    receipt: { requestId, digest: createHash('sha256').update(requestCanonical).digest('hex'),
      operation: 'create', at: AT, requestCanonical, result: { task, eventSeq: seq, requestId } },
  });
  return task;
}

function observe(t, work, forbidden = [HISTORY, PRIVATE_META, PRIVATE_RESOURCE]) {
  const prepare = DatabaseSync.prototype.prepare, exec = DatabaseSync.prototype.exec, parse = JSON.parse;
  const trace = { prepared: [], statements: [], executed: [], fetchedForbidden: false, parsedForbidden: false };
  const contains = text => typeof text === 'string' && forbidden.some(marker => text.includes(marker));
  function inspect(value) {
    if (typeof value === 'string') trace.fetchedForbidden ||= contains(value);
    else if (Array.isArray(value)) value.forEach(inspect);
    else if (value && typeof value === 'object' && !ArrayBuffer.isView(value)) Object.values(value).forEach(inspect);
  }
  try {
    t.mock.method(DatabaseSync.prototype, 'exec', function (sql, ...args) {
      trace.executed.push(sql);
      return Reflect.apply(exec, this, [sql, ...args]);
    });
    t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...args) {
      trace.prepared.push(sql);
      const statement = Reflect.apply(prepare, this, [sql, ...args]);
      for (const method of ['all', 'get']) {
        const original = statement[method];
        t.mock.method(statement, method, function (...parameters) {
          const value = Reflect.apply(original, this, parameters);
          const rows = Array.isArray(value) ? value : value === undefined ? [] : [value];
          trace.statements.push({ sql, method, parameters, rows: rows.length,
            taskIds: rows.filter(row => row && typeof row.task_id === 'string').map(row => row.task_id) });
          inspect(value);
          return value;
        });
      }
      return statement;
    });
    t.mock.method(JSON, 'parse', function (text, ...args) {
      const result = Reflect.apply(parse, this, [text, ...args]);
      trace.parsedForbidden ||= contains(text);
      return result;
    });
    return { value: work(), trace };
  } finally { t.mock.restoreAll(); }
}

const context = task => ({
  requestId: randomUUID(), actor: ACTOR,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});

function freshTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

test('resourceView selects the complete ordered cohort and exact row or absence without unrelated hydration', t => {
  const f = fixture(t), missingResource = 'fixture:without-resource-row';
  const ids = ['task-a\u0000', 'task-z', 'task-\ue000', 'task-\u{10000}'];
  const unknown = { id: 'retained-assignment', generation: 'unknown', renewalNumber: 0,
    holder: ACTOR, expiresAt: 'not-a-UTC-string' };
  seedTask(f, ids[0], { comments: [{ id: 'selected-history', text: HISTORY }] });
  seedTask(f, ids[1], { state: 'blocked', assignment: undefined });
  const expectedRecord = { resourceId: RESOURCE, taskId: ids[2],
    assignmentId: unknown.id, expiresAt: unknown.expiresAt, runId: null, runState: null };
  seedTask(f, ids[2], { state: 'blocked', assignment: unknown, assignmentGeneration: 1 }, expectedRecord);
  seedTask(f, ids[3], { state: 'completed', run: { runId: 'completed-run', state: 'completed', resourceId: RESOURCE },
    runHistory: [{ runId: 'old-run', state: 'completed', evidence: HISTORY }] });
  seedTask(f, 'absent-row-task', { resource: missingResource });
  seedTask(f, 'unrelated', { resource: OTHER, title: PRIVATE_META,
    comments: [{ id: 'unrelated-history', text: HISTORY }] },
  { resourceId: OTHER, taskId: null, assignmentId: null, expiresAt: null, runId: null, runState: null,
    retainedNote: PRIVATE_RESOURCE });
  const before = f.reader.call('export');
  const observed = observe(t, () => f.reader.call('resourceView', { resourceId: RESOURCE }));
  assert.deepEqual(Object.keys(observed.value).sort(), ['ledger', 'resource', 'tasks']);
  assert.deepEqual(observed.value.ledger, before.ledger);
  assert.deepEqual(observed.value.tasks.map(entry => entry.task.id), ids,
    'BMP private-use sorts before an astral code point; JavaScript UTF-16 sort is not the oracle.');
  assert.deepEqual(observed.value.resource, before.resources.find(row => row.resourceId === RESOURCE));
  assert.deepEqual(observed.value.resource.record, expectedRecord);
  const selected = new Map(observed.value.tasks.map(entry => [entry.task.id, entry]));
  assert.equal(selected.get(ids[0]).task.assignment, null);
  assert.equal(Object.hasOwn(selected.get(ids[1]).task, 'assignment'), false);
  assert.deepEqual(selected.get(ids[2]).task.assignment, unknown);
  assert.equal(selected.get(ids[3]).task.state, 'completed');
  assert.equal(selected.get(ids[3]).task.run.runId, 'completed-run');
  for (const entry of observed.value.tasks) {
    assert.equal(entry.nativeRevision, before.tasks.find(row => row.task.id === entry.task.id).nativeRevision);
    assert.equal(entry.task.resource, RESOURCE);
    for (const name of ['comments', 'runHistory', 'acceptance']) assert.equal(Object.hasOwn(entry.task, name), false);
  }
  const fetchedTasks = observed.trace.statements.filter(row => /\bFROM\s+task_meta\b/i.test(row.sql));
  assert.deepEqual(fetchedTasks.flatMap(row => row.taskIds), ids, 'Observe actual native rows, not only the outward DTO.');
  assert.equal(observed.trace.fetchedForbidden, false);
  assert.equal(observed.trace.parsedForbidden, false);
  assert.equal(observed.trace.statements.some(row => /\b(?:FROM|JOIN)\s+(?:tasks|task_comments|task_run_history)\b/i.test(row.sql)), false);
  const absent = f.reader.call('resourceView', { resourceId: missingResource });
  assert.deepEqual(absent.tasks.map(entry => entry.task.id), ['absent-row-task']);
  assert.equal(absent.resource, null, 'Cohort presence does not invent a native resource row.');
  assert.deepEqual(absent.ledger, before.ledger);
  assert.deepEqual(f.reader.call('resourceView', { resourceId: 'fixture:empty' }),
    { tasks: [], resource: null, ledger: before.ledger });
  assert.throws(() => f.reader.call('resourceView', { resourceId: RESOURCE, fullTaskIds: [ids[0]] }), code('INVALID_INPUT'));
  assert.throws(() => f.reader.call('resourceView', { resourceId: 'invalid-\ud800' }),
    error => error?.code === 'INVALID_INPUT' && Boolean(error.details?.field));
  assert.deepEqual(f.reader.call('export'), before);
  f.markComplete();
});

test('resourceView keeps cohort resource and ledger in one read transaction and cannot extend its original budget', t => {
  const f = fixture(t);
  const firstRecord = { resourceId: RESOURCE, taskId: null, assignmentId: null,
    expiresAt: null, runId: null, runState: null, retainedNote: 'before peer commit' };
  seedTask(f, 'before', {}, firstRecord);
  let first, repeated;
  f.reader.readTransaction(() => {
    first = f.reader.call('resourceView', { resourceId: RESOURCE });
    seedTask(f, 'peer-created', {}, { ...firstRecord, retainedNote: 'after peer commit' });
    repeated = f.reader.call('resourceView', { resourceId: RESOURCE });
  });
  assert.deepEqual(repeated, first, 'A real peer commit must not mix later cohort/row/ledger into this view.');
  const after = f.reader.call('resourceView', { resourceId: RESOURCE });
  assert.deepEqual(after.tasks.map(entry => entry.task.id), ['before', 'peer-created']);
  assert.equal(after.ledger.seq, first.ledger.seq + 1);
  assert.notEqual(after.resource.nativeRevision, first.resource.nativeRevision);
  assert.equal(after.resource.record.retainedNote, 'after peer commit');

  let clock = 0;
  const operationContext = createExecutionContext({ deadlineMs: 100 }, { now: () => clock });
  f.reader.readTransaction(() => {
    clock = 100;
    const observed = observe(t, () => assert.throws(() =>
      f.reader.call('resourceView', { resourceId: RESOURCE }, { deadlineMs: 60000 }),
    code('RUN_DEADLINE_EXCEEDED')));
    assert.deepEqual(observed.trace.prepared, []);
    assert.deepEqual(observed.trace.statements, []);
    assert.deepEqual(observed.trace.executed, []);
  }, { operationContext });
  assert.deepEqual(f.reader.call('resourceView', { resourceId: RESOURCE }), after);
  f.markComplete();
});

test('Store resource selection preserves hydrated peer details and refuses selected corruption without domain effects', t => {
  const f = fixture(t), originalResource = 'fixture:original', targetId = 'target-with-300-comments';
  let owner, inspectPeer = false, hydratedPeerReads = 0;
  const store = f.track(openStore({ ...f.options, adapter: 'sqlite', leaseMs: 60000,
    authorize({ action, task }) {
      if (inspectPeer && action === 'comment' && task?.id === targetId) {
        assert.deepEqual(store.getTask(owner.id), owner);
        hydratedPeerReads++;
      }
      return true;
    },
    verifyInspection: () => true,
  }), 'store');
  owner = freshTask(store, store.createTask({ title: 'Owner with a retained old-resource run',
    acceptance: 'Do not attach the old run to a later resource.', resource: originalResource }, context()));
  owner = freshTask(store, store.claimTask(owner.id, {}, context(owner)));
  owner = freshTask(store, store.commentTask(owner.id, { text: 'Retained full peer comment.' }, context(owner)));
  const run = { runId: 'retained-run-' + randomUUID(), resourceId: originalResource,
    receiptRef: 'fixture:retained-run', assignmentId: owner.assignment.id, initiatingSessionId: ACTOR.sessionUuid };
  owner = freshTask(store, store.waitTask(owner.id,
    { run, nextAction: 'Inspect the retained operation.', release: false }, context(owner)));
  owner = freshTask(store, store.resumeTask(owner.id,
    { inspection: { ...run, state: 'completed', observedAt: AT } }, context(owner)));
  owner = freshTask(store, store.editTask(owner.id, { resource: RESOURCE }, context(owner)));
  assert.equal(owner.run.resourceId, originalResource);
  const originalComments = Array.from({ length: 300 }, (_, i) =>
    ({ id: 'comment-' + i, at: AT, actor: ACTOR, text: 'Retained target comment ' + i }));
  let target = seedTask(f, targetId, { comments: originalComments });
  seedTask(f, 'unrelated-corrupt-projection', { resource: OTHER, title: PRIVATE_META });
  const raw = f.raw();
  const readMetadata = id => raw.prepare('SELECT metadata_json FROM task_meta WHERE task_id=?').get(id).metadata_json;
  const writeMetadata = (id, json) => raw.prepare('UPDATE task_meta SET metadata_json=? WHERE task_id=?').run(json, id);
  const unrelatedBefore = readMetadata('unrelated-corrupt-projection');
  writeMetadata('unrelated-corrupt-projection', '{');
  const peerBefore = store.getTask(owner.id);
  const resourceBefore = f.reader.call('export').resources.find(row => row.resourceId === RESOURCE).record;
  const firstContext = context(target), input = { text: 'Append without losing either full card.' };
  inspectPeer = true;
  const observed = observe(t, () => store.commentTask(targetId, input, firstContext), [PRIVATE_META, PRIVATE_RESOURCE]);
  inspectPeer = false;
  const receipt = observed.value;
  target = freshTask(store, receipt);
  assert.equal(hydratedPeerReads, 1);
  assert.equal(target.comments.length, 301);
  assert.deepEqual(target.comments.slice(0, 300), originalComments);
  assert.equal(target.comments.at(-1).text, input.text);
  assert.deepEqual(store.getTask(owner.id), peerBefore, 'Merging metadata must not replace a hydrated full peer.');
  assert.deepEqual(f.reader.call('export').resources.find(row => row.resourceId === RESOURCE).record, resourceBefore);
  assert.equal(resourceBefore.runId, null, 'A completed run remains bound to its original resource.');
  assert.equal(observed.trace.fetchedForbidden, false);
  assert.equal(observed.trace.parsedForbidden, false);
  const fetched = observed.trace.statements.filter(row => /\bFROM\s+task_meta\b/i.test(row.sql));
  assert.ok(fetched.length > 0);
  assert.equal(fetched.flatMap(row => row.taskIds).includes('unrelated-corrupt-projection'), false);
  assert.equal(readMetadata('unrelated-corrupt-projection'), '{', 'Selection did not repair unrelated stored data.');
  writeMetadata('unrelated-corrupt-projection', unrelatedBefore);

  const selectedBefore = readMetadata(owner.id), domainBefore = f.reader.call('export');
  writeMetadata(owner.id, '{');
  assert.deepEqual(store.commentTask(targetId, input, firstContext), receipt,
    'Historical replay precedes a new resource read and does not refresh original context.');
  assert.throws(() => store.commentTask(targetId, { text: 'Stale revision first.' },
    { ...context(target), expectedRevision: firstContext.expectedRevision }), code('REVISION_CONFLICT'));
  assert.throws(() => store.commentTask(targetId, { text: 'Selected malformed JSON must fail.' }, context(target)),
    error => error instanceof SyntaxError);
  assert.deepEqual(f.reader.call('export'), domainBefore);
  writeMetadata(owner.id, JSON.stringify({ ...JSON.parse(selectedBefore), projectId: 'wrong-project' }));
  assert.throws(() => store.commentTask(targetId, { text: 'Selected protocol mismatch must fail.' }, context(target)),
    code('HELPER_PROTOCOL'));
  assert.deepEqual(f.reader.call('export'), domainBefore, 'Refused selection changes no task, resource, event or receipt.');
  writeMetadata(owner.id, selectedBefore);
  assert.deepEqual(f.reader.call('export'), domainBefore);
  f.markComplete();
});
