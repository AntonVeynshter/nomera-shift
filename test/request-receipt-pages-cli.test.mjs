import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { canonicalJSON, openStore, StoreError } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { DatabaseSync } from 'node:sqlite';
import { snapshotSqliteAuthority, snapshotSqliteTree, withSqliteReadOnlySQL } from './support/sqlite-readonly.mjs';

const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Receipt fixture owner' };
const rawKey = letter => letter + '\u0001'.repeat(199);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const documentBytes = receipt => Buffer.from(JSON.stringify(receipt) + '\n', 'utf8');

function budget() {
  let elapsed = 0;
  return {
    context: createExecutionContext({ deadlineMs: 1000 }, { now: () => elapsed }),
    expire() { elapsed = 1000; },
    expired: () => elapsed >= 1000,
  };
}

function fixture(t, { artifactDirectory = false, nativeOptions = {} } = {}) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-receipt-pages-')));
  assert.equal(fs.realpathSync.native(path.dirname(root)), parent);
  const handles = new Set();
  t.after(() => {
    const failures = [];
    for (const handle of handles) {
      try { handle.close(); handles.delete(handle); } catch (error) { failures.push(error); }
    }
    try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
    catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Owned receipt-page cleanup failed.');
  });
  const artifacts = path.join(root, 'configured-artifacts');
  if (artifactDirectory) fs.mkdirSync(artifacts);
  const profile = initializeProject(root, {
    id: 'P'.repeat(96),
    ...(artifactDirectory ? { artifactRoots: ['configured-artifacts'] } : {}),
  });
  const store = openStore({ ...taskStoreOptions(profile), operationContext: budget().context,
    initialize: true, authorize: () => true, ...nativeOptions });
  handles.add(store);
  assert.equal(fs.readFileSync(profile.dbPath).subarray(0, 16).toString(), 'SQLite format 3\0');
  const seed = ({ requestId = rawKey('R'), id = rawKey('T'), title = 'Original Ø😀 "\n\\ receipt' } = {}) => {
    const input = { id, title, source: 'fixture:receipt-pages',
      nextAction: 'Read the original receipt.', acceptance: 'Inspect the retained original value.' };
    const requestDigest = digest(Buffer.from(canonicalJSON({
      projectId: profile.projectId, operation: 'create', targetId: null,
      actor: { ...ACTOR, role: null }, expectedRevision: null, assignmentId: null, input,
    }), 'utf8'));
    const result = store.createTask(input, { actor: ACTOR, requestId });
    assert.deepEqual(result.target, { kind: 'task', id });
    assert.equal(result.digest, requestDigest);
    assert.equal(Object.hasOwn(result, 'task'), false);
    assert.equal(Object.hasOwn(result, 'request'), false);
    // A current setup read supplies future edit fences, never a historical body.
    const task = store.getTask(id);
    const receipt = store.getRequest(requestId);
    assert.deepEqual(receipt.result, result);
    assert.equal(Object.hasOwn(receipt, 'request'), false);
    return { task, requestId, receipt, requestDigest };
  };
  return { root, artifacts, profile, store, handles, seed,
    details: path.join(profile.privateRoot, 'details') };
}

function pageArgs(f, requestId, { offset = 0, snapshot } = {}) {
  return ['request', 'show', requestId, '--project', f.root,
    '--offset', String(offset), ...(snapshot === undefined ? [] : ['--snapshot', snapshot])];
}

async function call(f, args, {
  control = budget(), afterOpen, afterRead, closeFault = false, legacy = false,
  afterReadError, readFailure, storeNow,
} = {}) {
  const seen = { opens: 0, reads: 0, closes: 0, keys: [], values: [] };
  const raw = await runCLI(args, {
    cwd: f.root, env: {}, operationContext: control.context,
    inspect() { assert.fail('Receipt paging must not inspect a process.'); },
    launch() { assert.fail('Receipt paging must not launch a process.'); },
    openStore(options) {
      seen.opens++;
      assert.equal(options.initialize, false);
      if (!legacy) assert.equal(options.operationContext, control.context,
        'The native Store receives the original M12 context.');
      assert.equal(options.readOnly, true, 'Every receipt reader keeps the authority read-only.');
      const real = openStore({ ...options,
        ...(storeNow === undefined ? {} : { now: () => storeNow }) });
      f.handles.add(real);
      afterOpen?.(real);
      return { ...real,
        getRequest(key, ...options) {
          seen.reads++;
          seen.keys.push(key);
          assert.deepEqual(options, [], 'The context belongs to the native handle, not an ignored read argument.');
          try {
            const value = real.getRequest(key);
            seen.values.push(structuredClone(value));
            afterRead?.(value);
            return value;
          } catch (error) {
            afterReadError?.(error);
            // Optional test adapter fault follows the actual original native read.
            throw readFailure ? readFailure(error) : error;
          }
        },
        getTask() { assert.fail('Do not substitute current task state for its historical receipt.'); },
        events() { assert.fail('Receipt paging needs no event/history query.'); },
        createTask() { assert.fail('A request reader must not create a task.'); },
        editTask() { assert.fail('A request reader must not edit a task.'); },
        close() {
          seen.closes++;
          real.close();
          f.handles.delete(real);
          // Labelled adapter-cleanup fault after the real native connection closes.
          if (closeFault) throw new Error('Owned delegated close fault.');
        },
      };
    },
  });
  assert.equal(typeof raw.output, 'string');
  assert.equal(raw.output.endsWith('\n'), true);
  assert.ok(Buffer.byteLength(raw.output, 'utf8') <= 2048, raw.output);
  return { raw, reply: JSON.parse(raw.output), seen, control };
}

