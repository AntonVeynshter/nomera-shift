import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { loadProject } from '../src/profile-composition.mjs';
import { readUsageOutcomes } from '../src/usage-outcomes.mjs';

// Public CLI tests exercise the production predicates directly.
const ACTOR = '11111111-1111-4111-8111-111111111111';
const DETAIL = '22222222-2222-4222-8222-222222222222';
const AS_OF = '2026-12-07T06:45:00.000Z';
const SENTINEL = Buffer.from('Preserve the unrelated SQLite-directory contents.\n');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const json = value => JSON.stringify(value) + '\n';

function snapshot(root) {
  const rows = [];
  function visit(directory, prefix = '') {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name), relative = prefix + name;
      if (fs.lstatSync(file).isDirectory()) {
        rows.push([relative + '/', 'directory']); visit(file, relative + '/');
      } else rows.push([relative, sha(fs.readFileSync(file))]);
    }
  }
  visit(root); return rows;
}

function fixture(t, storageFile = 'tasks.sqlite') {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-capability-storage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const privateRoot = path.join(root, '.nomera-shift');
  fs.mkdirSync(privateRoot);
  const profileFile = path.join(privateRoot, 'profile.json');
  const dbPath = path.join(privateRoot, storageFile);
  const profile = { schemaVersion: 1, projectId: 'capability-storage',
    storage: { adapter: 'sqlite', file: storageFile }, artifactRoots: ['.'], roles: [],
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: { allowWaitRelease: false } };
  const save = () => fs.writeFileSync(profileFile, json(profile));
  const write = (relative, bytes) => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes);
  };
  let blockedIdentity, storeOpens = 0;
  const blockStorage = () => {
    assert.equal(fs.existsSync(dbPath), false);
    fs.mkdirSync(dbPath); fs.writeFileSync(path.join(dbPath, 'sentinel.txt'), SENTINEL);
    blockedIdentity = fs.lstatSync(dbPath);
  };
  const storageIntact = () => {
    if (!blockedIdentity) assert.equal(fs.existsSync(dbPath), false, 'baseline must not create SQLite');
    else {
      const current = fs.lstatSync(dbPath);
      assert.equal(current.isDirectory(), true);
      assert.equal(current.dev, blockedIdentity.dev); assert.equal(current.ino, blockedIdentity.ino);
      assert.deepEqual(fs.readdirSync(dbPath), ['sentinel.txt']);
      assert.deepEqual(fs.readFileSync(path.join(dbPath, 'sentinel.txt')), SENTINEL);
    }
    for (const name of ['tasks.sqlite-wal', 'tasks.sqlite-shm', 'tasks.sqlite-journal',
      'coordination.sqlite', 'coordination.sqlite-wal', 'coordination.sqlite-shm',
      'coordination.sqlite-journal', 'beads', 'operations'])
      assert.equal(fs.existsSync(path.join(privateRoot, name)), false, name + ' must remain absent');
    assert.equal(storeOpens, 0, 'the CLI must not open coordination storage');
  };
  const call = async args => {
    const result = await runCLI([...args, '--project', root], {
      cwd: root, env: { NOMERA_SHIFT_SESSION_ID: ACTOR, NOMERA_SHIFT_AGENT: 'capability-fixture' },
      openStore() { storeOpens += 1; throw Error('UNEXPECTED_TASK_STORE_OPEN'); },
    });
    storageIntact();
    assert.ok(Buffer.byteLength(result.output) <= 2048, result.output);
    return { ...result, value: JSON.parse(result.output) };
  };
  save();
  return { root, privateRoot, profileFile, profile, save, write, blockStorage, storageIntact, call };
}
function success(result) {
  assert.equal(result.exitCode, 0, result.output); assert.equal(result.value.ok, true, result.output);
  return result.value;
}
function refusal(result, code) {
  assert.equal(result.exitCode, 1, result.output); assert.equal(result.value.error.code, code, result.output);
}

