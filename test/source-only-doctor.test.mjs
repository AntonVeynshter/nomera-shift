import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectProject } from '../src/doctor.mjs';
import { VERSION } from '../src/version.mjs';

const marker = 'PRIVATE_SOURCE_ONLY_METADATA_MUST_NOT_ESCAPE';

function fixture(t) {
  const outer = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-source-only-doctor-'));
  t.after(() => fs.rmSync(outer, { recursive: true, force: true }));
  const root = path.join(outer, 'view');
  fs.mkdirSync(path.join(root, '.nomera-shift'), { recursive: true });
  const profile = {
    schemaVersion: 1, kind: 'source-only', projectId: 'source-only-doctor-fixture',
    root, privateRoot: path.join(root, '.nomera-shift'), profileFile: path.join(root, '.nomera-shift', 'profile.json'),
    sourceRead: { files: ['DECISIONS.md'] },
  };
  const write = (name, body) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    return file;
  };
  return { outer, root, profile, write };
}

function safe(report, f) {
  const json = JSON.stringify(report) + '\n';
  assert.ok(Buffer.byteLength(json, 'utf8') <= 2048);
  assert.ok(!json.includes(f.outer));
  assert.ok(!json.includes(JSON.stringify(f.outer).slice(1, -1)));
  assert.ok(!json.includes(marker));
  assert.equal(report.ok, true);
  assert.equal(report.readOnly, true);
  assert.equal(report.kind, 'project-diagnostics');
  assert.equal(report.sourceRead.operationTested, report.sourceRead.configured ? false : undefined);
}

function disabledTask(report) {
  assert.equal(report.profileKind, 'source-only');
  assert.deepEqual(report.task, {
    state: 'disabled', code: 'SOURCE_ONLY_PROFILE', storeOpened: false, operationTested: false,
  });
  assert.deepEqual(report.outbox, { configured: false, state: 'not-configured' });
}

test('source-only doctor inspects file metadata without task storage, content, enumeration or writes', t => {
  const f = fixture(t);
  f.write('DECISIONS.md', marker + '\n');
  const touched = [];
  const moduleSourceReads = [];
  const moduleDescriptors = new Set();
  const sourceDirectory = path.resolve(fileURLToPath(new URL('../src/', import.meta.url)));
  const taskFiles = new Set(['', '-wal', '-shm'].map(suffix => path.join(f.root, '.nomera-shift', 'coordination.sqlite' + suffix)));
  const names = ['lstatSync', 'statSync', 'openSync', 'readFileSync', 'readSync', 'writeFileSync', 'appendFileSync',
    'mkdirSync', 'renameSync', 'unlinkSync', 'readdirSync', 'closeSync'];
  const original = new Map(names.map(name => [name, fs[name]]));
  let report;
  try {
    for (const name of names) fs[name] = function (...args) {
      const file = args[0] instanceof URL ? path.resolve(fileURLToPath(args[0])) :
        typeof args[0] === 'string' ? path.resolve(args[0]) : null;
      if ((name === 'lstatSync' || name === 'statSync') && !taskFiles.has(file))
        return original.get(name).apply(fs, args);
      // Lazy require can read module source through readFileSync -> open/read/close.
      // Only those read-only source descriptors are exempt, never project data.
      const moduleSource = file && path.dirname(file) === sourceDirectory && path.extname(file) === '.mjs';
      if (name === 'readFileSync' && moduleSource) {
        moduleSourceReads.push(file);
        return original.get(name).apply(fs, args);
      }
      if (name === 'openSync' && moduleSource && (args[1] === 'r' || args[1] === fs.constants.O_RDONLY)) {
        const fd = original.get(name).apply(fs, args);
        moduleDescriptors.add(fd);
        return fd;
      }
      if (name === 'readSync' && moduleDescriptors.has(args[0])) return original.get(name).apply(fs, args);
      if (name === 'closeSync' && moduleDescriptors.delete(args[0])) return original.get(name).apply(fs, args);
      touched.push({ operation: name, file });
      throw Error(marker);
    };
    report = inspectProject(f.profile);
  } finally {
    for (const [name, value] of original) fs[name] = value;
  }
  assert.deepEqual(touched, []);
  assert.equal(moduleDescriptors.size, 0);
  t.diagnostic(JSON.stringify({ moduleSourceReads, projectBodyReads: 0, writesOrEnumeration: 0 }));
  disabledTask(report);
  assert.deepEqual(report.sourceRead.roots, { configured: 0, present: 0, missing: 0, refused: 0 });
  assert.deepEqual(report.sourceRead.files, { configured: 1, present: 1, missing: 0, refused: 0 });
  assert.deepEqual(report.sourceRead.issues, []);
  for (const suffix of ['', '-wal', '-shm'])
    assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'coordination.sqlite' + suffix)), false);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'details')), false);
  safe(report, f);
});

