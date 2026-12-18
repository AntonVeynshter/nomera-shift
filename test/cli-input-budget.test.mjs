import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs, runCLI } from '../src/cli.mjs';

const LIMIT = 65536;
const tooLarge = callback => assert.throws(callback, { code: 'ARGUMENT_TOO_LARGE' });

test('CLI accepts exactly 65536 decoded ASCII bytes including its argument separator', () => {
  const exact = 'a'.repeat(65535);
  assert.equal(Buffer.byteLength(exact, 'utf8') + 1, LIMIT);
  assert.deepEqual(parseArgs([exact]), { flags: {}, positional: [exact] });
  tooLarge(() => parseArgs([exact + 'a']));
});

test('CLI counts Cyrillic and supplementary characters as UTF-8 bytes', () => {
  const cases = ['я'.repeat(32767) + 'a', '🌍'.repeat(16383) + 'abc'];
  for (const exact of cases) {
    assert.equal(Buffer.byteLength(exact, 'utf8') + 1, LIMIT);
    assert.deepEqual(parseArgs([exact]), { flags: {}, positional: [exact] });
    tooLarge(() => parseArgs([exact + 'a']));
  }
});

test('CLI counts decoded quote and backslash characters without adding JSON escaping', () => {
  const exact = ['"', String.fromCharCode(92)].join('').repeat(32767) + 'x';
  assert.equal(Buffer.byteLength(exact, 'utf8') + 1, LIMIT);
  assert.ok(Buffer.byteLength(JSON.stringify([exact]), 'utf8') > LIMIT);
  assert.deepEqual(parseArgs([exact]), { flags: {}, positional: [exact] });
  tooLarge(() => parseArgs([exact + 'x']));
});

test('CLI applies one aggregate budget across individually smaller arguments', () => {
  const exact = ['a'.repeat(32767), 'b'.repeat(32767)];
  assert.deepEqual(parseArgs(exact), { flags: {}, positional: exact });
  tooLarge(() => parseArgs([...exact, '']));
  tooLarge(() => parseArgs([exact[0], exact[1] + 'b']));
});

test('empty arguments consume separators and cannot evade the aggregate bound', () => {
  const exact = Array(65536).fill('');
  const parsed = parseArgs(exact);
  assert.deepEqual(parsed.flags, {});
  assert.equal(parsed.positional.length, 65536);
  assert.ok(parsed.positional.every(value => value === ''));
  tooLarge(() => parseArgs([...exact, '']));
});

test('inline values, separate values and the option terminator retain their syntax at the boundary', () => {
  const exactValue = 'x'.repeat(65528);
  assert.equal(Buffer.byteLength('--name=' + exactValue, 'utf8') + 1, LIMIT);
  assert.deepEqual(parseArgs(['--name=' + exactValue]), { flags: { name: exactValue }, positional: [] });
  assert.deepEqual(parseArgs(['--name', exactValue]), { flags: { name: exactValue }, positional: [] });
  tooLarge(() => parseArgs(['--name=' + exactValue + 'x']));
  tooLarge(() => parseArgs(['--name', exactValue + 'x']));

  const literal = '--name=' + 'x'.repeat(65525);
  assert.equal(3 + Buffer.byteLength(literal, 'utf8') + 1, LIMIT);
  assert.deepEqual(parseArgs(['--', literal]), { flags: {}, positional: [literal] });
  tooLarge(() => parseArgs(['--', literal + 'x']));
  assert.deepEqual(parseArgs(['--name=', '--', '--help']),
    { flags: { name: '' }, positional: ['--help'] });
});

test('ordinary type checks precede the cap, which precedes option parsing', () => {
  const oversized = 'x'.repeat(65536);
  for (const args of [null, '--version', [1], ['task', ['show']], [oversized, false]]) {
    assert.throws(() => parseArgs(args), { code: 'ARGUMENT_INVALID' });
  }
  for (const args of [['--name=one', '--name=two'], ['--help', '--help'], ['--help=true']]) {
    assert.throws(() => parseArgs(args), { code: 'ARGUMENT_INVALID' });
  }
  for (const args of [['--name'], ['--name', '--other']]) {
    assert.throws(() => parseArgs(args), { code: 'ARGUMENT_MISSING' });
  }
  tooLarge(() => parseArgs(['--name=one', '--name=two', oversized]));
  tooLarge(() => parseArgs(['--name', '--other', oversized]));
  assert.deepEqual(parseArgs(['--version']), { flags: { version: true }, positional: [] });
});

test('oversize input is refused before help, version, capabilities, project work or service dispatch', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cli-input-budget-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const project = path.join(root, 'never-created-project');
  const marker = 'do-not-echo-this-argument-';
  const oversized = marker + 'x'.repeat(65536);
  const calls = [];
  const unexpected = name => () => {
    calls.push(name);
    assert.fail('Oversize input reached ' + name);
  };
  const options = {
    cwd: root, env: {},
    openStore: unexpected('openStore'),
    readRoleContext: unexpected('readRoleContext'),
    readTaskInventory: unexpected('readTaskInventory'),
    inspect: unexpected('inspect'),
    launch: unexpected('launch'),
  };
  const cases = [
    ['--version', '--project', oversized],
    ['--help', '--project', oversized],
    ['task', 'create', '--help', '--title', oversized],
    ['game', '--help', oversized],
    ['usage', '--help', oversized],
    ['agents', '--help', oversized],
    ['doctor', '--project', project, oversized],
    ['init', '--source-only', '--project', project, '--id', oversized],
    ['task', 'create', '--project', project,
      '--agent-id', '11111111-1111-4111-8111-111111111111', '--agent', 'Budget fixture',
      '--request-id', 'input-budget-create', '--title', 'Synthetic task',
      '--acceptance', 'Synthetic criterion', '--source', oversized],
  ];
  for (const args of cases) {
    const result = await runCLI(args, options);
    assert.equal(result.exitCode, 1, args[0]);
    assert.equal(JSON.parse(result.output).error.code, 'ARGUMENT_TOO_LARGE', args[0]);
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    assert.equal(result.output.includes(marker), false);
    assert.deepEqual(calls, []);
    assert.deepEqual(fs.readdirSync(root), [], 'No project or detail may be created.');
  }
});
