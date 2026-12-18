import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runCLI } from '../src/cli.mjs';

const cli = fileURLToPath(new URL('../bin/nomera-shift.mjs', import.meta.url));

function directory(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cli-init-project-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

test('init rejects explicitly empty project values before profile or storage writes', async t => {
  for (const [name, flags] of [
    ['equals form', ['--project=']],
    ['separate empty token', ['--project', '']],
  ]) await t.test(name, async t => {
    const root = directory(t);
    let opens = 0;
    const result = await runCLI(['init', ...flags, '--id', 'empty-project'], {
      cwd: root, env: {},
      openStore() { opens++; return { close() {} }; },
    });
    const reply = JSON.parse(result.output);
    t.diagnostic(JSON.stringify({ exitCode: result.exitCode, error: reply.error?.code,
      opens, profileCreated: fs.existsSync(path.join(root, '.nomera-shift', 'profile.json')) }));
    assert.equal(result.exitCode, 1);
    assert.equal(reply.error?.code, 'ARGUMENT_MISSING');
    assert.equal(opens, 0, 'Invalid selection must not open storage.');
    assert.deepEqual(fs.readdirSync(root), [], 'Invalid selection must not initialize cwd.');
  });
});

test('init retains the omitted default and a valid explicit project destination', async t => {
  for (const explicit of [false, true]) await t.test(explicit ? 'explicit path' : 'omitted default', async t => {
    const root = directory(t);
    const selected = explicit ? path.join(root, 'selected project') : root;
    if (explicit) fs.mkdirSync(selected);
    let opens = 0;
    const result = await runCLI(['init', ...(explicit ? ['--project', selected] : []),
      '--id', 'valid-project'], {
      cwd: root, env: {},
      openStore() { opens++; return { close() {} }; },
    });
    assert.equal(result.exitCode, 0, result.output);
    assert.equal(JSON.parse(result.output).projectId, 'valid-project');
    assert.equal(opens, 1);
    assert.equal(fs.existsSync(path.join(selected, '.nomera-shift', 'profile.json')), true);
    if (explicit) assert.equal(fs.existsSync(path.join(root, '.nomera-shift')), false);
  });
});

test('the real CLI refuses an explicitly empty project and leaves cwd unchanged', t => {
  const root = directory(t);
  const result = spawnSync(process.execPath, [cli, 'init', '--project='], {
    cwd: root, timeout: 15000, windowsHide: true, maxBuffer: 65536,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 1, result.stderr.toString('utf8'));
  const reply = JSON.parse(result.stdout.toString('utf8'));
  assert.equal(reply.error?.code, 'ARGUMENT_MISSING');
  assert.ok(result.stdout.length <= 2048);
  assert.equal(result.stdout.at(-1), 10);
  assert.deepEqual(fs.readdirSync(root), []);
});
