import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadStoreWithCasReplanCounter } from './support/sqlite-cas-replan-counter.mjs';

const observer = await loadStoreWithCasReplanCounter(new URL('../src/store.mjs', import.meta.url).href);
const { openStore } = observer.storeModule;
const NOW = 2000000000000;
const actor = name => ({ sessionUuid: randomUUID(), name });
const context = (holder, task, requestId = randomUUID()) => ({
  requestId, actor: holder,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});

function fixture(t, name) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-commit-guards-' + name + '-'));
  const options = {
    dbPath: join(directory, 'coordination.sqlite'), projectId: 'commit-guards-' + name,
    adapter: 'sqlite', now: () => NOW, leaseMs: 60000,
    rolePolicies: { 'source-a': { capacity: 1 }, 'source-b': { capacity: 1 }, target: { capacity: 1 } },
  };
  const handles = [];
  t.after(() => {
    const failures = [];
    for (const handle of handles) {
      try { handle.close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Owned collection-guard handles did not close.');
    rmSync(directory, { recursive: true, force: true });
  });
  const open = extra => {
    const handle = openStore({ ...options, ...extra });
    handles.push(handle);
    return handle;
  };
  return { open };
}

const snapshot = (store, outcome) => {
  assert.equal(Object.hasOwn(outcome, 'task'), false);
  const task = store.getTask(outcome.target.id);
  assert.equal(task.revision, outcome.revision);
  return task;
};

function heldTask(store, id, role, holder) {
  const task = snapshot(store, store.createTask({
    id, title: 'Live held task ' + id, role, acceptance: 'Preserve the holder and guarded capacity.',
  }, context(holder)));
  return snapshot(store, store.claimTask(task.id, {}, context(holder, task)));
}

test('commit-time sequence preserves the empty-role phantom guard for two live held task edits', t => {
  const f = fixture(t, 'role-phantom');
  const peer = f.open({ initialize: true, authorize: ({ action }) => action === 'edit' ? true : undefined });
  const primaryHolder = actor('Primary role holder'), peerHolder = actor('Peer role holder');
  const primaryTask = heldTask(peer, 'primary', 'source-a', primaryHolder);
  const peerTask = heldTask(peer, 'peer', 'source-b', peerHolder);
  assert.equal(primaryTask.state, 'in_progress');
  assert.equal(peerTask.state, 'in_progress');
  assert.ok(Date.parse(primaryTask.assignment.expiresAt) > NOW);
  assert.ok(Date.parse(peerTask.assignment.expiresAt) > NOW);
  assert.notEqual(primaryHolder.sessionUuid, peerHolder.sessionUuid);
  assert.equal(primaryTask.role, 'source-a');
  assert.equal(peerTask.role, 'source-b');
  const beforeEvents = peer.events({ limit: 1000 }).items;
  const requestId = randomUUID(), peerRequestId = randomUUID();
  let hooks = 0, peerResult, committedPeer;
  const primary = f.open({
    authorize(observation) {
      hooks++;
      assert.equal(hooks, 1, 'The pure locked replan must reuse the one external answer.');
      assert.equal(observation.action, 'edit');
      assert.equal(observation.task.id, primaryTask.id);
      assert.deepEqual(observation.input, { role: 'target' });
      // Both tasks began in different roles. This real peer commit inserts a
      // live holder into the role that was empty in the primary planning view.
      peerResult = peer.editTask(peerTask.id, { role: 'target' },
        context(peerHolder, peerTask, peerRequestId));
      committedPeer = snapshot(peer, peerResult);
      return true;
    },
  });
  const beforeReplans = observer.readReplans();
  assert.throws(() => primary.editTask(primaryTask.id, { role: 'target' },
    context(primaryHolder, primaryTask, requestId)), { code: 'ROLE_BUSY' });
  assert.equal(observer.readReplans() - beforeReplans, 1,
    'The internal role predicate must force one actual replan before refusing the phantom.');
  assert.equal(hooks, 1);
  assert.deepEqual(primary.getTask(primaryTask.id), primaryTask, 'No rejected primary postimage is stored.');
  assert.equal(primary.getRequest(requestId), null);
  assert.deepEqual(primary.events({ taskId: primaryTask.id, limit: 1000 }).items,
    beforeEvents.filter(event => event.taskId === primaryTask.id));
  assert.equal(committedPeer.role, 'target');
  assert.deepEqual(committedPeer.assignment, peerTask.assignment);
  assert.deepEqual(peer.getTask(peerTask.id), committedPeer);
  assert.deepEqual(peer.getRequest(peerRequestId).result, peerResult);
  const afterEvents = peer.events({ limit: 1000 }).items;
  assert.equal(afterEvents.length, beforeEvents.length + 1);
  assert.deepEqual(afterEvents.slice(0, -1), beforeEvents);
  assert.equal(afterEvents.at(-1).details.requestId, peerRequestId);
  assert.ok(afterEvents.every(event => event.details.requestId !== requestId));
  const reopened = f.open();
  assert.deepEqual(reopened.getTask(primaryTask.id), primaryTask);
  assert.deepEqual(reopened.getTask(peerTask.id), committedPeer);
  assert.equal(reopened.getRequest(requestId), null);
});

test('commit-time sequence preserves a named-resource predicate when a peer fills its empty slot', t => {
  const f = fixture(t, 'resource-phantom');
  const peer = f.open({ initialize: true, authorize: ({ action }) => action === 'edit' ? true : undefined });
  const primaryHolder = actor('Primary resource holder'), peerHolder = actor('Peer resource holder');
  const primaryTask = heldTask(peer, 'primary', null, primaryHolder);
  const peerTask = heldTask(peer, 'peer', null, peerHolder);
  assert.equal(primaryTask.resource, null);
  assert.equal(peerTask.resource, null);
  const beforeEvents = peer.events({ limit: 1000 }).items;
  const requestId = randomUUID(), peerRequestId = randomUUID();
  let hooks = 0, peerResult, committedPeer;
  const primary = f.open({
    authorize(observation) {
      hooks++;
      assert.equal(hooks, 1);
      assert.equal(observation.action, 'edit');
      peerResult = peer.editTask(peerTask.id, { resource: 'shared-resource' },
        context(peerHolder, peerTask, peerRequestId));
      committedPeer = snapshot(peer, peerResult);
      return true;
    },
  });
  const beforeReplans = observer.readReplans();
  assert.throws(() => primary.editTask(primaryTask.id, { resource: 'shared-resource' },
    context(primaryHolder, primaryTask, requestId)), { code: 'RESOURCE_BUSY' });
  assert.equal(observer.readReplans() - beforeReplans, 1,
    'The resource revision must conflict even when unrelated ledger changes no longer do.');
  assert.equal(hooks, 1);
  assert.deepEqual(primary.getTask(primaryTask.id), primaryTask);
  assert.equal(primary.getRequest(requestId), null);
  assert.deepEqual(primary.events({ taskId: primaryTask.id, limit: 1000 }).items,
    beforeEvents.filter(event => event.taskId === primaryTask.id));
  assert.equal(committedPeer.resource, 'shared-resource');
  assert.deepEqual(committedPeer.assignment, peerTask.assignment);
  assert.deepEqual(peer.getTask(peerTask.id), committedPeer);
  assert.deepEqual(peer.getRequest(peerRequestId).result, peerResult);
  const afterEvents = peer.events({ limit: 1000 }).items;
  assert.equal(afterEvents.length, beforeEvents.length + 1);
  assert.deepEqual(afterEvents.slice(0, -1), beforeEvents);
  assert.equal(afterEvents.at(-1).details.requestId, peerRequestId);
  assert.ok(afterEvents.every(event => event.details.requestId !== requestId));
  const reopened = f.open();
  assert.deepEqual(reopened.getTask(primaryTask.id), primaryTask);
  assert.deepEqual(reopened.getTask(peerTask.id), committedPeer);
  assert.equal(reopened.getRequest(requestId), null);
});