function oneRead(result, requestId) {
  assert.deepEqual([result.seen.opens, result.seen.reads, result.seen.closes], [1, 1, 1]);
  assert.deepEqual(result.seen.keys, [requestId]);
}

function pageMatches(result, f, requestId, bytes, offset) {
  const page = result.reply;
  assert.equal(page.kind, 'request-receipt-page');
  assert.equal(page.projectId, f.profile.projectId);
  assert.equal(page.requestId, requestId);
  assert.equal(page.committed, true);
  assert.equal(page.snapshot, digest(bytes));
  assert.equal(page.offset, offset);
  assert.equal(page.totalBytes, bytes.length);
  const chunk = Buffer.from(page.chunk, 'utf8');
  assert.ok(chunk.length <= 512);
  assert.deepEqual(chunk, bytes.subarray(offset, offset + chunk.length));
  const next = offset + chunk.length;
  assert.equal(page.eof, next === bytes.length);
  assert.equal(page.nextOffset, next === bytes.length ? null : next);
  assert.ok(chunk.length > 0 || offset === bytes.length, 'Every non-EOF page makes UTF-8 progress.');
  assert.equal(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(chunk), page.chunk);
  return chunk;
}

async function watchOwnedIO(f, invoke, when = () => true) {
  const calls = [], originals = new Map();
  const names = ['existsSync', 'openSync', 'readFileSync', 'writeFileSync', 'mkdirSync',
    'lstatSync', 'statSync', 'readdirSync', 'linkSync', 'renameSync', 'unlinkSync', 'rmSync'];
  const owned = value => {
    if (typeof value !== 'string' && !Buffer.isBuffer(value)) return false;
    const selected = path.resolve(String(value));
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
  const originalRealpath = fs.realpathSync.native;
  fs.realpathSync.native = function (...args) {
    if (when() && owned(args[0])) calls.push({ name: 'realpathSync.native', path: String(args[0]) });
    return Reflect.apply(originalRealpath, this, args);
  };
  syncBuiltinESMExports();
  try { return { result: await invoke(), calls }; }
  finally {
    fs.realpathSync.native = originalRealpath;
    for (const [name, original] of originals) fs[name] = original;
    syncBuiltinESMExports();
  }
}

test('explicit native200 receipt pages reconstruct the immutable history after current task changes', { concurrency: false }, async t => {
  const f = fixture(t);
  const original = f.seed();
  assert.equal(original.requestId.length, 200);
  assert.equal(original.task.id.length, 200);
  const bytes = documentBytes(original.receipt);
  assert.ok(Buffer.byteLength(JSON.stringify(original.requestId) + JSON.stringify(original.task.id), 'utf8') > 2048);
  f.store.editTask(original.task.id, { title: 'A later current task, not the retained receipt' }, {
    actor: ACTOR, requestId: randomUUID(), expectedRevision: original.task.revision,
    assignmentId: null, assignmentGeneration: original.task.assignmentGeneration,
  });
  const current = f.store.getTask(original.task.id);
  const beforeEvents = f.store.events({ limit: 1000 }).items;
  const dbBytes = fs.readFileSync(f.profile.dbPath);
  assert.equal(fs.existsSync(f.details), false);
  const chunks = [];
  let offset = 0, snapshot, reachedEOF = false;
  for (let count = 0; count < 128; count++) {
    const result = await call(f, pageArgs(f, original.requestId, { offset, snapshot }));
    assert.equal(result.raw.exitCode, 0, result.raw.output);
    oneRead(result, original.requestId);
    assert.deepEqual(result.seen.values[0], original.receipt);
    chunks.push(pageMatches(result, f, original.requestId, bytes, offset));
    snapshot = result.reply.snapshot;
    if (result.reply.eof) { reachedEOF = true; break; }
    offset = result.reply.nextOffset;
  }
  assert.equal(reachedEOF, true, 'The finite fixture must reconstruct to EOF.');
  assert.deepEqual(Buffer.concat(chunks), bytes);
  assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString('utf8')), original.receipt);
  const end = await call(f, pageArgs(f, original.requestId, { offset: bytes.length, snapshot }));
  assert.equal(end.raw.exitCode, 0, end.raw.output);
  oneRead(end, original.requestId);
  assert.equal(pageMatches(end, f, original.requestId, bytes, bytes.length).length, 0);
  assert.equal(end.reply.nextOffset, null);
  assert.deepEqual(f.store.getTask(original.task.id), current);
  assert.deepEqual(f.store.getRequest(original.requestId), original.receipt);
  assert.deepEqual(f.store.events({ limit: 1000 }).items, beforeEvents);
  assert.deepEqual(fs.readFileSync(f.profile.dbPath), dbBytes);
  assert.equal(fs.existsSync(f.details), false, 'Explicit paging never publishes an artifact.');
});

