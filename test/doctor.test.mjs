import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { inspectProject } from '../src/doctor.mjs';
import { runCLI } from '../src/cli.mjs';

const hash = (value) => createHash('sha256').update(value).digest('hex');
const owner = '11111111-2222-4333-8444-555555555555';
const privateMarker = 'PRIVATE_PROFILE_VALUE_MUST_NOT_ESCAPE';

function fixture(t) {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-doctor-'));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
  const root = path.join(outer, 'project');
  fs.mkdirSync(path.join(root, '.nomera-shift'), { recursive: true });
  fs.mkdirSync(path.join(root, 'src'));
  const dbPath = path.join(root, '.nomera-shift', 'coordination.sqlite');
  const profile = {
    schemaVersion: 1, projectId: 'doctor-fixture', root,
    privateRoot: path.join(root, '.nomera-shift'),
    storage: { adapter: 'sqlite', file: 'coordination.sqlite' },
    artifactRoots: ['absent-unrelated-artifacts'],
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [owner] },
    policy: { allowWaitRelease: false },
    sourceRead: { roots: ['src'] },
    privateExtension: { token: privateMarker, privateOwner: owner },
  };
  const write = (name, bytes) => {
    const target = path.join(root, name);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, bytes);
    return target;
  };
  const persist = () => {
    const { root: _root, privateRoot: _privateRoot, ...configuration } = profile;
    return write('.nomera-shift/profile.json', JSON.stringify(configuration, null, 2) + '\n');
  };
  const setOutbox = (directory = 'outbox', create = true) => {
    profile.outbox = { adapter: 'files', directory, recipient: 'private-recipient', ownerSessionIds: [owner] };
    if (create) fs.mkdirSync(path.resolve(root, directory), { recursive: true });
  };
  return { outer, root, profile, dbPath, write, persist, setOutbox };
}

function keys(value, allowed) {
  for (const key of Object.keys(value)) assert.ok(allowed.includes(key), 'Unexpected output field: ' + key);
}

function safeReport(report, f) {
  assert.equal(report.ok, true);
  assert.equal(report.kind, 'project-diagnostics');
  assert.equal(report.projectId, 'doctor-fixture');
  assert.equal(report.readOnly, true);
  assert.equal(typeof report.version, 'string');
  keys(report, ['ok', 'kind', 'version', 'projectId', 'readOnly', 'task', 'sourceRead', 'outbox']);
  keys(report.task, ['adapter', 'engine', 'state', 'database', 'storeOpened', 'operationTested']);
  keys(report.task.database, ['state', 'code']);
  assert.equal(report.task.adapter, 'sqlite');
  assert.equal(report.task.engine, 'node:sqlite');
  assert.equal(report.task.state, report.task.database.state);
  assert.equal(report.task.storeOpened, false);
  assert.equal(report.task.operationTested, false);
  assert.ok(['configured', 'unverified', 'unavailable'].includes(report.task.database.state));
  keys(report.sourceRead, ['configured', 'state', 'code', 'roots', 'maxFileBytes', 'deniedPathCount', 'issues', 'omittedCount', 'operationTested']);
  if (report.sourceRead.roots) {
    keys(report.sourceRead.roots, ['configured', 'present', 'missing', 'refused']);
    const counts = report.sourceRead.roots;
    assert.equal(counts.configured, counts.present + counts.missing + counts.refused);
    assert.ok(report.sourceRead.issues.length <= 4);
    for (const issue of report.sourceRead.issues) {
      keys(issue, ['rootIndex', 'code']);
      assert.ok(Number.isInteger(issue.rootIndex));
      assert.ok(issue.rootIndex >= 0 && issue.rootIndex < counts.configured);
      assert.equal(typeof issue.code, 'string');
    }
    assert.equal(report.sourceRead.operationTested, false);
  }
  keys(report.outbox, ['configured', 'state', 'code', 'directory', 'operationTested']);
  if (report.outbox.directory) {
    keys(report.outbox.directory, ['state', 'code']);
    assert.equal(report.outbox.operationTested, false);
  }
  const serialized = JSON.stringify(report) + '\n';
  assert.ok(Buffer.byteLength(serialized) <= 2048);
  for (const forbidden of [f.outer, f.root, f.dbPath, owner, privateMarker, 'private-recipient']) {
    assert.ok(!serialized.includes(forbidden), 'Private paths/profile fields must not be emitted.');
  }
  assert.equal(Object.hasOwn(report, 'ready'), false);
  return report;
}

