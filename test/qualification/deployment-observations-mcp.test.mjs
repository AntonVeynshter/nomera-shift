// Focused deployment-observation consumer qualification. All profile, manifest,
// installed and source paths below belong to the synthetic owned fixture.
// Selected version scalars and relative discrepancy paths are public metadata;
// ignored manifest fields and file bodies are not response fields.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createReadOnlyServer, createCallerBoundServer } from '../../src/mcp-server.mjs';
import { VERSION } from '../../src/version.mjs';

const TOOL = 'shift_deployments';
const PROJECT = 'deployment-observations-mcp';
const PRIVATE = 'SYNTHETIC_PRIVATE_DEPLOYMENT_5774';
const ID = 'Deployment.' + 'A'.repeat(85);
const NO_SOURCE_ID = 'legacy-no-source';
const RELATIVE = 'published/\u0416-\u{1f600}.txt';
const DECLARED_VERSION = 'Intentionally published "release" \\ \u0416\u{1f600}';
const ACTOR = Object.freeze({
  sessionUuid: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', name: 'Deployment observations fixture caller',
});
const SOURCE_TOOLS = [
  'shift_doctor', 'shift_source_read', 'shift_source_list', 'shift_source_find', 'shift_source_paths',
];
const ORDINARY_TOOLS = [
  'shift_doctor',
  'shift_source_read',
  'shift_source_list',
  'shift_source_find',
  'shift_source_paths',
  'shift_roles_list',
  'shift_roles_show',
  'shift_roles_next',
  'shift_usage_status',
  'shift_usage_summary',
  'shift_usage_page',
  'shift_usage_compare',
  'shift_tasks_list',
  'shift_agents_census',
  'shift_game_capabilities',
  'shift_tasks_show',
  'shift_requests_show',
  'shift_history',
  'shift_command_check',
  'shift_deployments',
  'shift_tasks_next',
  'shift_tasks_acceptance',
  'shift_tasks_text',
  'shift_details_show',
];
const CALLER_TOOLS = [
  'shift_doctor',
  'shift_source_read',
  'shift_source_list',
  'shift_source_find',
  'shift_source_paths',
  'shift_roles_list',
  'shift_roles_show',
  'shift_roles_next',
  'shift_usage_status',
  'shift_usage_summary',
  'shift_usage_page',
  'shift_usage_compare',
  'shift_tasks_list',
  'shift_agents_census',
  'shift_game_capabilities',
  'shift_tasks_show',
  'shift_requests_show',
  'shift_history',
  'shift_command_check',
  'shift_deployments',
  'shift_tasks_next',
  'shift_tasks_acceptance',
  'shift_tasks_text',
  'shift_details_show',
  'shift_blockers',
  'shift_changes',
  'shift_brief',
  'shift_game_execute',
  'shift_game_details',
  'shift_game_checkpoint_create',
  'shift_game_image_output',
  'shift_outbox_list',
  'shift_outbox_show',
  'shift_outbox_send',
  'shift_usage_export',
  'shift_usage_import',
  'shift_tasks_edit',
  'shift_tasks_close_as_not_relevant',
  'shift_tasks_release',
  'shift_tasks_takeover',
  'shift_tasks_reopen',
  'shift_tasks_comment',
  'shift_tasks_renew',
  'shift_tasks_bind_resource',
  'shift_tasks_author_accept',
  'shift_tasks_transfer',
  'shift_tasks_reassign',
  'shift_tasks_question_read',
  'shift_tasks_question_resolve',
  'shift_tasks_claim',
  'shift_tasks_create',
  'shift_tasks_finish',
  'shift_tasks_review',
  'shift_tasks_resume',
  'shift_tasks_wait',
  'shift_roles_join',
  'shift_tasks_start',
  'shift_tasks_verify',
  'shift_roles_policy_update',
  'shift_roles_policy_seed',
  'shift_roles_update',
  'shift_roles_create',
  'shift_roles_retire',
  'shift_release_prepare',
  'shift_release_status',
  'shift_source_check',
  'shift_delivery_details',
];
const FIXED = {
  MCP_INPUT_INVALID: 'The tool arguments do not match its closed input schema.',
  MCP_TOOL_NOT_FOUND: 'This MCP server does not provide the requested tool.',
  MCP_PROJECT_CHANGED: 'The selected project identity changed. Restart the server for the intended project.',
  MCP_OUTPUT_TOO_LARGE: 'A complete result item cannot fit the MCP output budget.',
  DEPLOYMENT_NOT_CONFIGURED: 'The selected project has no configured deployment with that ID.',
  DEPLOYMENT_PROFILE_INVALID: 'The selected deployment configuration is invalid.',
  DEPLOYMENT_ROOT_INVALID: 'The configured deployment root is invalid.',
  DEPLOYMENT_MANIFEST_INVALID: 'The configured deployment manifest is invalid.',
  DEPLOYMENT_MANIFEST_MISMATCH: 'The deployment manifest no longer matches its project-pinned digest.',
  DEPLOYMENT_MEMBER_INVALID: 'The selected manifest contains an invalid file path.',
  DEPLOYMENT_MEMBER_DUPLICATE: 'The selected manifest contains duplicate or colliding file paths.',
  DEPLOYMENT_CHANGED: 'The selected deployment files changed during the observation.',
  DEPLOYMENT_SOURCE_NOT_CONFIGURED: 'The selected deployment has no configured source tree to compare.',
  DEPLOYMENT_UNAVAILABLE: 'The configured deployment could not be inspected.',
};
const CLIENT_INFO = { name: 'deployment-observations-consumer', version: '1' };
const SERVER_INFO = { name: 'nomera-shift-mcp', version: VERSION };
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const sha = value => createHash('sha256').update(value).digest('hex');
const textResult = (value, isError = false) => ({
  content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError ? { isError: true } : {}),
});
const modernFrame = (result, id) => ({
  jsonrpc: '2.0', id, result: { ...result, resultType: 'complete',
    _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO } },
});
const normalized = file => typeof file !== 'string' ? null
  : process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);

