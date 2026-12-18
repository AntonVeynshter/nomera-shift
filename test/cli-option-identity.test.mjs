import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs, runCLI } from '../src/cli.mjs';

test('CLI retains every option name in its ordinary flags object', () => {
  for (const args of [
    ['--__proto__', 'value'], ['--__proto__=value'],
    ['--constructor', 'value'], ['--toString=value'],
  ]) {
    const { flags, positional } = parseArgs(args);
    const name = args[0].slice(2).split('=')[0];
    assert.equal(Object.getPrototypeOf(flags), Object.prototype);
    assert.deepEqual(Object.keys(flags), [name]);
    assert.equal(Object.hasOwn(flags, name), true);
    assert.equal(flags[name], 'value');
    assert.deepEqual(positional, []);
  }
});

test('CLI rejects repeated option names across inline and separate forms', () => {
  for (const first of [['--__proto__', 'first'], ['--__proto__=first']]) {
    for (const second of [['--__proto__', 'second'], ['--__proto__=second']]) {
      assert.throws(() => parseArgs([...first, ...second]), { code: 'ARGUMENT_INVALID' });
    }
  }
  assert.deepEqual(parseArgs(['--', '--__proto__=literal', '--__proto__', 'text']),
    { flags: {}, positional: ['--__proto__=literal', '--__proto__', 'text'] });
});

test('CLI refuses unsupported option names before source initialization or task dispatch', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-cli-option-identity-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const calls = [];
  const unexpected = name => () => {
    calls.push(name);
    assert.fail('Unsupported option reached ' + name);
  };
  const options = {
    cwd: root, env: {},
    openStore: unexpected('openStore'),
    readTaskInventory: unexpected('readTaskInventory'),
  };
  for (const command of [
    ['init', '--source-only', '--id', 'cli-option-identity-fixture'],
    ['task', 'list'],
  ]) {
    for (const extra of [['--__proto__', 'value'], ['--__proto__=value']]) {
      const result = await runCLI([...command, '--project', root, ...extra], options);
      assert.equal(result.exitCode, 1, command[0] + ' must refuse an unsupported option');
      assert.equal(JSON.parse(result.output).error.code, 'OPTION_UNKNOWN');
      assert.deepEqual(calls, []);
      assert.deepEqual(fs.readdirSync(root), [], 'Refused input must create no profile, store or detail.');
    }
  }
});
