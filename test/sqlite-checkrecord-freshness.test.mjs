import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore, canonicalJSON } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';

const PROJECT = 'checkrecord-native-freshness';
const NOW = Date.UTC(2026, 11, 12, 20);
const ACTOR = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'Record owner' };
const PEER = { sessionUuid: '22222222-2222-4222-8222-222222222222', name: 'Record peer' };

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'shift-sever-checkrecord-')));
  const options = { dbPath: join(root, 'authority.sqlite'), projectId: PROJECT, now: () => NOW };
  const handles = [];
  let complete = false;
  const track = (value, kind) => { handles.push({ value, kind }); return value; };
  t.after(() => {
    const errors = [];
    let closed = 0;
    for (const handle of [...handles].reverse()) {
      if (handle.kind === 'raw') {
        try { if (handle.value.isTransaction === true) handle.value.exec('ROLLBACK'); }
        catch (error) { errors.push(error); }
      }
      try { handle.value.close(); closed++; } catch (error) { errors.push(error); }
    }
    if (complete && errors.length === 0 && closed === handles.length) {
      rmSync(root, { recursive: true, force: false });
      t.diagnostic('CHECKRECORD_FIXTURE_CLOSED ' + JSON.stringify({ root, closed, removed: true }));
    } else {
      t.diagnostic('RETAINED_CHECKRECORD_FIXTURE ' + JSON.stringify({
        root, closed, expected: handles.length, complete, closeErrors: errors.length,
      }));
    }
    if (errors.length) throw new AggregateError(errors, 'Record fixture close failed; evidence retained.');
  });
  const writer = track(openStore({ ...options, initialize: true }), 'store');
  const peer = track(openStore(options), 'store');
  const peerNative = track(createSqliteClient(options), 'client');
  const reader = track(createSqliteClient({ ...options, readOnly: true }), 'client');
  const raw = track(new DatabaseSync(options.dbPath, { allowExtension: false }), 'raw');
  assert.equal(raw.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(raw.prepare('PRAGMA synchronous').get().synchronous, 2);
  const create = (id, resource = null, store = writer, actor = ACTOR) => {
    const result = store.createTask({
      id, title: id, resource, acceptance: 'Keep native task and resource revision fences.',
    }, { actor, requestId: randomUUID() });
    assert.equal(result.target.id, id);
    return store.getTask(id);
  };
  return {
    root, writer, peer, reader, raw, create,
    peerCreate: (id, resource = null) => create(id, resource, peer, PEER),
    peerEdit(id, title) {
      const plan = editPlan(peerNative, id, title);
      if (plan.input.target.task.resource != null) retainResource(plan, plan.input.target.task.resource);
      commit(peerNative, plan);
      return peerNative.call('getTask', { taskId: id }).task;
    },
    client: () => track(createSqliteClient(options), 'client'),
    complete() { complete = true; },
  };
}

function domainState(f) {
  const { tasks, resources, ledger, rolePolicy, events, requestEvents, receipts } = f.reader.call('export');
  return {
    tasks, resources, ledger, rolePolicy, events, requestEvents, receipts,
    projection: f.raw.prepare('SELECT * FROM task_meta ORDER BY task_id').all(),
  };
}

const taskRow = (view, id) => {
  const row = view.tasks.find(value => value.task.id === id);
  assert.ok(row, 'Fixture task must exist: ' + id);
  return row;
};
const resourceRow = (view, id) => {
  const row = view.resources.find(value => value.resourceId === id);
  assert.ok(row, 'Fixture resource must exist: ' + id);
  return row;
};
const increment = value => (BigInt(value) + 1n).toString();

