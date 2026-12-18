import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { createToolboxGameProvider, inspectToolboxGameSource } from '../src/game-toolbox.mjs';
import { runGameCommand } from '../src/game.mjs';

const DIRECT = ['game-session.mjs', 'game-session-args.mjs', 'machine-config.mjs'];
const LEAF = 'deps/leaf.mjs';
const hash = value => createHash('sha256').update(value).digest('hex');
const code = suffix => 'GAME_TOOLBOX_' + suffix;

function fixture(t, { manifest = true, comparison = false, configInside = false, gateKey, failImport = false } = {}) {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-source-manifest-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const packageRoot = path.join(root, 'package');
  fs.mkdirSync(packageRoot);
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  fs.mkdirSync(path.join(root, 'artifacts'));
  const log = path.join(root, 'trace.jsonl');
  const prelude = "import fs from 'node:fs';\nconst trace=value=>fs.appendFileSync(" +
    JSON.stringify(log) + ",JSON.stringify(value)+'\\n');\n";
  const runtime = prelude +
    "import {value} from './deps/leaf.mjs';\ntrace({event:'import',module:'runtime'});\n" +
    (gateKey ? 'globalThis[' + JSON.stringify(gateKey) + '].enter();\nawait globalThis[' + JSON.stringify(gateKey) + '].blocked;\n' : '') +
    (failImport ? "throw new Error('fixture-import-failure');\n" : '') +
    "export async function executeGame(command,args,{config}){\n" +
    " trace({event:'execute',command,args});\n" +
    " return {code:0,text:'fixture status',structuredContent:{command,args,leaf:value,configOwner:config.owner}};\n}\n";
  const args = prelude + [
    "trace({event:'import',module:'arguments'});",
    "export const GAME_TOOLS=[{command:'game-status',description:'Fixture status',properties:{view:{type:'string'}},required:[],writes:false}];",
    "const invalid=()=>{throw Object.assign(new Error('fixture arguments invalid'),{code:'GAME_ARGUMENTS_INVALID'});};",
    "export function validateGameArgs(command,args){",
    " trace({event:'validate',command});",
    " if(command!=='game-status'||!args||typeof args!=='object'||Array.isArray(args)||Object.keys(args).some(k=>k!=='view'))invalid();",
    " if(args.view!==undefined&&typeof args.view!=='string')invalid();",
    " return {...args};",
    "}",
    "export function parseGameArgs(command,argv){",
    " trace({event:'parse',command});",
    " if(argv.length===0)return validateGameArgs(command,{});",
    " if(argv.length!==2||argv[0]!=='--view')invalid();",
    " return validateGameArgs(command,{view:argv[1]});",
    "}",
  ].join('\n');
  const configuration = prelude + [
    "trace({event:'import',module:'configuration'});",
    "export async function loadMachine(file){",
    " trace({event:'load'});",
    " const config=JSON.parse(fs.readFileSync(file,'utf8'));",
    " if(config.rewriteSource)fs.writeFileSync(config.rewriteSource.file,config.rewriteSource.source);",
    " return config;",
    "}",
  ].join('\n');
  const leaf = prelude + "trace({event:'import',module:'leaf'});\nexport const value = 'alpha';\n";
  const sources = { 'game-session.mjs': runtime, 'game-session-args.mjs': args,
    'machine-config.mjs': configuration, [LEAF]: leaf, 'assets/empty.txt': '' };
  if (comparison) sources['compare.cjs'] = "const fs=require('node:fs');\nconst trace=value=>fs.appendFileSync(" +
    JSON.stringify(log) + ",JSON.stringify(value)+'\\n');\n" +
    "trace({event:'import',module:'comparison'});\n" +
    "exports.execute=(left,right,config)=>{trace({event:'compare'});return {left,right,owner:config.owner};};\n" +
    "exports.render=()=> 'fixture comparison';\n";
  const sourcePath = name => path.join(packageRoot, ...name.split('/'));
  for (const [name, text] of Object.entries(sources)) {
    fs.mkdirSync(path.dirname(sourcePath(name)), { recursive: true });
    fs.writeFileSync(sourcePath(name), text);
  }
  const configFile = path.join(configInside ? packageRoot : root, 'machine.json');
  fs.writeFileSync(configFile, JSON.stringify({ owner: 'fixture-owner', runCompare: { scope: 'fixture' } }));
  const entries = [...DIRECT, ...(comparison ? ['compare.cjs'] : [])];
  const profile = { schemaVersion: 1, projectId: 'source-manifest-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper.exe') },
    artifactRoots: ['artifacts'], acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] }, policy: {},
    game: { adapter: 'toolbox', operations: ['status', ...(comparison ? ['compare'] : [])],
      toolbox: { root: packageRoot, configFile,
        sha256: Object.fromEntries(entries.map(name => [name, hash(sources[name])])),
        ...(comparison ? { compareModule: 'compare.cjs' } : {}) } } };
  const save = () => fs.writeFileSync(path.join(root, '.nomera-shift', 'profile.json'), JSON.stringify(profile));
  const rows = (names = Object.keys(sources)) => names.map(name => {
    const bytes = fs.readFileSync(sourcePath(name));
    return { path: name, bytes: bytes.length, sha256: hash(bytes) };
  });
  const f = { root, packageRoot, configFile, log, profile, sources, sourcePath, rows, entries, save,
    changedLeaf: leaf.replace("value = 'alpha'", "value = 'bravo'"),
    setRaw(raw, name = 'source-manifest.json') {
      const file = sourcePath(name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, raw);
      profile.game.toolbox.sourceManifest = { file: name, sha256: hash(raw) };
      f.manifestFile = file;
      try { f.manifest = JSON.parse(raw); } catch { f.manifest = null; }
      save();
      return profile.game.toolbox.sourceManifest;
    },
    setDocument(document, name = 'source-manifest.json') { return f.setRaw(JSON.stringify(document), name); },
    approve(names = Object.keys(sources), name = 'source-manifest.json') {
      return f.setDocument({ schemaVersion: 1, files: rows(names) }, name);
    },
    writeSource(name, text, repin = false) {
      fs.writeFileSync(sourcePath(name), text);
      sources[name] = text;
      if (repin) profile.game.toolbox.sha256[name] = hash(text);
      save();
    },
    events() {
      return fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : [];
    },
    noTaskStore: () => assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'coordination.sqlite')), false),
  };
  if (manifest) f.approve();
  else save();
  return f;
}
function noPackageEffects(f) { assert.deepEqual(f.events(), []); f.noTaskStore(); }
function contentReport(f, report, manifest = true) {
  assert.deepEqual(report, { ok: true, kind: 'game-toolbox-source-report',
    mode: manifest ? 'declared-file-manifest' : 'entry-pins-only',
    manifestSha256: manifest ? f.profile.game.toolbox.sourceManifest.sha256 : null,
    declaredFileCount: manifest ? f.manifest.files.length : null,
    declaredBytes: manifest ? f.manifest.files.reduce((sum, row) => sum + row.bytes, 0) : null,
    directEntryCount: f.entries.length, declaredInventoryVerified: manifest,
    dependencyClosureVerified: false, moduleImportsPerformed: false,
    configurationLoaded: false, executionFenceReserved: false, nativeAcceptance: false });
}
async function blockedCreation(f, suffix) {
  await assert.rejects(createToolboxGameProvider(f.profile), { code: code(suffix) });
  noPackageEffects(f);
}
function bounded(promise, message) {
  let timer;
  return Promise.race([promise, new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), 2000);
  })]).finally(() => clearTimeout(timer));
}