test('usage imports and reports independently of an unrelated SQLite directory', async t => {
  const f = fixture(t);
  f.profile.usage = { schemaVersion: 1, allowedRoots: ['data'], sources: [
    { id: 'sdk', adapter: 'openai-api', path: 'data/sdk.json', scopeId: 'fixture-account',
      context: { taskId: 'task-one', agentId: 'agent-one' } },
  ] };
  const raw = json({ id: 'response-one', model: 'test-model', created_at: 1796551200,
    usage: { input_tokens: 7, output_tokens: 2 } });
  f.write('data/sdk.json', raw); f.save();
  assert.equal(success(await f.call(['usage', 'status'])).initialized, false);
  const profileBytes = fs.readFileSync(f.profileFile);
  f.blockStorage();
  assert.equal(success(await f.call(['usage', 'import', '--source', 'sdk'])).inserted, 1);
  for (const options of [[], ['--outcomes', 'yes']]) {
    const report = success(await f.call(['usage', 'summary', ...options]));
    assert.equal(report.records, 1);
    assert.equal(report.metrics.inputTokens.measured, '7');
    assert.equal(report.metrics.outputTokens.measured, '2');
  }
  const loaded = loadProject(f.root, { capability: 'usage', resolveArtifactRoots: false });
  assert.deepEqual(readUsageOutcomes(loaded, [], { inventory: () => assert.fail('empty IDs must not look up tasks') }),
    { authority: 'shift-task-store', projectId: f.profile.projectId, tasks: [], complete: true, snapshotId: null });
  assert.deepEqual(readUsageOutcomes(loaded, ['task-one']),
    { authority: null, projectId: f.profile.projectId, tasks: [], complete: false, reason: 'MIGRATION_REQUIRED' });
  f.storageIntact();
  assert.deepEqual(fs.readFileSync(f.profileFile), profileBytes);
  assert.equal(fs.readFileSync(path.join(f.root, 'data', 'sdk.json'), 'utf8'), raw);
  assert.deepEqual(fs.readdirSync(f.privateRoot).sort(), ['profile.json', 'tasks.sqlite', 'usage']);
});

for (const [storageShape, taskRefusal] of [
  ['missing-directory', 'ENOENT'],
  ['intermediate-file', 'PATH_NOT_DIRECTORY'],
]) {
  test('usage remains independent of nested task storage: ' + storageShape, async t => {
    const f = fixture(t, 'db/tasks.sqlite');
    const dbDirectory = path.join(f.privateRoot, 'db');
    const dbPath = path.join(dbDirectory, 'tasks.sqlite');
    const unrelatedStorage = path.join(f.privateRoot, 'unrelated.sqlite');
    fs.mkdirSync(dbDirectory);
    fs.writeFileSync(unrelatedStorage, SENTINEL);
    f.profile.usage = { schemaVersion: 1, allowedRoots: ['data'], sources: [
      { id: 'sdk', adapter: 'openai-api', path: 'data/sdk.json', scopeId: 'fixture-account',
        context: { taskId: 'task-one', agentId: 'agent-one' } },
    ] };
    const raw = json({ id: 'response-one', model: 'test-model', created_at: 1796551200,
      usage: { input_tokens: 7, output_tokens: 2 } });
    f.write('data/sdk.json', raw); f.save();
    const profileBytes = fs.readFileSync(f.profileFile);
    const sourceFile = path.join(f.root, 'data', 'sdk.json');
    assert.equal(success(await f.call(['usage', 'status'])).initialized, false);
    assert.deepEqual(fs.readdirSync(dbDirectory), []);

    fs.rmdirSync(dbDirectory);
    if (storageShape === 'intermediate-file') fs.writeFileSync(dbDirectory, SENTINEL);
    let nativeStorageCode;
    assert.throws(() => fs.statSync(dbPath), error => {
      assert.ok(error.code === 'ENOENT' || error.code === 'ENOTDIR',
        'The ordinary nested-path observation must be ENOENT or ENOTDIR.');
      nativeStorageCode = error.code;
      return true;
    });
    if (storageShape === 'missing-directory') assert.equal(nativeStorageCode, 'ENOENT');
    const outcomeReason = taskRefusal;
    const assertInputsUnchanged = () => {
      f.storageIntact();
      assert.deepEqual(fs.readFileSync(f.profileFile), profileBytes);
      assert.deepEqual(fs.readFileSync(sourceFile), Buffer.from(raw, 'utf8'));
      assert.deepEqual(fs.readFileSync(unrelatedStorage), SENTINEL);
      if (storageShape === 'intermediate-file') {
        assert.equal(fs.lstatSync(dbDirectory).isFile(), true);
        assert.deepEqual(fs.readFileSync(dbDirectory), SENTINEL);
      } else assert.equal(fs.existsSync(dbDirectory), false);
    };

    const beforeStatus = snapshot(f.root);
    assert.equal(success(await f.call(['usage', 'status'])).initialized, false);
    assertInputsUnchanged();
    assert.deepEqual(snapshot(f.root), beforeStatus);
    assert.equal(success(await f.call(['usage', 'import', '--source', 'sdk'])).inserted, 1);
    assertInputsUnchanged();
    assert.deepEqual(fs.readdirSync(f.privateRoot).sort(),
      storageShape === 'intermediate-file'
        ? ['db', 'profile.json', 'unrelated.sqlite', 'usage']
        : ['profile.json', 'unrelated.sqlite', 'usage']);
    const afterImport = snapshot(f.root);

    for (const options of [[], ['--outcomes', 'yes']]) {
      const report = success(await f.call(['usage', 'summary', ...options]));
      assert.equal(report.records, 1);
      assert.equal(report.metrics.inputTokens.measured, '7');
      assert.equal(report.metrics.outputTokens.measured, '2');
      assertInputsUnchanged();
      assert.deepEqual(snapshot(f.root), afterImport);
    }
    const loaded = loadProject(f.root, { capability: 'usage', resolveArtifactRoots: false });
    assert.equal(loaded.projectId, f.profile.projectId);
    assert.equal(loaded.dbPath, dbPath);
    assert.deepEqual(readUsageOutcomes(loaded, [], {
      inventory: () => assert.fail('Empty IDs must not look up tasks.'),
    }), { authority: 'shift-task-store', projectId: f.profile.projectId,
      tasks: [], complete: true, snapshotId: null });
    assert.deepEqual(readUsageOutcomes(loaded, ['task-one']),
      { authority: null, projectId: f.profile.projectId, tasks: [], complete: false,
        reason: outcomeReason });
    assertInputsUnchanged();
    assert.deepEqual(snapshot(f.root), afterImport);

    for (const capability of ['task', 'roles']) {
      assert.throws(() => loadProject(f.root, { capability }), { code: taskRefusal });
      assertInputsUnchanged();
      assert.deepEqual(snapshot(f.root), afterImport);
    }
  });
}

