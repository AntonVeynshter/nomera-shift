import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { readSourcePage, validateSourceReadProfile } from '../src/source-read.mjs';
import { findSourcePage } from '../src/source-find.mjs';
import { listSourcePage } from '../src/source-list.mjs';
import { findSourcePathsPage } from '../src/source-paths.mjs';

const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const directoryLinkType = process.platform === 'win32' ? 'junction' : 'dir';

function fixture(t, sourceRead = { files: ['src/allowed.mjs'] }) {
  const outer = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-file-grants-')));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
  const root = path.join(outer, 'project');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  const profile = { schemaVersion: 1, kind: 'source-only', projectId: 'file-grants-fixture',
    root, privateRoot: path.join(root, '.nomera-shift'), sourceRead };
  const write = (relative, bytes = 'ordinary fixture\n') => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    return file;
  };
  return { outer, root, profile, write };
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
  const restore = [];
  try {
    for (const [object, name, replacement] of replacements) {
      restore.push([object, name, object[name]]);
      object[name] = replacement;
    }
    syncBuiltinESMExports();
    return fn();
  } finally {
    for (const [object, name, original] of restore.reverse()) object[name] = original;
    syncBuiltinESMExports();
  }
}

function readAll(profile, reference, sha256) {
  const chunks = [];
  let offset = 0;
  let snapshot;
  let first;
  for (let calls = 0; calls < 100; calls += 1) {
    const result = readSourcePage(profile, { path: reference, offset,
      ...(snapshot === undefined ? {} : { snapshot }), ...(sha256 ? { sha256 } : {}) });
    first ||= result;
    assert.equal(result.kind, 'source-page');
    assert.equal(result.offset, offset);
    assert.ok(Buffer.byteLength(JSON.stringify(result) + '\n') <= 2048);
    if (snapshot !== undefined) assert.equal(result.snapshot, snapshot);
    snapshot = result.snapshot;
    chunks.push(Buffer.from(result.chunk, 'utf8'));
    if (result.nextOffset === null) return { first, bytes: Buffer.concat(chunks) };
    assert.equal(result.nextOffset, offset + Buffer.byteLength(result.chunk));
    offset = result.nextOffset;
  }
  assert.fail('finite source fixture did not finish paging');
}

test('source file grants normalize one bounded positive scope without filesystem inspection', t => {
  const f = fixture(t);
  const legacy = { roots: ['src'], deniedPaths: ['src/excluded'], maxFileBytes: 123 };
  const original = JSON.stringify(legacy);
  let inspections = 0;
  const blocked = () => { inspections += 1; assert.fail('structural validation must not inspect paths'); };
  patch([[fs, 'lstatSync', blocked], [fs, 'statSync', blocked], [fs, 'openSync', blocked],
    [fs.realpathSync, 'native', blocked]], () => {
    assert.deepEqual(validateSourceReadProfile({ ...f.profile, sourceRead: legacy }),
      { roots: ['src'], files: [], deniedPaths: ['src/excluded'], maxFileBytes: 123 });
    assert.equal(JSON.stringify(legacy), original);
    assert.deepEqual(validateSourceReadProfile(f.profile),
      { roots: [], files: ['src/allowed.mjs'], deniedPaths: [], maxFileBytes: 1048576 });
    assert.equal(validateSourceReadProfile({ ...f.profile, sourceRead: undefined }), null);
    expectCode(() => validateSourceReadProfile({ ...f.profile, sourceRead: undefined }, { required: true }),
      'SOURCE_READ_NOT_CONFIGURED');
    const invalid = [
      {}, { roots: [], files: [] }, { roots: null, files: ['a'] }, { files: null },
      { roots: 'src', files: ['a'] }, { files: {} }, { files: [''] }, { files: ['a\0b'] },
      { files: ['x'.repeat(4097)] }, { files: ['a'], glob: '*' },
      { files: Array.from({ length: 33 }, (_, i) => 'f' + i) },
      { roots: Array.from({ length: 32 }, (_, i) => 'd' + i), files: ['a'] },
    ];
    for (const sourceRead of invalid)
      expectCode(() => validateSourceReadProfile({ ...f.profile, sourceRead }), 'SOURCE_READ_PROFILE_INVALID');
    const boundary = validateSourceReadProfile({ ...f.profile,
      sourceRead: { roots: ['src'], files: Array.from({ length: 31 }, (_, i) => 'f' + i) } });
    assert.equal(boundary.roots.length + boundary.files.length, 32);
  });
  assert.equal(inspections, 0);
});

