import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { prepareRelease, prepareRuntimePayload } from '../tools/nomera-shift-release/src/release-prepare.mjs';
import { verifyPackage } from '../tools/nomera-shift-release/src/release-package.mjs';
import { stageRelease, activateRelease, inspectCurrentRelease, readDeployment } from '../tools/nomera-shift-release/src/release-install.mjs';
import { parseCurrentMcpArguments, mcpLaunchError } from '../tools/nomera-shift-release/src/release-launch.mjs';

const VERSION = '0.1.0-pilot.18', PLATFORM = process.platform + '-' + process.arch;
const ACTOR = Object.freeze({ sessionUuid: '9bb350ea-f42e-43c0-847b-77898dd3be44', name: 'Package test' });
const operator = fileURLToPath(new URL('../tools/nomera-shift-release/bin/nomera-shift-release.mjs', import.meta.url));
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const json = value => Buffer.from(JSON.stringify(value, null, 2) + '\n');
const read = file => fs.readFileSync(file);
function write(root, relative, bytes) {
  const file = path.join(root, ...relative.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes); return file;
}
function mkdir(root, name) { const value = path.join(root, name); fs.mkdirSync(value); return value; }
async function fixture(t, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-release-sqlite-'));
  let succeeded = false;
  try { const result = await fn(root); succeeded = true; return result; }
  finally {
    if (succeeded) fs.rmSync(root, { recursive: true, force: false });
    else t.diagnostic('Failed fixture retained at ' + root);
  }
}
function snapshot(root) {
  if (!fs.existsSync(root)) return null;
  const result = [];
  function visit(dir, prefix) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name))) {
      const relative = prefix ? prefix + '/' + entry.name : entry.name, file = path.join(dir, entry.name);
      if (entry.isDirectory()) { result.push({ path: relative, type: 'directory' }); visit(file, relative); }
      else { assert.ok(entry.isFile()); const b = read(file); result.push({ path: relative, bytes: b.length, sha256: sha(b) }); }
    }
  }
  visit(root, ''); return result;
}
function refusalWithoutWrites(root, action, code) {
  const before = snapshot(root);
  assert.throws(action, { code });
  assert.deepEqual(snapshot(root), before);
}
function findGit() {
  // Use an explicit test binding or Git on PATH.
  const executable = process.platform === 'win32' ? 'git.exe' : 'git';
  const candidates = [];
  if (process.env.NOMERA_SHIFT_TEST_GIT) candidates.push(process.env.NOMERA_SHIFT_TEST_GIT);
  for (const directory of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) candidates.push(path.join(directory, executable));
  const found = candidates.find(file => {
    try { const stat = fs.lstatSync(file); return path.isAbsolute(file) && stat.isFile() && !stat.isSymbolicLink(); }
    catch { return false; }
  });
  assert.ok(found, 'These package producer controls require an existing Git executable (PATH or NOMERA_SHIFT_TEST_GIT); no download or skip.');
  return found;
}
function git(repository, args) {
  const result = spawnSync(findGit(), ['--no-optional-locks', '-C', repository,
    '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=' + path.join(repository, 'no-hooks'),
    '-c', 'user.name=' + ACTOR.name, '-c', 'user.email=package-test@agents.invalid', ...args],
  { shell: false, windowsHide: true, encoding: 'utf8', timeout: 15000,
    env: { ...process.env, GIT_NO_LAZY_FETCH: '1', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: ACTOR.name, GIT_COMMITTER_NAME: ACTOR.name,
      GIT_AUTHOR_EMAIL: 'package-test@agents.invalid', GIT_COMMITTER_EMAIL: 'package-test@agents.invalid' } });
  assert.equal(result.error, undefined, result.error?.message);
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
const childEntry = [
  "let input=''; process.stdin.setEncoding('utf8'); process.stdin.on('data', value => input+=value);",
  "process.stdin.on('end', () => { process.stdout.write(JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),input,pid:process.pid})+'\\n'); process.exitCode=7; });",
].join('\n');
function payload(version = VERSION, overrides = {}) {
  return {
    'package.json': json({ name: 'nomera-shift', version, type: 'module', engines: { node: '>=24' } }),
    'bin/nomera-shift.mjs': "process.stdout.write('offline release fixture\\n');\n",
    'bin/nomera-shift-mcp.mjs': childEntry,
    'src/version.mjs': "export const VERSION = '" + version + "';\n",
    'src/store.mjs': 'export const fixtureStore = true;\n',
    'src/sqlite-client.mjs': 'export const fixtureSqlite = true;\n',
    ...overrides,
  };
}
function sourceFixture(root, { files = payload(), name = 'source' } = {}) {
  const repository = mkdir(root, name);
  for (const [relative, bytes] of Object.entries(files)) write(repository, relative, bytes);
  git(repository, ['init', '--quiet']);
  git(repository, ['add', '--all']);
  git(repository, ['commit', '--quiet', '-m', 'Offline release fixture only']);
  const revision = git(repository, ['rev-parse', 'HEAD']);
  return { repository, revision, files };
}
function prepareOptions(root, source, name = 'package-output', extra = {}) {
  return { sourceRepo: source.repository, revision: source.revision, version: VERSION, platform: PLATFORM,
    gitExecutable: findGit(), outputDirectory: mkdir(root, name), minFreeBytes: 0,
    qualification: { status: 'offline_fixture_only' }, ...extra };
}
function extracted(root, name = 'package', { legacy = false, files = payload(), revision = 'a'.repeat(40) } = {}) {
  const directory = mkdir(root, name);
  files = { ...files };
  let helper;
  if (legacy) {
    const helperFile = PLATFORM + '/nomera-shift-beads' + (process.platform === 'win32' ? '.exe' : '');
    const helperBytes = Buffer.from('Offline legacy verification fixture; never execute.\n');
    helper = { beadsVersion: '1.3.4', beadsRevision: '7'.repeat(40),
      file: 'vendor/beads-helper/' + helperFile, sha256: sha(helperBytes) };
    files[helper.file] = helperBytes;
    files['vendor/beads-helper/manifest.json'] = json({ schemaVersion: 1,
      beadsVersion: helper.beadsVersion, beadsRevision: helper.beadsRevision,
      binaries: { [PLATFORM]: { file: helperFile, sha256: helper.sha256 } } });
  }
  for (const [relative, bytes] of Object.entries(files)) write(directory, relative, bytes);
  if (helper) fs.chmodSync(path.join(directory, helper.file), 0o755);
  const manifest = { schemaVersion: 1, product: 'NOMERA Shift', version: VERSION, revision, platform: PLATFORM,
    nodeMajorMinimum: 24, ...(legacy ? { helper } : { storage: { adapter: 'sqlite' } }),
    inventory: Object.keys(files).sort().map(relative => { const bytes=read(path.join(directory,relative));
      return { path: relative, bytes: bytes.length, sha256: sha(bytes) }; }) };
  write(directory, 'RELEASE.json', json(manifest));
  return { directory, manifest, pins: pins(directory) };
}
function pins(directory) {
  const bytes = read(path.join(directory, 'RELEASE.json')), m = JSON.parse(bytes);
  return { expectedVersion: m.version, expectedRevision: m.revision, expectedPlatform: m.platform, expectedManifestSha256: sha(bytes) };
}
function alter(pkg, edit) {
  const manifest = JSON.parse(read(path.join(pkg.directory, 'RELEASE.json')));
  edit(manifest); write(pkg.directory, 'RELEASE.json', json(manifest)); pkg.pins = pins(pkg.directory);
}
function addPayload(pkg, relative, bytes) {
  write(pkg.directory, relative, bytes);
  alter(pkg, manifest => manifest.inventory.push({ path: relative, bytes: Buffer.byteLength(bytes), sha256: sha(bytes) }));
}
function stage(pkg, installRoot, protectedPaths = []) {
  return stageRelease({ packageDirectory: pkg.directory, installRoot, ...pkg.pins, protectedPaths, minFreeBytes: 0 });
}
function runOperator(args, input = '') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [operator, ...args], { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', exit = null, error = null, timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, 10000);
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', data => stdout += data); child.stderr.on('data', data => stderr += data);
    child.once('error', e => error = { code: e.code, message: e.message });
    child.once('exit', (code, signal) => exit = { code, signal });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      const result = { pid: child.pid, exit, close: { code, signal }, stdout, stderr, error, timedOut };
      if (error || timedOut) reject(Object.assign(new Error('Owned fixture child failed'), { result }));
      else resolve(result);
    });
    child.stdin.end(input);
  });
}

