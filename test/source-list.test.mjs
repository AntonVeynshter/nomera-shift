import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { listSourcePage } from '../src/source-list.mjs';
import { runCLI } from '../src/cli.mjs';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const sortUtf8 = (values) => [...values].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));

function fixture(t, sourceRead = { roots: ['src'] }) {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-source-list-'));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
  const root = path.join(outer, 'project');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  const profile = { schemaVersion: 1, projectId: 'source-list-fixture', root,
    privateRoot: path.join(root, '.nomera-shift'), artifactRoots: ['missing-artifacts'], sourceRead };
  const write = (relative, bytes = 'const token = args[index];\n') => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    return file;
  };
  const persist = () => write('.nomera-shift/profile.json', JSON.stringify({
    schemaVersion: 1, projectId: profile.projectId,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(outer, 'absent-helper.exe'), helperSha256: '0'.repeat(64) },
    artifactRoots: profile.artifactRoots,
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: { allowWaitRelease: false },
    ...(profile.sourceRead === undefined ? {} : { sourceRead: profile.sourceRead }),
  }, null, 2) + '\n');
  return { outer, root, profile, write, persist };
}

function expectCode(fn, code, forbidden = []) {
  assert.throws(fn, error => {
    assert.equal(error.code, code);
    const exposed = String(error) + JSON.stringify(error);
    for (const value of forbidden) assert.ok(!exposed.includes(value));
    return true;
  });
}

function assertPage(page, { total, excluded = 0 } = {}) {
  assert.equal(page.ok, true);
  assert.equal(page.kind, 'source-list');
  assert.equal(page.projectId, 'source-list-fixture');
  assert.deepEqual(Object.keys(page).sort(), ['ok', 'kind', 'projectId', 'offset', 'nextOffset', 'totalEntries', 'snapshot', 'entries', 'excludedCount'].sort());
  assert.match(page.snapshot, /^[a-f0-9]{64}$/i);
  assert.ok(Number.isInteger(page.offset) && page.offset >= 0);
  assert.ok(Array.isArray(page.entries));
  assert.equal(page.excludedCount, excluded);
  if (total !== undefined) assert.equal(page.totalEntries, total);
  for (const entry of page.entries) {
    assert.deepEqual(Object.keys(entry).sort(), ['name', 'type']);
    assert.equal(typeof entry.name, 'string');
    assert.ok(entry.name.length > 0);
    assert.ok(['file', 'directory'].includes(entry.type));
  }
  assert.ok(Buffer.byteLength(JSON.stringify(page) + '\n') <= 2048);
}

function tree(root) {
  const entries = [];
  function visit(directory, prefix = '') {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name);
      const relative = prefix + name;
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) entries.push(relative + ':link:' + fs.readlinkSync(file));
      else if (stat.isDirectory()) { entries.push(relative + '/'); visit(file, relative + '/'); }
      else entries.push(relative + ':' + hash(fs.readFileSync(file)));
    }
  }
  visit(root);
  return entries;
}

function noStore() { assert.fail('source list must not open the task store'); }

async function cli(f, args) {
  const result = await runCLI([...args, '--project', f.root], { env: {}, openStore: noStore });
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  return { ...result, value: JSON.parse(result.output) };
}

test('source listing uses explicit source-read authority and never inherits artifact roots', t => {
  const f = fixture(t);
  f.write('src/ok.mjs');
  delete f.profile.sourceRead;
  expectCode(() => listSourcePage(f.profile, { path: 'src' }), 'SOURCE_READ_NOT_CONFIGURED');
  expectCode(() => listSourcePage({ ...f.profile, sourceRead: { roots: [] } }, { path: 'src' }), 'SOURCE_READ_PROFILE_INVALID');
  assert.equal(fs.existsSync(f.profile.privateRoot), false);
});

