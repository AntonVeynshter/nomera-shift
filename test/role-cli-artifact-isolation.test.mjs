import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { openStore, readTaskSnapshot, readRoleContext as readNativeRoleContext } from '../src/store.mjs';

const ACTOR = { sessionUuid: '11111111-2222-4333-a444-555555555555', name: 'Role isolation fixture' };
const ROLE = { id: 'release', title: 'Release fixture', criticality: 'critical', capacity: 1 };
const READS = [['role', 'list'], ['role', 'show', ROLE.id], ['role', 'next']];
const bin = fileURLToPath(new URL('../bin/nomera-shift.mjs', import.meta.url));

function fixture(t, { configured = true, initialize = false } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-role-artifact-isolation-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const artifacts = path.join(root, 'unrelated-artifacts');
  fs.mkdirSync(artifacts);
  const profile = initializeProject(root, { id: 'role-artifact-isolation-fixture', artifactRoots: ['unrelated-artifacts'] });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const config = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  config.roles = configured ? [ROLE] : [];
  const save = () => fs.writeFileSync(profileFile, JSON.stringify(config));
  save();
  if (initialize) openStore({ ...profile, initialize: true }).close();
  return { root, artifacts, profile, profileFile, config, save,
    async call(args, options = {}) {
      const result = await runCLI([...args, '--project', root], { cwd: root, env: {}, ...options });
      assert.ok(Buffer.byteLength(result.output) <= 2048, 'CLI output stays bounded');
      return { ...result, value: JSON.parse(result.output) };
    },
    removeArtifacts() {
      const bytes = fs.readFileSync(profileFile);
      fs.rmdirSync(artifacts);
      assert.deepEqual(fs.readFileSync(profileFile), bytes, 'only the unrelated directory was removed');
    },
  };
}
function success(result) {
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(result.value.ok, true, result.output);
  return result.value;
}
function refusal(result, code) {
  assert.equal(result.exitCode, 1, result.output);
  assert.equal(result.value.error?.code, code, result.output);
}
function comparableRoles(response) {
  assert.equal(new Date(response.observedAt).toISOString(), response.observedAt);
  return response.roles.map(role => ({ ...role, openTasks: role.openTasks.map(({ assignmentObservedAt, ...task }) => {
    assert.equal(new Date(assignmentObservedAt).toISOString(), assignmentObservedAt);
    assert.equal(assignmentObservedAt, response.observedAt, 'task coverage belongs to this response observation');
    return task;
  }) }));
}
async function createTask(f) {
  success(await f.call(['task', 'create', '--id', 'release-task', '--title', 'Fixture release',
    '--acceptance', 'Review the fixture output', '--role', ROLE.id,
    '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name, '--request-id', 'create-release-fixture']));
  const task = readTaskSnapshot(f.profile, 'release-task');
  assert.equal(task.assignment, null);
  return task;
}

test('unconfigured CLI role reads keep their result when an unused artifact root disappears', async t => {
  const f = fixture(t, { configured: false });
  let readonlyReads = 0, writableOpens = 0;
  const options = {
    openStore() { writableOpens++; throw new Error('Role reads must not open the writable task store'); },
    readRoleContext(options, roleIds, filters) {
      readonlyReads++;
      return readNativeRoleContext(options, roleIds, filters);
    },
  };
  const before = [];
  for (const args of READS) before.push(await f.call(args, options));
  assert.equal(readonlyReads, 3);
  assert.equal(writableOpens, 0);
  assert.equal(success(before[0]).configured, false);
  refusal(before[1], 'ROLE_NOT_CONFIGURED');
  assert.equal(success(before[2]).configured, false);
  f.removeArtifacts();
  const after = [];
  for (const args of READS) after.push(await f.call(args, options));
  assert.equal(readonlyReads, 6);
  assert.equal(writableOpens, 0);
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.nomera-shift')), ['profile.json']);
  for (let i = 0; i < READS.length; i++) {
    assert.equal(after[i].exitCode, before[i].exitCode, after[i].output);
    assert.deepEqual(after[i].value, before[i].value);
  }
});

test('configured CLI role reads use the existing SQLite authority without an unused artifact root', { timeout: 10000 }, async t => {
  const f = fixture(t, { initialize: true });
  const originalTask = await createTask(f);
  const profileBytes = fs.readFileSync(f.profileFile);
  const before = [];
  for (const args of READS) before.push(success(await f.call(args)));
  assert.equal(before[0].roles[0].id, ROLE.id);
  assert.equal(before[1].roles[0].id, ROLE.id);
  assert.equal(before[2].task.id, originalTask.id);
  assert.equal(before[2].task.assignment, null);
  f.removeArtifacts();
  const after = [];
  for (const args of READS) after.push(await f.call(args));
  const ordinary = spawnSync(process.execPath, [bin, 'role', 'show', ROLE.id, '--project', f.root,
    '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name], {
    cwd: f.root, env: process.env, encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(ordinary.error);
  assert.equal(ordinary.signal, null);
  assert.deepEqual(readTaskSnapshot(f.profile, originalTask.id), originalTask, 'role reads must not claim or change the task');
  assert.deepEqual(fs.readFileSync(f.profileFile), profileBytes);
  const listed = success(after[0]), shown = success(after[1]), next = success(after[2]);
  assert.deepEqual(comparableRoles(listed), comparableRoles(before[0]));
  assert.deepEqual(comparableRoles(shown), comparableRoles(before[1]));
  assert.equal(next.task.id, originalTask.id);
  assert.equal(next.task.assignment, null);
  assert.deepEqual(next.task.selectionReason, before[2].task.selectionReason);
  assert.equal(ordinary.status, 0, ordinary.stdout + ordinary.stderr);
  assert.ok(Buffer.byteLength(ordinary.stdout) <= 2048);
  const ordinaryValue = JSON.parse(ordinary.stdout);
  assert.equal(ordinaryValue.ok, true);
  assert.deepEqual(comparableRoles(ordinaryValue), comparableRoles(shown));
});

test('CLI role reads still reject malformed artifactRoots configuration', async t => {
  const f = fixture(t);
  f.removeArtifacts();
  for (const artifactRoots of [[], [7]]) {
    f.config.artifactRoots = artifactRoots;
    f.save();
    for (const args of READS) refusal(await f.call(args), 'ARTIFACT_ROOTS_INVALID');
  }
  assert.equal(fs.existsSync(f.profile.dbPath), false);
});

test('CLI role reads still report the selected missing SQLite authority without initializing it', async t => {
  const f = fixture(t);
  for (const args of READS) refusal(await f.call(args), 'NOT_INITIALIZED');
  f.removeArtifacts();
  for (const args of READS) refusal(await f.call(args), 'NOT_INITIALIZED');
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.nomera-shift')), ['profile.json']);
});

test('CLI role reads still refuse a directory in place of their selected SQLite file', async t => {
  const f = fixture(t);
  fs.mkdirSync(f.profile.dbPath);
  const sentinel = path.join(f.profile.dbPath, 'sentinel.txt');
  fs.writeFileSync(sentinel, 'Keep the selected directory unchanged.\n');
  f.removeArtifacts();
  for (const args of READS) refusal(await f.call(args), 'STORAGE_PATH_INVALID');
  assert.deepEqual(fs.readdirSync(f.profile.dbPath), ['sentinel.txt']);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'Keep the selected directory unchanged.\n');
});