test('SQLite release prepare reads exact Git blobs without a helper and refuses overwriting its attempt', t => fixture(t, root => {
  const src = sourceFixture(root), options = prepareOptions(root, src);
  write(src.repository, 'src/store.mjs', 'uncommitted bytes must not enter the package\n');
  const sourceBefore = snapshot(src.repository);
  const made = prepareRelease(options), manifest = JSON.parse(read(path.join(made.releaseDirectory, 'RELEASE.json')));
  assert.equal(made.status, 'prepared');
  assert.deepEqual(manifest.storage, { adapter: 'sqlite' }); assert.equal(Object.hasOwn(manifest, 'helper'), false);
  assert.equal(manifest.revision, src.revision);
  assert.equal(read(path.join(made.releaseDirectory, 'src/store.mjs')).toString(), src.files['src/store.mjs']);
  assert.ok(manifest.inventory.every(item => !/beads|dolt/i.test(item.path)));
  assert.equal(made.verification.externalManifestPin, true);
  assert.deepEqual(made.verification.storage, { adapter: 'sqlite' });
  assert.equal(made.installed, false); assert.equal(made.published, false);
  assert.equal(made.archive, null); assert.equal(made.deliveryPath, null);
  assert.deepEqual(snapshot(src.repository), sourceBefore);
  refusalWithoutWrites(options.outputDirectory, () => prepareRelease(options), 'RELEASE_OUTPUT_EXISTS');
}));