test('listing is nonrecursive, preserves full names and sorts UTF-8 bytes deterministically', t => {
  const f = fixture(t);
  const files = ['a-lower.mjs', 'A-upper.mjs', 'é.mjs', 'Ł.mjs', '😀.mjs', '--literal-name.mjs'];
  for (const name of files) f.write('src/' + name);
  f.write('src/credentials/session.mjs', 'export function readCredentials(input) { return input.token; }\n');
  const page = listSourcePage(f.profile, { path: 'src' });
  assertPage(page, { total: files.length + 1 });
  assert.deepEqual(page.entries.map(x => x.name), sortUtf8([...files, 'credentials']));
  assert.deepEqual(page.entries.find(x => x.name === 'credentials'), { name: 'credentials', type: 'directory' });
  assert.ok(!page.entries.some(x => x.name === 'session.mjs'));
  assert.equal(page.nextOffset, null);
});

test('long Unicode filename pagination has no omissions, duplicates or partial names', t => {
  const f = fixture(t);
  const names = Array.from({ length: 23 }, (_, i) => String(i).padStart(2, '0') + '-' + 'ExtraLongNameØ'.repeat(8) + '-🌍.mjs');
  for (const name of names) f.write('src/' + name);
  const expected = sortUtf8(names);
  let offset = 0;
  let snapshot;
  const found = [];
  let pages = 0;
  do {
    const page = listSourcePage(f.profile, { path: 'src', offset, ...(snapshot ? { snapshot } : {}), limit: 20 });
    assertPage(page, { total: names.length });
    assert.equal(page.offset, offset);
    if (snapshot) assert.equal(page.snapshot, snapshot);
    snapshot = page.snapshot;
    assert.ok(page.entries.length <= 20);
    for (const entry of page.entries) assert.ok(names.includes(entry.name), 'No filename may be shortened.');
    found.push(...page.entries.map(x => x.name));
    if (page.nextOffset !== null) {
      assert.equal(page.nextOffset, offset + page.entries.length);
      assert.ok(page.nextOffset > offset);
    }
    offset = page.nextOffset;
    assert.ok(++pages < 100);
  } while (offset !== null);
  assert.ok(pages > 1);
  assert.deepEqual(found, expected);
  assert.equal(new Set(found).size, names.length);
});

test('requested entry limit can change between pages without changing the snapshot', t => {
  const f = fixture(t);
  for (const name of ['a.mjs', 'b.mjs', 'c.mjs', 'd.mjs']) f.write('src/' + name);
  const first = listSourcePage(f.profile, { path: 'src', limit: 1 });
  assert.equal(first.entries.length, 1);
  assert.equal(first.nextOffset, 1);
  const rest = listSourcePage(f.profile, { path: 'src', offset: 1, snapshot: first.snapshot, limit: 100 });
  assertPage(rest, { total: 4 });
  assert.equal(rest.snapshot, first.snapshot);
  assert.deepEqual(rest.entries.map(x => x.name), ['b.mjs', 'c.mjs', 'd.mjs']);
  assert.equal(rest.nextOffset, null);
});

test('empty directories and exact end offsets return complete empty pages', t => {
  const f = fixture(t);
  const empty = listSourcePage(f.profile, { path: 'src' });
  assertPage(empty, { total: 0 });
  assert.deepEqual(empty.entries, []);
  assert.equal(empty.nextOffset, null);
  f.write('src/one.mjs');
  const first = listSourcePage(f.profile, { path: 'src' });
  const end = listSourcePage(f.profile, { path: 'src', offset: 1, snapshot: first.snapshot });
  assertPage(end, { total: 1 });
  assert.deepEqual(end.entries, []);
  assert.equal(end.nextOffset, null);
});

