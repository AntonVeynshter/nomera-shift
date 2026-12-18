import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findSourcePage } from '../src/source-find.mjs';
import { readSourcePage } from '../src/source-read.mjs';
import { runCLI } from '../src/cli.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const mcpBin = path.join(repo, 'bin', 'nomera-shift-mcp.mjs');
const marker = 'PRIVATE_LITERAL_INPUT_MUST_NOT_ESCAPE_8421';
const digest = value => createHash('sha256').update(value).digest('hex');
const jsonBytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');

function fixture(t) {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-find-'));
  const root = path.join(outer, 'project');
  const cleanups = [];
  t.after(async () => {
    for (const close of cleanups.reverse()) await close();
    fs.rmSync(outer, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  const profile = {
    schemaVersion: 1, projectId: 'find-fixture', root,
    privateRoot: path.join(root, '.nomera-shift'),
    sourceRead: { roots: ['src'] }, artifactRoots: ['absent-artifacts'],
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(outer, 'missing-helper.exe'), helperSha256: '0'.repeat(64) },
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: { allowWaitRelease: false },
  };
  const write = (relative, value) => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
    return file;
  };
  const persist = () => {
    const { root: _root, privateRoot: _privateRoot, ...configuration } = profile;
    return write('.nomera-shift/profile.json', JSON.stringify(configuration, null, 2) + '\n');
  };
  persist();
  return { outer, root, profile, write, persist, cleanups };
}

function assertPrivate(value, forbidden) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const item of forbidden) {
    for (const spelling of new Set([item, item.replace(/\\/g, '/')])) {
      let encoded = spelling;
      for (let depth = 0; depth < 4; depth++) {
        assert.ok(!text.includes(encoded), 'Private fixture input was echoed');
        encoded = JSON.stringify(encoded).slice(1, -1);
      }
    }
  }
}

function expectCode(action, code, forbidden = []) {
  assert.throws(action, error => {
    assert.equal(error.code, code);
    assertPrivate(String(error) + JSON.stringify(error), forbidden);
    return true;
  });
}

function assertPage(page, original) {
  assert.deepEqual(Object.keys(page).sort(), [
    'kind', 'matches', 'nextOffset', 'offset', 'ok', 'projectId',
    'sha256', 'snapshot', 'sourceSnapshot', 'totalBytes',
  ]);
  assert.equal(page.ok, true);
  assert.equal(page.kind, 'source-find');
  assert.equal(page.projectId, 'find-fixture');
  assert.equal(page.totalBytes, original.length);
  assert.equal(page.sha256, digest(original));
  assert.match(page.snapshot, /^[a-f0-9]{64}$/);
  assert.match(page.sourceSnapshot, /^[a-f0-9]{64}$/);
  assert.ok(jsonBytes(page) <= 2048);
  assert.ok(Number.isSafeInteger(page.offset) && page.offset >= 0);
  assert.ok(page.nextOffset === null || (Number.isSafeInteger(page.nextOffset) && page.nextOffset > page.offset));
  for (const match of page.matches) {
    assert.deepEqual(Object.keys(match).sort(), ['end', 'start']);
    assert.ok(Number.isSafeInteger(match.start) && Number.isSafeInteger(match.end));
    assert.ok(match.start >= page.offset && match.end > match.start && match.end <= original.length);
  }
}

function tree(root) {
  const result = [];
  const walk = (directory, prefix = '') => {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name);
      const relative = prefix ? prefix + '/' + name : name;
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) {
        result.push({ path: relative, type: 'directory' });
        walk(file, relative);
      } else if (stat.isSymbolicLink()) {
        result.push({ path: relative, type: 'link' });
      } else result.push({ path: relative, type: 'file', sha256: digest(fs.readFileSync(file)) });
    }
  };
  walk(root);
  return result;
}

const noStore = () => assert.fail('source find must never open the task store');

async function cli(f, args) {
  const result = await runCLI([...args, '--project', f.root], { env: {}, openStore: noStore });
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  return { ...result, value: JSON.parse(result.output) };
}

