import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { createHash } from 'node:crypto';
import { loadProject } from '../src/profile-composition.mjs';
import { checkProjectCommand } from '../src/command-preflight.mjs';
import { runCLI } from '../src/cli.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const code = expected => error => error?.code === expected;
function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-command-preflight-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  const plan = 'Selected immutable plan\n';
  fs.writeFileSync(path.join(root, 'plan.json'), plan);
  const command = {
    schemaVersion: 1, executable: process.execPath,
    args: ['-e', 'throw Error("arguments-must-not-be-executed-or-echoed")'],
    cwd: '.', resourceId: 'installed-game',
    inputs: [{ ref: 'plan.json', sha256: sha(plan), bytes: Buffer.byteLength(plan) }],
    artifacts: ['receipt.json'], resultRef: 'receipt.json',
  };
  const config = {
    schemaVersion: 1, projectId: 'preflight-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'unavailable-helper') },
    artifactRoots: ['.'], acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    runner: { adapter: 'local', commands: {} },
  };
  const save = () => fs.writeFileSync(path.join(root, '.nomera-shift', 'profile.json'), JSON.stringify(config));
  const commandBytes = () => Buffer.from(JSON.stringify(command));
  const approve = () => {
    fs.writeFileSync(path.join(root, 'command.json'), commandBytes());
    config.runner.commands['command.json'] = sha(commandBytes()); save();
  };
  approve();
  const profile = loadProject(root, { });
  const cleanOperationState = () => {
    for (const name of ['coordination.sqlite', 'operations']) assert.equal(fs.existsSync(path.join(root, '.nomera-shift', name)), false);
    assert.equal(fs.existsSync(path.join(root, 'receipt.json')), false);
  };
  return { root, plan, command, config, save, approve, commandBytes, profile, cleanOperationState };
}

function duringInputRead(action, work) {
  const read = fs.readSync;
  let changed = false;
  fs.readSync = function (...args) {
    const count = read.apply(this, args);
    if (!changed && args[1]?.length === 1024 * 1024 && count > 0) { changed = true; action(); }
    return count;
  };
  try { return work(); }
  finally { fs.readSync = read; assert.equal(changed, true); }
}

test('CLI preflight verifies approved files without helper, task store, spawn or operation writes', async t => {
  const f = fixture(t);
  const before = ['command.json', 'plan.json', '.nomera-shift/profile.json'].map(ref => sha(fs.readFileSync(path.join(f.root, ref))));
  const originalSpawn = childProcess.spawn, originalSpawnSync = childProcess.spawnSync;
  let spawns = 0, stores = 0;
  childProcess.spawn = childProcess.spawnSync = () => { spawns += 1; throw Error('Preflight attempted a process'); };
  syncBuiltinESMExports();
  let result;
  try {
    result = await runCLI(['command', 'check', 'command.json', '--resource', 'installed-game'], {
      cwd: f.root, env: {}, openStore: () => { stores += 1; throw Error('Preflight attempted a store'); },
    });
  } finally {
    childProcess.spawn = originalSpawn; childProcess.spawnSync = originalSpawnSync; syncBuiltinESMExports();
  }
  assert.equal(result.exitCode, 0, result.output);
  const value = JSON.parse(result.output);
  assert.equal(value.kind, 'command-preflight');
  assert.equal(value.inputFiles, 1);
  assert.equal(value.inputBytes, Buffer.byteLength(f.plan));
  assert.equal(value.resourceId, 'installed-game');
  assert.equal(value.resourceBoundByCommand, true);
  assert.equal(value.commandDigest, f.config.runner.commands['command.json']);
  for (const field of ['launchAuthorized', 'reservationCreated', 'taskStateChanged', 'filesFrozen', 'nativeCompatibilityChecked']) assert.equal(value[field], false);
  assert.equal(spawns, 0); assert.equal(stores, 0);
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  assert.ok(!result.output.includes('arguments-must-not-be-executed-or-echoed'));
  assert.deepEqual(['command.json', 'plan.json', '.nomera-shift/profile.json'].map(ref => sha(fs.readFileSync(path.join(f.root, ref)))), before);
  f.cleanOperationState();
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.nomera-shift')), ['profile.json']);
});

test('wrong input bytes, changed command and unapproved command cannot pass preparation', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'plan.json'), 'x'.repeat(Buffer.byteLength(f.plan)));
  assert.throws(() => checkProjectCommand(f.profile, 'command.json'), code('COMMAND_INPUT_MISMATCH'));
  fs.writeFileSync(path.join(f.root, 'plan.json'), f.plan);
  fs.writeFileSync(path.join(f.root, 'command.json'), Buffer.concat([f.commandBytes(), Buffer.from(' ')]));
  assert.throws(() => checkProjectCommand(f.profile, 'command.json'), code('COMMAND_CHANGED'));
  f.approve();
  delete f.config.runner.commands['command.json']; f.save();
  assert.throws(() => checkProjectCommand(f.profile, 'command.json'), code('COMMAND_NOT_APPROVED'));
  f.cleanOperationState();
});