test('SQLite release omits development tests before reading their Git blobs', t => fixture(t, root => {
  const developmentPath = 'test/dev-only.txt';
  const src = sourceFixture(root, { files: payload(VERSION, {
    [developmentPath]: 'Development-only fixture; release preparation must not read its blob.\n',
  }) });
  const blob = git(src.repository, ['rev-parse', src.revision + ':' + developmentPath]);
  // Removing only this owned fixture blob makes any attempted read fail.
  fs.unlinkSync(path.join(src.repository, '.git', 'objects', blob.slice(0, 2), blob.slice(2)));
  const sourceBefore = snapshot(src.repository);
  const made = prepareRelease(prepareOptions(root, src));
  const manifest = JSON.parse(read(path.join(made.releaseDirectory, 'RELEASE.json')));
  assert.equal(made.status, 'prepared');
  assert.equal(manifest.revision, src.revision);
  assert.ok(manifest.inventory.every(item => !item.path.startsWith('test/')));
  assert.equal(fs.existsSync(path.join(made.releaseDirectory, 'test')), false);
  assert.equal(made.verification.externalManifestPin, true);
  assert.deepEqual(snapshot(src.repository), sourceBefore);
}));

test('SQLite prepare retains the pinned production dependency closure without running package scripts', t => fixture(t, root => {
  const pkg = { name: 'nomera-shift', version: VERSION, type: 'module', engines: { node: '>=24' }, dependencies: { 'fixture-dependency': '1.0.0' } };
  const dep = { name: 'fixture-dependency', version: '1.0.0', license: 'MIT', engines: { node: '>=24' } };
  const lock = { name: 'nomera-shift', version: VERSION, lockfileVersion: 3, packages: {
    '': { name: 'nomera-shift', version: VERSION, dependencies: pkg.dependencies, engines: pkg.engines },
    'node_modules/fixture-dependency': { version: dep.version, license: dep.license, engines: dep.engines },
  } };
  const src = sourceFixture(root, { files: payload(VERSION, { 'package.json': json(pkg), 'package-lock.json': json(lock) }) });
  const installed = mkdir(root, 'installed-fixture');
  write(installed, 'node_modules/fixture-dependency/package.json', json(dep));
  write(installed, 'node_modules/fixture-dependency/LICENSE', 'Fixture MIT license text\n');
  write(installed, 'node_modules/fixture-dependency/index.mjs', 'export const preserved = 42;\n');
  const installedBefore = snapshot(installed);
  const frozen = prepareRuntimePayload({ sourceRepo: src.repository, revision: src.revision, gitExecutable: findGit(),
    installedRoot: installed, outputDirectory: mkdir(root, 'runtime-output'), minFreeBytes: 0 });
  const options = prepareOptions(root, src, 'package-output', { runtimePayload: {
    directory: frozen.directory, inventoryPath: frozen.inventoryPath, inventorySha256: frozen.inventorySha256 } });
  const made = prepareRelease(options);
  assert.equal(read(path.join(made.releaseDirectory, 'node_modules/fixture-dependency/index.mjs')).toString(), 'export const preserved = 42;\n');
  assert.equal(made.runtime.inventorySha256, frozen.inventorySha256);
  assert.equal(made.runtime.packageLockSha256, sha(json(lock)));
  assert.deepEqual(snapshot(installed), installedBefore);
  const bad = prepareOptions(root, src, 'bad-pin-output', { runtimePayload: { ...options.runtimePayload, inventorySha256: '0'.repeat(64) } });
  refusalWithoutWrites(bad.outputDirectory, () => prepareRelease(bad), 'RELEASE_RUNTIME_PIN_MISMATCH');
}));