test('a complete manifest covers all four selected entries and declared assets without loading configuration during inspection', async t => {
  const f = fixture(t, { comparison: true });
  contentReport(f, inspectToolboxGameSource(f.profile));
  assert.equal(f.manifest.files.length, 6);
  assert.equal(f.manifest.files.find(row => row.path === 'assets/empty.txt').bytes, 0);
  noPackageEffects(f);
  const first = await runGameCommand(f.root, 'status', { view: 'sessions' });
  assert.equal(first.exitCode, 0);
  assert.deepEqual(first.value.result, { command: 'game-status', args: { view: 'sessions' }, leaf: 'alpha', configOwner: 'fixture-owner' });
  fs.writeFileSync(f.configFile, JSON.stringify({ owner: 'updated-fixture-owner', runCompare: {} }));
  const second = await runGameCommand(f.root, 'status');
  assert.equal(second.value.result.configOwner, 'updated-fixture-owner');
  contentReport(f, inspectToolboxGameSource(f.profile));
  for (const name of ['runtime', 'arguments', 'configuration', 'leaf', 'comparison']) {
    assert.equal(f.events().filter(event => event.event === 'import' && event.module === name).length, 1);
  }
  assert.equal(f.events().filter(event => event.event === 'load').length, 2);
  assert.equal(f.events().filter(event => event.event === 'execute').length, 2);
  f.noTaskStore();
});

