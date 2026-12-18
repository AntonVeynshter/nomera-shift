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

const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Request context fixture' };
const QUERY = 'historical-request';
const OTHER_REQUEST = 'unrelated-global-request';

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
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-request-context-')));
  const handles = new Set();
  t.after(() => {
    const failures = [];
    for (const handle of handles) {
      try { handle.close(); handles.delete(handle); } catch (error) { failures.push(error); }
    }
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
    catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Owned request context cleanup failed.');
  });
  assert.equal(fs.realpathSync.native(path.dirname(root)), parent);
  const profile = initializeProject(root, { id: 'request-context-fixture' });
  const store = openStore({ ...taskStoreOptions(profile), operationContext: budget().context,
    initialize: true, authorize: () => true });
  handles.add(store);
  assert.equal(fs.readFileSync(profile.dbPath).subarray(0, 16).toString(), 'SQLite format 3\0');
  const input = {
    id: 'historical-task', title: 'Original Ø😀 "\n\\ task',
    source: 'fixture:request-context',
    nextAction: large ? 'Ø'.repeat(4000) : 'Inspect the retained historical receipt.',
    acceptance: 'Preserve the exact stored result.',
  };
  const created = store.createTask(input, { actor: ACTOR, requestId: QUERY });
  assert.equal(Object.hasOwn(created, 'task'), false);
  assert.equal(created.requestId, QUERY);
  assert.deepEqual(created.target, { kind: 'task', id: input.id });
  const task = store.getTask(created.target.id);
  assert.equal(task.revision, created.revision);
  assert.equal(task.title, input.title);
  const receipt = store.getRequest(QUERY);
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.deepEqual(receipt.result, created);
  assert.equal(receipt.digest, created.digest);
  store.editTask(task.id, { title: 'Later current task; never substitute this value' }, {
    actor: ACTOR, requestId: 'later-edit-request', expectedRevision: task.revision,
    assignmentId: null, assignmentGeneration: task.assignmentGeneration,
  });
  const current = store.getTask(task.id);
  assert.ok(current.revision > receipt.result.revision);
  assert.notEqual(current.title, input.title);
  assert.ok(Number.isSafeInteger(receipt.result.eventSeq) && receipt.result.eventSeq > 0);
  assert.equal(store.getRequest(OTHER_REQUEST), null);
  return { root, profile, store, handles, receipt, current,
    details: path.join(profile.privateRoot, 'details') };
}

function authoritySnapshot(f) {
  return {
    authority: snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId),
    database: fs.readFileSync(f.profile.dbPath),
    profile: fs.readFileSync(f.profile.profileFile),
  };
}

function unchanged(f, before) {
  assert.deepEqual(authoritySnapshot(f), before,
    'Lookup must preserve all native tasks, events, receipts, metadata and database/profile bytes.');
}

async function call(f, {
  control = budget(), project = f.root, afterRead, closeFault = false, differentRequestId = false,
} = {}) {
  const seen = { opens: 0, reads: [], closes: 0, closeFaults: 0, context: undefined };
  const raw = await runCLI(['request', 'show', QUERY, '--project', project,
    ...(differentRequestId ? ['--request-id', OTHER_REQUEST] : [])], {
    cwd: f.root, env: {}, operationContext: control.context,
    inspect() { assert.fail('Request lookup must not inspect an operation.'); },
    launch() { assert.fail('Request lookup must not launch an operation.'); },
    readRoleContext() { assert.fail('Request lookup must not discover roles.'); },
    readTaskInventory() { assert.fail('Request lookup must not read current inventory.'); },
    openStore(options) {
      seen.opens++;
      seen.context = options.operationContext;
      assert.equal(options.initialize, false);
      assert.equal(options.readOnly, true);
      // Run the real native path even on the baseline which loses this context.
      const actual = openStore(options);
      f.handles.add(actual);
      return { ...actual,
        getRequest(key, ...options) {
          assert.deepEqual(options, [], 'The context belongs to the native Store handle.');
          const receipt = actual.getRequest(key);
          seen.reads.push({ key, receipt: structuredClone(receipt) });
          afterRead?.(receipt);
          return receipt;
        },
        getTask() { assert.fail('Historical lookup must not read the current task.'); },
        nextTask() { assert.fail('Historical lookup must not select a task.'); },
        events() { assert.fail('Historical lookup needs no current history query.'); },
        getRoleContext() { assert.fail('Historical lookup must not read role context.'); },
        getRolePolicy() { assert.fail('Historical lookup must not read role policy.'); },
        createTask() { assert.fail('Historical lookup must not create work.'); },
        editTask() { assert.fail('Historical lookup must not change work.'); },
        close() {
          seen.closes++;
          actual.close();
          f.handles.delete(actual);
          // A labelled adapter fault after the required native close has completed.
          if (closeFault) {
            seen.closeFaults++;
            throw new Error('Owned delegated request close fault.');
          }
        },
      };
    },
  });
  assert.equal(typeof raw.output, 'string');
  assert.equal(raw.output.endsWith('\n'), true);
  assert.ok(Buffer.byteLength(raw.output, 'utf8') <= 2048, raw.output);
  return { raw, reply: JSON.parse(raw.output), seen, control };
}