function fixture(t) {
  const selected = process.env.NOMERA_SHIFT_TEST_ROOT;
  assert.ok(typeof selected === 'string' && path.isAbsolute(selected),
    'The operator must provide an owned absolute NOMERA_SHIFT_TEST_ROOT.');
  const parent = fs.realpathSync.native(selected);
  assert.equal(normalized(parent), normalized(fs.realpathSync.native(os.tmpdir())),
    'TMPDIR/TEMP/TMP and NOMERA_SHIFT_TEST_ROOT must select the same owned parent.');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'deployment-observations-')));
  const cleanups = [], inspectorKey = 'deployment-observations-inspector:' + root;
  const inspectorState = { calls: 0 };
  globalThis[Symbol.for(inspectorKey)] = inspectorState;
  t.after(async () => {
    const errors = [];
    for (const close of cleanups.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    delete globalThis[Symbol.for(inspectorKey)];
    try { fs.rmSync(root, { recursive: true, force: true }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Owned deployment-observations cleanup failed.');
  });
  const projectRoot = path.join(root, 'ordinary'), sourceRoot = path.join(root, 'source-only');
  const installedRoot = path.join(projectRoot, 'installed'), sourceTreeRoot = path.join(projectRoot, 'source');
  const dbPath = path.join(projectRoot, '.nomera-shift', 'coordination.sqlite');
  fs.mkdirSync(dbPath, { recursive: true });
  fs.writeFileSync(path.join(dbPath, 'sentinel.txt'), 'Synthetic store boundary; never read.\n', { flag: 'wx' });
  fs.mkdirSync(path.join(sourceRoot, '.nomera-shift'), { recursive: true });
  const helper = path.join(root, 'synthetic-helper.exe');
  const helperBytes = Buffer.from('Synthetic helper locator; never read or execute.\n');
  fs.writeFileSync(helper, helperBytes, { flag: 'wx' });
  const inspector = path.join(projectRoot, 'inspector.mjs');
  fs.writeFileSync(inspector, 'const state = globalThis[Symbol.for(' + JSON.stringify(inspectorKey) + ')];\n' +
    'if (state) state.calls++;\nthrow new Error("Deployment observations must not import an inspector.");\n', { flag: 'wx' });
  const members = new Map([
    [RELATIVE, Buffer.from(PRIVATE + ' selected Unicode file \u0416\u{1f600}\n')],
    ['alpha.txt', Buffer.from(PRIVATE + ' selected ASCII file\n')],
    ['empty.bin', Buffer.alloc(0)],
  ]);
  const rows = [...members].map(([ref, content]) => ({ path: ref, bytes: content.length, sha256: sha(content) }));
  const installedFiles = new Map(), sourceFiles = new Map();
  for (const [treeRoot, files] of [[installedRoot, installedFiles], [sourceTreeRoot, sourceFiles]]) {
    for (const [ref, content] of members) {
      const file = path.join(treeRoot, ...ref.split('/'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content, { flag: 'wx' });
      files.set(ref, file);
    }
    fs.writeFileSync(path.join(treeRoot, 'unlisted.txt'), PRIVATE + ' unselected extra file.\n', { flag: 'wx' });
  }
  const manifestFile = path.join(projectRoot, 'manifests', 'deployment.json');
  fs.mkdirSync(path.dirname(manifestFile), { recursive: true });
  const document = { files: rows.map(row => ({ ...row, unusedNote: PRIVATE })),
    versions: { release: DECLARED_VERSION, build: 7 }, unusedNote: PRIVATE };
  const manifestBytes = Buffer.from(JSON.stringify(document) + '\n'), manifestSha256 = sha(manifestBytes);
  fs.writeFileSync(manifestFile, manifestBytes, { flag: 'wx' });
  const manifest = { path: 'manifests/deployment.json', sha256: manifestSha256,
    versions: { release: '/versions/release', build: '/versions/build', absent: '/versions/absent' } };
  const profile = { schemaVersion: 1, projectId: PROJECT,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: helper, helperSha256: sha(helperBytes) },
    artifactRoots: ['missing-artifacts'], runner: { module: 'inspector.mjs' },
    deployments: {
      [ID]: { root: 'installed', sourceRoot: 'source', manifest },
      [NO_SOURCE_ID]: { root: 'installed', manifest },
    } };
  const profileFile = path.join(projectRoot, '.nomera-shift', 'profile.json');
  const profileBytes = Buffer.from(JSON.stringify(profile) + '\n');
  fs.writeFileSync(profileFile, profileBytes, { flag: 'wx' });
  fs.writeFileSync(path.join(sourceRoot, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, kind: 'source-only', projectId: 'deployment-observations-source-only',
  }) + '\n', { flag: 'wx' });
  assert.equal(ID.length, 96);
  return { root, projectRoot, sourceRoot, installedRoot, sourceTreeRoot, dbPath, helper,
    inspector, inspectorState, members, rows, installedFiles, sourceFiles,
    manifestFile, manifestBytes, manifestSha256, profile, profileFile, profileBytes, cleanups,
    totalBytes: rows.reduce((sum, row) => sum + row.bytes, 0),
    detailsPath: path.join(projectRoot, '.nomera-shift', 'details'),
    operationsPath: path.join(projectRoot, '.nomera-shift', 'operations'),
    missingArtifacts: path.join(projectRoot, 'missing-artifacts') };
}

function prohibitProcesses() {
  const names = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const originals = new Map(names.map(name => [name, childProcess[name]]));
  const calls = [];
  let restored = false;
  for (const name of names) childProcess[name] = () => {
    calls.push(name); throw new Error('Deployment observations must not start any process.');
  };
  syncBuiltinESMExports();
  return { calls, restore() {
    if (restored) return;
    restored = true;
    for (const [name, original] of originals) childProcess[name] = original;
    syncBuiltinESMExports();
  } };
}

function guardFiles(f) {
  const readNames = ['lstatSync', 'statSync', 'existsSync', 'openSync', 'readFileSync',
    'readdirSync', 'realpathSync', 'readSync', 'closeSync'];
  const writeNames = ['writeFileSync', 'appendFileSync', 'writeSync', 'writevSync', 'truncateSync', 'ftruncateSync',
    'mkdirSync', 'mkdtempSync', 'renameSync', 'unlinkSync', 'rmSync', 'rmdirSync', 'linkSync', 'symlinkSync',
    'copyFileSync', 'cpSync', 'chmodSync', 'fchmodSync', 'chownSync', 'fchownSync', 'utimesSync', 'futimesSync',
    'fsyncSync', 'fdatasyncSync', 'createWriteStream',
    'writeFile', 'appendFile', 'write', 'writev', 'truncate', 'ftruncate', 'mkdir', 'mkdtemp',
    'rename', 'unlink', 'rm', 'rmdir', 'link', 'symlink', 'copyFile', 'cp', 'chmod', 'chown', 'utimes'];
  const originals = new Map([...new Set([...readNames, ...writeNames])]
    .filter(name => typeof fs[name] === 'function').map(name => [name, fs[name]]));
  const promiseNames = ['writeFile', 'appendFile', 'truncate', 'mkdir', 'mkdtemp', 'rename', 'unlink',
    'rm', 'rmdir', 'link', 'symlink', 'copyFile', 'cp', 'chmod', 'chown', 'utimes'];
  const promises = fs.promises;
  const promiseOriginals = new Map(promiseNames.filter(name => typeof promises[name] === 'function')
    .map(name => [name, promises[name]]));
  const denied = [f.dbPath, f.detailsPath, f.operationsPath, f.helper, f.inspector, f.missingArtifacts].map(normalized);
  const installed = new Set([...f.installedFiles.values()].map(normalized));
  const source = new Set([...f.sourceFiles.values()].map(normalized));
  const manifest = normalized(f.manifestFile), profile = normalized(f.profileFile);
  const installedRoot = normalized(f.installedRoot), sourceRoot = normalized(f.sourceTreeRoot);
  const opened = new Map(), forbidden = [];
  const stats = { manifestOpens: 0, manifestBytes: 0, installedOpens: 0, installedBytes: 0,
    sourceOpens: 0, sourceBytes: 0, profileOpens: 0, profileBytes: 0, dbPathMetadataChecks: 0 };
  let active = false, restored = false, view = null;
  const fail = name => { forbidden.push(name); throw new Error('Forbidden deployment-observation I/O: ' + name); };
  const within = (file, root) => file && (file === root || file.startsWith(root + path.sep));
  const classify = file => file === manifest ? 'manifest' : installed.has(file) ? 'installed'
    : source.has(file) ? 'source' : file === profile ? 'profile' : null;
  const writing = flags => typeof flags === 'string' ? flags !== 'r' && flags !== 'rs'
    : typeof flags === 'number' && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR |
      fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND)) !== 0;
  function checkPath(name, file) {
    const resolved = normalized(file);
    if (resolved && denied.some(target => within(resolved, target))) return fail(name + ':protected-fixture-path');
    if (active) {
      const tree = within(resolved, installedRoot) ? 'installed' : within(resolved, sourceRoot) ? 'source' : null;
      if (view === 'list' && (resolved === manifest || tree) ||
          view === 'show' && tree || view === 'verify' && tree === 'source')
        return fail(name + ':outside-selected-view');
      if (tree && name === 'readdirSync') return fail('extra-tree-enumeration');
      if (tree && ['openSync', 'readFileSync'].includes(name) && !installed.has(resolved) && !source.has(resolved))
        return fail('unselected-file-content');
    }
    return resolved;
  }
  for (const [name, original] of originals) {
    fs[name] = function (file, ...args) {
      if (active && writeNames.includes(name)) return fail(name);
      if (name === 'readSync') {
        const count = original.call(fs, file, ...args), kind = opened.get(file);
        if (active && kind && count > 0) stats[kind + 'Bytes'] += count;
        return count;
      }
      if (name === 'closeSync') {
        try { return original.call(fs, file, ...args); }
        finally { opened.delete(file); }
      }
      const resolved = normalized(file);
      if (active && name === 'openSync' && writing(args[0])) return fail('openSync:write');
      if (name === 'lstatSync' && resolved === normalized(f.dbPath)) {
        stats.dbPathMetadataChecks++;
        const stat = original.call(fs, file, ...args);
        assert.equal(stat.isDirectory(), true);
        return stat;
      }
      checkPath(name, file);
      if (name === 'openSync') {
        const descriptor = original.call(fs, file, ...args);
        if (active) {
          const kind = classify(resolved); opened.set(descriptor, kind);
          if (kind) stats[kind + 'Opens']++;
        }
        return descriptor;
      }
      return original.call(fs, file, ...args);
    };
    if (name === 'realpathSync') fs[name].native = function (file, ...args) {
      checkPath('realpathSync.native', file);
      return original.native.call(fs, file, ...args);
    };
  }
  for (const [name, original] of promiseOriginals) promises[name] = function (...args) {
    if (active) return fail('promises.' + name);
    return original.apply(this, args);
  };
  syncBuiltinESMExports();
  return {
    forbidden, snapshot: () => ({ ...stats }),
    begin(selectedView) { assert.equal(active, false); assert.equal(opened.size, 0); active = true; view = selectedView; },
    end() { active = false; view = null; assert.equal(opened.size, 0, 'Every producer file descriptor must close.'); },
    restore() {
      if (restored) return;
      restored = true; active = false; view = null;
      for (const [name, original] of originals) fs[name] = original;
      for (const [name, original] of promiseOriginals) promises[name] = original;
      syncBuiltinESMExports();
    },
  };
}
async function withoutProjectReads(f, operation) {
  const names = ['lstatSync', 'statSync', 'openSync', 'readFileSync', 'readdirSync', 'realpathSync'];
  const originals = new Map(names.map(name => [name, fs[name]]));
  const reads = [], root = normalized(f.root);
  const wrap = (name, original) => function (file, ...args) {
    const resolved = normalized(file);
    if (resolved && (resolved === root || resolved.startsWith(root + path.sep))) {
      reads.push(name); throw new Error('Closed or hidden deployment arguments reached project I/O.');
    }
    return original.call(fs, file, ...args);
  };
  for (const [name, original] of originals) {
    fs[name] = wrap(name, original);
    if (name === 'realpathSync') fs[name].native = wrap('realpathSync.native', original.native);
  }
  syncBuiltinESMExports();
  try { await operation(); assert.deepEqual(reads, []); }
  finally {
    for (const [name, original] of originals) fs[name] = original;
    syncBuiltinESMExports();
  }
}
async function withProfile(f, value, operation) {
  fs.writeFileSync(f.profileFile, JSON.stringify(value) + '\n');
  try { return await operation(); }
  finally { fs.writeFileSync(f.profileFile, f.profileBytes); }
}
function tree(root) {
  const rows = [];
  function walk(directory) {
    for (const name of fs.readdirSync(directory).sort()) {
      const full = path.join(directory, name), stat = fs.lstatSync(full);
      const relative = path.relative(root, full).split(path.sep).join('/');
      assert.equal(stat.isSymbolicLink(), false);
      if (stat.isDirectory()) { rows.push({ path: relative, type: 'directory' }); walk(full); }
      else { assert.equal(stat.isFile(), true); const value = fs.readFileSync(full);
        rows.push({ path: relative, type: 'file', bytes: value.length, sha256: sha(value) }); }
    }
  }
  walk(root);
  return rows;
}
async function deadline(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Deployment observations fixture operation timed out.')), 15000);
    })]);
  } finally { clearTimeout(timer); }
}