test('tampering with a declared transitive leaf blocks every package TLA before the outer game operation is entered', async t => {
  const f = fixture(t);
  const pinsBefore = structuredClone(f.profile.game.toolbox.sha256);
  f.writeSource(LEAF, f.changedLeaf);
  assert.deepEqual(f.profile.game.toolbox.sha256, pinsBefore);
  await assert.rejects(runGameCommand(f.root, 'status'), error => {
    assert.equal(error.code, code('SOURCE_SHA256_MISMATCH'));
    assert.equal(error.details.providerCalled, false);
    return true;
  });
  noPackageEffects(f);
});

test('every selected entry including the optional comparator must be covered by the same approved direct pin', async t => {
  for (const omitted of [...DIRECT, 'compare.cjs']) {
    const f = fixture(t, { comparison: true });
    f.setDocument({ schemaVersion: 1, files: f.rows().filter(row => row.path !== omitted) });
    await blockedCreation(f, 'MANIFEST_ENTRIES_MISMATCH');
  }
  const disagreement = fixture(t);
  const rows = disagreement.rows();
  rows.find(row => row.path === DIRECT[0]).sha256 = '0'.repeat(64);
  disagreement.setDocument({ schemaVersion: 1, files: rows });
  await blockedCreation(disagreement, 'MANIFEST_ENTRIES_MISMATCH');
  const wrongPin = fixture(t);
  wrongPin.profile.game.toolbox.sha256[DIRECT[0]] = '0'.repeat(64);
  const agreedWrong = wrongPin.rows();
  agreedWrong.find(row => row.path === DIRECT[0]).sha256 = '0'.repeat(64);
  wrongPin.setDocument({ schemaVersion: 1, files: agreedWrong });
  await blockedCreation(wrongPin, 'SOURCE_SHA256_MISMATCH');
});

test('manifest schema, duplicate casefold paths and resource caps are rejected before source import', async t => {
  for (const change of [
    document => { document.schemaVersion = 2; },
    document => { document.extra = true; },
    document => { document.files[0].extra = true; },
    document => { document.files[0].bytes = -1; },
    document => { document.files[0].bytes = 8 * 1024 * 1024 + 1; },
    document => { document.files.push({ ...document.files.find(row => row.path === LEAF), path: LEAF.toUpperCase() }); },
    document => {
      while (document.files.length < 129) document.files.push({
        path: 'asset-' + document.files.length + '.bin', bytes: 0, sha256: hash(''),
      });
    },
    document => {
      for (let index = 0; index < 4; index++) document.files.push({
        path: 'large-' + index + '.bin', bytes: 8 * 1024 * 1024, sha256: '0'.repeat(64),
      });
    },
  ]) {
    const f = fixture(t);
    const document = { schemaVersion: 1, files: f.rows() };
    change(document);
    f.setDocument(document);
    await blockedCreation(f, 'MANIFEST_INVALID');
  }
  const malformed = fixture(t);
  malformed.setRaw('{invalid json');
  await blockedCreation(malformed, 'MANIFEST_INVALID');
  const oversized = fixture(t);
  const valid = JSON.stringify({ schemaVersion: 1, files: oversized.rows() });
  oversized.setRaw(valid + ' '.repeat(64 * 1024 + 1 - Buffer.byteLength(valid)));
  await blockedCreation(oversized, 'MANIFEST_INVALID');
  const specification = fixture(t);
  specification.profile.game.toolbox.sourceManifest.extra = true;
  await blockedCreation(specification, 'MANIFEST_INVALID');
  const pin = fixture(t);
  pin.profile.game.toolbox.sourceManifest.sha256 = '0'.repeat(64);
  await blockedCreation(pin, 'MANIFEST_SHA256_MISMATCH');
});