test('literal matching is exact, case-sensitive and reports BOM/CRLF UTF-8 byte spans', t => {
  const f = fixture(t);
  const original = Buffer.from('\ufeffØ😀Ø\r\nØ😀Ø\n', 'utf8');
  f.write('src/bytes.mjs', original);
  for (const [literal, matches] of [
    ['Ø😀Ø', [{ start: 3, end: 11 }, { start: 13, end: 21 }]],
    ['\r\nØ', [{ start: 11, end: 15 }]],
    ['\ufeff', [{ start: 0, end: 3 }]],
    ['😀', [{ start: 5, end: 9 }, { start: 15, end: 19 }]],
    ['ø', []],
  ]) {
    const page = findSourcePage(f.profile, { path: 'src/bytes.mjs', literal });
    assertPage(page, original);
    assert.deepEqual(page.matches, matches);
    assert.equal(page.nextOffset, null);
  }
  f.write('src/literal.mjs', 'a.*[x] aZZx é e\u0301 É');
  assert.deepEqual(findSourcePage(f.profile, { path: 'src/literal.mjs', literal: 'a.*[x]' }).matches, [{ start: 0, end: 6 }]);
  assert.equal(findSourcePage(f.profile, { path: 'src/literal.mjs', literal: 'é' }).matches.length, 1);
  assert.equal(findSourcePage(f.profile, { path: 'src/literal.mjs', literal: 'e\u0301' }).matches.length, 1);
});

test('overlapping ASCII and Unicode matches continue from the first undelivered start', t => {
  const f = fixture(t);
  for (const [relative, text, literal, expected] of [
    ['src/ascii.mjs', 'ababa', 'aba', [{ start: 0, end: 3 }, { start: 2, end: 5 }]],
    ['src/unicode.mjs', '\ufeff😀😀😀\r\n', '😀😀', [{ start: 3, end: 11 }, { start: 7, end: 15 }]],
  ]) {
    const original = Buffer.from(text);
    f.write(relative, original);
    const first = findSourcePage(f.profile, { path: relative, literal, limit: 1 });
    assertPage(first, original);
    assert.deepEqual(first.matches, [expected[0]]);
    assert.equal(first.nextOffset, expected[1].start);
    const last = findSourcePage(f.profile, { path: relative, literal, offset: first.nextOffset, snapshot: first.snapshot, limit: 100 });
    assertPage(last, original);
    assert.deepEqual(last.matches, [expected[1]]);
    assert.equal(last.nextOffset, null);
    assert.equal(last.snapshot, first.snapshot);
  }
});

test('complete bounded match pages have no omissions or duplicates when the limit changes', t => {
  const f = fixture(t);
  const original = Buffer.from('a'.repeat(512));
  f.write('src/dense.mjs', original);
  const expected = Array.from({ length: 511 }, (_, start) => ({ start, end: start + 2 }));
  const matches = [];
  let offset = 0;
  let snapshot;
  let pageCount = 0;
  do {
    const page = findSourcePage(f.profile, {
      path: 'src/dense.mjs', literal: 'aa', offset, limit: pageCount === 1 ? 1 : 100,
      ...(snapshot === undefined ? {} : { snapshot }),
    });
    assertPage(page, original);
    if (pageCount === 0) {
      assert.ok(page.matches.length < 100, 'Dense fixture must exercise the JSON byte cap');
      snapshot = page.snapshot;
    } else assert.equal(page.snapshot, snapshot);
    matches.push(...page.matches);
    const next = matches.length === expected.length ? null : expected[matches.length].start;
    assert.equal(page.nextOffset, next);
    offset = page.nextOffset;
    assert.ok(++pageCount < 30);
  } while (offset !== null);
  assert.deepEqual(matches, expected);
  assert.equal(new Set(matches.map(match => match.start)).size, expected.length);
});

test('default limit is twenty and empty, no-hit and exact-EOF pages are complete', t => {
  const f = fixture(t);
  f.write('src/default.mjs', 'a'.repeat(30));
  const first = findSourcePage(f.profile, { path: 'src/default.mjs', literal: 'a' });
  assert.equal(first.matches.length, 20);
  assert.equal(first.nextOffset, 20);
  const eof = findSourcePage(f.profile, { path: 'src/default.mjs', literal: 'a', offset: 30, snapshot: first.snapshot });
  assert.deepEqual(eof.matches, []);
  assert.equal(eof.nextOffset, null);
  for (const [relative, content, literal] of [
    ['src/empty.mjs', '', 'x'],
    ['src/no-hit.mjs', 'abc', 'a'.repeat(1024)],
    ['src/nul-literal.mjs', 'ordinary text', '\0'],
  ]) {
    const original = Buffer.from(content);
    f.write(relative, original);
    const page = findSourcePage(f.profile, { path: relative, literal });
    assertPage(page, original);
    assert.deepEqual(page.matches, []);
    assert.equal(page.nextOffset, null);
  }
});