test('configured synthetic game status survives profile reload with the SQLite directory', async t => {
  const f = fixture(t);
  const provider = [
    'export const gameProviderApiVersion = 1;',
    'let dispatches = 0;',
    'export function createGameProvider() { return {',
    '  parse() { return {}; }, validate(operation, args) { return args; }, describe() { return []; },',
    "  execute(operation) { return { code: 0, text: 'synthetic status',",
    '    structuredContent: { operation, dispatches: ++dispatches } }; }',
    '}; }', '',
  ].join('\n');
  f.write('provider.mjs', provider);
  f.profile.game = { adapter: 'module', module: 'provider.mjs', sha256: sha(provider), operations: ['status'] };
  f.save();
  const baseline = success(await f.call(['game', 'status']));
  assert.deepEqual(baseline.result, { operation: 'status', dispatches: 1 });
  f.blockStorage(); const before = snapshot(f.root);
  const current = success(await f.call(['game', 'status']));
  assert.deepEqual(current.result, { operation: 'status', dispatches: 2 });
  for (const field of ['kind', 'operation', 'projectId', 'provider', 'text'])
    assert.deepEqual(current[field], baseline[field]);
  assert.deepEqual(snapshot(f.root), before);
});

test('OUTBOX lists its configured channel without admitting SQLite storage', async t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, 'OUTBOX'));
  f.profile.outbox = { adapter: 'files', directory: path.join(f.root, 'OUTBOX'),
    recipient: 'owner', ownerSessionIds: [ACTOR] }; f.save();
  const baseline = success(await f.call(['outbox', 'list']));
  assert.equal(baseline.scope, 'all'); assert.deepEqual(baseline.items, []);
  f.blockStorage(); const before = snapshot(f.root);
  const current = success(await f.call(['outbox', 'list']));
  assert.equal(current.scope, baseline.scope); assert.deepEqual(current.items, baseline.items);
  assert.deepEqual(snapshot(f.root), before);
  f.profile.outbox = []; f.save();
  refusal(await f.call(['outbox', 'list']), 'OUTBOX_PROFILE_INVALID');
});

