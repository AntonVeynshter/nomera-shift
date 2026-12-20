import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { openStore } from '../src/store.mjs';
import { snapshotSqliteAuthority } from './support/sqlite-readonly.mjs';

const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Stored read fixture' };

function budget() {
  let elapsed = 0;
  return {
    context: createExecutionContext({ deadlineMs: 60000 }, { now: () => elapsed }),
    expire() { elapsed = 60000; },
    expired: () => elapsed === 60000,
  };
}

function fixture(t, { large = false } = {}) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-cli-read-context-')));
  const handles = new Set();
  t.after(() => {
    const failures = [];
    for (const handle of handles) {
      try { handle.close(); handles.delete(handle); } catch (error) { failures.push(error); }
    }
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
    catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Owned stored-read fixture cleanup failed.');
  });
  assert.equal(fs.realpathSync.native(path.dirname(root)), parent);
  const profile = initializeProject(root, { id: 'stored-read-context-fixture' });
  const store = openStore({ ...taskStoreOptions(profile), operationContext: budget().context,
    initialize: true, authorize: () => true });
  handles.add(store);
  assert.equal(fs.readFileSync(profile.dbPath).subarray(0, 16).toString(), 'SQLite format 3\0');
  const created = store.createTask({
    id: 'read-context-task', title: 'A real stored task', source: 'fixture:stored-read',
    nextAction: large ? 'Ø'.repeat(4000) : 'Inspect the saved task.',
    acceptance: 'Inspect the preserved native value.',
  }, { actor: ACTOR, requestId: 'seed-read-context-task' });
  assert.deepEqual(created.target, { kind: 'task', id: 'read-context-task' });
  const task = store.getTask(created.target.id);
  assert.equal(task.revision, created.revision);
  return { root, profile, store, handles, task, details: path.join(profile.privateRoot, 'details') };
}

function authoritySnapshot(f) {
  return {
    authority: snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId),
    database: fs.readFileSync(f.profile.dbPath),
    profile: fs.readFileSync(f.profile.profileFile),
  };
}

function assertAuthorityUnchanged(f, before) {
  assert.deepEqual(authoritySnapshot(f), before,
    'Ordinary reads preserve all native tasks, events, receipts, metadata and database/profile bytes.');
}

const commands = f => [
  { name: 'task show', args: ['task', 'show', f.task.id], method: 'getTask' },
  { name: 'task next', args: ['task', 'next'], method: 'nextTask' },
  { name: 'history', args: ['history'], method: 'events' },
];

async function call(f, args, { control = budget(), project = f.root, afterRead } = {}) {
  const seen = { opens: 0, closes: 0, reads: [], context: undefined };
  const raw = await runCLI([...args, '--project', project], {
    cwd: f.root, env: {}, operationContext: control.context,
    inspect() { assert.fail('Stored reads must not inspect an external operation.'); },
    launch() { assert.fail('Stored reads must not launch an external operation.'); },
    openStore(options) {
      seen.opens++;
      seen.context = options.operationContext;
      assert.equal(options.initialize, false);
      // Delegate to the real native Store even when a baseline caller loses the context.
      // Assertions below inspect the recorded identity after all actual calls complete.
      const actual = openStore(options);
      f.handles.add(actual);
      const readers = Object.fromEntries(['getTask', 'nextTask', 'events'].map(method => [
        method, (...operands) => {
          const value = Reflect.apply(actual[method], actual, operands);
          seen.reads.push({ method, operands: structuredClone(operands), value: structuredClone(value) });
          afterRead?.(value);
          return value;
        },
      ]));
      return { ...actual, ...readers,
        close() {
          seen.closes++;
          actual.close();
          f.handles.delete(actual);
        },
      };
    },
  });
  assert.equal(typeof raw.output, 'string');
  assert.equal(raw.output.endsWith('\n'), true);
  assert.ok(Buffer.byteLength(raw.output, 'utf8') <= 2048, raw.output);
  return { raw, reply: JSON.parse(raw.output), seen, control };
}