test('source exact-file grants preserve complete UTF-8 bytes and the read/find snapshot bridge', t => {
  const f = fixture(t);
  const bytes = Buffer.from('\ufeffconst token = args[index];\r\n' + 'Ø\u{1f600}\r\n'.repeat(240), 'utf8');
  f.write('src/allowed.mjs', bytes);
  const complete = readAll(f.profile, 'src/allowed.mjs', hash(bytes));
  assert.deepEqual(complete.bytes, bytes);
  assert.equal(complete.first.totalBytes, bytes.length);
  assert.equal(complete.first.sha256, hash(bytes));
  assert.ok(complete.first.nextOffset > 0);
  const found = findSourcePage(f.profile, { path: 'src/allowed.mjs', literal: 'Ø\u{1f600}', limit: 1 });
  const start = bytes.indexOf(Buffer.from('Ø\u{1f600}'));
  assert.deepEqual(found.matches, [{ start, end: start + 6 }]);
  assert.equal(found.sourceSnapshot, complete.first.snapshot);
  const bridge = readSourcePage(f.profile, { path: 'src/allowed.mjs', offset: start, snapshot: found.sourceSnapshot });
  assert.deepEqual(Buffer.from(bridge.chunk), bytes.subarray(start, start + Buffer.byteLength(bridge.chunk)));
  expectCode(() => readSourcePage(f.profile, { path: 'src/allowed.mjs', sha256: '0'.repeat(64) }),
    'SOURCE_READ_SHA256_MISMATCH');
});

test('source exact-file grants reject parent sibling and descendant requests before metadata anchoring', t => {
  const f = fixture(t);
  f.write('src/allowed.mjs');
  f.write('src/sibling.mjs');
  let inspections = 0;
  const blocked = () => { inspections += 1; assert.fail('ungranted paths must not acquire a parent anchor'); };
  patch([[fs, 'lstatSync', blocked], [fs, 'openSync', blocked], [fs.realpathSync, 'native', blocked]], () => {
    for (const reference of ['src', 'src/sibling.mjs', 'src/allowed.mjs/child.mjs', path.join(f.outer, 'outside.mjs')])
      expectCode(() => readSourcePage(f.profile, { path: reference }), 'SOURCE_READ_OUTSIDE_ROOTS', [f.root]);
    expectCode(() => readSourcePage(f.profile, { path: 'src/../allowed.mjs' }), 'SOURCE_READ_PATH_INVALID');
  });
  assert.equal(inspections, 0);
});

test('source exact-file grants do not authorize a different hard-link spelling', t => {
  const f = fixture(t);
  const allowed = f.write('src/allowed.mjs');
  const alias = path.join(f.root, 'src/hardlink.mjs');
  try { fs.linkSync(allowed, alias); }
  catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(error.code)) {
      t.skip('This filesystem/account cannot create the owned hard-link fixture.');
      return;
    }
    throw error;
  }
  const first = fs.lstatSync(allowed, { bigint: true });
  const second = fs.lstatSync(alias, { bigint: true });
  assert.equal(first.dev, second.dev);
  assert.equal(first.ino, second.ino);
  assert.equal(readSourcePage(f.profile, { path: 'src/allowed.mjs' }).chunk, 'ordinary fixture\n');
  let opened = 0;
  patch([[fs, 'openSync', () => { opened += 1; assert.fail('an ungranted hard-link name must not open'); }]],
    () => expectCode(() => readSourcePage(f.profile, { path: 'src/hardlink.mjs' }), 'SOURCE_READ_OUTSIDE_ROOTS'));
  assert.equal(opened, 0);
});