test('offsets, limits and snapshot input fail with distinct typed errors', t => {
  const f = fixture(t);
  f.write('src/a.mjs'); f.write('src/b.mjs');
  const first = listSourcePage(f.profile, { path: 'src', limit: 1 });
  expectCode(() => listSourcePage(f.profile, { path: 'src', offset: 1 }), 'SOURCE_LIST_SNAPSHOT_REQUIRED');
  for (const offset of [-1, 0.1, 3, Number.MAX_SAFE_INTEGER + 1, '1']) {
    expectCode(() => listSourcePage(f.profile, { path: 'src', offset, snapshot: first.snapshot }), 'SOURCE_LIST_OFFSET_INVALID');
  }
  for (const limit of [0, -1, 101, 1.5, '2', null]) {
    expectCode(() => listSourcePage(f.profile, { path: 'src', limit }), 'SOURCE_LIST_LIMIT_INVALID');
  }
  for (const snapshot of ['bad', 3]) {
    expectCode(() => listSourcePage(f.profile, { path: 'src', snapshot }), 'SOURCE_LIST_INPUT_INVALID');
  }
  expectCode(() => listSourcePage(f.profile, { path: 'src', offset: 1, snapshot: '0'.repeat(64) }), 'SOURCE_LIST_SNAPSHOT_MISMATCH');
});

test('added and removed entries invalidate continuation without returning a partial page', t => {
  const f = fixture(t);
  f.write('src/a.mjs'); f.write('src/b.mjs');
  const before = listSourcePage(f.profile, { path: 'src', limit: 1 });
  f.write('src/c.mjs');
  expectCode(() => listSourcePage(f.profile, { path: 'src', offset: 1, snapshot: before.snapshot }), 'SOURCE_LIST_SNAPSHOT_MISMATCH');
  const afterAdd = listSourcePage(f.profile, { path: 'src', limit: 1 });
  fs.unlinkSync(path.join(f.root, 'src/c.mjs'));
  expectCode(() => listSourcePage(f.profile, { path: 'src', offset: 1, snapshot: afterAdd.snapshot }), 'SOURCE_LIST_SNAPSHOT_MISMATCH');
});

test('in-place file-body edits do not invalidate a metadata-only listing', t => {
  const f = fixture(t);
  f.write('src/a.mjs');
  const target = f.write('src/b.mjs', 'before');
  const first = listSourcePage(f.profile, { path: 'src', limit: 1 });
  fs.writeFileSync(target, 'changed body with a different length and ordinary token variables');
  const rest = listSourcePage(f.profile, { path: 'src', offset: 1, snapshot: first.snapshot });
  assertPage(rest, { total: 2 });
  assert.equal(rest.snapshot, first.snapshot);
  assert.deepEqual(rest.entries, [{ name: 'b.mjs', type: 'file' }]);
});

test('atomic same-byte file replacement and directory replacement invalidate old snapshots', t => {
  const f = fixture(t);
  f.write('src/a.mjs');
  const target = f.write('src/b.mjs', 'same bytes');
  const first = listSourcePage(f.profile, { path: 'src', limit: 1 });
  fs.renameSync(target, path.join(f.outer, 'retired-b.mjs'));
  fs.writeFileSync(target, 'same bytes');
  expectCode(() => listSourcePage(f.profile, { path: 'src', offset: 1, snapshot: first.snapshot }), 'SOURCE_LIST_SNAPSHOT_MISMATCH');
  const next = listSourcePage(f.profile, { path: 'src', limit: 1 });
  fs.renameSync(path.join(f.root, 'src'), path.join(f.outer, 'retired-src'));
  fs.mkdirSync(path.join(f.root, 'src'));
  f.write('src/a.mjs'); f.write('src/b.mjs', 'same bytes');
  expectCode(() => listSourcePage(f.profile, { path: 'src', offset: 1, snapshot: next.snapshot }), 'SOURCE_LIST_SNAPSHOT_MISMATCH');
});

test('a policy change invalidates continuation even when the visible entries do not change', t => {
  const f = fixture(t);
  f.write('src/a.mjs'); f.write('src/b.mjs');
  const first = listSourcePage(f.profile, { path: 'src', limit: 1 });
  const changed = { ...f.profile, sourceRead: { ...f.profile.sourceRead, deniedPaths: ['src/future-private'] } };
  expectCode(() => listSourcePage(changed, { path: 'src', offset: 1, snapshot: first.snapshot }), 'SOURCE_LIST_SNAPSHOT_MISMATCH');
});

