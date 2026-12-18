import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadProject as loadFoundation, discoverProject, initializeProject,
  initializeSourceProject, taskStoreOptions } from '../src/profile.mjs';
import { loadProject, taskStoreOptions as composedTaskStoreOptions } from '../src/profile-composition.mjs';
import { requireExecutionBudget } from '../src/execution-context.mjs';
import { readSourcePage } from '../src/source-read.mjs';
import { readUsageOutcomes } from '../src/usage-outcomes.mjs';

function fixture(t, overrides = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-profile-foundation-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  const value = { schemaVersion: 1, projectId: 'profile-foundation',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite' }, artifactRoots: ['.'], ...overrides };
  const file = path.join(root, '.nomera-shift', 'profile.json');
  const save = () => fs.writeFileSync(file, JSON.stringify(value));
  save();
  return { root, file, value, save };
}

test('profile load returns an immutable snapshot at the exact 64 KiB limit', t => {
  const f = fixture(t, { optional: { labels: ['a'] }, padding: '' });
  f.value.padding = 'p'.repeat(65536 - Buffer.byteLength(JSON.stringify(f.value)));
  f.save();
  assert.equal(fs.statSync(f.file).size, 65536);
  const loaded = loadFoundation(f.root);
  for (const value of [loaded, loaded.storage, loaded.artifactRoots, loaded.optional, loaded.optional.labels])
    assert.equal(Object.isFrozen(value), true);
  assert.throws(() => { loaded.optional.labels.push('b'); }, TypeError);
  f.value.optional.labels.push('changed-on-disk'); f.value.padding = ''; f.save();
  assert.deepEqual(loaded.optional.labels, ['a']);
  const next = loadFoundation(f.root);
  assert.deepEqual(next.optional.labels, ['a', 'changed-on-disk']);
  fs.writeFileSync(f.file, Buffer.alloc(65537, 32));
  assert.throws(() => loadFoundation(f.root), { code: 'JSON_FILE_INVALID' });
});

test('requested profile capabilities isolate optional validation failures', t => {
  const f = fixture(t, { roles: [{ id: 'bad', capacity: 0 }], outbox: [],
    sourceRead: { roots: ['.'] }, acceptance: { manualReviewerSessionIds: null } });
  const source = loadProject(f.root, { purpose: 'source' });
  assert.deepEqual(source.sourceRead, { roots: ['.'] });
  assert.equal(Object.hasOwn(source, 'helperPath'), false);
  assert.throws(() => loadProject(f.root, { capability: 'roles' }),
    { code: 'INVALID_ROLE_REGISTRY' });
  assert.throws(() => loadProject(f.root, { capability: 'outbox' }),
    { code: 'OUTBOX_PROFILE_INVALID' });
  f.value.roles = []; f.value.acceptance = {}; f.value.sourceRead = { roots: [] }; f.save();
  const task = loadProject(f.root);
  assert.deepEqual(task.roles, []);
  assert.throws(() => loadProject(f.root, { purpose: 'source' }), { code: 'SOURCE_READ_PROFILE_INVALID' });
  const doctor = loadProject(f.root, { purpose: 'doctor', validateCapabilityProfiles: false });
  assert.deepEqual(doctor.sourceRead, { roots: [] });
  assert.equal(Object.hasOwn(doctor, 'helperPath'), false);
});

test('SQLite file selection never reinterprets the legacy directory or opens a database', t => {
  const f = fixture(t, { storage: { adapter: 'sqlite', file: 'coordination.sqlite' } });
  const loaded = loadProject(f.root);
  const dbPath = path.join(f.root, '.nomera-shift', 'coordination.sqlite');
  assert.equal(loaded.dbPath, dbPath);
  assert.equal(fs.existsSync(dbPath), false);
  const { operationContext, ...storageOptions } = taskStoreOptions(loaded);
  assert.deepEqual(storageOptions, { kind: undefined, adapter: 'sqlite', dbPath, projectId: f.value.projectId });
  assert.equal(typeof operationContext.remainingMs, 'function');
  f.value.storage = { adapter: 'sqlite', directory: 'beads' }; f.save();
  assert.throws(() => loadFoundation(f.root), { code: 'STORAGE_PATH_INVALID' });
  f.value.storage = { adapter: 'beads', directory: 'legacy-data' }; f.save();
  assert.throws(() => loadFoundation(f.root), { code: 'STORAGE_ADAPTER_UNSUPPORTED' });
  f.value.storage = { adapter: 'sqlite', file: '.' }; f.save();
  assert.throws(() => loadFoundation(f.root), { code: 'STORAGE_PATH_INVALID' });
});

test('task projection retains the original profile budget without serializing or renewing it', t => {
  const f = fixture(t, { storage: { adapter: 'sqlite', file: 'coordination.sqlite' } });
  let remaining = 123;
  const context = { remainingMs: () => remaining };
  const profiles = [
    loadFoundation(f.root, { operationContext: context }),
    loadProject(f.root, { operationContext: context }),
    discoverProject(f.root, f.root, { operationContext: context }),
  ];
  const initRoot = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-sqlite-init-'));
  t.after(() => fs.rmSync(initRoot, { recursive: true, force: true }));
  const initialized = initializeProject(initRoot, { id: 'sqlite-init', operationContext: context });
  profiles.push(initialized);
  assert.deepEqual(initialized.storage, { adapter: 'sqlite', file: 'coordination.sqlite' });
  assert.equal(fs.existsSync(initialized.dbPath), false);
  for (const profile of profiles) {
    assert.equal(Object.isFrozen(profile), true);
    assert.equal(Object.hasOwn(profile, 'operationContext'), false);
    assert.equal(JSON.stringify(profile).includes('operationContext'), false);
    assert.equal(taskStoreOptions(profile).operationContext, context);
  }
  remaining = 7;
  for (const profile of profiles) assert.equal(requireExecutionBudget(taskStoreOptions(profile).operationContext), 7);
  remaining = 0;
  for (const profile of profiles) {
    const options = taskStoreOptions(profile);
    assert.equal(options.operationContext, context);
    assert.throws(() => requireExecutionBudget(options.operationContext), { code: 'RUN_DEADLINE_EXCEEDED' });
  }
});

test('retired storage adapters refuse without opening or reinterpreting their paths', t => {
  const f = fixture(t, { storage: { adapter: 'beads', directory: 'legacy-data' } });
  for (const load of [loadFoundation, loadProject]) {
    assert.throws(() => load(f.root), { code: 'STORAGE_ADAPTER_UNSUPPORTED' });
    assert.throws(() => load(f.root, { purpose: 'source' }), { code: 'STORAGE_ADAPTER_UNSUPPORTED' });
    assert.throws(() => load(f.root, { purpose: 'doctor' }), { code: 'STORAGE_ADAPTER_UNSUPPORTED' });
  }
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.nomera-shift')), ['profile.json']);
});

test('ambiguous project discovery retains complete paths and explicit selection wins', t => {
  const f = fixture(t), nested = path.join(f.root, 'nested');
  fs.mkdirSync(path.join(nested, '.nomera-shift'), { recursive: true });
  fs.writeFileSync(path.join(nested, '.nomera-shift', 'profile.json'), JSON.stringify({ ...f.value, projectId: 'nested' }));
  assert.throws(() => discoverProject(nested), error => {
    assert.equal(error.code, 'AMBIGUOUS_PROJECT');
    assert.deepEqual(error.details, { candidates: [nested, f.root], totalCandidates: 2, omittedCandidates: 0 });
    return true;
  });
  assert.equal(discoverProject(nested, f.root).projectId, f.value.projectId);
  assert.equal(discoverProject(nested, nested).projectId, 'nested');
});

test('project IDs preserve the ASCII domain and reject trailing line terminators', t => {
  const f = fixture(t);
  for (const suffix of ['\n', '\r', '\u2028', '\u2029']) {
    f.value.projectId = 'valid' + suffix; f.save();
    assert.throws(() => loadFoundation(f.root), { code: 'INVALID_PROJECT_ID' });
  }
  f.value.projectId = 'A-._:9'; f.save();
  assert.equal(loadFoundation(f.root).projectId, 'A-._:9');
});

test('an exhausted profile context refuses discovery, loading and initialization before I/O', t => {
  const f = fixture(t), context = { remainingMs: () => 0 };
  const native = fs.realpathSync.native;
  let calls = 0;
  fs.realpathSync.native = () => { calls += 1; throw new Error('No I/O is admitted'); };
  try {
    for (const invoke of [
      () => loadFoundation(f.root, { operationContext: context }),
      () => discoverProject(f.root, undefined, { operationContext: context }),
      () => initializeProject(f.root, { operationContext: context }),
      () => initializeSourceProject(f.root, { operationContext: context }),
    ]) assert.throws(invoke, { code: 'RUN_DEADLINE_EXCEEDED' });
  } finally { fs.realpathSync.native = native; }
  assert.equal(calls, 0);
});

test('the same profile budget is checked after each synchronous filesystem phase', t => {
  const f = fixture(t), native = fs.realpathSync.native;
  let remaining = 30000, calls = 0;
  const context = { remainingMs: () => remaining };
  fs.realpathSync.native = function (...args) {
    const result = native.apply(this, args);
    calls += 1; remaining = 0;
    return result;
  };
  try { assert.throws(() => loadFoundation(f.root, {}, { operationContext: context }), { code: 'RUN_DEADLINE_EXCEEDED' }); }
  finally { fs.realpathSync.native = native; }
  assert.equal(calls, 1);
});

test('initialization retains the known publication when its original budget expires after rename', t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-profile-published-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, '.nomera-shift', 'profile.json'), rename = fs.renameSync;
  let remaining = 30000;
  const context = { remainingMs: () => remaining };
  fs.renameSync = function (from, to) {
    const result = rename.call(this, from, to);
    if (to === file) remaining = 0;
    return result;
  };
  try {
    assert.throws(() => initializeSourceProject(root, { id: 'published' }, { operationContext: context }), error => {
      assert.equal(error.code, 'RUN_DEADLINE_EXCEEDED');
      assert.equal(error.details.effect, 'committed');
      assert.equal(error.details.published, true);
      assert.equal(error.result.profileFile, file);
      assert.equal(error.result.publication.published, true);
      return true;
    });
  } finally { fs.renameSync = rename; }
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { schemaVersion: 1, kind: 'source-only', projectId: 'published' });
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['profile.json']);
  assert.throws(() => initializeSourceProject(root), { code: 'PROJECT_ALREADY_INITIALIZED' });
});


