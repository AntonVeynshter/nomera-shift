import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { listSourcePage } from '../src/source-list.mjs';
import { scanSourceDirectory } from '../src/source-scan.mjs';

const MAX_PATH_BYTES = 2 * 1024 * 1024;

function fixture(t) {
  const outer = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-source-scan-budget-')));
  t.after(() => {
    fs.rmSync(outer, { recursive: true, force: true });
    assert.equal(fs.existsSync(outer), false);
  });
  const root = path.join(outer, 'project');
  const directory = path.join(root, 'src');
  fs.mkdirSync(directory, { recursive: true });
  const profile = { projectId: 'source-scan-budget', root, sourceRead: { roots: ['src'] } };
  return { profile, directory };
}

test('ordinary source listing refuses retained paths above 2 MiB below the entry limit', t => {
  const { profile, directory } = fixture(t);
  // 3200 legal 220-byte names remain below 10000 entries while their retained
  // absolute paths and names exceed 2 MiB even under a short temporary root.
  for (let index = 0; index < 3200; index += 1) {
    fs.writeFileSync(path.join(directory, String(index).padStart(4, '0') + '-' + 'x'.repeat(215)), '');
  }
  assert.throws(() => listSourcePage(profile, { path: 'src' }),
    error => error.code === 'SOURCE_LIST_SCAN_LIMIT');
});

test('internal source scans preserve exact reduced path budgets without enlarging the module cap', t => {
  const { profile, directory } = fixture(t);
  fs.writeFileSync(path.join(directory, 'alpha.mjs'), '');
  fs.writeFileSync(path.join(directory, 'beta.mjs'), '');
  const observed = scanSourceDirectory(profile, 'src', { maxPathBytes: MAX_PATH_BYTES });
  assert.equal(observed.entries.length, 2);
  assert.ok(observed.retainedPathBytes > 0 && observed.retainedPathBytes < MAX_PATH_BYTES);
  const exact = scanSourceDirectory(profile, 'src', { maxPathBytes: observed.retainedPathBytes });
  assert.equal(exact.snapshot, observed.snapshot);
  assert.equal(exact.retainedPathBytes, observed.retainedPathBytes);
  for (const maxPathBytes of [0, observed.retainedPathBytes - 1]) {
    assert.throws(() => scanSourceDirectory(profile, 'src', { maxPathBytes }),
      error => error.code === 'SOURCE_LIST_SCAN_LIMIT');
  }
  for (const maxPathBytes of [MAX_PATH_BYTES + 1, Infinity]) {
    assert.throws(() => scanSourceDirectory(profile, 'src', { maxPathBytes }),
      error => error.code === 'SOURCE_LIST_INPUT_INVALID');
  }
});
