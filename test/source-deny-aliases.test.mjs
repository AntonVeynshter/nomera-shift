import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readSourcePage } from '../src/source-read.mjs';
import { listSourcePage } from '../src/source-list.mjs';
import { findSourcePage } from '../src/source-find.mjs';

const TEXT = Object.freeze({
  'blocked.txt': 'OWNED_DENIED_CHILD_MARKER\n',
  'Mixed.txt': 'OWNED_MIXED_FILE_MARKER\n',
  'allowed.txt': 'OWNED_PERMITTED_SIBLING\n',
});

function withFixture(run) {
  // Canonicalize the temporary parent so a platform's /tmp alias is not
  // accidentally the path under test.
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, 'shift-source-deny-alias-'));
  try {
    fs.mkdirSync(path.join(root, 'src', 'module'), { recursive: true });
    for (const [name, text] of Object.entries(TEXT)) {
      fs.writeFileSync(path.join(root, 'src', 'module', name), text, { flag: 'wx' });
    }
    run(root);
    assert.deepEqual(fs.readdirSync(root), ['src'], 'source operations must not create project state');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function configured(root, deniedPaths) {
  return { root, projectId: 'deny-alias-tests', sourceRead: { roots: ['src'], deniedPaths } };
}

function requireCaseAliases(t, root, pairs) {
  const observations = [];
  for (const [canonical, alias] of pairs) {
    const original = fs.lstatSync(path.join(root, canonical), { bigint: true });
    let alternative;
    try {
      alternative = fs.lstatSync(path.join(root, alias), { bigint: true });
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
      t.skip('Filesystem case-alias prerequisite unavailable for ' + canonical + ' / ' + alias + '.');
      return false;
    }
    const sameKind = (original.isFile() && alternative.isFile()) ||
      (original.isDirectory() && alternative.isDirectory());
    if (original.isSymbolicLink() || alternative.isSymbolicLink() || !sameKind ||
        original.ino === 0n || original.dev !== alternative.dev || original.ino !== alternative.ino) {
      t.skip('Case spellings do not identify the same ordinary filesystem object: ' + canonical + ' / ' + alias + '.');
      return false;
    }
    observations.push({ canonical, alias, dev: String(original.dev), ino: String(original.ino), sameObject: true });
  }
  t.diagnostic(JSON.stringify({ kind: 'real-case-alias-prerequisite', platform: process.platform, observations }));
  return true;
}

function sourceDenied(action, marker) {
  assert.throws(action, error => {
    assert.equal(error.code, 'SOURCE_READ_PATH_DENIED');
    assert.equal(error.details?.reason, 'configured-deny');
    const printed = String(error.message) + JSON.stringify({ code: error.code, details: error.details });
    assert.equal(printed.includes(marker.trimEnd()), false, 'a refusal must not echo source content');
    return true;
  });
}

function assertPermitted(profile, reference) {
  const text = TEXT['allowed.txt'];
  const page = readSourcePage(profile, { path: reference });
  assert.equal(page.chunk, text);
  assert.equal(page.nextOffset, null);
  const literal = text.trimEnd();
  const found = findSourcePage(profile, { path: reference, literal });
  assert.deepEqual(found.matches, [{ start: 0, end: Buffer.byteLength(literal) }]);
  assert.equal(found.nextOffset, null);
}

function assertListing(profile, reference, expectedNames, excludedCount) {
  const page = listSourcePage(profile, { path: reference });
  assert.deepEqual(page.entries.map(entry => entry.name).sort(), [...expectedNames].sort());
  assert.equal(page.entries.every(entry => entry.type === 'file'), true);
  assert.equal(page.totalEntries, expectedNames.length);
  assert.equal(page.nextOffset, null);
  assert.equal(page.excludedCount, excludedCount);
}

test('a canonical denied child remains omitted through a real parent-directory case alias', t => {
  withFixture(root => {
    if (!requireCaseAliases(t, root, [['src/module', 'src/MODULE']])) return;
    const profile = configured(root, ['src/module/blocked.txt']);
    for (const directory of ['src/module', 'src/MODULE']) {
      assertListing(profile, directory, ['Mixed.txt', 'allowed.txt'], 1);
      assertPermitted(profile, directory + '/allowed.txt');
    }
    // Establish the directly spelled exclusion independently of the listing.
    sourceDenied(() => readSourcePage(profile, { path: 'src/module/blocked.txt' }), TEXT['blocked.txt']);
    sourceDenied(() => findSourcePage(profile, {
      path: 'src/module/blocked.txt', literal: TEXT['blocked.txt'].trimEnd(),
    }), TEXT['blocked.txt']);
  });
});

test('a configured case alias excludes the same file from read find and listing across spellings', t => {
  withFixture(root => {
    if (!requireCaseAliases(t, root, [
      ['src/module', 'src/MODULE'],
      ['src/module/Mixed.txt', 'src/module/mixed.txt'],
      ['src/module/Mixed.txt', 'src/MODULE/Mixed.txt'],
      ['src/module/Mixed.txt', 'src/MODULE/mixed.txt'],
    ])) return;
    const profile = configured(root, ['src/module/mixed.txt']);
    const references = [
      'src/module/Mixed.txt', 'src/module/mixed.txt',
      'src/MODULE/Mixed.txt', 'src/MODULE/mixed.txt',
    ];
    // These are only refused operations: the fixture is already prepared and
    // module imports are complete. Exclusions must precede opening a file body.
    const realOpen = fs.openSync;
    let opened = 0;
    const open = t.mock.method(fs, 'openSync', function (...args) {
      opened += 1;
      return Reflect.apply(realOpen, fs, args);
    });
    try {
      for (const reference of references) {
        sourceDenied(() => readSourcePage(profile, { path: reference }), TEXT['Mixed.txt']);
        sourceDenied(() => findSourcePage(profile, {
          path: reference, literal: TEXT['Mixed.txt'].trimEnd(),
        }), TEXT['Mixed.txt']);
      }
    } finally {
      open.mock.restore();
    }
    assert.equal(opened, 0, 'configured file exclusions must be enforced before source-body opens');

    for (const directory of ['src/module', 'src/MODULE']) {
      assertListing(profile, directory, ['allowed.txt', 'blocked.txt'], 1);
      assertPermitted(profile, directory + '/allowed.txt');
    }
  });
});

test('nonexistent configured exclusions retain lexical refusals without blocking permitted sources', () => {
  withFixture(root => {
    const profile = configured(root, ['src/future']);
    assert.equal(fs.existsSync(path.join(root, 'src', 'future')), false);
    assertPermitted(profile, 'src/module/allowed.txt');
    assertListing(profile, 'src/module', ['Mixed.txt', 'allowed.txt', 'blocked.txt'], 0);

    // A configured exclusion is still meaningful before the named path exists.
    // Keeping it must neither turn the refusal into NOT_FOUND nor make an
    // unrelated permitted request fail because canonical resolution was absent.
    sourceDenied(() => readSourcePage(profile, { path: 'src/future/not-created.txt' }), 'UNUSED_FUTURE_MARKER');
    sourceDenied(() => findSourcePage(profile, {
      path: 'src/future/not-created.txt', literal: 'UNUSED_FUTURE_MARKER',
    }), 'UNUSED_FUTURE_MARKER');
    assert.throws(() => listSourcePage(profile, { path: 'src/future' }), {
      code: 'SOURCE_LIST_PATH_DENIED',
    });
    assert.equal(fs.existsSync(path.join(root, 'src', 'future')), false, 'normalizing an exclusion must not create it');
  });
});

test('a configured exclusion preserves a distinct existing file whose name differs only by case', t => {
  withFixture(root => {
    const upperPath = path.join(root, 'src', 'module', 'Mixed.txt');
    const lowerPath = path.join(root, 'src', 'module', 'mixed.txt');
    const lowerText = 'OWNED_DISTINCT_LOWER_MARKER\n';
    try {
      // Never truncate the already-created Mixed.txt on a case-insensitive
      // volume. An exclusive-create collision is interpreted only after stat.
      fs.writeFileSync(lowerPath, lowerText, { flag: 'wx' });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const upper = fs.lstatSync(upperPath, { bigint: true });
      const lower = fs.lstatSync(lowerPath, { bigint: true });
      if (upper.isFile() && lower.isFile() && !upper.isSymbolicLink() && !lower.isSymbolicLink() &&
          upper.ino !== 0n && upper.dev === lower.dev && upper.ino === lower.ino) {
        t.skip('Case-sensitive fixture prerequisite unavailable: Mixed.txt and mixed.txt identify the same file.');
        return;
      }
      throw error;
    }
    const upper = fs.lstatSync(upperPath, { bigint: true });
    const lower = fs.lstatSync(lowerPath, { bigint: true });
    assert.equal(upper.isFile() && lower.isFile() && !upper.isSymbolicLink() && !lower.isSymbolicLink(), true);
    if (upper.ino === 0n || lower.ino === 0n) {
      t.skip('The filesystem does not expose usable identity for the case-distinct files.');
      return;
    }
    assert.notEqual(String(upper.dev) + ':' + String(upper.ino), String(lower.dev) + ':' + String(lower.ino),
      'exclusive case-distinct fixtures must identify different files');
    t.diagnostic(JSON.stringify({
      kind: 'real-case-distinct-prerequisite', platform: process.platform,
      upper: { name: 'Mixed.txt', dev: String(upper.dev), ino: String(upper.ino) },
      lower: { name: 'mixed.txt', dev: String(lower.dev), ino: String(lower.ino) },
    }));

    const profile = configured(root, ['src/module/mixed.txt']);
    const page = readSourcePage(profile, { path: 'src/module/Mixed.txt' });
    assert.equal(page.chunk, TEXT['Mixed.txt']);
    assert.equal(page.nextOffset, null);
    const literal = TEXT['Mixed.txt'].trimEnd();
    const found = findSourcePage(profile, { path: 'src/module/Mixed.txt', literal });
    assert.deepEqual(found.matches, [{ start: 0, end: Buffer.byteLength(literal) }]);
    assert.equal(found.nextOffset, null);

    sourceDenied(() => readSourcePage(profile, { path: 'src/module/mixed.txt' }), lowerText);
    sourceDenied(() => findSourcePage(profile, {
      path: 'src/module/mixed.txt', literal: lowerText.trimEnd(),
    }), lowerText);
    assertListing(profile, 'src/module', ['Mixed.txt', 'allowed.txt', 'blocked.txt'], 1);
    assertPermitted(profile, 'src/module/allowed.txt');
  });
});