test('snapshot, byte-range and mid-scalar refusals follow exactly one real receipt read', { concurrency: false }, async t => {
  const f = fixture(t);
  // The short receipt retains the exact target ID, not the task title.
  const original = f.seed({ id: 'T😀' + '\u0001'.repeat(197) });
  assert.equal(original.task.id.length, 200);
  const other = f.seed({ id: randomUUID(), requestId: randomUUID(), title: 'Different immutable receipt' });
  const bytes = documentBytes(original.receipt);
  const snapshot = digest(bytes);
  const emoji = bytes.indexOf(Buffer.from('😀', 'utf8'));
  assert.ok(emoji >= 0);
  for (const [query, code] of [
    [{ offset: 0, snapshot: digest(documentBytes(other.receipt)) }, 'REQUEST_SNAPSHOT_MISMATCH'],
    [{ offset: emoji + 1, snapshot }, 'REQUEST_OFFSET_INVALID'],
    [{ offset: bytes.length + 1, snapshot }, 'REQUEST_OFFSET_INVALID'],
  ]) {
    const result = await call(f, pageArgs(f, original.requestId, query));
    assert.equal(result.raw.exitCode, 1);
    oneRead(result, original.requestId);
    assert.equal(result.reply.error.code, code);
    assert.equal(result.reply.requestId, original.requestId);
    assert.equal(result.reply.projectId, f.profile.projectId);
    assert.equal(result.reply.committed, true);
    assert.equal(result.reply.snapshot, snapshot);
    assert.equal(result.reply.totalBytes, bytes.length);
    assert.equal(Object.hasOwn(result.reply, 'chunk'), false, 'A refused cursor must not emit a mixed page.');
    assert.equal(Object.hasOwn(result.reply, 'nextOffset'), false);
  }
  assert.deepEqual(f.store.getRequest(original.requestId), original.receipt);
  assert.equal(fs.existsSync(f.details), false);
});

