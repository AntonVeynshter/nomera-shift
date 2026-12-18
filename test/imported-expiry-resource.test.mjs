// Owner controls for the adjacent resource-custody and coordinator boundary.
// Synthetic portable history only; Granit's independent oracles stay unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openStore, StoreError } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { importStore } from '../src/sqlite-import.mjs';

const NOW = 2_000_000_000_000;
const context = (actor, task) => ({ requestId: randomUUID(), actor,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}) });
function committedTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

for (const expiry of ['missing', 'invalid']) {
  test('imported ' + expiry + ' expiry preserves a resource until an explicit coordinator release', t => {
    const directory = mkdtempSync(join(tmpdir(), 'm03-unknown-resource-'));
    const projectId = 'm03-unknown-resource', resource = 'fixture:retained-resource';
    const sourcePath = join(directory, 'source.sqlite'), dbPath = join(directory, 'received.sqlite');
    const holder = { sessionUuid: randomUUID(), name: 'Historical holder' };
    const peer = { sessionUuid: randomUUID(), name: 'Other claimant' };
    const coordinator = { sessionUuid: randomUUID(), name: 'Explicit fixture coordinator' };
    const handles = new Set();
    t.after(() => {
      const errors = [];
      for (const handle of handles) { try { handle.close(); } catch (error) { errors.push(error); } }
      try { rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
      catch (error) { errors.push(error); }
      if (errors.length) throw new AggregateError(errors, 'Unknown-resource fixture cleanup failed.');
    });
    const options = { projectId, leaseMs: 10_000, now: () => NOW + 1,
      authorize: ({ action, actor }) => action === 'reassign'
        ? actor.sessionUuid === coordinator.sessionUuid : true };
    const source = openStore({ ...options, dbPath: sourcePath, initialize: true });
    handles.add(source);
    const created = committedTask(source, source.createTask({ id: 'retained-owner', title: 'Retained resource owner',
      resource, acceptance: 'Unknown expiry is not proof that a named resource is free.' },
    context(holder)));
    const owned = committedTask(source, source.claimTask(created.id, {}, context(holder, created)));
    const peerTask = committedTask(source, source.createTask({ id: 'resource-peer', title: 'Peer resource request',
      resource, acceptance: 'Acquire only after an explicit authorized release.' }, context(peer)));
    source.close(); handles.delete(source);
    const exporter = createSqliteClient({ dbPath: sourcePath, projectId });
    let document;
    try { document = exporter.call('export'); } finally { exporter.close(); }
    const receiptsBefore = structuredClone(document.receipts);
    assert.equal(receiptsBefore.length, 3);
    for (const { task: card } of document.tasks) {
      if (card.assignment?.id !== owned.assignment.id) continue;
      if (expiry === 'missing') delete card.assignment.expiresAt;
      else card.assignment.expiresAt = 'not-a-date';
    }
    for (const entry of document.resources) {
      if (entry.record.assignmentId !== owned.assignment.id) continue;
      if (expiry === 'missing') delete entry.record.expiresAt;
      else entry.record.expiresAt = 'not-a-date';
    }
    assert.deepEqual(document.receipts, receiptsBefore);
    assert.deepEqual(importStore({ dbPath, projectId, data: document }), { projectId, imported: true });
    const store = openStore({ ...options, dbPath });
    handles.add(store);
    for (const receipt of receiptsBefore) assert.deepEqual(store.getRequest(receipt.requestId).result, receipt);
    const snapshot = () => {
      const reader = createSqliteClient({ dbPath, projectId, readOnly: true });
      try { return reader.call('export'); } finally { reader.close(); }
    };
    const retained = store.getTask(owned.id), candidate = store.getTask(peerTask.id);
    const before = snapshot();
    const claim = context(peer, candidate);
    assert.throws(() => store.claimTask(candidate.id, {}, claim),
      error => error instanceof StoreError && error.code === 'RESOURCE_BUSY');
    assert.equal(store.getRequest(claim.requestId), null);
    assert.deepEqual(snapshot(), before, 'Refused peer claim changes no task, resource, event or receipt.');
    const transfer = context(holder, retained);
    assert.throws(() => store.transferTask(retained.id, { to: peer, reason: 'Incomplete holder handover.' }, transfer),
      error => error instanceof StoreError && error.code === 'ASSIGNMENT_EXPIRY_UNKNOWN'
        && error.details?.indeterminate !== true);
    assert.equal(store.getRequest(transfer.requestId), null);
    assert.deepEqual(snapshot(), before, 'Unknown holder expiry cannot authorize a fresh transfer.');

    const releaseRequest = context(coordinator, retained);
    const released = store.releaseTask(retained.id,
      { reason: 'Explicit scoped coordinator recovery.', nextAction: 'Offer the released task.' }, releaseRequest);
    const afterRelease = committedTask(store, released);
    assert.equal(afterRelease.id, retained.id);
    assert.equal(afterRelease.assignment, null);
    assert.equal(afterRelease.assignmentGeneration, retained.assignmentGeneration + 1);
    assert.equal(afterRelease.revision, retained.revision + 1);
    assert.equal(afterRelease.run, null);
    const releaseEvent = store.events({ limit: 100 }).items.at(-1);
    assert.equal(releaseEvent.details.releaseAuthority, 'coordinator');
    assert.deepEqual(releaseEvent.details.previousAssignment, retained.assignment);
    assert.deepEqual(store.getRequest(releaseRequest.requestId).result, released);
    const claimed = store.claimTask(candidate.id, {}, context(peer, candidate));
    const acquired = committedTask(store, claimed);
    assert.equal(acquired.id, candidate.id);
    assert.equal(acquired.assignment.id, claimed.result.assignmentId);
    assert.equal(acquired.assignment.holder.sessionUuid, peer.sessionUuid);
    assert.equal(acquired.resource, resource);
    assert.deepEqual(store.getTask(retained.id), afterRelease);
  });
}