function contents(root) {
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

function noStore() { assert.fail('doctor must not open the task store'); }

async function cli(f, args = ['doctor']) {
  const result = await runCLI([...args, '--project', f.root], { env: {}, openStore: noStore });
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  return { ...result, value: JSON.parse(result.output) };
}

test('doctor reports SQLite configuration and distinguishes absent optional capabilities', (t) => {
  const f = fixture(t);
  delete f.profile.sourceRead;
  const before = contents(f.outer);
  const result = safeReport(inspectProject(f.profile), f);
  assert.deepEqual(result.task.database, { state: 'configured', code: 'SQLITE_NOT_CREATED' });
  assert.deepEqual(result.sourceRead, { configured: false, state: 'not-configured' });
  assert.deepEqual(result.outbox, { configured: false, state: 'not-configured' });
  assert.deepEqual(contents(f.outer), before);
});

test('missing SQLite storage does not hide an available source root or create a database', (t) => {
  const f = fixture(t);
  const before = contents(f.outer);
  const result = safeReport(inspectProject(f.profile), f);
  assert.deepEqual(result.task.database, { state: 'configured', code: 'SQLITE_NOT_CREATED' });
  assert.equal(result.sourceRead.state, 'configured');
  assert.deepEqual(result.sourceRead.roots, { configured: 1, present: 1, missing: 0, refused: 0 });
  assert.deepEqual(contents(f.outer), before);
  for (const suffix of ['', '-wal', '-shm']) assert.equal(fs.existsSync(f.dbPath + suffix), false);
});

test('doctor refuses retired storage adapters before filesystem inspection', t => {
  const f = fixture(t), original = fs.lstatSync;
  let inspections = 0;
  try {
    fs.lstatSync = () => { inspections++; throw new Error(privateMarker); };
    for (const adapter of ['beads', 'dolt', 'unsupported']) {
      assert.throws(() => inspectProject({ ...f.profile, storage: { adapter, file: 'coordination.sqlite' } }),
        { code: 'DOCTOR_PROFILE_INVALID' });
    }
  } finally { fs.lstatSync = original; }
  assert.equal(inspections, 0);
});

test('SQLite beneath a junction or symlink is unavailable without opening it', (t) => {
  const f = fixture(t);
  const actual = path.join(f.outer, 'sqlite-real');
  const link = path.join(f.profile.privateRoot, 'sqlite-link');
  fs.mkdirSync(actual);
  fs.writeFileSync(path.join(actual, 'coordination.sqlite'), 'Database bytes must not be opened.\n');
  fs.symlinkSync(actual, link, process.platform === 'win32' ? 'junction' : 'dir');
  f.profile.storage.file = 'sqlite-link/coordination.sqlite';
  const result = safeReport(inspectProject(f.profile), f);
  assert.deepEqual(result.task.database, { state: 'unavailable', code: 'SQLITE_SYMLINK_REFUSED' });
});

test('source metadata distinguishes present, missing, non-directory and linked roots', (t) => {
  const f = fixture(t);
  f.write('not-a-directory', 'ordinary fixture');
  fs.symlinkSync(path.join(f.root, 'src'), path.join(f.root, 'linked-root'), process.platform === 'win32' ? 'junction' : 'dir');
  f.profile.sourceRead.roots = ['src', 'missing-root', 'not-a-directory', 'linked-root'];
  const result = safeReport(inspectProject(f.profile), f);
  assert.deepEqual(result.sourceRead.roots, { configured: 4, present: 1, missing: 1, refused: 2 });
  assert.deepEqual(result.sourceRead.issues, [
    { rootIndex: 1, code: 'DIRECTORY_MISSING' },
    { rootIndex: 2, code: 'DIRECTORY_NOT_DIRECTORY' },
    { rootIndex: 3, code: 'DIRECTORY_SYMLINK_REFUSED' },
  ]);
  assert.equal(result.sourceRead.omittedCount, 0);
});

test('source credentials directory is valid while private and explicitly excluded roots stay refused', (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.root, 'src/credentials'));
  fs.mkdirSync(path.join(f.root, 'src/excluded'));
  f.profile.sourceRead = { roots: ['src/credentials', '.nomera-shift', 'src/excluded'], deniedPaths: ['src/excluded'] };
  const result = safeReport(inspectProject(f.profile), f);
  assert.deepEqual(result.sourceRead.roots, { configured: 3, present: 1, missing: 0, refused: 2 });
  assert.deepEqual(result.sourceRead.issues, [
    { rootIndex: 1, code: 'SOURCE_ROOT_PRIVATE' },
    { rootIndex: 2, code: 'SOURCE_ROOT_EXCLUDED' },
  ]);
  assert.equal(result.sourceRead.deniedPathCount, 1);
});