test('SQLite producer rejects a helper input before package effects', t => fixture(t, root => {
  const src = sourceFixture(root), options = prepareOptions(root, src, 'output', { helperBinary: path.join(root, 'not-read.exe') });
  refusalWithoutWrites(options.outputDirectory, () => prepareRelease(options), 'RELEASE_LEGACY_HELPER_RETIRED');
}));

test('SQLite producer rejects retired backend paths including portable case variants', async t => {
  for (const relative of ['vendor/beads-helper/manifest.json', 'Native/Beads-Helper/main.go', 'src/Beads-Client.mjs']) {
    await t.test(relative, child => fixture(child, root => {
      const src = sourceFixture(root, { files: payload(VERSION, { [relative]: 'retired source fixture\n' }) });
      const options = prepareOptions(root, src);
      refusalWithoutWrites(options.outputDirectory, () => prepareRelease(options), 'RELEASE_LEGACY_HELPER_RETIRED');
    }));
  }
});

for (const [name, change, code] of [
  ['missing payload', pkg => fs.unlinkSync(path.join(pkg.directory, 'src/store.mjs')), 'PACKAGE_INVENTORY_MISMATCH'],
  ['same-size tampering', pkg => { const file=path.join(pkg.directory, 'src/store.mjs'), b=read(file); b[0]^=1; fs.writeFileSync(file,b); }, 'PACKAGE_FILE_HASH_MISMATCH'],
  ['unlisted file', pkg => write(pkg.directory, 'unexpected.txt', 'extra\n'), 'PACKAGE_INVENTORY_MISMATCH'],
]) test('SQLite verification refuses ' + name + ' without writes', t => fixture(t, root => {
  const pkg = extracted(root); change(pkg);
  refusalWithoutWrites(pkg.directory, () => verifyPackage({ directory: pkg.directory, ...pkg.pins }), code);
}));