test('sensitive names, explicit exclusions, linked entries and secret-shaped names are excluded without disclosure', t => {
  const f = fixture(t, { roots: ['src'], deniedPaths: ['src/private-folder'] });
  f.write('src/token-handler.mjs');
  f.write('src/password-parser.mjs');
  f.write('src/credentials/session.mjs');
  for (const name of ['.env', '.env.local', 'id_rsa', 'credentials.json']) f.write('src/' + name, 'synthetic data');
  for (const name of ['.git', '.nomera-shift', 'private-folder']) fs.mkdirSync(path.join(f.root, 'src', name));
  fs.symlinkSync(path.join(f.root, 'src/credentials'), path.join(f.root, 'src/linked-private'), process.platform === 'win32' ? 'junction' : 'dir');
  const secretName = 'ghp_' + 'A'.repeat(36) + '.mjs';
  f.write('src/' + secretName);
  const page = listSourcePage(f.profile, { path: 'src' });
  assertPage(page, { total: 3, excluded: 9 });
  assert.deepEqual(page.entries.map(x => x.name), ['credentials', 'password-parser.mjs', 'token-handler.mjs']);
  const serialized = JSON.stringify(page);
  for (const secret of ['.env', 'id_rsa', 'credentials.json', '.git', '.nomera-shift', 'private-folder', 'linked-private', secretName]) {
    assert.ok(!serialized.includes(secret));
  }
});

test('an explicitly excluded directory blocks listing while a similarly named sibling is permitted', t => {
  const f = fixture(t, { roots: ['src'], deniedPaths: ['src/private'] });
  f.write('src/private/secret.mjs');
  f.write('src/private-other/public.mjs');
  expectCode(() => listSourcePage(f.profile, { path: 'src/private' }), 'SOURCE_LIST_PATH_DENIED');
  const page = listSourcePage(f.profile, { path: 'src/private-other' });
  assertPage(page, { total: 1 });
  assert.equal(page.entries[0].name, 'public.mjs');
});

test('outside-root paths, traversal, missing folders, files and directory links are distinguished', t => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, 'outside'));
  f.write('src/file.mjs');
  fs.symlinkSync(path.join(f.root, 'src'), path.join(f.root, 'linked-src'), process.platform === 'win32' ? 'junction' : 'dir');
  expectCode(() => listSourcePage(f.profile, { path: 'outside' }), 'SOURCE_LIST_OUTSIDE_ROOTS');
  expectCode(() => listSourcePage(f.profile, { path: 'src/../outside' }), 'SOURCE_LIST_PATH_INVALID');
  expectCode(() => listSourcePage(f.profile, { path: 'src/missing' }), 'SOURCE_LIST_NOT_FOUND');
  expectCode(() => listSourcePage(f.profile, { path: 'src/file.mjs' }), 'SOURCE_LIST_NOT_DIRECTORY');
  const linkProfile = { ...f.profile, sourceRead: { roots: ['.'] } };
  expectCode(() => listSourcePage(linkProfile, { path: 'linked-src' }), 'SOURCE_LIST_SYMLINK_REFUSED');
  fs.mkdirSync(path.join(f.root, '.git'));
  expectCode(() => listSourcePage(linkProfile, { path: '.git' }), 'SOURCE_LIST_PATH_DENIED');
  for (const invalid of ['', '../outside', 'src\0']) {
    expectCode(() => listSourcePage(f.profile, { path: invalid }), 'SOURCE_LIST_PATH_INVALID');
  }
  if (process.platform === 'win32') {
    expectCode(() => listSourcePage(f.profile, { path: 'src:alternate' }), 'SOURCE_LIST_PATH_INVALID');
  }
});