test('paths, self-reference and exact or case-alias selected configuration are excluded before content access', async t => {
  const escapedManifest = fixture(t);
  escapedManifest.profile.game.toolbox.sourceManifest.file = '../escape.json';
  await blockedCreation(escapedManifest, 'MANIFEST_PATH_DENIED');
  const escapedSource = fixture(t);
  const escapedRows = escapedSource.rows();
  escapedRows.find(row => row.path === LEAF).path = '../escape.mjs';
  escapedSource.setDocument({ schemaVersion: 1, files: escapedRows });
  await blockedCreation(escapedSource, 'SOURCE_PATH_DENIED');
  const self = fixture(t);
  self.setDocument({ schemaVersion: 1, files: [...self.rows(),
    { path: 'SOURCE-MANIFEST.JSON', bytes: 0, sha256: hash('') }] });
  await blockedCreation(self, 'MANIFEST_PATH_DENIED');

  for (const uppercase of [false, true]) {
    const manifestIsConfig = fixture(t, { configInside: true });
    manifestIsConfig.profile.game.toolbox.sourceManifest.file = uppercase ? 'MACHINE.JSON' : 'machine.json';
    await blockedCreation(manifestIsConfig, 'MANIFEST_PATH_DENIED');
    const configPayload = fixture(t, { configInside: true });
    const data = fs.readFileSync(configPayload.configFile);
    configPayload.setDocument({ schemaVersion: 1, files: [...configPayload.rows(), {
      path: uppercase ? 'MACHINE.JSON' : 'machine.json', bytes: data.length, sha256: hash(data),
    }] });
    await blockedCreation(configPayload, 'MANIFEST_PATH_DENIED');
  }

  const linkedSource = fixture(t);
  const actual = path.join(linkedSource.root, 'real-deps');
  fs.renameSync(path.join(linkedSource.packageRoot, 'deps'), actual);
  fs.symlinkSync(actual, path.join(linkedSource.packageRoot, 'deps'), process.platform === 'win32' ? 'junction' : 'dir');
  await blockedCreation(linkedSource, 'SOURCE_PATH_DENIED');
  const linkedManifest = fixture(t);
  linkedManifest.approve(undefined, 'manifests/source-manifest.json');
  const actualManifests = path.join(linkedManifest.root, 'real-manifests');
  fs.renameSync(path.join(linkedManifest.packageRoot, 'manifests'), actualManifests);
  fs.symlinkSync(actualManifests, path.join(linkedManifest.packageRoot, 'manifests'), process.platform === 'win32' ? 'junction' : 'dir');
  await blockedCreation(linkedManifest, 'MANIFEST_PATH_DENIED');
});

test('declared files and manifest pins are rechecked at existing provider boundaries including after config loading', async t => {
  for (const changed of ['source', 'manifest']) {
    const f = fixture(t);
    const provider = await createToolboxGameProvider(f.profile);
    if (changed === 'source') f.writeSource(LEAF, f.changedLeaf);
    else fs.appendFileSync(f.manifestFile, ' ');
    const expected = code(changed === 'source' ? 'SOURCE_SHA256_MISMATCH' : 'MANIFEST_SHA256_MISMATCH');
    for (const invoke of [
      () => provider.parse('status', []), () => provider.validate('status', {}),
      () => provider.describe('status'),
    ]) assert.throws(invoke, { code: expected });
    await assert.rejects(provider.execute('status', {}), { code: expected });
    assert.equal(f.events().some(event => ['validate', 'load', 'execute'].includes(event.event)), false);
  }
  const duringLoad = fixture(t);
  const provider = await createToolboxGameProvider(duringLoad.profile);
  fs.writeFileSync(duringLoad.configFile, JSON.stringify({
    owner: 'fixture-owner', rewriteSource: { file: duringLoad.sourcePath(LEAF), source: duringLoad.changedLeaf },
  }));
  await assert.rejects(provider.execute('status', {}), { code: code('SOURCE_SHA256_MISMATCH') });
  assert.equal(duringLoad.events().filter(event => event.event === 'load').length, 1);
  assert.equal(duringLoad.events().some(event => event.event === 'execute'), false);
});

test('a used package root accepts the same manifest version but refuses mode or digest transitions', async t => {
  for (const transition of ['legacy-to-manifest', 'manifest-to-legacy', 'manifest-a-to-b']) {
    const f = fixture(t, { manifest: transition !== 'legacy-to-manifest' });
    await createToolboxGameProvider(f.profile);
    await createToolboxGameProvider(f.profile);
    const before = f.events();
    if (transition === 'legacy-to-manifest') f.approve();
    else if (transition === 'manifest-to-legacy') { delete f.profile.game.toolbox.sourceManifest; f.save(); }
    else f.setDocument({ schemaVersion: 1, files: f.rows().reverse() }, 'manifest-b.json');
    await assert.rejects(createToolboxGameProvider(f.profile), { code: code('VERSION_CHANGED') });
    assert.deepEqual(f.events(), before, 'a version refusal imports or executes no additional package code');
  }
});