test('page admission validates input and the original budget before profile or native lookup', { concurrency: false }, async t => {
  const f = fixture(t);
  const original = f.seed();
  const invalid = [
    [pageArgs(f, 'X'.repeat(201)), 'ARGUMENT_INVALID'],
    [pageArgs(f, original.requestId, { offset: 1 }), 'REQUEST_SNAPSHOT_REQUIRED'],
    [pageArgs(f, original.requestId, { offset: '-1' }), 'REQUEST_OFFSET_INVALID'],
    [pageArgs(f, original.requestId, { snapshot: 'not-a-digest' }), 'REQUEST_SNAPSHOT_INVALID'],
  ];
  const oversized = [...pageArgs(f, original.requestId), '--agent', ''];
  const base = oversized.reduce((n, value) => n + Buffer.byteLength(value, 'utf8') + 1, 0);
  oversized[oversized.length - 1] = 'A'.repeat(65537 - base);
  assert.equal(oversized.reduce((n, value) => n + Buffer.byteLength(value, 'utf8') + 1, 0), 65537);
  invalid.push([oversized, 'ARGUMENT_TOO_LARGE']);
  for (const [args, code] of invalid) {
    const observed = await watchOwnedIO(f, () => call(f, args));
    assert.equal(observed.result.raw.exitCode, 1);
    assert.equal(observed.result.reply.error.code, code);
    assert.deepEqual(observed.result.seen, { opens: 0, reads: 0, closes: 0, keys: [], values: [] });
    assert.deepEqual(observed.calls, []);
  }
  const expired = budget();
  expired.expire();
  const initial = await watchOwnedIO(f, () => call(f, pageArgs(f, original.requestId), { control: expired }));
  assert.equal(initial.result.reply.error.code, 'RUN_DEADLINE_EXCEEDED');
  assert.deepEqual([initial.result.seen.opens, initial.result.seen.reads, initial.result.seen.closes], [0, 0, 0]);
  assert.deepEqual(initial.calls, []);

  const measured = budget();
  const byteLength = Buffer.byteLength;
  let completedMeasurement = false;
  Buffer.byteLength = function (value, ...args) {
    const result = Reflect.apply(byteLength, this, [value, ...args]);
    if (!completedMeasurement && typeof value === 'string' &&
        value.includes('"kind":"request-receipt-page"') &&
        value.includes('"nextOffset":9007199254740991')) {
      completedMeasurement = true;
      measured.expire();
    }
    return result;
  };
  let cutoff;
  try {
    cutoff = await watchOwnedIO(f, () => call(f, pageArgs(f, original.requestId), { control: measured }));
  } finally { Buffer.byteLength = byteLength; }
  assert.equal(completedMeasurement, true, 'The actual byte measurement completed before the clock advanced.');
  assert.equal(cutoff.result.reply.error.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(cutoff.result.reply.requestId, original.requestId);
  assert.deepEqual([cutoff.result.seen.opens, cutoff.result.seen.reads, cutoff.result.seen.closes], [0, 0, 0]);
  assert.deepEqual(cutoff.calls, []);

  const opened = budget();
  const beforeLookup = await watchOwnedIO(f, () => call(f, pageArgs(f, original.requestId),
    { control: opened, afterOpen: () => opened.expire() }), opened.expired);
  assert.equal(beforeLookup.result.reply.error.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(beforeLookup.result.reply.requestId, original.requestId);
  assert.deepEqual([beforeLookup.result.seen.opens, beforeLookup.result.seen.reads, beforeLookup.result.seen.closes], [1, 0, 1]);
  assert.deepEqual(beforeLookup.calls, []);
  assert.equal(fs.existsSync(f.details), false);
});

test('a completed real receipt remains pageable after the same deadline expires without late work', { concurrency: false }, async t => {
  const f = fixture(t);
  const original = f.seed();
  const control = budget();
  const bytes = documentBytes(original.receipt);
  const observed = await watchOwnedIO(f, () => call(f, pageArgs(f, original.requestId),
    { control, afterRead: () => control.expire() }), control.expired);
  assert.equal(observed.result.raw.exitCode, 0, observed.result.raw.output);
  oneRead(observed.result, original.requestId);
  assert.deepEqual(observed.result.seen.values[0], original.receipt);
  pageMatches(observed.result, f, original.requestId, bytes, 0);
  assert.equal(control.context.remainingMs(), 0);
  assert.deepEqual(observed.calls, [], 'Only pure framing and the required native close follow the completed read.');
  assert.equal(fs.existsSync(f.details), false);
});

test('native200 post-read refusals and delegated close faults keep primary and known receipt facts within 2048', { concurrency: false }, async t => {
  const f = fixture(t);
  const original = f.seed();
  const bytes = documentBytes(original.receipt);
  const closed = await call(f, pageArgs(f, original.requestId), { closeFault: true });
  assert.equal(closed.raw.exitCode, 1);
  oneRead(closed, original.requestId);
  assert.equal(closed.reply.error.code, 'STORE_CLOSE_FAILED');
  assert.equal(closed.reply.cleanupFailed, true);
  pageMatches(closed, f, original.requestId, bytes, 0);

  const wrongSnapshot = digest(documentBytes(f.seed({
    id: randomUUID(), requestId: randomUUID(), title: 'Another actual receipt',
  }).receipt));
  const primary = await call(f, pageArgs(f, original.requestId, { snapshot: wrongSnapshot }), { closeFault: true });
  assert.equal(primary.raw.exitCode, 1);
  oneRead(primary, original.requestId);
  assert.equal(primary.reply.error.code, 'REQUEST_SNAPSHOT_MISMATCH');
  assert.equal(primary.reply.cleanupFailed, true);
  assert.equal(primary.reply.committed, true);
  assert.equal(primary.reply.requestId, original.requestId);
  assert.equal(primary.reply.snapshot, digest(bytes));
  assert.equal(Object.hasOwn(primary.reply, 'chunk'), false);

  const missingKey = rawKey('M');
  const missing = await call(f, pageArgs(f, missingKey), { closeFault: true });
  assert.equal(missing.raw.exitCode, 1);
  oneRead(missing, missingKey);
  assert.equal(missing.reply.error.code, 'REQUEST_NOT_FOUND');
  assert.equal(missing.reply.cleanupFailed, true);
  assert.equal(missing.reply.requestId, missingKey);
  assert.equal(Object.hasOwn(missing.reply, 'committed'), false);
  assert.equal(Object.hasOwn(missing.reply, 'snapshot'), false);
  assert.equal(fs.existsSync(f.details), false);
});

test('the ordinary small request-show reply and its existing detail remain unchanged', { concurrency: false }, async t => {
  const f = fixture(t);
  const original = f.seed({ id: 'legacy-task', requestId: 'legacy-request', title: 'Small retained task' });
  const result = await call(f, ['request', 'show', original.requestId, '--project', f.root], { legacy: true });
  assert.equal(result.raw.exitCode, 0, result.raw.output);
  oneRead(result, original.requestId);
  assert.equal(result.reply.kind, 'committed-request');
  assert.equal(result.reply.requestId, original.requestId);
  assert.equal(result.reply.asOf, original.receipt.at);
  assert.equal(result.reply.eventSeq, original.receipt.result.eventSeq);
  assert.equal(result.reply.committed, true);
  assert.deepEqual(result.reply.target, original.receipt.result.target);
  assert.equal(result.reply.revision, original.receipt.result.revision);
  assert.equal(result.reply.actorId, original.receipt.result.actorId);
  assert.deepEqual(result.reply.result, original.receipt.result.result);
  assert.equal(Object.hasOwn(result.reply, 'task'), false,
    'The reader must not recreate a removed historical task snapshot.');
  assert.match(result.reply.detail, /^details:[0-9a-f-]{36}$/i);
  assert.equal(Object.hasOwn(result.reply, 'chunk'), false);
  const payload = path.join(f.details, result.reply.detail.slice('details:'.length) + '.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(payload, 'utf8')),
    { ok: true, kind: 'committed-request', asOf: original.receipt.at, ...original.receipt.result });
  const names = fs.readdirSync(f.details).sort();
  const contents = new Map(names.filter(name => fs.statSync(path.join(f.details, name)).isFile())
    .map(name => [name, fs.readFileSync(path.join(f.details, name))]));
  const explicit = await call(f, pageArgs(f, original.requestId));
  assert.equal(explicit.raw.exitCode, 0, explicit.raw.output);
  oneRead(explicit, original.requestId);
  pageMatches(explicit, f, original.requestId, documentBytes(original.receipt), 0);
  assert.deepEqual(fs.readdirSync(f.details).sort(), names);
  for (const [name, bytes] of contents) assert.deepEqual(fs.readFileSync(path.join(f.details, name)), bytes);
});

test('ordinary receipt lookup and explicit pages survive a missing configured artifact root', { concurrency: false }, async t => {
  const f = fixture(t, { artifactDirectory: true });
  const original = f.seed({
    id: 'artifact-root-task', requestId: 'artifact-root-receipt',
    title: 'Recover the native receipt without an unrelated artifact directory',
  });
  const bytes = documentBytes(original.receipt);
  const profileBytes = fs.readFileSync(f.profile.profileFile);
  const beforeTask = f.store.getTask(original.task.id);
  const beforeEvents = f.store.events({ limit: 1000 }).items;
  const dbBytes = fs.readFileSync(f.profile.dbPath);
  assert.deepEqual(JSON.parse(profileBytes).artifactRoots, ['configured-artifacts']);
  fs.rmdirSync(f.artifacts);
  assert.deepEqual(fs.readFileSync(f.profile.profileFile), profileBytes,
    'Only the owned configured directory is removed; the initialized profile is unchanged.');

  const legacy = await watchOwnedIO(f, () => call(f,
    ['request', 'show', original.requestId, '--project', f.root], { legacy: true }));
  assert.equal(legacy.result.raw.exitCode, 0, legacy.result.raw.output);
  assert.equal(legacy.result.reply.ok, true);
  oneRead(legacy.result, original.requestId);
  assert.deepEqual(legacy.result.seen.values[0], original.receipt);
  assert.equal(legacy.calls.some(item => item.path === f.artifacts), false,
    'Ordinary receipt lookup does not resolve an unrelated artifact root.');
  const summary = legacy.result.reply;
  assert.equal(summary.kind, 'committed-request');
  assert.equal(summary.requestId, original.requestId);
  assert.equal(summary.asOf, original.receipt.at);
  assert.equal(summary.eventSeq, original.receipt.result.eventSeq);
  assert.equal(summary.committed, true);
  assert.deepEqual(summary.target, original.receipt.result.target);
  assert.equal(summary.revision, original.receipt.result.revision);
  assert.equal(summary.actorId, original.receipt.result.actorId);
  assert.deepEqual(summary.result, original.receipt.result.result);
  assert.equal(Object.hasOwn(summary, 'task'), false,
    'The reader must not recreate a removed historical task snapshot.');
  assert.equal(Object.hasOwn(summary, 'chunk'), false);
  assert.match(summary.detail, /^details:[0-9a-f-]{36}$/i);
  const payload = path.join(f.details, summary.detail.slice('details:'.length) + '.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(payload, 'utf8')),
    { ok: true, kind: 'committed-request', asOf: original.receipt.at, ...original.receipt.result });
  const detailNames = fs.readdirSync(f.details).sort();
  const detailContents = new Map(detailNames.filter(name => fs.statSync(path.join(f.details, name)).isFile())
    .map(name => [name, fs.readFileSync(path.join(f.details, name))]));
  assert.deepEqual(f.store.getRequest(original.requestId), original.receipt);
  assert.deepEqual(f.store.getTask(original.task.id), beforeTask);
  assert.deepEqual(f.store.events({ limit: 1000 }).items, beforeEvents);
  assert.deepEqual(fs.readFileSync(f.profile.dbPath), dbBytes);
  assert.deepEqual(fs.readFileSync(f.profile.profileFile), profileBytes);

  const chunks = [];
  let offset = 0, snapshot, reachedEOF = false;
  for (let count = 0; count < 64; count++) {
    const observed = await watchOwnedIO(f, () => call(f,
      pageArgs(f, original.requestId, { offset, snapshot })));
    assert.equal(observed.result.raw.exitCode, 0, observed.result.raw.output);
    oneRead(observed.result, original.requestId);
    assert.deepEqual(observed.result.seen.values[0], original.receipt);
    assert.equal(observed.calls.some(item => item.path === f.artifacts), false,
      'Explicit receipt pages do not resolve an unrelated artifact root.');
    chunks.push(pageMatches(observed.result, f, original.requestId, bytes, offset));
    snapshot = observed.result.reply.snapshot;
    if (observed.result.reply.eof) { reachedEOF = true; break; }
    offset = observed.result.reply.nextOffset;
  }
  assert.equal(reachedEOF, true);
  assert.deepEqual(Buffer.concat(chunks), bytes);
  assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString('utf8')), original.receipt);
  assert.deepEqual(f.store.getRequest(original.requestId), original.receipt);
  assert.deepEqual(f.store.getTask(original.task.id), beforeTask);
  assert.deepEqual(f.store.events({ limit: 1000 }).items, beforeEvents);
  assert.deepEqual(fs.readFileSync(f.profile.dbPath), dbBytes);
  assert.deepEqual(fs.readFileSync(f.profile.profileFile), profileBytes);
  assert.equal(fs.existsSync(f.artifacts), false, 'The recovery reader must not recreate the configured directory.');
  assert.deepEqual(fs.readdirSync(f.details).sort(), detailNames,
    'Explicit receipt pages add no private detail files.');
  for (const [name, content] of detailContents) {
    assert.deepEqual(fs.readFileSync(path.join(f.details, name)), content,
      'Explicit receipt pages preserve every existing private detail.');
  }
});

