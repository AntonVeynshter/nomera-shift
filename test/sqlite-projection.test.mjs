import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalJSON, openStore, readRoleContext, readTaskInventory } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { buildShortReceipt } from '../src/sqlite-short-receipt.mjs';
import { taskRunMatch } from '../src/inventory.mjs';
import { recommendRoleTask } from '../src/roles.mjs';

const PROJECT = 'sqlite-projection-fixture';
const ACTOR = { sessionUuid: '83ea734c-a248-4dde-bd68-15a04d28bdb8', name: 'Projection fixture', role: null };
const OLD_ACTOR = { sessionUuid: 'a4ea5752-142c-43c1-817c-e5f60e963f6b', name: 'Expired fixture holder', role: null };
const NOW = Date.UTC(2026, 11, 10, 12);
const UNSELECTED = 'UNSELECTED_HISTORY_CONTENT';
const SELECTED = 'SELECTED_COMPLETE_CARD_CONTENT';
const clone = value => structuredClone(value);
const code = expected => error => error?.code === expected;

function committedTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false, 'The committed reply is a short receipt.');
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'shift-sqlite-projection-')));
  const options = { dbPath: join(root, 'coordination.sqlite'), projectId: PROJECT, now: () => NOW };
  const client = createSqliteClient(options);
  t.after(() => {
    client.close();
    rmSync(root, { recursive: true, force: true });
    assert.equal(existsSync(root), false);
  });
  client.call('init');
  return { options, client };
}

// A trusted planner fixture writes through the actual engine transaction. Each
// task change has its original ledger/target fence, event, canonical request and
// immutable receipt; no SQL UPDATE or index backfill is performed by the test.
function commitTask(client, id, patch = {}) {
  const snapshot = client.call('snapshot');
  const previous = snapshot.tasks.find(entry => entry.task.id === id);
  const old = previous?.task ?? null;
  const eventSeq = snapshot.ledger.seq + 1;
  const at = new Date(NOW + eventSeq * 1000).toISOString();
  const task = {
    id, projectId: PROJECT, revision: 1, title: 'Projection card', state: 'open',
    priority: 2, role: null, resource: null, dependencies: [],
    acceptance: { criterion: 'Retain the complete selected card.', requiresAuthorAcceptance: false },
    source: 'fixture://projection/original', assignmentGeneration: 0, assignment: null,
    comments: [], run: null, runHistory: [], blocker: null, nextAction: '',
    lastConfirmed: null, lastVerified: null, evidence: null, authorAcceptance: null,
    createdAt: at, updatedAt: at,
    ...(old ? clone(old) : {}), ...clone(patch),
    revision: old ? old.revision + 1 : 1, updatedAt: at,
  };
  const requestId = randomUUID(), operation = old ? 'comment' : 'create';
  const request = {
    projectId: PROJECT, operation, targetId: old ? id : null, actor: ACTOR,
    expectedRevision: old?.revision ?? null, assignmentId: old?.assignment?.id ?? null,
    input: { id, patch: clone(patch) },
  };
  const requestCanonical = canonicalJSON(request);
  const digest = createHash('sha256').update(requestCanonical).digest('hex');
  const effects = { state: task.state, assignmentGeneration: task.assignmentGeneration };
  if (task.assignment) Object.assign(effects, { assignmentId: task.assignment.id,
    renewalNumber: task.assignment.renewalNumber, expiresAt: task.assignment.expiresAt });
  const result = buildShortReceipt({ requestId, digest, operation, actorId: ACTOR.sessionUuid,
    projectId: PROJECT, target: { kind: 'task', id }, at, revision: task.revision,
    eventSeq, result: effects });
  const committed = client.call('commit', {
    expectedLedger: clone(snapshot.ledger),
    target: { id, expectedNativeRevision: previous?.nativeRevision ?? null, task },
    readGuards: [], resourceChanges: [],
    event: {
      seq: eventSeq, id: randomUUID(), projectId: PROJECT, taskId: id, action: operation,
      at, actor: ACTOR, beforeRevision: old?.revision ?? 0, afterRevision: task.revision,
      details: {
        requestId, stateBefore: old?.state ?? null, stateAfter: task.state,
        assignmentBefore: old?.assignment?.id ?? null, assignmentAfter: task.assignment?.id ?? null,
      },
    },
    receipt: { requestId, digest, operation, at, requestCanonical, result },
  });
  assert.equal(committed.replayed, false);
  assert.deepEqual(committed.result, result);
  // This fixture pair separates the real short acknowledgement from a fresh native read.
  return { task: client.call('getTask', { taskId: id }).task, receipt: committed.result,
    eventSeq: committed.result.eventSeq, requestId: committed.result.requestId };
}

function history(copies) {
  const body = UNSELECTED + ':' + 'x'.repeat(2048);
  return {
    comments: Array.from({ length: copies }, (_, index) => ({
      id: 'unselected-comment-' + index, kind: 'note', text: body, actor: ACTOR,
    })),
    runHistory: Array.from({ length: copies }, (_, index) => ({
      runId: 'unselected-run-' + index, state: 'completed', receiptRef: 'fixture://old/' + index,
      evidence: { body },
    })),
  };
}

