import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { findSourcePathsPage } from '../src/source-paths.mjs';
import { listSourcePage } from '../src/source-list.mjs';

const sortUtf8 = values => [...values].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
const key = value => process.platform === 'win32' ? String(value).toLowerCase() : String(value);
const samePath = (a, b) => key(path.resolve(String(a))) === key(path.resolve(String(b)));
const linkType = process.platform === 'win32' ? 'junction' : 'dir';

function fixture(t, sourceRead = { roots: ['src'] }) {
  const outer = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-source-paths-')));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
  const root = path.join(outer, 'project');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  const profile = { schemaVersion: 1, projectId: 'source-paths-fixture', root,
    privateRoot: path.join(root, '.nomera-shift'), artifactRoots: ['absent-artifacts'], sourceRead };
  const write = (relative, bytes = 'ordinary fixture text\n') => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    return file;
  };
  return { outer, root, profile, write, src: path.join(root, 'src') };
}

function expectCode(fn, code, forbidden = []) {
  assert.throws(fn, error => {
    assert.equal(error.code, code);
    const exposed = String(error) + JSON.stringify(error);
    for (const value of forbidden) assert.ok(!exposed.includes(value));
    return true;
  });
}

function patch(replacements, fn) {
  const originals = [];
  try {
    for (const [object, name, replacement] of replacements) {
      originals.push([object, name, object[name]]);
      object[name] = replacement;
    }
    syncBuiltinESMExports();
    return fn();
  } finally {
    for (const [object, name, original] of originals.reverse()) object[name] = original;
    syncBuiltinESMExports();
  }
}

function page(profile, options) {
  const result = findSourcePathsPage(profile, options);
  assert.deepEqual(Object.keys(result).sort(), [
    'ok', 'kind', 'projectId', 'offset', 'nextOffset', 'totalEntries', 'snapshot', 'entries', 'excludedCount',
  ].sort());
  assert.equal(result.ok, true);
  assert.equal(result.kind, 'source-paths');
  assert.match(result.snapshot, /^[a-f0-9]{64}$/);
  assert.ok(Buffer.byteLength(JSON.stringify(result) + '\n') <= 2048);
  for (const entry of result.entries) {
    assert.deepEqual(Object.keys(entry).sort(), ['path', 'type']);
    assert.ok(entry.path.length > 0 && !entry.path.startsWith('/'));
    assert.ok(['file', 'directory'].includes(entry.type));
  }
  return result;
}

function fakeFile(name) {
  return { name: Buffer.from(name), isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
}

function directoryLink(t, target, link) {
  try { fs.symlinkSync(target, link, linkType); return true; }
  catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(error.code)) {
      t.skip('This filesystem/account cannot create an owned directory link.');
      return false;
    }
    throw error;
  }
}

test('source paths validates its closed scalar contract before directory I/O', t => {
  const f = fixture(t);
  let opens = 0;
  patch([[fs, 'opendirSync', () => { opens += 1; assert.fail('invalid input must not enumerate'); }]], () => {
    const base = { path: 'src', literal: 'needle' };
    for (const literal of [undefined, '', '\0', 'a\0b', '\ud800', '\udc00', '\ud800x', '\u{1f600}'.repeat(257)])
      expectCode(() => findSourcePathsPage(f.profile, { ...base, literal }), 'SOURCE_PATHS_LITERAL_INVALID');
    for (const options of [{ ...base, glob: '*' }, { ...base, sha256: '0'.repeat(64) }, [], null])
      expectCode(() => findSourcePathsPage(f.profile, options), 'SOURCE_PATHS_INPUT_INVALID');
    for (const offset of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1])
      expectCode(() => findSourcePathsPage(f.profile, { ...base, offset }), 'SOURCE_PATHS_OFFSET_INVALID');
    for (const limit of [0, 101, 1.5])
      expectCode(() => findSourcePathsPage(f.profile, { ...base, limit }), 'SOURCE_PATHS_LIMIT_INVALID');
    expectCode(() => findSourcePathsPage(f.profile, { ...base, snapshot: 'private-value' }),
      'SOURCE_PATHS_INPUT_INVALID', ['private-value']);
    expectCode(() => findSourcePathsPage(f.profile, { ...base, offset: 1 }), 'SOURCE_PATHS_SNAPSHOT_REQUIRED');
    expectCode(() => findSourcePathsPage(f.profile, { ...base, path: '../src' }), 'SOURCE_PATHS_PATH_INVALID');
    expectCode(() => findSourcePathsPage({ ...f.profile, sourceRead: undefined }, base), 'SOURCE_READ_NOT_CONFIGURED');
  });
  assert.equal(opens, 0);
});

