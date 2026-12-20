import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';
import { formatBounded } from '../src/format.mjs';
import { snapshotSqliteAuthority } from './support/sqlite-readonly.mjs';

const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Read close fixture' };
const DETAIL = 'details:bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

function fixture(t, { large = false, history = false } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(
    path.join(fs.realpathSync.native(os.tmpdir()), 'shift-cli-read-close-')));
  const handles = new Set();
  t.after(() => {
    const errors = [];
    for (const handle of handles) {
      try { handle.close(); handles.delete(handle); } catch (error) { errors.push(error); }
    }
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Owned read-close fixture cleanup failed.');
  });
  const profile = initializeProject(root, { id: 'cli-read-close-fixture' });
  const store = openStore({ ...taskStoreOptions(profile), initialize: true, authorize: () => true });
  handles.add(store);
  for (let index = 0; index < (history ? 16 : 1); index++) {
    store.createTask({
      id: 'read-close-task-' + index,
      title: 'Read the actual stored task ' + index,
      nextAction: large ? 'Café ◆◆◆◆ 😀 "Result Ø ───────"\n'.repeat(300) : 'Inspect the saved result.',
      acceptance: 'Retain the complete read without creating a mutation receipt.',
    }, { actor: ACTOR, requestId: 'seed-read-close-' + index });
  }
  const task = store.getTask('read-close-task-0');
  const lastSeq = store.events({ limit: 1000 }).items.at(-1).seq;
  store.close();
  handles.delete(store);
  return { root, profile, handles, task, lastSeq, details: path.join(profile.privateRoot, 'details') };
}

function authority(f) {
  return {
    rows: snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId),
    database: fs.readFileSync(f.profile.dbPath),
    profile: fs.readFileSync(f.profile.profileFile),
  };
}

async function call(f, args, { failClose = true } = {}) {
  const seen = { opens: 0, reads: [], closes: 0 };
  const result = await runCLI([...args, '--project', f.root], {
    cwd: f.root, env: {},
    inspect() { assert.fail('A stored read cannot inspect an external operation.'); },
    launch() { assert.fail('A stored read cannot launch an external operation.'); },
    openStore(options) {
      seen.opens++;
      assert.equal(options.readOnly, true);
      assert.equal(options.initialize, false);
      const actual = openStore(options);
      f.handles.add(actual);
      const readers = Object.fromEntries(['getTask', 'nextTask', 'events'].map(method => [
        method, (...operands) => {
          try {
            const value = Reflect.apply(actual[method], actual, operands);
            seen.reads.push({ method, operands: structuredClone(operands), value: structuredClone(value) });
            return value;
          } catch (error) {
            seen.reads.push({ method, errorCode: error.code });
            throw error;
          }
        },
      ]));
      return { ...actual, ...readers,
        close() {
          seen.closes++;
          actual.close();
          f.handles.delete(actual);
          if (failClose) throw Object.assign(new Error('Injected after the actual private Store closed.'), { code: 'EIO' });
        },
      };
    },
  });
  assert.ok(result.output.endsWith('\n'));
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048, result.output);
  assert.deepEqual([seen.opens, seen.reads.length, seen.closes], [1, 1, 1]);
  return { ...result, reply: JSON.parse(result.output), seen };
}

function retained(f, reply) {
  assert.match(reply.detail, /^details:[0-9a-f-]{36}$/i);
  const names = fs.readdirSync(f.details);
  assert.deepEqual(names, [reply.detail.slice(8) + '.json'], 'One complete detail publication, without a replacement.');
  return JSON.parse(fs.readFileSync(path.join(f.details, names[0]), 'utf8'));
}

const reads = [
  { name: 'task show', args: f => ['task', 'show', f.task.id], method: 'getTask' },
  { name: 'task next', args: () => ['task', 'next'], method: 'nextTask' },
  { name: 'history', args: () => ['history'], method: 'events' },
  { name: 'empty task next', args: () => ['task', 'next', '--role', 'no-match'], method: 'nextTask', empty: true },
  { name: 'empty history', args: f => ['history', '--after-seq', String(f.lastSeq)], method: 'events', empty: true },
  { name: 'large task show', args: f => ['task', 'show', f.task.id], method: 'getTask', large: true },
  { name: 'large task next', args: () => ['task', 'next'], method: 'nextTask', large: true },
  { name: 'large history page', args: () => ['history', '--limit', '10'], method: 'events', history: true },
];

// Anonymous CLI requests advice and the card in a single native read.
// These fixtures have no directives. Assert the exact wrapper before
// comparing every field of the returned card, including a null selection.
function capturedRead(read) {
  if (read.method !== 'nextTask') return read;
  assert.equal(read.operands.length, 2);
  assert.equal(read.operands[1], true);
  assert.deepEqual(read.value, { task: read.value.task });
  return { ...read, value: read.value.task };
}