test('SQLite manifest cannot mix storage and helper or weaken its Node/storage declaration', async t => {
  for (const [name, edit] of [
    ['helper', m => m.helper = { file: 'ignored', sha256: '0'.repeat(64) }],
    ['extra storage property', m => m.storage.helper = 'ignored'],
    ['wrong adapter', m => m.storage.adapter = 'beads'],
    ['missing storage value', m => m.storage = null],
    ['Node below 24', m => m.nodeMajorMinimum = 23],
  ]) await t.test(name, child => fixture(child, root => {
    const pkg = extracted(root); alter(pkg, edit);
    refusalWithoutWrites(pkg.directory, () => verifyPackage({ directory: pkg.directory, ...pkg.pins }), 'PACKAGE_STORAGE_INVALID');
  }));
});

test('SQLite manifest refuses inventoried retired helper/backend paths', async t => {
  for (const relative of ['vendor/beads-helper/win32-x64/nomera-shift-beads.exe', 'NATIVE/BEADS-HELPER/main.go', 'src/Beads-Client.mjs']) {
    await t.test(relative, child => fixture(child, root => {
      const pkg = extracted(root); addPayload(pkg, relative, 'not executable fixture\n');
      refusalWithoutWrites(pkg.directory, () => verifyPackage({ directory: pkg.directory, ...pkg.pins }), 'PACKAGE_STORAGE_INVALID');
    }));
  }
});

test('SQLite verifier retains path traversal, path collision and trusted manifest pin checks', async t => {
  for (const [name, edit, code] of [
    ['traversal', m => m.inventory[0].path='../escape', 'PACKAGE_PATH_INVALID'],
    ['case collision', m => m.inventory.push({ ...m.inventory.find(x => x.path==='bin/nomera-shift.mjs'), path:'BIN/NOMERA-SHIFT.MJS' }), 'PACKAGE_PATH_COLLISION'],
  ]) await t.test(name, child => fixture(child, root => {
    const pkg=extracted(root); alter(pkg, edit);
    refusalWithoutWrites(pkg.directory, () => verifyPackage({ directory:pkg.directory,...pkg.pins }), code);
  }));
  await t.test('manifest pin', child => fixture(child, root => {
    const pkg=extracted(root);
    refusalWithoutWrites(pkg.directory, () => verifyPackage({ directory:pkg.directory,...pkg.pins,expectedManifestSha256:'0'.repeat(64) }), 'PACKAGE_MANIFEST_PIN_MISMATCH');
  }));
});

test('Legacy acff-shaped manifests keep their real helper contract and error ordering', t => fixture(t, root => {
  const pkg=extracted(root,'legacy',{legacy:true}), before=snapshot(pkg.directory);
  const result=verifyPackage({directory:pkg.directory,...pkg.pins,requireHostPlatform:true});
  assert.deepEqual(result.helper,pkg.manifest.helper); assert.equal(Object.hasOwn(result,'storage'),false);
  assert.deepEqual(snapshot(pkg.directory),before);
  const helperFile=path.join(pkg.directory,pkg.manifest.helper.file), bytes=read(helperFile); bytes[0]^=1; fs.writeFileSync(helperFile,bytes);
  refusalWithoutWrites(pkg.directory,()=>verifyPackage({directory:pkg.directory,...pkg.pins}),'PACKAGE_FILE_HASH_MISMATCH');
  const invalid=extracted(root,'invalid-legacy',{legacy:true});
  alter(invalid,m=>{delete m.helper;m.inventory=m.inventory.filter(x=>x.path!=='package.json');});
  refusalWithoutWrites(invalid.directory,()=>verifyPackage({directory:invalid.directory,...invalid.pins}),'PACKAGE_HELPER_INVALID');
  const disagreement=extracted(root,'disagreeing-legacy',{legacy:true});
  const relative='vendor/beads-helper/manifest.json', metadata=JSON.parse(read(path.join(disagreement.directory,relative)));
  metadata.beadsRevision='b'.repeat(40); const updated=json(metadata); write(disagreement.directory,relative,updated);
  alter(disagreement,m=>Object.assign(m.inventory.find(x=>x.path===relative),{bytes:updated.length,sha256:sha(updated)}));
  refusalWithoutWrites(disagreement.directory,()=>verifyPackage({directory:disagreement.directory,...disagreement.pins}),'PACKAGE_HELPER_MISMATCH');
}));

