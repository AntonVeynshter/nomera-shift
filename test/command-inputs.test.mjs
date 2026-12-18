import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { readCommand, verifyCommandInputs, readRecord, operationDirectory } from '../src/lifecycle-internal.mjs';
import { reserveRun, startRun, inspectRun } from '../src/lifecycle.mjs';
import { readProcessIdentity } from '../src/process-identity.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const code = expected => error => error?.code === expected;
const supported = ['win32', 'linux', 'darwin'].includes(process.platform) &&
  (process.platform !== 'darwin' || (await readProcessIdentity(process.pid)).reason !== 'PLATFORM_UNSUPPORTED');
function fixture(t) {
  const parent = process.env.NOMERA_SHIFT_INPUT_TEST_ROOT ?? os.tmpdir();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-input-pins-')));
  const worker = "import fs from 'node:fs'; fs.appendFileSync('starts.log', 'start\\n'); fs.writeFileSync('result.txt', 'ok');\n";
  const values = { 'worker.mjs': worker, 'plan.json': '{"revision":"one"}\n' };
  for (const [ref, bytes] of Object.entries(values)) fs.writeFileSync(path.join(root, ref), bytes);
  const command = {
    schemaVersion: 1, executable: process.execPath, args: ['worker.mjs'], cwd: '.', resourceId: 'fixture-target',
    artifacts: ['result.txt'], resultRef: 'result.txt',
    inputs: Object.entries(values).map(([ref, bytes]) => ({ ref, sha256: sha(bytes), bytes: Buffer.byteLength(bytes) })),
  };
  const save = () => fs.writeFileSync(path.join(root, 'command.json'), JSON.stringify(command));
  save();
  const options = { projectRoot: root, projectId: 'input-pin-fixture', taskId: 'fixture-task', attemptId: randomUUID(),
    resourceId: 'fixture-target', taskRevision: 1, assignmentId: 'fixture-assignment', initiatingSessionId: randomUUID(),
    commandRef: 'command.json', shiftVersion: 'input-pin-source-test' };
  let launched = false, terminal = false;
  t.after(() => {
    if (!launched || terminal) fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    else t.diagnostic('Retained own incomplete lifecycle evidence: ' + root);
  });
  return { root, command, options, save, launched: () => { launched = true; }, terminal: () => { terminal = true; } };
}

async function terminal(f, runId) {
  const file = path.join(f.root, '.nomera-shift', 'operations', runId, 'terminal.json');
  const deadline = Date.now() + 30000;
  while (!fs.existsSync(file) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 75));
  assert.equal(fs.existsSync(file), true, 'the own supervisor recorded a terminal');
  const result = await inspectRun({ projectRoot: f.root, runId });
  assert.ok(['succeeded', 'failed'].includes(result.state), JSON.stringify(result));
  f.terminal();
  return result;
}

test('approved command pins existing inputs without changing their bytes', t => {
  const f = fixture(t);
  const before = fs.readFileSync(path.join(f.root, 'plan.json'));
  const parsed = readCommand(f.root, 'command.json');
  assert.deepEqual(verifyCommandInputs(f.root, parsed.command), f.command.inputs);
  assert.deepEqual(fs.readFileSync(path.join(f.root, 'plan.json')), before);
});

test('legacy commands retain their existing behavior with no input evidence', t => {
  const f = fixture(t);
  delete f.command.inputs;
  f.save();
  assert.deepEqual(verifyCommandInputs(f.root, readCommand(f.root, 'command.json').command), []);
});

test('input size and same-size content changes fail before reservation can launch', async t => {
  const f = fixture(t);
  const file = path.join(f.root, 'plan.json');
  fs.writeFileSync(file, '{"revision":"two"}\n');
  await assert.rejects(() => reserveRun(f.options), code('COMMAND_INPUT_MISMATCH'));
  assert.equal(fs.existsSync(path.join(f.root, 'starts.log')), false);
  fs.appendFileSync(file, 'longer');
  assert.throws(() => verifyCommandInputs(f.root, f.command), code('COMMAND_INPUT_MISMATCH'));
});