test('literal limits count UTF-8 bytes and invalid options are typed without input echo', t => {
  const f = fixture(t);
  const accepted = '😀'.repeat(256);
  f.write('src/limit.mjs', accepted + '\r\n');
  const page = findSourcePage(f.profile, { path: 'src/limit.mjs', literal: accepted });
  assert.deepEqual(page.matches, [{ start: 0, end: 1024 }]);
  assertPrivate(page, [accepted]);
  for (const literal of ['', null, 1, {}, '\ud800', '\udc00', 'a'.repeat(1025), '😀'.repeat(257)]) {
    expectCode(() => findSourcePage(f.profile, { path: 'src/limit.mjs', literal }), 'SOURCE_FIND_LITERAL_INVALID');
  }
  for (const options of [null, [], { path: 'src/limit.mjs', literal: 'a', [marker]: marker }]) {
    expectCode(() => findSourcePage(f.profile, options), 'SOURCE_FIND_INPUT_INVALID', [marker]);
  }
  for (const offset of [-1, 0.5, '1', Number.MAX_SAFE_INTEGER + 1]) {
    expectCode(() => findSourcePage(f.profile, { path: 'src/limit.mjs', literal: 'a', offset }), 'SOURCE_FIND_OFFSET_INVALID');
  }
  for (const limit of [0, 101, 1.5, '1', null]) {
    expectCode(() => findSourcePage(f.profile, { path: 'src/limit.mjs', literal: 'a', limit }), 'SOURCE_FIND_LIMIT_INVALID');
  }
  expectCode(() => findSourcePage(f.profile, { path: 'src/limit.mjs', literal: 'a', snapshot: marker }), 'SOURCE_FIND_INPUT_INVALID', [marker]);
  expectCode(() => findSourcePage(f.profile, { path: 'src/limit.mjs', literal: 'a', offset: 4 }), 'SOURCE_FIND_SNAPSHOT_REQUIRED');
  expectCode(() => findSourcePage(f.profile, { path: 'src/limit.mjs', literal: accepted, offset: 1, snapshot: page.snapshot }), 'SOURCE_FIND_OFFSET_INVALID');
  expectCode(() => findSourcePage(f.profile, { path: 'src/limit.mjs', literal: accepted, offset: 1027, snapshot: page.snapshot }), 'SOURCE_FIND_OFFSET_INVALID');
});

test('find continuation binds the literal while native sourceSnapshot remains usable by the reader', t => {
  const f = fixture(t);
  const original = Buffer.from('\ufeff😀😀😀\r\n');
  f.write('src/bridge.mjs', original);
  const options = { path: 'src/bridge.mjs', literal: '😀😀', limit: 1 };
  const first = findSourcePage(f.profile, options);
  const reader = readSourcePage(f.profile, { path: options.path });
  assert.equal(first.sourceSnapshot, reader.snapshot);
  assert.notEqual(first.snapshot, first.sourceSnapshot);
  const atHit = readSourcePage(f.profile, {
    path: options.path, offset: first.matches[0].start, snapshot: first.sourceSnapshot, sha256: first.sha256,
  });
  assert.ok(atHit.chunk.startsWith(options.literal));
  assert.deepEqual(original.subarray(first.matches[0].start, first.matches[0].end), Buffer.from(options.literal));
  expectCode(() => findSourcePage(f.profile, { ...options, offset: first.nextOffset, literal: '😀', snapshot: first.snapshot }), 'SOURCE_FIND_SNAPSHOT_MISMATCH');
  expectCode(() => findSourcePage(f.profile, { ...options, offset: first.nextOffset, snapshot: first.sourceSnapshot }), 'SOURCE_FIND_SNAPSHOT_MISMATCH');
  expectCode(() => readSourcePage(f.profile, { path: options.path, offset: first.matches[0].start, snapshot: first.snapshot }), 'SOURCE_READ_SNAPSHOT_MISMATCH');
});

