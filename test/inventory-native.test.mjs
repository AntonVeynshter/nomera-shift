import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, readTaskInventory } from '../src/store.mjs';
import { beadsOptions } from './support/beads.mjs';

const actor = () => ({ sessionUuid: randomUUID(), name: 'Inventory fixture worker' });
const context = (person, task) => ({
  requestId: randomUUID(), actor: person,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});
const errorCode = code => error => error?.code === code;

function freshTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.id, receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'shift-inventory-native-'));
  const settings = { dbPath: join(root, 'beads'), projectId: 'inventory-fixture', ...beadsOptions() };
  const handles = [];
  const open = options => {
    const store = openStore({ ...settings, ...options });
    handles.push(store);
    return store;
  };
  t.after(() => {
    for (const store of handles) store.close();
    rmSync(root, { recursive: true, force: true });
    assert.equal(existsSync(root), false);
  });
  return { root, settings, open };
}

test('inventory of an absent authority refuses without creating its directory', t => {
  const f = fixture(t);
  const settings = { ...f.settings, dbPath: join(f.root, 'absent-parent', 'beads') };
  assert.deepEqual(readdirSync(f.root), []);
  assert.throws(() => readTaskInventory(settings), errorCode('NOT_INITIALIZED'));
  // Assert before teardown: initialization cannot be hidden by fixture cleanup.
  assert.equal(existsSync(settings.dbPath), false);
  assert.equal(existsSync(join(f.root, 'absent-parent')), false);
  assert.deepEqual(readdirSync(f.root), []);
});

test('ordinary openStore still initializes and an existing empty authority is readable', t => {
  const f = fixture(t);
  const store = f.open({ initialize: true });
  assert.equal(existsSync(f.settings.dbPath), true);
  store.close();
  const first = readTaskInventory(f.settings);
  const second = readTaskInventory(f.settings);
  assert.equal(first.projectId, f.settings.projectId);
  assert.deepEqual(first.tasks, []);
  assert.equal(first.total, 0);
  assert.equal(first.returned, 0);
  assert.equal(first.nextOffset, null);
  assert.equal(Object.hasOwn(first, 'complete'), false);
  assert.equal(first.snapshotId, second.snapshotId);
  assert.equal(first.authorityId, second.authorityId);
});

test('native inventory preserves assigned cards and comments and rejects a new reference between pages', t => {
  const f = fixture(t), store = f.open({ initialize: true }), person = actor();
  let alpha = freshTask(store, store.createTask({
    id: 'vt-inventory-alpha', title: 'First fixture card',
    source: 'fixture://inbox/original.txt',
    acceptance: 'Keep fixture://inbox/acceptance.md while this task is open.',
  }, context(person)));
  alpha = freshTask(store, store.claimTask(alpha.id, {}, context(person, alpha)));
  alpha = freshTask(store, store.commentTask(alpha.id, {
    kind: 'note', text: 'Existing reference: fixture://inbox/attached-note.txt',
  }, context(person, alpha)));
  let zulu = freshTask(store, store.createTask({
    id: 'vt-inventory-zulu', title: 'Last fixture card',
    acceptance: 'Match the second fixture artifact.',
  }, context(person)));
  zulu = freshTask(store, store.claimTask(zulu.id, {}, context(person, zulu)));

  const first = readTaskInventory(f.settings, { limit: 1 });
  assert.equal(first.total, 2);
  assert.equal(first.returned, 1);
  assert.equal(first.nextOffset, 1);
  assert.deepEqual(first.tasks, [alpha]);
  assert.equal(first.countsByState.in_progress, 2);
  assert.equal(first.tasks[0].source, 'fixture://inbox/original.txt');
  assert.ok(JSON.stringify(first.tasks[0]).includes('fixture://inbox/attached-note.txt'));
  const second = readTaskInventory(f.settings, {
    offset: first.nextOffset, limit: 1, snapshotId: first.snapshotId,
  });
  assert.deepEqual(second.tasks, [zulu]);
  assert.equal(second.nextOffset, null);
  assert.equal(second.snapshotId, first.snapshotId);
  assert.equal(readTaskInventory(f.settings).snapshotId, first.snapshotId);
  assert.deepEqual(store.getTask(alpha.id), alpha);
  assert.deepEqual(store.getTask(zulu.id), zulu);

  zulu = freshTask(store, store.commentTask(zulu.id, {
    kind: 'note', text: 'New reference: fixture://inbox/new-after-preview.txt',
  }, context(person, zulu)));
  assert.throws(() => readTaskInventory(f.settings, {
    offset: 1, limit: 1, snapshotId: first.snapshotId,
  }), errorCode('INVENTORY_SNAPSHOT_CHANGED'));
  const fresh = readTaskInventory(f.settings);
  assert.notEqual(fresh.snapshotId, first.snapshotId);
  assert.equal(fresh.authorityId, first.authorityId);
  assert.deepEqual(fresh.tasks, [alpha, zulu]);
  assert.ok(JSON.stringify(fresh.tasks[1]).includes('fixture://inbox/new-after-preview.txt'));
});

test('a project mismatch cannot be reported as an empty inventory or reinitialize the authority', t => {
  const f = fixture(t), store = f.open({ initialize: true }), person = actor();
  const task = freshTask(store, store.createTask({
    title: 'Project identity fixture', acceptance: 'Retain the original authority.',
  }, context(person)));
  const before = readTaskInventory(f.settings);
  assert.throws(() => readTaskInventory({
    ...f.settings, projectId: 'different-fixture-project',
  }), errorCode('PROJECT_MISMATCH'));
  const after = readTaskInventory(f.settings);
  assert.equal(after.snapshotId, before.snapshotId);
  assert.deepEqual(after.tasks, [task]);
});
