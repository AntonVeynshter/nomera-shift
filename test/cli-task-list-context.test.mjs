import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { openStore, readTaskInventory } from '../src/store.mjs';
import { snapshotSqliteAuthority, snapshotSqliteTree, assertSqliteReadOnlyTree } from './support/sqlite-readonly.mjs';

const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Task list context fixture' };

function budget() {
  let elapsed = 0;
  return {
    context: createExecutionContext({ deadlineMs: 60000 }, { now: () => elapsed }),
    expire() { elapsed = 60000; },
    expired: () => elapsed === 60000,
  };
}

function fixture(t) {
  const parent = fs.realpathSync.native(process.env.NOMERA_SHIFT_TEST_TMP_ROOT || os.tmpdir());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-task-list-context-')));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    assert.equal(fs.existsSync(root), false);
  });
  const profile = initializeProject(root, { id: 'task-list-context-fixture' });
  const store = openStore({ ...taskStoreOptions(profile), operationContext: budget().context,
    initialize: true, authorize: () => true });
  let task;
  try {
    const created = store.createTask({
      id: 'task-list-context-card', title: 'A real SQLite inventory card',
      source: 'fixture:task-list-context', acceptance: 'Read the saved inventory without changes.',
    }, { actor: ACTOR, requestId: 'seed-task-list-context' });
    assert.deepEqual(created.target, { kind: 'task', id: 'task-list-context-card' });
    task = store.getTask(created.target.id);
    assert.equal(task.revision, created.revision);
  } finally { store.close(); }
  assert.equal(fs.readFileSync(profile.dbPath).subarray(0, 16).toString(), 'SQLite format 3\0');
  return { root, profile, task, details: path.join(profile.privateRoot, 'details') };
}

function snapshot(f) {
  return { authority: snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId),
    tree: snapshotSqliteTree(f.root) };
}

function unchanged(f, before) {
  const after = snapshot(f);
  assert.deepEqual(after.authority, before.authority,
    'Task inventory preserves every native task, event, receipt and metadata field.');
  assertSqliteReadOnlyTree(before.tree, after.tree, { root: f.root, dbPath: f.profile.dbPath });
  assert.equal(fs.existsSync(f.details), false, 'An inline inventory page never publishes details.');
}

// Observe actual discovery, the actual reader and its required native close.
// These wrappers never replace filesystem, SQLite or inventory results.
async function call(f, { control, project = f.root, expireOnClose = false } = {}) {
  const seen = { reads: 0, closeAttempts: 0, closes: 0, context: undefined, page: undefined,
    discovery: [], profileReads: [], afterExpiryIO: [], store: 0, roles: 0, inspect: 0, launch: 0 };
  const originalRealpath = fs.realpathSync.native, originalRead = fs.readFileSync;
  const originalClose = DatabaseSync.prototype.close;
  const owned = value => typeof value === 'string' &&
    (path.resolve(value) === f.root || path.resolve(value).startsWith(f.root + path.sep));
  const observe = (kind, value) => {
    if (!owned(value)) return;
    seen[kind].push(value);
    if (control?.expired()) seen.afterExpiryIO.push({ kind, path: value });
  };
  fs.realpathSync.native = function (...args) {
    observe('discovery', args[0]);
    return Reflect.apply(originalRealpath, this, args);
  };
  fs.readFileSync = function (...args) {
    observe('profileReads', args[0]);
    return Reflect.apply(originalRead, this, args);
  };
  DatabaseSync.prototype.close = function (...args) {
    seen.closeAttempts++;
    if (expireOnClose) control.expire();
    const value = Reflect.apply(originalClose, this, args);
    seen.closes++;
    return value;
  };
  syncBuiltinESMExports();
  let raw;
  try {
    raw = await runCLI(['task', 'list', '--project', project], {
      cwd: f.root, env: {}, ...(control ? { operationContext: control.context } : {}),
      openStore() { seen.store++; throw new Error('Task list must not open a mutable Store.'); },
      readRoleContext() { seen.roles++; throw new Error('Task list must not read roles.'); },
      inspect() { seen.inspect++; throw new Error('Task list must not inspect a runner.'); },
      launch() { seen.launch++; throw new Error('Task list must not launch a runner.'); },
      readTaskInventory(options, page) {
        seen.reads++;
        seen.context = options.operationContext;
        seen.page = structuredClone(page);
        return readTaskInventory(options, page);
      },
    });
  } finally {
    DatabaseSync.prototype.close = originalClose;
    fs.realpathSync.native = originalRealpath;
    fs.readFileSync = originalRead;
    syncBuiltinESMExports();
  }
  assert.equal(raw.output.endsWith('\n'), true);
  assert.ok(Buffer.byteLength(raw.output, 'utf8') <= 2048, raw.output);
  assert.deepEqual([seen.store, seen.roles, seen.inspect, seen.launch], [0, 0, 0, 0]);
  return { raw, reply: JSON.parse(raw.output), seen };
}