test('explicit receipt pages preserve a closed DELETE authority through exact reconstruction and EOF', { concurrency: false }, async t => {
  const f = fixture(t);
  const original = f.seed({
    id: 'cold-delete-task', requestId: 'cold-delete-request',
    title: 'Retained receipt Ø😀 '.repeat(48),
  });
  const bytes = documentBytes(original.receipt);
  assert.ok(bytes.length > 512, 'The actual native receipt requires continuation pages.');

  // All writer handles close before changing this owned fixture to DELETE.
  f.store.close();
  f.handles.delete(f.store);
  assert.equal(f.handles.size, 0);
  const setup = new DatabaseSync(f.profile.dbPath, { allowExtension: false });
  try {
    assert.equal(setup.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
    assert.equal(setup.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete');
  } finally { setup.close(); }

  const journalMode = () => {
    const reader = new DatabaseSync(f.profile.dbPath, { readOnly: true, allowExtension: false });
    try { return reader.prepare('PRAGMA journal_mode').get().journal_mode; }
    finally { reader.close(); }
  };
  assert.equal(journalMode(), 'delete');
  assert.equal(fs.existsSync(f.profile.dbPath + '-wal'), false);
  assert.equal(fs.existsSync(f.profile.dbPath + '-shm'), false);
  const beforeAuthority = snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId);
  const retainedBefore = beforeAuthority.receipts.find(receipt => receipt.requestId === original.requestId);
  assert.ok(retainedBefore, 'The fixture contains the actual native committed receipt.');
  assert.deepEqual(retainedBefore, original.receipt.result);
  assert.equal(retainedBefore.digest, original.requestDigest);
  assert.equal(original.receipt.digest, original.requestDigest);
  for (const field of ['requestCanonical', 'request', 'task']) {
    assert.equal(Object.hasOwn(retainedBefore, field), false,
      'The native short receipt must not retain the original request or a task snapshot.');
  }
  const requestEventBefore = beforeAuthority.requestEvents.find(event => event.requestId === original.requestId);
  assert.deepEqual(requestEventBefore, {
    requestId: original.requestId, digest: original.requestDigest, operation: 'create',
    actorId: ACTOR.sessionUuid, at: original.receipt.at, eventSeq: original.receipt.result.eventSeq,
  }, 'The original request fingerprint is independently retained in the durable event index.');
  const databaseBytes = fs.readFileSync(f.profile.dbPath);
  const beforeTree = snapshotSqliteTree(f.root);

  const unchanged = () => {
    assert.equal(journalMode(), 'delete',
      'Explicit receipt paging must not persist a change from DELETE to WAL.');
    assert.deepEqual(fs.readFileSync(f.profile.dbPath), databaseBytes,
      'The persistent database bytes must remain exact after each page.');
    assert.equal(fs.existsSync(f.profile.dbPath + '-wal'), false);
    assert.equal(fs.existsSync(f.profile.dbPath + '-shm'), false);
    assert.deepEqual(snapshotSqliteTree(f.root), beforeTree,
      'Receipt paging must preserve every owned fixture path and file byte.');
  };
  const readPage = async query => {
    const control = budget();
    // No openStore override: this is the actual public CLI/default native path.
    const raw = await runCLI(pageArgs(f, original.requestId, query), {
      cwd: f.root, env: {}, operationContext: control.context,
    });
    assert.equal(raw.exitCode, 0, raw.output);
    assert.equal(typeof raw.output, 'string');
    assert.equal(raw.output.endsWith('\n'), true);
    assert.ok(Buffer.byteLength(raw.output, 'utf8') <= 2048, raw.output);
    const reply = JSON.parse(raw.output);
    assert.equal(reply.ok, true);
    return { raw, reply };
  };

  const chunks = [];
  let offset = 0, snapshot, reachedEOF = false;
  for (let count = 0; count < 128; count++) {
    const query = { offset, snapshot };
    // The first baseline call is unguarded: observe its real persistent effect,
    // rather than manufacture an SQL refusal before it can return its page.
    const result = count === 0
      ? await readPage(query)
      : await withSqliteReadOnlySQL(() => readPage(query));
    chunks.push(pageMatches(result, f, original.requestId, bytes, offset));
    unchanged();
    snapshot = result.reply.snapshot;
    if (result.reply.eof) { reachedEOF = true; break; }
    offset = result.reply.nextOffset;
  }
  assert.equal(reachedEOF, true, 'The finite native receipt must reach EOF.');
  assert.deepEqual(Buffer.concat(chunks), bytes);
  assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString('utf8')), original.receipt);

  const end = await withSqliteReadOnlySQL(() => readPage({ offset: bytes.length, snapshot }));
  assert.equal(pageMatches(end, f, original.requestId, bytes, bytes.length).length, 0);
  assert.equal(end.reply.eof, true);
  assert.equal(end.reply.nextOffset, null);
  unchanged();
  const afterAuthority = snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId);
  assert.deepEqual(afterAuthority, beforeAuthority,
    'Tasks, resources, events, native receipt and authority metadata remain unchanged.');
  const retainedAfter = afterAuthority.receipts.find(receipt => receipt.requestId === original.requestId);
  assert.deepEqual(retainedAfter, retainedBefore, 'Keep the complete short receipt and original request fingerprint.');
  unchanged();
});