test('changed bytes, same-byte file replacement and policy changes invalidate find continuations', t => {
  const f = fixture(t);
  const file = f.write('src/change.mjs', 'ababa');
  const options = { path: 'src/change.mjs', literal: 'aba', limit: 1 };
  let first = findSourcePage(f.profile, options);
  fs.writeFileSync(file, 'ababb');
  expectCode(() => findSourcePage(f.profile, { ...options, offset: first.nextOffset, snapshot: first.snapshot }), 'SOURCE_FIND_SNAPSHOT_MISMATCH');
  fs.writeFileSync(file, 'ababa');
  first = findSourcePage(f.profile, options);
  const replacement = f.write('src/replacement.tmp', 'ababa');
  fs.renameSync(file, file + '.old');
  fs.renameSync(replacement, file);
  expectCode(() => findSourcePage(f.profile, { ...options, offset: first.nextOffset, snapshot: first.snapshot, sha256: first.sha256 }), 'SOURCE_FIND_SNAPSHOT_MISMATCH');
  first = findSourcePage(f.profile, options);
  f.profile.sourceRead.deniedPaths = ['src/unrelated-file.mjs'];
  expectCode(() => findSourcePage(f.profile, { ...options, offset: first.nextOffset, snapshot: first.snapshot }), 'SOURCE_FIND_SNAPSHOT_MISMATCH');
  f.profile.sourceRead.deniedPaths = ['src/change.mjs'];
  expectCode(() => findSourcePage(f.profile, { ...options, offset: first.nextOffset, snapshot: first.snapshot }), 'SOURCE_READ_PATH_DENIED');
});

test('an optional expected checksum verifies file bytes before returning matches', t => {
  const f = fixture(t);
  const original = Buffer.from('ababa');
  f.write('src/hash.mjs', original);
  const options = { path: 'src/hash.mjs', literal: 'aba' };
  const result = findSourcePage(f.profile, { ...options, sha256: digest(original).toUpperCase() });
  assertPage(result, original);
  expectCode(() => findSourcePage(f.profile, { ...options, sha256: '0'.repeat(64) }), 'SOURCE_READ_SHA256_MISMATCH');
  expectCode(() => findSourcePage(f.profile, { ...options, sha256: marker }), 'SOURCE_FIND_INPUT_INVALID', [marker]);
});

test('whole-file screening denies early-hit and no-hit searches before exposing any result', t => {
  const f = fixture(t);
  const syntheticCredential = 'ghp_' + 'A'.repeat(36);
  for (const [relative, body, code] of [
    ['src/credential.mjs', Buffer.from('needle\n' + ' '.repeat(4096) + syntheticCredential), 'SOURCE_READ_CREDENTIAL_CONTENT'],
    ['src/invalid-utf8.mjs', Buffer.concat([Buffer.from('needle\n'), Buffer.alloc(4096, 32), Buffer.from([0xc3, 0x28])]), 'SOURCE_READ_INVALID_UTF8'],
    ['src/binary.mjs', Buffer.from('needle\n' + ' '.repeat(4096) + '\0'), 'SOURCE_READ_BINARY_REFUSED'],
  ]) {
    f.write(relative, body);
    for (const literal of ['needle', 'absent-' + marker]) {
      expectCode(() => findSourcePage(f.profile, { path: relative, literal, limit: 1 }), code, [syntheticCredential, marker]);
    }
  }
  f.write('src/too-large.mjs', 'needle'.repeat(20));
  f.profile.sourceRead.maxFileBytes = 100;
  expectCode(() => findSourcePage(f.profile, { path: 'src/too-large.mjs', literal: 'needle', limit: 1 }), 'SOURCE_READ_TOO_LARGE');
});

test('source authority, explicit exclusions and private/link paths stay identical to reading', t => {
  const f = fixture(t);
  f.write('src/credentials/session.mjs', 'const token = { password: false }; // token\n');
  const allowed = findSourcePage(f.profile, { path: 'src/credentials/session.mjs', literal: 'token' });
  assert.equal(allowed.matches.length, 2);
  f.write('src/credentials.json', marker);
  f.write('src/.env.local', marker);
  for (const relative of ['src/credentials.json', 'src/.env.local', '.nomera-shift/profile.json']) {
    expectCode(() => findSourcePage(f.profile, { path: relative, literal: marker }), 'SOURCE_READ_PATH_DENIED', [marker]);
  }
  const outside = path.join(f.outer, 'outside.mjs');
  fs.writeFileSync(outside, 'needle');
  expectCode(() => findSourcePage(f.profile, { path: outside, literal: 'needle' }), 'SOURCE_READ_OUTSIDE_ROOTS', [outside]);
  expectCode(() => findSourcePage(f.profile, { path: '../outside.mjs', literal: 'needle' }), 'SOURCE_READ_PATH_INVALID');
  const target = path.join(f.root, 'src', 'credentials');
  const link = path.join(f.root, 'src', 'linked');
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  expectCode(() => findSourcePage(f.profile, { path: 'src/linked/session.mjs', literal: 'token' }), 'SOURCE_READ_SYMLINK_REFUSED');
  f.profile.sourceRead.deniedPaths = ['src/credentials'];
  expectCode(() => findSourcePage(f.profile, { path: 'src/credentials/session.mjs', literal: 'token' }), 'SOURCE_READ_PATH_DENIED');
  delete f.profile.sourceRead;
  f.profile.artifactRoots = ['src'];
  expectCode(() => findSourcePage(f.profile, { path: 'src/credentials/session.mjs', literal: 'token' }), 'SOURCE_READ_NOT_CONFIGURED');
});