for (const command of reads) {
  test(command.name + ' retains its actual completed read when Store close fails', async t => {
    const f = fixture(t, command), before = authority(f);
    const result = await call(f, command.args(f));
    const known = capturedRead(result.seen.reads[0]);
    assert.equal(known.method, command.method);
    assert.equal(result.exitCode, 1);
    assert.equal(result.reply.ok, false);
    assert.equal(result.reply.error?.code, 'STORE_CLOSE_FAILED', result.output);
    assert.equal(result.reply.cleanupFailed, true, result.output);
    assert.notEqual(result.reply.committed, true, 'A read does not manufacture a mutation receipt.');
    assert.equal(Object.hasOwn(result.reply, 'receiptRef'), false);
    assert.equal(Object.hasOwn(result.reply, 'eventSeq') && result.reply.eventSeq !== null, false);
    assert.doesNotMatch(result.reply.error.message ?? '', /same request ID/i);
    if (command.method === 'events') {
      assert.equal(result.reply.kind, 'history');
      assert.equal(result.reply.count, known.value.items.length);
      assert.equal(result.reply.nextSeq, known.value.nextSeq);
      assert.equal(result.reply.hasMore, known.value.hasMore);
      const full = result.reply.detail ? retained(f, result.reply) : result.reply;
      assert.deepEqual(full.items, known.value.items);
      if (command.history) {
        assert.equal(known.value.hasMore, true, 'The real history page has a next page.');
        assert.ok(Buffer.byteLength(JSON.stringify(known.value), 'utf8') > 2048);
        assert.match(result.reply.detail, /^details:/);
      }
    } else if (command.empty) {
      assert.equal(known.value, null);
      assert.equal(result.reply.task, null);
      assert.equal(fs.existsSync(f.details), false);
    } else {
      assert.equal(result.reply.task.id, known.value.id);
      assert.equal(result.reply.task.revision, known.value.revision);
      const full = retained(f, result.reply);
      assert.deepEqual(full.task, known.value);
      assert.equal(full.error.code, 'STORE_CLOSE_FAILED');
      assert.equal(full.cleanupFailed, true);
    }
    assert.deepEqual(authority(f), before, 'No native task, event, receipt or profile changes during the read.');
  });
}

test('ordinary successful reads retain their existing result and close once', async t => {
  for (const command of reads.slice(0, 5)) {
    const f = fixture(t), before = authority(f);
    const result = await call(f, command.args(f), { failClose: false });
    assert.equal(result.exitCode, 0, result.output);
    assert.equal(result.reply.ok, true);
    assert.equal(Object.hasOwn(result.reply, 'cleanupFailed'), false);
    assert.equal(Object.hasOwn(result.reply, 'error'), false);
    const known = capturedRead(result.seen.reads[0]).value;
    if (command.method === 'events') assert.deepEqual(result.reply.items, known.items);
    else if (known === null) assert.equal(result.reply.task, null);
    else assert.deepEqual(retained(f, result.reply).task, known);
    assert.deepEqual(authority(f), before);
  }
});

test('an actual refused read remains the primary error when close also fails', async t => {
  const f = fixture(t), before = authority(f);
  const result = await call(f, ['task', 'show', 'missing-task']);
  assert.equal(result.exitCode, 1);
  assert.equal(result.reply.error.code, result.seen.reads[0].errorCode);
  assert.notEqual(result.reply.error.code, 'STORE_CLOSE_FAILED');
  assert.equal(Object.hasOwn(result.reply, 'task'), false);
  assert.notEqual(result.reply.committed, true);
  assert.deepEqual(authority(f), before);
});

test('essential task formatting retains cleanup failure without mutating the complete captured error', async t => {
  const f = fixture(t);
  const value = {
    ok: false, cleanupFailed: true,
    error: { code: 'STORE_CLOSE_FAILED', message: 'Completed read cleanup failed. '.repeat(300),
      causeCode: 'EIO', details: 'Complete diagnostic context '.repeat(300) },
    task: { ...f.task, title: 'Task 😀 '.repeat(300), nextAction: 'Check '.repeat(300),
      comments: [1, 2, 3].map(index => ({
        id: '77777777-7777-4777-8777-77777777777' + index,
        kind: 'question', text: 'Question 😀 '.repeat(300), readBy: [],
      })),
    },
  };
  const original = structuredClone(value), details = [];
  const output = formatBounded(value, {
    maxBytes: 1024, writeDetail: full => { details.push(structuredClone(full)); return DETAIL; },
  });
  const reply = JSON.parse(output);
  assert.ok(Buffer.byteLength(output, 'utf8') <= 1024);
  assert.equal(Object.hasOwn(reply.task, 'title'), false, 'Reach essential task projection.');
  assert.equal(reply.task.id, f.task.id);
  assert.equal(reply.task.revision, f.task.revision);
  assert.equal(reply.cleanupFailed, true);
  assert.equal(reply.error.code, 'STORE_CLOSE_FAILED');
  assert.equal(reply.error.causeCode, 'EIO');
  assert.deepEqual(value, original, 'Shortening cannot mutate the retained error or task.');
  assert.deepEqual(details, [original]);
});

test('essential history errors retain zero-valued continuation facts and cleanup failure', () => {
  const value = { ok: false, kind: 'history', count: 0, items: [], nextSeq: 0, hasMore: false,
    cleanupFailed: true,
    error: { code: 'STORE_CLOSE_FAILED', message: 'The read completed.', details: 'context'.repeat(1000) },
  };
  const details = [];
  const output = formatBounded(value, {
    maxBytes: 1024, writeDetail: full => { details.push(structuredClone(full)); return DETAIL; },
  });
  const reply = JSON.parse(output);
  assert.ok(Buffer.byteLength(output, 'utf8') <= 1024);
  assert.equal(reply.shortened, true);
  assert.equal(reply.kind, 'history');
  assert.equal(reply.count, 0);
  assert.equal(reply.nextSeq, 0);
  assert.equal(reply.hasMore, false);
  assert.equal(reply.cleanupFailed, true);
  assert.equal(reply.error.code, 'STORE_CLOSE_FAILED');
  assert.deepEqual(details, [value]);
});
