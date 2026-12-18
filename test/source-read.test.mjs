import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { readSourcePage, validateSourceReadProfile } from '../src/source-read.mjs';
import { runCLI } from '../src/cli.mjs';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const budget = 2048;

function fixture(t, options = {}) {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-source-read-'));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
  const root = path.join(outer, 'project');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  const profile = {
    schemaVersion: 1,
    projectId: 'source-reader-fixture',
    root,
    privateRoot: path.join(root, '.nomera-shift'),
    artifactRoots: ['.'],
    resolvedArtifactRoots: [{ declared: root, real: root }],
    sourceRead: { roots: ['src'], ...options },
  };
  const write = (relative, bytes) => {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
    return target;
  };
  const writeProfile = () => {
    const configuration = {
      schemaVersion: 1,
      projectId: profile.projectId,
      storage: {
        adapter: 'sqlite', file: 'coordination.sqlite',
        helperPath: path.join(outer, 'deliberately-absent-beads-helper.exe'),
        helperSha256: '0'.repeat(64),
      },
      artifactRoots: ['.'],
      acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
      policy: { allowWaitRelease: false },
      ...(profile.sourceRead === undefined ? {} : { sourceRead: profile.sourceRead }),
    };
    return write('.nomera-shift/profile.json', JSON.stringify(configuration, null, 2) + '\n');
  };
  return { outer, root, profile, write, writeProfile };
}

function expectCode(fn, code, forbidden = []) {
  assert.throws(fn, (error) => {
    assert.equal(error.code, code);
    const exposed = String(error) + JSON.stringify(error);
    for (const value of forbidden) assert.ok(!exposed.includes(value), 'A refusal must not echo source secrets.');
    return true;
  });
}

function assertPage(page, bytes) {
  assert.equal(page.ok, true);
  assert.equal(page.kind, 'source-page');
  assert.equal(page.projectId, 'source-reader-fixture');
  assert.equal(page.totalBytes, bytes.length);
  assert.equal(page.sha256, hash(bytes));
  assert.match(page.snapshot, /^[0-9a-f]{64}$/i);
  assert.equal(typeof page.chunk, 'string');
  assert.ok(Buffer.byteLength(JSON.stringify(page) + '\n') <= budget, 'Serialized page, including newline, must fit.');
}

function privateInventory(root) {
  const base = path.join(root, '.nomera-shift');
  if (!fs.existsSync(base)) return [];
  const entries = [];
  function visit(directory, prefix = '') {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name);
      const relative = prefix + name;
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) {
        entries.push(relative + '/');
        visit(file, relative + '/');
      } else {
        entries.push(relative + ':' + hash(fs.readFileSync(file)));
      }
    }
  }
  visit(base);
  return entries;
}

function noStore() {
  assert.fail('Source reading must not open the task store or resolve its helper.');
}

async function cli(f, args) {
  const result = await runCLI([...args, '--project', f.root], { env: {}, openStore: noStore });
  assert.ok(Buffer.byteLength(result.output) <= budget, 'CLI envelope must be bounded.');
  return { ...result, value: JSON.parse(result.output) };
}

test('source reading is separately opt-in and does not inherit artifact roots', (t) => {
  const f = fixture(t);
  f.write('src/ok.mjs', 'export const answer = 42;\n');
  delete f.profile.sourceRead;
  assert.doesNotThrow(() => validateSourceReadProfile(f.profile));
  expectCode(() => validateSourceReadProfile(f.profile, { required: true }), 'SOURCE_READ_NOT_CONFIGURED');
  expectCode(() => readSourcePage(f.profile, { path: 'src/ok.mjs' }), 'SOURCE_READ_NOT_CONFIGURED');
  assert.equal(fs.existsSync(f.profile.privateRoot), false);
});

test('source-read configuration rejects malformed roots, exclusions and bounds', (t) => {
  const f = fixture(t);
  const invalid = [
    null, [], {}, { roots: [] }, { roots: 'src' }, { roots: [3] },
    { roots: ['src', ...Array(32).fill('src')] },
    { roots: ['src'], deniedPaths: 'private' },
    { roots: ['src'], deniedPaths: Array(129).fill('private') },
    { roots: ['src'], deniedPaths: [null] },
    { roots: ['src'], maxFileBytes: null },
    { roots: ['src'], maxFileBytes: 0 },
    { roots: ['src'], maxFileBytes: 16777217 },
    { roots: ['src'], maxFileBytes: 1.5 },
    { roots: ['src'], maxFileBytes: '1024' },
    { roots: ['src'], allowAll: true },
  ];
  for (const sourceRead of invalid) {
    expectCode(() => validateSourceReadProfile({ ...f.profile, sourceRead }), 'SOURCE_READ_PROFILE_INVALID');
  }
  assert.doesNotThrow(() => validateSourceReadProfile(f.profile));
});

