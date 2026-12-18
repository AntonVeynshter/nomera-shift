import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { VERSION } from '../src/version.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const candidateBin = path.join(repo, 'bin', 'nomera-shift-mcp.mjs');
const workingCore = path.join(repo, 'node_modules', '@modelcontextprotocol', 'core', 'dist', 'internal.mjs');
const marker = 'PRIVATE_CHECK_FIXTURE_MUST_NOT_ESCAPE_8421';
const hash = value => createHash('sha256').update(value).digest('hex');
const fileHash = file => hash(fs.readFileSync(file));
const archive = process.env.NOMERA_SHIFT_TEST_RUNTIME_ARCHIVE;
const expectedArchiveHash = process.env.NOMERA_SHIFT_TEST_RUNTIME_ARCHIVE_SHA256;
let sandboxRoot;
let baseApp;
let baseline;
let sequence = 0;
const originalRuntime = process.version;

before(() => {
  baseline = { candidateBin: fileHash(candidateBin), workingCore: fileHash(workingCore) };
  sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-mcp-check-'));
  try {
    if (archive !== undefined) {
      assert.equal(typeof expectedArchiveHash, 'string', 'An archive fixture requires an explicit SHA-256 pin');
      assert.match(expectedArchiveHash, /^[a-f0-9]{64}$/i);
      assert.equal(fileHash(archive), expectedArchiveHash.toLowerCase(), 'Declared archive fixture changed');
      baseline.archive = expectedArchiveHash.toLowerCase();
      const extraction = path.join(sandboxRoot, 'archive-seed');
      fs.mkdirSync(extraction);
      const tar = process.platform === 'win32'
        ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
        : 'tar';
      const result = childProcess.spawnSync(tar, ['-xzf', archive, '-C', extraction], {
        encoding: 'utf8', timeout: 60000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
      });
      assert.equal(result.error, undefined);
      assert.equal(result.status, 0, result.stderr);
      baseApp = path.join(extraction, 'package');
      assert.ok(fs.existsSync(path.join(baseApp, 'src', 'mcp-server.mjs')));
    } else {
      assert.equal(expectedArchiveHash, undefined, 'Do not supply an archive hash without an archive');
      baseApp = path.join(sandboxRoot, 'checkout-seed');
      fs.mkdirSync(baseApp);
      fs.cpSync(path.join(repo, 'src'), path.join(baseApp, 'src'), { recursive: true, dereference: true });
      fs.cpSync(path.join(repo, 'node_modules'), path.join(baseApp, 'node_modules'), { recursive: true, dereference: true });
      fs.copyFileSync(path.join(repo, 'package.json'), path.join(baseApp, 'package.json'));
    }
    fs.mkdirSync(path.join(baseApp, 'bin'), { recursive: true });
    // The immutable seed contains an older bin. Every fixture executes this candidate.
    fs.copyFileSync(candidateBin, path.join(baseApp, 'bin', 'nomera-shift-mcp.mjs'));
    assert.equal(fileHash(path.join(baseApp, 'bin', 'nomera-shift-mcp.mjs')), baseline.candidateBin);
  } catch (error) {
    fs.rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    throw error;
  }
});

after(() => {
  try {
    assert.equal(fileHash(candidateBin), baseline.candidateBin, 'Candidate bin changed during the suite');
    assert.equal(fileHash(workingCore), baseline.workingCore, 'Working dependencies changed during the suite');
    if (archive !== undefined) assert.equal(fileHash(archive), baseline.archive, 'Seed archive changed during the suite');
  } finally {
    if (sandboxRoot) fs.rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
});

function fresh(label, { entryOnly = false } = {}) {
  const root = path.join(sandboxRoot, String(++sequence) + '-' + label);
  const app = path.join(root, 'app');
  const cwd = path.join(root, 'cwd');
  fs.mkdirSync(cwd, { recursive: true });
  if (entryOnly) fs.mkdirSync(path.join(app, 'bin'), { recursive: true });
  else fs.cpSync(baseApp, app, { recursive: true, dereference: true });
  const bin = path.join(app, 'bin', 'nomera-shift-mcp.mjs');
  fs.copyFileSync(candidateBin, bin);
  assert.equal(fileHash(bin), baseline.candidateBin);
  return { root, app, cwd, bin };
}

function confinedExisting(app, relative) {
  const target = path.join(app, relative);
  const realApp = fs.realpathSync.native(app);
  const realTarget = fs.realpathSync.native(target);
  const fold = value => process.platform === 'win32' ? value.toLowerCase() : value;
  assert.ok(fold(realTarget).startsWith(fold(realApp + path.sep)), 'Fixture mutation must remain inside its own copy');
  return target;
}

function tree(root) {
  const entries = [];
  const visit = (directory, prefix = '') => {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name);
      const relative = prefix ? prefix + '/' + name : name;
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) { entries.push(relative + '/'); visit(file, relative); }
      else entries.push(relative + ':' + fileHash(file));
    }
  };
  visit(root);
  return entries;
}

