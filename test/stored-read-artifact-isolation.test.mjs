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

const ACTOR = { sessionUuid: 'a9334fed-4d34-49f5-a392-92d699e6cb84', name: 'Stored read fixture' };
const TASK = 'read-control-task';
const REQUEST = 'create-stored-read-fixture';
const bin = fileURLToPath(new URL('../bin/nomera-shift.mjs', import.meta.url));
const READS = [
  { label: 'task show', args: ['task', 'show', TASK],
    check(value) { assert.equal(value.task.id, TASK); } },
  { label: 'history', args: ['history', '--task', TASK, '--limit', '5'],
    check(value) {
      assert.equal(value.kind, 'history');
      assert.equal(value.count, 1);
      assert.equal(value.items[0].taskId, TASK);
    } },
  { label: 'request show', args: ['request', 'show', REQUEST],
    check(value) {
      assert.equal(value.kind, 'committed-request');
      assert.deepEqual(value.target, { kind: 'task', id: TASK });
      assert.equal(value.revision, 1);
      assert.equal(Object.hasOwn(value, 'task'), false, 'Request lookup must not publish current task state.');
      assert.equal(value.requestId, REQUEST);
    } },
];

function fixture(t, { initialize = true, long = false } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-stored-read-artifacts-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const artifacts = path.join(root, 'unused-artifacts');
  fs.mkdirSync(artifacts);
  const profile = initializeProject(root, { id: 'stored-read-isolation', artifactRoots: ['unused-artifacts'] });
  const profileFile = path.join(root, '.nomera-shift', 'profile.json');
  const config = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  const save = () => fs.writeFileSync(profileFile, JSON.stringify(config));
  const options = { dbPath: profile.dbPath, projectId: profile.projectId };
  if (initialize) {
    const store = openStore({ ...options, initialize: true });
    try {
      for (let index = 0; index < (long ? 8 : 1); index++) {
        store.createTask({
          id: index === 0 ? TASK : TASK + '-' + index,
          title: index === 0 ? 'Inspect stored facts' : 'Additional stored event ' + index,
          acceptance: { criterion: { type: 'manual', description: long
            ? 'Preserve original facts: ' + 'Ø😀 observation '.repeat(240)
            : 'Read stored facts without checking unrelated artifact files.' } },
        }, { actor: ACTOR, requestId: index === 0 ? REQUEST : REQUEST + '-' + index });
      }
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
      assert.ok(Buffer.byteLength(result.output) <= 2048, 'Every CLI response must remain bounded.');
      return { ...result, value: JSON.parse(result.output) };
    },
    snapshot() {
      const store = openStore(options);
      try {
        return { task: store.getTask(TASK), events: store.events({ limit: 100 }).items,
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
async function completeDetail(f, reference) {
  assert.match(reference, /^details:[0-9a-f-]+$/i);
  let offset = 0, text = '';
  for (let page = 0; page < 30; page++) {
    const value = success(await f.call(['details', 'show', reference, '--offset', String(offset)]));
    assert.equal(value.kind, 'detail-page');
    assert.equal(value.offset, offset);
    text += value.chunk;
    if (value.nextOffset === null) return JSON.parse(text);
    assert.ok(value.nextOffset > offset);
    offset = value.nextOffset;
  }
  assert.fail('The entire stored response must be reachable through ordinary detail continuation.');
}

for (const read of READS) {
  test(read.label + ' survives disappearance of an unused artifact directory on the ordinary CLI', { timeout: 15000 }, async t => {
    const f = fixture(t), before = f.snapshot(), profileBytes = fs.readFileSync(f.profileFile);
    read.check(success(await f.call(read.args)));
    f.removeArtifacts();
    read.check(success(await f.call(read.args)));
    assert.equal(f.storeOpens, 2);
    const ordinary = spawnSync(process.execPath, [bin, ...read.args, '--project', f.root,
      '--agent-id', ACTOR.sessionUuid, '--agent', ACTOR.name], {
      cwd: f.root, env: process.env, encoding: 'utf8', timeout: 10000,
    });
    assert.ifError(ordinary.error);
    assert.equal(ordinary.signal, null);
    assert.equal(ordinary.status, 0, ordinary.stdout + ordinary.stderr);
    assert.ok(Buffer.byteLength(ordinary.stdout) <= 2048);
    const value = JSON.parse(ordinary.stdout);
    assert.equal(value.ok, true);
    read.check(value);
    assert.deepEqual(f.snapshot(), before, 'Stored task, events and original receipt must not change.');
    assert.deepEqual(fs.readFileSync(f.profileFile), profileBytes);
    assert.equal(fs.existsSync(f.artifacts), false);
  });

  test(read.label + ' retains complete private details without external artifact roots', async t => {
    const f = fixture(t, { long: true }), before = f.snapshot();
    f.removeArtifacts();
    const args = read.label === 'history' ? ['history', '--limit', '100'] : read.args;
    const value = success(await f.call(args));
    const detail = await completeDetail(f, value.detail);
    if (read.label === 'history') {
      assert.equal(detail.kind, 'history');
      assert.equal(detail.count, before.events.length);
      assert.deepEqual(detail.items, before.events);
    } else if (read.label === 'request show') {
      assert.equal(detail.kind, 'committed-request');
      assert.equal(detail.requestId, REQUEST);
      assert.equal(Object.hasOwn(detail, 'task'), false, 'Private history must not contain current task state.');
      assert.deepEqual(detail, { ok: true, kind: 'committed-request',
        asOf: before.receipt.at, ...before.receipt.result }, 'Lookup returns the complete original short receipt.');
    } else {
      assert.equal(detail.task.id, TASK);
      assert.deepEqual(detail.task.acceptance, before.task.acceptance);
    }
    assert.equal(f.storeOpens, 1, 'Private detail continuation must not reopen task storage.');
    assert.deepEqual(f.snapshot(), before);
    assert.equal(fs.existsSync(f.artifacts), false);
  });
}

test('stored reads retain malformed artifactRoots refusal before SQLite admission', async t => {
  const f = fixture(t), before = f.snapshot();
  f.removeArtifacts();
  for (const artifactRoots of [[], [7]]) {
    f.config.artifactRoots = artifactRoots; f.save();
    const profileBytes = fs.readFileSync(f.profileFile);
    for (const read of READS) refusal(await f.call(read.args), 'ARTIFACT_ROOTS_INVALID');
    assert.deepEqual(fs.readFileSync(f.profileFile), profileBytes);
  }
  assert.equal(f.storeOpens, 0);
  assert.deepEqual(f.snapshot(), before);
});

test('stored reads report missing SQLite without creating it when an unused root is absent', async t => {
  const f = fixture(t, { initialize: false });
  f.removeArtifacts();
  for (const read of READS) refusal(await f.call(read.args), 'NOT_INITIALIZED');
  assert.equal(fs.existsSync(f.profile.dbPath), false);
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.nomera-shift')), ['profile.json']);
  assert.equal(fs.existsSync(f.artifacts), false);
});

test('stored reads retain selected SQLite path refusal without external artifact roots', async t => {
  const f = fixture(t, { initialize: false });
  fs.mkdirSync(f.profile.dbPath);
  const sentinel = path.join(f.profile.dbPath, 'sentinel.txt');
  fs.writeFileSync(sentinel, 'Preserve selected storage.\n');
  f.removeArtifacts();
  for (const read of READS) refusal(await f.call(read.args), 'STORAGE_PATH_INVALID');
  assert.equal(f.storeOpens, 0);
  assert.deepEqual(fs.readdirSync(f.profile.dbPath), ['sentinel.txt']);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'Preserve selected storage.\n');
});

test('artifact verification still requires its external artifact roots', async t => {
  const f = fixture(t), before = f.snapshot();
  f.removeArtifacts();
  refusal(await f.call(['task', 'verify', TASK]), 'LOCAL_IO_ENOENT');
  assert.equal(f.storeOpens, 0);
  assert.deepEqual(f.snapshot(), before);
});