function editPlan(client, taskId, title) {
  const view = client.call('snapshot');
  const previous = taskRow(view, taskId);
  assert.equal(previous.task.assignment, null);
  const at = new Date(NOW).toISOString(), requestId = randomUUID();
  const actor = { ...ACTOR, role: null }, changes = { title };
  const task = { ...previous.task, title, revision: previous.task.revision + 1, updatedAt: at };
  const requestCanonical = canonicalJSON({
    projectId: PROJECT, operation: 'edit', targetId: task.id, actor,
    expectedRevision: previous.task.revision, assignmentId: null,
    assignmentGeneration: previous.task.assignmentGeneration, input: changes,
  });
  const eventSeq = view.ledger.seq + 1;
  return {
    view,
    input: {
      expectedLedger: view.ledger,
      expectedPolicyRevision: view.rolePolicy.header?.revision ?? null,
      target: { id: task.id, expectedNativeRevision: previous.nativeRevision, task },
      readGuards: [], resourceChanges: [],
      event: {
        seq: eventSeq, id: randomUUID(), projectId: PROJECT, taskId: task.id,
        action: 'edit', at, actor, beforeRevision: previous.task.revision, afterRevision: task.revision,
        details: { requestId, changedFields: ['title'], stateBefore: previous.task.state,
          stateAfter: task.state, assignmentBefore: null, assignmentAfter: null },
      },
      receipt: {
        requestId, digest: createHash('sha256').update(requestCanonical).digest('hex'),
        operation: 'edit', at, requestCanonical, result: { task, eventSeq, requestId },
      },
    },
  };
}

function retainResource(plan, id, expected) {
  const entry = resourceRow(plan.view, id);
  plan.input.resourceChanges.push({
    resourceId: id,
    expectedNativeRevision: expected === undefined ? entry.nativeRevision : expected,
    record: { ...entry.record },
  });
}

function commit(client, plan) {
  const result = client.call('commit', plan.input);
  assert.equal(result.replayed, false);
  assert.equal(result.result.requestId, plan.input.receipt.requestId);
  assert.equal(result.result.revision, plan.input.target.task.revision);
  return result;
}

function assertApplied(f, plan) {
  assert.deepEqual(f.reader.call('getTask', { taskId: plan.input.target.id }).task, plan.input.target.task);
  const after = f.reader.call('snapshot');
  assert.equal(after.ledger.seq, plan.input.event.seq);
  assert.equal(taskRow(after, plan.input.target.id).nativeRevision,
    increment(taskRow(plan.view, plan.input.target.id).nativeRevision));
  return after;
}

function assertCasWithoutEffect(f, client, plan, id) {
  const before = domainState(f);
  assert.deepEqual(before.ledger, plan.input.expectedLedger,
    'Use the fresh ledger so the refusal must be the particular record fence.');
  assert.throws(() => client.call('commit', plan.input),
    error => error?.code === 'CAS_CONFLICT' && error.details?.id === id);
  assert.deepEqual(domainState(f), before);
}

test('task revision checks see peer changes and creation after an absent read guard', t => {
  const f = fixture(t), native = f.client();
  const target = f.create('task-\u{10000}');
  commit(native, editPlan(native, target.id, 'prime existing task revision'));
  const old = taskRow(native.call('snapshot'), target.id);
  f.peerEdit(target.id, 'committed by peer');
  const stale = editPlan(native, target.id, 'must refuse the old target fence');
  assert.notEqual(stale.input.target.expectedNativeRevision, old.nativeRevision);
  stale.input.target.expectedNativeRevision = old.nativeRevision;
  assertCasWithoutEffect(f, native, stale, target.id);
  const fresh = editPlan(native, target.id, 'fresh target fence succeeds');
  commit(native, fresh);
  assertApplied(f, fresh);

  const absentId = 'previously-absent-task';
  const primeAbsence = editPlan(native, target.id, 'observe absent guard');
  assert.equal(primeAbsence.view.tasks.some(row => row.task.id === absentId), false);
  primeAbsence.input.readGuards.push({ id: absentId, nativeRevision: null });
  commit(native, primeAbsence);
  assert.equal(f.reader.call('getTask', { taskId: absentId }).task, null);
  f.peerCreate(absentId);
  const staleAbsence = editPlan(native, target.id, 'must see the peer-created guard');
  staleAbsence.input.readGuards.push({ id: absentId, nativeRevision: null });
  assertCasWithoutEffect(f, native, staleAbsence, absentId);
  const freshGuard = editPlan(native, target.id, 'fresh guard fence succeeds');
  freshGuard.input.readGuards.push({
    id: absentId, nativeRevision: taskRow(freshGuard.view, absentId).nativeRevision,
  });
  commit(native, freshGuard);
  assertApplied(f, freshGuard);
  f.complete();
});