test('source file and directory grants are an explicit union without filesystem type inference', t => {
  const f = fixture(t, { roots: ['src'], files: ['separate/only.mjs'] });
  f.write('src/allowed.mjs');
  f.write('separate/only.mjs', 'explicit file');
  f.write('separate/sibling.mjs');
  assert.equal(readSourcePage(f.profile, { path: 'src/allowed.mjs' }).chunk, 'ordinary fixture\n');
  assert.equal(readSourcePage(f.profile, { path: 'separate/only.mjs' }).chunk, 'explicit file');
  expectCode(() => readSourcePage(f.profile, { path: 'separate/sibling.mjs' }), 'SOURCE_READ_OUTSIDE_ROOTS');
  f.profile.sourceRead = { roots: ['src/allowed.mjs'] };
  expectCode(() => readSourcePage(f.profile, { path: 'src/allowed.mjs' }), 'SOURCE_READ_PROFILE_INVALID');
  f.profile.sourceRead = { files: ['src'] };
  expectCode(() => readSourcePage(f.profile, { path: 'src' }), 'SOURCE_READ_NOT_FILE');
  expectCode(() => readSourcePage(f.profile, { path: 'src/allowed.mjs' }), 'SOURCE_READ_OUTSIDE_ROOTS');
  f.profile.sourceRead = { files: ['src/allowed.mjs'] };
  fs.unlinkSync(path.join(f.root, 'src/allowed.mjs'));
  fs.mkdirSync(path.join(f.root, 'src/allowed.mjs'));
  f.write('src/allowed.mjs/child.mjs');
  expectCode(() => readSourcePage(f.profile, { path: 'src/allowed.mjs' }), 'SOURCE_READ_NOT_FILE');
  expectCode(() => readSourcePage(f.profile, { path: 'src/allowed.mjs/child.mjs' }), 'SOURCE_READ_OUTSIDE_ROOTS');
});

test('source files-only profiles cannot enumerate list path-search or age-count views', t => {
  const f = fixture(t);
  f.write('src/allowed.mjs');
  let enumerations = 0;
  const blocked = () => { enumerations += 1; assert.fail('files-only grants do not authorize directory enumeration'); };
  patch([[fs, 'opendirSync', blocked], [fs, 'readdirSync', blocked]], () => {
    expectCode(() => listSourcePage(f.profile, { path: 'src' }), 'SOURCE_LIST_OUTSIDE_ROOTS');
    expectCode(() => listSourcePage(f.profile, { path: 'src', countBefore: '2026-01-01T00:00:00Z' }),
      'SOURCE_LIST_OUTSIDE_ROOTS');
    expectCode(() => findSourcePathsPage(f.profile, { path: 'src', literal: '.mjs' }), 'SOURCE_PATHS_OUTSIDE_ROOTS');
  });
  assert.equal(enumerations, 0);
});

test('source exact-file grants retain whole-file privacy text size and exclusion guards', t => {
  const f = fixture(t);
  const provider = 'ghp_' + 'A'.repeat(36);
  const cases = [
    { relative: '.nomera-shift/profile.json', bytes: 'private fixture', code: 'SOURCE_READ_PATH_DENIED' },
    { relative: '.git/config', bytes: 'private fixture', code: 'SOURCE_READ_PATH_DENIED' },
    { relative: 'src/.env.fixture', bytes: 'private fixture', code: 'SOURCE_READ_PATH_DENIED' },
    { relative: 'src/denied.mjs', bytes: 'ordinary', deniedPaths: ['src/denied.mjs'], code: 'SOURCE_READ_PATH_DENIED' },
    { relative: 'src/large.mjs', bytes: 'ordinary', maxFileBytes: 1, code: 'SOURCE_READ_TOO_LARGE' },
    { relative: 'src/invalid.mjs', bytes: Buffer.from([0xff]), code: 'SOURCE_READ_INVALID_UTF8' },
    { relative: 'src/binary.mjs', bytes: Buffer.from('ordinary\0tail'), code: 'SOURCE_READ_BINARY_REFUSED' },
    { relative: 'src/provider.mjs', bytes: 'ordinary\n' + provider, code: 'SOURCE_READ_CREDENTIAL_CONTENT' },
  ];
  for (const item of cases) {
    f.write(item.relative, item.bytes);
    f.profile.sourceRead = { files: [item.relative],
      ...(item.deniedPaths ? { deniedPaths: item.deniedPaths } : {}),
      ...(item.maxFileBytes ? { maxFileBytes: item.maxFileBytes } : {}) };
    expectCode(() => readSourcePage(f.profile, { path: item.relative }), item.code, [provider, f.root]);
    expectCode(() => findSourcePage(f.profile, { path: item.relative, literal: 'ordinary', limit: 1 }),
      item.code, [provider, f.root]);
    expectCode(() => findSourcePage(f.profile, { path: item.relative, literal: 'not-present', limit: 1 }),
      item.code, [provider, f.root]);
  }
});