test('source paths searches complete relative paths and prunes protected subtrees', t => {
  const f = fixture(t, { roots: ['src'], deniedPaths: ['src/blocked'] });
  f.write('src/a/target.mjs');
  f.write('src/a/ordinary.txt');
  f.write('src/target-dir/nested.mjs');
  f.write('src/credentials/session.mjs');
  f.write('src/[1] target.mjs');
  f.write('src/ Target.mjs');
  f.write('src/.env.fixture', 'protected fixture');
  f.write('src/.git/target.mjs');
  f.write('src/blocked/target.mjs');
  f.write('src/ghp_' + 'A'.repeat(36), 'provider-shaped filename');
  const expected = ['[1] target.mjs', 'a/target.mjs', 'target-dir', 'target-dir/nested.mjs'];
  const result = page(f.profile, { path: 'src', literal: 'target', limit: 100 });
  assert.deepEqual(result.entries.map(entry => entry.path), sortUtf8(expected));
  assert.equal(result.entries.find(entry => entry.path === 'target-dir').type, 'directory');
  assert.equal(result.totalEntries, expected.length);
  assert.equal(result.excludedCount, 4);
  assert.equal(result.nextOffset, null);
  assert.deepEqual(page(f.profile, { path: 'src', literal: '[1]' }).entries,
    [{ path: '[1] target.mjs', type: 'file' }]);
  assert.deepEqual(page(f.profile, { path: 'src', literal: ' Target' }).entries,
    [{ path: ' Target.mjs', type: 'file' }]);
  assert.deepEqual(page(f.profile, { path: 'src/credentials', literal: '.mjs' }).entries,
    [{ path: 'session.mjs', type: 'file' }]);
  assert.equal(page(f.profile, { path: 'src', literal: '*.mjs' }).totalEntries, 0);
  expectCode(() => findSourcePathsPage(f.profile, { path: 'src/.git', literal: 'target' }), 'SOURCE_PATHS_PATH_DENIED');
  expectCode(() => findSourcePathsPage(f.profile, { path: f.outer, literal: 'target' }), 'SOURCE_PATHS_OUTSIDE_ROOTS');
});