test('concurrent different manifest versions cannot enter imports while the first runtime TLA is pending', async t => {
  const key = 'shiftManifestFixture_' + randomUUID();
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  globalThis[key] = { enter, blocked };
  const f = fixture(t, { gateKey: key });
  const firstProfile = structuredClone(f.profile);
  f.setDocument({ schemaVersion: 1, files: f.rows().reverse() }, 'manifest-b.json');
  const secondProfile = structuredClone(f.profile);
  const first = createToolboxGameProvider(firstProfile);
  let provider;
  try {
    await bounded(Promise.race([entered, first.then(() => { throw new Error('The fixture TLA did not pause.'); })]),
      'The first fixture import did not reach its bounded TLA gate.');
    assert.equal(f.events().some(event => ['arguments', 'configuration'].includes(event.module)), false);
    await bounded(assert.rejects(createToolboxGameProvider(secondProfile), { code: code('VERSION_CHANGED') }),
      'The competing manifest version was not refused before import completion.');
    assert.equal(f.events().filter(event => event.module === 'runtime').length, 1);
  } finally {
    release();
    try { provider = await first; } finally { delete globalThis[key]; }
  }
  assert.ok(provider);
  assert.equal(f.events().some(event => event.event === 'load' || event.event === 'execute'), false);
});

test('a failed package import keeps its whole-root manifest reservation', async t => {
  const f = fixture(t, { failImport: true });
  contentReport(f, inspectToolboxGameSource(f.profile));
  noPackageEffects(f);
  await assert.rejects(createToolboxGameProvider(f.profile), /fixture-import-failure/);
  const afterFailure = f.events();
  assert.equal(afterFailure.filter(event => event.module === 'runtime').length, 1);
  f.setDocument({ schemaVersion: 1, files: f.rows().reverse() }, 'manifest-b.json');
  await assert.rejects(createToolboxGameProvider(f.profile), { code: code('VERSION_CHANGED') });
  assert.deepEqual(f.events(), afterFailure);
  assert.equal(f.events().some(event => event.event === 'load' || event.event === 'execute'), false);
});

test('legacy-to-legacy direct loading remains compatible and still preserves the independent CJS version fence', async t => {
  const f = fixture(t, { manifest: false, comparison: true });
  contentReport(f, inspectToolboxGameSource(f.profile), false);
  noPackageEffects(f);
  await createToolboxGameProvider(f.profile);
  f.writeSource('game-session.mjs', f.sources['game-session.mjs'] + '\n// second legacy direct pin\n', true);
  await createToolboxGameProvider(f.profile);
  assert.equal(f.events().filter(event => event.module === 'runtime').length, 2);
  const before = f.events();
  f.writeSource('compare.cjs', f.sources['compare.cjs'] + '\n// changed CJS pin\n', true);
  await assert.rejects(createToolboxGameProvider(f.profile), { code: code('VERSION_CHANGED') });
  assert.deepEqual(f.events(), before);
});

test('standalone inspection cannot reserve execution mode or digest and does not claim undeclared dependency coverage', async t => {
  const manifested = fixture(t);
  contentReport(manifested, inspectToolboxGameSource(manifested.profile));
  noPackageEffects(manifested);
  const firstDigest = manifested.profile.game.toolbox.sourceManifest.sha256;
  manifested.setDocument({ schemaVersion: 1, files: manifested.rows().reverse() }, 'manifest-b.json');
  assert.notEqual(manifested.profile.game.toolbox.sourceManifest.sha256, firstDigest);
  await createToolboxGameProvider(manifested.profile);

  const legacy = fixture(t, { manifest: false });
  contentReport(legacy, inspectToolboxGameSource(legacy.profile), false);
  noPackageEffects(legacy);
  legacy.approve();
  await createToolboxGameProvider(legacy.profile);

  const incomplete = fixture(t);
  incomplete.approve(Object.keys(incomplete.sources).filter(name => name !== LEAF));
  const before = inspectToolboxGameSource(incomplete.profile);
  incomplete.writeSource(LEAF, incomplete.changedLeaf);
  const after = inspectToolboxGameSource(incomplete.profile);
  assert.deepEqual(after, before);
  contentReport(incomplete, after);
  assert.equal(after.declaredInventoryVerified, true);
  assert.equal(after.dependencyClosureVerified, false);
  noPackageEffects(incomplete);
});


