import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/nomera-shift.mjs', import.meta.url));

function emptyProject(t) {
  const root = fs.mkdtempSync(path.join(process.env.NOMERA_SHIFT_TEST_TMP_ROOT || os.tmpdir(), 'shift-scoped-help-'));
  t.after(() => {
    // Keep unexpected artifacts available if a help path ever starts writing.
    if (fs.readdirSync(root).length === 0) fs.rmdirSync(root);
  });
  return root;
}

function invoke(root, args) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(NOMERA_SHIFT_|NODE_|NPM_)/i.test(key)) delete env[key];
  }
  env.NODE_DISABLE_COMPILE_CACHE = '1';
  const child = spawnSync(process.execPath, [cli, ...args], {
    cwd: root, env, timeout: 15000, maxBuffer: 65536,
  });
  assert.equal(child.error, undefined);
  assert.equal(child.signal, null);
  assert.equal(child.status, 0, child.stderr?.toString('utf8'));
  assert.equal(child.stderr.length, 0);
  assert.ok(child.stdout.length > 0 && child.stdout.length <= 2048,
    'The complete UTF-8 JSON response and its LF must fit the ordinary output budget.');
  assert.equal(child.stdout.at(-1), 10);
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(child.stdout));
  assert.equal(value.ok, true);
  assert.deepEqual(fs.readdirSync(root), [], 'Help must not create authority, details or cache.');
  return value;
}

const taskCases = [
  { action: 'finish', operands: ['--evidence REF'], guidance: ['task verify', 'reviewRef', 'task review'] },
  { action: 'transfer', operands: ['--to-agent-id UUID', '--to-agent NAME', '--reason TEXT', '--to-role ROLE'] },
  { action: 'review', operands: ['--decision accepted|rejected', '--artifact REF', '--reason TEXT'], guidance: ['manual/textual', 'reviewRef', 'task finish --evidence REF'] },
  { action: 'verify', operands: [], guidance: ['supported', 'manual/textual', 'task review'] },
];

for (const { action, operands, guidance = [] } of taskCases) {
  test('task ' + action + ' --help exposes its operands without a project', { timeout: 30000 }, t => {
    const root = emptyProject(t);
    const value = invoke(root, ['task', action, '--help']);
    assert.equal(value.kind, 'task-' + action + '-help');
    assert.ok(value.usage.startsWith('nomera-shift task ' + action + ' TASK_ID'));
    assert.ok(!value.usage.includes('nomera-shift doctor'));
    for (const operand of operands) assert.ok(value.usage.includes(operand), operand);
    for (const text of guidance) assert.ok(value.behavior.includes(text), text);
    if (action === 'verify') assert.equal(value.usage, 'nomera-shift task verify TASK_ID');
    for (const flag of ['--project PATH', '--agent-id UUID', '--agent NAME', '--request-id ID']) {
      assert.ok(value.globals.includes(flag), flag);
    }
    assert.ok(value.fences.includes('--revision N'));
    assert.ok(value.fences.includes('--assignment ID'));
    assert.equal(value.fences.includes('--generation N'), action !== 'verify');
  });
}

test('role --help separates reads, join and policy commands without a project', { timeout: 30000 }, t => {
  const root = emptyProject(t);
  const value = invoke(root, ['role', '--help']);
  assert.equal(value.kind, 'role-help');
  assert.ok(Array.isArray(value.usage));
  assert.ok(value.usage.every(line => line.startsWith('nomera-shift role ')));
  const commands = [
    'list [--offset N] [--limit N] [--snapshot TOKEN]',
    'show ROLE',
    'next [--role ROLE] [--wait-ms N]',
    'join',
    'policy-seed --policy-revision null',
    'policy-update --delta JSON --policy-revision null|N',
    'create --definition JSON --policy-revision null|N',
    'update --definition JSON --policy-revision null|N',
    'retire ROLE --policy-revision null|N',
  ];
  for (const command of commands) assert.ok(value.usage.includes('nomera-shift role ' + command), command);
  assert.equal(value.project, '--project PATH');
  assert.ok(value.identity.includes('--agent-id UUID --agent NAME'));
  assert.ok(value.requests.includes('--request-id ID'));
});

test('scoped help preserves version, existing help and delegated routing', { timeout: 30000 }, t => {
  const root = emptyProject(t);
  const global = invoke(root, ['--help']);
  assert.ok(global.usage.includes('nomera-shift doctor'));
  const version = invoke(root, ['--version']);
  assert.deepEqual(invoke(root, ['task', 'finish', '--help', '--version']), version);
  assert.deepEqual(invoke(root, ['role', '--help', '--version']), version);
  assert.equal(invoke(root, ['task', 'create', '--help']).kind, 'task-create-help');
  assert.equal(invoke(root, ['role', 'create', '--help']).kind, 'role-policy-help');
  assert.equal(invoke(root, ['game', '--help']).kind, 'game-help');
  assert.equal(invoke(root, ['agents', '--help']).kind, 'agent-census-help');
  const usage = invoke(root, ['usage', '--help']);
  assert.ok(JSON.stringify(usage).includes('nomera-shift usage'));
  assert.notDeepEqual(usage, global);
});