test('source-only doctor reports absent and malformed source policy without a task fallback', t => {
  const f = fixture(t);
  delete f.profile.sourceRead;
  const absent = inspectProject(f.profile);
  disabledTask(absent);
  assert.deepEqual(absent.sourceRead, { configured: false, state: 'not-configured' });
  safe(absent, f);
  for (const sourceRead of [{ roots: [], files: [] }, { files: [marker], unsupported: marker }]) {
    const malformed = inspectProject({ ...f.profile, sourceRead });
    disabledTask(malformed);
    assert.deepEqual(malformed.sourceRead, {
      configured: true, state: 'unavailable', code: 'SOURCE_READ_PROFILE_INVALID', operationTested: false,
    });
    safe(malformed, f);
  }
});

test('source-only doctor rejects mixed task fields without reading their values', t => {
  const f = fixture(t);
  let reads = 0;
  for (const key of ['storage', 'artifactRoots', 'runner', 'acceptance', 'policy', 'outbox', 'deployments',
    'dbPath', 'helperPath', 'helperSha256', 'resolvedArtifactRoots']) {
    const profile = { ...f.profile };
    Object.defineProperty(profile, key, { enumerable: true, get() { reads += 1; throw Error(marker); } });
    assert.throws(() => inspectProject(profile), error => error.code === 'DOCTOR_PROFILE_INVALID');
  }
  for (const kind of ['task', 'misspelled']) {
    assert.throws(() => inspectProject({ ...f.profile, kind }), error => error.code === 'DOCTOR_PROFILE_INVALID');
  }
  assert.equal(reads, 0);
});

test('source-only doctor distinguishes missing, denied, nonregular and oversized exact files', t => {
  const f = fixture(t);
  f.write('ok.md', 'ok');
  f.write('blocked.md', 'no');
  f.write('large.md', 'too large');
  fs.mkdirSync(path.join(f.root, 'not-a-file'));
  f.profile.sourceRead = {
    roots: [], files: ['ok.md', 'missing.md', 'blocked.md', 'not-a-file', 'large.md'],
    deniedPaths: ['blocked.md'], maxFileBytes: 4,
  };
  const report = inspectProject(f.profile);
  disabledTask(report);
  assert.deepEqual(report.sourceRead.files, { configured: 5, present: 1, missing: 1, refused: 3 });
  assert.deepEqual(report.sourceRead.issues, [
    { fileIndex: 1, code: 'SOURCE_FILE_MISSING' },
    { fileIndex: 2, code: 'SOURCE_FILE_EXCLUDED' },
    { fileIndex: 3, code: 'SOURCE_FILE_NOT_FILE' },
    { fileIndex: 4, code: 'SOURCE_FILE_TOO_LARGE' },
  ]);
  assert.equal(report.sourceRead.omittedCount, 0);
  safe(report, f);
});

test('source-only doctor refuses private and credential file names before opening them', t => {
  const f = fixture(t);
  f.write('.env', marker);
  f.write('.nomera-shift/private.json', marker);
  f.profile.sourceRead = { files: ['.env', '.nomera-shift/private.json'] };
  const report = inspectProject(f.profile);
  assert.deepEqual(report.sourceRead.files, { configured: 2, present: 0, missing: 0, refused: 2 });
  assert.deepEqual(report.sourceRead.issues, [
    { fileIndex: 0, code: 'SOURCE_FILE_PRIVATE' },
    { fileIndex: 1, code: 'SOURCE_FILE_PRIVATE' },
  ]);
  safe(report, f);
});

test('source-only doctor shares one bounded issue budget across directory and file grants', t => {
  const f = fixture(t);
  f.profile.projectId = 'p'.repeat(96);
  f.profile.sourceRead = {
    roots: ['missing-directory-0', 'missing-directory-1'],
    files: Array.from({ length: 30 }, (_unused, index) => marker + '-' + index + '.md'),
  };
  const report = inspectProject(f.profile);
  assert.deepEqual(report.sourceRead.roots, { configured: 2, present: 0, missing: 2, refused: 0 });
  assert.deepEqual(report.sourceRead.files, { configured: 30, present: 0, missing: 30, refused: 0 });
  assert.deepEqual(report.sourceRead.issues, [
    { rootIndex: 0, code: 'DIRECTORY_MISSING' },
    { rootIndex: 1, code: 'DIRECTORY_MISSING' },
    { fileIndex: 0, code: 'SOURCE_FILE_MISSING' },
    { fileIndex: 1, code: 'SOURCE_FILE_MISSING' },
  ]);
  assert.equal(report.sourceRead.omittedCount, 28);
  safe(report, f);
});

