import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const bin = fileURLToPath(new URL('../bin/nomera-shift.mjs', import.meta.url));
const INPUTS = ['.nomera-shift/profile.json', 'command.json', 'plan.json'];
function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-command-artifact-isolation-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  const artifacts = path.join(root, 'unrelated-artifacts');
  fs.mkdirSync(artifacts);
  const executed = path.join(root, 'command-executed.txt');
  const plan = 'Selected immutable fixture plan\n';
  fs.writeFileSync(path.join(root, 'plan.json'), plan);
  const command = JSON.stringify({ schemaVersion: 1, executable: process.execPath,
    args: ['-e', 'require("node:fs").writeFileSync(' + JSON.stringify(executed) + ', "executed")'],
    cwd: '.', resourceId: 'installed-game',
    inputs: [{ ref: 'plan.json', sha256: sha(plan), bytes: Buffer.byteLength(plan) }],
    artifacts: ['receipt.json'], resultRef: 'receipt.json',
  });
  fs.writeFileSync(path.join(root, 'command.json'), command);
  const config = { schemaVersion: 1, projectId: 'command-artifact-isolation-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite' }, artifactRoots: ['unrelated-artifacts'],
    runner: { adapter: 'local', commands: { 'command.json': sha(command) } },
  };
  const save = () => fs.writeFileSync(path.join(root, '.nomera-shift', 'profile.json'), JSON.stringify(config));
  save();
  let storeCalls = 0;
  return { root, plan, config, save, artifacts,
    bytes: () => INPUTS.map(ref => fs.readFileSync(path.join(root, ref))),
    removeArtifacts() { fs.rmdirSync(artifacts); },
    noExecution() {
      assert.equal(storeCalls, 0, 'preflight must not open the task store');
      assert.equal(fs.existsSync(executed), false, 'the selected executable must not run');
      assert.deepEqual(fs.readdirSync(path.join(root, '.nomera-shift')), ['profile.json'], 'no store, reservation or detail may be created');
    },
    async call(extra = []) {
      const result = await runCLI(['command', 'check', 'command.json', '--project', root, ...extra], {
        cwd: root, env: {}, openStore() { storeCalls++; throw new Error('Preflight attempted task storage'); },
      });
      assert.ok(Buffer.byteLength(result.output) <= 2048);
      return { ...result, value: JSON.parse(result.output) };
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
function facts(value) {
  const { startedAt, observedAt, ...rest } = value;
  assert.equal(new Date(startedAt).toISOString(), startedAt);
  assert.equal(new Date(observedAt).toISOString(), observedAt);
  assert.ok(Date.parse(observedAt) >= Date.parse(startedAt));
  return rest;
}

test('CLI command preflight survives an unused artifact root disappearing, including an ordinary process', { timeout: 10000 }, async t => {
  const f = fixture(t), beforeBytes = f.bytes();
  const originalSpawn = childProcess.spawn, originalSpawnSync = childProcess.spawnSync;
  let spawns = 0, baseline, after;
  childProcess.spawn = childProcess.spawnSync = () => { spawns++; throw new Error('Preflight attempted a process'); };
  syncBuiltinESMExports();
  try {
    baseline = success(await f.call());
    f.removeArtifacts();
    after = await f.call();
  } finally {
    childProcess.spawn = originalSpawn; childProcess.spawnSync = originalSpawnSync;
    syncBuiltinESMExports();
  }
  const ordinary = childProcess.spawnSync(process.execPath, [bin, 'command', 'check', 'command.json', '--project', f.root], {
    cwd: f.root, env: { ...process.env, NOMERA_SHIFT_SESSION_ID: '', NOMERA_SHIFT_AGENT: '' }, encoding: 'utf8', timeout: 5000,
  });
  assert.ifError(ordinary.error);
  assert.equal(ordinary.signal, null);
  assert.equal(spawns, 0);
  f.noExecution();
  assert.equal(fs.existsSync(path.join(f.root, 'receipt.json')), false);
  assert.deepEqual(f.bytes(), beforeBytes, 'profile, command and input bytes are unchanged');
  assert.equal(baseline.kind, 'command-preflight');
  assert.equal(baseline.commandDigest, f.config.runner.commands['command.json']);
  assert.equal(baseline.resourceId, 'installed-game');
  assert.equal(baseline.inputFiles, 1);
  assert.equal(baseline.inputBytes, Buffer.byteLength(f.plan));
  for (const field of ['launchAuthorized', 'reservationCreated', 'taskStateChanged', 'filesFrozen', 'nativeCompatibilityChecked'])
    assert.equal(baseline[field], false);
  assert.deepEqual(facts(success(after)), facts(baseline));
  assert.equal(ordinary.status, 0, ordinary.stdout + ordinary.stderr);
  assert.ok(Buffer.byteLength(ordinary.stdout) <= 2048);
  assert.deepEqual(facts(JSON.parse(ordinary.stdout)), facts(baseline));
});

test('CLI command preflight retains structural artifactRoots validation', async t => {
  const f = fixture(t);
  f.removeArtifacts();
  for (const artifactRoots of [[], [7]]) {
    f.config.artifactRoots = artifactRoots; f.save();
    const before = f.bytes();
    refusal(await f.call(), 'ARTIFACT_ROOTS_INVALID');
    assert.deepEqual(f.bytes(), before);
  }
  f.noExecution();
  assert.equal(fs.existsSync(path.join(f.root, 'receipt.json')), false);
});

test('CLI command preflight keeps selected approval, command and input refusals without an unused root', async t => {
  const cases = [
    ['COMMAND_NOT_APPROVED', f => { delete f.config.runner.commands['command.json']; f.save(); }],
    ['COMMAND_CHANGED', f => fs.appendFileSync(path.join(f.root, 'command.json'), ' ')],
    ['COMMAND_INPUT_MISMATCH', f => fs.writeFileSync(path.join(f.root, 'plan.json'), 'x'.repeat(Buffer.byteLength(f.plan)))],
  ];
  for (const [code, change] of cases) {
    const f = fixture(t);
    change(f);
    refusal(await f.call(), code);
    f.removeArtifacts();
    const before = f.bytes();
    refusal(await f.call(), code);
    assert.deepEqual(f.bytes(), before, code + ' must not repair or change the selected files');
    f.noExecution();
    assert.equal(fs.existsSync(path.join(f.root, 'receipt.json')), false);
  }
});

test('CLI command preflight preserves resource refusal and an earlier output after an unused root disappears', async t => {
  const f = fixture(t), before = f.bytes();
  refusal(await f.call(['--resource', 'different-writer']), 'COMMAND_RESOURCE_MISMATCH');
  f.removeArtifacts();
  refusal(await f.call(['--resource', 'different-writer']), 'COMMAND_RESOURCE_MISMATCH');
  const receipt = Buffer.from('Keep original interrupted-operation evidence.\n');
  const output = path.join(f.root, 'receipt.json');
  fs.writeFileSync(output, receipt);
  refusal(await f.call(), 'RESULT_PREEXISTS');
  assert.deepEqual(fs.readFileSync(output), receipt);
  assert.deepEqual(f.bytes(), before);
  f.noExecution();
});