test('ordinary credential-management source remains readable without vocabulary censorship', (t) => {
  const f = fixture(t);
  const bytes = Buffer.from(
    'export function parse(args, index, input) {\r\n' +
    '  const token = args[index];\r\n' +
    '  const password = input.password;\r\n' +
    '  const secret = process.env.APPLICATION_SECRET;\r\n' +
    '  // Credential fields are code, not embedded credential values.\r\n' +
    '  return { token, password, secret };\r\n' +
    '}\r\n',
  );
  f.write('src/auth-flow.mjs', bytes);
  const page = readSourcePage(f.profile, { path: 'src/auth-flow.mjs' });
  assertPage(page, bytes);
  assert.equal(page.chunk, bytes.toString('utf8'));
  assert.equal(page.nextOffset, null);
});

test('pages reconstruct exact BOM, CRLF, Unicode and long escaped lines within 2048 bytes', (t) => {
  const f = fixture(t);
  const bytes = Buffer.from('\ufeff// Start 🌍\r\n' + ('const text = "Hello, world 🌍\\n";\t// "\\\\" \r\n').repeat(180));
  f.write('src/unicode.mjs', bytes);
  let offset = 0;
  let snapshot;
  const chunks = [];
  let pages = 0;
  do {
    const page = readSourcePage(f.profile, { path: 'src/unicode.mjs', offset, ...(snapshot ? { snapshot } : {}) });
    assertPage(page, bytes);
    assert.equal(page.offset, offset);
    if (snapshot) assert.equal(page.snapshot, snapshot);
    snapshot = page.snapshot;
    chunks.push(Buffer.from(page.chunk, 'utf8'));
    if (page.nextOffset !== null) {
      assert.equal(page.nextOffset, offset + Buffer.byteLength(page.chunk));
      assert.ok(page.nextOffset > offset, 'Continuation must advance.');
    }
    offset = page.nextOffset;
    assert.ok(++pages < 1000, 'Pagination must terminate.');
  } while (offset !== null);
  assert.ok(pages > 2);
  assert.deepEqual(Buffer.concat(chunks), bytes);
});

test('empty source and an exact EOF continuation return a complete empty page', (t) => {
  const f = fixture(t);
  f.write('src/empty.mjs', '');
  const empty = readSourcePage(f.profile, { path: 'src/empty.mjs' });
  assertPage(empty, Buffer.alloc(0));
  assert.equal(empty.chunk, '');
  assert.equal(empty.nextOffset, null);
  const bytes = Buffer.from('export const answer = 42;\n');
  f.write('src/eof.mjs', bytes);
  const first = readSourcePage(f.profile, { path: 'src/eof.mjs' });
  const eof = readSourcePage(f.profile, { path: 'src/eof.mjs', offset: bytes.length, snapshot: first.snapshot });
  assertPage(eof, bytes);
  assert.equal(eof.chunk, '');
  assert.equal(eof.nextOffset, null);
});

test('continuation requires the exact snapshot and a UTF-8 byte boundary', (t) => {
  const f = fixture(t);
  const bytes = Buffer.from('é🌍\n' + 'x'.repeat(5000));
  f.write('src/boundaries.mjs', bytes);
  const first = readSourcePage(f.profile, { path: 'src/boundaries.mjs' });
  expectCode(() => readSourcePage(f.profile, { path: 'src/boundaries.mjs', offset: 2 }), 'SOURCE_READ_SNAPSHOT_REQUIRED');
  expectCode(() => readSourcePage(f.profile, { path: 'src/boundaries.mjs', offset: 1, snapshot: first.snapshot }), 'SOURCE_READ_OFFSET_INVALID');
  for (const offset of [-1, 0.1, bytes.length + 1, Number.MAX_SAFE_INTEGER + 1]) {
    expectCode(() => readSourcePage(f.profile, { path: 'src/boundaries.mjs', offset, snapshot: first.snapshot }), 'SOURCE_READ_OFFSET_INVALID');
  }
  expectCode(() => readSourcePage(f.profile, { path: 'src/boundaries.mjs', offset: 2, snapshot: '0'.repeat(64) }), 'SOURCE_READ_SNAPSHOT_MISMATCH');
  const next = readSourcePage(f.profile, { path: 'src/boundaries.mjs', offset: 2, snapshot: first.snapshot });
  assert.ok(next.chunk.startsWith('🌍'));
});

