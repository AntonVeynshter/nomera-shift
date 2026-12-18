import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runCLI } from '../src/cli.mjs';

const cli = fileURLToPath(new URL('../bin/nomera-shift.mjs', import.meta.url));
const readGlobals = ['project', 'agent-id', 'agent', 'help', 'version'];
const writeGlobals = [...readGlobals, 'request-id', 'revision', 'assignment', 'generation', 'owner-proof', 'policy-revision'];
const cases = [
  { command: 'task finish', required: ['TASK_ID', '--evidence'], options: [...writeGlobals, 'evidence'] },
  { command: 'task transfer', required: ['TASK_ID', '--to-agent-id', '--to-agent', '--reason'], options: [...writeGlobals, 'to-agent-id', 'to-agent', 'to-role', 'reason'] },
  { command: 'task reassign', required: ['TASK_ID', '--to-agent-id', '--to-agent', '--reason'], options: [...writeGlobals, 'to-agent-id', 'to-agent', 'to-role', 'reason'] },
  { command: 'task review', required: ['TASK_ID', '--decision', 'accepted', 'rejected', '--artifact', '--reason'], options: [...writeGlobals, 'decision', 'artifact', 'reason'], references: ['task finish --evidence REF'] },
  { command: 'task verify', required: ['TASK_ID'], options: [...readGlobals, 'request-id', 'revision', 'assignment'] },
  { command: 'role', required: ['list', 'show', 'next', 'join'] },
  { command: 'role list', required: ['--offset', '--limit', '--snapshot'], options: [...readGlobals, 'offset', 'limit', 'snapshot'] },
  { command: 'role show', required: ['ROLE'], options: readGlobals },
  { command: 'role next', required: ['--role', '--wait-ms'], options: [...readGlobals, 'role', 'wait-ms'] },
  { command: 'role join', required: ['--agent-id'], options: writeGlobals },
];

function checkHelp(result, item) {
  assert.equal(result.exitCode, 0, result.output);
  const bytes = Buffer.from(result.output, 'utf8');
  assert.ok(bytes.length > 0 && bytes.length <= 2048, 'The complete help reply, including LF, must fit 2048 UTF-8 bytes.');
  assert.equal(bytes.at(-1), 10);
  const output = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  assert.equal(output.ok, true);
  const usage = Array.isArray(output.usage) ? output.usage : [output.usage];
  assert.ok(usage.length > 0);
  const prefix = 'nomera-shift ' + item.command;
  for (const line of usage) {
    assert.equal(typeof line, 'string', 'Command help must include a usage synopsis.');
    assert.ok(line === prefix || line.startsWith(prefix + ' '), 'Expected only usage for ' + item.command + ': ' + line);
  }
  const text = JSON.stringify(output);
  for (const token of item.required) assert.ok(text.includes(token), item.command + ' must explain ' + token);
  if (item.options) {
    // A qualified follow-up command retains its own options, not this command's.
    // Exempt only the exact documented reference; a bare or misplaced flag still fails.
    const ownText = (item.references ?? []).reduce((value, reference) => {
      assert.ok(output.behavior.includes(reference), item.command + ' must explain ' + reference);
      return value.replace(JSON.stringify(output.behavior), JSON.stringify(output.behavior.replaceAll(reference, '')));
    }, text);
    const advertised = [...ownText.matchAll(/--([a-z][a-z-]*)\b/g)].map(match => match[1]);
    for (const option of advertised) assert.ok(item.options.includes(option), item.command + ' advertises inapplicable --' + option);
    assert.ok(advertised.includes('project'), item.command + ' must explain project selection.');
    for (const option of ['owner-proof', 'policy-revision']) {
      if (item.options.includes(option)) {
        assert.ok(advertised.includes(option), item.command + ' must advertise the optional --' + option + ' input.');
      }
    }
  }
  if (item.command === 'role join') {
    assert.ok(!text.includes('TASK_ID'), 'role join does not accept a positional task selector.');
    assert.ok(!/--role\b/.test(text), 'role join must not claim to support a role selector.');
  }
}

for (const item of cases) {
  test(item.command + ' --help is specific, bounded and does not open a project or run work', async () => {
    const root = fs.mkdtempSync(path.join(process.env.NOMERA_SHIFT_TEST_TMP_ROOT || os.tmpdir(), 'shift-command-help-'));
    const calls = [];
    const forbidden = name => () => { calls.push(name); throw new Error('Help called ' + name); };
    try {
      const result = await runCLI([...item.command.split(' '), '--help'], {
        cwd: root, env: {},
        openStore: forbidden('openStore'),
        readRoleContext: forbidden('readRoleContext'),
        readTaskInventory: forbidden('readTaskInventory'),
        inspect: forbidden('inspect'),
        launch: forbidden('launch'),
        roleWait: forbidden('roleWait'),
      });
      assert.deepEqual(calls, [], 'Help must return before storage, role selection or runner dispatch.');
      assert.deepEqual(fs.readdirSync(root), [], 'Help must not create a project, authority, details or cache.');
      checkHelp(result, item);
    } finally {
      if (fs.readdirSync(root).length === 0) fs.rmdirSync(root);
    }
  });
}

test('public CLI entry returns command help without project discovery or initialization',
  { timeout: 30000 }, () => {
    const root = fs.mkdtempSync(path.join(process.env.NOMERA_SHIFT_TEST_TMP_ROOT || os.tmpdir(), 'shift-command-help-entry-'));
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^(NOMERA_SHIFT_|NODE_|NPM_)/i.test(key)) delete env[key];
    env.NODE_DISABLE_COMPILE_CACHE = '1';
    let child;
    try {
      for (const command of ['task finish', 'role join']) {
        const item = cases.find(value => value.command === command);
        child = spawnSync(process.execPath, [cli, ...command.split(' '), '--help'], {
          cwd: root, env, timeout: 15000, maxBuffer: 65536,
        });
        assert.equal(child.error, undefined);
        assert.equal(child.signal, null);
        assert.equal(child.status, 0, child.stderr?.toString('utf8'));
        checkHelp({ exitCode: child.status, output: child.stdout.toString('utf8') }, item);
        assert.deepEqual(fs.readdirSync(root), []);
      }
    } finally {
      if (child?.status === 0 && child.error === undefined && child.signal === null &&
          fs.readdirSync(root).length === 0) fs.rmdirSync(root);
    }
  });