test('resource revision checks see peer changes and a row created after rolled-back absence', t => {
  const f = fixture(t), native = f.client(), resourceId = 'resource-existing';
  const target = f.create('resource-target', resourceId);
  const prime = editPlan(native, target.id, 'prime existing resource revision');
  retainResource(prime, resourceId);
  commit(native, prime);
  const oldResource = resourceRow(native.call('snapshot'), resourceId);
  f.peerEdit(target.id, 'peer advances the resource fence');
  const stale = editPlan(native, target.id, 'must refuse the old resource fence');
  assert.notEqual(resourceRow(stale.view, resourceId).nativeRevision, oldResource.nativeRevision);
  retainResource(stale, resourceId, oldResource.nativeRevision);
  assertCasWithoutEffect(f, native, stale, resourceId);
  const fresh = editPlan(native, target.id, 'fresh resource fence succeeds');
  retainResource(fresh, resourceId);
  commit(native, fresh);
  assert.equal(resourceRow(assertApplied(f, fresh), resourceId).nativeRevision,
    increment(resourceRow(fresh.view, resourceId).nativeRevision));

  const absentId = 'previously-absent-resource';
  const before = domainState(f), rollback = new Error('rollback the first absence observation');
  assert.equal(before.resources.some(row => row.resourceId === absentId), false);
  assert.throws(() => native.transaction(() => {
    const absent = editPlan(native, target.id, 'tentative resource creation');
    absent.input.resourceChanges.push({
      resourceId: absentId, expectedNativeRevision: null,
      record: { resourceId: absentId, taskId: null, assignmentId: null,
        expiresAt: null, runId: null, runState: null },
    });
    commit(native, absent);
    assert.equal(resourceRow(native.call('snapshot'), absentId).nativeRevision, '1');
    throw rollback;
  }), error => error === rollback);
  assert.deepEqual(domainState(f), before);
  f.peerCreate('peer-resource-owner', absentId);
  const staleAbsence = editPlan(native, target.id, 'must see the peer-created resource');
  retainResource(staleAbsence, absentId, null);
  assertCasWithoutEffect(f, native, staleAbsence, absentId);
  const freshResource = editPlan(native, target.id, 'fresh formerly-absent resource succeeds');
  retainResource(freshResource, absentId);
  commit(native, freshResource);
  assert.equal(resourceRow(assertApplied(f, freshResource), absentId).nativeRevision,
    increment(resourceRow(freshResource.view, absentId).nativeRevision));
  f.complete();
});

test('revision checks observe own writes, rollback and close followed by a fresh client', t => {
  const f = fixture(t), native = f.client(), resourceId = 'rollback-resource';
  const target = f.create('rollback-target', resourceId);
  const prime = editPlan(native, target.id, 'prime both record queries');
  retainResource(prime, resourceId);
  commit(native, prime);
  const before = domainState(f), rollback = new Error('preserve exact rollback primary');
  assert.throws(() => native.transaction(() => {
    const first = editPlan(native, target.id, 'first tentative revision');
    retainResource(first, resourceId);
    commit(native, first);
    const second = editPlan(native, target.id, 'second tentative revision');
    assert.equal(taskRow(second.view, target.id).nativeRevision,
      increment(taskRow(first.view, target.id).nativeRevision));
    assert.equal(resourceRow(second.view, resourceId).nativeRevision,
      increment(resourceRow(first.view, resourceId).nativeRevision));
    retainResource(second, resourceId);
    commit(native, second);
    throw rollback;
  }), error => error === rollback);
  assert.deepEqual(domainState(f), before);
  const afterRollback = editPlan(native, target.id, 'fresh read after rollback');
  retainResource(afterRollback, resourceId);
  commit(native, afterRollback);
  assertApplied(f, afterRollback);

  const closedAttempt = editPlan(native, target.id, 'closed client must not commit');
  retainResource(closedAttempt, resourceId);
  const beforeClose = domainState(f);
  native.close();
  assert.throws(() => native.call('commit', closedAttempt.input), error => error?.code === 'STORE_CLOSED');
  assert.deepEqual(domainState(f), beforeClose);
  f.peerEdit(target.id, 'peer changes after the old client closes');
  const replacement = f.client(), fresh = editPlan(replacement, target.id, 'new native connection is fresh');
  retainResource(fresh, resourceId);
  commit(replacement, fresh);
  assertApplied(f, fresh);
  f.complete();
});