test('deployment list and actual manifest verification do not need SQLite storage', async t => {
  const f = fixture(t), bytes = Buffer.from('Declared installed fixture: Hello, world.\n');
  f.write('installed/asset.txt', bytes);
  const manifest = json({ files: [{ path: 'asset.txt', bytes: bytes.length, sha256: sha(bytes) }] });
  f.write('manifest.json', manifest);
  f.profile.deployments = { bundle: { root: 'installed',
    manifest: { path: 'manifest.json', sha256: sha(manifest) } } }; f.save();
  const listed = success(await f.call(['deployment', 'list']));
  assert.deepEqual(listed.items, ['bundle']);
  const baseline = success(await f.call(['deployment', 'verify', 'bundle']));
  assert.equal(baseline.status, 'manifest-match'); assert.equal(baseline.installed.matched, 1);
  assert.equal(baseline.bytes, bytes.length); assert.equal(baseline.runtimeObserved, false);
  f.blockStorage(); const before = snapshot(f.root);
  assert.deepEqual(success(await f.call(['deployment', 'list'])), listed);
  const current = success(await f.call(['deployment', 'verify', 'bundle']));
  for (const field of ['status', 'manifestSha256', 'files', 'bytes', 'coverage', 'runtimeObserved', 'filesVerified'])
    assert.deepEqual(current[field], baseline[field]);
  assert.equal(current.installed.matched, 1);
  assert.deepEqual(snapshot(f.root), before);
});

test('details show returns the exact declared UTF-8 bytes without SQLite storage', async t => {
  const f = fixture(t), bytes = json({ kind: 'fixture-detail', text: 'Complete detail 🌿' });
  f.write('.nomera-shift/details/' + DETAIL + '.json', bytes);
  const args = ['details', 'show', 'details:' + DETAIL];
  const baseline = success(await f.call(args));
  assert.equal(baseline.chunk, bytes); assert.equal(baseline.totalBytes, Buffer.byteLength(bytes));
  assert.equal(baseline.nextOffset, null);
  f.blockStorage(); const before = snapshot(f.root);
  assert.deepEqual(success(await f.call(args)), baseline);
  assert.deepEqual(snapshot(f.root), before);
});

test('command check reads approved bytes without launching a process or using SQLite', async t => {
  const f = fixture(t), plan = 'This input is checked, never executed.\n';
  f.write('plan.txt', plan);
  const command = json({ schemaVersion: 1, executable: process.execPath,
    args: ['-e', 'throw Error("preflight must not execute")'], cwd: '.', resourceId: 'fixture-resource',
    inputs: [{ ref: 'plan.txt', bytes: Buffer.byteLength(plan), sha256: sha(plan) }],
    artifacts: ['receipt.json'], resultRef: 'receipt.json' });
  f.write('command.json', command);
  f.profile.runner = { adapter: 'local', commands: { 'command.json': sha(command) } }; f.save();
  const spawn = childProcess.spawn, spawnSync = childProcess.spawnSync;
  let spawns = 0;
  childProcess.spawn = childProcess.spawnSync = () => { spawns += 1; throw Error('PREFLIGHT_MUST_NOT_SPAWN'); };
  syncBuiltinESMExports();
  try {
    const args = ['command', 'check', 'command.json', '--resource', 'fixture-resource'];
    const baseline = success(await f.call(args));
    assert.equal(baseline.inputFiles, 1); assert.equal(baseline.inputBytes, Buffer.byteLength(plan));
    assert.equal(baseline.commandDigest, sha(command));
    f.blockStorage(); const before = snapshot(f.root);
    const current = success(await f.call(args));
    for (const field of ['kind', 'inputFiles', 'inputBytes', 'commandDigest', 'resourceId', 'resourceBoundByCommand'])
      assert.deepEqual(current[field], baseline[field]);
    for (const field of ['launchAuthorized', 'reservationCreated', 'taskStateChanged', 'filesFrozen', 'nativeCompatibilityChecked'])
      assert.equal(current[field], false);
    assert.equal(spawns, 0); assert.equal(fs.existsSync(path.join(f.root, 'receipt.json')), false);
    assert.deepEqual(snapshot(f.root), before);
  } finally { childProcess.spawn = spawn; childProcess.spawnSync = spawnSync; syncBuiltinESMExports(); }
});