test('listing never opens file bodies, descends into child directories or launches helpers', t => {
  const f = fixture(t);
  f.write('src/game-session.mjs', 'const token = args[index];\n');
  f.write('src/binary.dat', Buffer.from([0xff, 0, 0x80]));
  f.write('src/child/private.mjs', 'synthetic secret-shaped body is never read');
  const source = path.join(f.root, 'src');
  const restore = [];
  let bodyAttempts = 0;
  let nestedListings = 0;
  let spawns = 0;
  for (const key of ['readFileSync', 'openSync', 'createReadStream']) {
    const original = fs[key];
    restore.push(() => { fs[key] = original; });
    fs[key] = function (...args) {
      if (typeof args[0] === 'string' && path.resolve(args[0]).startsWith(source + path.sep)) {
        bodyAttempts++; throw new Error('Forbidden source body read');
      }
      return original.apply(fs, args);
    };
  }
  const originalDir = fs.opendirSync;
  restore.push(() => { fs.opendirSync = originalDir; });
  fs.opendirSync = function (...args) {
    if (typeof args[0] === 'string' && path.resolve(args[0]) !== source) {
      nestedListings++; throw new Error('Forbidden recursive directory scan');
    }
    return originalDir.apply(fs, args);
  };
  for (const key of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    const original = childProcess[key];
    restore.push(() => { childProcess[key] = original; });
    childProcess[key] = () => { spawns++; throw new Error('Forbidden helper launch'); };
  }
  syncBuiltinESMExports();
  let page;
  try { page = listSourcePage(f.profile, { path: 'src' }); }
  finally { for (const undo of restore.reverse()) undo(); syncBuiltinESMExports(); }
  assertPage(page, { total: 3 });
  assert.deepEqual(page.entries.map(x => x.name), ['binary.dat', 'child', 'game-session.mjs']);
  assert.equal(bodyAttempts, 0);
  assert.equal(nestedListings, 0);
  assert.equal(spawns, 0);
});

function withDirectoryStream(f, produce, action) {
  const original = fs.opendirSync;
  let reads = 0;
  let closes = 0;
  fs.opendirSync = function (directory, options) {
    if (path.resolve(directory) !== path.join(f.root, 'src')) return original.call(fs, directory, options);
    let index = 0;
    return {
      readSync() { reads++; return produce(index++); },
      closeSync() { closes++; },
    };
  };
  syncBuiltinESMExports();
  try { action(); }
  finally { fs.opendirSync = original; syncBuiltinESMExports(); }
  return { reads, closes };
}

function fakeEntry(name) {
  return { name, isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false };
}

test('scan cap counts excluded names and closes the stream without a partial success', t => {
  const f = fixture(t);
  const observation = withDirectoryStream(f,
    index => index < 10001 ? fakeEntry(Buffer.from('.env.fixture-' + index)) : null,
    () => expectCode(() => listSourcePage(f.profile, { path: 'src' }), 'SOURCE_LIST_SCAN_LIMIT'));
  assert.equal(observation.reads, 10001);
  assert.equal(observation.closes, 1);
});

test('invalid UTF-8 directory names are excluded instead of replacement-mangled', t => {
  const f = fixture(t);
  const valid = '�.mjs';
  f.write('src/' + valid);
  const entries = [fakeEntry(Buffer.from([0xff, 0x2e, 0x6d, 0x6a, 0x73])), fakeEntry(Buffer.from(valid))];
  let page;
  const observation = withDirectoryStream(f, index => entries[index] || null,
    () => { page = listSourcePage(f.profile, { path: 'src' }); });
  assertPage(page, { total: 1, excluded: 1 });
  assert.deepEqual(page.entries, [{ name: valid, type: 'file' }]);
  assert.equal(observation.closes, 1);
});

test('a vanished child invalidates the whole observation and does not echo the child name', t => {
  const f = fixture(t);
  const childName = 'PRIVATE_CHILD_MUST_NOT_LEAK.mjs';
  const file = f.write('src/' + childName);
  const original = fs.lstatSync;
  fs.lstatSync = function (...args) {
    if (typeof args[0] === 'string' && path.resolve(args[0]) === file) {
      const error = new Error('File disappeared: ' + childName);
      error.code = 'ENOENT'; throw error;
    }
    return original.apply(fs, args);
  };
  syncBuiltinESMExports();
  try { expectCode(() => listSourcePage(f.profile, { path: 'src' }), 'SOURCE_LIST_CHANGED', [childName]); }
  finally { fs.lstatSync = original; syncBuiltinESMExports(); }
});