function historyBodyBytes(task) {
  return task.comments.reduce((sum, row) => sum + Buffer.byteLength(row.text, 'utf8'), 0)
    + task.runHistory.reduce((sum, row) => sum + Buffer.byteLength(row.evidence.body, 'utf8'), 0);
}

function selectedDetails() {
  return {
    comments: [{ id: 'selected-comment', kind: 'note', text: SELECTED, actor: ACTOR }],
    runHistory: [{ runId: 'selected-history', state: 'completed',
      evidence: { text: SELECTED }, receiptRef: 'fixture://selected/history' }],
    acceptance: { criterion: { kind: 'fixture', text: SELECTED }, requiresAuthorAcceptance: true },
    futureExtension: { exact: ['fixture://selected/extension', SELECTED] },
  };
}

// Observe real StatementSync results without substituting a row or statement.
// JSON.parse is observed separately: a small outward object alone cannot prove
// that an unrelated complete card was not fetched and parsed beforehand.
function observeRead(operation) {
  const prepare = DatabaseSync.prototype.prepare, parse = JSON.parse;
  const trace = { statements: [], rowTextBytes: 0, fullTaskJsonBytes: 0,
    fullTaskIds: [], returnedUnselectedBody: false, parsedUnselectedBody: false };
  function record(value) {
    if (typeof value === 'string') {
      const bytes = Buffer.byteLength(value, 'utf8');
      trace.rowTextBytes += bytes;
      if (value.includes(UNSELECTED)) trace.returnedUnselectedBody = true;
      if (value.startsWith('{')) {
        let object;
        try { object = Reflect.apply(parse, JSON, [value]); } catch { return; }
        if (object && typeof object.id === 'string' && object.projectId === PROJECT
          && Object.hasOwn(object, 'comments') && Object.hasOwn(object, 'runHistory')) {
          trace.fullTaskIds.push(object.id);
          trace.fullTaskJsonBytes += bytes;
        }
      }
    } else if (Array.isArray(value)) {
      for (const item of value) record(item);
    } else if (value && typeof value === 'object' && !ArrayBuffer.isView(value)) {
      for (const item of Object.values(value)) record(item);
    }
  }
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    const statement = Reflect.apply(prepare, this, [sql, ...args]);
    return new Proxy(statement, {
      get(target, property) {
        const member = Reflect.get(target, property, target);
        if (property === 'all' || property === 'get') return (...parameters) => {
          const value = Reflect.apply(member, target, parameters);
          trace.statements.push({ sql, method: property });
          record(value);
          return value;
        };
        if (property === 'iterate') return (...parameters) => {
          const iterator = Reflect.apply(member, target, parameters);
          trace.statements.push({ sql, method: property });
          return (function* () {
            for (const value of iterator) { record(value); yield value; }
          })();
        };
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
  };
  JSON.parse = function (text, ...args) {
    if (typeof text === 'string' && text.includes(UNSELECTED)) trace.parsedUnselectedBody = true;
    return Reflect.apply(parse, this, [text, ...args]);
  };
  try { return { value: operation(trace), trace }; }
  finally {
    JSON.parse = parse;
    DatabaseSync.prototype.prepare = prepare;
  }
}

function assertBoundedBodies(observation, allowedIds) {
  assert.ok(observation.trace.statements.length > 0, 'Observe actual SQLite statement results.');
  assert.equal(observation.trace.returnedUnselectedBody, false, 'Unselected historical bodies must not cross the SQLite row boundary.');
  assert.equal(observation.trace.parsedUnselectedBody, false, 'Unselected historical bodies must not be JSON-parsed.');
  assert.deepEqual([...new Set(observation.trace.fullTaskIds)].sort(), [...allowedIds].sort());
  assert.ok(observation.trace.fullTaskJsonBytes > 0, 'Selected complete cards must really be fetched.');
}

test('task next ranks only roles that match exact role or resource filters', t => {
  const f = fixture(t);
  const chief = 'shift-chief-architect';
  const store = openStore({ ...f.options, authorize: () => true,
    rolePolicies: { [chief]: { capacity: 1 } },
    rolePolicyAuthority: { roleIds: [chief], bootstrapCoordinatorSessionUuids: [ACTOR.sessionUuid] } });
  try {
    const create = (id, role, resource) => committedTask(store, store.createTask({
      title: 'Select work in scope', acceptance: 'Preserve exact matches and ordering',
      id, role, ...(resource ? { resource } : {}),
    }, { actor: ACTOR, requestId: 'create-' + id }));
    const seat = create('admin-seat', chief, 'reserved');
    store.claimTask(seat.id, {}, { actor: ACTOR, requestId: 'claim-seat',
      expectedRevision: seat.revision, assignmentId: null, assignmentGeneration: 0 });
    store.updateRolePolicy({ upsert: [
      { id: chief, capacity: 1, criticality: 'critical' },
      { id: 'other', capacity: 1, criticality: 'critical', instructions: UNSELECTED },
      { id: 'desired', capacity: 1, criticality: 'high' },
      { id: 'fallback', capacity: 1, criticality: 'low' },
    ], coordinatorSessionUuids: [ACTOR.sessionUuid] }, {
      actor: ACTOR, requestId: 'policy', expectedPolicyRevision: null,
    });
    create('other-task', 'other', 'other-resource');
    create('a-fallback', 'fallback', 'shared');
    create('b-desired', 'desired', 'shared');
    create('c-desired', 'desired', 'missing');
    create('d-reserved', 'desired', 'reserved');
    create('e-chief', chief, 'chief-only');
    const full = observeRead(() => store.nextTask());
    assert.equal(full.value.id, 'other-task');
    assert.equal(full.trace.returnedUnselectedBody, true, 'The full ranking needs the other role policy.');
    const cases = [
      [{ role: 'desired' }, 'b-desired'],
      [{ resource: 'shared' }, 'b-desired'],
      [{ role: 'desired', resource: 'missing' }, 'c-desired'],
      [{ role: ' desired ' }, null],
      [{ resource: ' shared ' }, null],
      // Occupancy still counts work outside the requested role or resource.
      [{ role: 'desired', resource: 'reserved' }, null],
      [{ resource: 'chief-only' }, null],
    ];
    const counts = cases.map(([filters, id]) => {
      const { value, trace } = observeRead(() => store.nextTask(filters));
      assert.equal(value?.id ?? null, id);
      return [trace.returnedUnselectedBody, trace.parsedUnselectedBody,
        trace.statements.filter(row => /FROM role_policy_roles WHERE role_id=/iu.test(row.sql)).length];
    });
    t.diagnostic('FILTERED_RANKING ' + JSON.stringify(counts));
    for (const [returned, parsed] of counts) {
      assert.equal(returned, false, 'No unrelated policy crossed the SQLite row boundary.');
      assert.equal(parsed, false, 'No unrelated policy was parsed.');
    }
  } finally { store.close(); }
});

test('SQLite inventory reads complete selected cards without fetching unrelated history and rejects stale cursors', t => {
  const f = fixture(t);
  const selected = commitTask(f.client, 'a-selected', { title: 'Selected card', ...selectedDetails() }).task;
  const unselected = commitTask(f.client, 'z-unselected', { title: 'Unrelated card', ...history(1) }).task;
  const before = observeRead(() => readTaskInventory(f.options, { limit: 1 }));
  assert.deepEqual(before.value.tasks, [selected]);
  assert.equal(before.value.total, 2);
  assert.equal(before.value.countsByState.open, 2);
  assert.equal(before.value.nextOffset, 1);
  assertBoundedBodies(before, ['a-selected']);

  const growth = commitTask(f.client, 'z-unselected', history(10));
  assert.equal(historyBodyBytes(growth.task), historyBodyBytes(unselected) * 10);
  assert.equal(growth.task.revision, unselected.revision + 1);
  assert.deepEqual(f.client.call('getRequest', { requestId: growth.requestId }).receipt.result, growth.receipt);
  assert.equal(f.client.call('events').events.length, 3);
  assert.throws(() => readTaskInventory(f.options, {
    offset: 1, limit: 1, snapshotId: before.value.snapshotId,
  }), code('INVENTORY_SNAPSHOT_CHANGED'));

  const after = observeRead(() => readTaskInventory(f.options, { limit: 1 }));
  assert.deepEqual(after.value.tasks, [selected]);
  assert.equal(after.value.total, before.value.total);
  assert.deepEqual(after.value.countsByState, before.value.countsByState);
  assert.notEqual(after.value.snapshotId, before.value.snapshotId);
  assert.equal(after.value.authorityId, before.value.authorityId);
  assertBoundedBodies(after, ['a-selected']);
  assert.equal(after.trace.fullTaskJsonBytes, before.trace.fullTaskJsonBytes,
    'Selected raw JSON bytes must not grow with tenfold unrelated history.');
  assert.equal(after.trace.rowTextBytes, before.trace.rowTextBytes,
    'The complete SQLite text result volume remains independent of that unrelated history.');

  const last = readTaskInventory(f.options, {
    offset: 1, limit: 1, snapshotId: after.value.snapshotId,
  });
  assert.deepEqual(last.tasks, [growth.task], 'The large card remains complete when it is actually selected.');
  assert.equal(last.nextOffset, null);
});

test('SQLite inventory preserves Unicode code-point ordering, exact run membership, query-bound pages and matching counts', t => {
  const f = fixture(t);
  const astral = 'card-\u{10000}', bmp = 'card-\uE000';
  assert.ok(astral < bmp);
  assert.ok(Buffer.compare(Buffer.from(astral), Buffer.from(bmp)) > 0,
    'This fixture distinguishes code-unit ordering from UTF-8 binary ordering.');
  commitTask(f.client, bmp, { title: 'Unicode BMP' });
  commitTask(f.client, astral, { title: 'Unicode astral' });
  commitTask(f.client, 'a-current', {
    title: 'Review current', state: 'open', run: { runId: 'retained-run', state: 'completed' },
  });
  commitTask(f.client, 'b-history', {
    title: 'Review historical', state: 'waiting',
    runHistory: [{ runId: 'retained-run', state: 'completed' }],
  });
  commitTask(f.client, 'c-both', {
    title: 'Review both', state: 'completed', run: { runId: 'retained-run', state: 'completed' },
    runHistory: [{ runId: 'retained-run', state: 'completed' }],
  });
  commitTask(f.client, 'z-case', {
    title: 'review lower case', run: { runId: 'retained-run-extra', state: 'completed' },
  });
  const all = readTaskInventory(f.options, { limit: 100 });
  assert.deepEqual(all.tasks.map(task => task.id),
    ['a-current', 'b-history', 'c-both', bmp, astral, 'z-case']);

  const filter = { literal: 'Review', runId: 'retained-run' };
  const first = readTaskInventory(f.options, { ...filter, limit: 1 });
  const second = readTaskInventory(f.options, {
    ...filter, offset: first.nextOffset, limit: 2, snapshotId: first.snapshotId,
  });
  assert.deepEqual([...first.tasks, ...second.tasks].map(task => [task.id, taskRunMatch(task, filter.runId)]), [
    ['a-current', 'current'], ['b-history', 'history'], ['c-both', 'current-and-history'],
  ]);
  for (const page of [first, second]) {
    assert.equal(page.total, 3);
    assert.equal(page.sourceTotal, 6);
    assert.equal(page.countsByState.open, 1);
    assert.equal(page.countsByState.waiting, 1);
    assert.equal(page.countsByState.completed, 1);
    assert.equal(Object.values(page.countsByState).reduce((sum, count) => sum + count, 0), 3);
    assert.deepEqual(page.filter, filter);
    assert.equal(page.snapshotId, first.snapshotId);
  }
  assert.equal(second.nextOffset, null);
  assert.throws(() => readTaskInventory(f.options, {
    literal: 'review', runId: 'retained-run', snapshotId: first.snapshotId,
  }), code('INVENTORY_SNAPSHOT_CHANGED'));
  assert.equal(readTaskInventory(f.options, { runId: 'retained' }).total, 0);
  assert.deepEqual(readTaskInventory(f.options, { literal: 'review' }).tasks.map(task => task.id), ['z-case']);

  commitTask(f.client, 'b-history', { runHistory: [] });
  const changed = readTaskInventory(f.options, filter);
  assert.deepEqual(changed.tasks.map(task => task.id), ['a-current', 'c-both']);
  assert.equal(changed.total, 2);
  assert.equal(changed.countsByState.waiting, 0);
  assert.equal(changed.sourceTotal, 6);
  assert.notEqual(changed.snapshotId, first.snapshotId);
});

test('SQLite selected-role policy keeps complete takeover and selected cards without unrelated role history', t => {
  const f = fixture(t);
  const dependency = commitTask(f.client, 'dependency', { role: 'dependency-role', state: 'completed' }).task;
  const expired = commitTask(f.client, 'a-expired', {
    role: 'selected-role', state: 'in_progress', priority: 1, ...selectedDetails(),
    dependencies: [dependency.id], assignmentGeneration: 1,
    assignment: { id: 'expired-assignment', generation: 1, renewalNumber: 0, holder: OLD_ACTOR,
      claimedAt: new Date(NOW - 2000).toISOString(), expiresAt: new Date(NOW - 1000).toISOString() },
  }).task;
  const selected = commitTask(f.client, 'b-selected', {
    role: 'selected-role', priority: 2, dependencies: [dependency.id], ...selectedDetails(),
  }).task;
  const unrelated = commitTask(f.client, 'z-unrelated', {
    role: 'other-role', state: 'completed', ...history(1),
  }).task;
  const observedHooks = [];
  const options = { ...f.options, now: () => NOW, rolePolicies: { 'selected-role': { capacity: 1 } },
    authorize(argument) {
      assert.deepEqual(argument.actor, ACTOR);
      observedHooks.push([argument.action, argument.task.id]);
      if (argument.action === 'takeover') {
        assert.deepEqual(argument.task, expired, 'A generic takeover hook still receives the complete relevant card.');
        return false;
      }
      assert.equal(argument.action, 'claim');
      assert.deepEqual(argument.task, selected, 'A generic claim hook receives the complete selected card.');
      return true;
    } };
  const read = () => readRoleContext(options, ['selected-role'], { actor: ACTOR, includeExpired: true });
  const before = observeRead(read);
  assert.deepEqual(observedHooks, [['takeover', 'a-expired'], ['claim', 'b-selected']]);
  assertBoundedBodies(before, ['a-expired', 'b-selected']);
  assert.equal(before.value.candidates.length, 1);
  assert.equal(before.value.candidates[0].roleId, 'selected-role');
  const { selectionReason, ...completeSelected } = before.value.candidates[0].task;
  assert.equal(typeof selectionReason, 'string');
  assert.deepEqual(completeSelected, selected);
  assert.ok(before.value.tasks.some(task => task.id === unrelated.id && task.role === 'other-role'),
    'Compact cross-role coverage is retained rather than silently truncated.');

  const growth = commitTask(f.client, unrelated.id, history(10));
  assert.equal(historyBodyBytes(growth.task), historyBodyBytes(unrelated) * 10);
  const after = observeRead(read);
  assert.deepEqual(observedHooks, [
    ['takeover', 'a-expired'], ['claim', 'b-selected'],
    ['takeover', 'a-expired'], ['claim', 'b-selected'],
  ], 'Each read observes each relevant action exactly once.');
  assertBoundedBodies(after, ['a-expired', 'b-selected']);
  assert.deepEqual(after.value.candidates, before.value.candidates);
  assert.equal(after.value.observedAt, before.value.observedAt);
  assert.equal(after.trace.fullTaskJsonBytes, before.trace.fullTaskJsonBytes);
  assert.equal(after.trace.rowTextBytes, before.trace.rowTextBytes,
    'Unrelated historical bodies cannot increase selected-role SQLite result bytes.');
  assert.equal(f.client.call('snapshot').ledger.seq, 5, 'Only the five fixture mutations are committed.');
  assert.equal(f.client.call('events').events.length, 5);
});

test('SQLite imported uppercase own continuation keeps its complete card without hydrating completed or expired history', t => {
  const source = fixture(t);
  const upperActor = { ...ACTOR, sessionUuid: ACTOR.sessionUuid.toUpperCase() };
  const assignment = (id, expiresAt) => ({
    id, generation: 1, renewalNumber: 0, holder: upperActor,
    claimedAt: new Date(NOW - 5000).toISOString(), expiresAt: new Date(expiresAt).toISOString(),
  });
  const live = commitTask(source.client, 'a-live-own', {
    role: 'continuation-role', state: 'waiting', assignmentGeneration: 1,
    assignment: assignment('live-own-assignment', NOW + 60000),
    ...selectedDetails(),
    run: { runId: 'live-own-run', state: 'running', evidence: { body: SELECTED } },
  }).task;
  const completed = commitTask(source.client, 'z-completed-own', {
    role: 'continuation-role', state: 'completed', assignmentGeneration: 1,
    assignment: assignment('completed-own-assignment', NOW + 60000), ...history(10),
  }).task;
  const expired = commitTask(source.client, 'z-expired-own', {
    role: 'continuation-role', state: 'in_progress', assignmentGeneration: 1,
    assignment: assignment('expired-own-assignment', NOW), ...history(10),
  }).task;
  const data = source.client.call('export');
  const target = fixture(t);
  assert.deepEqual(target.client.call('import', { data }), { projectId: PROJECT, imported: true });
  assert.equal(data.tasks.find(entry => entry.task.id === live.id).task.assignment.holder.sessionUuid,
    upperActor.sessionUuid, 'The imported historical holder really retains uppercase identity bytes.');

  const observation = observeRead(() => readRoleContext({
    ...target.options, now: () => NOW,
    authorize() { assert.fail('An own continuation needs no takeover observation.'); },
  }, ['continuation-role'], { actor: ACTOR, includeExpired: false }));
  assertBoundedBodies(observation, [live.id]);
  assert.deepEqual(observation.value.candidates, [{ roleId: 'continuation-role', task: null }]);
  assert.deepEqual(observation.value.tasks.find(task => task.id === live.id), live);
  for (const historical of [completed, expired]) {
    const header = observation.value.tasks.find(task => task.id === historical.id);
    assert.ok(header, 'Historical same-actor coverage stays visible.');
    assert.equal(header.state, historical.state);
    assert.deepEqual(header.assignment, historical.assignment);
    assert.equal(Object.hasOwn(header, 'comments'), false);
    assert.equal(Object.hasOwn(header, 'runHistory'), false);
  }
  const recommendation = recommendRoleTask(observation.value.tasks,
    [{ id: 'continuation-role', criticality: 'high' }], {
      now: Date.parse(observation.value.observedAt), actor: ACTOR,
      candidates: observation.value.candidates,
    });
  assert.equal(recommendation.action, 'continue');
  assert.deepEqual(recommendation.task, live,
    'The case-insensitive own continuation includes acceptance, current run, history and extensions.');
  assert.equal(target.client.call('snapshot').ledger.seq, 3);
  assert.equal(target.client.call('events').events.length, 3);
  assert.equal(target.client.call('export').receipts.length, 3,
    'The read and recommendation introduce no mutation or extra receipt.');
});

function importedHolderTasks(t, patches) {
  const source = fixture(t);
  const tasks = patches.map(([id, patch]) => commitTask(source.client, id, patch).task);
  const data = source.client.call('export'), target = fixture(t);
  assert.deepEqual(target.client.call('import', { data }), { projectId: PROJECT, imported: true });
  for (const task of tasks) {
    assert.deepEqual(target.client.call('getTask', { taskId: task.id }).task, task);
  }
  return { ...target, tasks, imported: target.client.call('export') };
}

const holderContext = (task, actor = ACTOR, extra = {}) => ({
  actor, requestId: randomUUID(), expectedRevision: task.revision,
  assignmentId: task.assignment?.id ?? null, assignmentGeneration: task.assignmentGeneration,
  ...extra,
});

for (const [operation, input, wrongActorCode] of [
  ['claim', { continueExisting: true }, 'ALREADY_ASSIGNED'],
  ['renew', { progress: 'Retained work is continuing.', evidence: 'fixture://holder/progress' }, 'STALE_ASSIGNMENT'],
  ['release', { reason: 'Hand back the retained work.', nextAction: 'Reconcile the same existing run.' }, 'NOT_AUTHORIZED'],
]) {
  test('SQLite imported uppercase holder can ' + operation + ' without rewriting history or bypassing fences', t => {
    const upperActor = { ...ACTOR, sessionUuid: ACTOR.sessionUuid.toUpperCase() };
    const f = importedHolderTasks(t, [['imported-own-task', {
      ...selectedDetails(), role: 'holder-role', state: 'waiting', resource: 'holder-resource',
      acceptance: { criterion: { type: 'manual', description: 'Preserve imported responsibility.' },
        requiresAuthorAcceptance: false },
      assignmentGeneration: 1,
      assignment: { id: 'imported-own-assignment', generation: 1, renewalNumber: 0, holder: upperActor,
        claimedAt: new Date(NOW - 5000).toISOString(), expiresAt: new Date(NOW + 60000).toISOString() },
      run: { runId: 'retained-holder-run', state: 'running', resourceId: 'holder-resource',
        receiptRef: 'fixture://holder/run', assignmentId: 'imported-own-assignment',
        initiatingSessionId: upperActor.sessionUuid },
    }]]);
    const task = f.tasks[0], method = operation + 'Task';
    const actionContext = (observed, actor = ACTOR, extra = {}) => holderContext(observed, actor, {
      ...(operation === 'renew' ? { expectedRenewalNumber: observed.assignment.renewalNumber } : {}), ...extra,
    });
    let now = NOW, reassignChecks = 0, replayOnly = false;
    const store = openStore({ ...f.options, adapter: 'sqlite', now: () => now, leaseMs: 120000,
      authorize({ action }) {
        if (replayOnly) assert.fail('Exact replay must not consult current authority.');
        if (action === 'reassign') { reassignChecks++; return false; }
        return undefined;
      } });
    try {
      const refuse = (request, expectedCode) => {
        const before = f.client.call('export');
        assert.throws(() => store[method](task.id, input, request), code(expectedCode));
        assert.deepEqual(f.client.call('export'), before, 'Refusal changes no task, resource, event or receipt.');
        assert.equal(store.getRequest(request.requestId), null);
      };
      refuse(actionContext(task, OLD_ACTOR), wrongActorCode);
      refuse(actionContext(task, ACTOR, { assignmentGeneration: 2 }), 'STALE_ASSIGNMENT');
      if (operation === 'release') {
        now = Date.parse(task.assignment.expiresAt);
        refuse(actionContext(task), 'NOT_AUTHORIZED');
        now = NOW;
      }

      const request = actionContext(task), checksBefore = reassignChecks;
      // Bind expected identity to the original observation, before any mutation.
      const originalIntent = { projectId: PROJECT, operation, targetId: task.id, actor: request.actor,
        expectedRevision: request.expectedRevision, assignmentId: request.assignmentId,
        assignmentGeneration: request.assignmentGeneration,
        ...(operation === 'renew' ? { expectedRenewalNumber: request.expectedRenewalNumber } : {}), input };
      const expectedDigest = createHash('sha256').update(canonicalJSON(originalIntent)).digest('hex');
      const result = store[method](task.id, input, request);
      const current = committedTask(store, result);
      assert.equal(result.operation, operation);
      assert.equal(reassignChecks, checksBefore, 'A live holder does not need a coordinator reassign grant.');
      const expected = { ...task, revision: task.revision + (operation === 'renew' ? 0 : 1), updatedAt: new Date(NOW).toISOString() };
      if (operation === 'renew') {
        expected.assignment = { ...task.assignment,
          expiresAt: new Date(NOW + 120000).toISOString(), renewedAt: new Date(NOW).toISOString(),
          renewalNumber: task.assignment.renewalNumber + 1, progress: input.progress, evidence: input.evidence,
          ...(Object.hasOwn(current.assignment, 'progressRef') ? { progressRef: { requestId: request.requestId } } : {}) };
        assert.equal(result.eventSeq, null);
        assert.equal(result.result.renewalNumber, expected.assignment.renewalNumber);
        assert.equal(result.result.expiresAt, expected.assignment.expiresAt);
      } else if (operation === 'release') {
        expected.assignment = null;
        expected.assignmentGeneration = 2;
        expected.nextAction = input.nextAction;
        expected.nextUpdate = null;
      }
      assert.deepEqual(current, expected,
        'Only this action changes the lease or fence; original holder bytes, run and history are retained.');
      const receipt = store.getRequest(request.requestId);
      assert.deepEqual(receipt.result, result);
      assert.equal(receipt.digest, expectedDigest);
      assert.equal(result.actorId, ACTOR.sessionUuid);
      assert.deepEqual(result.target, { kind: 'task', id: task.id });
      assert.equal(result.result.assignmentGeneration, current.assignmentGeneration);
      const event = store.events({ taskId: task.id }).items.at(-1);
      if (operation === 'claim') assert.equal(event.details.continued, true);
      if (operation === 'release') {
        assert.equal(event.details.releaseAuthority, 'holder');
        assert.deepEqual(event.details.previousAssignment, task.assignment);
        const custody = f.client.call('export').resources.find(row => row.resourceId === task.resource).record;
        assert.equal(custody.taskId, task.id);
        assert.equal(custody.assignmentId, null);
        assert.equal(custody.runId, task.run.runId);
        assert.equal(custody.runState, task.run.state);
      } else {
        now = Date.parse(current.assignment.expiresAt);
        refuse(actionContext(current), 'ASSIGNMENT_EXPIRED');
      }

      now = NOW + 240000;
      replayOnly = true;
      const beforeReplay = f.client.call('export');
      assert.deepEqual(store[method](task.id, input, request), result);
      assert.throws(() => store[method](task.id, input,
        { ...request, assignmentGeneration: 2 }), code('REQUEST_ID_CONFLICT'));
      assert.deepEqual(f.client.call('export'), beforeReplay);
      assert.deepEqual(store.getRequest(request.requestId), receipt);
      assert.equal(beforeReplay.events.length, f.imported.events.length + (operation === 'renew' ? 0 : 1));
      assert.deepEqual(beforeReplay.events.slice(0, f.imported.events.length), f.imported.events);
      for (const original of f.imported.receipts) {
        assert.deepEqual(beforeReplay.receipts.find(row => row.requestId === original.requestId), original);
      }
    } finally { store.close(); }
  });
}

for (const durable of [false, true]) {
  test('SQLite imported uppercase holder shares one ' + (durable ? 'durable' : 'legacy') + ' role seat during edit', t => {
    const upperActor = { ...ACTOR, sessionUuid: ACTOR.sessionUuid.toUpperCase() };
    const assignment = (id, holder) => ({ id, generation: 1, renewalNumber: 0, holder,
      claimedAt: new Date(NOW - 5000).toISOString(), expiresAt: new Date(NOW + 60000).toISOString() });
    const f = importedHolderTasks(t, [
      ['moving-own-task', { state: 'in_progress', role: durable ? 'one-seat' : 'source-role',
        assignmentGeneration: 1, assignment: assignment('moving-own-assignment', upperActor), ...history(1) }],
      ['existing-own-task', { state: 'in_progress', role: 'one-seat',
        assignmentGeneration: 1, assignment: assignment('existing-own-assignment', ACTOR) }],
      ['foreign-task', { state: 'in_progress', role: 'foreign-seat',
        assignmentGeneration: 1, assignment: assignment('foreign-assignment', OLD_ACTOR) }],
      ['held-chief', { state: 'in_progress', role: 'Chief',
        assignmentGeneration: 1, assignment: assignment('chief-assignment', ACTOR) }],
    ]);
    const roles = ['Chief', 'source-role', 'one-seat', 'foreign-seat'].map(id => ({ id, capacity: 1 }));
    const store = openStore({ ...f.options, adapter: 'sqlite', now: () => NOW,
      rolePolicies: Object.fromEntries(roles.map(role => [role.id, { capacity: role.capacity }])),
      rolePolicyAuthority: { roleIds: ['Chief'] }, authorize: () => true });
    try {
      if (durable) {
        store.updateRolePolicy({ upsert: roles },
          { actor: ACTOR, requestId: randomUUID(), expectedPolicyRevision: null });
        assert.equal(store.getRolePolicy().header.revision, 1);
      } else assert.equal(store.getRolePolicy().header, null);
      const task = f.tasks[0], before = f.client.call('export');
      const refused = holderContext(task);
      assert.throws(() => store.editTask(task.id, { role: 'foreign-seat' }, refused), code('ROLE_BUSY'));
      assert.deepEqual(f.client.call('export'), before, 'Another actual holder still consumes a separate seat.');
      assert.equal(store.getRequest(refused.requestId), null);

      const input = durable ? { resource: 'same-holder-resource' } : { role: 'one-seat' };
      const request = holderContext(task);
      const result = store.editTask(task.id, input, request);
      const current = committedTask(store, result);
      assert.deepEqual(current, { ...task, ...input,
        revision: task.revision + 1, updatedAt: new Date(NOW).toISOString() });
      assert.deepEqual(current.assignment, task.assignment);
      assert.equal(current.assignment.holder.sessionUuid, upperActor.sessionUuid);
      for (const other of f.tasks.slice(1)) assert.deepEqual(store.getTask(other.id), other);
      const receipt = store.getRequest(request.requestId), after = f.client.call('export');
      assert.deepEqual(receipt.result, result);
      assert.equal(after.events.length, before.events.length + 1);
      assert.deepEqual(after.events.slice(0, before.events.length), before.events);
      for (const original of before.receipts) {
        assert.deepEqual(after.receipts.find(row => row.requestId === original.requestId), original);
      }
      assert.deepEqual(store.editTask(task.id, input, request), result);
      assert.deepEqual(f.client.call('export'), after);
      assert.deepEqual(store.getRequest(request.requestId), receipt);
    } finally { store.close(); }
  });
}

test('SQLite selected mutation dependency checks leave detached history unread', t => {
  const f = fixture(t);
  const dependency = commitTask(f.client, 'dependency-with-history', {
    state: 'completed', ...history(12),
  }).task;
  const store = openStore({ ...f.options, adapter: 'sqlite', now: () => NOW });
  try {
    const requestId = randomUUID();
    const observed = observeRead(() => store.createTask({
      id: 'dependent-new-task', title: 'Use completed dependency',
      acceptance: 'Keep history out of the dependency state lookup.',
      dependencies: [dependency.id],
    }, { actor: ACTOR, requestId }));
    const created = committedTask(store, observed.value);
    assert.deepEqual(created.dependencies, [dependency.id]);
    assert.deepEqual(f.client.call('getRequest', { requestId }).receipt.result, observed.value);
    assert.equal(f.client.call('events').events.length, 2);
    t.diagnostic(JSON.stringify({
      returnedDependencyHistory: observed.trace.returnedUnselectedBody,
      parsedDependencyHistory: observed.trace.parsedUnselectedBody,
      sqliteTextBytes: observed.trace.rowTextBytes,
    }));
    assert.equal(observed.trace.returnedUnselectedBody, false,
      'A metadata-only dependency check must not fetch detached comment/run bodies.');
    assert.equal(observed.trace.parsedUnselectedBody, false,
      'A metadata-only dependency check must not parse detached history.');
  } finally { store.close(); }
});

test('SQLite selected duplicate-ID refusal leaves detached history unread and no new receipt', t => {
  const f = fixture(t);
  const existing = commitTask(f.client, 'existing-with-history', history(12)).task;
  const store = openStore({ ...f.options, adapter: 'sqlite', now: () => NOW });
  try {
    const requestId = randomUUID(), before = f.client.call('events').events;
    const observed = observeRead(() => assert.throws(() => store.createTask({
      id: existing.id, title: 'Duplicate task', acceptance: 'Refuse duplicate ID.',
    }, { actor: ACTOR, requestId }), code('TASK_EXISTS')));
    assert.equal(f.client.call('getRequest', { requestId }).receipt, null);
    assert.deepEqual(f.client.call('events').events, before);
    t.diagnostic(JSON.stringify({
      returnedExistingHistory: observed.trace.returnedUnselectedBody,
      parsedExistingHistory: observed.trace.parsedUnselectedBody,
    }));
    assert.equal(observed.trace.returnedUnselectedBody, false,
      'Duplicate-ID detection requires existence metadata, not a complete historical card.');
    assert.equal(observed.trace.parsedUnselectedBody, false);
  } finally { store.close(); }
});

test('SQLite selected dependency metadata hydrates complete history on later detail demand in the same view', t => {
  const f = fixture(t);
  const dependency = commitTask(f.client, 'dependency-for-launch', {
    state: 'completed', ...history(12),
  }).task;
  const task = commitTask(f.client, 'reserved-task', {
    state: 'in_progress', dependencies: [dependency.id], resource: 'dependency-resource',
    assignmentGeneration: 1,
    assignment: { id: 'dependency-fixture-assignment', generation: 1, renewalNumber: 0, holder: ACTOR,
      claimedAt: new Date(NOW - 1000).toISOString(),
      renewedAt: new Date(NOW - 1000).toISOString(),
      expiresAt: new Date(NOW + 60000).toISOString(), preparation: true },
  }).task;
  let activeTrace, verificationCalls = 0;
  const store = openStore({ ...f.options, adapter: 'sqlite', now: () => NOW,
    authorize: ({ action }) => action === 'launch',
    verifyLaunch() {
      verificationCalls++;
      t.diagnostic(JSON.stringify({ historyBeforeExplicitDetail: activeTrace.returnedUnselectedBody }));
      assert.equal(activeTrace.returnedUnselectedBody, false,
        'The dependency was checked as metadata before this explicit detail demand.');
      assert.equal(activeTrace.parsedUnselectedBody, false);
      assert.deepEqual(store.getTask(dependency.id), dependency,
        'A metadata cache entry must not masquerade as an already hydrated full card.');
      assert.equal(activeTrace.returnedUnselectedBody, true);
      assert.equal(activeTrace.parsedUnselectedBody, true);
      return true;
    },
  });
  try {
    const requestId = randomUUID();
    const reservation = {
      projectId: PROJECT, taskId: task.id, taskRevision: task.revision,
      assignmentId: task.assignment.id, initiatingSessionId: ACTOR.sessionUuid,
      resourceId: task.resource, state: 'reserved', runId: 'fixture-reserved-run',
      attemptId: 'fixture-attempt', commandRef: 'fixture://command',
      commandDigest: createHash('sha256').update('fixture-command').digest('hex'), shiftVersion: 'fixture-version',
      receiptRef: 'fixture://reservation',
    };
    const observed = observeRead(trace => {
      activeTrace = trace;
      return store.authorizeLaunchTask(task.id, { reservation }, {
        actor: ACTOR, requestId, expectedRevision: task.revision,
        assignmentId: task.assignment.id, assignmentGeneration: task.assignmentGeneration,
      });
    });
    assert.equal(verificationCalls, 1);
    const launched = committedTask(store, observed.value);
    assert.equal(launched.run.runId, reservation.runId);
    assert.equal(launched.state, 'waiting');
    assert.deepEqual(f.client.call('getRequest', { requestId }).receipt.result, observed.value);
    assert.deepEqual(store.getTask(dependency.id), dependency);
  } finally { store.close(); }
});