test('one guarded target descriptor supplies the whole file without helper, sibling or state work', t => {
  const f = fixture(t);
  const original = Buffer.from('needle\n' + 'ordinary source\n'.repeat(1000));
  const target = f.write('src/target.mjs', original);
  const sibling = f.write('src/sibling.mjs', 'ghp_' + 'A'.repeat(36));
  const before = tree(f.root);
  const savedFs = { openSync: fs.openSync, readSync: fs.readSync, closeSync: fs.closeSync };
  const names = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const savedProcess = Object.fromEntries(names.map(name => [name, childProcess[name]]));
  const descriptors = new Set();
  let opens = 0;
  let closes = 0;
  let positiveReadBytes = 0;
  try {
    fs.openSync = function (file, ...args) {
      const resolved = typeof file === 'string' ? path.resolve(file) : file;
      assert.notEqual(resolved, sibling, 'Search opened an unrequested sibling file');
      const descriptor = savedFs.openSync(file, ...args);
      if (resolved === target) { opens++; descriptors.add(descriptor); }
      return descriptor;
    };
    fs.readSync = function (descriptor, ...args) {
      const count = savedFs.readSync(descriptor, ...args);
      if (descriptors.has(descriptor)) positiveReadBytes += Math.max(count, 0);
      return count;
    };
    fs.closeSync = function (descriptor) {
      if (descriptors.delete(descriptor)) closes++;
      return savedFs.closeSync(descriptor);
    };
    for (const name of names) childProcess[name] = () => assert.fail('Search attempted a helper process');
    syncBuiltinESMExports();
    const page = findSourcePage(f.profile, { path: 'src/target.mjs', literal: 'needle', limit: 1 });
    assertPage(page, original);
    assert.deepEqual(page.matches, [{ start: 0, end: 6 }]);
  } finally {
    Object.assign(fs, savedFs);
    Object.assign(childProcess, savedProcess);
    syncBuiltinESMExports();
  }
  assert.equal(opens, 1);
  assert.equal(closes, 1);
  assert.equal(positiveReadBytes, original.length);
  assert.deepEqual(tree(f.root), before);
});

test('missing files and directory targets have useful common source refusals', t => {
  const f = fixture(t);
  expectCode(() => findSourcePage(f.profile, { path: 'src/missing.mjs', literal: 'x' }), 'SOURCE_READ_NOT_FOUND');
  expectCode(() => findSourcePage(f.profile, { path: 'src', literal: 'x' }), 'SOURCE_READ_NOT_FILE');
});

test('CLI/API find parity keeps continuation and works without helper, artifacts or detail writes', async t => {
  const f = fixture(t);
  const original = Buffer.from('\ufeff😀😀😀\r\n');
  f.write('src/cli.mjs', original);
  const before = tree(f.outer);
  const first = await cli(f, ['source', 'find', 'src/cli.mjs', '--literal', '😀😀', '--limit', '1']);
  assert.equal(first.exitCode, 0, first.output);
  const expected = findSourcePage(f.profile, { path: 'src/cli.mjs', literal: '😀😀', limit: 1 });
  assert.deepEqual(first.value, expected);
  const next = await cli(f, [
    'source', 'find', 'src/cli.mjs', '--literal', '😀😀',
    '--offset', String(first.value.nextOffset), '--snapshot', first.value.snapshot,
    '--sha256', first.value.sha256, '--limit', '100',
  ]);
  assert.equal(next.exitCode, 0, next.output);
  assert.deepEqual(next.value, findSourcePage(f.profile, {
    path: 'src/cli.mjs', literal: '😀😀', offset: first.value.nextOffset,
    snapshot: first.value.snapshot, sha256: first.value.sha256, limit: 100,
  }));
  assert.deepEqual(tree(f.outer), before);
  for (const name of ['coordination.sqlite', 'details']) assert.ok(!fs.existsSync(path.join(f.profile.privateRoot, name)));
  assert.ok(!fs.existsSync(path.join(f.root, 'absent-artifacts')));
});

