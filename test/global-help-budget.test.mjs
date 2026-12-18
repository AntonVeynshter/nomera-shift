import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/nomera-shift.mjs', import.meta.url));

test('global --help succeeds within 2048 UTF-8 bytes without a project or initialization',
  { timeout: 30000 }, () => {
    const root = fs.mkdtempSync(path.join(process.env.NOMERA_SHIFT_TEST_TMP_ROOT || os.tmpdir(), 'shift-help-entry-'));
    const env = { ...process.env };
    for (const key of Object.keys(env)) {
      if (/^(NOMERA_SHIFT_|NODE_|NPM_)/i.test(key)) delete env[key];
    }
    env.NODE_DISABLE_COMPILE_CACHE = '1';
    let child;
    try {
      assert.deepEqual(fs.readdirSync(root), []);
      child = spawnSync(process.execPath, [cli, '--help'], {
        cwd: root, env, timeout: 15000, maxBuffer: 65536,
      });
      assert.equal(child.error, undefined);
      assert.equal(child.signal, null);
      assert.equal(child.status, 0, child.stderr?.toString('utf8'));
      assert.ok(child.stdout.length > 0 && child.stdout.length <= 2048,
        'Count the complete stdout bytes, including its terminal newline.');
      assert.equal(child.stdout.at(-1), 10);
      const output = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(child.stdout));
      assert.equal(output.ok, true);
      assert.ok(Array.isArray(output.usage) && output.usage.length > 0);
      assert.ok(output.usage.every(line => typeof line === 'string' && line.length > 0));
      assert.deepEqual(fs.readdirSync(root), [], 'Help must not create a project, authority, details or cache.');
    } finally {
      // Preserve a failed/ambiguous child fixture for inspection.
      if (child?.status === 0 && child.error === undefined && child.signal === null &&
          fs.readdirSync(root).length === 0) fs.rmdirSync(root);
    }
  });