function oneRead(result, f) {
  assert.deepEqual([result.seen.opens, result.seen.reads.length, result.seen.closes], [1, 1, 1]);
  assert.deepEqual(result.seen.reads, [{ key: QUERY, receipt: f.receipt }]);
}

function knownReceiptFailure(result, f, code) {
  const reply = result.reply, original = f.receipt.result;
  assert.equal(result.raw.exitCode, 1, result.raw.output);
  assert.equal(reply.ok, false);
  assert.equal(reply.error?.code, code, result.raw.output);
  assert.equal(reply.kind, 'committed-request');
  assert.equal(reply.asOf, f.receipt.at);
  assert.equal(reply.requestId, QUERY, 'The queried positional ID wins over an unrelated global request ID.');
  assert.equal(reply.committed, true, 'The already observed historical receipt remains known.');
  assert.equal(reply.target.id, original.target.id);
  assert.equal(reply.revision, original.revision);
  assert.equal(Object.hasOwn(reply, 'task'), false, 'A historical short receipt is not a current task snapshot.');
  assert.notEqual(reply.revision, f.current.revision);
  assert.equal(reply.eventSeq, original.eventSeq);
  if (Object.hasOwn(original, 'receiptRef')) assert.equal(reply.receiptRef, original.receiptRef);
  else assert.equal(Object.hasOwn(reply, 'receiptRef'), false, 'Do not invent a receipt reference.');
  assert.notEqual(reply.replayed, true, 'A receipt lookup is not a new mutation replay.');
}

function diagnostic(t, label, observed) {
  const { raw, reply, seen, control } = observed.result;
  t.diagnostic(JSON.stringify({ label, exit: raw.exitCode, code: reply.error?.code ?? null,
    opens: seen.opens, reads: seen.reads.length, closes: seen.closes, closeFaults: seen.closeFaults,
    sameContext: seen.context === control.context, ownedIO: observed.calls.length }));
}

// Observe actual JS filesystem calls only for this fixture. SQLite's native
// connection close and its legitimate nonblocking receipt recovery remain intact.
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

test('ordinary request lookup refuses an exhausted caller before existing or missing project discovery',
  { concurrency: false }, async t => {
    const f = fixture(t), before = authoritySnapshot(f), results = [];
    for (const project of [f.root, path.join(f.root, 'missing-project')]) {
      const control = budget();
      control.expire();
      results.push(await watchOwnedIO(f, () => call(f, { control, project })));
    }
    results.forEach((observed, index) => diagnostic(t, index === 0 ? 'existing' : 'missing', observed));
    unchanged(f, before);
    for (const observed of results) {
      const result = observed.result;
      assert.equal(result.raw.exitCode, 1, result.raw.output);
      assert.equal(result.reply.error?.code, 'RUN_DEADLINE_EXCEEDED');
      assert.deepEqual([result.seen.opens, result.seen.reads.length, result.seen.closes], [0, 0, 0]);
      assert.deepEqual(observed.calls, [], 'Admission precedes all project/profile I/O.');
    }
    assert.equal(fs.existsSync(f.details), false);
  });