test('source paths pages complete Unicode paths with exact matching offsets and snapshot binding', t => {
  const f = fixture(t);
  const expected = [];
  for (let index = 0; index < 27; index += 1) {
    const relative = 'nested/' + 'Ø\u{1f600}'.repeat(25) + '-' + String(index).padStart(2, '0') + '.mjs';
    f.write('src/' + relative);
    expected.push(relative);
  }
  const special = ['nested/\ufeffname.mjs', ...(process.platform === 'win32' ? []
    : ['nested/colon:name.mjs', 'nested/literal\\\\name.mjs'])];
  for (const relative of special) { f.write('src/' + relative); expected.push(relative); }
  const collected = [];
  let offset = 0;
  let snapshot;
  let calls = 0;
  for (;;) {
    const result = page(f.profile, { path: 'src', literal: '.mjs', offset,
      ...(snapshot === undefined ? {} : { snapshot }), limit: calls % 2 ? 3 : 100 });
    calls += 1;
    assert.equal(result.totalEntries, expected.length);
    assert.equal(result.offset, offset);
    if (snapshot !== undefined) assert.equal(result.snapshot, snapshot);
    snapshot = result.snapshot;
    collected.push(...result.entries.map(entry => entry.path));
    if (result.nextOffset === null) break;
    assert.equal(result.nextOffset, offset + result.entries.length);
    assert.ok(result.entries.length > 0);
    offset = result.nextOffset;
    assert.ok(calls < 28);
  }
  assert.ok(calls > 1);
  assert.deepEqual(collected, sortUtf8(expected));
  const end = page(f.profile, { path: 'src', literal: '.mjs', offset: expected.length, snapshot });
  assert.deepEqual(end.entries, []);
  assert.equal(end.nextOffset, null);
  const empty = page(f.profile, { path: 'src', literal: 'not-present' });
  assert.equal(empty.totalEntries, 0);
  assert.deepEqual(empty.entries, []);
  assert.equal(empty.nextOffset, null);
  expectCode(() => findSourcePathsPage(f.profile, { path: 'src', literal: '.mjs', offset: expected.length + 1, snapshot }),
    'SOURCE_PATHS_OFFSET_INVALID');
  expectCode(() => findSourcePathsPage(f.profile, { path: 'src', literal: '.MJS', snapshot }),
    'SOURCE_PATHS_SNAPSHOT_MISMATCH');
  expectCode(() => findSourcePathsPage(f.profile, { path: 'src/nested', literal: '.mjs', snapshot }),
    'SOURCE_PATHS_SNAPSHOT_MISMATCH');
  f.profile.sourceRead.deniedPaths = ['src/absent'];
  expectCode(() => findSourcePathsPage(f.profile, { path: 'src', literal: '.mjs', snapshot }),
    'SOURCE_PATHS_SNAPSHOT_MISMATCH');
});

test('source paths ignores in-place body edits but binds unmatched membership and entry replacement', t => {
  const f = fixture(t);
  const file = f.write('src/a/hit.mjs', 'first bytes');
  f.write('src/z/other.txt');
  const first = page(f.profile, { path: 'src', literal: 'hit' });
  fs.writeFileSync(file, 'changed body with a different size');
  assert.equal(page(f.profile, { path: 'src', literal: 'hit', snapshot: first.snapshot }).snapshot, first.snapshot);
  f.write('src/z/unmatched.txt');
  expectCode(() => findSourcePathsPage(f.profile, { path: 'src', literal: 'hit', snapshot: first.snapshot }),
    'SOURCE_PATHS_SNAPSHOT_MISMATCH');
  const second = page(f.profile, { path: 'src', literal: 'hit' });
  const replacement = path.join(f.outer, 'replacement');
  fs.writeFileSync(replacement, fs.readFileSync(file));
  fs.unlinkSync(file);
  fs.renameSync(replacement, file);
  expectCode(() => findSourcePathsPage(f.profile, { path: 'src', literal: 'hit', snapshot: second.snapshot }),
    'SOURCE_PATHS_SNAPSHOT_MISMATCH');
});

test('source paths final recheck detects a previously scanned subtree changing later', t => {
  const f = fixture(t);
  f.write('src/a/ordinary.mjs');
  f.write('src/z/ordinary.mjs');
  const original = fs.opendirSync;
  let mutated = false;
  patch([[fs, 'opendirSync', function (directory, ...args) {
    if (!mutated && samePath(directory, path.join(f.src, 'z'))) {
      mutated = true;
      f.write('src/a/new-needle.mjs');
      fs.utimesSync(path.join(f.src, 'a'), new Date(1700000000000), new Date(1700000000000));
    }
    return original.call(this, directory, ...args);
  }]], () => expectCode(() => findSourcePathsPage(f.profile, { path: 'src', literal: 'needle' }),
    'SOURCE_PATHS_CHANGED', [f.root]));
  assert.equal(mutated, true);
});