// Current qualified official connector pattern, not an imported test module.
// Raw modern requests retain the official Client's per-message negotiation data.
async function connect(server, era) {
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const incoming = [], outgoing = [], manual = new Map();
  const observed = new Proxy(wire, {
    set(target, property, value) {
      if (property === 'onmessage') {
        target.onmessage = (message, ...rest) => {
          incoming.push(structuredClone(message));
          if (manual.has(message.id)) {
            manual.get(message.id)(message); manual.delete(message.id); return;
          }
          return value?.(message, ...rest);
        };
      } else Reflect.set(target, property, value, target);
      return true;
    },
    get(target, property) {
      if (property === 'send') return (...args) => {
        outgoing.push(structuredClone(args[0])); return target.send(...args);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const options = { capabilities: {} };
  if (era === 'modern') options.versionNegotiation = { mode: { pin: '2026-07-28' } };
  const client = new Client(CLIENT_INFO, options);
  let serving, closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { await deadline(client.close()); }
    finally {
      try { if (serving) await deadline(serving.close()); else await deadline(server.close()); }
      finally { try { await wire.close(); } finally { await serverWire.close(); } }
    }
  };
  try {
    serving = await serveStdio(() => server, { transport: serverWire });
    await deadline(client.connect(observed));
    const negotiatedEra = client.getProtocolEra();
    assert.equal(negotiatedEra, era);
    let protocolVersion;
    if (era === 'modern') {
      const discovery = outgoing.find(message => message.method === 'server/discover');
      assert.ok(discovery);
      assert.equal(discovery.params?._meta?.['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
      const response = incoming.find(message => message.id === discovery.id);
      assert.equal(response?.error, undefined);
      assert.ok(response?.result?.supportedVersions.includes('2026-07-28'));
      assert.equal(response.result.resultType, 'complete');
      assert.deepEqual(response.result._meta?.['io.modelcontextprotocol/serverInfo'], SERVER_INFO);
      protocolVersion = client.getNegotiatedProtocolVersion();
      assert.equal(protocolVersion, '2026-07-28');
      assert.equal(outgoing.some(message => message.method === 'initialize'), false);
    } else {
      const response = incoming.find(message => message.result?.serverInfo &&
        typeof message.result.protocolVersion === 'string');
      assert.ok(response);
      protocolVersion = response.result.protocolVersion;
      assert.equal(protocolVersion, '2025-11-25');
      assert.deepEqual(response.result.serverInfo, SERVER_INFO);
    }
    const inspect = frame => {
      assert.equal(frame.error, undefined);
      const raw = frame.result;
      assert.equal(raw.content.length, 1);
      assert.deepEqual(Object.keys(raw.content[0]).sort(), ['text', 'type']);
      assert.equal(raw.content[0].type, 'text');
      assert.equal(Object.hasOwn(raw, 'structuredContent'), false);
      if (era === 'modern') {
        assert.equal(raw.resultType, 'complete');
        assert.deepEqual(raw._meta?.['io.modelcontextprotocol/serverInfo'], SERVER_INFO);
      } else {
        assert.equal(Object.hasOwn(raw, 'resultType'), false);
        assert.equal(raw._meta?.['io.modelcontextprotocol/serverInfo'], undefined);
      }
      const neutral = { content: raw.content,
        ...(Object.hasOwn(raw, 'isError') ? { isError: raw.isError } : {}) };
      assert.ok(bytes(neutral) <= 1792);
      assert.ok(bytes(frame) <= 2048, 'This selected actual-ID frame must fit.');
      assert.ok(bytes(modernFrame(neutral, frame.id)) <= 2048);
      assert.equal(JSON.stringify(frame).includes(PRIVATE), false);
      return { payload: JSON.parse(raw.content[0].text), frame, neutral,
        neutralBytes: bytes(neutral), frameBytes: bytes(frame) };
    };
    const call = async (name, args = {}) => {
      const start = incoming.length;
      const value = await deadline(client.callTool({ name, arguments: args }));
      const frame = incoming.slice(start).findLast(message => Array.isArray(message.result?.content));
      assert.ok(frame);
      assert.deepEqual(value.content, frame.result.content);
      assert.equal(value.isError ?? false, frame.result.isError ?? false);
      return inspect(frame);
    };
    const callFrameWithId = async (name, args, id) => {
      const pending = new Promise(resolve => manual.set(id, resolve));
      try {
        let request = { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } };
        if (era === 'modern') {
          const template = outgoing.findLast(message => message.method === 'tools/call');
          assert.ok(template?.params?._meta);
          request = { ...structuredClone(template), id,
            params: { ...structuredClone(template.params), name, arguments: args } };
          assert.equal(request.params._meta['io.modelcontextprotocol/protocolVersion'], protocolVersion);
          assert.deepEqual(request.params._meta['io.modelcontextprotocol/clientInfo'], CLIENT_INFO);
        }
        await observed.send(request);
        const frame = await deadline(pending);
        assert.equal(frame.id, id);
        return frame;
      } finally { manual.delete(id); }
    };
    const callWithId = async (name, args, id) => inspect(await callFrameWithId(name, args, id));
    const catalogue = async () => {
      const tools = [];
      let cursor, count = 0;
      do {
        assert.ok(count++ < CALLER_TOOLS.length + 1);
        const page = await deadline(client.listTools(cursor === undefined ? {} : { cursor }));
        tools.push(...page.tools); cursor = page.nextCursor;
      } while (cursor !== undefined);
      return tools;
    };
    return { call, callWithId, callFrameWithId, catalogue, close, negotiatedEra, protocolVersion };
  } catch (error) { await close(); throw error; }
}

async function withBytes(file, value, operation) {
  const before = fs.existsSync(file) ? fs.readFileSync(file) : null;
  fs.writeFileSync(file, value);
  try { return await operation(); }
  finally { if (before === null) fs.unlinkSync(file); else fs.writeFileSync(file, before); }
}
async function withoutFile(file, operation) {
  const before = fs.readFileSync(file);
  fs.unlinkSync(file);
  try { return await operation(); }
  finally { fs.writeFileSync(file, before, { flag: 'wx' }); }
}
function expectedList(items = [ID, NO_SOURCE_ID]) {
  return { ok: true, kind: 'deployment-list', projectId: PROJECT,
    items, count: items.length, configurationOnly: true, runtimeObserved: false };
}
function expectedBrief(f, kind) {
  return { ok: true, kind, projectId: PROJECT, deploymentId: ID,
    manifestSha256: f.manifestSha256, files: 3, bytes: f.totalBytes,
    declaredVersions: { release: DECLARED_VERSION, build: 7, absent: null },
    coverage: 'manifest-files-only', extraFilesChecked: false, runtimeObserved: false };
}
function matchingSummary() {
  return { matched: 3, missing: 0, mismatched: 0, firstMismatch: null, matchesManifest: true };
}
function assertValue(observation, expected, { timestamps = false } = {}) {
  assert.equal(observation.frame.result.isError ?? false, expected.ok === false);
  let value = observation.payload;
  if (timestamps) {
    const { startedAt, observedAt, ...fixed } = value;
    for (const instant of [startedAt, observedAt]) {
      assert.equal(typeof instant, 'string');
      assert.ok(Number.isFinite(Date.parse(instant)));
      assert.equal(new Date(Date.parse(instant)).toISOString(), instant);
    }
    value = fixed;
  }
  assert.deepEqual(value, expected);
  assert.equal(Object.hasOwn(observation.payload, 'error'), false,
    'A complete factual mismatch is not an exception envelope.');
  return observation.payload;
}
function assertError(observation, code) {
  assert.equal(typeof FIXED[code], 'string');
  assert.equal(observation.frame.result.isError, true);
  assert.deepEqual(observation.payload, { ok: false, error: { code, message: FIXED[code] } });
}
function escapedIds(value, era) {
  const success = textResult(value), refusal = textResult({ ok: false, error: {
    code: 'MCP_OUTPUT_TOO_LARGE', message: FIXED.MCP_OUTPUT_TOO_LARGE,
  } }, true);
  let fitting, refusing;
  for (let count = 1; count <= 512; count++) {
    const id = 'deployment-frame-' + era + ':' + '"\\\u{1f600}'.repeat(count);
    if (bytes(modernFrame(success, id)) <= 2048) fitting = id;
    else if (bytes(modernFrame(refusal, id)) <= 2048) { refusing = id; break; }
  }
  assert.ok(fitting && refusing, 'Find finite whole-result success/refusal IDs.');
  assert.ok(bytes(success) <= 1792);
  assert.ok(bytes(modernFrame(success, fitting)) <= 2048);
  assert.ok(bytes(modernFrame(success, refusing)) > 2048);
  assert.ok(bytes(modernFrame(refusal, refusing)) <= 2048);
  return { fitting, refusing };
}

for (const era of ['legacy', 'modern']) {
  test('MCP deployment observations: ' + era, { timeout: 45000, concurrency: false }, async t => {
    const f = fixture(t), beforeTree = tree(f.root);
    const processes = prohibitProcesses();
    f.cleanups.push(() => processes.restore());
    const io = guardFiles(f);
    f.cleanups.push(() => io.restore());
    const sessions = [], observations = [];
    const attach = async server => {
      let session;
      f.cleanups.push(async () => {
        if (session) await session.close(); else await deadline(server.close());
      });
      session = await connect(server, era);
      sessions.push(session);
      return session;
    };
    const session = await attach(createReadOnlyServer({ projectPath: f.projectRoot, env: {} }));
    const query = async (selected, args, expected, id) => {
      const before = io.snapshot();
      io.begin(args.view);
      let result;
      try {
        result = id === undefined ? await selected.call(TOOL, args)
          : await selected.callWithId(TOOL, args, id);
      } finally { io.end(); }
      const after = io.snapshot(), delta = Object.fromEntries(Object.keys(before)
        .map(key => [key, after[key] - before[key]]));
      for (const key of ['manifestOpens', 'manifestBytes', 'installedOpens', 'installedBytes', 'sourceOpens', 'sourceBytes'])
        assert.equal(delta[key], expected[key], 'Exact per-request ' + key + '; no reread or unselected tree.');
      assert.deepEqual(processes.calls, []);
      assert.deepEqual(io.forbidden, []);
      assert.equal(f.inspectorState.calls, 0);
      assert.equal(JSON.stringify(result.payload).includes(PRIVATE), false);
      observations.push({ view: args.view, delta, neutralBytes: result.neutralBytes,
        frameBytes: result.frameBytes, resultCode: result.payload.error?.code ?? null,
        factualNegative: result.payload.ok === false && !Object.hasOwn(result.payload, 'error') });
      return result;
    };
    const zero = { manifestOpens: 0, manifestBytes: 0, installedOpens: 0, installedBytes: 0, sourceOpens: 0, sourceBytes: 0 };
    const showReads = { ...zero, manifestOpens: 2, manifestBytes: f.manifestBytes.length * 2 };
    const verifyReads = { ...showReads, installedOpens: 3, installedBytes: f.totalBytes };
    const compareReads = { ...verifyReads, sourceOpens: 3, sourceBytes: f.totalBytes };
    const firstManifestOnly = { ...zero, manifestOpens: 1, manifestBytes: f.manifestBytes.length };

    const catalogueBefore = io.snapshot();
    const tools = await session.catalogue();
    assert.deepEqual(tools.map(tool => tool.name), ORDINARY_TOOLS);
    const descriptor = tools.find(tool => tool.name === TOOL);
    assert.equal(descriptor.inputSchema.type, 'object');
    assert.equal(descriptor.inputSchema.additionalProperties, false);
    assert.deepEqual(descriptor.inputSchema.required, ['view']);
    assert.deepEqual(Object.keys(descriptor.inputSchema.properties), ['view', 'deploymentId']);
    assert.deepEqual(descriptor.inputSchema.properties.view, { enum: ['list', 'show', 'verify', 'compare'] });
    assert.equal(descriptor.inputSchema.properties.deploymentId.type, 'string');
    assert.equal(descriptor.inputSchema.properties.deploymentId.minLength, 1);
    assert.equal(descriptor.inputSchema.properties.deploymentId.maxLength, 96);
    assert.equal(descriptor.inputSchema.properties.deploymentId.pattern, '^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$');
    assert.equal(descriptor.annotations.readOnlyHint, true);
    for (const key of Object.keys(zero)) assert.equal(io.snapshot()[key], catalogueBefore[key]);

    assertValue(await query(session, { view: 'list' }, zero), expectedList());
    await withProfile(f, { ...f.profile, deployments: {} }, async () =>
      assertValue(await query(session, { view: 'list' }, zero), expectedList([])));

    const shown = await query(session, { view: 'show', deploymentId: ID }, showReads);
    const showValue = assertValue(shown, { ...expectedBrief(f, 'deployment-manifest'), filesVerified: false });
    assert.equal(showValue.deploymentId, ID, 'The valid96-character ID is preserved without folding.');
    assert.equal(showValue.declaredVersions.release, DECLARED_VERSION,
      'Intentionally selected declared version text remains metadata.');
    assert.equal(Object.hasOwn(showValue, 'startedAt'), false);

    const verified = { ...expectedBrief(f, 'deployment-verification'),
      status: 'manifest-match', installed: matchingSummary(), filesVerified: true,
      stableObservation: true, atomicSnapshot: false };
    assertValue(await query(session, { view: 'verify', deploymentId: ID }, verifyReads),
      verified, { timestamps: true });
    const compared = { ...expectedBrief(f, 'deployment-comparison'),
      status: 'manifest-match', installed: matchingSummary(), source: matchingSummary(),
      filesVerified: true, stableObservation: true, atomicSnapshot: false };
    assertValue(await query(session, { view: 'compare', deploymentId: ID }, compareReads),
      compared, { timestamps: true });

    const changed = Buffer.from('Different selected content \u0416\u{1f600}\n');
    const firstExpected = f.rows[0];
    const negative = { ...compared, ok: false, status: 'manifest-mismatch',
      installed: { matched: 1, missing: 1, mismatched: 1,
        firstMismatch: { path: RELATIVE, reason: 'content-mismatch',
          expected: { sha256: firstExpected.sha256, bytes: firstExpected.bytes },
          actual: { sha256: sha(changed), bytes: changed.length } },
        matchesManifest: false } };
    await withBytes(f.installedFiles.get(RELATIVE), changed, async () =>
      withoutFile(f.installedFiles.get('alpha.txt'), async () => {
        const result = await query(session, { view: 'compare', deploymentId: ID },
          { ...compareReads, installedOpens: 2, installedBytes: changed.length });
        const value = assertValue(result, negative, { timestamps: true });
        assert.equal(result.frame.result.isError, true);
        assert.equal(value.installed.firstMismatch.path, RELATIVE);
        assert.equal(value.source.matchesManifest, true);
        assert.equal(value.extraFilesChecked, false);
      }));

    assertError(await query(session, { view: 'show', deploymentId: ID.toLowerCase() }, zero),
      'DEPLOYMENT_NOT_CONFIGURED');
    assertError(await query(session, { view: 'compare', deploymentId: NO_SOURCE_ID }, firstManifestOnly),
      'DEPLOYMENT_SOURCE_NOT_CONFIGURED');
    const wrongPin = { ...f.profile, deployments: { ...f.profile.deployments,
      [ID]: { ...f.profile.deployments[ID], manifest: { ...f.profile.deployments[ID].manifest, sha256: '0'.repeat(64) } } } };
    await withProfile(f, wrongPin, async () =>
      assertError(await query(session, { view: 'show', deploymentId: ID }, firstManifestOnly),
        'DEPLOYMENT_MANIFEST_MISMATCH'));
    await withoutFile(f.manifestFile, async () =>
      assertError(await query(session, { view: 'show', deploymentId: ID }, zero), 'DEPLOYMENT_UNAVAILABLE'));

    // All are JSON records, not SDK-level non-record protocol errors. There is
    // no implicit view, ID normalization, colon domain or path/root override.
    const invalid = [
      {}, { view: null }, { view: 'LIST' }, { view: 'future' },
      { view: 'list', deploymentId: ID }, { view: 'list', deploymentId: null },
      { view: 'show' }, { view: 'show', deploymentId: null }, { view: 'verify', deploymentId: '' },
      { view: 'compare', deploymentId: 'x'.repeat(97) }, { view: 'show', deploymentId: 'slot:one' },
      { view: 'verify', deploymentId: ' ' + ID }, { view: 'show', deploymentId: '\u0416' },
      { view: 'list', root: PRIVATE }, { view: 'show', deploymentId: ID, actor: PRIVATE },
      { view: 'list', limit: 1 },
    ];
    await withoutProjectReads(f, async () => {
      for (let index = 0; index < invalid.length; index++)
        assertError(await query(session, invalid[index], zero,
          'invalid-deployments-' + era + '-' + index), 'MCP_INPUT_INVALID');
    });

    const manyIds = Array.from({ length: 128 }, (_, index) => 'D' + String(index).padStart(3, '0') + '-' + 'x'.repeat(91));
    assert.ok(manyIds.every(id => id.length === 96));
    assert.ok(bytes(textResult(expectedList(manyIds))) > 1792);
    const many = { ...f.profile, deployments: Object.fromEntries(manyIds.map(id => [id, {
      root: 'installed', manifest: { path: 'manifests/deployment.json', sha256: f.manifestSha256 },
    }])) };
    assert.ok(Buffer.byteLength(JSON.stringify(many)) < 65536, 'Keep the synthetic profile within its existing bound.');
    await withProfile(f, many, async () =>
      assertError(await query(session, { view: 'list' }, zero), 'MCP_OUTPUT_TOO_LARGE'));

    // The original whole-frame witnesses remain exact, but both IDs now fail
    // protocol admission. The real many-item output refusal above is unchanged.
    const ids = escapedIds(showValue, era);
    let legalId = 'deployment-legal-' + era + ':"\\\u{1f600}';
    while (Buffer.byteLength(JSON.stringify(legalId), 'utf8') < 512) legalId += 'x';
    assert.equal(Buffer.byteLength(JSON.stringify(legalId), 'utf8'), 512);
    const bounded = await query(session, { view: 'show', deploymentId: ID }, showReads, legalId);
    assertValue(bounded, { ...expectedBrief(f, 'deployment-manifest'), filesVerified: false });
    assert.ok(bytes(modernFrame(bounded.neutral, legalId)) <= 2048);
    for (const id of [ids.fitting, ids.refusing, legalId + 'x']) {
      assert.ok(Buffer.byteLength(JSON.stringify(id), 'utf8') > 512);
      await withoutProjectReads(f, async () => {
        const before = io.snapshot();
        io.begin('show');
        let frame;
        try { frame = await session.callFrameWithId(TOOL, { view: 'show', deploymentId: ID }, id); }
        finally { io.end(); }
        assert.equal(frame.jsonrpc, '2.0');
        assert.equal(frame.id, id, 'Protocol refusal preserves the complete original ID.');
        assert.equal(Object.hasOwn(frame, 'result'), false);
        assert.deepEqual(frame.error, {
          code: -32600, message: 'The JSON-RPC request ID exceeds 512 encoded bytes.',
        });
        assert.ok(bytes(frame) <= 2048);
        assert.deepEqual(io.snapshot(), before, 'Refused protocol IDs acquire no deployment or project data.');
        assert.deepEqual(io.forbidden, []);
        assert.deepEqual(processes.calls, []);
        assert.equal(f.inspectorState.calls, 0);
      });
    }

    await withProfile(f, { ...f.profile, projectId: PROJECT + '-changed' }, async () =>
      assertError(await query(session, { view: 'show', deploymentId: ID }, zero), 'MCP_PROJECT_CHANGED'));
    await withProfile(f, { schemaVersion: 1, kind: 'source-only', projectId: PROJECT }, async () =>
      assertError(await query(session, { view: 'show', deploymentId: ID }, zero), 'MCP_PROJECT_CHANGED'));

    let gameCalls = 0;
    const noGame = () => { gameCalls++; throw new Error('Deployment observations must not enter Game.'); };
    const caller = await attach(createCallerBoundServer({ projectPath: f.projectRoot, env: {},
      actor: ACTOR, gameCommand: noGame, gameDetailWriter: noGame, gameDetailReader: noGame }));
    const callerBefore = io.snapshot();
    assert.deepEqual((await caller.catalogue()).map(tool => tool.name),
      CALLER_TOOLS);
    for (const key of Object.keys(zero)) assert.equal(io.snapshot()[key], callerBefore[key]);
    assertValue(await query(caller, { view: 'list' }, zero), expectedList());
    assert.equal(gameCalls, 0);

    const source = await attach(createReadOnlyServer({ projectPath: f.sourceRoot, env: {} }));
    assert.deepEqual((await source.catalogue()).map(tool => tool.name), SOURCE_TOOLS);
    await withoutProjectReads(f, async () =>
      assertError(await query(source, { view: 'compare', deploymentId: ID }, zero), 'MCP_TOOL_NOT_FOUND'));

    const negotiated = sessions.map(item => ({ era: item.negotiatedEra, version: item.protocolVersion }));
    for (const item of [...sessions].reverse()) await item.close();
    assert.deepEqual(processes.calls, []);
    assert.deepEqual(io.forbidden, []);
    assert.equal(gameCalls, 0);
    assert.equal(f.inspectorState.calls, 0);
    const metrics = io.snapshot();
    for (const key of Object.keys(zero))
      assert.equal(metrics[key], observations.reduce((sum, item) => sum + item.delta[key], 0));
    assert.equal(observations.filter(item => item.factualNegative).length, 1);
    io.restore();
    processes.restore();
    assert.deepEqual(tree(f.root), beforeTree);
    t.diagnostic('DEPLOYMENT_OBSERVATIONS_MCP_WIRE ' + JSON.stringify({
      negotiated, toolCalls: observations.length,
      perCall: observations.map(item => ({ view: item.view, ...item.delta,
        resultCode: item.resultCode, factualNegative: item.factualNegative })),
      manifestFileOpens: metrics.manifestOpens, manifestBytesRead: metrics.manifestBytes,
      installedFileOpens: metrics.installedOpens, installedBytesRead: metrics.installedBytes,
      sourceFileOpens: metrics.sourceOpens, sourceBytesRead: metrics.sourceBytes,
      maxNeutralBytes: Math.max(...observations.map(item => item.neutralBytes)),
      maxFrameBytes: Math.max(...observations.map(item => item.frameBytes)),
      dbPathMetadataChecks: metrics.dbPathMetadataChecks,
      realChildExecutions: 0, helperCalls: 0, storeCalls: 0, gameCalls,
      inspectorCalls: f.inspectorState.calls, operationalWrites: 0,
      globalWorkBoundClaim: false, nativeOrRuntimeAcceptanceClaim: false,
      selectedMetadataPreserved: true, arbitraryTextRedactionClaim: false,
    }));
  });
}