test('invalid input shapes, duplicate aliases and input/output overlap are refused', t => {
  const f = fixture(t);
  const good = structuredClone(f.command.inputs);
  for (const value of [[], null, {}, [{ ...good[0], sha256: [good[0].sha256] }],
    [{ ...good[0], bytes: -1 }], [{ ...good[0], unexpected: true }],
    [good[0], { ...good[0], ref: 'WORKER.MJS' }],
    [{ ...good[0], ref: 'result.txt' }], [{ ...good[0], ref: 'command.json' }]]) {
    f.command.inputs = value;
    f.save();
    assert.throws(() => readCommand(f.root, 'command.json'), code('COMMAND_INPUT_INVALID'));
  }
  for (const ref of ['../outside', '/absolute', 'x\\y', 'C:/outside']) {
    f.command.inputs = [{ ...good[0], ref }];
    f.save();
    assert.throws(() => readCommand(f.root, 'command.json'), code('RUN_REFERENCE_INVALID'));
  }
});

test('input path through a junction cannot escape the selected project', t => {
  const f = fixture(t);
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-input-external-'));
  t.after(() => fs.rmSync(external, { recursive: true, force: true }));
  fs.writeFileSync(path.join(external, 'plan.json'), '{"revision":"one"}\n');
  fs.symlinkSync(external, path.join(f.root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
  f.command.inputs = [{ ...f.command.inputs[1], ref: 'linked/plan.json' }];
  f.save();
  assert.throws(() => verifyCommandInputs(f.root, readCommand(f.root, 'command.json').command), code('SYMLINK_PATH_REFUSED'));
});

test('an early input changing while a later input is hashed cannot pass', t => {
  const f = fixture(t);
  const planInode = fs.statSync(path.join(f.root, 'plan.json'), { bigint: true }).ino;
  const original = fs.readSync;
  let changed = false;
  t.mock.method(fs, 'readSync', function (...args) {
    const count = original.apply(fs, args);
    if (!changed && count > 0 && fs.fstatSync(args[0], { bigint: true }).ino === planInode) {
      changed = true;
      fs.appendFileSync(path.join(f.root, 'worker.mjs'), '// drift\n');
    }
    return count;
  });
  assert.throws(() => verifyCommandInputs(f.root, f.command), code('COMMAND_INPUT_CHANGED'));
  assert.equal(changed, true);
});

test('historical reservation replay does not requalify mutable input bytes', async t => {
  const f = fixture(t);
  const reserved = await reserveRun(f.options);
  fs.writeFileSync(path.join(f.root, 'plan.json'), 'advanced plan');
  const replay = await reserveRun(f.options);
  assert.equal(replay.runId, reserved.runId);
  assert.equal(replay.replayed, true);
  if (!supported) { t.diagnostic('Reservation replay checked; fresh launch requires the separate platform support contribution.'); return; }
  let grants = 0;
  await assert.rejects(() => startRun({ projectRoot: f.root, runId: reserved.runId,
    authorizeStart: async () => { grants += 1; } }), code('COMMAND_INPUT_MISMATCH'));
  assert.equal(grants, 0);
  assert.equal(fs.existsSync(path.join(f.root, 'starts.log')), false);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'operations', reserved.runId, 'launch-claim.json')), false);
});

test('worker rechecks approved inputs after grant; drift produces zero payload starts', { skip: !supported }, async t => {
  const f = fixture(t);
  const reserved = await reserveRun(f.options);
  f.launched();
  await startRun({ projectRoot: f.root, runId: reserved.runId, authorizeStart: async reservation => {
    fs.writeFileSync(path.join(f.root, 'plan.json'), 'changed after grant');
    return { ...reservation, authorized: true, reservationAttached: true, grantId: 'fixture-grant' };
  } });
  const result = await terminal(f, reserved.runId);
  assert.equal(result.state, 'failed');
  assert.equal(result.reason, 'COMMAND_INPUT_MISMATCH');
  assert.equal(result.child, null);
  assert.equal(fs.existsSync(path.join(f.root, 'starts.log')), false);
  const repeated = await startRun({ projectRoot: f.root, runId: reserved.runId,
    authorizeStart: () => { throw new Error('an existing attempt cannot authorize again'); } });
  assert.equal(repeated.state, 'failed');
  assert.equal(repeated.runId, reserved.runId);
  assert.equal(fs.existsSync(path.join(f.root, 'starts.log')), false);
});

