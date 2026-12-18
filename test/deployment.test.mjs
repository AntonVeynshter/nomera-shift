import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { listDeployments, showDeployment, verifyDeployment } from '../src/deployment.mjs';
import { runCLI } from '../src/cli.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const code = expected => error => error?.code === expected;
function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-deployment-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['.nomera-shift', 'installed', 'source']) fs.mkdirSync(path.join(root, dir));
  const content = { 'game.js': 'game version one', 'engine.js': 'engine version two' };
  const rows = Object.entries(content).map(([file, value]) => ({ path: file, bytes: Buffer.byteLength(value), sha256: sha(value) }));
  for (const dir of ['installed', 'source']) for (const [file, value] of Object.entries(content)) fs.writeFileSync(path.join(root, dir, file), value);
  const profile = {
    schemaVersion: 1, projectId: 'deployment-fixture', root, privateRoot: path.join(root, '.nomera-shift'),
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper') },
    artifactRoots: ['.'], acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    deployments: { game: { root: 'installed', sourceRoot: 'source', manifest: { path: 'manifest.json', sha256: '',
      versions: { game: '/release', engine: '/engine/commit' } } } },
  };
  const save = () => fs.writeFileSync(path.join(root, '.nomera-shift', 'profile.json'), JSON.stringify(profile));
  const manifest = document => {
    const bytes = JSON.stringify(document);
    fs.writeFileSync(path.join(root, 'manifest.json'), bytes);
    profile.deployments.game.manifest.sha256 = sha(bytes);
    save();
  };
  manifest({ files: rows, release: 'r1', engine: { commit: 'e2' } });
  return { root, profile, rows, manifest, save };
}

test('show keeps declared versions separate from actual verification', t => {
  const f = fixture(t);
  assert.deepEqual(listDeployments(f.profile).items, ['game']);
  const shown = showDeployment(f.profile, 'game');
  assert.equal(shown.filesVerified, false);
  assert.deepEqual(shown.declaredVersions, { game: 'r1', engine: 'e2' });
  assert.equal(shown.runtimeObserved, false);
  const verified = verifyDeployment(f.profile, 'game');
  assert.equal(verified.ok, true);
  assert.equal(verified.installed.matched, 2);
  assert.equal(verified.coverage, 'manifest-files-only');
  assert.equal(verified.extraFilesChecked, false);
  assert.equal(verified.atomicSnapshot, false);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'coordination.sqlite')), false);
});

test('existing inventory field/prefix mapping checks every selected row', t => {
  const f = fixture(t);
  Object.assign(f.profile.deployments.game.manifest, { rowsPointer: '/rows', pathKey: 'source', stripPrefix: 'resources/app/' });
  f.manifest({ rows: f.rows.map(row => ({ source: 'resources/app/' + row.path, sha256: row.sha256, bytes: row.bytes })) });
  const result = verifyDeployment(f.profile, 'game');
  assert.equal(result.installed.matched, 2);
  assert.equal(result.declaredVersions.engine, null);
  f.manifest({ rows: [{ source: 'other/game.js', ...f.rows[0] }] });
  assert.throws(() => verifyDeployment(f.profile, 'game'), code('DEPLOYMENT_MEMBER_INVALID'));
});

test('corrupt and missing installed members fail with factual counts', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'installed', 'game.js'), 'wrong');
  fs.unlinkSync(path.join(f.root, 'installed', 'engine.js'));
  const result = verifyDeployment(f.profile, 'game');
  assert.equal(result.ok, false);
  assert.equal(result.status, 'manifest-mismatch');
  assert.equal(result.installed.mismatched, 1);
  assert.equal(result.installed.missing, 1);
  assert.equal(result.installed.firstMismatch.path, 'game.js');
  assert.equal(result.installed.firstMismatch.actual.sha256, sha('wrong'));
});

test('source comparison proves both selected trees against the same manifest', t => {
  const f = fixture(t);
  assert.equal(verifyDeployment(f.profile, 'game', { compareSource: true }).ok, true);
  fs.writeFileSync(path.join(f.root, 'source', 'engine.js'), 'source drift');
  const result = verifyDeployment(f.profile, 'game', { compareSource: true });
  assert.equal(result.ok, false);
  assert.equal(result.installed.matchesManifest, true);
  assert.equal(result.source.matchesManifest, false);
  assert.equal(result.source.firstMismatch.path, 'engine.js');
  delete f.profile.deployments.game.sourceRoot;
  assert.throws(() => verifyDeployment(f.profile, 'game', { compareSource: true }), code('DEPLOYMENT_SOURCE_NOT_CONFIGURED'));
});

