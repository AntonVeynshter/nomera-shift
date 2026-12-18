import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openStore } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';


// Use only after a fresh fixture mutation. Replays retain their original short
// receipt; this separate read is never an original request or historical DTO.
function freshTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.id, receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

const context = (actor, task) => ({
  requestId: randomUUID(), actor,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});

test('peer resource updates do not attach an owner terminal run to its newly assigned resource', t => {
  const directory = mkdtempSync(join(tmpdir(), 'shift-resource-owner-'));
  const handles = [];
  t.after(() => {
    const errors = [];
    for (const handle of handles.reverse()) {
      try { handle.close(); } catch (error) { errors.push(error); }
    }
    try { rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Resource-owner fixture cleanup failed.');
  });
  const settings = { adapter: 'sqlite', dbPath: join(directory, 'coordination.sqlite'),
    projectId: 'resource-owner-fixture', leaseMs: 10000, now: () => 2000000000000 };
  const store = openStore({ ...settings, initialize: true,
    authorize: ({ action }) => action === 'edit' ? true : undefined,
    verifyInspection: () => true,
  });
  handles.push(store);
  assert.equal(readFileSync(settings.dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const owner = { sessionUuid: randomUUID(), name: 'Resource owner' };
  const peer = { sessionUuid: randomUUID(), name: 'Unassigned peer author' };
  const originalResource = 'fixture:original-resource', newResource = 'fixture:new-resource';
  let task = freshTask(store, store.createTask({
    title: 'Retain the original completed operation', acceptance: 'Keep operation and resource facts distinct.',
    resource: originalResource,
  }, context(owner)));
  task = freshTask(store, store.claimTask(task.id, {}, context(owner, task)));
  task = freshTask(store, store.commentTask(task.id, { text: 'Preserve this earlier task history.' }, context(owner, task)));
  // Trusted Store-domain observation only: the fixture does not start a process.
  const run = { runId: 'retained-run-' + randomUUID(), resourceId: originalResource,
    receiptRef: 'fixture:retained-run', assignmentId: task.assignment.id,
    initiatingSessionId: owner.sessionUuid };
  task = freshTask(store, store.waitTask(task.id, {
    run, nextAction: 'Inspect the existing fixture operation.', release: false,
  }, context(owner, task)));
  task = freshTask(store, store.resumeTask(task.id, {
    inspection: { ...run, state: 'completed', observedAt: new Date(settings.now()).toISOString() },
  }, context(owner, task)));
  const completed = task;
  task = freshTask(store, store.editTask(task.id, { resource: newResource }, context(owner, task)));
  assert.equal(task.resource, newResource);
  assert.equal(task.run.state, 'completed');
  assert.equal(task.run.resourceId, originalResource);
  assert.deepEqual(task.run, completed.run, 'Retargeting must not rewrite the original operation.');
  assert.deepEqual(task.runHistory, completed.runHistory);
  assert.deepEqual(task.assignment, completed.assignment, 'The same live assignment owns the new resource.');

  const reader = createSqliteClient({ dbPath: settings.dbPath, projectId: settings.projectId,
    readOnly: true, now: settings.now });
  handles.push(reader);
  const exported = () => {
    const value = reader.call('export');
    assert.equal(value.format, 'shift.sqlite-export.v5');
    return value;
  };
  const ownerHistory = value => {
    const events = value.events.filter(event => event.taskId === task.id);
    const requestIds = new Set(events.map(event => event.details.requestId));
    return {
      task: value.tasks.find(entry => entry.task.id === task.id), events,
      requestEvents: value.requestEvents.filter(entry => requestIds.has(entry.requestId)),
      receipts: value.receipts.filter(receipt => receipt.target.kind === 'task' && receipt.target.id === task.id),
    };
  };
  const expectedResource = {
    resourceId: newResource, taskId: task.id, assignmentId: task.assignment.id,
    expiresAt: task.assignment.expiresAt, runId: null, runState: null,
  };
  const beforePeer = exported();
  const expectedHistory = ownerHistory(beforePeer);
  assert.ok(expectedHistory.events.length > 0 && expectedHistory.receipts.length > 0);
  assert.equal(expectedHistory.requestEvents.length, expectedHistory.events.length);
  for (const receipt of expectedHistory.receipts) {
    assert.equal(expectedHistory.requestEvents.find(entry => entry.requestId === receipt.requestId).digest, receipt.digest);
    assert.equal(Object.hasOwn(receipt, 'task'), false);
  }
  assert.deepEqual(beforePeer.resources.find(entry => entry.resourceId === newResource).record, expectedResource,
    'The retargeting mutation itself must preserve the old run binding.');
  const oldResourceRecord = beforePeer.resources.find(entry => entry.resourceId === originalResource);
  assert.equal(oldResourceRecord.record.taskId, null);

  let other = freshTask(store, store.createTask({
    title: 'Unassigned peer on the already owned resource', acceptance: 'Do not acquire another task operation.',
    resource: newResource,
  }, context(peer)));
  assert.equal(other.assignment, null);
  const afterCreate = exported();
  assert.deepEqual(afterCreate.resources.find(entry => entry.resourceId === newResource).record, expectedResource,
    'Peer creation must keep the actual owner without attaching its prior-resource run.');
  assert.deepEqual(ownerHistory(afterCreate), expectedHistory);
  assert.deepEqual(afterCreate.resources.find(entry => entry.resourceId === originalResource), oldResourceRecord);

  other = freshTask(store, store.commentTask(other.id, { text: 'A peer note changes no resource ownership.' },
    context(peer, other)));
  assert.equal(other.assignment, null);
  const afterComment = exported();
  assert.deepEqual(afterComment.resources.find(entry => entry.resourceId === newResource).record, expectedResource,
    'An unassigned peer comment must not rebind the owner terminal run.');
  assert.deepEqual(ownerHistory(afterComment), expectedHistory,
    'Peer mutations must preserve the owner full task, events and original receipts.');
  assert.deepEqual(afterComment.resources.find(entry => entry.resourceId === originalResource), oldResourceRecord);
});


// The lease owner and the task being bound are different rows. A change of
// resource occupancy cannot rely on a change of the binding task's revision.
for (const winner of ['renew', 'bind_resource']) {
  test('expiry at a contested resource: ' + winner + ' commits first', t => {
    const root = mkdtempSync(join(tmpdir(), 'shift-bind-renew-'));
    let peer, reader;
    t.after(() => {
      try { reader?.close(); }
      finally {
        try { peer?.close(); }
        finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
      }
    });
    let now = 2_000_000_000_000;
    const settings = { adapter: 'sqlite', projectId: 'contested-resource',
      dbPath: join(root, 'store.sqlite'), now: () => now, leaseMs: 10_000 };
    peer = openStore({ ...settings, initialize: true });
    const holder = { sessionUuid: randomUUID(), name: 'Lease holder' };
    const other = { sessionUuid: randomUUID(), name: 'Binding holder' };
    const resource = 'fixture:render';
    const create = (id, actor, data) => freshTask(peer, peer.createTask({
      id, title: id, acceptance: 'Preserve one live resource owner.', ...data,
    }, context(actor)));
    const claim = (task, actor) => freshTask(peer, peer.claimTask(task.id, {}, context(actor, task)));
    const old = claim(create('working', holder, { resource }), holder);
    const expiry = Date.parse(old.assignment.expiresAt);
    now += 5000;
    const unbound = claim(create('queued', other, {}), other);
    const probe = create('competitor', holder, { resource });
    const events = peer.events().items;
    const renew = { ...context(holder, old), expectedRenewalNumber: old.assignment.renewalNumber };
    const bind = context(other, unbound);
    const checkpoint = { progress: 'Saved.', evidence: 'fixture:proof' };
    const invoke = (store, operation) => operation === 'renew'
      ? store.renewTask(old.id, checkpoint, renew, { outcomeContext: { priorDispatch: 'none' } })
      : store.bindResource(unbound.id, { resource }, bind);
    const renewing = winner === 'renew', loser = renewing ? 'bind_resource' : 'renew';
    const lost = renewing ? bind : renew;
    let committed, observed = 0;
    reader = openStore({ ...settings, authorize({ action, task }) {
      if (action !== loser) return;
      assert.equal(++observed, 1);
      assert.deepEqual(task, renewing ? unbound : old);
      assert.equal(now, expiry - 1);
      if (!renewing) now = expiry;
      committed = invoke(peer, winner);
      now = expiry;
    } });
    now = expiry - 1;
    const refusal = renewing ? 'RESOURCE_BUSY' : 'ASSIGNMENT_EXPIRED';
    assert.throws(() => invoke(reader, loser), error => {
      t.diagnostic(loser + ' at expiry: ' + error.code);
      assert.notEqual(error.details?.indeterminate, true);
      return error.code === refusal || error.code === 'STORE_BUSY';
    });
    assert.equal(observed, 1);
    assert.equal(committed.operation, winner);
    assert.equal(committed.requestId, renewing ? renew.requestId : bind.requestId);
    assert.deepEqual(reader.getRequest(committed.requestId).result, committed);
    assert.throws(() => invoke(peer, loser), { code: refusal });
    assert.equal(reader.getRequest(lost.requestId), null);
    const a = reader.getTask(old.id), b = reader.getTask(unbound.id);
    const current = reader.events().items;
    assert.deepEqual(b.assignment, unbound.assignment);
    if (renewing) {
      assert.equal(a.revision, old.revision);
      assert.equal(a.assignment.renewalNumber, 1);
      assert.equal(Date.parse(a.assignment.expiresAt), expiry - 1 + settings.leaseMs);
      assert.equal(a.assignment.evidence, checkpoint.evidence);
      assert.equal(committed.eventSeq, null);
      assert.deepEqual(b, unbound);
      assert.deepEqual(current, events);
    } else {
      assert.deepEqual(a, old);
      assert.equal(b.revision, unbound.revision + 1);
      assert.equal(b.resource, resource);
      assert.equal(current.length, events.length + 1);
      assert.equal(current.at(-1).action, 'bind_resource');
      assert.equal(current.at(-1).seq, committed.eventSeq);
    }
    const owners = [a, b].filter(task => task.resource === resource && Date.parse(task.assignment.expiresAt) > now);
    assert.deepEqual(owners.map(task => task.id), [renewing ? a.id : b.id]);
    assert.throws(() => claim(probe, holder), { code: 'RESOURCE_BUSY' });
    now++;
    assert.deepEqual(invoke(peer, winner), committed);
    assert.deepEqual(reader.getTask(a.id), a);
    assert.deepEqual(reader.getTask(b.id), b);
    assert.deepEqual(reader.events().items, current);
  });
}
