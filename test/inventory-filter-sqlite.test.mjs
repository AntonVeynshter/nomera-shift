import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, readTaskInventory } from '../src/store.mjs';

const context = (actor, task) => ({
  requestId: randomUUID(), actor,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});
const counts = (open, waiting) => ({
  open, in_progress: 0, waiting, blocked: 0, awaiting_author: 0, completed: 0, cancelled: 0,
});

function freshTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.id, receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'shift-inventory-filter-sqlite-'));
  const now = 2000000000000;
  const settings = { adapter: 'sqlite', dbPath: join(root, 'coordination.sqlite'),
    projectId: 'inventory-filter-sqlite', now: () => now, verifyInspection: () => true };
  let store;
  t.after(() => {
    try { store?.close(); }
    finally {
      rmSync(root, { recursive: true, force: true });
      assert.equal(existsSync(root), false);
    }
  });
  store = openStore({ ...settings, initialize: true });
  assert.equal(readFileSync(settings.dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const actor = { sessionUuid: randomUUID(), name: 'SQLite inventory fixture worker' };
  const create = (id, title, role, resource) => freshTask(store, store.createTask({
    id, title, role, resource, acceptance: 'Keep this finite inventory fixture unchanged.',
  }, context(actor)));
  const wait = task => {
    const held = freshTask(store, store.claimTask(task.id, {}, context(actor, task)));
    // Trusted Store domain observation only; no process is launched or claimed
    // to have run. Persistence and inventory reads use the real SQLite backend.
    const run = { runId: 'inventory-run-' + held.id, resourceId: held.resource,
      receiptRef: 'fixture:inventory-filter', assignmentId: held.assignment.id,
      initiatingSessionId: actor.sessionUuid };
    return freshTask(store, store.waitTask(held.id, {
      run, inspection: { ...run, state: 'running', observedAt: new Date(now).toISOString() },
      nextAction: 'Keep observing the same fixture operation.', release: false,
    }, context(actor, held)));
  };
  const a = wait(create('vt-filter-a', 'Inventory needle target', 'reviewer', 'fixture-cpu'));
  const b = wait(create('vt-filter-b', 'Inventory needle other run', 'worker', 'fixture-gpu'));
  const c = create('vt-filter-c', 'Inventory needle open', 'reviewer', 'fixture-cpu');
  const d = create('vt-filter-d', 'Unrelated open card', 'worker', 'fixture-gpu');
  const e = create('vt-filter-e', 'Inventory needle alternate resource', 'reviewer', 'fixture-gpu');
  assert.equal(a.state, 'waiting');
  assert.equal(b.state, 'waiting');
  return { settings, store, a, b, c, d, e };
}

function assertPage(page, filter, tasks, total, stateCounts, offset, nextOffset) {
  assert.deepEqual(page.filter, filter);
  assert.deepEqual(page.tasks, tasks);
  assert.equal(page.total, total, 'total is the complete matching scope, not this page length');
  assert.equal(page.sourceTotal, 5, 'sourceTotal retains the complete SQLite authority count');
  assert.equal(page.returned, tasks.length);
  assert.equal(page.offset, offset);
  assert.equal(page.nextOffset, nextOffset);
  assert.deepEqual(page.countsByState, stateCounts, 'state counts cover the full matching scope');
  assert.equal(Object.values(page.countsByState).reduce((sum, value) => sum + value, 0), total);
}

test('SQLite public inventory admits each domain filter with stable filtered pages and counts', t => {
  const f = fixture(t);
  const before = readTaskInventory(f.settings);
  const beforeEvents = f.store.events({ limit: 1000 });
  assert.deepEqual(before.tasks, [f.a, f.b, f.c, f.d, f.e]);
  assert.equal(before.total, 5);
  const queries = [
    { filter: { state: 'waiting' }, tasks: [f.a, f.b], stateCounts: counts(0, 2) },
    { filter: { role: 'reviewer' }, tasks: [f.a, f.c, f.e], stateCounts: counts(2, 1) },
    { filter: { resource: 'fixture-cpu' }, tasks: [f.a, f.c], stateCounts: counts(1, 1) },
  ];
  const snapshots = [];
  for (const { filter, tasks, stateCounts } of queries) {
    const first = readTaskInventory(f.settings, { ...filter, limit: 1 });
    assertPage(first, filter, tasks.slice(0, 1), tasks.length, stateCounts, 0, 1);
    const rest = readTaskInventory(f.settings, {
      ...filter, offset: first.nextOffset, limit: 100, snapshotId: first.snapshotId,
    });
    assertPage(rest, filter, tasks.slice(1), tasks.length, stateCounts, 1, null);
    assert.equal(rest.snapshotId, first.snapshotId);
    assert.equal(rest.authorityId, before.authorityId);
    const repeated = readTaskInventory(f.settings, { ...filter, limit: 100 });
    assertPage(repeated, filter, tasks, tasks.length, stateCounts, 0, null);
    assert.equal(repeated.snapshotId, first.snapshotId, 'page size does not change the same filtered snapshot');
    snapshots.push(first.snapshotId);
  }
  assert.equal(new Set(snapshots).size, queries.length, 'the snapshot binds the selected filter');
  assert.deepEqual(readTaskInventory(f.settings), before);
  assert.deepEqual(f.store.events({ limit: 1000 }), beforeEvents, 'inventory reads do not commit events');
});

test('SQLite public inventory ANDs state, role and resource with literal and runId', t => {
  const f = fixture(t);
  const before = readTaskInventory(f.settings);
  const beforeEvents = f.store.events({ limit: 1000 });
  const filter = { state: 'waiting', role: 'reviewer', resource: 'fixture-cpu',
    literal: 'needle', runId: f.a.run.runId };
  const matching = readTaskInventory(f.settings, { ...filter, limit: 1 });
  assertPage(matching, filter, [f.a], 1, counts(0, 1), 0, null);
  assert.deepEqual(readTaskInventory(f.settings, { ...filter, limit: 1 }), matching);
  for (const [field, value] of [
    ['state', 'open'], ['role', 'worker'], ['resource', 'fixture-gpu'],
    ['literal', 'Unrelated'], ['runId', f.b.run.runId],
  ]) {
    const mismatch = { ...filter, [field]: value };
    const empty = readTaskInventory(f.settings, { ...mismatch, limit: 1 });
    assertPage(empty, mismatch, [], 0, counts(0, 0), 0, null);
    assert.notEqual(empty.snapshotId, matching.snapshotId, field + ' participates in snapshot identity');
  }
  assert.deepEqual(readTaskInventory(f.settings), before);
  assert.deepEqual(f.store.events({ limit: 1000 }), beforeEvents);
});