test('resource query failure is reported and a restored table remains usable', t => {
  const f = fixture(t), native = f.client(), resourceId = 'schema-resource';
  const target = f.create('schema-target', resourceId);
  const prime = editPlan(native, target.id, 'prime the resource statement');
  retainResource(prime, resourceId);
  commit(native, prime);
  const plan = editPlan(native, target.id, 'same request after explicit schema restoration');
  retainResource(plan, resourceId);
  const before = domainState(f);
  let renamed = false, primary = null;
  try {
    f.raw.exec('ALTER TABLE resources RENAME TO checkrecord_resources_held');
    renamed = true;
    assert.throws(() => native.call('commit', plan.input), error => {
      assert.equal(error?.code, 'BACKEND_ERROR');
      assert.equal(Number.isInteger(error.details?.sqliteCode), true);
      assert.notEqual(error.details.sqliteCode, 0);
      t.diagnostic('CHECKRECORD_NATIVE_ERROR ' + JSON.stringify({
        code: error.code, sqliteCode: error.details.sqliteCode,
      }));
      return true;
    });
  } catch (error) {
    primary = error;
    throw error;
  } finally {
    if (renamed) {
      try { f.raw.exec('ALTER TABLE checkrecord_resources_held RENAME TO resources'); }
      catch (cleanupError) {
        t.diagnostic('RETAINED_CHECKRECORD_SCHEMA ' + JSON.stringify({ root: f.root, restoreFailed: true }));
        if (primary) throw new AggregateError([primary, cleanupError],
          'Schema restore failed after the original test failure; evidence retained.');
        throw cleanupError;
      }
    }
  }
  assert.deepEqual(domainState(f), before);
  commit(native, plan);
  const after = assertApplied(f, plan);
  assert.equal(resourceRow(after, resourceId).nativeRevision,
    increment(resourceRow(plan.view, resourceId).nativeRevision));
  f.complete();
});