function expiredReceipt(f, receipt, { remove = true } = {}) {
  const storeNow = Date.parse(receipt.expiresAt) + 1;
  if (remove) {
    // Actual native maintenance removes only this owned fixture's expired rows.
    const cleaner = createSqliteClient({ ...taskStoreOptions(f.profile), now: () => storeNow });
    try { assert.equal(cleaner.call('cleanupReceipts', { maxBatches: 4 }).error, null); }
    finally { cleaner.close(); }
  }
  const reader = openStore({ ...taskStoreOptions(f.profile), readOnly: true,
    initialize: false, now: () => storeNow });
  let evidence;
  try { evidence = reader.getRequestEvidence(receipt.requestId); }
  finally { reader.close(); }
  assert.equal(evidence.receipt, null);
  assert.equal(evidence.journalChecked, true);
  assert.equal(evidence.committed.digest, receipt.digest);
  assert.equal(evidence.committed.requestId, receipt.requestId);
  assert.equal(evidence.committed.source, remove ? 'event' : 'expired_receipt');
  return { evidence, storeNow };
}

function assertJournalRead(result, f, receipt, evidence, currentRevision, { page, closeFault = false } = {}) {
  oneRead(result, receipt.requestId);
  const reply = result.reply, original = receipt.result;
  assert.equal(result.raw.exitCode, 1);
  assert.equal(reply.ok, false);
  assert.equal(reply.kind, page ? 'request-receipt-error' : 'committed-request');
  assert.equal(reply.error.code, 'ALREADY_COMMITTED');
  assert.equal(reply.projectId, f.profile.projectId);
  assert.equal(reply.requestId, receipt.requestId);
  assert.deepEqual(reply.target, original.target);
  assert.equal(reply.actorId, original.actorId);
  assert.equal(reply.operation, original.operation);
  assert.equal(reply.asOf, original.at);
  assert.equal(reply.revision, original.revision);
  assert.equal(reply.eventSeq, original.eventSeq);
  assert.equal(reply.currentRevision, currentRevision);
  assert.equal(reply.committed, true);
  assert.equal(reply.replayed, false);
  assert.equal(reply.effect, 'committed');
  assert.equal(reply.retryable, false);
  assert.equal(reply.cleanupFailed === true, closeFault);
  assert.deepEqual(reply.error.details.committed, evidence.committed);
  assert.equal(reply.error.details.currentRevision, currentRevision);
  for (const key of ['task', 'taskId', 'result', 'chunk', 'snapshot', 'nextOffset',
    'totalBytes', 'detail', 'dispatched', 'intentCompared']) {
    assert.equal(Object.hasOwn(reply, key), false, 'A journal read must not synthesize ' + key + '.');
  }
  assert.equal(fs.existsSync(f.details), false, 'Journal recovery publishes no detail.');
}

