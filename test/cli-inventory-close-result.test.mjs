import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore, readTaskInventory } from '../src/store.mjs';
import { snapshotSqliteAuthority, snapshotSqliteTree, assertSqliteReadOnlyTree } from './support/sqlite-readonly.mjs';

const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Inventory close fixture' };

function fixture(t, { count = 1, dense = false } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(
    path.join(fs.realpathSync.native(os.tmpdir()), 'shift-cli-inventory-close-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const profile = initializeProject(root, { id: 'cli-inventory-close-fixture' });
  const seed = openStore({ ...taskStoreOptions(profile), initialize: true, authorize: () => true });
  try {
    for (let index = 0; index < count; index++) {
      seed.createTask({
        id: 'task-' + String(index).padStart(2, '0') + (dense ? '-😀' + '"\\'.repeat(40) : ''),
        title: dense ? 'target-' + 'x'.repeat(4000) : 'Read the existing task.',
        role: 'inventory-role', acceptance: 'Preserve the completed read and its page identity.',
      }, { actor: ACTOR, requestId: 'seed-inventory-' + index });
    }
  } finally { seed.close(); }
  return { root, profile, details: path.join(profile.privateRoot, 'details') };
}

const snapshot = f => ({
  authority: snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId),
  tree: snapshotSqliteTree(f.root),
});

function unchanged(f, before) {
  const after = snapshot(f);
  assert.deepEqual(after.authority, before.authority);
  assertSqliteReadOnlyTree(before.tree, after.tree, { root: f.root, dbPath: f.profile.dbPath });
  assert.equal(fs.existsSync(f.details), false, 'Inline inventory recovery does not publish details.');
}

async function call(f, args = [], { failClose = true, corruptResult } = {}) {
  const seen = { reads: 0, closes: 0 };
  const actualClose = DatabaseSync.prototype.close;
  DatabaseSync.prototype.close = function (...operands) {
    const value = Reflect.apply(actualClose, this, operands);
    seen.closes++;
    if (failClose) throw Object.assign(new Error('Injected after actual private SQLite close.'), { code: 'EIO' });
    return value;
  };
  let result;
  try {
    result = await runCLI(['task', 'list', ...args, '--project', f.root], {
      cwd: f.root, env: {},
      openStore() { assert.fail('Task list must not open a mutable Store.'); },
      readRoleContext() { assert.fail('Task list must not read role context.'); },
      launch() { assert.fail('Task list must not launch an operation.'); },
      inspect() { assert.fail('Task list must not inspect an operation.'); },
      readTaskInventory(options, page, settings) {
        seen.reads++;
        seen.page = structuredClone(page);
        try {
          const value = readTaskInventory(options, page, { metadataOnly: true, ...settings });
          seen.known = structuredClone(value);
          return value;
        } catch (error) {
          seen.primaryCode = error.code;
          seen.hasResult = Object.hasOwn(error, 'result');
          if (seen.hasResult) {
            seen.known = structuredClone(error.result);
            if (corruptResult) error.result = corruptResult(structuredClone(error.result));
          }
          throw error;
        }
      },
    });
  } finally { DatabaseSync.prototype.close = actualClose; }
  assert.deepEqual([seen.reads, seen.closes], [1, 1]);
  assert.ok(result.output.endsWith('\n'));
  const lines = result.output.trimEnd().split('\n');
  if (!args.includes('--compact')) assert.equal(lines.length, 1);
  for (const line of lines) assert.ok(Buffer.byteLength(line + '\n') <= 2048);
  const [value, ...rows] = lines.map(line => JSON.parse(line));
  return { ...result, value, rows, seen };
}

function failedClose(result) {
  assert.equal(result.exitCode, 1);
  assert.equal(result.value.ok, false);
  assert.equal(result.value.error?.code, 'STORE_CLOSE_FAILED', result.output);
  assert.equal(result.value.cleanupFailed, true);
  assert.equal(result.value.kind, 'task-list');
  assert.equal(result.seen.hasResult, true);
  assert.notEqual(result.value.committed, true);
  assert.equal(Object.hasOwn(result.value, 'receiptRef'), false);
  assert.equal(Object.hasOwn(result.value, 'detail'), false);
}

function pageIdentity(result) {
  const page = result.value, known = result.seen.known;
  for (const key of ['projectId', 'authorityId', 'snapshotId', 'total', 'offset', 'countsByState']) {
    assert.deepEqual(page[key], known[key], key);
  }
  assert.equal(page.returned, page.tasks.length);
  assert.equal(page.nextOffset, page.offset + page.returned < page.total ? page.offset + page.returned : null);
  assert.deepEqual(page.tasks.map(task => [task.id, task.revision, task.state]),
    known.tasks.slice(0, page.returned).map(task => [task.id, task.revision, task.state]));
}

test('compact output retains all rows and marks a failed close on the header', async t => {
  const f = fixture(t, { count: 14, dense: true }), before = snapshot(f);
  const result = await call(f, ['--compact', '--all']);
  failedClose(result);
  assert.equal(result.value.returned, 14);
  assert.equal(result.value.nextOffset, null);
  assert.deepEqual(result.rows, result.seen.known.tasks.map(task => [task.id, task.state, task.revision]));
  unchanged(f, before);
});

test('completed real task inventory survives a sole helper close failure', async t => {
  const f = fixture(t), before = snapshot(f);
  const normal = await call(f, [], { failClose: false });
  const failed = await call(f);
  failedClose(failed);
  pageIdentity(failed);
  const { cleanupFailed, error, ...retained } = failed.value;
  assert.deepEqual({ ...retained, ok: true }, normal.value);
  assert.equal(error.code, 'STORE_CLOSE_FAILED');
  assert.equal(cleanupFailed, true);
  unchanged(f, before);
});

test('empty filtered inventory retains zero counts, filters and null continuation after close failure', async t => {
  const f = fixture(t), before = snapshot(f);
  const result = await call(f, ['--role', 'unmatched-role']);
  failedClose(result);
  pageIdentity(result);
  assert.equal(result.value.total, 0);
  assert.equal(result.value.returned, 0);
  assert.equal(result.value.nextOffset, null);
  assert.deepEqual(result.value.tasks, []);
  assert.equal(result.value.sourceTotal, 1);
  assert.deepEqual(result.value.filters, ['role']);
  unchanged(f, before);
});

test('cleanup diagnostic participates in dense escaped-Unicode inventory paging without losing or repeating IDs', async t => {
  const f = fixture(t, { count: 14, dense: true }), before = snapshot(f);
  const filters = ['--limit', '14', '--state', 'open', '--role', 'inventory-role', '--literal', 'target'];
  const normal = await call(f, filters, { failClose: false });
  const expected = normal.seen.known.tasks.map(task => task.id), seen = [];
  let offset = 0, snapshotId;
  for (let pages = 0; ; pages++) {
    assert.ok(pages < 14, 'Each page advances by at least one complete identifier.');
    const result = await call(f, [...filters,
      ...(snapshotId ? ['--offset', String(offset), '--snapshot-id', snapshotId] : [])]);
    failedClose(result);
    pageIdentity(result);
    assert.equal(result.value.sourceTotal, 14);
    assert.deepEqual(result.value.filters, Object.keys(result.seen.known.filter));
    if (pages === 0) {
      const appended = JSON.stringify({ ...normal.value, ok: false,
        cleanupFailed: true, error: result.value.error }) + '\n';
      assert.ok(Buffer.byteLength(appended, 'utf8') > 2048,
        'This real fixture must require repacking instead of appending a warning after paging.');
      assert.ok(result.value.returned < normal.value.returned);
      snapshotId = result.value.snapshotId;
    }
    assert.equal(result.value.snapshotId, snapshotId);
    assert.equal(result.value.offset, offset);
    seen.push(...result.value.tasks.map(task => task.id));
    if (result.value.nextOffset === null) break;
    assert.ok(result.value.nextOffset > offset);
    offset = result.value.nextOffset;
  }
  assert.deepEqual(seen, expected);
  assert.equal(new Set(seen).size, 14);
  unchanged(f, before);
});

test('an actual snapshot refusal stays primary when its helper close also fails', async t => {
  const f = fixture(t, { count: 2 }), before = snapshot(f);
  const result = await call(f, ['--offset', '1', '--snapshot-id', '0'.repeat(64)]);
  assert.equal(result.exitCode, 1);
  assert.equal(result.value.error.code, 'INVENTORY_SNAPSHOT_CHANGED');
  assert.equal(result.seen.hasResult, false);
  assert.equal(Object.hasOwn(result.value, 'tasks'), false);
  assert.equal(Object.hasOwn(result.value, 'cleanupFailed'), false);
  unchanged(f, before);
});

test('successful inventory and selected-page continuation keep their ordinary response', async t => {
  const f = fixture(t, { count: 2 }), before = snapshot(f);
  const first = await call(f, ['--limit', '1'], { failClose: false });
  assert.equal(first.exitCode, 0);
  assert.equal(first.value.ok, true);
  assert.equal(Object.hasOwn(first.value, 'error'), false);
  assert.equal(Object.hasOwn(first.value, 'cleanupFailed'), false);
  pageIdentity(first);
  const next = await call(f, ['--offset', String(first.value.nextOffset),
    '--snapshot-id', first.value.snapshotId, '--limit', '1'], { failClose: false });
  assert.equal(next.exitCode, 0);
  assert.equal(next.value.ok, true);
  pageIdentity(next);
  assert.notEqual(first.value.tasks[0].id, next.value.tasks[0].id);
  assert.equal(next.value.nextOffset, null);
  unchanged(f, before);
});

test('a mismatched retained inventory is not promoted to a completed current-query result', async t => {
  const f = fixture(t, { count: 2 }), before = snapshot(f);
  const normal = await call(f, ['--limit', '1'], { failClose: false });
  const args = ['--offset', '1', '--snapshot-id', normal.value.snapshotId, '--limit', '1'];
  const corruptions = [
    value => ({ ...value, schema: 'unrelated.result' }),
    value => ({ ...value, projectId: 'another-project' }),
    value => ({ ...value, offset: 0 }),
    value => ({ ...value, snapshotId: '0'.repeat(64) }),
    value => ({ ...value, filter: { role: 'another-role' } }),
    value => ({ ...value, tasks: null }),
  ];
  for (const corruptResult of corruptions) {
    const result = await call(f, args, { corruptResult });
    assert.equal(result.exitCode, 1);
    assert.equal(result.value.error.code, 'INTERNAL_ERROR');
    assert.equal(Object.hasOwn(result.value, 'tasks'), false);
    assert.equal(Object.hasOwn(result.value, 'cleanupFailed'), false);
  }
  unchanged(f, before);
});
