import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCLI } from '../src/cli.mjs';

async function initialize(t, args) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-init-options-1458-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'artifacts'));
  const opened = [];
  const result = await runCLI(['init', '--project', root, ...args], {
    cwd: root, env: {},
    openStore: async options => { opened.push(options); return { close() {} }; },
  });
  const file = path.join(root, '.nomera-shift', 'profile.json');
  const profile = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  return { ...result, value: JSON.parse(result.output), profile, opened };
}

for (const [option, expectedCode] of [
  ['id', 'INVALID_PROJECT_ID'],
  ['artifact-root', 'ARTIFACT_ROOTS_INVALID'],
]) {
  for (const args of [['--' + option + '='], ['--' + option, '']]) {
    test('ordinary init rejects an explicitly empty option: ' + JSON.stringify(args), async t => {
      const result = await initialize(t, args);
      assert.equal(result.exitCode, 1);
      assert.equal(result.value.error?.code, expectedCode);
      assert.equal(result.profile, null, 'invalid input must not publish a default profile');
      assert.deepEqual(result.opened, [], 'invalid input must not initialize storage');
    });
  }
}

for (const args of [['--runner='], ['--runner', ''], ['--runner', ' \t ']]) {
  test('init rejects a blank runner before publication and accepts a corrected retry: ' +
    JSON.stringify(args), async t => {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-init-runner-')));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
    const init = options => runCLI(['init', '--project', root, ...options], { cwd: root, env: {} });
    const invalid = await init(args);
    const created = fs.existsSync(path.join(root, '.nomera-shift'));
    const retry = await init(['--runner', 'valid driver.mjs']);
    assert.deepEqual([invalid.exitCode, JSON.parse(invalid.output).error?.code,
      created, JSON.parse(retry.output).error?.code ?? 'created'], [1, 'ARGUMENT_INVALID', false, 'created']);
    assert.equal(retry.exitCode, 0, retry.output);
    const profile = JSON.parse(fs.readFileSync(path.join(root, '.nomera-shift', 'profile.json'), 'utf8'));
    assert.deepEqual(profile.runner, { module: 'valid driver.mjs' });
  });
}

test('ordinary init preserves omitted identity and artifact defaults', async t => {
  const result = await initialize(t, []);
  assert.equal(result.exitCode, 0);
  assert.equal(result.value.ok, true);
  assert.match(result.profile.projectId, /^project-[0-9a-f-]+$/);
  assert.equal(Object.hasOwn(result.profile, 'runner'), false);
  assert.deepEqual(result.profile.artifactRoots, ['.']);
  assert.deepEqual(result.profile.storage, { adapter: 'sqlite', file: 'coordination.sqlite' });
  assert.equal(result.opened[0].adapter, 'sqlite');
  assert.equal(result.opened.length, 1);
  assert.equal(result.opened[0].initialize, true);
});

test('ordinary init preserves explicit valid identity and artifact root', async t => {
  const result = await initialize(t, ['--id', 'init-options-fixture', '--artifact-root', 'artifacts']);
  assert.equal(result.exitCode, 0);
  assert.equal(result.value.ok, true);
  assert.equal(result.profile.projectId, 'init-options-fixture');
  assert.deepEqual(result.profile.artifactRoots, ['artifacts']);
  assert.equal(result.opened.length, 1);
  assert.equal(result.opened[0].projectId, 'init-options-fixture');
});

for (const option of ['beads-helper', 'beads-helper-sha256']) {
  test('ordinary init refuses retired helper option --' + option, async t => {
    const result = await initialize(t, ['--' + option, 'retired-helper-value']);
    assert.equal(result.exitCode, 1);
    assert.equal(result.value.error?.code, 'OPTION_UNKNOWN');
    assert.equal(result.profile, null, 'retired options must not publish a profile');
    assert.deepEqual(result.opened, [], 'retired options must not initialize storage');
  });
}