test('preflight preserves an earlier output receipt and refuses an alternate pinned resource', t => {
  const f = fixture(t);
  assert.throws(() => checkProjectCommand(f.profile, 'command.json', { resourceId: 'different-writer' }), code('COMMAND_RESOURCE_MISMATCH'));
  const receipt = Buffer.from('Original interrupted operation evidence');
  fs.writeFileSync(path.join(f.root, 'receipt.json'), receipt);
  assert.throws(() => checkProjectCommand(f.profile, 'command.json'), code('RESULT_PREEXISTS'));
  assert.deepEqual(fs.readFileSync(path.join(f.root, 'receipt.json')), receipt);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'operations')), false);
});

test('legacy command makes missing input/resource pins explicit without inventing target authority', t => {
  const f = fixture(t);
  delete f.command.inputs; delete f.command.resourceId; f.approve();
  const result = checkProjectCommand(f.profile, 'command.json');
  assert.equal(result.inputPinsDeclared, false);
  assert.equal(result.inputFiles, 0);
  assert.equal(result.resourceId, null);
  assert.equal(result.resourceBoundByCommand, false);
  const selected = checkProjectCommand(f.profile, 'command.json', { resourceId: 'existing-resource' });
  assert.equal(selected.resourceId, 'existing-resource');
  assert.equal(selected.launchAuthorized, false);
  f.cleanOperationState();
});

test('profile approval drift during input hashing refuses the old approval', t => {
  const f = fixture(t);
  duringInputRead(() => { f.config.runner.commands['command.json'] = '0'.repeat(64); f.save(); },
    () => assert.throws(() => checkProjectCommand(f.profile, 'command.json'), code('COMMAND_APPROVAL_CHANGED')));
  f.cleanOperationState();
});

test('command drift during input hashing is observed before successful preflight', t => {
  const f = fixture(t);
  duringInputRead(() => { f.command.args = []; fs.writeFileSync(path.join(f.root, 'command.json'), f.commandBytes()); },
    () => assert.throws(() => checkProjectCommand(f.profile, 'command.json'), code('COMMAND_CHANGED')));
  f.cleanOperationState();
});

test('unrelated profile edits preserve the selected command check', t => {
  const f = fixture(t);
  const result = duringInputRead(() => { f.config.notes = { work: 'Independent project note' }; f.save(); },
    () => checkProjectCommand(f.profile, 'command.json'));
  assert.equal(result.ok, true);
  f.cleanOperationState();
});

test('CLI refuses missing arguments, traversal and empty resource without opening task authority', async t => {
  const f = fixture(t);
  for (const [args, expected] of [
    [['command', 'check'], 'ARGUMENT_INVALID'],
    [['command', 'check', '../command.json'], 'RUN_REFERENCE_INVALID'],
    [['command', 'check', 'command.json', '--resource='], 'RUN_INPUT_INVALID'],
    [['command', 'check', 'command.json', '--allow-unapproved'], 'ARGUMENT_MISSING'],
  ]) {
    const result = await runCLI(args, { cwd: f.root, env: {}, openStore: () => { throw Error('Store must not open'); } });
    assert.equal(result.exitCode, 1);
    assert.equal(JSON.parse(result.output).error.code, expected);
  }
  f.cleanOperationState();
});

test('long command references retain scope without creating a details file or a shortened executable reference', async t => {
  const f = fixture(t);
  const component = (process.platform === 'win32' ? 'q' : '"').repeat(160);
  const commandRef = [component, component, 'command.json'].join('/');
  const resultRef = ['outputs', component, component, 'receipt.json'].join('/');
  fs.mkdirSync(path.dirname(path.join(f.root, commandRef)), { recursive: true });
  fs.mkdirSync(path.dirname(path.join(f.root, resultRef)), { recursive: true });
  f.command.artifacts = [resultRef]; f.command.resultRef = resultRef;
  const bytes = f.commandBytes();
  fs.writeFileSync(path.join(f.root, commandRef), bytes);
  f.config.runner.commands = { [commandRef]: sha(bytes) }; f.save();
  const result = await runCLI(['command', 'check', commandRef], {
    cwd: f.root, env: {}, openStore: () => { throw Error('Read-only command must not open a task store'); },
  });
  assert.equal(result.exitCode, 0, result.output);
  const value = JSON.parse(result.output);
  assert.equal(value.commandDigest, sha(bytes));
  assert.equal(value.commandRef, undefined);
  assert.equal(value.commandRefOmitted, true);
  assert.equal(value.detail, undefined);
  assert.equal(value.scope, 'declared-command-files');
  assert.equal(value.launchAuthorized, false);
  assert.equal(value.reservationCreated, false);
  assert.equal(value.filesFrozen, false);
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.nomera-shift')), ['profile.json']);
  f.cleanOperationState();
});

test('final profile replaced by a FIFO during hashing is refused without opening a blocking stream', { skip: process.platform === 'win32' }, t => {
  const f = fixture(t);
  const profilePath = path.join(f.root, '.nomera-shift', 'profile.json');
  duringInputRead(() => {
    fs.unlinkSync(profilePath);
    const made = childProcess.spawnSync('mkfifo', [profilePath], { timeout: 1000, encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
  }, () => assert.throws(() => checkProjectCommand(f.profile, 'command.json'), code('JSON_FILE_INVALID')));
  assert.equal(fs.lstatSync(profilePath).isFIFO(), true);
  f.cleanOperationState();
});