function noEcho(value, forbidden) {
  const text = (typeof value === 'string' ? value : JSON.stringify(value)).toLowerCase();
  for (const item of forbidden) {
    for (const spelling of new Set([item, item.replace(/\\/g, '/')])) {
      let encoded = spelling;
      for (let depth = 0; depth < 4; depth++) {
        assert.ok(!text.includes(encoded.toLowerCase()), 'Private fixture data escaped');
        encoded = JSON.stringify(encoded).slice(1, -1);
      }
    }
  }
}

async function invoke(f, argv, { preload, endInput = false, bin = f.bin } = {}) {
  const env = { TEMP: f.root, TMP: f.root };
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'PATH', 'Path']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  const args = [...(preload ? ['--import', pathToFileURL(preload).href] : []), bin, ...argv];
  const child = childProcess.spawn(process.execPath, args, {
    cwd: f.cwd, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const stdout = [];
  const stderr = [];
  child.stdout.on('data', chunk => stdout.push(chunk));
  child.stderr.on('data', chunk => stderr.push(chunk));
  const finished = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({
      code, signal, stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8'),
    }));
  });
  if (endInput) child.stdin.end();
  // --check is intentionally given an open stdin pipe. It must exit by itself.
  let timer;
  try {
    return await Promise.race([
      finished,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Owned check/startup child did not exit within 20 seconds')), 20000);
      }),
    ]);
  } catch (error) {
    child.kill();
    await finished.catch(() => {});
    throw error;
  } finally { clearTimeout(timer); }
}

function checkResult(result, {
  ok, state, code, version = VERSION,
  nodeVersion = originalRuntime, supported = true,
} = {}) {
  assert.equal(result.code, ok ? 0 : 1);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, '');
  assert.ok(Buffer.byteLength(result.stdout) <= 2048);
  const value = JSON.parse(result.stdout);
  assert.equal(result.stdout, JSON.stringify(value) + '\n', 'Check must emit exactly one bounded JSON line');
  assert.deepEqual(Object.keys(value).sort(), [
    ...(ok ? [] : ['error']), 'kind', 'node', 'ok', 'projectLoaded',
    'runtime', 'transportStarted', 'version',
  ].sort());
  assert.equal(value.ok, ok);
  assert.equal(value.kind, 'mcp-runtime-check');
  assert.equal(value.version, version);
  assert.deepEqual(value.node, { version: nodeVersion, minimumMajor: 24, supported });
  assert.deepEqual(value.runtime, { state });
  assert.equal(value.projectLoaded, false);
  assert.equal(value.transportStarted, false);
  if (!ok) {
    assert.deepEqual(Object.keys(value.error).sort(), ['code', 'message']);
    assert.equal(value.error.code, code);
    assert.equal(typeof value.error.message, 'string');
  }
  return value;
}

function writeAdapter(f, source) {
  fs.mkdirSync(path.join(f.app, 'src'), { recursive: true });
  fs.writeFileSync(path.join(f.app, 'src', 'mcp-server.mjs'), source);
}

function writeVersion(f, source) {
  fs.mkdirSync(path.join(f.app, 'src'), { recursive: true });
  fs.writeFileSync(path.join(f.app, 'src', 'version.mjs'), source);
}