test('source exact-file grants retain directory-link ancestor refusal', t => {
  const f = fixture(t);
  f.write('src/actual/item.mjs');
  const alias = path.join(f.root, 'src/linked');
  try { fs.symlinkSync(path.join(f.root, 'src/actual'), alias, directoryLinkType); }
  catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(error.code)) {
      t.skip('This filesystem/account cannot create the owned directory-link fixture.');
      return;
    }
    throw error;
  }
  f.profile.sourceRead = { files: ['src/linked/item.mjs'] };
  expectCode(() => readSourcePage(f.profile, { path: 'src/linked/item.mjs' }), 'SOURCE_READ_SYMLINK_REFUSED');
});

test('source exact-file grants refuse a linked file even when its target is also granted', t => {
  const f = fixture(t);
  const target = f.write('src/allowed.mjs');
  try { fs.symlinkSync(target, path.join(f.root, 'src/file-link.mjs'), 'file'); }
  catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(error.code)) {
      t.skip('This filesystem/account cannot create the owned file-symlink fixture.');
      return;
    }
    throw error;
  }
  f.profile.sourceRead.files.push('src/file-link.mjs');
  expectCode(() => readSourcePage(f.profile, { path: 'src/file-link.mjs' }), 'SOURCE_READ_SYMLINK_REFUSED');
});

test('source exact-file snapshots bind policy and same-byte replacement', t => {
  const f = fixture(t);
  const bytes = Buffer.from('ordinary source\n'.repeat(200));
  const file = f.write('src/allowed.mjs', bytes);
  f.write('src/other.mjs');
  const first = readSourcePage(f.profile, { path: 'src/allowed.mjs' });
  assert.ok(first.nextOffset > 0);
  expectCode(() => readSourcePage(f.profile, { path: 'src/allowed.mjs', offset: first.nextOffset }),
    'SOURCE_READ_SNAPSHOT_REQUIRED');
  f.profile.sourceRead.files = [file];
  expectCode(() => readSourcePage(f.profile, { path: 'src/allowed.mjs', snapshot: first.snapshot }),
    'SOURCE_READ_SNAPSHOT_MISMATCH');
  f.profile.sourceRead.files = ['src/other.mjs'];
  expectCode(() => readSourcePage(f.profile, { path: 'src/allowed.mjs', snapshot: first.snapshot }),
    'SOURCE_READ_OUTSIDE_ROOTS');
  f.profile.sourceRead.files = ['src/allowed.mjs'];
  const beforeReplacement = readSourcePage(f.profile, { path: 'src/allowed.mjs' });
  const replacement = path.join(f.outer, 'replacement');
  fs.writeFileSync(replacement, bytes);
  fs.unlinkSync(file);
  fs.renameSync(replacement, file);
  expectCode(() => readSourcePage(f.profile, { path: 'src/allowed.mjs', snapshot: beforeReplacement.snapshot }),
    'SOURCE_READ_SNAPSHOT_MISMATCH');
});