function oneRead(result, method) {
  assert.deepEqual([result.seen.opens, result.seen.reads.length, result.seen.closes], [1, 1, 1]);
  assert.equal(result.seen.reads[0].method, method);
}

function diagnostic(t, name, observed) {
  const result = observed.result;
  t.diagnostic(JSON.stringify({
    command: name, exit: result.raw.exitCode, code: result.reply.error?.code ?? null,
    opens: result.seen.opens, reads: result.seen.reads.length, closes: result.seen.closes,
    sameContext: result.seen.context === result.control.context,
    ownedIO: observed.calls.length,
  }));
}

// Observe real operations on this fixture only. Never replace their results or
// prohibit SQLite's normal session pragmas and required connection cleanup.
async function watchOwnedIO(f, invoke, when = () => true) {
  const calls = [], originals = new Map();
  const names = ['existsSync', 'accessSync', 'openSync', 'readFileSync', 'writeFileSync',
    'mkdirSync', 'lstatSync', 'statSync', 'readdirSync', 'linkSync', 'renameSync', 'unlinkSync', 'rmSync'];
  const owned = operand => {
    if (typeof operand !== 'string' && !Buffer.isBuffer(operand)) return false;
    const selected = path.resolve(String(operand));
    return selected === f.root || selected.startsWith(f.root + path.sep);
  };
  for (const name of names) {
    const original = fs[name];
    originals.set(name, original);
    fs[name] = function (...args) {
      if (when() && (owned(args[0]) || (['linkSync', 'renameSync'].includes(name) && owned(args[1])))) {
        calls.push({ name, path: String(args[0]) });
      }
      return Reflect.apply(original, this, args);
    };
  }
  const realpath = fs.realpathSync.native;
  fs.realpathSync.native = function (...args) {
    if (when() && owned(args[0])) calls.push({ name: 'realpathSync.native', path: String(args[0]) });
    return Reflect.apply(realpath, this, args);
  };
  syncBuiltinESMExports();
  try { return { result: await invoke(), calls }; }
  finally {
    fs.realpathSync.native = realpath;
    for (const [name, original] of originals) fs[name] = original;
    syncBuiltinESMExports();
  }
}

test('ordinary stored reads refuse the exhausted original context before profile or Store work', { concurrency: false }, async t => {
  const f = fixture(t), before = authoritySnapshot(f), results = [];
  for (const command of commands(f)) {
    for (const [location, project] of [['existing', f.root], ['missing', path.join(f.root, 'missing-project')]]) {
      const control = budget();
      control.expire();
      const observed = await watchOwnedIO(f, () => call(f, command.args, { control, project }));
      results.push({ command, location, observed });
    }
  }
  for (const { command, location, observed } of results) diagnostic(t, command.name + ':' + location, observed);
  assertAuthorityUnchanged(f, before);
  for (const { command, location, observed } of results) {
    const result = observed.result, label = command.name + ':' + location;
    assert.equal(result.raw.exitCode, 1, label);
    assert.equal(result.reply.error?.code, 'RUN_DEADLINE_EXCEEDED', label + ': ' + result.raw.output);
    assert.deepEqual([result.seen.opens, result.seen.reads.length, result.seen.closes], [0, 0, 0], label);
    assert.deepEqual(observed.calls, [], label + ' must perform no project discovery or profile I/O.');
  }
});

test('ordinary SQLite reads carry the exact original live context and close once', { concurrency: false }, async t => {
  const f = fixture(t), before = authoritySnapshot(f), results = [];
  for (const command of commands(f)) {
    results.push({ command, observed: await watchOwnedIO(f, () => call(f, command.args)) });
  }
  for (const { command, observed } of results) diagnostic(t, command.name, observed);
  assertAuthorityUnchanged(f, before);
  for (const { command, observed } of results) {
    const result = observed.result;
    assert.equal(result.raw.exitCode, 0, result.raw.output);
    assert.equal(result.reply.ok, true);
    oneRead(result, command.method);
    assert.equal(result.seen.context, result.control.context, command.name + ' must retain the original M12 handle.');
    assert.ok(observed.calls.length > 0, 'The observer must see actual project admission.');
    if (command.method === 'events') {
      assert.equal(result.reply.kind, 'history');
      assert.deepEqual(result.reply.items, result.seen.reads[0].value.items);
      assert.ok(result.reply.count > 0, 'The initialized authority contains its actual creation event.');
    } else {
      assert.equal(result.reply.task.id, f.task.id);
      assert.equal(result.reply.task.revision, f.task.revision);
      assert.match(result.reply.detail, /^details:[0-9a-f-]{36}$/i);
    }
  }
});