function guardedPreload(f) {
  const log = path.join(f.root, 'forbidden-effects.jsonl');
  const preload = path.join(f.root, 'effect-guard.mjs');
  fs.writeFileSync(preload, [
    "import fs from 'node:fs';",
    "import fsp from 'node:fs/promises';",
    "import cp from 'node:child_process';",
    "import net from 'node:net';",
    "import tls from 'node:tls';",
    "import http from 'node:http';",
    "import https from 'node:https';",
    "import { fileURLToPath } from 'node:url';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const output = ' + JSON.stringify(log) + ';',
    'const append = fs.appendFileSync.bind(fs);',
    'let logging = false;',
    "function deny(kind) { if (!logging) { logging = true; try { append(output, JSON.stringify({kind})+'\\n'); } finally { logging = false; } } throw new Error('Forbidden check fixture effect'); }",
    "function profilePath(value) { if (value instanceof URL) value = fileURLToPath(value); if (Buffer.isBuffer(value)) value=value.toString(); return typeof value === 'string' && value.replace(/\\\\/g,'/').toLowerCase().includes('/.nomera-shift'); }",
    "for (const name of ['readFileSync','readFile','existsSync','accessSync','access','statSync','stat','lstatSync','lstat']) {",
    '  const original = fs[name].bind(fs);',
    "  fs[name] = function(file, ...args) { if (!logging && profilePath(file)) return deny('profile:' + name); return original(file, ...args); };",
    '}',
    "for (const name of ['writeFileSync','appendFileSync','mkdirSync','renameSync','unlinkSync','rmSync','writeFile','appendFile','mkdir','rename','unlink','rm']) {",
    '  const original = fs[name].bind(fs);',
    "  fs[name] = function(...args) { if (!logging) return deny('write:' + name); return original(...args); };",
    '}',
    "for (const name of ['openSync','open']) {",
    '  const original = fs[name].bind(fs);',
    "  fs[name] = function(file, flags, ...args) { if (!logging && profilePath(file)) return deny('profile:' + name); const writes = typeof flags === 'string' ? /[wa+]/.test(flags) : (flags & (fs.constants.O_WRONLY|fs.constants.O_RDWR|fs.constants.O_CREAT)); if (!logging && writes) return deny('write:' + name); return original(file, flags, ...args); };",
    '}',
    "for (const name of ['readFile','access','stat','lstat','open']) {",
    '  const original = fsp[name].bind(fsp);',
    "  fsp[name] = function(file, ...args) { if (profilePath(file)) return deny('profile:promise-' + name); return original(file, ...args); };",
    '}',
    "for (const name of ['writeFile','appendFile','mkdir','rename','unlink','rm']) fsp[name] = function() { return deny('write:promise-' + name); };",
    "for (const name of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork']) cp[name] = function() { return deny('process:' + name); };",
    "for (const [module, names] of [[net,['connect','createConnection','createServer']],[tls,['connect','createServer']],[http,['request','get','createServer']],[https,['request','get','createServer']]])",
    "  for (const name of names) module[name] = function() { return deny('network:' + name); };",
    "globalThis.fetch = function() { return deny('network:fetch'); };",
    'syncBuiltinESMExports();',
  ].join('\n') + '\n');
  return { preload, log };
}

test('actual published runtime check exits with open stdin without profile, helper, write or network effects', { timeout: 60000 }, async t => {
  const f = fresh('actual-check');
  fs.mkdirSync(path.join(f.cwd, '.nomera-shift'));
  fs.writeFileSync(path.join(f.cwd, '.nomera-shift', 'profile.json'), JSON.stringify({ privateValue: marker }));
  const guard = guardedPreload(f);
  const before = tree(f.cwd);
  const result = await invoke(f, ['--check'], { bin: candidateBin, preload: guard.preload });
  const events = fs.existsSync(guard.log) ? fs.readFileSync(guard.log, 'utf8') : '';
  assert.equal(events, '', 'Check attempted an observable forbidden effect');
  const value = checkResult(result, { ok: true, state: 'imported' });
  assert.deepEqual(tree(f.cwd), before);
  noEcho(result.stdout, [marker, f.cwd, f.root, repo]);
  t.diagnostic('MCP_CHECK_ACTUAL ' + JSON.stringify({
    nodeVersion: originalRuntime, candidateBinSha256: baseline.candidateBin,
    stdoutBytes: Buffer.byteLength(result.stdout), runtimeState: value.runtime.state,
    response: value, stdinEndedByHarness: false, forbiddenEffectCount: 0,
  }));
});

