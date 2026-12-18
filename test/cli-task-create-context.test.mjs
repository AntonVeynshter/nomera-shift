import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { runCLI } from '../src/cli.mjs';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';
import { snapshotSqliteAuthority } from './support/sqlite-readonly.mjs';

const ACTOR = { sessionUuid: 'c778993b-2119-4d08-ba88-c534f1395f0c', name: 'Create context fixture' };
const sha = value => createHash('sha256').update(value).digest('hex');

function budget() {
  let remaining = 60000;
  const operationContext = { remainingMs() {
    assert.equal(this, operationContext);
    return remaining;
  } };
  return { operationContext, expire() { remaining = 0; } };
}

function fixture(t, kind) {
  const parent = process.env.NOMERA_SHIFT_TEST_TMP_ROOT || os.tmpdir();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-cli-create-context-')));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    assert.equal(fs.existsSync(root), false);
  });
  const profile = initializeProject(root, { id: 'cli-create-context' });
  const settings = taskStoreOptions(profile);
  assert.equal(settings.adapter, 'sqlite');
  openStore({ ...settings, initialize: true }).close();
  assert.equal(fs.readFileSync(settings.dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const manifestFile = path.join(root, 'manifest.json');
  const targetDirectory = path.join(root, 'future-installed');
  if (kind === 'deployment') {
    // Creating a task pins an inventory; its installation target need not exist.
    const expected = Buffer.from('Future fixture installation.\n');
    const manifest = JSON.stringify({ files: [{ path: 'app.txt', bytes: expected.length, sha256: sha(expected) }] });
    fs.writeFileSync(manifestFile, manifest);
    const selected = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    selected.deployments = { game: { root: 'future-installed',
      manifest: { path: 'manifest.json', sha256: sha(manifest) } } };
    fs.writeFileSync(profileFile, JSON.stringify(selected) + '\n');
  }
  assert.equal(fs.existsSync(targetDirectory), false);
  const read = work => {
    const store = openStore({ ...settings, readOnly: true });
    try { return work(store); } finally { store.close(); }
  };
  const id = 'create-budget-' + kind;
  const snapshot = () => snapshotSqliteAuthority(settings.dbPath, settings.projectId);
  const call = async (control, requestId, { target = root, expireAfterFreshReceipt = false } = {}) => {
    const calls = { opens: 0, closes: 0, receipts: 0, freshReceipts: 0, creates: 0 };
    let storeContext;
    const result = await runCLI(['task', 'create', '--project', target,
      '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name, '--request-id', requestId,
      '--id', id, '--title', 'Retain the create caller context', '--acceptance', 'Preserve the agreed criterion.',
      ...(kind === 'deployment' ? ['--deployment', 'game'] : [])], {
      cwd: root, env: {}, operationContext: control.operationContext,
      openStore(options) {
        calls.opens++;
        storeContext = options.operationContext;
        const store = openStore(options);
        const getEvidence = store.getRequestEvidence.bind(store), createTask = store.createTask.bind(store);
        const close = store.close.bind(store);
        store.getRequestEvidence = (...args) => {
          calls.receipts++;
          const evidence = getEvidence(...args);
          if (evidence.receipt === null && evidence.committed === null) {
            calls.freshReceipts++;
            if (expireAfterFreshReceipt) control.expire();
          }
          return evidence;
        };
        store.createTask = (...args) => { calls.creates++; return createTask(...args); };
        store.close = (...args) => { calls.closes++; return close(...args); };
        return store;
      },
    });
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    return { exitCode: result.exitCode, value: JSON.parse(result.output), calls, storeContext };
  };
  const removeDeploymentMapping = () => {
    const selected = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
    delete selected.deployments;
    fs.writeFileSync(profileFile, JSON.stringify(selected) + '\n');
    fs.rmSync(manifestFile);
  };
  return { root, id, manifestFile, targetDirectory, snapshot, read, call, removeDeploymentMapping };
}

// Observe real I/O only; no discovery result, file bytes or SQLite result is replaced.
function observeProjectIO(t, root) {
  const calls = [], restores = [];
  let active = true;
  const install = (object, key) => {
    const original = object[key];
    const observed = t.mock.method(object, key, (...args) => {
      const file = typeof args[0] === 'string' ? path.resolve(args[0]) : null;
      if (file === root || file?.startsWith(root + path.sep)) calls.push({ method: key, file });
      return Reflect.apply(original, object, args);
    });
    restores.push(() => observed.mock.restore());
  };
  for (const key of ['existsSync', 'accessSync', 'openSync', 'readFileSync', 'statSync', 'lstatSync']) install(fs, key);
  install(fs.realpathSync, 'native');
  syncBuiltinESMExports();
  const stop = () => {
    if (!active) return;
    active = false;
    for (const restore of restores.reverse()) restore();
    syncBuiltinESMExports();
  };
  t.after(stop);
  return { calls, stop };
}

function observeManifest(t, file, control) {
  const descriptors = new Set(), restores = [];
  const observed = { opens: 0, reads: 0, bytes: 0, closes: 0, closedDescriptor: false };
  const originalOpen = fs.openSync, originalRead = fs.readSync;
  const originalClose = fs.closeSync, originalStat = fs.fstatSync;
  const install = (key, replacement) => {
    const mock = t.mock.method(fs, key, replacement);
    restores.push(() => mock.mock.restore());
  };
  install('openSync', function (name, ...args) {
    const descriptor = originalOpen.call(this, name, ...args);
    if (typeof name === 'string' && path.resolve(name) === file) {
      descriptors.add(descriptor);
      observed.opens++;
    }
    return descriptor;
  });
  install('readSync', function (...args) {
    const count = originalRead.apply(this, args);
    if (descriptors.has(args[0])) {
      observed.reads++;
      observed.bytes += count;
      // The first real positive read completes. Only the subsequent work must stop.
      if (count > 0) control.expire();
    }
    return count;
  });
  install('closeSync', function (descriptor) {
    const tracked = descriptors.has(descriptor);
    const result = originalClose.call(this, descriptor);
    if (tracked) {
      descriptors.delete(descriptor);
      observed.closes++;
      try { originalStat(descriptor); }
      catch (error) {
        if (error.code !== 'EBADF') throw error;
        observed.closedDescriptor = true;
      }
    }
    return result;
  });
  let active = true;
  const stop = () => {
    if (!active) return;
    active = false;
    for (const restore of restores.reverse()) restore();
    syncBuiltinESMExports();
  };
  syncBuiltinESMExports();
  t.after(stop);
  return { observed, descriptors, stop };
}

for (const kind of ['manual', 'deployment']) {
  test(kind + ' create retains one caller context through native success and exact replay', async t => {
    const f = fixture(t, kind), requestId = randomUUID(), control = budget();
    const result = await f.call(control, requestId);
    assert.equal(result.exitCode, 0, JSON.stringify(result.value));
    assert.equal(result.value.ok, true);
    assert.equal(result.storeContext, control.operationContext);
    assert.deepEqual(result.calls, { opens: 1, closes: 1, receipts: 1, freshReceipts: 1, creates: 1 });
    const recorded = f.read(store => store.getTask(f.id));
    const receipt = f.read(store => store.getRequest(requestId));
    assert.equal(recorded.revision, 1);
    assert.equal(recorded.state, 'open');
    assert.equal(recorded.acceptance.criterion.type, kind === 'deployment' ? 'deployment-manifest' : 'manual');
    assert.equal(receipt.result.operation, 'create');
    assert.equal(receipt.result.target.id, f.id);
    assert.equal(receipt.result.revision, recorded.revision);
    assert.equal(result.value.digest, receipt.result.digest);
    assert.equal(result.value.replayed, false);
    assert.equal(receipt.result.eventSeq, result.value.eventSeq);
    assert.equal(fs.existsSync(f.targetDirectory), false);
    const after = f.snapshot();
    if (kind === 'deployment') f.removeDeploymentMapping();
    const replayControl = budget();
    const replay = await f.call(replayControl, requestId);
    assert.equal(replay.exitCode, 0, JSON.stringify(replay.value));
    assert.equal(replay.value.replayed, true);
    assert.equal(replay.storeContext, replayControl.operationContext);
    assert.deepEqual(replay.calls, { opens: 1, closes: 1, receipts: 1, freshReceipts: 0, creates: 1 });
    assert.equal(replay.value.target.id, f.id);
    assert.equal(replay.value.digest, receipt.result.digest);
    assert.deepEqual(replay.value.result, receipt.result.result);
    assert.equal(replay.value.eventSeq, result.value.eventSeq);
    assert.deepEqual(f.read(store => store.getRequest(requestId)), receipt);
    assert.deepEqual(f.snapshot(), after, 'Exact replay retains every original task, resource, event, receipt and metadata field.');
  });

  for (const project of ['existing', 'missing']) {
    test(kind + ' create refuses an expired caller before ' + project + ' project discovery', async t => {
      const f = fixture(t, kind), requestId = randomUUID(), control = budget();
      const before = f.snapshot();
      control.expire();
      const io = observeProjectIO(t, f.root);
      let result;
      try {
        result = await f.call(control, requestId,
          { target: project === 'existing' ? f.root : path.join(f.root, 'missing-project') });
      } finally { io.stop(); }
      assert.equal(result.exitCode, 1, JSON.stringify(result.value));
      assert.equal(result.value.error.code, 'RUN_DEADLINE_EXCEEDED', JSON.stringify(result.value));
      assert.deepEqual(result.calls, { opens: 0, closes: 0, receipts: 0, freshReceipts: 0, creates: 0 });
      assert.deepEqual(io.calls, [], 'An expired caller must not inspect either selected project path.');
      assert.equal(f.read(store => store.getRequest(requestId)), null);
      assert.deepEqual(f.snapshot(), before);
    });
  }

  test(kind + ' create retains expiry after a real fresh receipt read without committing', async t => {
    const f = fixture(t, kind), requestId = randomUUID(), control = budget();
    const before = f.snapshot();
    const result = await f.call(control, requestId, { expireAfterFreshReceipt: true });
    assert.equal(result.exitCode, 1, JSON.stringify(result.value));
    assert.equal(result.value.error.code, 'RUN_DEADLINE_EXCEEDED', JSON.stringify(result.value));
    assert.equal(result.storeContext, control.operationContext);
    assert.equal(result.calls.opens, 1);
    assert.equal(result.calls.closes, 1);
    assert.equal(result.calls.receipts, 1);
    assert.equal(result.calls.freshReceipts, 1);
    assert.equal(f.read(store => store.getRequest(requestId)), null);
    assert.deepEqual(f.snapshot(), before, 'The genuine fresh lookup must not lead to a durable effect after expiry.');
  });
}

test('deployment create stops at its first real manifest read under the original caller context', async t => {
  const f = fixture(t, 'deployment'), requestId = randomUUID(), control = budget();
  const before = f.snapshot();
  const manifestBytes = fs.statSync(f.manifestFile).size;
  const io = observeManifest(t, f.manifestFile, control);
  let result;
  try { result = await f.call(control, requestId); }
  finally { io.stop(); }
  t.diagnostic(JSON.stringify({ calls: result.calls, manifest: io.observed,
    sameContext: result.storeContext === control.operationContext, error: result.value.error?.code ?? null }));
  assert.equal(result.exitCode, 1, JSON.stringify(result.value));
  assert.equal(result.value.error.code, 'RUN_DEADLINE_EXCEEDED', JSON.stringify(result.value));
  assert.equal(result.storeContext, control.operationContext);
  assert.deepEqual(result.calls, { opens: 1, closes: 1, receipts: 1, freshReceipts: 1, creates: 0 });
  assert.equal(io.descriptors.size, 0);
  assert.ok(io.observed.bytes > 0, 'Expire only after a real positive manifest read.');
  assert.equal(f.read(store => store.getRequest(requestId)), null);
  assert.deepEqual(f.snapshot(), before);
  // A Store-only fix can return the same deadline error after rereading the entire
  // manifest. These counts require the existing criterion helper to share the budget.
  assert.deepEqual(io.observed,
    { opens: 1, reads: 1, bytes: manifestBytes, closes: 1, closedDescriptor: true });
});