function journalArgs(f, requestId, page) {
  return page ? pageArgs(f, requestId)
    : ['request', 'show', requestId, '--project', f.root];
}

test('ordinary and explicit readers retain the original task journal after native receipt cleanup', { concurrency: false }, async t => {
  const f = fixture(t);
  const original = f.seed({ id: 'journal-task', requestId: 'journal-request' });
  f.store.editTask(original.task.id, { title: 'Later current state' }, {
    actor: ACTOR, requestId: 'journal-later-edit', expectedRevision: original.task.revision,
    assignmentId: null, assignmentGeneration: original.task.assignmentGeneration,
  });
  const current = f.store.getTask(original.task.id);
  assert.notEqual(current.revision, original.receipt.result.revision);
  const { evidence, storeNow } = expiredReceipt(f, original.receipt);
  const before = snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId);
  const treeBefore = snapshotSqliteTree(f.root);
  assert.equal(before.receipts.some(receipt => receipt.requestId === original.requestId), false,
    'The actual old short body is physically absent.');
  for (const page of [false, true]) {
    // A read is project/key-scoped, not restricted to the historical author.
    const args = [...journalArgs(f, original.requestId, page),
      '--agent-id', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '--agent', 'Independent reader'];
    const result = await withSqliteReadOnlySQL(() => call(f, args, { storeNow, legacy: !page }));
    assertJournalRead(result, f, original.receipt, evidence, current.revision, { page });
    assert.deepEqual(snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId), before);
    assert.deepEqual(snapshotSqliteTree(f.root), treeBefore);
  }
});

test('expired role-policy history keeps its own target and original policy revision in both readers', { concurrency: false }, async t => {
  const role = { id: 'journal-policy-authority', title: 'Journal policy authority',
    capacity: 1, criticality: 'critical', scope: 'project', resource: null };
  const f = fixture(t, { nativeOptions: { rolePolicies: { [role.id]: role },
    rolePolicyAuthority: { roleIds: [role.id] } } });
  const created = f.store.createTask({ id: 'journal-policy-holder', role: role.id,
    title: 'Hold the real policy role', acceptance: 'Use current native authority.' },
  { actor: ACTOR, requestId: 'journal-policy-holder-create' });
  const holder = f.store.getTask(created.target.id);
  f.store.claimTask(holder.id, {}, { actor: ACTOR, requestId: 'journal-policy-holder-claim',
    expectedRevision: holder.revision, assignmentId: null,
    assignmentGeneration: holder.assignmentGeneration });
  const input = { upsert: [role], remove: [] }, requestId = 'journal-policy-seed';
  const result = f.store.updateRolePolicy(input,
    { actor: ACTOR, requestId, expectedPolicyRevision: null });
  const receipt = f.store.getRequest(requestId);
  assert.deepEqual(receipt.result, result);
  assert.deepEqual(result.target, { kind: 'role_policy', id: f.profile.projectId });
  assert.equal(result.digest, digest(Buffer.from(canonicalJSON({
    projectId: f.profile.projectId, operation: 'role_policy_update',
    actor: { ...ACTOR, role: null }, expectedPolicyRevision: null, input,
  }), 'utf8')));
  f.store.updateRolePolicy({ upsert: [{ ...role, title: 'A later current policy' }], remove: [] },
    { actor: ACTOR, requestId: 'journal-policy-later', expectedPolicyRevision: result.revision });
  const currentRevision = f.store.getRolePolicy({ roleIds: [] }).header.revision;
  assert.notEqual(currentRevision, result.revision);
  const { evidence, storeNow } = expiredReceipt(f, receipt);
  const before = snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId);
  const treeBefore = snapshotSqliteTree(f.root);
  for (const page of [false, true]) {
    const reply = await withSqliteReadOnlySQL(() => call(f, journalArgs(f, requestId, page),
      { storeNow, legacy: !page }));
    assertJournalRead(reply, f, receipt, evidence, currentRevision, { page });
    for (const key of ['policyRevision', 'roleCount', 'changedCount', 'removedCount']) {
      assert.equal(Object.hasOwn(reply.reply, key), false, 'An expired scalar body is unavailable: ' + key);
    }
    assert.deepEqual(snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId), before);
    assert.deepEqual(snapshotSqliteTree(f.root), treeBefore);
  }
});