test('an unreadable permitted child is an explicit IO refusal rather than a silently omitted entry', t => {
  const f = fixture(t);
  const childName = 'PRIVATE_CHILD_ERROR_DETAIL.mjs';
  const file = f.write('src/' + childName);
  const original = fs.lstatSync;
  fs.lstatSync = function (...args) {
    if (typeof args[0] === 'string' && path.resolve(args[0]) === file) {
      const error = new Error('Denied: ' + childName);
      error.code = 'EACCES'; throw error;
    }
    return original.apply(fs, args);
  };
  syncBuiltinESMExports();
  try { expectCode(() => listSourcePage(f.profile, { path: 'src' }), 'SOURCE_LIST_IO_ERROR', [childName]); }
  finally { fs.lstatSync = original; syncBuiltinESMExports(); }
});

test('CLI/API list parity keeps full names and works without helper, artifacts or detail writes', async t => {
  const f = fixture(t);
  for (const name of ['alpha.mjs', 'credentials/session.mjs', 'Extra-long-name-Ø-🌍.mjs']) f.write('src/' + name);
  f.persist();
  const before = tree(f.outer);
  const expected = listSourcePage(f.profile, { path: 'src', limit: 1 });
  const first = await cli(f, ['source', 'list', 'src', '--limit', '1']);
  assert.equal(first.exitCode, 0, first.output);
  assert.deepEqual(first.value, expected);
  const options = { path: 'src', offset: expected.nextOffset, snapshot: expected.snapshot, limit: 100 };
  const next = await cli(f, ['source', 'list', 'src', '--offset', String(options.offset), '--snapshot', options.snapshot, '--limit', '100']);
  assert.equal(next.exitCode, 0, next.output);
  assert.deepEqual(next.value, listSourcePage(f.profile, options));
  assert.deepEqual(tree(f.outer), before);
  for (const name of ['coordination.sqlite', 'details']) assert.equal(fs.existsSync(path.join(f.profile.privateRoot, name)), false);
  assert.equal(fs.existsSync(path.join(f.root, 'missing-artifacts')), false);
});

test('CLI exposes missing source configuration without initializing or writing anything', async t => {
  const f = fixture(t);
  delete f.profile.sourceRead;
  f.persist();
  const before = tree(f.outer);
  const result = await cli(f, ['source', 'list', 'src']);
  assert.equal(result.exitCode, 1);
  assert.equal(result.value.error.code, 'SOURCE_READ_NOT_CONFIGURED');
  assert.deepEqual(tree(f.outer), before);
});

test('CLI rejects unsupported flags, extra positionals and malformed pagination', async t => {
  const f = fixture(t);
  f.persist();
  const before = tree(f.outer);
  for (const args of [
    ['source', 'list'],
    ['source', 'list', 'src', 'extra'],
    ['source', 'list', 'src', '--sha256', '0'.repeat(64)],
    ['source', 'list', 'src', '--request-id', 'not-an-authorization'],
    ['source', 'list', 'src', '--offset', '-1'],
    ['source', 'list', 'src', '--offset', '0.5'],
    ['source', 'list', 'src', '--limit', '0'],
    ['source', 'list', 'src', '--limit', '101'],
    ['source', 'list', 'src', '--limit', 'NaN'],
    ['source', 'list', 'src', '--snapshot', 'bad'],
  ]) {
    const result = await cli(f, args);
    assert.equal(result.exitCode, 1, args.join(' '));
    assert.equal(result.value.ok, false);
    assert.equal(typeof result.value.error.code, 'string');
    assert.notEqual(result.value.error.code, 'INTERNAL_ERROR');
  }
  assert.deepEqual(tree(f.outer), before);
});