test('source exact-file reads do not inspect unrelated missing positive grants', t => {
  const f = fixture(t);
  f.write('src/allowed.mjs');
  const unrelated = path.join(f.outer, 'missing-unrelated/file.mjs');
  f.profile.sourceRead = { roots: ['missing-directory'], files: ['src/allowed.mjs', unrelated] };
  const originalStat = fs.lstatSync;
  const originalReal = fs.realpathSync.native;
  let unrelatedInspections = 0;
  const unrelatedPath = value => String(value) === unrelated || String(value) === path.join(f.root, 'missing-directory');
  const result = patch([
    [fs, 'lstatSync', function (file, ...args) {
      if (unrelatedPath(file)) { unrelatedInspections += 1; assert.fail('unrelated positive grant must not be inspected'); }
      return originalStat.call(this, file, ...args);
    }],
    [fs.realpathSync, 'native', function (file, ...args) {
      if (unrelatedPath(file)) { unrelatedInspections += 1; assert.fail('unrelated positive grant must not be resolved'); }
      return originalReal.call(this, file, ...args);
    }],
  ], () => readSourcePage(f.profile, { path: 'src/allowed.mjs' }));
  assert.equal(result.chunk, 'ordinary fixture\n');
  assert.equal(unrelatedInspections, 0);
});

test('source exact-file configured case aliases preserve lexical admission and native denials', t => {
  const f = fixture(t);
  const actual = f.write('src/Mixed/file.mjs', 'case fixture');
  const alias = path.join(f.root, 'src/mixed/FILE.mjs');
  let aliasStat;
  try { aliasStat = fs.lstatSync(alias, { bigint: true }); }
  catch (error) {
    if (error.code === 'ENOENT') { t.skip('This filesystem does not support the owned file case alias.'); return; }
    throw error;
  }
  const actualStat = fs.lstatSync(actual, { bigint: true });
  if (actualStat.dev !== aliasStat.dev || actualStat.ino !== aliasStat.ino ||
    fs.realpathSync.native(actual) !== fs.realpathSync.native(alias)) {
    t.skip('The configured file spellings do not have one native identity.');
    return;
  }
  t.diagnostic(JSON.stringify({ kind: 'source-exact-file-case-alias', sameObject: true,
    nativeSamePath: true, dev: String(actualStat.dev), ino: String(actualStat.ino) }));
  f.profile.sourceRead = { files: ['src/mixed/FILE.mjs'] };
  assert.equal(readSourcePage(f.profile, { path: 'src/mixed/FILE.mjs' }).chunk, 'case fixture');
  if (process.platform === 'win32')
    assert.equal(readSourcePage(f.profile, { path: 'src/Mixed/file.mjs' }).chunk, 'case fixture');
  else expectCode(() => readSourcePage(f.profile, { path: 'src/Mixed/file.mjs' }), 'SOURCE_READ_OUTSIDE_ROOTS');
  f.profile.sourceRead.deniedPaths = ['src/Mixed/file.mjs'];
  expectCode(() => readSourcePage(f.profile, { path: 'src/mixed/FILE.mjs' }), 'SOURCE_READ_PATH_DENIED');
  f.profile.sourceRead = { files: ['src/Mixed/file.mjs'], deniedPaths: ['src/mixed/FILE.mjs'] };
  expectCode(() => readSourcePage(f.profile, { path: 'src/Mixed/file.mjs' }), 'SOURCE_READ_PATH_DENIED');
});

test('source exact-file grants preserve distinct POSIX filename casing', t => {
  if (process.platform === 'win32') {
    t.skip('This contract uses Windows platform pathname equality on Windows.');
    return;
  }
  const f = fixture(t, { files: ['src/Upper.mjs'] });
  const upper = f.write('src/Upper.mjs', 'upper');
  const lower = path.join(f.root, 'src/upper.mjs');
  try { fs.writeFileSync(lower, 'lower', { flag: 'wx' }); }
  catch (error) {
    if (error.code === 'EEXIST') { t.skip('This filesystem does not support case-distinct file names.'); return; }
    throw error;
  }
  const first = fs.lstatSync(upper, { bigint: true });
  const second = fs.lstatSync(lower, { bigint: true });
  assert.ok(first.dev !== second.dev || first.ino !== second.ino);
  assert.equal(readSourcePage(f.profile, { path: 'src/Upper.mjs' }).chunk, 'upper');
  expectCode(() => readSourcePage(f.profile, { path: 'src/upper.mjs' }), 'SOURCE_READ_OUTSIDE_ROOTS');
});