test('32 long root names stay bounded through numeric indices and counted omitted issues', (t) => {
  const f = fixture(t);
  const roots = Array.from({ length: 32 }, (_, i) => 'sensitive-root-' + i + '-' + 'Confidential'.repeat(8));
  f.profile.sourceRead.roots = roots;
  const result = safeReport(inspectProject(f.profile), f);
  assert.equal(result.sourceRead.roots.configured, 32);
  assert.equal(result.sourceRead.roots.present, 0);
  assert.equal(result.sourceRead.roots.missing, 32);
  assert.equal(result.sourceRead.issues.length, 4);
  assert.equal(result.sourceRead.omittedCount, 28);
  assert.deepEqual(result.sourceRead.issues.map(x => x.rootIndex), [0, 1, 2, 3]);
  for (const root of roots) assert.ok(!JSON.stringify(result).includes(root));
});

test('OUTBOX diagnosis reports only directory metadata and keeps recipients and owners private', (t) => {
  const f = fixture(t);
  f.setOutbox();
  f.write('outbox/message.json', JSON.stringify({ token: privateMarker, owner }));
  const result = safeReport(inspectProject(f.profile), f);
  assert.deepEqual(result.outbox, { configured: true, state: 'configured', directory: { state: 'present' }, operationTested: false });
  f.profile.outbox.directory = 'missing-outbox';
  const absent = safeReport(inspectProject(f.profile), f);
  assert.deepEqual(absent.outbox.directory, { state: 'missing', code: 'DIRECTORY_MISSING' });
  assert.equal(fs.existsSync(path.join(f.root, 'missing-outbox')), false);
});

test('OUTBOX file or directory junction is refused without scanning the target', (t) => {
  const f = fixture(t);
  f.setOutbox();
  f.write('file-outbox', 'not a directory');
  f.profile.outbox.directory = 'file-outbox';
  assert.deepEqual(safeReport(inspectProject(f.profile), f).outbox.directory, { state: 'refused', code: 'DIRECTORY_NOT_DIRECTORY' });
  fs.symlinkSync(path.join(f.root, 'outbox'), path.join(f.root, 'linked-outbox'), process.platform === 'win32' ? 'junction' : 'dir');
  f.profile.outbox.directory = 'linked-outbox';
  assert.deepEqual(safeReport(inspectProject(f.profile), f).outbox.directory, { state: 'refused', code: 'DIRECTORY_SYMLINK_REFUSED' });
});

test('malformed source-read configuration becomes one safe unavailable row without hiding OUTBOX', (t) => {
  const f = fixture(t);
  f.setOutbox();
  f.profile.sourceRead = { roots: privateMarker };
  const result = safeReport(inspectProject(f.profile), f);
  assert.deepEqual(result.sourceRead, { configured: true, state: 'unavailable', code: 'SOURCE_READ_PROFILE_INVALID', operationTested: false });
  assert.equal(result.task.database.state, 'configured');
  assert.equal(result.outbox.directory.state, 'present');
});

test('malformed OUTBOX configuration becomes one safe unavailable row without hiding source-read', (t) => {
  const f = fixture(t);
  f.profile.outbox = { adapter: 'files', directory: privateMarker, recipient: privateMarker, ownerSessionIds: privateMarker };
  const result = safeReport(inspectProject(f.profile), f);
  assert.deepEqual(result.outbox, { configured: true, state: 'unavailable', code: 'OUTBOX_PROFILE_INVALID', operationTested: false });
  assert.equal(result.task.database.state, 'configured');
  assert.equal(result.sourceRead.roots.present, 1);
});