test('source list requires explicit project before nested-profile discovery can disclose paths', async t => {
  const f = fixture(t);
  const original = f.persist();
  const nested = path.join(f.root, 'nested-private-project');
  fs.mkdirSync(path.join(nested, '.nomera-shift'), { recursive: true });
  fs.copyFileSync(original, path.join(nested, '.nomera-shift/profile.json'));
  const before = tree(f.outer);
  const result = await runCLI(['source', 'list', 'src'], { cwd: nested, env: {}, openStore: noStore });
  assert.equal(result.exitCode, 1);
  assert.equal(JSON.parse(result.output).error.code, 'ARGUMENT_MISSING');
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  for (const value of [f.outer, f.root, nested]) assert.ok(!result.output.includes(value));
  assert.deepEqual(tree(f.outer), before);
});

test('source list is discoverable in bounded standalone help', async () => {
  const result = await runCLI(['--help'], { env: {}, openStore: noStore });
  assert.equal(result.exitCode, 0, result.output);
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  assert.match(result.output, /source list/);
  assert.match(result.output, /--count-before UTC/);
  assert.match(result.output, /--count-extensions/);
});

test('source list help gives a working count example without project discovery', async t => {
  const help = await runCLI(['source', 'list', '--help'], { env: {}, openStore: noStore });
  assert.equal(help.exitCode, 0, help.output);
  assert.ok(Buffer.byteLength(help.output) <= 1792);
  const { usage, example } = JSON.parse(help.output);
  assert.match(usage, /--count-before UTC \[--count-extensions/);
  assert.match(usage, /--offset N --snapshot HASH/);
  assert.match(usage, /--limit N/);
  const f = fixture(t);
  f.persist();
  f.write('src/note.md');
  f.write('src/other.js');
  const args = example.split(' ');
  assert.equal(args.shift(), 'nomera-shift');
  assert.deepEqual(args.splice(-2), ['--project', '.']);
  const result = await cli(f, args);
  assert.equal(result.exitCode, 0, result.output);
  const page = JSON.parse(result.output);
  assert.equal(page.totalEntries, 2);
  assert.deepEqual(page.fileStats.extensions, ['.md', '.txt']);
  assert.equal(page.fileStats.matchingExtensionCount, 1);
});

test('default listing limit is twenty complete short names', t => {
  const f = fixture(t);
  const names = Array.from({ length: 25 }, (_, i) => String(i).padStart(2, '0') + '.mjs');
  for (const name of names) f.write('src/' + name);
  const first = listSourcePage(f.profile, { path: 'src' });
  assertPage(first, { total: 25 });
  assert.equal(first.entries.length, 20);
  assert.equal(first.nextOffset, 20);
  const last = listSourcePage(f.profile, { path: 'src', offset: 20, snapshot: first.snapshot });
  assert.deepEqual([...first.entries, ...last.entries].map(x => x.name), names);
  assert.equal(last.nextOffset, null);
});

for (const operation of ['find', 'paths']) {
  test('bounded source paging help and executable example for ' + operation, async t => {
    const help = await runCLI(['source', operation, '--help'], { env: {}, openStore: noStore });
    assert.equal(help.exitCode, 0);
    assert.ok(Buffer.byteLength(help.output) <= 1792);
    const { usage, example, paging } = JSON.parse(help.output);
    assert.match(usage, /--offset N --snapshot HASH/);
    assert.match(usage, /--limit N/);
    assert.match(paging, operation === 'find' ? /UTF-8 byte/ : /matching paths/);
    const f = fixture(t);
    f.persist();
    f.write('src/boat.md', 'boat Ø🚣 boat');
    f.write('src/boats.md', 'boat');
    const args = example.split(' ');
    assert.equal(args.shift(), 'nomera-shift');
    assert.deepEqual(args.splice(-2), ['--project', '.']);
    const first = (await cli(f, args)).value;
    assert.equal(first.nextOffset, operation === 'find' ? Buffer.byteLength('boat Ø🚣 ') : 1);
    const last = (await cli(f, [...args, '--offset', String(first.nextOffset), '--snapshot', first.snapshot])).value;
    assert.ok(last.ok);
    assert.equal(last.offset, first.nextOffset);
    assert.equal(last.nextOffset, null);
  });
}