test('isolated complete runtime passes before the copied core internal member is removed', { timeout: 60000 }, async t => {
  const f = fresh('incomplete-core');
  const before = await invoke(f, ['--check']);
  checkResult(before, { ok: true, state: 'imported' });
  const relative = path.join('node_modules', '@modelcontextprotocol', 'core', 'dist', 'internal.mjs');
  const member = confinedExisting(f.app, relative);
  const memberHash = fileHash(member);
  fs.unlinkSync(member);
  assert.ok(!fs.existsSync(member));
  const after = await invoke(f, ['--check']);
  const value = checkResult(after, { ok: false, state: 'unavailable', code: 'MCP_SDK_UNAVAILABLE' });
  noEcho(after.stdout, [marker, f.app, member, repo, 'ERR_MODULE_NOT_FOUND', 'node:internal']);
  assert.equal(fileHash(workingCore), baseline.workingCore);
  t.diagnostic('MCP_CHECK_ARCHIVE ' + JSON.stringify({
    seedKind: archive === undefined ? 'checkout-copy' : 'declared-archive',
    archivePath: archive ?? null, archiveSha256: baseline.archive ?? null,
    candidateBinSha256: baseline.candidateBin, removedRelativePath: relative.replace(/\\/g, '/'),
    removedMemberSha256: memberHash, positiveExitCode: before.code,
    missingMemberExitCode: after.code, missingMemberCode: value.error.code,
    completeResponse: JSON.parse(before.stdout), missingMemberResponse: value,
    stdoutBytes: Buffer.byteLength(after.stdout), workingCoreUnchanged: true,
  }));
});

test('generic adapter import failures produce safe check JSON without exception or path disclosure', { timeout: 60000 }, async () => {
  const f = fresh('import-failure');
  writeAdapter(f, 'throw new Error(' + JSON.stringify(marker + ':' + f.app) + ');\n');
  const result = await invoke(f, ['--check']);
  checkResult(result, { ok: false, state: 'unavailable', code: 'MCP_RUNTIME_IMPORT_FAILED' });
  noEcho(result.stdout, [marker, f.app, 'Error:', 'node:internal']);
});

test('required adapter exports must be callable and are never invoked by a successful check', { timeout: 60000 }, async () => {
  const f = fresh('exports');
  for (const source of [
    'export const createReadOnlyServer = 0; export function startReadOnlyStdio() {}\n',
    'export function createReadOnlyServer() {} export const startReadOnlyStdio = null;\n',
  ]) {
    writeAdapter(f, source);
    checkResult(await invoke(f, ['--check']), { ok: false, state: 'unavailable', code: 'MCP_RUNTIME_EXPORT_INVALID' });
  }
  const invoked = path.join(f.root, 'factory-invoked.txt');
  writeAdapter(f, [
    "import fs from 'node:fs';",
    'const output = ' + JSON.stringify(invoked) + ';',
    "function forbidden() { fs.writeFileSync(output,'called'); throw new Error('Factory must not run'); }",
    'export const createReadOnlyServer = forbidden;',
    'export const startReadOnlyStdio = forbidden;',
  ].join('\n') + '\n');
  checkResult(await invoke(f, ['--check']), { ok: true, state: 'imported' });
  assert.ok(!fs.existsSync(invoked));
});

test('optional VERSION failure or invalid metadata reports null without hiding a successful adapter import', { timeout: 60000 }, async () => {
  const f = fresh('version-metadata');
  // This controlled adapter is independently importable. The real adapter's
  // own VERSION dependency would correctly fail if that same module threw.
  writeAdapter(f, 'export function createReadOnlyServer() {} export function startReadOnlyStdio() {}\n');
  for (const source of [
    'throw new Error(' + JSON.stringify(marker + ':' + f.app) + ');\n',
    'export const VERSION = ' + JSON.stringify(marker + '/invalid version') + ';\n',
    'export const VERSION = ' + JSON.stringify('A'.repeat(97)) + ';\n',
  ]) {
    writeVersion(f, source);
    const result = await invoke(f, ['--check']);
    checkResult(result, { ok: true, state: 'imported', version: null });
    noEcho(result.stdout, [marker, f.app, 'A'.repeat(97)]);
  }
});