test('doctor never opens source/OUTBOX/database bodies, enumerates their files or spawns a process', (t) => {
  const f = fixture(t);
  f.setOutbox();
  f.write('src/opaque-content.bin', Buffer.from([0, 0xff, 0x80]));
  f.write('outbox/private-note.json', JSON.stringify({ token: privateMarker }));
  const readRoots = [path.join(f.root, 'src'), path.join(f.root, 'outbox'),
    ...['', '-wal', '-shm'].map(suffix => f.dbPath + suffix)];
  let bodyAttempts = 0;
  let spawnAttempts = 0;
  const restore = [];
  for (const key of ['readFileSync', 'openSync', 'readdirSync', 'createReadStream']) {
    const original = fs[key];
    restore.push(() => { fs[key] = original; });
    fs[key] = function (...args) {
      if (typeof args[0] === 'string') {
        const requested = path.resolve(args[0]);
        if (readRoots.some(root => requested === root || requested.startsWith(root + path.sep))) {
          bodyAttempts++;
          throw new Error('Forbidden body or directory enumeration: ' + privateMarker);
        }
      }
      return original.apply(fs, args);
    };
  }
  for (const key of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    const original = childProcess[key];
    restore.push(() => { childProcess[key] = original; });
    childProcess[key] = () => { spawnAttempts++; throw new Error('Forbidden process launch'); };
  }
  syncBuiltinESMExports();
  let result;
  try { result = inspectProject(f.profile); }
  finally { for (const undo of restore.reverse()) undo(); syncBuiltinESMExports(); }
  safeReport(result, f);
  assert.equal(result.task.database.state, 'configured');
  assert.equal(result.sourceRead.roots.present, 1);
  assert.equal(result.outbox.directory.state, 'present');
  assert.equal(bodyAttempts, 0);
  assert.equal(spawnAttempts, 0);
});

test('filesystem exception text is reduced to a safe code without private paths or messages', (t) => {
  const f = fixture(t);
  const source = path.join(f.root, 'src');
  const original = fs.lstatSync;
  fs.lstatSync = function (...args) {
    if (typeof args[0] === 'string' && path.resolve(args[0]) === source) {
      const failure = new Error('Denied sensitive path ' + source + ' ' + privateMarker);
      failure.code = 'EACCES';
      throw failure;
    }
    return original.apply(fs, args);
  };
  syncBuiltinESMExports();
  let result;
  try { result = inspectProject(f.profile); }
  finally { fs.lstatSync = original; syncBuiltinESMExports(); }
  safeReport(result, f);
  assert.deepEqual(result.sourceRead.roots, { configured: 1, present: 0, missing: 0, refused: 1 });
  assert.deepEqual(result.sourceRead.issues, [{ rootIndex: 0, code: 'DIRECTORY_ACCESS_DENIED' }]);
});

test('CLI/API agree despite missing SQLite storage and unrelated artifact root with no store or details writes', async (t) => {
  const f = fixture(t);
  f.setOutbox();
  f.persist();
  const before = contents(f.outer);
  const expected = inspectProject(f.profile);
  const result = await cli(f);
  assert.equal(result.exitCode, 0, result.output);
  assert.deepEqual(result.value, expected);
  safeReport(result.value, f);
  assert.deepEqual(contents(f.outer), before);
  for (const name of ['coordination.sqlite', 'coordination.sqlite-wal', 'coordination.sqlite-shm', 'details']) assert.equal(fs.existsSync(path.join(f.profile.privateRoot, name)), false);
  assert.equal(fs.existsSync(path.join(f.root, 'absent-unrelated-artifacts')), false);
});

test('CLI reports malformed optional capabilities independently while base profile validation stays active', async (t) => {
  const f = fixture(t);
  f.setOutbox();
  f.profile.sourceRead = { roots: privateMarker };
  f.persist();
  const before = contents(f.outer);
  const result = await cli(f);
  assert.equal(result.exitCode, 0, result.output);
  safeReport(result.value, f);
  assert.equal(result.value.sourceRead.code, 'SOURCE_READ_PROFILE_INVALID');
  assert.equal(result.value.outbox.directory.state, 'present');
  assert.deepEqual(contents(f.outer), before);

  f.profile.schemaVersion = 2;
  f.persist();
  const invalid = await cli(f);
  assert.equal(invalid.exitCode, 1);
  assert.equal(invalid.value.ok, false);
  assert.equal(invalid.value.error.code, 'PROFILE_VERSION_UNSUPPORTED');
});