test('changed bytes invalidate old pages even if their length remains the same', (t) => {
  const f = fixture(t);
  const target = f.write('src/changed.mjs', 'A'.repeat(5000));
  const first = readSourcePage(f.profile, { path: 'src/changed.mjs' });
  fs.writeFileSync(target, 'B'.repeat(5000));
  expectCode(() => readSourcePage(f.profile, {
    path: 'src/changed.mjs', offset: first.nextOffset, snapshot: first.snapshot,
  }), 'SOURCE_READ_SNAPSHOT_MISMATCH');
});

test('replacing a file with identical bytes invalidates its instance snapshot', (t) => {
  const f = fixture(t);
  const bytes = Buffer.from('x'.repeat(5000));
  const target = f.write('src/replaced.mjs', bytes);
  const first = readSourcePage(f.profile, { path: 'src/replaced.mjs' });
  fs.renameSync(target, target + '.retired');
  fs.writeFileSync(target, bytes);
  expectCode(() => readSourcePage(f.profile, {
    path: 'src/replaced.mjs', offset: first.nextOffset, snapshot: first.snapshot,
  }), 'SOURCE_READ_SNAPSHOT_MISMATCH');
  const current = readSourcePage(f.profile, { path: 'src/replaced.mjs' });
  assert.equal(current.sha256, first.sha256);
  assert.notEqual(current.snapshot, first.snapshot);
});

test('expected SHA verifies bytes and malformed optional inputs are typed refusals', (t) => {
  const f = fixture(t);
  const bytes = Buffer.from('export default 42;\n');
  f.write('src/hash.mjs', bytes);
  assertPage(readSourcePage(f.profile, { path: 'src/hash.mjs', sha256: hash(bytes) }), bytes);
  expectCode(() => readSourcePage(f.profile, { path: 'src/hash.mjs', sha256: '0'.repeat(64) }), 'SOURCE_READ_SHA256_MISMATCH');
  for (const options of [{ sha256: 'bad' }, { snapshot: 'bad' }, { sha256: 3 }, { snapshot: 3 }]) {
    expectCode(() => readSourcePage(f.profile, { path: 'src/hash.mjs', ...options }), 'SOURCE_READ_INPUT_INVALID');
  }
});

test('paths outside configured roots and traversal are refused', (t) => {
  const f = fixture(t);
  f.write('other/hidden.mjs', 'should never be returned');
  f.write('src/ok.mjs', 'safe');
  expectCode(() => readSourcePage(f.profile, { path: 'other/hidden.mjs' }), 'SOURCE_READ_OUTSIDE_ROOTS');
  expectCode(() => readSourcePage(f.profile, { path: 'src/../other/hidden.mjs' }), 'SOURCE_READ_PATH_INVALID');
  for (const input of ['', '../outside.mjs', 'src/ok.mjs\0']) {
    expectCode(() => readSourcePage(f.profile, { path: input }), 'SOURCE_READ_PATH_INVALID');
  }
  if (process.platform === 'win32') {
    expectCode(() => readSourcePage(f.profile, { path: 'src/ok.mjs:alternate' }), 'SOURCE_READ_PATH_INVALID');
  } else {
    const bytes = Buffer.from('literal colon filename');
    f.write('src/ok.mjs:alternate', bytes);
    assertPage(readSourcePage(f.profile, { path: 'src/ok.mjs:alternate' }), bytes);
  }
});

test('configured denial covers descendants without blocking a similarly named sibling', (t) => {
  const f = fixture(t, { deniedPaths: ['src/private'] });
  f.write('src/private/nested/value.mjs', 'protected data');
  const good = Buffer.from('export const publicValue = 1;\n');
  f.write('src/private-other/value.mjs', good);
  expectCode(() => readSourcePage(f.profile, { path: 'src/private/nested/value.mjs' }), 'SOURCE_READ_PATH_DENIED');
  assertPage(readSourcePage(f.profile, { path: 'src/private-other/value.mjs' }), good);
});

test('repository internals, project private state and credential filenames remain protected', (t) => {
  const f = fixture(t, { roots: ['.'] });
  for (const name of ['.git/config', '.nomera-shift/profile.json', '.env', '.env.production', 'src/.env.local']) {
    f.write(name, 'fixture-private-value');
    expectCode(() => readSourcePage(f.profile, { path: name }), 'SOURCE_READ_PATH_DENIED', ['fixture-private-value']);
  }
});