test('ordinary request lookup retains its original live context and historical summary/detail',
  { concurrency: false }, async t => {
    const f = fixture(t), before = authoritySnapshot(f);
    const observed = await watchOwnedIO(f, () => call(f));
    const result = observed.result;
    diagnostic(t, 'live historical receipt', observed);
    unchanged(f, before);
    oneRead(result, f);
    assert.equal(result.raw.exitCode, 0, result.raw.output);
    assert.equal(result.reply.ok, true);
    assert.equal(result.reply.kind, 'committed-request');
    assert.equal(result.reply.requestId, QUERY);
    assert.equal(result.reply.asOf, f.receipt.at);
    assert.equal(result.reply.eventSeq, f.receipt.result.eventSeq);
    assert.deepEqual(result.reply.target, f.receipt.result.target);
    assert.equal(result.reply.revision, f.receipt.result.revision);
    assert.notEqual(result.reply.revision, f.current.revision);
    assert.equal(result.reply.digest, f.receipt.digest);
    assert.equal(result.reply.operation, f.receipt.operation);
    assert.deepEqual(result.reply.result, f.receipt.result.result);
    assert.equal(Object.hasOwn(result.reply, 'task'), false);
    assert.equal(Object.hasOwn(result.reply, 'request'), false);
    assert.notEqual(result.reply.replayed, true);
    assert.equal(Object.hasOwn(result.reply, 'chunk'), false, 'The legacy call is not an explicit page.');
    assert.match(result.reply.detail, /^details:[0-9a-f-]{36}$/i);
    const detail = path.join(f.details, result.reply.detail.slice('details:'.length) + '.json');
    assert.deepEqual(JSON.parse(fs.readFileSync(detail, 'utf8')),
      { ok: true, kind: 'committed-request', asOf: f.receipt.at, ...f.receipt.result });
    assert.ok(observed.calls.length > 0, 'The observer sees real discovery and detail publication.');
    assert.equal(result.seen.context, result.control.context, 'The native Store receives the exact original handle.');
  });

test('late receipt expiry preserves queried historical facts and refuses new detail I/O',
  { concurrency: false }, async t => {
    const f = fixture(t, { large: true }), before = authoritySnapshot(f), control = budget();
    const observed = await watchOwnedIO(f,
      () => call(f, { control, differentRequestId: true, afterRead: () => control.expire() }), control.expired);
    diagnostic(t, 'known receipt after expiry', observed);
    unchanged(f, before);
    oneRead(observed.result, f);
    assert.equal(control.context.remainingMs(), 0);
    knownReceiptFailure(observed.result, f, 'RUN_DEADLINE_EXCEEDED');
    assert.equal(observed.result.seen.context, control.context);
    assert.deepEqual(observed.calls, [], 'No fresh owned-path I/O follows the completed receipt read.');
    assert.equal(fs.existsSync(f.details), false);
    assert.equal(Object.hasOwn(observed.result.reply, 'detail'), false, 'No unpublished detail may be advertised.');
  });

test('a close-only adapter failure preserves the already observed historical receipt',
  { concurrency: false }, async t => {
    const f = fixture(t), before = authoritySnapshot(f);
    const observed = await watchOwnedIO(f, () => call(f, { closeFault: true, differentRequestId: true }));
    diagnostic(t, 'known receipt with close fault', observed);
    unchanged(f, before);
    oneRead(observed.result, f);
    assert.equal(observed.result.seen.closeFaults, 1);
    knownReceiptFailure(observed.result, f, 'STORE_CLOSE_FAILED');
    assert.equal(observed.result.seen.context, observed.result.control.context);
  });

test('late receipt expiry keeps its primary cause and known facts when required close also faults',
  { concurrency: false }, async t => {
    const f = fixture(t, { large: true }), before = authoritySnapshot(f), control = budget();
    const observed = await watchOwnedIO(f, () => call(f, {
      control, differentRequestId: true, afterRead: () => control.expire(), closeFault: true,
    }), control.expired);
    diagnostic(t, 'primary expiry plus close fault', observed);
    unchanged(f, before);
    oneRead(observed.result, f);
    assert.equal(observed.result.seen.closeFaults, 1);
    knownReceiptFailure(observed.result, f, 'RUN_DEADLINE_EXCEEDED');
    assert.equal(observed.result.seen.context, control.context);
    assert.deepEqual(observed.calls, [], 'Cleanup must not reopen details or replace the original budget.');
    assert.equal(fs.existsSync(f.details), false);
    assert.equal(Object.hasOwn(observed.result.reply, 'detail'), false);
  });