test('eventless renewal keeps fresh target JSON after revision-only guards have been used', t => {
  const f = fixture(t), native = f.client(), resourceId = 'renew-resource';
  const target = f.create('renew-target', resourceId), guard = f.create('renew-read-guard');
  const prime = editPlan(native, target.id, 'prime revision-only task and resource checks');
  retainResource(prime, resourceId);
  prime.input.readGuards.push({ id: guard.id, nativeRevision: taskRow(prime.view, guard.id).nativeRevision });
  commit(native, prime);
  const beforeClaim = assertApplied(f, prime);

  const unassigned = f.writer.getTask(target.id);
  const claimed = f.writer.claimTask(target.id, {}, {
    actor: ACTOR, requestId: randomUUID(), expectedRevision: unassigned.revision,
    assignmentId: null, assignmentGeneration: unassigned.assignmentGeneration,
  });
  assert.equal(claimed.target.id, target.id);
  const claimedView = native.call('snapshot'), assigned = taskRow(claimedView, target.id).task;
  assert.equal(assigned.state, 'in_progress');
  assert.equal(assigned.assignment.renewalNumber, 0);
  assert.equal(assigned.assignment.holder.sessionUuid, ACTOR.sessionUuid);
  assert.equal(assigned.assignment.generation, assigned.assignmentGeneration);
  assert.equal(assigned.assignment.expiresAt, new Date(NOW + 3600000).toISOString());
  assert.ok(Date.parse(assigned.assignment.expiresAt) > NOW);

  const renewal = label => {
    const view = native.call('snapshot'), entry = taskRow(view, target.id), original = entry.task.assignment;
    const at = new Date(NOW).toISOString(), requestId = randomUUID();
    const actor = { ...ACTOR, role: null }, progress = 'renewal ' + label, evidence = 'native fence ' + label;
    const task = {
      ...entry.task, updatedAt: at,
      assignment: { ...original, renewalNumber: original.renewalNumber + 1,
        progress, evidence, progressRef: { requestId }, renewedAt: at,
        expiresAt: new Date(NOW + 3600000).toISOString() },
    };
    const requestCanonical = canonicalJSON({
      projectId: PROJECT, operation: 'renew', targetId: task.id, actor,
      expectedRevision: entry.task.revision, assignmentId: original.id,
      assignmentGeneration: original.generation, expectedRenewalNumber: original.renewalNumber,
      input: { progress, evidence },
    });
    const plan = {
      view,
      input: {
        expectedLedger: view.ledger, expectedPolicyRevision: view.rolePolicy.header?.revision ?? null,
        validUntilMs: Date.parse(original.expiresAt),
        target: { id: task.id, expectedNativeRevision: entry.nativeRevision, task },
        readGuards: [{ id: guard.id, nativeRevision: taskRow(view, guard.id).nativeRevision }],
        resourceChanges: [], event: null,
        receipt: {
          requestId, digest: createHash('sha256').update(requestCanonical).digest('hex'),
          operation: 'renew', at, requestCanonical, result: { requestId, eventSeq: null, task },
        },
      },
    };
    retainResource(plan, resourceId);
    return plan;
  };

  const staleTask = renewal('stale task');
  staleTask.input.target.expectedNativeRevision = taskRow(beforeClaim, target.id).nativeRevision;
  assert.notEqual(staleTask.input.target.expectedNativeRevision,
    taskRow(staleTask.view, target.id).nativeRevision);
  assertCasWithoutEffect(f, native, staleTask, target.id);
  const staleResource = renewal('stale resource');
  staleResource.input.resourceChanges[0].expectedNativeRevision =
    resourceRow(beforeClaim, resourceId).nativeRevision;
  assert.notEqual(staleResource.input.resourceChanges[0].expectedNativeRevision,
    resourceRow(staleResource.view, resourceId).nativeRevision);
  assertCasWithoutEffect(f, native, staleResource, resourceId);

  const winner = renewal('committed'), loser = renewal('same original renewal number');
  const loserOriginal = structuredClone({
    receipt: loser.input.receipt, task: loser.input.target.task, validUntilMs: loser.input.validUntilMs,
  });
  const before = domainState(f), committed = commit(native, winner), after = domainState(f);
  const oldTask = taskRow(before, target.id), newTask = taskRow(after, target.id);
  assert.deepEqual(newTask.task, winner.input.target.task);
  assert.equal(newTask.task.revision, oldTask.task.revision);
  assert.equal(newTask.nativeRevision, increment(oldTask.nativeRevision));
  assert.equal(after.ledger.seq, before.ledger.seq);
  assert.equal(after.ledger.nativeRevision, increment(before.ledger.nativeRevision));
  assert.equal(resourceRow(after, resourceId).nativeRevision,
    increment(resourceRow(before, resourceId).nativeRevision));
  assert.deepEqual(resourceRow(after, resourceId).record, winner.input.resourceChanges[0].record);
  assert.deepEqual(taskRow(after, guard.id), taskRow(before, guard.id));
  assert.deepEqual(after.events, before.events);
  assert.deepEqual(after.requestEvents, before.requestEvents);
  assert.equal(after.receipts.length, before.receipts.length + 1);
  assert.equal(committed.result.eventSeq, null);
  assert.equal(committed.result.result.renewalNumber, 1);
  const storedReceipt = after.receipts.find(value => value.requestId === winner.input.receipt.requestId);
  assert.ok(storedReceipt);
  assert.equal(storedReceipt.eventSeq, null);
  assert.equal(storedReceipt.result.renewalNumber, 1);
  assert.equal(newTask.task.assignment.id, oldTask.task.assignment.id);
  assert.equal(newTask.task.assignment.generation, oldTask.task.assignment.generation);
  assert.equal(newTask.task.assignment.renewalNumber, 1);
  assert.equal(newTask.task.assignment.progressRef.requestId, winner.input.receipt.requestId);

  // Refresh only physical fences. The separate request retains its original counter and body.
  const current = native.call('snapshot');
  loser.input.expectedLedger = current.ledger;
  loser.input.target.expectedNativeRevision = taskRow(current, target.id).nativeRevision;
  loser.input.resourceChanges[0].expectedNativeRevision = resourceRow(current, resourceId).nativeRevision;
  assert.deepEqual({
    receipt: loser.input.receipt, task: loser.input.target.task, validUntilMs: loser.input.validUntilMs,
  }, loserOriginal);
  assert.deepEqual(current.ledger, after.ledger);
  assert.throws(() => native.call('commit', loser.input), error =>
    error?.code === 'RENEWAL_CONFLICT' &&
    error.details?.expectedRenewalNumber === 0 && error.details?.actualRenewalNumber === 1);
  assert.deepEqual(domainState(f), after);
  f.complete();
});