test('directory junctions or symlinks are refused even when their target is within the source root', (t) => {
  const f = fixture(t);
  f.write('src/real/value.mjs', 'export default true;\n');
  fs.symlinkSync(path.join(f.root, 'src/real'), path.join(f.root, 'src/link'), process.platform === 'win32' ? 'junction' : 'dir');
  expectCode(() => readSourcePage(f.profile, { path: 'src/link/value.mjs' }), 'SOURCE_READ_SYMLINK_REFUSED');
});

test('missing files and directories produce different useful refusal codes', (t) => {
  const f = fixture(t);
  expectCode(() => readSourcePage(f.profile, { path: 'src/missing.mjs' }), 'SOURCE_READ_NOT_FOUND');
  expectCode(() => readSourcePage(f.profile, { path: 'src' }), 'SOURCE_READ_NOT_FILE');
});

test('file size limit applies before any page is returned', (t) => {
  const f = fixture(t, { maxFileBytes: 64 });
  const exact = Buffer.from('x'.repeat(64));
  f.write('src/exact.mjs', exact);
  f.write('src/too-large.mjs', 'x'.repeat(65));
  assertPage(readSourcePage(f.profile, { path: 'src/exact.mjs' }), exact);
  expectCode(() => readSourcePage(f.profile, { path: 'src/too-large.mjs' }), 'SOURCE_READ_TOO_LARGE');
});

test('invalid UTF-8 and NUL binary data never get replacement-character text pages', (t) => {
  const f = fixture(t);
  f.write('src/invalid.mjs', Buffer.from([0x61, 0xc3, 0x28]));
  f.write('src/binary.mjs', Buffer.from([0x61, 0, 0x62]));
  expectCode(() => readSourcePage(f.profile, { path: 'src/invalid.mjs' }), 'SOURCE_READ_INVALID_UTF8');
  expectCode(() => readSourcePage(f.profile, { path: 'src/binary.mjs' }), 'SOURCE_READ_BINARY_REFUSED');
});

test('high-confidence synthetic private-key and provider values are refused without leaking them', (t) => {
  const f = fixture(t);
  const fakeKey = '-----BEGIN PRIVATE KEY-----\n' + 'A'.repeat(64) + '\n-----END PRIVATE KEY-----';
  const fakeProviderValue = 'ghp_' + 'A'.repeat(36);
  for (const [name, value] of [['key.mjs', fakeKey], ['provider.mjs', fakeProviderValue]]) {
    f.write('src/' + name, '// harmless prefix\n' + 'x'.repeat(5000) + '\n' + value);
    expectCode(() => readSourcePage(f.profile, { path: 'src/' + name }), 'SOURCE_READ_CREDENTIAL_CONTENT', [value]);
  }
});

test('a provider-prefix description or unmatched PEM header in source is not a real value', (t) => {
  const f = fixture(t);
  const bytes = Buffer.from('// Token prefixes include ghp_; a field can be named token.\n' +
    'const header = "-----BEGIN PRIVATE KEY-----";\n' +
    'const pattern = /password|secret|credential/;\n');
  f.write('src/detector.mjs', bytes);
  const page = readSourcePage(f.profile, { path: 'src/detector.mjs' });
  assertPage(page, bytes);
  assert.equal(page.chunk, bytes.toString('utf8'));
});

test('CLI/API pages agree with an absent Beads helper and no task or details writes', async (t) => {
  const f = fixture(t);
  const bytes = Buffer.from('\ufeff// Hello, world 🌍\r\n' + 'const token = args[index];\r\n'.repeat(150));
  f.write('src/source.mjs', bytes);
  f.writeProfile();
  const before = privateInventory(f.root);
  const expected = readSourcePage(f.profile, { path: 'src/source.mjs' });
  const first = await cli(f, ['source', 'read', 'src/source.mjs']);
  assert.equal(first.exitCode, 0);
  assert.deepEqual(first.value, expected);
  const nextOptions = { path: 'src/source.mjs', offset: expected.nextOffset, snapshot: expected.snapshot, sha256: expected.sha256 };
  const second = await cli(f, ['source', 'read', 'src/source.mjs', '--offset', String(expected.nextOffset), '--snapshot', expected.snapshot, '--sha256', expected.sha256]);
  assert.equal(second.exitCode, 0);
  assert.deepEqual(second.value, readSourcePage(f.profile, nextOptions));
  assert.deepEqual(privateInventory(f.root), before);
  assert.equal(fs.existsSync(path.join(f.profile.privateRoot, 'coordination.sqlite')), false);
  assert.equal(fs.existsSync(path.join(f.profile.privateRoot, 'details')), false);
});