test('CLI preserves whitespace literals and the documented equals spelling for flag-like text', async t => {
  const f = fixture(t);
  f.write('src/flags.mjs', 'prefix --project suffix \t end');
  for (const [argumentsValue, literal] of [
    [['--literal=--project'], '--project'],
    [['--literal', ' \t '], ' \t '],
  ]) {
    const result = await cli(f, ['source', 'find', 'src/flags.mjs', ...argumentsValue]);
    assert.equal(result.exitCode, 0, result.output);
    assert.deepEqual(result.value, findSourcePage(f.profile, { path: 'src/flags.mjs', literal }));
    assert.equal(result.value.matches.length, 1);
  }
});

test('CLI rejects unrelated flags and malformed find inputs without fallback writes or literal echo', async t => {
  const f = fixture(t);
  f.write('src/args.mjs', 'ababa');
  const before = tree(f.outer);
  for (const args of [
    ['source', 'find'],
    ['source', 'find', 'src/args.mjs'],
    ['source', 'find', 'src/args.mjs', 'extra', '--literal', 'aba'],
    ['source', 'find', 'src/args.mjs', '--literal', 'aba', '--literal', 'a'],
    ['source', 'find', 'src/args.mjs', '--literal', 'aba', '--request-id', 'not-an-authorization'],
    ['source', 'find', 'src/args.mjs', '--literal', 'aba', '--offset', '-1'],
    ['source', 'find', 'src/args.mjs', '--literal', 'aba', '--offset', '0.5'],
    ['source', 'find', 'src/args.mjs', '--literal', 'aba', '--limit', '0'],
    ['source', 'find', 'src/args.mjs', '--literal', 'aba', '--limit', '101'],
    ['source', 'find', 'src/args.mjs', '--literal', 'aba', '--limit', 'NaN'],
    ['source', 'find', 'src/args.mjs', '--literal', 'aba', '--snapshot', 'bad'],
  ]) {
    const result = await cli(f, args);
    assert.equal(result.exitCode, 1, args.join(' '));
    assert.equal(result.value.ok, false);
    assert.equal(typeof result.value.error.code, 'string');
    assert.notEqual(result.value.error.code, 'INTERNAL_ERROR');
  }
  const rejectedLiteral = await cli(f, ['source', 'find', 'src/args.mjs', '--literal', marker.repeat(40)]);
  assert.equal(rejectedLiteral.exitCode, 1);
  assert.equal(rejectedLiteral.value.error.code, 'SOURCE_FIND_LITERAL_INVALID');
  assertPrivate(rejectedLiteral.output, [marker]);
  assert.deepEqual(tree(f.outer), before);
});

test('CLI find requires explicit project before ambiguous discovery can expose ancestor paths', async t => {
  const f = fixture(t);
  const nested = path.join(f.root, 'nested-private-project');
  fs.mkdirSync(path.join(nested, '.nomera-shift'), { recursive: true });
  fs.copyFileSync(path.join(f.root, '.nomera-shift', 'profile.json'), path.join(nested, '.nomera-shift', 'profile.json'));
  const before = tree(f.outer);
  const result = await runCLI(['source', 'find', 'src/a.mjs', '--literal', marker], {
    cwd: nested, env: {}, openStore: noStore,
  });
  assert.equal(result.exitCode, 1);
  assert.equal(JSON.parse(result.output).error.code, 'ARGUMENT_MISSING');
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  assertPrivate(result.output, [marker, f.outer, f.root, nested]);
  assert.deepEqual(tree(f.outer), before);
});

test('CLI keeps source opt-in refusals and bounded discoverable help', async t => {
  const f = fixture(t);
  f.write('src/a.mjs', 'a');
  delete f.profile.sourceRead;
  f.persist();
  const before = tree(f.outer);
  const missing = await cli(f, ['source', 'find', 'src/a.mjs', '--literal', 'a']);
  assert.equal(missing.exitCode, 1);
  assert.equal(missing.value.error.code, 'SOURCE_READ_NOT_CONFIGURED');
  assert.deepEqual(tree(f.outer), before);
  const help = await runCLI(['--help'], { env: {}, openStore: noStore });
  assert.equal(help.exitCode, 0, help.output);
  assert.ok(Buffer.byteLength(help.output) <= 2048);
  assert.match(help.output, /source find/);
  assert.match(help.output, /--literal/);
  assert.match(help.output, /--project/);
});

async function deadline(promise, milliseconds = 20000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('SDK fixture operation timed out')), milliseconds);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