test('empty inventories, unsafe paths and normalized duplicates never pass', t => {
  const f = fixture(t);
  f.manifest({ files: [] });
  assert.throws(() => verifyDeployment(f.profile, 'game'), code('DEPLOYMENT_MANIFEST_INVALID'));
  for (const file of ['../outside', '/absolute', 'C:/outside', 'a\\b', 'a//b', './a', 'a.', 'a ', 'NUL', 'aux.txt', 'x:y', 'a?b']) {
    f.manifest({ files: [{ ...f.rows[0], path: file }] });
    assert.throws(() => verifyDeployment(f.profile, 'game'), code('DEPLOYMENT_MEMBER_INVALID'), file);
  }
  for (const names of [['A.js', 'a.js'], ['café.js', 'cafe\u0301.js']]) {
    f.manifest({ files: names.map(file => ({ ...f.rows[0], path: file })) });
    assert.throws(() => verifyDeployment(f.profile, 'game'), code('DEPLOYMENT_MEMBER_DUPLICATE'));
  }
  f.manifest({ files: [{ ...f.rows[0], bytes: -1 }] });
  assert.throws(() => verifyDeployment(f.profile, 'game'), code('DEPLOYMENT_MANIFEST_INVALID'));
});

test('the agreed manifest pin cannot be inferred from candidate bytes', t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.root, 'manifest.json'), JSON.stringify({ files: f.rows, release: 'unapproved' }));
  assert.throws(() => verifyDeployment(f.profile, 'game'), code('DEPLOYMENT_MANIFEST_MISMATCH'));
  fs.writeFileSync(path.join(f.root, 'manifest.json'), '{');
  f.profile.deployments.game.manifest.sha256 = sha('{');
  assert.throws(() => verifyDeployment(f.profile, 'game'), code('DEPLOYMENT_MANIFEST_INVALID'));
});

test('member junction/symlink and aliased deployment roots are refused', t => {
  const f = fixture(t);
  const external = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-deployment-external-'));
  t.after(() => fs.rmSync(external, { recursive: true, force: true }));
  fs.writeFileSync(path.join(external, 'game.js'), 'game version one');
  const link = path.join(f.root, 'installed', 'linked');
  fs.symlinkSync(external, link, process.platform === 'win32' ? 'junction' : 'dir');
  f.manifest({ files: [{ ...f.rows[0], path: 'linked/game.js' }] });
  assert.throws(() => verifyDeployment(f.profile, 'game'), code('SYMLINK_PATH_REFUSED'));
  f.manifest({ files: [f.rows[0]] });
  f.profile.deployments.game.root = link;
  assert.throws(() => verifyDeployment(f.profile, 'game'), code('SYMLINK_PATH_REFUSED'));
});

function mutateOnRead(t, selected, mutation) {
  const selectedInode = fs.statSync(selected, { bigint: true }).ino;
  const original = fs.readSync;
  let changed = false;
  t.mock.method(fs, 'readSync', function (...args) {
    const count = original.apply(fs, args);
    if (!changed && count > 0 && fs.fstatSync(args[0], { bigint: true }).ino === selectedInode) {
      changed = true;
      mutation();
    }
    return count;
  });
  return () => assert.equal(changed, true, 'the intended race was exercised');
}

test('a previously hashed file changing during a later hash never passes', t => {
  const f = fixture(t);
  const exercised = mutateOnRead(t, path.join(f.root, 'installed', 'engine.js'),
    () => fs.writeFileSync(path.join(f.root, 'installed', 'game.js'), 'replaced later'));
  assert.throws(() => verifyDeployment(f.profile, 'game'), code('DEPLOYMENT_CHANGED'));
  exercised();
});

test('manifest replacement during file verification never passes', t => {
  const f = fixture(t);
  const exercised = mutateOnRead(t, path.join(f.root, 'installed', 'engine.js'),
    () => fs.writeFileSync(path.join(f.root, 'manifest.json'), JSON.stringify({ files: f.rows, release: 'changed' })));
  assert.throws(() => verifyDeployment(f.profile, 'game'), code('DEPLOYMENT_CHANGED'));
  exercised();
});

test('a missing member appearing before the final observation never passes', t => {
  const f = fixture(t);
  const missing = path.join(f.root, 'installed', 'game.js');
  fs.unlinkSync(missing);
  const exercised = mutateOnRead(t, path.join(f.root, 'installed', 'engine.js'), () => fs.writeFileSync(missing, 'game version one'));
  assert.throws(() => verifyDeployment(f.profile, 'game'), code('DEPLOYMENT_CHANGED'));
  exercised();
});