test('CLI doctor rejects mutation flags, extra positionals and malformed optional attribution', async (t) => {
  const f = fixture(t);
  f.persist();
  const before = contents(f.outer);
  const cases = [
    ['doctor', 'extra'],
    ['doctor', '--request-id', 'not-a-mutation'],
    ['doctor', '--revision', '1'],
    ['doctor', '--assignment', 'never-claimed'],
    ['doctor', '--offset', '0'],
    ['doctor', '--agent-id', 'not-a-uuid'],
    ['doctor', '--project', f.root],
  ];
  for (const args of cases) {
    const result = await cli(f, args);
    assert.equal(result.exitCode, 1, args.join(' '));
    assert.equal(result.value.ok, false);
    assert.equal(typeof result.value.error.code, 'string');
    assert.notEqual(result.value.error.code, 'INTERNAL_ERROR');
  }
  const attributed = await cli(f, ['doctor', '--agent-id', owner, '--agent', 'Fixture inspector']);
  assert.equal(attributed.exitCode, 0, attributed.output);
  safeReport(attributed.value, f);
  assert.deepEqual(contents(f.outer), before);
});

test('doctor is discoverable in bounded standalone CLI help', async () => {
  const result = await runCLI(['--help'], { env: {}, openStore: noStore });
  assert.equal(result.exitCode, 0, result.output);
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  assert.match(result.output, /doctor/);
});

test('doctor API rejects non-string project IDs without coercion or private-value disclosure', (t) => {
  const f = fixture(t);
  let coerced = 0;
  const hostileId = { toString() { coerced++; throw new Error(privateMarker); } };
  for (const projectId of [null, 0, ['doctor-fixture'], new String('doctor-fixture'), hostileId]) {
    assert.throws(() => inspectProject({ ...f.profile, projectId }), (error) => {
      assert.equal(error.code, 'DOCTOR_PROFILE_INVALID');
      assert.ok(!(String(error) + JSON.stringify(error)).includes(privateMarker));
      return true;
    });
  }
  assert.equal(coerced, 0);
});

test('doctor requires an explicit project before ambiguous ancestor discovery can reveal private paths', async (t) => {
  const f = fixture(t);
  const parentProfile = f.persist();
  const nested = path.join(f.root, 'nested-private-project');
  fs.mkdirSync(path.join(nested, '.nomera-shift'), { recursive: true });
  const configuration = JSON.parse(fs.readFileSync(parentProfile, 'utf8'));
  configuration.projectId = 'nested-doctor-fixture';
  fs.writeFileSync(path.join(nested, '.nomera-shift/profile.json'), JSON.stringify(configuration) + '\n');
  const before = contents(f.outer);
  const result = await runCLI(['doctor'], { cwd: nested, env: {}, openStore: noStore });
  assert.equal(result.exitCode, 1);
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  const value = JSON.parse(result.output);
  assert.equal(value.ok, false);
  assert.equal(value.error.code, 'ARGUMENT_MISSING');
  for (const forbidden of [f.outer, f.root, nested, f.dbPath, owner, privateMarker]) {
    assert.ok(!result.output.includes(forbidden));
  }
  assert.deepEqual(contents(f.outer), before);
  for (const root of [f.root, nested]) {
    assert.equal(fs.existsSync(path.join(root, '.nomera-shift/details')), false);
  }
});