function inlinePage(f, result) {
  const { raw, reply, seen } = result;
  assert.equal(raw.exitCode, 0, raw.output);
  assert.equal(reply.ok, true);
  assert.equal(reply.kind, 'task-list');
  assert.equal(reply.projectId, f.profile.projectId);
  assert.equal(reply.total, 1);
  assert.equal(reply.offset, 0);
  assert.equal(reply.returned, 1);
  assert.equal(reply.nextOffset, null);
  assert.match(reply.authorityId, /^[a-f0-9]{64}$/);
  assert.match(reply.snapshotId, /^[a-f0-9]{64}$/);
  assert.deepEqual(reply.tasks, [{
    id: f.task.id, revision: f.task.revision, state: f.task.state,
    titlePreview: f.task.title, titleTruncated: false,
  }]);
  assert.equal(Object.hasOwn(reply, 'detail'), false);
  assert.equal(raw.output.includes(f.profile.dbPath), false);
  assert.deepEqual(seen.page, { offset: 0, limit: 25 });
  assert.deepEqual([seen.reads, seen.closeAttempts, seen.closes], [1, 1, 1]);
}

function diagnostic(t, label, result, control) {
  t.diagnostic(JSON.stringify({ case: label, exit: result.raw.exitCode,
    code: result.reply.error?.code ?? null, reads: result.seen.reads,
    closes: result.seen.closes, sameContext: control ? result.seen.context === control.context : null,
    discovery: result.seen.discovery.length, profileReads: result.seen.profileReads.length }));
}

test('task list reads a real SQLite inline page with its default context and closes once',
  { concurrency: false }, async t => {
    const f = fixture(t), before = snapshot(f);
    const result = await call(f);
    diagnostic(t, 'default', result);
    unchanged(f, before);
    inlinePage(f, result);
    assert.equal(createExecutionContext({ operationContext: result.seen.context }), result.seen.context);
    assert.ok(result.seen.discovery.length > 0);
  });

test('task list carries the exact original live context into the real inventory reader',
  { concurrency: false }, async t => {
    const f = fixture(t), before = snapshot(f), control = budget();
    const result = await call(f, { control });
    diagnostic(t, 'live original', result, control);
    unchanged(f, before);
    inlinePage(f, result);
    assert.equal(result.seen.context, control.context,
      'Project discovery must retain the caller context instead of capturing a fresh budget.');
  });

for (const location of ['existing', 'missing']) {
  test('task list refuses an exhausted original context before ' + location + ' project discovery',
    { concurrency: false }, async t => {
      const f = fixture(t), before = snapshot(f), control = budget();
      control.expire();
      const project = location === 'existing' ? f.root : path.join(f.root, 'missing-project');
      const result = await call(f, { control, project });
      diagnostic(t, 'expired ' + location, result, control);
      unchanged(f, before);
      assert.equal(result.raw.exitCode, 1, result.raw.output);
      assert.equal(result.reply.error?.code, 'RUN_DEADLINE_EXCEEDED', result.raw.output);
      assert.deepEqual([result.seen.reads, result.seen.closeAttempts, result.seen.closes], [0, 0, 0]);
      assert.deepEqual(result.seen.discovery, [], 'Expiry must precede selected-project discovery.');
      assert.deepEqual(result.seen.profileReads, [], 'Expiry must precede profile reads.');
      assert.equal(Object.hasOwn(result.reply, 'detail'), false);
    });
}

test('a completed task-list page survives expiry while the real SQLite connection closes',
  { concurrency: false }, async t => {
    const f = fixture(t), before = snapshot(f), control = budget();
    const result = await call(f, { control, expireOnClose: true });
    diagnostic(t, 'completed before close expiry', result, control);
    unchanged(f, before);
    inlinePage(f, result);
    assert.equal(control.context.remainingMs(), 0);
    assert.deepEqual(result.seen.afterExpiryIO, [],
      'The confirmed inline page needs no new project or detail-file work after required close.');
  });