test('mixed check flags reject before import while help and ordinary missing-project startup stay dependency-free', { timeout: 60000 }, async () => {
  const f = fresh('argument-boundary', { entryOnly: true });
  const privatePath = path.join(f.cwd, marker);
  for (const argv of [
    ['--check', '--project', privatePath],
    ['--project', privatePath, '--check'],
    ['--project', '--check'],
    ['--check', '--help'],
    ['--check', '--check'],
    ['--check=1'],
  ]) {
    const result = await invoke(f, argv);
    assert.equal(result.code, 1);
    assert.equal(result.stdout, '');
    const error = JSON.parse(result.stderr);
    assert.equal(error.error.code, 'MCP_ARGUMENTS_INVALID');
    noEcho(result.stderr, [marker, privatePath, f.app]);
    assert.ok(Buffer.byteLength(result.stderr) <= 2048);
  }
  const help = await invoke(f, ['--help']);
  assert.equal(help.code, 0);
  assert.equal(help.stderr, '');
  assert.match(help.stdout, /--check/);
  assert.match(help.stdout, /--project/);
  const missing = await invoke(f, []);
  assert.equal(missing.code, 1);
  assert.equal(missing.stdout, '');
  assert.deepEqual(JSON.parse(missing.stderr), {
    ok: false, error: { code: 'MCP_PROJECT_REQUIRED', message: 'Start nomera-shift-mcp with --project PATH.' },
  });
});

test('simulated unsupported version is rejected before optional metadata and adapter import tripwires', { timeout: 60000 }, async t => {
  const f = fresh('simulated-version', { entryOnly: true });
  const imported = path.join(f.root, 'unexpected-import.txt');
  const tripwire = "import fs from 'node:fs'; fs.writeFileSync(" + JSON.stringify(imported) + ",'imported');\n";
  writeVersion(f, tripwire + "export const VERSION = 'should-not-load';\n");
  writeAdapter(f, tripwire + 'export function createReadOnlyServer() {} export function startReadOnlyStdio() {}\n');
  const presentedVersion = 'v23.99.0';
  const preload = path.join(f.root, 'simulate-node-version.mjs');
  fs.writeFileSync(preload, "Object.defineProperty(process,'version',{value:" + JSON.stringify(presentedVersion) + ",configurable:true});\n");
  const result = await invoke(f, ['--check'], { preload });
  checkResult(result, {
    ok: false, state: 'not-checked', code: 'MCP_NODE_UNSUPPORTED',
    version: null, nodeVersion: presentedVersion, supported: false,
  });
  assert.ok(!fs.existsSync(imported));
  t.diagnostic('MCP_CHECK_SIMULATION ' + JSON.stringify({
    actualExecutionRuntime: originalRuntime, presentedVersion,
    actualOlderNodeExecuted: false, importTripwireObserved: false,
    response: JSON.parse(result.stdout),
    purpose: 'Controlled process.version branch simulation only',
  }));
});

test('ordinary explicit-project startup still exits cleanly on EOF without state writes', { timeout: 60000 }, async () => {
  const f = fresh('normal-eof');
  const project = path.join(f.root, 'project');
  fs.mkdirSync(path.join(project, '.nomera-shift'), { recursive: true });
  fs.mkdirSync(path.join(project, 'src'));
  fs.writeFileSync(path.join(project, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, projectId: 'check-eof-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(f.root, 'absent-helper.exe'), helperSha256: '0'.repeat(64) },
    artifactRoots: ['absent-artifacts'],
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: { allowWaitRelease: false }, sourceRead: { roots: ['src'] },
  }, null, 2) + '\n');
  const before = tree(project);
  const result = await invoke(f, ['--project', project], { endInput: true });
  assert.equal(result.code, 0);
  assert.equal(result.signal, null);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  assert.deepEqual(tree(project), before);
});