test('doctor excludes same-object source directory case aliases in both spelling directions', (t) => {
  const f = fixture(t);
  const canonical = path.join(f.root, 'src', 'Mixed');
  const alias = path.join(f.root, 'src', 'mixed');
  fs.mkdirSync(canonical);
  fs.mkdirSync(path.join(f.root, 'src', 'allowed'));
  const actual = fs.lstatSync(canonical, { bigint: true });
  let aliased;
  try { aliased = fs.lstatSync(alias, { bigint: true }); }
  catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      t.skip('Same-object directory case aliases are unavailable on this filesystem.');
      return;
    }
    throw error;
  }
  if (!actual.isDirectory() || !aliased.isDirectory() || actual.isSymbolicLink() ||
      aliased.isSymbolicLink() || actual.ino === 0n || actual.dev !== aliased.dev || actual.ino !== aliased.ino) {
    t.skip('The directory spellings do not expose the same ordinary filesystem identity.');
    return;
  }
  const nativeCanonical = fs.realpathSync.native(canonical);
  const nativeAlias = fs.realpathSync.native(alias);
  const nativeRoot = fs.realpathSync.native(f.root);
  const relativeNative = value => path.relative(nativeRoot, value).split(path.sep).join('/');
  const nativeCanonicalReference = relativeNative(nativeCanonical);
  const nativeAliasReference = relativeNative(nativeAlias);
  for (const reference of [nativeCanonicalReference, nativeAliasReference]) {
    assert.ok(reference.length > 0 && !path.isAbsolute(reference) && !reference.split(/[\\/]/u).includes('..'),
      'native alias prerequisite must remain relative to its owned fixture');
  }
  const nativeSamePath = nativeCanonical === nativeAlias;
  t.diagnostic(JSON.stringify({
    kind: 'doctor-real-directory-case-alias', platform: process.platform,
    canonical: 'src/Mixed', alias: 'src/mixed',
    dev: String(actual.dev), ino: String(actual.ino), sameObject: true,
    nativeCanonical: nativeCanonicalReference, nativeAlias: nativeAliasReference, nativeSamePath,
  }));
  if (!nativeSamePath) {
    t.skip('Native resolution does not identify a common spelling for the directory aliases.');
    return;
  }

  const variants = [
    { direction: 'canonical-root-alias-deny', root: 'src/Mixed', deny: 'src/mixed' },
    { direction: 'alias-root-canonical-deny', root: 'src/mixed', deny: 'src/Mixed' },
  ];
  const before = contents(f.outer);
  assert.equal(fs.existsSync(path.join(f.root, 'src', 'future')), false);
  // Collect both real reports before asserting the corrected policy result.
  // A pre-fix baseline therefore records both spelling-direction observations.
  const reports = variants.map(variant => inspectProject({
    ...f.profile,
    sourceRead: {
      roots: [variant.root, 'src/allowed', 'src/future'],
      deniedPaths: [variant.deny, 'src/future'],
    },
  }, { env: {} }));
  for (const report of reports) safeReport(report, f);
  t.diagnostic(JSON.stringify({
    kind: 'doctor-source-root-alias-observations', platform: process.platform,
    reports: reports.map((report, index) => ({
      direction: variants[index].direction, sourceRead: report.sourceRead,
    })),
  }));
  assert.deepEqual(contents(f.outer), before, 'doctor must not modify the source fixture');
  assert.equal(fs.existsSync(path.join(f.root, 'src', 'future')), false);

  const expected = {
    configured: true, state: 'configured',
    roots: { configured: 3, present: 1, missing: 0, refused: 2 },
    maxFileBytes: 1048576, deniedPathCount: 2,
    issues: [
      { rootIndex: 0, code: 'SOURCE_ROOT_EXCLUDED' },
      { rootIndex: 2, code: 'SOURCE_ROOT_EXCLUDED' },
    ],
    omittedCount: 0, operationTested: false,
  };
  assert.deepEqual(reports.map(report => report.sourceRead), [expected, expected],
    'both aliases must be excluded while the permitted sibling remains present and the missing lexical exclusion remains refused');
});