test('Normal stage and activation preserve exact pointer CAS, selection fields and protected project data', t => fixture(t, root => {
  const installRoot=path.join(root,'installation'), project=mkdir(root,'project');
  write(project,'profile-sentinel.json','{"storage":"fixture only; never opened by operator"}\n');
  const projectBefore=snapshot(project), old=extracted(root,'legacy',{legacy:true}), fresh=extracted(root,'sqlite',{revision:'b'.repeat(40)});
  const oldStage=stage(old,installRoot,[project]);
  assert.equal(readDeployment({installRoot}).status,'not-installed');
  const oldActivation=activateRelease({installRoot,releaseId:oldStage.releaseId,expectedCurrentSha256:null,protectedPaths:[project]});
  assert.equal(oldActivation.pointer.generation,1);
  const pointerFile=path.join(installRoot,'current.json'), preservedFields={nodeExecutable:process.execPath,projectRoot:project,profile:path.join(project,'profile-sentinel.json'),owner:{name:ACTOR.name,uuid:ACTOR.sessionUuid}};
  write(installRoot,'current.json',json({...oldActivation.pointer,...preservedFields}));
  const prior=read(pointerFile), current=sha(prior), freshStage=stage(fresh,installRoot,[project]);
  assert.deepEqual(read(pointerFile),prior,'staging must not select a package');
  refusalWithoutWrites(installRoot,()=>activateRelease({installRoot,releaseId:freshStage.releaseId,expectedCurrentSha256:'0'.repeat(64),protectedPaths:[project]}),'DEPLOYMENT_CURRENT_CONFLICT');
  const selected=activateRelease({installRoot,releaseId:freshStage.releaseId,expectedCurrentSha256:current,protectedPaths:[project]});
  assert.equal(selected.pointer.generation,2); assert.equal(selected.current.releaseId,freshStage.releaseId);
  assert.equal(selected.previous.releaseId,oldStage.releaseId);
  for(const [key,value] of Object.entries(preservedFields)) assert.deepEqual(selected.pointer[key],value);
  const inspection=inspectCurrentRelease({installRoot,relativeEntry:'bin/nomera-shift-mcp.mjs'}); inspection.recheck();
  assert.equal(inspection.releaseId,freshStage.releaseId);
  assert.equal(fs.existsSync(path.join(installRoot,'.deploy.lock')),false);
  assert.deepEqual(snapshot(project),projectBefore);
}));

test('Stage refuses protected-path overlap and insufficient reserve without package changes', t => fixture(t, root => {
  const pkg=extracted(root), installRoot=path.join(root,'installation'), before=snapshot(pkg.directory);
  assert.throws(()=>stageRelease({packageDirectory:pkg.directory,installRoot,...pkg.pins,protectedPaths:[path.join(installRoot,'releases')]}),{code:'DEPLOYMENT_PATH_OVERLAP'});
  assert.equal(fs.existsSync(installRoot),false);
  assert.throws(()=>stageRelease({packageDirectory:pkg.directory,installRoot,...pkg.pins,minFreeBytes:'99999999999999999999'}),{code:'DEPLOYMENT_DISK_BUDGET'});
  assert.equal(fs.existsSync(installRoot),false); assert.deepEqual(snapshot(pkg.directory),before);
}));

