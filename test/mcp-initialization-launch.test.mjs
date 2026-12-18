import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const mcpBin = fileURLToPath(new URL('../bin/nomera-shift-mcp.mjs', import.meta.url));

test('explicit MCP initialization launch rejects ambiguous mode and identity before creating a project', t => {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-init-launch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  fs.writeFileSync(path.join(root, 'sentinel.txt'), 'preserved');
  const invalid = [
    ['--initialize', 'automatic'],
    ['--initialize', 'task', '--initialize', 'source-only'],
    ['--initialize', 'task', '--agent-id', '11111111-2222-4333-8444-555555555555', '--agent', 'Caller'],
    ['--initialize', 'source-only', '--agent', 'Partial caller'],
    ['--initialize'],
    ['--initialize=task'],
  ];
  for (const args of invalid) {
    const result = spawnSync(process.execPath, [mcpBin, '--project', root, ...args], {
      cwd: root, encoding: 'utf8', timeout: 20000,
    });
    assert.equal(result.error, undefined);
    assert.equal(result.signal, null);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, '');
    const value = JSON.parse(result.stderr);
    assert.equal(value.ok, false);
    assert.equal(value.error.code, 'MCP_ARGUMENTS_INVALID');
    assert.ok(Buffer.byteLength(result.stderr, 'utf8') <= 2048);
    assert.deepEqual(fs.readdirSync(root), ['sentinel.txt']);
    assert.equal(fs.readFileSync(path.join(root, 'sentinel.txt'), 'utf8'), 'preserved');
  }
});