test('source paths final recheck detects configured native deny alias drift outside the walked tree', t => {
  const f = fixture(t);
  f.write('src/a/hit.mjs');
  f.write('src/z/ordinary.mjs');
  const outside = path.join(f.outer, 'outside');
  const alias = path.join(f.outer, 'deny-alias');
  fs.mkdirSync(outside);
  if (!directoryLink(t, outside, alias)) return;
  f.profile.sourceRead.deniedPaths = [alias];
  const original = fs.opendirSync;
  let changed = false;
  patch([[fs, 'opendirSync', function (directory, ...args) {
    if (!changed && samePath(directory, path.join(f.src, 'z'))) {
      changed = true;
      fs.unlinkSync(alias);
      fs.symlinkSync(path.join(f.src, 'a'), alias, linkType);
    }
    return original.call(this, directory, ...args);
  }]], () => expectCode(() => findSourcePathsPage(f.profile, { path: 'src', literal: 'hit' }),
    'SOURCE_PATHS_CHANGED', [f.root, alias]));
  assert.equal(changed, true);
});

test('source paths reads metadata only even for secret-looking source bodies and large files', t => {
  const f = fixture(t, { roots: ['src'], maxFileBytes: 1 });
  f.write('src/ordinary.mjs', 'ghp_' + 'A'.repeat(36) + '\0' + 'x'.repeat(4096));
  f.write('src/nested/second.mjs', 'second body');
  let reads = 0;
  const blocked = () => { reads += 1; throw new Error('SOURCE_BODY_MUST_NOT_BE_OPENED'); };
  const result = patch([[fs, 'readFileSync', blocked], [fs, 'openSync', blocked], [fs, 'readSync', blocked]],
    () => page(f.profile, { path: 'src', literal: '.mjs' }));
  assert.deepEqual(result.entries.map(entry => entry.path), ['nested/second.mjs', 'ordinary.mjs']);
  assert.equal(reads, 0);
});

test('source paths shares one global physical-entry budget including excluded entries', t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.src, 'a'));
  fs.mkdirSync(path.join(f.src, 'b'));
  const original = fs.opendirSync;
  const run = perChild => {
    let reads = 0;
    let closes = 0;
    let result;
    patch([[fs, 'opendirSync', function (directory, ...args) {
      const child = samePath(directory, path.join(f.src, 'a')) ? 'a'
        : samePath(directory, path.join(f.src, 'b')) ? 'b' : null;
      if (!child) return original.call(this, directory, ...args);
      let index = 0;
      return {
        readSync() {
          if (index >= perChild[child]) return null;
          reads += 1;
          return fakeFile('.env.fixture-' + index++);
        },
        closeSync() { closes += 1; },
      };
    }]], () => {
      if (perChild.b === 4999) result = page(f.profile, { path: 'src', literal: 'not-present' });
      else expectCode(() => findSourcePathsPage(f.profile, { path: 'src', literal: 'not-present' }),
        'SOURCE_PATHS_SCAN_LIMIT');
    });
    return { reads, closes, result };
  };
  const exact = run({ a: 4999, b: 4999 });
  assert.equal(exact.reads, 9998); // Plus the two real directory entries.
  assert.equal(exact.closes, 2);
  assert.equal(exact.result.excludedCount, 9998);
  assert.equal(exact.result.totalEntries, 0);
  const over = run({ a: 4999, b: 5000 });
  assert.equal(over.reads, 9999); // The 10,001st physical entry refuses the call.
  assert.equal(over.closes, 2);
});

test('source paths refuses a permitted subtree beyond its directory or depth bound', t => {
  const many = fixture(t);
  for (let index = 0; index < 512; index += 1)
    fs.mkdirSync(path.join(many.src, 'd' + String(index).padStart(3, '0')));
  expectCode(() => findSourcePathsPage(many.profile, { path: 'src', literal: 'never' }), 'SOURCE_PATHS_SCAN_LIMIT');

  const deep = fixture(t);
  const segments = Array.from({ length: 32 }, () => 'd');
  fs.mkdirSync(path.join(deep.src, ...segments), { recursive: true });
  assert.equal(page(deep.profile, { path: 'src', literal: 'never' }).totalEntries, 0);
  fs.writeFileSync(path.join(deep.src, ...segments, 'too-deep.mjs'), 'owned');
  expectCode(() => findSourcePathsPage(deep.profile, { path: 'src', literal: 'never' }), 'SOURCE_PATHS_SCAN_LIMIT');
});