test('doctor preserves a distinct existing source directory when only its case sibling is excluded', (t) => {
  const f = fixture(t);
  const upperPath = path.join(f.root, 'src', 'Mixed');
  const lowerPath = path.join(f.root, 'src', 'mixed');
  fs.mkdirSync(upperPath);
  try {
    // Default exclusive mkdir must not silently reuse the upper directory on
    // a case-insensitive volume. Interpret EEXIST only after checking identity.
    fs.mkdirSync(lowerPath);
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const upper = fs.lstatSync(upperPath, { bigint: true });
    const lower = fs.lstatSync(lowerPath, { bigint: true });
    if (upper.isDirectory() && lower.isDirectory() && !upper.isSymbolicLink() &&
        !lower.isSymbolicLink() && upper.ino !== 0n && upper.dev === lower.dev && upper.ino === lower.ino) {
      t.skip('Case-distinct directory prerequisite unavailable: both spellings identify the same directory.');
      return;
    }
    throw error;
  }
  const upper = fs.lstatSync(upperPath, { bigint: true });
  const lower = fs.lstatSync(lowerPath, { bigint: true });
  assert.equal(upper.isDirectory() && lower.isDirectory() && !upper.isSymbolicLink() && !lower.isSymbolicLink(), true);
  if (upper.ino === 0n || lower.ino === 0n) {
    t.skip('The filesystem does not expose usable identity for the case-distinct directories.');
    return;
  }
  assert.notEqual(String(upper.dev) + ':' + String(upper.ino), String(lower.dev) + ':' + String(lower.ino),
    'exclusive case-distinct fixtures must identify different directories');
  t.diagnostic(JSON.stringify({
    kind: 'doctor-real-case-distinct-directories', platform: process.platform,
    upper: { name: 'Mixed', dev: String(upper.dev), ino: String(upper.ino) },
    lower: { name: 'mixed', dev: String(lower.dev), ino: String(lower.ino) },
  }));

  fs.mkdirSync(path.join(f.root, 'src', 'allowed'));
  f.profile.sourceRead = {
    roots: ['src/Mixed', 'src/mixed', 'src/allowed'],
    deniedPaths: ['src/mixed'],
  };
  const before = contents(f.outer);
  const report = safeReport(inspectProject(f.profile), f);
  assert.deepEqual(contents(f.outer), before, 'doctor must not modify the source fixture');
  assert.deepEqual(report.sourceRead, {
    configured: true, state: 'configured',
    roots: { configured: 3, present: 2, missing: 0, refused: 1 },
    maxFileBytes: 1048576, deniedPathCount: 1,
    issues: [{ rootIndex: 1, code: 'SOURCE_ROOT_EXCLUDED' }],
    omittedCount: 0, operationTested: false,
  });
});

test('SQLite diagnostics report configuration without creating a database or sidecars', t => {
  const f = fixture(t);
  f.profile.storage = { adapter: 'sqlite', file: 'tasks.sqlite' };
  const before = contents(f.outer);
  const result = inspectProject(f.profile);
  assert.deepEqual(result.task, {
    adapter: 'sqlite', engine: 'node:sqlite', state: 'configured',
    database: { state: 'configured', code: 'SQLITE_NOT_CREATED' },
    storeOpened: false, operationTested: false,
  });
  assert.equal(result.sourceRead.roots.present, 1);
  assert.deepEqual(contents(f.outer), before);
  for (const suffix of ['', '-wal', '-shm']) {
    assert.equal(fs.existsSync(path.join(f.profile.privateRoot, 'tasks.sqlite' + suffix)), false);
  }
  assert(!JSON.stringify(result).includes(f.root));
});

test('existing SQLite bytes remain unverified and are never opened by diagnostics', t => {
  const f = fixture(t);
  f.profile.storage = { adapter: 'sqlite', file: 'tasks.sqlite' };
  const file = f.write('.nomera-shift/tasks.sqlite', 'Not an executed SQLite check');
  const before = contents(f.outer);
  const originalRead = fs.readFileSync;
  const originalOpen = fs.openSync;
  let bodyReads = 0;
  const forbid = original => function (...args) {
    if (typeof args[0] === 'string' && path.resolve(args[0]).startsWith(file)) {
      bodyReads++;
      throw Error('Doctor must not open SQLite or its sidecars');
    }
    return original.apply(fs, args);
  };
  let result;
  try {
    fs.readFileSync = forbid(originalRead);
    fs.openSync = forbid(originalOpen);
    syncBuiltinESMExports();
    result = inspectProject(f.profile);
  } finally {
    fs.readFileSync = originalRead;
    fs.openSync = originalOpen;
    syncBuiltinESMExports();
  }
  assert.equal(bodyReads, 0);
  assert.deepEqual(result.task.database, { state: 'unverified', code: 'SQLITE_NOT_OPENED' });
  assert.equal(result.task.state, 'unverified');
  assert.equal(result.task.storeOpened, false);
  assert.deepEqual(contents(f.outer), before);
});