test('successful own operation records input pins; later input drift never restarts it', { skip: !supported }, async t => {
  const f = fixture(t);
  const reserved = await reserveRun(f.options);
  f.launched();
  await startRun({ projectRoot: f.root, runId: reserved.runId, authorizeStart: async reservation => ({
    ...reservation, authorized: true, reservationAttached: true, grantId: 'fixture-grant',
  }) });
  const result = await terminal(f, reserved.runId);
  assert.equal(result.state, 'succeeded');
  assert.equal(result.inputEvidence.files, 2);
  const evidence = readRecord(f.root, operationDirectory(f.root, reserved.runId), 'input-verification.json');
  assert.equal(evidence.runId, reserved.runId);
  assert.equal(evidence.commandDigest, reserved.commandDigest);
  assert.deepEqual(evidence.inputs, f.command.inputs);
  fs.writeFileSync(path.join(f.root, 'plan.json'), 'advanced after completed');
  const repeated = await startRun({ projectRoot: f.root, runId: reserved.runId,
    authorizeStart: () => { throw new Error('must only inspect the existing run'); } });
  assert.equal(repeated.runId, reserved.runId);
  assert.equal(repeated.state, 'succeeded');
  assert.equal(fs.readFileSync(path.join(f.root, 'starts.log'), 'utf8'), 'start\n');
});

test('nonregular input is rejected before entering the artifact reader', t => {
  const f = fixture(t);
  const target = path.join(f.root, 'directory');
  fs.mkdirSync(target);
  f.command.inputs = [{ ref: 'directory', bytes: fs.lstatSync(target).size, sha256: sha('') }];
  f.save();
  assert.throws(() => verifyCommandInputs(f.root, readCommand(f.root, 'command.json').command), code('COMMAND_INPUT_NOT_FILE'));
});

test('POSIX artifact FIFO and replacement race fail without blocking', { skip: process.platform === 'win32' }, t => {
  const f = fixture(t);
  const moduleUrl = new URL('../src/artifacts.mjs', import.meta.url).href;
  for (const race of [false, true]) {
    const fifo = path.join(f.root, 'fifo-' + race);
    const made = spawnSync('mkfifo', [fifo], { encoding: 'utf8', timeout: 3000, shell: false });
    assert.equal(made.status, 0, made.stderr || made.error?.message);
    const candidate = race ? path.join(f.root, 'candidate.txt') : fifo;
    if (race) fs.writeFileSync(candidate, 'regular before open');
    const script = [
      "import fs from 'node:fs';",
      "const { hashConfinedArtifact } = await import(" + JSON.stringify(moduleUrl) + ");",
      "const [root, candidate, fifo, race] = process.argv.slice(1);",
      "if (race === 'true') { const original = fs.openSync; fs.openSync = function(file, ...args) {",
      "if (file === candidate) { fs.renameSync(candidate, candidate + '.before'); fs.renameSync(fifo, candidate); }",
      "return original.call(fs, file, ...args); }; }",
      "try { hashConfinedArtifact({root, resolvedArtifactRoots:[{declared:root,real:root}]}, candidate); process.exitCode = 3; }",
      "catch (error) { process.stdout.write(error.code || 'NO_CODE'); process.exitCode = error.code === 'ARTIFACT_NOT_FILE' ? 0 : 4; }",
    ].join('\n');
    const checked = spawnSync(process.execPath, ['--input-type=module', '-e', script, f.root, candidate, fifo, String(race)],
      { encoding: 'utf8', timeout: 3000, shell: false });
    assert.equal(checked.error, undefined, 'the confined read must not wait for a FIFO writer');
    assert.equal(checked.status, 0, checked.stderr);
    assert.equal(checked.stdout, 'ARTIFACT_NOT_FILE');
  }
});

test('approved target resource rejects an alternate task writer slot before reservation', async t => {
  const f = fixture(t);
  await assert.rejects(() => reserveRun({ ...f.options, resourceId: 'another-writer-slot' }), code('COMMAND_RESOURCE_MISMATCH'));
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'operations')), false);
  assert.equal(fs.existsSync(path.join(f.root, 'starts.log')), false);
  const matched = await reserveRun(f.options);
  assert.equal(matched.resourceId, 'fixture-target');
});

test('resource field validation and legacy omission retain explicit semantics', async t => {
  const f = fixture(t);
  for (const resource of ['', ['fixture-target'], null, '../target', 'x'.repeat(129)]) {
    f.command.resourceId = resource;
    f.save();
    assert.throws(() => readCommand(f.root, 'command.json'), code('COMMAND_RESOURCE_INVALID'));
  }
  delete f.command.resourceId;
  f.save();
  const reserved = await reserveRun({ ...f.options, resourceId: 'legacy-resource' });
  assert.equal(reserved.resourceId, 'legacy-resource');
});
