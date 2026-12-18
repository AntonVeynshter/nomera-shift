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
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
  const root = path.join(outer, 'project');
  const src = path.join(root, 'src');
  fs.mkdirSync(src, { recursive: true });
  return { root, src, profile: { schemaVersion: 1, projectId: 'source-scan-budget-fixture',
    root, privateRoot: path.join(root, '.nomera-shift'), artifactRoots: ['absent-artifacts'],
    sourceRead: { roots: ['src'] } } };
}

function outcome(invoke) {
  try {
    const result = invoke();
    return { accepted: true, totalEntries: result.totalEntries,
      regularFileCount: result.fileStats?.regularFileCount };
  } catch (error) {
    return { code: error.code };
  }
}

test('plain and counted source lists enforce the retained-path cap before returning a page', t => {
  const f = fixture(t);
  const count = 2800;
  for (let index = 0; index < count; index += 1) {
    const name = String(index).padStart(4, '0') + '-' + 'x'.repeat(242) + '.md';
    assert.equal(Buffer.byteLength(name), 250);
    fs.writeFileSync(path.join(f.src, name), '');
  }
  // The full child path and both retained names already exceed the cap,
  // independently of the platform's temporary-directory spelling.
  assert.ok(count * 250 * 3 > MAX_PATH_BYTES);
  assert.ok(count < 10000);

  let opens = 0;
  let closes = 0;
  const originalOpen = fs.opendirSync;
  t.mock.method(fs, 'opendirSync', function (...args) {
    const stream = Reflect.apply(originalOpen, this, args);
    opens += 1;
    const originalClose = stream.closeSync;
    stream.closeSync = function (...closeArgs) {
      closes += 1;
      return Reflect.apply(originalClose, this, closeArgs);
    };
    return stream;
  });
  const results = [
    outcome(() => listSourcePage(f.profile, { path: 'src', limit: 1 })),
    outcome(() => listSourcePage(f.profile, { path: 'src', limit: 1,
      countBefore: '2100-01-01T00:00:00Z', countExtensions: ['.md'] })),
  ];
  t.diagnostic(JSON.stringify({ fixtureEntries: count, minimumRetainedPathBytes: count * 250 * 3,
    results, opens, closes }));
  assert.equal(opens, 2);
  assert.equal(closes, 2, 'each acquired directory closes on the limit refusal');
  assert.deepEqual(results, [{ code: 'SOURCE_LIST_SCAN_LIMIT' }, { code: 'SOURCE_LIST_SCAN_LIMIT' }]);
  assert.equal(fs.existsSync(f.profile.privateRoot), false);
  assert.equal(fs.existsSync(path.join(f.root, 'absent-artifacts')), false);
});

test('internal source consumers cannot raise the retained-path ceiling', t => {
  const f = fixture(t);
  const results = [MAX_PATH_BYTES + 1, Number.MAX_SAFE_INTEGER].map(maxPathBytes =>
    outcome(() => scanSourceDirectory(f.profile, 'src', { maxPathBytes })));
  t.diagnostic(JSON.stringify({ oversizedBudgetResults: results }));
  assert.deepEqual(results, [{ code: 'SOURCE_LIST_INPUT_INVALID' }, { code: 'SOURCE_LIST_INPUT_INVALID' }]);
});

test('internal source consumers retain exact and smaller path budgets including zero', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.src, 'alpha.mjs'), '');
  fs.writeFileSync(path.join(f.src, 'emoji-😀.md'), '');
  const first = scanSourceDirectory(f.profile, 'src');
  assert.ok(first.retainedPathBytes > 0 && first.retainedPathBytes < MAX_PATH_BYTES);
  for (const maxPathBytes of [first.retainedPathBytes, MAX_PATH_BYTES]) {
    const repeated = scanSourceDirectory(f.profile, 'src', { maxPathBytes });
    assert.deepEqual(repeated.entries, first.entries);
    assert.equal(repeated.snapshot, first.snapshot);
  }
  for (const maxPathBytes of [0, first.retainedPathBytes - 1]) {
    assert.throws(() => scanSourceDirectory(f.profile, 'src', { maxPathBytes }),
      { code: 'SOURCE_LIST_SCAN_LIMIT' });
  }
});