async function connectFind(t, f, era) {
  const [{ Client }, { StdioClientTransport }] = await Promise.all([
    import('@modelcontextprotocol/client'), import('@modelcontextprotocol/client/stdio'),
  ]);
  const guard = path.join(f.outer, 'helper-guard.mjs');
  const guardLog = path.join(f.outer, 'forbidden-spawn.jsonl');
  fs.writeFileSync(guard, [
    "import fs from 'node:fs';",
    "import cp from 'node:child_process';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const output = ' + JSON.stringify(guardLog) + ';',
    "for (const name of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork'])",
    "  cp[name] = function() { fs.appendFileSync(output, name+'\\n'); throw new Error('Forbidden helper attempt'); };",
    'syncBuiltinESMExports();',
  ].join('\n') + '\n');
  const env = { TEMP: f.outer, TMP: f.outer, NOMERA_SHIFT_BEADS_HELPER: f.profile.storage.helperPath };
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'PATH', 'Path']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', pathToFileURL(guard).href, mcpBin, '--project', f.root],
    cwd: f.outer, env, stderr: 'pipe',
  });
  const incoming = [];
  const errors = [];
  const observations = [];
  let stderr = '';
  const observed = new Proxy(transport, {
    set(target, property, value) {
      if (property === 'onmessage') {
        target.onmessage = (message, ...rest) => {
          incoming.push(structuredClone(message));
          return value?.(message, ...rest);
        };
      } else if (property === 'onerror') {
        target.onerror = error => { errors.push(error); return value?.(error); };
      } else Reflect.set(target, property, value, target);
      return true;
    },
    get(target, property) {
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const options = { capabilities: {} };
  if (era === 'modern') options.versionNegotiation = { mode: { pin: '2026-07-28' } };
  const client = new Client({ name: 'shift-find-fixture', version: '1.0.0' }, options);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await deadline(client.close());
  };
  f.cleanups.push(close);
  const pending = client.connect(observed);
  transport.stderr?.on('data', chunk => { stderr += chunk.toString(); });
  try { await deadline(pending); }
  catch (error) {
    t.diagnostic('FIND_MCP_CONNECT_FAILURE ' + JSON.stringify({ era, code: error.code ?? null, stderr }));
    throw error;
  }
  assert.equal(client.getProtocolEra(), era);
  const call = async (argumentsValue, name = 'shift_source_find') => {
    const start = incoming.length;
    const normalized = await deadline(client.callTool({ name, arguments: argumentsValue }));
    const frame = incoming.slice(start).findLast(message => Array.isArray(message.result?.content));
    assert.ok(frame, 'No actual SDK result was observed');
    const result = frame.result;
    assert.equal(result.content.length, 1);
    assert.deepEqual(Object.keys(result.content[0]).sort(), ['text', 'type']);
    assert.equal(result.content[0].type, 'text');
    assert.ok(!Object.hasOwn(result, 'structuredContent'));
    const neutral = { content: result.content };
    if (Object.hasOwn(result, 'isError')) neutral.isError = result.isError;
    assert.ok(jsonBytes(neutral) <= 1792, 'Neutral find result exceeds its complete wrapper budget');
    assert.ok(jsonBytes(result) <= 2048, 'Actual SDK find result body exceeds 2048 bytes');
    assert.deepEqual(normalized.content, result.content);
    observations.push({ neutral: jsonBytes(neutral), result: jsonBytes(result), frame: jsonBytes(frame) });
    return { payload: JSON.parse(result.content[0].text), result, frame };
  };
  const report = () => {
    assert.equal(stderr, '');
    assert.equal(errors.length, 0);
    assert.ok(!fs.existsSync(guardLog), 'MCP find attempted a helper process');
    const initialized = incoming.find(message => typeof message.result?.protocolVersion === 'string');
    t.diagnostic('FIND_MCP_WIRE ' + JSON.stringify({
      era: client.getProtocolEra(),
      legacyProtocolVersion: initialized?.result.protocolVersion ?? null,
      pinnedModernVersion: era === 'modern' ? '2026-07-28' : null,
      verifiedResults: observations.length,
      maximumNeutralResultBytes: Math.max(...observations.map(item => item.neutral)),
      maximumActualResultBytes: Math.max(...observations.map(item => item.result)),
      maximumDecodedIncomingFrameBytes: Math.max(...incoming.map(jsonBytes)),
      frameMeasurement: 'Official transport onmessage before Client normalization, JSON.stringify plus newline; envelopes and IDs separate',
    }));
  };
  return { call, report, close };
}

for (const era of ['legacy', 'modern']) {
  test(era + ' real MCP find keeps overlapping spans across wrapper repaging and safe refusals', { timeout: 60000 }, async t => {
    const f = fixture(t);
    const original = Buffer.from('\ufeff' + '😀😀😀x\r\n'.repeat(80));
    f.write('src/mcp.mjs', original);
    const expected = Array.from({ length: 80 }, (_, index) => {
      const start = 3 + index * 15;
      return [{ start, end: start + 8 }, { start: start + 4, end: start + 12 }];
    }).flat();
    const before = tree(f.root);
    const nativeFirst = findSourcePage(f.profile, { path: 'src/mcp.mjs', literal: '😀😀', limit: 100 });
    const session = await connectFind(t, f, era);
    let offset = 0;
    let snapshot;
    let sourceSnapshot;
    let pageCount = 0;
    const matches = [];
    do {
      const response = await session.call({
        path: 'src/mcp.mjs', literal: '😀😀', offset, limit: 100, sha256: digest(original),
        ...(snapshot === undefined ? {} : { snapshot }),
      });
      const page = response.payload;
      assertPage(page, original);
      if (snapshot === undefined) {
        snapshot = page.snapshot;
        sourceSnapshot = page.sourceSnapshot;
        assert.equal(page.snapshot, nativeFirst.snapshot);
        assert.equal(page.sourceSnapshot, nativeFirst.sourceSnapshot);
        assert.ok(page.matches.length < nativeFirst.matches.length, 'Fixture did not exercise MCP match trimming');
      } else {
        assert.equal(page.snapshot, snapshot);
        assert.equal(page.sourceSnapshot, sourceSnapshot);
      }
      matches.push(...page.matches);
      assert.equal(page.nextOffset, matches.length === expected.length ? null : expected[matches.length].start);
      offset = page.nextOffset;
      assert.ok(++pageCount < 30);
    } while (offset !== null);
    assert.deepEqual(matches, expected);
    assert.equal(new Set(matches.map(match => match.start)).size, expected.length);

    const small = (await session.call({ path: 'src/mcp.mjs', literal: '😀😀', limit: 1 })).payload;
    assert.deepEqual(small.matches, [expected[0]]);
    assert.equal(small.nextOffset, expected[1].start);
    assert.equal(small.snapshot, snapshot);
    const nextSmall = (await session.call({
      path: 'src/mcp.mjs', literal: '😀😀', limit: 1,
      offset: small.nextOffset, snapshot,
    })).payload;
    assert.deepEqual(nextSmall.matches, [expected[1]]);
    assert.equal(nextSmall.nextOffset, expected[2].start);
    const eof = (await session.call({
      path: 'src/mcp.mjs', literal: '😀😀', offset: original.length, snapshot,
    })).payload;
    assert.deepEqual(eof.matches, []);
    assert.equal(eof.nextOffset, null);

    const read = (await session.call({
      path: 'src/mcp.mjs', offset: expected[0].start, snapshot: sourceSnapshot, sha256: digest(original),
    }, 'shift_source_read')).payload;
    assert.ok(read.chunk.startsWith('😀😀'));

    for (const [argumentsValue, code, forbidden] of [
      [{ path: 'src/mcp.mjs', literal: '😀', offset: small.nextOffset, snapshot }, 'SOURCE_FIND_SNAPSHOT_MISMATCH', []],
      [{ path: 'src/mcp.mjs', literal: '😀😀', project: f.outer }, 'MCP_INPUT_INVALID', [f.outer]],
      [{ path: 'src/mcp.mjs', literal: '😀'.repeat(257) }, 'SOURCE_FIND_LITERAL_INVALID', ['😀'.repeat(257)]],
      [{ path: 'src/mcp.mjs', literal: '😀😀', snapshot: marker }, 'MCP_INPUT_INVALID', [marker]],
    ]) {
      const error = await session.call(argumentsValue);
      assert.equal(error.result.isError, true);
      assert.equal(error.payload.ok, false);
      assert.equal(error.payload.error.code, code);
      assertPrivate(error.frame, [f.root, marker, ...forbidden]);
    }
    const zero = (await session.call({ path: 'src/mcp.mjs', literal: '\0' })).payload;
    assert.deepEqual(zero.matches, []);
    assert.equal(zero.nextOffset, null);
    session.report();
    await session.close();
    assert.deepEqual(tree(f.root), before);
  });
}