test('Current selection rejects changed pointer and damaged installed payload before launch', t => fixture(t, root => {
  const pkg=extracted(root), installRoot=path.join(root,'installation'), staged=stage(pkg,installRoot);
  activateRelease({installRoot,releaseId:staged.releaseId,expectedCurrentSha256:null});
  const selected=inspectCurrentRelease({installRoot,relativeEntry:'bin/nomera-shift-mcp.mjs'});
  const pointer=read(path.join(installRoot,'current.json'));
  write(installRoot,'current.json',Buffer.concat([pointer,Buffer.from(' ')]));
  assert.throws(()=>selected.recheck(),{code:'DEPLOYMENT_CURRENT_CONFLICT'});
  write(installRoot,'current.json',pointer);
  const file=path.join(staged.directory,'bin/nomera-shift-mcp.mjs'), bytes=read(file);bytes[0]^=1;fs.writeFileSync(file,bytes);
  refusalWithoutWrites(installRoot,()=>inspectCurrentRelease({installRoot,relativeEntry:'bin/nomera-shift-mcp.mjs'}),'PACKAGE_FILE_HASH_MISMATCH');
}));

test('Normal foreground launch preserves caller/read-only argv, stdio, exact selection and real child exit', t => fixture(t, async root => {
  const pkg=extracted(root), installRoot=path.join(root,'installation'), project=mkdir(root,'project');
  write(project,'sentinel.txt','untouched\n');
  const staged=stage(pkg,installRoot,[project]);
  activateRelease({installRoot,releaseId:staged.releaseId,expectedCurrentSha256:null,protectedPaths:[project]});
  const config=write(root,'launch.json',json({schemaVersion:1,installRoot,projectPath:project}));
  const before={installation:snapshot(installRoot),project:snapshot(project)};
  for(const actorArgs of [[],['--agent-id',ACTOR.sessionUuid,'--agent',ACTOR.name]]) {
    const run=await runOperator(['launch-mcp','--config',config,...actorArgs],'fixture-stdio\n');
    assert.deepEqual(run.exit,{code:7,signal:null});assert.deepEqual(run.close,{code:7,signal:null});assert.equal(run.stderr,'');
    const child=JSON.parse(run.stdout);
    assert.deepEqual(child.args,['--project',project,...actorArgs]);assert.equal(child.cwd,staged.directory);
    assert.equal(child.input,'fixture-stdio\n');assert.ok(Number.isInteger(child.pid)&&child.pid!==run.pid);
  }
  const invalid=await runOperator(['launch-mcp','--config',config,'--agent-id',ACTOR.sessionUuid]);
  assert.deepEqual(invalid.exit,{code:1,signal:null});assert.deepEqual(invalid.close,{code:1,signal:null});
  assert.equal(invalid.stdout,'');assert.equal(JSON.parse(invalid.stderr).code,'MCP_LAUNCH_ARGUMENTS_INVALID');
  assert.deepEqual(snapshot(installRoot),before.installation);assert.deepEqual(snapshot(project),before.project);
}));

test('Caller parser and bounded errors retain descriptor safety without reading project configuration', () => {
  const config=path.resolve('only-a-parser-input.json');
  assert.deepEqual(parseCurrentMcpArguments(['--config',config]).startup,{});
  const parsed=parseCurrentMcpArguments(['--agent',ACTOR.name,'--config',config,'--agent-id',ACTOR.sessionUuid.toUpperCase()]);
  assert.deepEqual(parsed.startup.actor,ACTOR);assert.ok(Object.isFrozen(parsed.startup.actor));
  let reads=0; const args=['--config',config];Object.defineProperty(args,'0',{get(){reads++;return '--config';}});
  assert.throws(()=>parseCurrentMcpArguments(args),{code:'MCP_LAUNCH_ARGUMENTS_INVALID'});assert.equal(reads,0);
  const error={get code(){reads++;return 'MCP_PROJECT_UNAVAILABLE';},message:'private fixture secret'};
  assert.deepEqual(mcpLaunchError(error),{status:'failed',code:'MCP_LAUNCH_FAILED',message:'The current MCP connection could not be started. Inspect the selected installation and project.'});
  assert.equal(reads,0);
});