test('case aliases of one package directory share the execution fence on Windows and macOS', {
  skip: !['win32', 'darwin'].includes(process.platform) ? 'Case-alias fence qualification is scoped to Windows and macOS.' : false,
}, async t => {
  const f = fixture(t, { manifest: false });
  const alias = path.join(f.root, 'PACKAGE');
  if (!fs.existsSync(alias)) {
    t.skip('This fixture volume does not expose the directory through a case alias.');
    return;
  }
  const original = fs.lstatSync(f.packageRoot, { bigint: true });
  const aliased = fs.lstatSync(alias, { bigint: true });
  if (!aliased.isDirectory() || aliased.isSymbolicLink() || aliased.dev !== original.dev || aliased.ino !== original.ino) {
    t.skip('The alternate spelling does not identify this exact fixture directory.');
    return;
  }
  await createToolboxGameProvider(f.profile);
  const before = f.events();
  f.approve();
  f.profile.game.toolbox.root = alias;
  f.save();
  await assert.rejects(createToolboxGameProvider(f.profile), { code: code('VERSION_CHANGED') });
  assert.deepEqual(f.events(), before);
});


test('declared-size mismatch and pathname replacement during an FD read refuse before package imports', async t => {
  const wrongSize = fixture(t);
  const document = { schemaVersion: 1, files: wrongSize.rows() };
  document.files.find(row => row.path === LEAF).bytes += 1;
  wrongSize.setDocument(document);
  await blockedCreation(wrongSize, 'SOURCE_SIZE_MISMATCH');

  const f = fixture(t);
  const leaf = f.sourcePath(LEAF);
  const originalBytes = fs.readFileSync(leaf);
  const replacement = path.join(f.root, 'leaf-replacement.mjs');
  const retired = path.join(f.root, 'leaf-retired.mjs');
  fs.writeFileSync(replacement, originalBytes, { flag: 'wx', mode: fs.statSync(leaf).mode & 0o777 });
  const timestamp = new Date('2026-01-01T00:00:00.000Z');
  fs.utimesSync(leaf, timestamp, timestamp);
  fs.utimesSync(replacement, timestamp, timestamp);
  const before = fs.lstatSync(leaf, { bigint: true });
  const replacementIdentity = fs.lstatSync(replacement, { bigint: true });
  assert.equal(before.size, replacementIdentity.size);
  assert.equal(before.mtimeNs, replacementIdentity.mtimeNs);
  assert.notEqual(before.ino, replacementIdentity.ino);

  const originalOpen = fs.openSync;
  const originalRead = fs.readSync;
  let selectedFd, targetOpens = 0, replacementAttempted = false, replaced = false, publicationMode;
  fs.openSync = function(file, ...args) {
    const fd = originalOpen.call(this, file, ...args);
    if (file === leaf) { selectedFd = fd; targetOpens += 1; }
    return fd;
  };
  fs.readSync = function(fd, ...args) {
    const count = originalRead.call(this, fd, ...args);
    if (fd === selectedFd && count > 0 && !replacementAttempted) {
      replacementAttempted = true;
      // Only our selected fixture FD reaches this hook. The replacement keeps
      // its bytes, size and mtime, so content hashing alone cannot expose it.
      try {
        fs.renameSync(replacement, leaf);
        publicationMode = 'atomic-replace';
      } catch (error) {
        if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EEXIST'].includes(error.code)) throw error;
        fs.renameSync(leaf, retired);
        fs.renameSync(replacement, leaf);
        publicationMode = 'rename-aside-publish';
      }
      replaced = true;
    }
    return count;
  };
  try {
    await assert.rejects(createToolboxGameProvider(f.profile), { code: code('SOURCE_CHANGED') });
  } finally {
    fs.openSync = originalOpen;
    fs.readSync = originalRead;
  }
  assert.equal(targetOpens, 1);
  assert.equal(replacementAttempted, true);
  assert.equal(replaced, true);
  assert.equal(fs.lstatSync(leaf, { bigint: true }).ino, replacementIdentity.ino);
  assert.deepEqual(fs.readFileSync(leaf), originalBytes);
  noPackageEffects(f);
  t.diagnostic('publicationMode=' + publicationMode);
});
