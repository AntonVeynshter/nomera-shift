import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';

const cli = fileURLToPath(new URL('../bin/nomera-shift.mjs', import.meta.url));
const taskArgs = ['task', 'create', '--title', 'Synthetic selection fixture',
  '--acceptance', 'Fixture only', '--agent-id', '00000000-0000-4000-8000-000000000001',
  '--agent', 'Synthetic CLI fixture', '--request-id', 'project-selection-fixture'];

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cli-project-selection-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  initializeProject(root, { id: 'cwd-fixture' });
  return root;
}

function runtime(root, calls) {
  return {
    cwd: root, env: {},
    openStore(options) {
      calls.push({ operation: 'open', projectId: options.projectId });
      return {
        getRequest() { return undefined; },
        createTask(input, context) {
          calls.push({ operation: 'create' });
          return { result: { task: { id: 'fixture-task', title: input.title, state: 'open', revision: 1 },
            requestId: context.requestId, eventSeq: 1 }, replayed: false };
        },
        close() {},
      };
    },
  };
}

test('empty explicit project never falls back to the cwd task authority', async t => {
  for (const flags of [['--project='], ['--project', '']]) await t.test(JSON.stringify(flags), async t => {
    const root = fixture(t), calls = [];
    const profile = path.join(root, '.nomera-shift', 'profile.json');
    const before = fs.readFileSync(profile);
    const entries = fs.readdirSync(path.dirname(profile)).sort();
    const result = await runCLI([...taskArgs, ...flags], runtime(root, calls));
    const reply = JSON.parse(result.output);
    t.diagnostic(JSON.stringify({ exitCode: result.exitCode, error: reply.error?.code, calls }));
    assert.equal(result.exitCode, 1);
    assert.equal(reply.error?.code, 'ARGUMENT_MISSING');
    assert.deepEqual(calls, [], 'Invalid project selection must precede store binding and dispatch.');
    assert.deepEqual(fs.readFileSync(profile), before);
    assert.deepEqual(fs.readdirSync(path.dirname(profile)).sort(), entries);
  });
});

test('delegated CLI commands also reject an empty explicit project', async t => {
  for (const args of [['game', 'status'], ['usage', 'status'], ['agents', 'summary', '--source', 'observation.json']]) {
    await t.test(args.slice(0, 2).join(' '), async t => {
      const root = fixture(t), calls = [];
      const before = fs.readdirSync(path.join(root, '.nomera-shift')).sort();
      const result = await runCLI([...args, '--project='], runtime(root, calls));
      assert.equal(result.exitCode, 1);
      assert.equal(JSON.parse(result.output).error?.code, 'ARGUMENT_MISSING');
      assert.deepEqual(calls, []);
      assert.deepEqual(fs.readdirSync(path.join(root, '.nomera-shift')).sort(), before);
    });
  }
});

test('omitted and valid explicit task projects keep their existing selection', async t => {
  for (const explicit of [false, true]) await t.test(explicit ? 'explicit' : 'omitted', async t => {
    const root = fixture(t), calls = [];
    const selected = path.join(root, 'explicit project');
    if (explicit) {
      fs.mkdirSync(selected);
      initializeProject(selected, { id: 'explicit-fixture' });
    }
    const result = await runCLI([...taskArgs, ...(explicit ? ['--project', selected] : [])], runtime(root, calls));
    assert.equal(result.exitCode, 0, result.output);
    assert.deepEqual(calls, [
      { operation: 'open', projectId: explicit ? 'explicit-fixture' : 'cwd-fixture' },
      { operation: 'create' },
    ]);
  });
});

test('pure help and version retain their empty-project behavior without binding a project', async t => {
  for (const args of [
    [], ['help'], ['--help'], ['--version'], ['task', 'create', '--help'],
    ['game'], ['game', 'observer'], ['game', 'checkpoint', 'help'], ['usage'], ['agents', '--help'],
  ]) await t.test(args.join(' ') || 'implicit help', async t => {
    const root = fixture(t), calls = [];
    const before = fs.readdirSync(path.join(root, '.nomera-shift')).sort();
    const result = await runCLI([...args, '--project='], runtime(root, calls));
    assert.equal(result.exitCode, 0, result.output);
    assert.equal(JSON.parse(result.output).ok, true);
    assert.deepEqual(calls, []);
    assert.deepEqual(fs.readdirSync(path.join(root, '.nomera-shift')).sort(), before);
  });
});

test('real task CLI rejects the empty selection before trying the cwd store', t => {
  const root = fixture(t);
  const before = fs.readdirSync(path.join(root, '.nomera-shift')).sort();
  const result = spawnSync(process.execPath, [cli, ...taskArgs, '--project='], {
    cwd: root, timeout: 15000, windowsHide: true, maxBuffer: 65536,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout.toString('utf8')).error?.code, 'ARGUMENT_MISSING');
  assert.ok(result.stdout.length <= 2048);
  assert.equal(result.stdout.at(-1), 10);
  assert.deepEqual(fs.readdirSync(path.join(root, '.nomera-shift')).sort(), before);
});

test('an unsupported agents help spelling retains its project-free command error', async t => {
  const root = fixture(t), calls = [];
  const before = fs.readdirSync(path.join(root, '.nomera-shift')).sort();
  const result = await runCLI(['agents', 'help', '--project='], runtime(root, calls));
  assert.equal(result.exitCode, 1);
  assert.equal(JSON.parse(result.output).error?.code, 'COMMAND_UNKNOWN');
  assert.deepEqual(calls, []);
  assert.deepEqual(fs.readdirSync(path.join(root, '.nomera-shift')).sort(), before);
});