test('CLI verification does not resolve or open a task helper; mismatch exits nonzero', async t => {
  const f = fixture(t);
  const openStore = () => { throw new Error('deployment unexpectedly opened task authority'); };
  for (const action of ['list', 'show', 'verify', 'compare']) {
    const args = ['deployment', action, ...(action === 'list' ? [] : ['game']), '--project', f.root];
    const result = await runCLI(args, { openStore, env: {} });
    assert.equal(result.exitCode, 0, result.output);
    assert.ok(Buffer.byteLength(result.output) <= 2048);
    assert.equal(JSON.parse(result.output).ok, true);
  }
  fs.writeFileSync(path.join(f.root, 'installed', 'engine.js'), 'drift');
  const mismatch = await runCLI(['deployment', 'verify', 'game', '--project', f.root], { openStore, env: {} });
  assert.equal(mismatch.exitCode, 1);
  assert.equal(JSON.parse(mismatch.output).status, 'manifest-mismatch');
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'coordination.sqlite')), false);
});

test('bounded large version metadata has readable details without native helper', async t => {
  const f = fixture(t);
  const versions = Object.fromEntries(Array.from({ length: 16 }, (_, i) => ['version' + i, '/version' + i]));
  f.profile.deployments.game.manifest.versions = versions;
  f.manifest({ files: f.rows, ...Object.fromEntries(Object.keys(versions).map(name => [name, 'v'.repeat(250)])) });
  const result = await runCLI(['deployment', 'show', 'game', '--project', f.root], { env: {} });
  assert.equal(result.exitCode, 0, result.output);
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  const value = JSON.parse(result.output);
  assert.match(value.detail, /^details:/);
  const detail = await runCLI(['details', 'show', value.detail, '--project', f.root], { env: {} });
  assert.equal(detail.exitCode, 0, detail.output);
  assert.ok(Buffer.byteLength(detail.output) <= 2048);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift', 'coordination.sqlite')), false);
});

test('CLI rejects arbitrary roots/options and unconfigured deployment IDs', async t => {
  const f = fixture(t);
  const options = await runCLI(['deployment', 'verify', 'game', '--project', f.root, '--root', f.root], { env: {} });
  assert.equal(JSON.parse(options.output).error.code, 'OPTION_UNKNOWN');
  const absent = await runCLI(['deployment', 'verify', 'unknown', '--project', f.root], { env: {} });
  assert.equal(JSON.parse(absent.output).error.code, 'DEPLOYMENT_NOT_CONFIGURED');
  const help = await runCLI(['--help'], { env: {} });
  assert.equal(help.exitCode, 0);
  assert.ok(Buffer.byteLength(help.output) <= 2048);
});

test('non-string digest values are rejected as data errors', t => {
  const f = fixture(t);
  f.profile.deployments.game.manifest.sha256 = [f.profile.deployments.game.manifest.sha256];
  assert.throws(() => verifyDeployment(f.profile, 'game'), code('DEPLOYMENT_PROFILE_INVALID'));
  f.manifest({ files: [{ ...f.rows[0], sha256: [f.rows[0].sha256] }] });
  assert.throws(() => verifyDeployment(f.profile, 'game'), code('DEPLOYMENT_MANIFEST_INVALID'));
});

test('manifest growth after lstat keeps the read allocation bounded', t => {
  const f = fixture(t);
  const manifest = path.join(f.root, 'manifest.json');
  const before = fs.statSync(manifest, { bigint: true });
  const original = fs.readSync;
  const requested = [];
  let changed = false;
  t.mock.method(fs, 'readSync', function (...args) {
    if (fs.fstatSync(args[0], { bigint: true }).ino === before.ino) {
      requested.push(args[3]);
      if (!changed) {
        changed = true;
        fs.appendFileSync(manifest, 'x'.repeat(1024 * 1024));
      }
    }
    return original.apply(fs, args);
  });
  assert.throws(() => verifyDeployment(f.profile, 'game'), code('DEPLOYMENT_CHANGED'));
  assert.equal(changed, true);
  assert.ok(requested.length > 0);
  assert.ok(requested.every(length => length <= Number(before.size) + 1));
});

test('missing member cannot become a path through a junction during verification', t => {
  const f = fixture(t);
  f.manifest({ files: [{ ...f.rows[0], path: 'new-directory/game.js' }, f.rows[1]] });
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-deployment-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const exercised = mutateOnRead(t, path.join(f.root, 'installed', 'engine.js'),
    () => fs.symlinkSync(outside, path.join(f.root, 'installed', 'new-directory'), process.platform === 'win32' ? 'junction' : 'dir'));
  assert.throws(() => verifyDeployment(f.profile, 'game'), code('SYMLINK_PATH_REFUSED'));
  exercised();
});
