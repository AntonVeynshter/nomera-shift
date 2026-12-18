import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';
import { openStore } from '../src/store.mjs';

const ACTOR = { sessionUuid: '4d629a1e-246e-4f20-8d26-28dadc841313', name: 'Task advice fixture' };
const REQUEST = 'create-task-advice-fixture';
const bin = fileURLToPath(new URL('../bin/nomera-shift.mjs', import.meta.url));

function fixture(t, { initialize = true, description = 'Inspect the advice without claiming it.' } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-next-artifact-isolation-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const artifacts = path.join(root, 'unused-artifacts');
  fs.mkdirSync(artifacts);
  const profile = initializeProject(root, { id: 'next-artifact-isolation', artifactRoots: ['unused-artifacts'] });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const config = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  config.roles = [{ id: 'worker', title: 'Worker', criticality: 'critical', capacity: 1 }];
  const save = () => fs.writeFileSync(profileFile, JSON.stringify(config));
  save();
  const options = { dbPath: profile.dbPath, projectId: profile.projectId };
  if (initialize) {
    const store = openStore({ ...options, initialize: true });
    try {
      store.createTask({
        id: 'advisory-task', title: 'Return the next task', role: 'worker',
        acceptance: { criterion: { type: 'manual', description } },
      }, { actor: ACTOR, requestId: REQUEST });
    } finally { store.close(); }
  }
  let storeOpens = 0;
  return {
    root, artifacts, profile, profileFile, config, save,
    get storeOpens() { return storeOpens; },
    removeArtifacts() { fs.rmdirSync(artifacts); },
    async call(args) {
      const result = await runCLI([...args, '--project', root], {
        cwd: root, env: { NOMERA_SHIFT_SESSION_ID: ACTOR.sessionUuid, NOMERA_SHIFT_AGENT: ACTOR.name },
        openStore: value => { storeOpens += 1; return openStore(value); },
      });
      assert.ok(Buffer.byteLength(result.output) <= 2048, 'CLI output must stay bounded.');
      return { ...result, value: JSON.parse(result.output) };
    },
    snapshot() {
      const store = openStore(options);
      try {
        return { task: store.getTask('advisory-task'), events: store.events({ limit: 100 }).items,
          receipt: store.getRequest(REQUEST) };
      } finally { store.close(); }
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

test('task next keeps real SQLite advice when an unused artifact directory disappears', { timeout: 15000 }, async t => {
  const f = fixture(t), before = f.snapshot(), profileBytes = fs.readFileSync(f.profileFile);
  const baseline = success(await f.call(['task', 'next']));
  assert.equal(baseline.task.id, before.task.id);
  assert.equal(baseline.task.assignment, null);
  f.removeArtifacts();
  const after = success(await f.call(['task', 'next', '--role', 'worker']));
  assert.equal(after.task.id, before.task.id);
  assert.equal(after.task.assignment, null);
  assert.equal(f.storeOpens, 2);
  const ordinary = spawnSync(process.execPath, [bin, 'task', 'next', '--project', f.root,
    '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name], {
    cwd: f.root, env: process.env, encoding: 'utf8', timeout: 10000,
  });
  assert.ifError(ordinary.error);
  assert.equal(ordinary.signal, null);
  assert.equal(ordinary.status, 0, ordinary.stdout + ordinary.stderr);
  assert.ok(Buffer.byteLength(ordinary.stdout) <= 2048);
  const value = JSON.parse(ordinary.stdout);
  assert.equal(value.ok, true);
  assert.equal(value.task.id, before.task.id);
  assert.equal(value.task.assignment, null);
  assert.deepEqual(f.snapshot(), before, 'Advice must preserve task, events and the original receipt.');
  assert.deepEqual(fs.readFileSync(f.profileFile), profileBytes);
  assert.equal(fs.existsSync(f.artifacts), false);
});

test('task next retains complete private details without an unused external artifact root', async t => {
  const f = fixture(t, { description: 'Preserve these facts: ' + 'Ø😀 observation '.repeat(240) });
  const before = f.snapshot();
  f.removeArtifacts();
  const advice = success(await f.call(['task', 'next']));
  assert.match(advice.detail, /^details:[0-9a-f-]+$/i);
  let offset = 0, text = '', complete = false;
  for (let page = 0; page < 20; page++) {
    const value = success(await f.call(['details', 'show', advice.detail, '--offset', String(offset)]));
    assert.equal(value.kind, 'detail-page');
    assert.equal(value.offset, offset);
    text += value.chunk;
    if (value.nextOffset === null) { complete = true; break; }
    assert.ok(value.nextOffset > offset);
    offset = value.nextOffset;
  }
  assert.equal(complete, true, 'The entire detail must be reachable through ordinary continuation.');
  const detail = JSON.parse(text);
  assert.equal(detail.task.id, before.task.id);
  assert.deepEqual(detail.task.acceptance, before.task.acceptance);
  assert.equal(f.storeOpens, 1, 'Details must not reopen task storage.');
  assert.deepEqual(f.snapshot(), before);
  assert.equal(fs.existsSync(f.artifacts), false);
});

test('task next still rejects malformed artifactRoots before opening SQLite', async t => {
  const f = fixture(t), before = f.snapshot();
  f.removeArtifacts();
  for (const artifactRoots of [[], [7]]) {
    f.config.artifactRoots = artifactRoots; f.save();
    const profileBytes = fs.readFileSync(f.profileFile);
    refusal(await f.call(['task', 'next']), 'ARTIFACT_ROOTS_INVALID');
    assert.deepEqual(fs.readFileSync(f.profileFile), profileBytes);
  }
  assert.equal(f.storeOpens, 0);
  assert.deepEqual(f.snapshot(), before);
  assert.equal(fs.existsSync(f.artifacts), false);
});

test('task next reports its missing SQLite store without initializing it when an unused root is absent', async t => {
  const f = fixture(t, { initialize: false });
  refusal(await f.call(['task', 'next']), 'NOT_INITIALIZED');
  f.removeArtifacts();
  refusal(await f.call(['task', 'next']), 'NOT_INITIALIZED');
  assert.equal(fs.existsSync(f.profile.dbPath), false);
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.nomera-shift')), ['profile.json']);
  assert.equal(fs.existsSync(f.artifacts), false);
});

test('task next retains the selected SQLite path refusal without an unused root', async t => {
  const f = fixture(t, { initialize: false });
  fs.mkdirSync(f.profile.dbPath);
  const sentinel = path.join(f.profile.dbPath, 'sentinel.txt');
  fs.writeFileSync(sentinel, 'Keep the selected storage path unchanged.\n');
  f.removeArtifacts();
  refusal(await f.call(['task', 'next']), 'STORAGE_PATH_INVALID');
  assert.equal(f.storeOpens, 0);
  assert.deepEqual(fs.readdirSync(f.profile.dbPath), ['sentinel.txt']);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'Keep the selected storage path unchanged.\n');
});