test('CLI refusal retains a useful code and creates no fallback detail files', async (t) => {
  const f = fixture(t);
  delete f.profile.sourceRead;
  f.write('src/ok.mjs', 'safe');
  f.writeProfile();
  const before = privateInventory(f.root);
  const result = await cli(f, ['source', 'read', 'src/ok.mjs']);
  assert.equal(result.exitCode, 1);
  assert.equal(result.value.ok, false);
  assert.equal(result.value.error.code, 'SOURCE_READ_NOT_CONFIGURED');
  assert.deepEqual(privateInventory(f.root), before);
});

test('CLI rejects unrelated flags, malformed offsets, duplicate options and extra positions', async (t) => {
  const f = fixture(t);
  f.write('src/ok.mjs', 'safe');
  f.writeProfile();
  const before = privateInventory(f.root);
  const cases = [
    ['source', 'read'],
    ['source', 'read', 'src/ok.mjs', 'extra'],
    ['source', 'read', 'src/ok.mjs', '--force'],
    ['source', 'read', 'src/ok.mjs', '--request-id', 'not-an-authorization'],
    ['source', 'read', 'src/ok.mjs', '--revision', '1'],
    ['source', 'read', 'src/ok.mjs', '--offset', '-1'],
    ['source', 'read', 'src/ok.mjs', '--offset', '1.5'],
    ['source', 'read', 'src/ok.mjs', '--offset', 'NaN'],
    ['source', 'read', 'src/ok.mjs', '--offset', '0', '--offset', '0'],
    ['source', 'read', 'src/ok.mjs', '--snapshot', 'bad'],
  ];
  for (const args of cases) {
    const result = await cli(f, args);
    assert.equal(result.exitCode, 1, args.join(' '));
    assert.equal(result.value.ok, false, args.join(' '));
    assert.equal(typeof result.value.error.code, 'string');
    assert.notEqual(result.value.error.code, 'INTERNAL_ERROR');
  }
  assert.deepEqual(privateInventory(f.root), before);
});

test('CLI reports source-read availability in bounded standalone help', async () => {
  const result = await runCLI(['--help'], { env: {}, openStore: noStore });
  assert.equal(result.exitCode, 0);
  assert.ok(Buffer.byteLength(result.output) <= budget);
  const help = JSON.parse(result.output);
  assert.equal(help.ok, true);
  assert.match(result.output, /source read/);
});

test('CLI source reading is independent of a stale unrelated artifact root', async (t) => {
  const f = fixture(t);
  const bytes = Buffer.from('export const readable = true;\n');
  f.write('src/independent.mjs', bytes);
  const profileFile = f.writeProfile();
  const configuration = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
  configuration.artifactRoots = ['absent-artifact-only-directory'];
  fs.writeFileSync(profileFile, JSON.stringify(configuration, null, 2) + '\n');
  const before = privateInventory(f.root);
  const result = await cli(f, ['source', 'read', 'src/independent.mjs']);
  assert.equal(result.exitCode, 0);
  assertPage(result.value, bytes);
  assert.equal(result.value.chunk, bytes.toString('utf8'));
  assert.equal(fs.existsSync(path.join(f.root, 'absent-artifact-only-directory')), false);
  assert.deepEqual(privateInventory(f.root), before);
});

test('credential-named source directories are readable while sensitive leaf names and explicit exclusions stay denied', (t) => {
  const f = fixture(t);
  const bytes = Buffer.from(
    'export function sessionCredentials(input) {\n' +
    '  const token = input.token;\n' +
    '  const password = input.password;\n' +
    '  return { token, password };\n' +
    '}\n',
  );
  f.write('src/credentials/session.mjs', bytes);
  f.write('src/credentials.json', '{"description":"synthetic fixture only"}\n');
  f.write('src/.env', 'FIXTURE_VALUE=synthetic-only\n');
  const permitted = readSourcePage(f.profile, { path: 'src/credentials/session.mjs' });
  assertPage(permitted, bytes);
  assert.equal(permitted.chunk, bytes.toString('utf8'));
  expectCode(() => readSourcePage(f.profile, { path: 'src/credentials.json' }), 'SOURCE_READ_PATH_DENIED');
  expectCode(() => readSourcePage(f.profile, { path: 'src/.env' }), 'SOURCE_READ_PATH_DENIED');
  const deniedProfile = {
    ...f.profile,
    sourceRead: { ...f.profile.sourceRead, deniedPaths: ['src/credentials'] },
  };
  expectCode(() => readSourcePage(deniedProfile, { path: 'src/credentials/session.mjs' }), 'SOURCE_READ_PATH_DENIED');
});