test('SQLite invalid path and file types stay unavailable without hiding source capability', t => {
  const f = fixture(t);
  const outside = path.join(f.outer, 'outside.sqlite');
  for (const file of ['', '../outside.sqlite', outside, null]) {
    const result = inspectProject({ ...f.profile, storage: { adapter: 'sqlite', file } });
    assert.deepEqual(result.task.database, { state: 'unavailable', code: 'SQLITE_PATH_INVALID' });
    assert.equal(result.sourceRead.roots.present, 1);
  }
  fs.mkdirSync(path.join(f.profile.privateRoot, 'tasks.sqlite'));
  const result = inspectProject({ ...f.profile, storage: { adapter: 'sqlite', file: 'tasks.sqlite' } });
  assert.deepEqual(result.task.database, { state: 'unavailable', code: 'SQLITE_NOT_FILE' });
  assert.equal(fs.existsSync(outside), false);
});

test('one exhausted operation context prevents all diagnostic filesystem work', t => {
  const f = fixture(t);
  const original = fs.lstatSync;
  let visits = 0;
  try {
    fs.lstatSync = (...args) => { visits++; return original.apply(fs, args); };
    assert.throws(() => inspectProject(f.profile, {
      operationContext: { remainingMs: () => 0 },
    }), { code: 'RUN_DEADLINE_EXCEEDED' });
  } finally { fs.lstatSync = original; }
  assert.equal(visits, 0);
});

test('expiry after a synchronous metadata phase stops subsequent I/O instead of becoming unavailable', t => {
  const f = fixture(t);
  const original = fs.lstatSync;
  let remaining = 1000;
  let visits = 0;
  const operationContext = { remainingMs: () => remaining };
  try {
    fs.lstatSync = function (...args) {
      visits++;
      const result = original.apply(fs, args);
      remaining = 0;
      return result;
    };
    assert.throws(() => inspectProject(f.profile, { operationContext }), { code: 'RUN_DEADLINE_EXCEEDED' });
  } finally { fs.lstatSync = original; }
  assert.equal(visits, 1, 'the observed expired phase must not be followed by another metadata call');
});

test('one context also bounds native denied-path resolution and retains control errors', t => {
  const f = fixture(t);
  const first = f.write('first.txt', 'first');
  f.write('second.txt', 'second');
  f.profile.sourceRead.deniedPaths = ['first.txt', 'second.txt'];
  const original = fs.realpathSync.native;
  let remaining = 1000;
  let visits = 0;
  try {
    fs.realpathSync.native = function (...args) {
      const result = original.apply(fs, args);
      if (path.resolve(args[0]) === first) {
        visits++;
        remaining = 0;
      }
      return result;
    };
    assert.throws(() => inspectProject(f.profile, {
      operationContext: { remainingMs: () => remaining },
    }), { code: 'RUN_DEADLINE_EXCEEDED' });
  } finally { fs.realpathSync.native = original; }
  assert.equal(visits, 1);
  assert.throws(() => inspectProject(f.profile, {
    operationContext: { remainingMs: () => NaN },
  }), { code: 'RUN_CONTEXT_INVALID' });
});

test('doctor CLI reports a directory at the SQLite filename without hiding healthy source or changing the task guard', async t => {
  const f = fixture(t);
  f.profile.storage = { adapter: 'sqlite', file: 'tasks.sqlite' };
  fs.mkdirSync(path.join(f.profile.privateRoot, 'tasks.sqlite'));
  f.persist();
  const before = contents(f.outer);
  const diagnosis = await cli(f);
  assert.equal(diagnosis.exitCode, 0);
  assert.deepEqual(diagnosis.value.task.database, { state: 'unavailable', code: 'SQLITE_NOT_FILE' });
  assert.equal(diagnosis.value.task.storeOpened, false);
  assert.equal(diagnosis.value.task.operationTested, false);
  assert.equal(diagnosis.value.sourceRead.roots.present, 1);
  const ordinaryTask = await cli(f, ['task', 'list']);
  assert.notEqual(ordinaryTask.exitCode, 0);
  assert.equal(ordinaryTask.value.error.code, 'STORAGE_PATH_INVALID');
  assert.deepEqual(contents(f.outer), before);
});