test('source reads remain available when an unrelated SQLite database path names a directory', t => {
  const f = fixture(t, { storage: { adapter: 'sqlite', file: 'tasks.sqlite' },
    sourceRead: { roots: ['src'] } });
  const sourceRoot = path.join(f.root, 'src'), sourceFile = path.join(sourceRoot, 'example.txt');
  fs.mkdirSync(sourceRoot);
  const text = 'source capability stays readable\n';
  fs.writeFileSync(sourceFile, text);
  const profileBefore = fs.readFileSync(f.file, 'utf8');
  const read = () => readSourcePage(loadProject(f.root, { purpose: 'source' }),
    { path: 'src/example.txt' });
  assert.equal(read().chunk, text);
  const dbPath = path.join(f.root, '.nomera-shift', 'tasks.sqlite');
  fs.mkdirSync(dbPath);
  assert.equal(read().chunk, text);
  assert.throws(() => loadProject(f.root), { code: 'STORAGE_PATH_INVALID' });
  assert.deepEqual(fs.readdirSync(dbPath), []);
  assert.equal(fs.readFileSync(sourceFile, 'utf8'), text);
  assert.equal(fs.readFileSync(f.file, 'utf8'), profileBefore);
  f.value.storage.file = '../outside.sqlite'; f.save();
  assert.throws(() => loadProject(f.root, { purpose: 'source' }), { code: 'STORAGE_PATH_INVALID' });
});

