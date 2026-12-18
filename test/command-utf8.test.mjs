import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readCommand } from '../src/lifecycle-internal.mjs';
import { runCLI } from '../src/cli.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-command-utf8-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  const command = {
    schemaVersion: 1, executable: process.execPath, args: ['ARG_BYTES'], cwd: '.',
    artifacts: ['result.json'], resultRef: 'result.json',
  };
  const writeApproved = bytes => {
    fs.writeFileSync(path.join(root, 'command.json'), bytes);
    const digest = sha(bytes);
    fs.writeFileSync(path.join(root, '.nomera-shift', 'profile.json'), JSON.stringify({
      schemaVersion: 1, projectId: 'command-utf8-fixture',
      storage: { adapter: 'sqlite', file: 'coordination.sqlite' },
      artifactRoots: ['.'],
      acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
      runner: { adapter: 'local', commands: { 'command.json': digest } },
    }));
    return digest;
  };
  const malformed = bytes => {
    const [before, after] = JSON.stringify(command).split('ARG_BYTES');
    return Buffer.concat([Buffer.from(before), Buffer.from(bytes), Buffer.from(after)]);
  };
  return { root, command, writeApproved, malformed };
}

for (const [name, invalid] of [
  ['lone continuation byte', [0x80]],
  ['incomplete multibyte sequence', [0xe2, 0x82]],
  ['overlong sequence', [0xc0, 0xaf]],
]) {
  test('command reader refuses a ' + name + ' inside an approved argument', t => {
    const f = fixture(t);
    const bytes = f.malformed(invalid);
    const digest = f.writeApproved(bytes);
    assert.throws(() => readCommand(f.root, 'command.json', '0'.repeat(64)),
      error => error?.code === 'COMMAND_CHANGED');
    assert.throws(() => readCommand(f.root, 'command.json', digest),
      error => error?.code === 'COMMAND_INVALID');
    assert.deepEqual(fs.readFileSync(path.join(f.root, 'command.json')), bytes);
  });
}

test('command reader preserves valid Unicode and the raw approved digest', t => {
  const f = fixture(t);
  f.command.args = ['Command \u{1f9ed}', '\ufffd', '\ufeffinside'];
  const bytes = Buffer.from(JSON.stringify(f.command));
  const digest = f.writeApproved(bytes);
  const observed = readCommand(f.root, 'command.json', digest);
  assert.deepEqual(observed.command, f.command);
  assert.equal(observed.commandDigest, digest);
  const withBOM = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), bytes]);
  assert.throws(() => readCommand(f.root, 'command.json', f.writeApproved(withBOM)),
    error => error?.code === 'COMMAND_INVALID');
});

test('ordinary CLI command check refuses malformed UTF-8 without creating task or operation state', async t => {
  const f = fixture(t);
  const bytes = f.malformed([0x80]);
  f.writeApproved(bytes);
  let stores = 0;
  const result = await runCLI(['command', 'check', 'command.json'], {
    cwd: f.root, env: {},
    openStore: () => { stores += 1; throw new Error('Command check must not open task storage.'); },
  });
  assert.equal(result.exitCode, 1, result.output);
  assert.equal(JSON.parse(result.output).error.code, 'COMMAND_INVALID');
  assert.equal(stores, 0);
  assert.deepEqual(fs.readdirSync(path.join(f.root, '.nomera-shift')), ['profile.json']);
  assert.equal(fs.existsSync(path.join(f.root, 'result.json')), false);
  assert.deepEqual(fs.readFileSync(path.join(f.root, 'command.json')), bytes);
});