test('known native expiry evidence survives the original deadline and a secondary close failure', { concurrency: false }, async t => {
  const f = fixture(t);
  const original = f.seed({ id: 'journal-deadline-task', requestId: 'journal-deadline-request' });
  const { evidence, storeNow } = expiredReceipt(f, original.receipt);
  const before = snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId);
  for (const page of [false, true]) for (const closeFault of [false, true]) {
    const control = budget();
    let originalError;
    const observed = await watchOwnedIO(f, () => call(f, journalArgs(f, original.requestId, page), {
      storeNow, legacy: !page, control, closeFault,
      afterReadError(error) {
        assert.ok(error instanceof StoreError);
        assert.equal(error.code, 'ALREADY_COMMITTED');
        originalError = error;
        control.expire();
      },
    }), control.expired);
    assert.ok(originalError);
    assertJournalRead(observed.result, f, original.receipt, evidence,
      original.receipt.result.revision, { page, closeFault });
    assert.equal(control.context.remainingMs(), 0);
    assert.deepEqual(observed.calls, [],
      'After the observed native error only pure framing and required close may run.');
    assert.deepEqual(snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId), before);
  }
});

test('readonly history does not promote forged or differently scoped ALREADY_COMMITTED errors', { concurrency: false }, async t => {
  const f = fixture(t);
  const original = f.seed({ id: 'journal-scope-task', requestId: 'journal-scope-request' });
  const { storeNow } = expiredReceipt(f, original.receipt);
  const before = snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId);
  const faults = [
    error => Object.assign(new Error('A labelled nonnominal adapter error.'), {
      name: 'StoreError', code: error.code, details: structuredClone(error.details) }),
    error => {
      const details = structuredClone(error.details);
      details.requestId = details.committed.requestId = 'another-original-request';
      return new StoreError(error.code, 'A labelled mismatched request result.', details);
    },
    error => {
      const details = structuredClone(error.details);
      details.committed.projectId = 'another-project';
      return new StoreError(error.code, 'A labelled mismatched project result.', details);
    },
    error => {
      const details = structuredClone(error.details);
      details.committed.target.kind = 'unsupported-kind';
      return new StoreError(error.code, 'A labelled invalid native target result.', details);
    },
  ];
  for (const page of [false, true]) for (const readFailure of faults) {
    const result = await withSqliteReadOnlySQL(() => call(f, journalArgs(f, original.requestId, page),
      { storeNow, legacy: !page, readFailure, closeFault: true }));
    oneRead(result, original.requestId);
    assert.equal(result.raw.exitCode, 1);
    assert.equal(result.reply.requestId, original.requestId);
    assert.equal(result.reply.projectId, f.profile.projectId);
    assert.equal(result.reply.cleanupFailed, true);
    assert.equal(result.reply.error.code, 'ALREADY_COMMITTED');
    assert.equal(Object.hasOwn(result.reply.error, 'details'), false,
      'Unvalidated foreign evidence must not leak through a generic error body.');
    for (const key of ['committed', 'target', 'taskId', 'revision', 'eventSeq',
      'currentRevision', 'replayed', 'effect', 'retryable', 'detail', 'dispatched', 'intentCompared']) {
      assert.equal(Object.hasOwn(result.reply, key), false, 'Unvalidated evidence cannot establish ' + key);
    }
    assert.deepEqual(snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId), before);
    assert.equal(fs.existsSync(f.details), false);
  }
});

test('an expired eventless renewal retains actual null eventSeq without inventing a journal event', { concurrency: false }, async t => {
  const f = fixture(t);
  const original = f.seed({ id: 'journal-renew-task', requestId: 'journal-renew-create' });
  f.store.claimTask(original.task.id, {}, { actor: ACTOR, requestId: 'journal-renew-claim',
    expectedRevision: original.task.revision, assignmentId: null,
    assignmentGeneration: original.task.assignmentGeneration });
  const held = f.store.getTask(original.task.id);
  assert.equal(Number.isSafeInteger(held.assignment.renewalNumber), true);
  const requestId = 'journal-renew-receipt';
  const renewed = f.store.renewTask(held.id, {
    progress: 'Actual native checkpoint', evidence: 'fixture:renewal-evidence',
    nextAction: 'Read the existing short renewal result.',
  }, { actor: ACTOR, requestId, expectedRevision: held.revision,
    assignmentId: held.assignment.id, assignmentGeneration: held.assignmentGeneration,
    expectedRenewalNumber: held.assignment.renewalNumber },
  { outcomeContext: { priorDispatch: 'none' } });
  assert.equal(renewed.eventSeq, null);
  assert.equal(renewed.revision, held.revision);
  const receipt = f.store.getRequest(requestId);
  assert.deepEqual(receipt.result, renewed);
  const { evidence, storeNow } = expiredReceipt(f, receipt, { remove: false });
  assert.equal(evidence.committed.eventSeq, null);
  const before = snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId);
  assert.equal(before.receipts.some(value => value.requestId === requestId), true,
    'This control observes the expired row before maintenance; no permanent event is invented.');
  assert.equal(before.requestEvents.some(value => value.requestId === requestId), false);
  for (const page of [false, true]) {
    const result = await withSqliteReadOnlySQL(() => call(f, journalArgs(f, requestId, page),
      { storeNow, legacy: !page }));
    assertJournalRead(result, f, receipt, evidence, held.revision, { page });
    assert.equal(result.reply.eventSeq, null);
    assert.equal(Object.hasOwn(result.reply, 'result'), false,
      'Expired renewal number/expiry/checkpoint scalars are not reconstructed.');
    assert.deepEqual(snapshotSqliteAuthority(f.profile.dbPath, f.profile.projectId), before);
  }
});