test('source-only doctor refuses an exact file below a linked ancestor', t => {
  const f = fixture(t);
  f.write('real/target.md', 'source');
  try {
    fs.symlinkSync(path.join(f.root, 'real'), path.join(f.root, 'linked'),
      process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) {
      t.skip('This filesystem does not permit the owned directory-link fixture.');
      return;
    }
    throw error;
  }
  f.profile.sourceRead = { files: ['linked/target.md'] };
  const report = inspectProject(f.profile);
  assert.deepEqual(report.sourceRead.files, { configured: 1, present: 0, missing: 0, refused: 1 });
  assert.deepEqual(report.sourceRead.issues, [{ fileIndex: 0, code: 'SOURCE_FILE_SYMLINK_REFUSED' }]);
  safe(report, f);
});

test('source-only doctor shares native exact-file exclusions in both case spellings', t => {
  const f = fixture(t);
  const canonical = f.write('case-target.md', 'source');
  const alias = path.join(f.root, 'CASE-TARGET.MD');
  if (!fs.existsSync(alias)) {
    t.skip('The filesystem does not resolve the alternate case spelling to this file.');
    return;
  }
  const first = fs.lstatSync(canonical, { bigint: true });
  const second = fs.lstatSync(alias, { bigint: true });
  const sameNative = fs.realpathSync.native(canonical) === fs.realpathSync.native(alias);
  if (first.dev !== second.dev || first.ino !== second.ino || !sameNative) {
    t.skip('The two spellings are not the same native file.');
    return;
  }
  t.diagnostic(JSON.stringify({ kind: 'source-only-doctor-native-file-alias', sameObject: true,
    nativeSamePath: true, dev: String(first.dev), ino: String(first.ino) }));
  f.profile.sourceRead = { files: ['CASE-TARGET.MD'] };
  assert.equal(inspectProject(f.profile).sourceRead.files.present, 1);
  for (const [selected, denied] of [['CASE-TARGET.MD', 'case-target.md'], ['case-target.md', 'CASE-TARGET.MD']]) {
    f.profile.sourceRead = { files: [selected], deniedPaths: [denied] };
    const report = inspectProject(f.profile);
    assert.deepEqual(report.sourceRead.files, { configured: 1, present: 0, missing: 0, refused: 1 });
    assert.deepEqual(report.sourceRead.issues, [{ fileIndex: 0, code: 'SOURCE_FILE_EXCLUDED' }]);
    safe(report, f);
  }
});

test('source-only doctor detects a file change during metadata inspection', t => {
  const f = fixture(t);
  const target = f.write('DECISIONS.md', 'before');
  const original = fs.lstatSync;
  let visits = 0;
  let report;
  try {
    fs.lstatSync = function (file, ...args) {
      if (typeof file === 'string' && path.resolve(file) === target && ++visits === 3)
        fs.appendFileSync(target, '-changed');
      return original.call(this, file, ...args);
    };
    report = inspectProject(f.profile);
  } finally { fs.lstatSync = original; }
  assert.ok(visits >= 4, 'The fixture must change after the initial metadata was recorded.');
  assert.deepEqual(report.sourceRead.files, { configured: 1, present: 0, missing: 0, refused: 1 });
  assert.deepEqual(report.sourceRead.issues, [{ fileIndex: 0, code: 'SOURCE_FILE_CHANGED' }]);
  safe(report, f);
});

test('ordinary directory-only doctor output keeps its existing capability shape', t => {
  const f = fixture(t);
  delete f.profile.kind;
  fs.mkdirSync(path.join(f.root, 'src'));
  f.profile.storage = { adapter: 'sqlite', file: 'coordination.sqlite' };
  f.profile.sourceRead = { roots: ['src'] };
  const report = inspectProject(f.profile);
  assert.deepEqual(report, {
    ok: true, kind: 'project-diagnostics', version: VERSION, projectId: f.profile.projectId, readOnly: true,
    task: { adapter: 'sqlite', engine: 'node:sqlite', state: 'configured',
      database: { state: 'configured', code: 'SQLITE_NOT_CREATED' },
      storeOpened: false, operationTested: false },
    sourceRead: { configured: true, state: 'configured',
      roots: { configured: 1, present: 1, missing: 0, refused: 0 },
      maxFileBytes: 1048576, deniedPathCount: 0, issues: [], omittedCount: 0, operationTested: false },
    outbox: { configured: false, state: 'not-configured' },
  });
  assert.equal(Object.hasOwn(report.sourceRead, 'files'), false);
  safe(report, f);
});