test('source paths limits retained path bytes independently of entry count or query matches', t => {
  const f = fixture(t);
  const template = path.join(f.outer, 'metadata-template');
  fs.writeFileSync(template, 'owned');
  const templateStat = fs.lstatSync(template, { bigint: true });
  const originalOpen = fs.opendirSync;
  const originalStat = fs.lstatSync;
  let reads = 0;
  let closes = 0;
  patch([
    [fs, 'opendirSync', function (directory, ...args) {
      if (!samePath(directory, f.src)) return originalOpen.call(this, directory, ...args);
      return {
        readSync() {
          if (reads === 5000) return null;
          return fakeFile('n' + String(reads++).padStart(5, '0') + '-' + 'a'.repeat(220) + '.mjs');
        },
        closeSync() { closes += 1; },
      };
    }],
    [fs, 'lstatSync', function (file, ...args) {
      if (samePath(path.dirname(String(file)), f.src) && /^n\d{5}-a+\.mjs$/.test(path.basename(String(file))))
        return templateStat;
      return originalStat.call(this, file, ...args);
    }],
  ], () => expectCode(() => findSourcePathsPage(f.profile, { path: 'src', literal: 'not-present' }),
    'SOURCE_PATHS_SCAN_LIMIT'));
  assert.ok(reads > 0 && reads < 5000);
  assert.equal(closes, 1);
});

test('source paths refuses an indivisible output path instead of clipping it', t => {
  const f = fixture(t);
  const segments = Array.from({ length: 10 }, (_, index) => 'd' + index + 'a'.repeat(188));
  const relative = [...segments, 'needle-' + 'b'.repeat(190) + '.mjs'].join('/');
  try { f.write('src/' + relative); }
  catch (error) {
    if (error.code === 'ENAMETOOLONG') {
      t.skip('The filesystem cannot create the owned long-path fixture.');
      return;
    }
    throw error;
  }
  assert.ok(Buffer.byteLength(relative) > 2048);
  expectCode(() => findSourcePathsPage(f.profile, { path: 'src', literal: 'needle-' }),
    'SOURCE_PATHS_OUTPUT_LIMIT', [relative, f.root]);
});

test('source paths excludes inside and outside directory links and refuses linked starting paths', t => {
  const f = fixture(t);
  f.write('src/actual/hit.mjs');
  const outside = path.join(f.outer, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'hit.mjs'), 'owned outside source');
  if (!directoryLink(t, path.join(f.src, 'actual'), path.join(f.src, 'inside-link'))) return;
  if (!directoryLink(t, outside, path.join(f.src, 'outside-link'))) return;
  const result = page(f.profile, { path: 'src', literal: 'hit' });
  assert.deepEqual(result.entries, [{ path: 'actual/hit.mjs', type: 'file' }]);
  assert.equal(result.excludedCount, 2);
  expectCode(() => findSourcePathsPage(f.profile, { path: 'src/inside-link', literal: 'hit' }),
    'SOURCE_PATHS_SYMLINK_REFUSED');
});