test('completed small history and empty selection survive expiry with only required cleanup', { concurrency: false }, async t => {
  const f = fixture(t), before = authoritySnapshot(f);
  const events = f.store.events({ limit: 1000 }).items;
  const lastSeq = events.at(-1).seq;
  const selected = [
    { name: 'task next without match', args: ['task', 'next', '--role', 'no-matching-role'], method: 'nextTask' },
    { name: 'history after last event', args: ['history', '--after-seq', String(lastSeq)], method: 'events' },
  ];
  const results = [];
  for (const command of selected) {
    const control = budget();
    const observed = await watchOwnedIO(f,
      () => call(f, command.args, { control, afterRead: () => control.expire() }), control.expired);
    results.push({ command, observed });
  }
  for (const { command, observed } of results) diagnostic(t, command.name, observed);
  assertAuthorityUnchanged(f, before);
  for (const { command, observed } of results) {
    const result = observed.result;
    assert.equal(result.raw.exitCode, 0, result.raw.output);
    assert.equal(result.reply.ok, true);
    oneRead(result, command.method);
    assert.equal(result.control.context.remainingMs(), 0);
    if (command.method === 'nextTask') {
      assert.deepEqual(result.seen.reads[0].operands, [{ role: 'no-matching-role' }, true]);
      assert.deepEqual(result.seen.reads[0].value, { task: null });
      assert.equal(result.reply.task, null);
    } else {
      assert.deepEqual(result.reply.items, []);
      assert.equal(result.reply.count, 0);
      assert.equal(result.reply.nextSeq, result.seen.reads[0].value.nextSeq);
      assert.equal(result.reply.hasMore, result.seen.reads[0].value.hasMore);
    }
    assert.deepEqual(observed.calls, [], 'No new owned-path I/O follows the completed read.');
  }
  assert.equal(fs.existsSync(f.details), false);
});

test('expired oversized task reads refuse new detail publication without mutating authority', { concurrency: false }, async t => {
  const f = fixture(t, { large: true }), before = authoritySnapshot(f), results = [];
  for (const command of commands(f).filter(command => command.method !== 'events')) {
    const control = budget();
    const observed = await watchOwnedIO(f,
      () => call(f, command.args, { control, afterRead: () => control.expire() }), control.expired);
    results.push({ command, observed });
  }
  for (const { command, observed } of results) diagnostic(t, command.name, observed);
  assertAuthorityUnchanged(f, before);
  for (const { command, observed } of results) {
    const result = observed.result;
    oneRead(result, command.method);
    const native = result.seen.reads[0].value;
    if (command.method === 'nextTask') assert.deepEqual(native, { task: native.task });
    assert.ok(Buffer.byteLength(JSON.stringify(command.method === 'nextTask' ? native.task : native), 'utf8') > 2048,
      'The real native result requires more than the ordinary output budget.');
    assert.equal(result.control.context.remainingMs(), 0);
    assert.equal(result.raw.exitCode, 1, result.raw.output);
    assert.equal(result.reply.ok, false);
    assert.equal(result.reply.error?.code, 'RUN_DEADLINE_EXCEEDED', result.raw.output);
    assert.equal(Object.hasOwn(result.reply, 'detail'), false, 'Do not advertise an unpublished artifact.');
    assert.notEqual(result.reply.committed, true, 'A read must not invent a new committed operation.');
    assert.deepEqual(observed.calls, [], 'Expiry must stop detail directory, reuse and publication I/O.');
  }
  assert.equal(fs.existsSync(f.details), false);
});
