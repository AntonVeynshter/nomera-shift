import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { loadProject } from '../src/profile-composition.mjs';
import { openStore, readTaskInventory } from '../src/store.mjs';
import { readUsageOutcomes } from '../src/usage-outcomes.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { runCLI } from '../src/cli.mjs';

function fixture(t) {
  const container = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-usage-outcomes-'));
  t.after(() => fs.rmSync(container, { recursive: true, force: true }));
  const root = path.join(container, 'selected');
  const privateRoot = path.join(root, '.nomera-shift');
  const directory = path.join(privateRoot, 'db');
  const dbPath = path.join(directory, 'tasks.sqlite');
  const projectId = 'usage-outcomes-storage';
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(privateRoot, 'profile.json'), JSON.stringify({
    schemaVersion: 1, projectId, storage: { adapter: 'sqlite', file: 'db/tasks.sqlite' },
    artifactRoots: ['.'], roles: [],
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: { allowWaitRelease: false },
  }));
  const load = options => loadProject(root, { capability: 'usage', resolveArtifactRoots: false, ...options });
  const seed = target => {
    const store = openStore({ dbPath: target, projectId, initialize: true });
    try {
      return store.createTask({ title: 'Physical storage fixture', acceptance: 'Fixture only.' },
        { requestId: randomUUID(), actor: { sessionUuid: randomUUID(), name: 'outcomes-fixture' } }).target.id;
    } finally { store.close(); }
  };
  return { container, root, privateRoot, directory, dbPath, projectId, load, seed };
}

test('optional outcomes refuse an external database behind a native directory link', async t => {
  const f = fixture(t);
  const external = path.join(f.container, 'outside-selected-project');
  fs.mkdirSync(external);
  const externalDb = path.join(external, 'tasks.sqlite');
  const taskId = f.seed(externalDb);
  const before = fs.readFileSync(externalDb);
  fs.rmdirSync(f.directory);
  fs.symlinkSync(external, f.directory, process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(fs.lstatSync(f.directory).isSymbolicLink(), true);
  const profile = f.load();
  const status = await runCLI(['usage', 'status', '--project', f.root], { cwd: f.root, env: {} });
  assert.equal(status.exitCode, 0, status.output);
  let inventoryCalls = 0;
  const outcomes = readUsageOutcomes(profile, [taskId], {
    inventory(...args) { inventoryCalls += 1; return readTaskInventory(...args); },
  });
  assert.deepEqual(outcomes, { authority: null, projectId: f.projectId,
    tasks: [], complete: false, reason: 'SYMLINK_PATH_REFUSED' });
  assert.equal(inventoryCalls, 0, 'An external database must never reach inventory.');
  for (const capability of ['task', 'roles']) {
    assert.throws(() => loadProject(f.root, { capability }), { code: 'SYMLINK_PATH_REFUSED' });
  }
  assert.deepEqual(fs.readFileSync(externalDb), before);
});

test('empty outcome IDs perform no filesystem or inventory reads', t => {
  const f = fixture(t), profile = f.load();
  for (const name of ['lstatSync', 'statSync', 'openSync', 'readFileSync', 'readdirSync']) {
    t.mock.method(fs, name, () => assert.fail('Unexpected filesystem read: ' + name));
  }
  try {
    assert.deepEqual(readUsageOutcomes(profile, [], {
      inventory: () => assert.fail('Empty IDs must not read inventory.'),
    }), { authority: 'shift-task-store', projectId: f.projectId,
      tasks: [], complete: true, snapshotId: null });
  } finally { t.mock.restoreAll(); }
});

test('healthy physical storage returns real outcomes with the original operation context', t => {
  const f = fixture(t), taskId = f.seed(f.dbPath);
  const context = createExecutionContext({ deadlineMs: 1000 }, { now: () => 0 });
  const profile = f.load({ operationContext: context });
  let calls = 0;
  const outcomes = readUsageOutcomes(profile, [taskId], {
    inventory(options, page) {
      calls += 1;
      assert.equal(options.operationContext, context);
      return readTaskInventory(options, page);
    },
  });
  assert.equal(calls, 1);
  assert.equal(outcomes.authority, 'shift-task-store');
  assert.equal(outcomes.complete, true);
  assert.deepEqual(outcomes.tasks.map(task => task.id), [taskId]);
  assert.equal(typeof outcomes.snapshotId, 'string');
});

test('a missing final database remains an optional Store refusal and is not initialized', t => {
  const f = fixture(t);
  assert.deepEqual(readUsageOutcomes(f.load(), ['absent-task']), {
    authority: null, projectId: f.projectId, tasks: [], complete: false, reason: 'NOT_INITIALIZED',
  });
  assert.deepEqual(fs.readdirSync(f.directory), []);
});

for (const source of ['profile', 'explicit']) {
  test('physical outcome path checks retain the ' + source + ' operation deadline', t => {
    const f = fixture(t);
    let elapsed = 0, checks = 0;
    const context = createExecutionContext({ deadlineMs: 1000 }, { now: () => elapsed });
    const profile = f.load(source === 'profile' ? { operationContext: context } : {});
    const lstat = fs.lstatSync;
    t.mock.method(fs, 'lstatSync', (file, options) => {
      const result = lstat(file, options);
      checks += 1;
      elapsed = 1000;
      return result;
    });
    try {
      assert.throws(() => readUsageOutcomes(profile, ['fixture-task'], {
        ...(source === 'explicit' ? { operationContext: context } : {}),
        inventory: () => assert.fail('Expired path checks must not reach inventory.'),
      }), { code: 'RUN_DEADLINE_EXCEEDED' });
      assert.equal(checks, 1, 'No second filesystem observation may start after expiry.');
    } finally { t.mock.restoreAll(); }
  });
}