test('source paths retains native same-object denial aliases in both spelling directions', t => {
  const f = fixture(t);
  f.write('src/Mixed/private.mjs');
  f.write('src/Mixed/private.mjs-sibling');
  f.write('src/Mixed/allowed.mjs');
  const actual = path.join(f.src, 'Mixed');
  const alias = path.join(f.src, 'mixed');
  let aliasStat;
  try { aliasStat = fs.lstatSync(alias, { bigint: true }); }
  catch (error) {
    if (error.code === 'ENOENT') { t.skip('This filesystem has distinct case-sensitive names.'); return; }
    throw error;
  }
  const actualStat = fs.lstatSync(actual, { bigint: true });
  if (actualStat.dev !== aliasStat.dev || actualStat.ino !== aliasStat.ino ||
    fs.realpathSync.native(actual) !== fs.realpathSync.native(alias)) {
    t.skip('The requested case spellings do not have one native directory identity.');
    return;
  }
  const expected = ['allowed.mjs', 'private.mjs-sibling'];
  f.profile.sourceRead.deniedPaths = ['src/Mixed/private.mjs'];
  assert.deepEqual(page(f.profile, { path: 'src/mixed', literal: '.mjs' }).entries.map(entry => entry.path), expected);
  f.profile.sourceRead.deniedPaths = ['src/mixed/PRIVATE.mjs'];
  assert.deepEqual(page(f.profile, { path: 'src/Mixed', literal: '.mjs' }).entries.map(entry => entry.path), expected);

  // The selected root's spelling must survive recursive queueing even when
  // native resolution returns the filesystem's differently cased spelling.
  const nested = fixture(t, { roots: ['src/MODULE'] });
  nested.write('src/module/sub/file.txt');
  const nativeRoot = path.join(nested.src, 'module');
  const selectedRoot = path.join(nested.src, 'MODULE');
  let selectedStat;
  try { selectedStat = fs.lstatSync(selectedRoot, { bigint: true }); }
  catch (error) {
    if (error.code === 'ENOENT') { t.skip('The configured root alias is not supported on this filesystem.'); return; }
    throw error;
  }
  const nativeStat = fs.lstatSync(nativeRoot, { bigint: true });
  if (nativeStat.dev !== selectedStat.dev || nativeStat.ino !== selectedStat.ino ||
    fs.realpathSync.native(nativeRoot) !== fs.realpathSync.native(selectedRoot)) {
    t.skip('The configured root spellings do not have one native directory identity.');
    return;
  }
  t.diagnostic(JSON.stringify({ kind: 'source-paths-configured-root-case-alias',
    canonical: 'src/module', selected: 'src/MODULE', dev: String(nativeStat.dev),
    ino: String(nativeStat.ino), sameObject: true, nativeSamePath: true }));
  assert.deepEqual(listSourcePage(nested.profile, { path: 'src/MODULE/sub' }).entries,
    [{ name: 'file.txt', type: 'file' }]);
  const recursive = page(nested.profile, { path: 'src/MODULE', literal: 'file' });
  assert.deepEqual(recursive.entries, [{ path: 'sub/file.txt', type: 'file' }]);
  assert.equal(recursive.totalEntries, 1);
});

test('source paths preserves case-distinct directories and denied-directory sibling boundaries', t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.src, 'Mixed'));
  try { fs.mkdirSync(path.join(f.src, 'mixed')); }
  catch (error) {
    if (error.code === 'EEXIST') { t.skip('This filesystem does not support case-distinct sibling directories.'); return; }
    throw error;
  }
  const upper = fs.lstatSync(path.join(f.src, 'Mixed'), { bigint: true });
  const lower = fs.lstatSync(path.join(f.src, 'mixed'), { bigint: true });
  if (upper.dev === lower.dev && upper.ino === lower.ino) {
    t.skip('The filesystem did not create distinct directory identities.');
    return;
  }
  f.write('src/Mixed/hit.mjs');
  f.write('src/mixed/hit.mjs');
  f.write('src/mixed-sibling/hit.mjs');
  f.profile.sourceRead.deniedPaths = ['src/mixed'];
  const result = page(f.profile, { path: 'src', literal: 'hit' });
  assert.deepEqual(result.entries.map(entry => entry.path), ['Mixed/hit.mjs', 'mixed-sibling/hit.mjs']);
  assert.equal(result.excludedCount, 1);
});

test('source paths reports unreadable permitted metadata safely without a sampled result', t => {
  const f = fixture(t);
  f.write('src/a-visible.mjs');
  const refused = f.write('src/z-refused.mjs');
  const original = fs.lstatSync;
  patch([[fs, 'lstatSync', function (file, ...args) {
    if (samePath(file, refused)) throw Object.assign(new Error('PRIVATE_RAW_MESSAGE_' + refused), { code: 'EACCES' });
    return original.call(this, file, ...args);
  }]], () => expectCode(() => findSourcePathsPage(f.profile, { path: 'src', literal: '.mjs', limit: 1 }),
    'SOURCE_PATHS_IO_ERROR', ['PRIVATE_RAW_MESSAGE_', refused]));
});