test('composed task options clean only their loaded profile after mutable activity', async t => {
  const f = fixture(t), other = fixture(t, { projectId: 'other-detail-owner' });
  const context = { remainingMs: () => 30000 };
  const profile = loadProject(f.root, { operationContext: context });
  const options = composedTaskStoreOptions(profile);
  const { cleanupDetails, ...base } = options;
  assert.equal(typeof cleanupDetails, 'function');
  assert.deepEqual(base, taskStoreOptions(profile));
  assert.equal(base.operationContext, context);
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.nomera-shift')), ['profile.json']);
  assert.equal(fs.existsSync(profile.dbPath), false);

  const files = [f, other].map(value => {
    const directory = path.join(value.root, '.nomera-shift', 'details');
    fs.mkdirSync(directory);
    const file = path.join(directory, '11111111-1111-4111-8111-111111111111.json');
    fs.writeFileSync(file, '{}\n');
    const expired = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(file, expired, expired);
    return file;
  });
  const { openStore } = await import('../src/store.mjs');
  let connection;
  const observed = [];
  const storeOptions = { ...options, cleanupDetails(args) {
    const observation = { args, connection };
    observed.push(observation);
    observation.result = cleanupDetails(args);
    return observation.result;
  } };
  const initialized = openStore({ ...storeOptions, initialize: true });
  initialized.close();
  assert.equal(observed.length, 0, 'Initialization must not acquire an activity cleanup pass');
  assert.equal(fs.existsSync(files[0]), true);
  // Use the same cold-authority setup as cli-cold-sqlite-reads.test.mjs.
  const { DatabaseSync } = await import('node:sqlite');
  const cold = new DatabaseSync(profile.dbPath, { allowExtension: false });
  try {
    assert.equal(cold.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy, 0);
    assert.equal(cold.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete');
  } finally { cold.close(); }
  const dbBefore = fs.readFileSync(profile.dbPath);
  const namesBefore = fs.readdirSync(path.join(f.root, '.nomera-shift')).sort();
  const reader = openStore({ ...storeOptions, initialize: false, readOnly: true });
  try { assert.throws(() => reader.getTask('missing'), { code: 'TASK_NOT_FOUND' }); }
  finally { reader.close(); }
  assert.equal(observed.length, 0, 'Read-only activity must not invoke detail cleanup');
  assert.deepEqual(fs.readFileSync(profile.dbPath), dbBefore);
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.nomera-shift')).sort(), namesBefore);
  assert.equal(fs.readFileSync(files[0], 'utf8'), '{}\n');

  try {
    connection = openStore({ ...storeOptions, initialize: false });
    assert.equal(observed.length, 1, 'The mutable constructor must receive the trusted cleanup adapter');
    assert.equal(observed[0].connection, undefined, 'Cleanup must not depend on the not-yet-assigned Store');
    assert.equal(observed[0].args.operationContext, context);
    assert.equal(observed[0].args.batchSize, 128);
    assert.equal(observed[0].result.removed, 1);
    assert.equal(observed[0].result.hasMore, false);
    assert.equal(Number.isSafeInteger(observed[0].result.remainingBytes), true);
    assert.equal(fs.existsSync(files[0]), false);
    assert.equal(fs.readFileSync(files[1], 'utf8'), '{}\n');
  } finally { connection?.close(); }
});

test('composed detail cleanup preserves the callback budget and original failure before filesystem work', t => {
  const f = fixture(t);
  const profileContext = { remainingMs: () => 30000 };
  const profile = loadProject(f.root, { operationContext: profileContext });
  const options = composedTaskStoreOptions(profile);
  assert.equal(options.operationContext, profileContext);
  const original = new Error('original callback budget failure');
  const native = fs.lstatSync;
  let calls = 0;
  fs.lstatSync = () => { calls++; throw new Error('No filesystem phase is admitted'); };
  try {
    assert.throws(() => options.cleanupDetails({
      operationContext: { remainingMs: () => 0 }, batchSize: 1,
    }), { code: 'RUN_DEADLINE_EXCEEDED' });
    assert.throws(() => options.cleanupDetails({
      operationContext: { remainingMs() { throw original; } }, batchSize: 1,
    }), error => error === original);
  } finally { fs.lstatSync = native; }
  assert.equal(calls, 0);
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.nomera-shift')), ['profile.json']);
});

test('G write admission survives real profile loading without defaulting or activating transport', t => {
  const f = fixture(t), context = { remainingMs: () => 30000 };
  const transport = { endpoint: 'profile-g-endpoint', scope: 'profile-g-scope',
    queueDirectory: 'queue-not-created', markerPath: 'marker-not-created' };
  for (const launch of [undefined, false, true]) {
    const admission = { strategy: 'g', transport: { ...transport,
      ...(launch === undefined ? {} : { launch }) } };
    f.value.storage.writeAdmission = admission; f.save();
    const before = fs.readFileSync(f.file, 'utf8');
    for (const capability of ['task', 'roles']) {
      for (const load of [loadFoundation, loadProject]) {
        const loaded = load(f.root, { capability, operationContext: context });
        for (const select of [taskStoreOptions, composedTaskStoreOptions]) {
          const options = select(loaded);
          assert.deepEqual(options.writeAdmission, admission);
          assert.equal(options.writeAdmission, loaded.storage.writeAdmission);
          assert.equal(options.operationContext, context);
          assert.equal(Object.isFrozen(options.writeAdmission), true);
          assert.equal(Object.isFrozen(options.writeAdmission.transport), true);
          assert.equal(Object.hasOwn(options.writeAdmission.transport, 'launch'), launch !== undefined);
        }
      }
    }
    assert.equal(fs.readFileSync(f.file, 'utf8'), before);
    assert.deepEqual(fs.readdirSync(path.join(f.root, '.nomera-shift')), ['profile.json']);
    assert.deepEqual(fs.readdirSync(f.root), ['.nomera-shift']);
  }
});

test('selected G profile rejects malformed native configuration before storage or transport activity', t => {
  const f = fixture(t);
  const transport = { endpoint: 'endpoint', scope: 'scope',
    queueDirectory: 'queue', markerPath: 'marker' };
  const admission = { strategy: 'g', transport };
  const invalid = [
    null, [], 'g', {}, { ...admission, strategy: 'current' },
    { ...admission, extra: true }, { strategy: 'g', transport: null },
    { strategy: 'g', transport: [] }, { strategy: 'g', transport: {} },
    ...[
      { endpoint: '' }, { scope: '' }, { queueDirectory: 12 }, { markerPath: null },
      { endpoint: 'endpoint\u0000suffix' }, { scope: '\ud800' },
      { scope: '\ud83c\udf3f'.repeat(257) }, { launch: 'true' }, { extra: true },
    ].map(change => ({ strategy: 'g', transport: { ...transport, ...change } })),
  ];
  for (const writeAdmission of invalid) {
    f.value.storage.writeAdmission = writeAdmission; f.save();
    const before = fs.readFileSync(f.file, 'utf8');
    for (const capability of ['task', 'roles']) {
      for (const load of [loadFoundation, loadProject]) {
        assert.throws(() => load(f.root, { capability }), { code: 'INVALID_INPUT' },
          JSON.stringify(writeAdmission));
      }
    }
    assert.equal(fs.readFileSync(f.file, 'utf8'), before);
    assert.deepEqual(fs.readdirSync(path.join(f.root, '.nomera-shift')), ['profile.json']);
  }
});

test('G profile preserves native string values and the UTF-8 scope boundary', t => {
  const f = fixture(t);
  const writeAdmission = { strategy: 'g', transport: { endpoint: ' endpoint ',
    scope: '\ud83c\udf3f'.repeat(256), queueDirectory: './queue', markerPath: './marker', launch: false } };
  f.value.storage.writeAdmission = writeAdmission; f.save();
  const loaded = loadProject(f.root);
  assert.deepEqual(taskStoreOptions(loaded).writeAdmission, writeAdmission);
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.nomera-shift')), ['profile.json']);
});

test('unselected G configuration does not block unrelated capabilities or empty usage outcomes', t => {
  const f = fixture(t, { sourceRead: { roots: ['.'] } });
  const context = { remainingMs: () => 30000 };
  let inventoryCalls = 0;
  f.value.storage.writeAdmission = { strategy: 'g', transport: { launch: [] } }; f.save();
  const before = fs.readFileSync(f.file, 'utf8');
  const profiles = [
    loadProject(f.root, { capability: 'usage', operationContext: context }),
    ...['source', 'doctor'].map(purpose => loadProject(f.root, { purpose, operationContext: context })),
    ...['source', 'doctor', 'outbox', 'artifacts', 'command', 'census', 'usage', 'deployment', 'game', 'delivery']
      .map(capability => loadFoundation(f.root, { capability, operationContext: context })),
  ];
  for (const profile of profiles) {
    assert.deepEqual(profile.storage.writeAdmission, f.value.storage.writeAdmission);
    assert.deepEqual(readUsageOutcomes(profile, [], { inventory() {
      inventoryCalls++;
      throw new Error('Empty usage must not observe the task Store');
    } }), { authority: 'shift-task-store', projectId: profile.projectId,
      tasks: [], complete: true, snapshotId: null });
    for (const select of [taskStoreOptions, composedTaskStoreOptions]) {
      const options = select(profile);
      assert.equal(options.writeAdmission, profile.storage.writeAdmission);
      assert.equal(options.operationContext, context);
    }
  }
  assert.equal(inventoryCalls, 0);
  assert.equal(fs.readFileSync(f.file, 'utf8'), before);
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.nomera-shift')), ['profile.json']);
});