for (const [shape, suffix] of [
  ['directory', ''],
  ['missing-parent', ' with a missing task-storage parent'],
  ['parent-file', ' with a regular file as task-storage parent'],
]) test('census reads its pinned configured source independently of SQLite storage' + suffix, async t => {
  const f = fixture(t);
  const observation = json({ schema: 'shift.agent-evidence.v1', projectId: f.profile.projectId,
    asOf: AS_OF, timezone: 'Europe/Berlin', machines: ['fixture-host'],
    identities: [{ id: ACTOR, name: 'Fixture worker', aliases: [], sessionType: 'mother', parentId: null,
      observedAt: '2026-12-07T06:00:00.000Z', evidenceRef: 'registration:fixture' }],
    events: [{ id: 'action-one', source: 'desktop-commander', sourceId: 'fixture-history', machineId: 'fixture-host',
      occurredAt: '2026-12-07T06:35:00.000Z', actorId: ACTOR, actorName: 'Fixture worker',
      kind: 'agent_action', action: 'Read the fixture.', role: 'review', task: 'fixture-task', evidenceRef: 'fixture:1' }],
    coverage: ['git', 'files', 'desktop-commander'].map(source => ({ source, machineId: 'fixture-host',
      from: '2026-12-07T05:45:00.000Z', to: AS_OF, status: 'complete', reason: null, evidenceRef: source + ':fixture' })),
    roles: [] });
  f.write('evidence/observation.json', observation);
  f.profile.sourceRead = { roots: ['evidence'] }; f.save();
  const args = ['agents', 'summary', '--source', 'evidence/observation.json', '--as-of', AS_OF, '--sha256', sha(observation)];
  const baseline = success(await f.call(args));
  assert.deepEqual(baseline.windows.map(row => [row.minutes, row.mothers, row.daughters, row.unknown, row.total]),
    [[60, 1, 0, 0, 1], [30, 1, 0, 0, 1], [15, 1, 0, 0, 1]]);
  const pageArgs = ['agents', 'page', ...args.slice(2), '--section', 'names'];
  const baselinePage = success(await f.call(pageArgs));
  if (shape === 'directory') f.blockStorage();
  else {
    f.profile.storage.file = 'db/tasks.sqlite'; f.save();
    if (shape === 'parent-file') f.write('.nomera-shift/db', SENTINEL);
  }
  const before = snapshot(f.root);
  assert.deepEqual(success(await f.call(args)).windows, baseline.windows);
  assert.deepEqual(success(await f.call(pageArgs)), baselinePage);
  refusal(await f.call([...args.slice(0, -1), '0'.repeat(64)]), 'SOURCE_READ_SHA256_MISMATCH');
  for (const capability of ['task', 'roles']) {
    assert.throws(() => loadProject(f.root, { capability, resolveArtifactRoots: false }),
      { code: shape === 'directory' ? 'STORAGE_PATH_INVALID'
        : shape === 'missing-parent' ? 'ENOENT' : 'PATH_NOT_DIRECTORY' });
  }
  assert.deepEqual(snapshot(f.root), before);
  // An optional unusable usage hint remains a qualified gap, not a census failure.
  f.profile.usage = {}; f.save();
  const withUsage = snapshot(f.root);
  assert.deepEqual(success(await f.call([...args, '--usage', 'yes'])).windows, baseline.windows);
  assert.deepEqual(snapshot(f.root), withUsage);
});

test('task, role, request and history retain strict SQLite file admission', async t => {
  const f = fixture(t); f.blockStorage(); const before = snapshot(f.root);
  for (const args of [['task', 'list'], ['role', 'list'], ['request', 'show', 'fixture-request'], ['history']])
    refusal(await f.call(args), 'STORAGE_PATH_INVALID');
  assert.deepEqual(snapshot(f.root), before);
});

test('auxiliary capabilities do not grant task-profile operations to a source-only profile', async t => {
  const f = fixture(t);
  fs.writeFileSync(f.profileFile, json({ schemaVersion: 1, kind: 'source-only',
    projectId: f.profile.projectId, sourceRead: { roots: ['evidence'] } }));
  f.blockStorage(); const before = snapshot(f.root);
  for (const args of [
    ['usage', 'status'], ['game', 'status'], ['outbox', 'list'], ['deployment', 'list'],
    ['details', 'show', 'details:' + DETAIL], ['command', 'check', 'command.json'],
    ['agents', 'summary', '--source', 'evidence/observation.json', '--as-of', AS_OF],
    ['task', 'list'], ['role', 'list'], ['request', 'show', 'fixture-request'], ['history'],
  ]) refusal(await f.call(args), 'SOURCE_ONLY_OPERATION_REFUSED');
  assert.deepEqual(snapshot(f.root), before);
});
