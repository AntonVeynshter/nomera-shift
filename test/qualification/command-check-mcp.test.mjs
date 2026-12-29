// Focused command-check consumer qualification. The real unchanged producer reads
// only owned synthetic approved files; no helper or process transport is permitted.
// A successful observation does not authorize a launch or freeze the filesystem.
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

const TOOL = 'shift_command_check';
const PROJECT = 'p'.repeat(96);
const PRIVATE = 'SYNTHETIC_PRIVATE_COMMAND_CHECK_5774';
const REF = ' commands/ ' + '界'.repeat(78) + 'Жxx.json';
const RESOURCE = 'r'.repeat(128);
const ACTOR = Object.freeze({
  sessionUuid: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', name: 'Command check fixture caller',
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
  LAUNCH_NOT_CONFIGURED: 'The project has no configured local runner for command checking.',
  COMMAND_NOT_APPROVED: 'The project has not approved this exact command specification.',
  COMMAND_APPROVAL_CHANGED: 'The selected command approval changed during the check.',
  COMMAND_CHANGED: 'The command specification no longer matches its approved bytes.',
  COMMAND_INVALID: 'The approved command specification is invalid.',
  COMMAND_RESOURCE_INVALID: 'The command has an invalid resource declaration.',
  COMMAND_INPUT_INVALID: 'The command has an invalid input declaration.',
  COMMAND_RESOURCE_MISMATCH: 'The approved command is bound to a different project resource.',
  COMMAND_INPUT_NOT_FILE: 'A declared command input is not a regular file.',
  COMMAND_INPUT_MISMATCH: 'A declared command input no longer matches its approved pin.',
  COMMAND_INPUT_CHANGED: 'A declared command input changed during the check.',
  RESULT_PREEXISTS: 'A declared output already exists. Preserve it and reconcile the original operation.',
  COMMAND_CHECK_UNAVAILABLE: 'The selected project command files could not be checked.',
};
const CLIENT_INFO = { name: 'command-check-consumer', version: '1' };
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
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'command-check-')));
  const cleanups = [], inspectorKey = 'command-check-inspector:' + root;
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
    if (errors.length) throw new AggregateError(errors, 'Owned command-check cleanup failed.');
  });
  const projectRoot = path.join(root, 'ordinary'), sourceRoot = path.join(root, 'source-only');
  const dbPath = path.join(projectRoot, '.nomera-shift', 'coordination.sqlite');
  fs.mkdirSync(dbPath, { recursive: true });
  fs.writeFileSync(path.join(dbPath, 'sentinel.txt'), 'Synthetic store boundary; never read.\n', { flag: 'wx' });
  fs.mkdirSync(path.join(sourceRoot, '.nomera-shift'), { recursive: true });
  const helper = path.join(root, 'synthetic-helper.exe');
  const helperBytes = Buffer.from('Synthetic helper locator; never read or execute.\n');
  fs.writeFileSync(helper, helperBytes, { flag: 'wx' });
  const executable = path.join(projectRoot, 'inert-executable.bin');
  fs.writeFileSync(executable, PRIVATE + ' inert executable; metadata only.\n', { flag: 'wx' });
  const inspector = path.join(projectRoot, 'inspector.mjs');
  fs.writeFileSync(inspector, 'const state = globalThis[Symbol.for(' + JSON.stringify(inspectorKey) + ')];\n' +
    'if (state) state.calls++;\nthrow new Error("Command checking must not import an inspector.");\n', { flag: 'wx' });
  const inputRef = 'inputs/plan.txt', inputPath = path.join(projectRoot, ...inputRef.split('/'));
  const inputBytes = Buffer.from(PRIVATE + ' intentionally synthetic input \u0416\u{1f600}\n');
  fs.mkdirSync(path.dirname(inputPath), { recursive: true });
  fs.writeFileSync(inputPath, inputBytes, { flag: 'wx' });
  // Both names use exactly 256 bytes as a JSON string. Only the quoted
  // name expands again when the MCP text result is embedded in a frame.
  const quotedRef = '"'.repeat(127);
  const windows = process.platform === 'win32';
  const boundaryRef = windows ? 'Ж'.repeat(127) : quotedRef;
  const boundaryResource = 'r'.repeat(128);
  if (windows) {
    const invalid = path.join(projectRoot, quotedRef);
    assert.throws(() => fs.writeFileSync(invalid, '', { flag: 'wx' }),
      error => error.code === 'ENOENT' && error.path === invalid);
    assert.equal(fs.existsSync(invalid), false);
  }
  assert.equal(Buffer.byteLength(JSON.stringify(quotedRef)), 256);
  const boundaryProject = 'p'.repeat(96);
  const boundaryInputRef = 'inputs/boundary.txt';
  const boundaryInputPath = path.join(projectRoot, ...boundaryInputRef.split('/'));
  // A three-digit byte count makes even the short server identity cross
  // the quoted-reference boundary. Read these bytes through the real producer.
  const boundaryInputBytes = Buffer.alloc(100);
  fs.writeFileSync(boundaryInputPath, boundaryInputBytes, { flag: 'wx' });
  assert.equal(Buffer.byteLength(JSON.stringify(boundaryRef), 'utf8'), 256);
  assert.equal(boundaryProject.length, 96);
  assert.equal(boundaryResource.length, 128);
  const outputRef = 'outputs/result.json', outputPath = path.join(projectRoot, ...outputRef.split('/'));
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  // Each Windows component is <=100 UTF-16 units; the complete reference is
  // exactly512 UTF-8 bytes while shorter than the coarse512-unit schema limit.
  const longRef = ['\u0416'.repeat(100), '\u0416'.repeat(100), '\u0416'.repeat(50) + 'xxxxx.json'].join('/');
  assert.equal(Buffer.byteLength(longRef), 512);
  assert.ok(longRef.length < 512);
  assert.ok(longRef.split('/').every(component => component.length <= 100));
  const command = {
    schemaVersion: 1, executable, args: ['-e', PRIVATE + ' must never run'],
    cwd: '.', resourceId: RESOURCE,
    inputs: [{ ref: inputRef, sha256: sha(inputBytes), bytes: inputBytes.length }],
    artifacts: [outputRef], resultRef: outputRef,
  };
  const legacyCommand = { ...command };
  delete legacyCommand.inputs; delete legacyCommand.resourceId;
  const commands = new Map([
    [REF, command], [longRef, command], ['legacy.json', legacyCommand],
    [boundaryRef, { ...command, resourceId: boundaryResource,
      inputs: [{ ref: boundaryInputRef, sha256: sha(boundaryInputBytes), bytes: boundaryInputBytes.length }] }],
  ]);
  const approved = {}, commandFiles = new Map();
  for (const [ref, value] of commands) {
    const file = path.join(projectRoot, ...ref.split('/')), valueBytes = Buffer.from(JSON.stringify(value) + '\n');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, valueBytes, { flag: 'wx' });
    approved[ref] = sha(valueBytes);
    commandFiles.set(ref, { file, bytes: valueBytes, digest: approved[ref], command: value });
  }
  const profile = { schemaVersion: 1, projectId: PROJECT,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: helper, helperSha256: sha(helperBytes) },
    artifactRoots: ['missing-artifacts'],
    runner: { adapter: 'local', commands: approved, module: 'inspector.mjs' } };
  const profileFile = path.join(projectRoot, '.nomera-shift', 'profile.json');
  const profileBytes = Buffer.from(JSON.stringify(profile) + '\n');
  fs.writeFileSync(profileFile, profileBytes, { flag: 'wx' });
  fs.writeFileSync(path.join(sourceRoot, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, kind: 'source-only', projectId: 'command-check-source-only',
  }) + '\n', { flag: 'wx' });
  return { root, projectRoot, sourceRoot, dbPath, helper, executable, inspector, inspectorState,
    inputPath, inputBytes, outputPath, outputRef, longRef, commandFiles,
    quotedRef, boundaryRef, boundaryResource, boundaryProject, boundaryInputPath, boundaryInputBytes,
    profile, profileFile, profileBytes, cleanups,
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
    calls.push(name); throw new Error('Command check must not start any process.');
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
  const readNames = ['lstatSync', 'statSync', 'existsSync', 'openSync', 'readFileSync', 'readdirSync', 'readSync', 'closeSync'];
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
  const commandPaths = new Set([...f.commandFiles.values()].map(item => normalized(item.file)));
  const opened = new Map(), forbidden = [];
  const stats = { commandOpens: 0, inputOpens: 0, inputBytes: 0, profileOpens: 0,
    dbPathMetadataChecks: 0, fixtureApprovalWrites: 0 };
  let active = false, restored = false, inputHook = null;
  const fail = name => { forbidden.push(name); throw new Error('Forbidden command-check side effect: ' + name); };
  const writing = flags => typeof flags === 'string' ? flags !== 'r' && flags !== 'rs'
    : typeof flags === 'number' && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR |
      fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND)) !== 0;
  for (const [name, original] of originals) fs[name] = function (file, ...args) {
    if (active && writeNames.includes(name)) return fail(name);
    if (name === 'readSync') {
      const count = original.call(fs, file, ...args);
      if (active && count > 0 && [f.inputPath, f.boundaryInputPath].some(
        input => opened.get(file) === normalized(input))) {
        stats.inputBytes += count;
        if (inputHook) { const hook = inputHook; inputHook = null; hook(); }
      }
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
    if (resolved && denied.some(target => resolved === target || resolved.startsWith(target + path.sep)))
      return fail(name + ':protected-fixture-path');
    if (active && [normalized(f.executable), normalized(f.outputPath)].includes(resolved) &&
        ['openSync', 'readFileSync', 'readdirSync'].includes(name))
      return fail(name + ':metadata-only-file');
    if (name === 'openSync') {
      const descriptor = original.call(fs, file, ...args);
      if (active) {
        opened.set(descriptor, resolved);
        if (commandPaths.has(resolved)) stats.commandOpens++;
        if ([f.inputPath, f.boundaryInputPath].some(file => resolved === normalized(file))) stats.inputOpens++;
        if (resolved === normalized(f.profileFile)) stats.profileOpens++;
      }
      return descriptor;
    }
    return original.call(fs, file, ...args);
  };
  for (const [name, original] of promiseOriginals) promises[name] = function (...args) {
    if (active) return fail('promises.' + name);
    return original.apply(this, args);
  };
  syncBuiltinESMExports();
  return {
    forbidden, snapshot: () => ({ ...stats }),
    begin() { assert.equal(active, false); assert.equal(opened.size, 0); active = true; },
    end() { active = false; assert.equal(opened.size, 0, 'Every producer file descriptor must close.'); },
    armInputHook(hook) { assert.equal(active, false); assert.equal(inputHook, null); inputHook = hook; },
    clearInputHook() { inputHook = null; },
    // Only the synthetic approval file may be changed by this explicit fixture
    // injection. These retained original handles bypass the read-only tripwire;
    // no producer write is allowed through it.
    changeApprovalDuringInput(value) {
      assert.equal(active, true);
      const buffer = Buffer.from(JSON.stringify(value) + '\n');
      const descriptor = originals.get('openSync').call(fs, f.profileFile, 'w');
      try {
        let offset = 0;
        while (offset < buffer.length) {
          const count = originals.get('writeSync').call(fs, descriptor, buffer, offset, buffer.length - offset);
          assert.ok(count > 0); offset += count;
        }
        originals.get('fsyncSync').call(fs, descriptor);
      } finally { originals.get('closeSync').call(fs, descriptor); }
      stats.fixtureApprovalWrites++;
    },
    restore() {
      if (restored) return;
      restored = true; active = false; inputHook = null;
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
      reads.push(name); throw new Error('Closed or hidden command arguments reached project I/O.');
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
      timer = setTimeout(() => reject(new Error('Command check fixture operation timed out.')), 15000);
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
function expectedNormal(f) {
  return {
    ok: true, kind: 'command-preflight', status: 'files-verified', projectId: PROJECT,
    commandRef: REF, commandDigest: f.commandFiles.get(REF).digest,
    resourceId: RESOURCE, resourceBoundByCommand: true,
    inputPinsDeclared: true, inputFiles: 1, inputBytes: f.inputBytes.length,
    outputFiles: 1, outputsAbsent: true,
    scope: 'declared-command-files', launchAuthorized: false, reservationCreated: false,
    taskStateChanged: false, filesFrozen: false, nativeCompatibilityChecked: false,
  };
}
function assertSuccess(observation, expected) {
  assert.equal(observation.frame.result.isError ?? false, false);
  const { startedAt, observedAt, ...fixed } = observation.payload;
  for (const value of [startedAt, observedAt]) {
    assert.equal(typeof value, 'string');
    assert.ok(Number.isFinite(Date.parse(value)));
    assert.equal(new Date(Date.parse(value)).toISOString(), value);
  }
  assert.deepEqual(fixed, expected);
  // Both times come from this one real producer call. No second producer call
  // or artificial wall-clock/monotonic guarantee is used as the oracle.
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
    const id = 'command-check-frame-' + era + ':' + '"\\\u{1f600}'.repeat(count);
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
  test('MCP command check: ' + era, { timeout: 45000, concurrency: false }, async t => {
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
      io.begin();
      let result;
      try {
        result = id === undefined ? await selected.call(TOOL, args)
          : await selected.callWithId(TOOL, args, id);
      } finally { io.end(); }
      const after = io.snapshot(), delta = Object.fromEntries(Object.keys(before)
        .map(key => [key, after[key] - before[key]]));
      assert.equal(delta.commandOpens, expected.commands);
      assert.equal(delta.inputOpens, expected.inputs);
      if (expected.inputBytes !== undefined) assert.equal(delta.inputBytes, expected.inputBytes);
      assert.deepEqual(processes.calls, []);
      assert.deepEqual(io.forbidden, []);
      assert.equal(f.inspectorState.calls, 0);
      assert.equal(JSON.stringify(result.payload).includes(PRIVATE), false);
      observations.push({ delta, neutralBytes: result.neutralBytes, frameBytes: result.frameBytes,
        resultCode: result.payload.error?.code ?? null });
      return result;
    };
    const full = { commands: 2, inputs: 1, inputBytes: f.inputBytes.length };
    const noInputs = { commands: 2, inputs: 0, inputBytes: 0 };
    const beforeProducer = { commands: 0, inputs: 0, inputBytes: 0 };
    const catalogueBefore = io.snapshot();
    const tools = await session.catalogue();
    assert.deepEqual(tools.map(tool => tool.name), ORDINARY_TOOLS);
    const descriptor = tools.find(tool => tool.name === TOOL);
    assert.equal(descriptor.inputSchema.type, 'object');
    assert.equal(descriptor.inputSchema.additionalProperties, false);
    assert.deepEqual(descriptor.inputSchema.required, ['commandRef']);
    assert.deepEqual(Object.keys(descriptor.inputSchema.properties), ['commandRef', 'resourceId']);
    assert.equal(descriptor.inputSchema.properties.commandRef.type, 'string');
    assert.equal(descriptor.inputSchema.properties.commandRef.minLength, 1);
    assert.equal(descriptor.inputSchema.properties.commandRef.maxLength, 512);
    assert.deepEqual(descriptor.inputSchema.properties.resourceId, {
      type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$',
    });
    assert.equal(descriptor.annotations.readOnlyHint, true);
    assert.equal(io.snapshot().commandOpens, catalogueBefore.commandOpens);
    assert.equal(io.snapshot().inputOpens, catalogueBefore.inputOpens);

    const normal = expectedNormal(f);
    const first = await query(session, { commandRef: REF }, full);
    const firstValue = assertSuccess(first, normal);
    assert.equal(firstValue.commandRef, REF, 'Preserve the original whitespace and Unicode reference.');
    assert.ok(REF.startsWith(' ') && REF.includes('\u0416'));

    const longExpected = { ...normal, commandDigest: f.commandFiles.get(f.longRef).digest,
      commandRefOmitted: true };
    delete longExpected.commandRef;
    const longValue = assertSuccess(await query(session, { commandRef: f.longRef }, full), longExpected);
    assert.equal(Object.hasOwn(longValue, 'commandRef'), false);
    assert.equal(Object.hasOwn(longValue, 'detail'), false);
    assert.equal(longValue.commandRefOmitted, true);

    const legacyExpected = { ...normal, commandRef: 'legacy.json',
      commandDigest: f.commandFiles.get('legacy.json').digest, resourceId: null,
      resourceBoundByCommand: false, inputPinsDeclared: false, inputFiles: 0, inputBytes: 0 };
    assertSuccess(await query(session, { commandRef: 'legacy.json' }, noInputs), legacyExpected);
    assertSuccess(await query(session, { commandRef: 'legacy.json', resourceId: 'existing-resource' }, noInputs),
      { ...legacyExpected, resourceId: 'existing-resource' });

    assertError(await query(session, { commandRef: 'unapproved.json' }, beforeProducer), 'COMMAND_NOT_APPROVED');
    const noRunner = { ...f.profile };
    delete noRunner.runner;
    await withProfile(f, noRunner, async () =>
      assertError(await query(session, { commandRef: REF }, beforeProducer), 'LAUNCH_NOT_CONFIGURED'));

    const commandFile = f.commandFiles.get(REF);
    await withBytes(commandFile.file, Buffer.concat([commandFile.bytes, Buffer.from(' ')]), async () =>
      assertError(await query(session, { commandRef: REF }, { commands: 1, inputs: 0 }), 'COMMAND_CHANGED'));
    await withBytes(f.inputPath, Buffer.alloc(f.inputBytes.length, 'x'), async () =>
      assertError(await query(session, { commandRef: REF }, {
        commands: 1, inputs: 1, inputBytes: f.inputBytes.length,
      }), 'COMMAND_INPUT_MISMATCH'));
    assertError(await query(session, { commandRef: REF, resourceId: 'different-resource' },
      { commands: 1, inputs: 0 }), 'COMMAND_RESOURCE_MISMATCH');

    const originalOutput = Buffer.from(PRIVATE + ' original operation evidence; preserve it.\n');
    await withBytes(f.outputPath, originalOutput, async () => {
      assertError(await query(session, { commandRef: REF }, {
        commands: 1, inputs: 1, inputBytes: f.inputBytes.length,
      }), 'RESULT_PREEXISTS');
      assert.deepEqual(fs.readFileSync(f.outputPath), originalOutput);
    });
    // A genuine filesystem failure carries a private absolute path internally;
    // only the fixed local fallback may cross the MCP boundary.
    await withoutFile(commandFile.file, async () =>
      assertError(await query(session, { commandRef: REF }, beforeProducer), 'COMMAND_CHECK_UNAVAILABLE'));

    const driftBefore = io.snapshot().fixtureApprovalWrites;
    const changedApproval = { ...f.profile, runner: { ...f.profile.runner,
      commands: { ...f.profile.runner.commands, [REF]: '0'.repeat(64) } } };
    io.armInputHook(() => io.changeApprovalDuringInput(changedApproval));
    try {
      assertError(await query(session, { commandRef: REF }, full), 'COMMAND_APPROVAL_CHANGED');
      assert.equal(io.snapshot().fixtureApprovalWrites - driftBefore, 1);
    } finally {
      io.clearInputHook();
      fs.writeFileSync(f.profileFile, f.profileBytes);
    }

    // JSON record vectors only. The513-byte Unicode reference remains below
    // the512-code-unit schema cap and must be refused by pure byte validation.
    const tooManyBytes = f.longRef + 'x';
    assert.equal(Buffer.byteLength(tooManyBytes), 513);
    assert.ok(tooManyBytes.length < 512);
    const invalid = [
      {}, { commandRef: null }, { commandRef: '' }, { commandRef: tooManyBytes },
      { commandRef: '../command.json' }, { commandRef: 'a//b' },
      { commandRef: 'a\\b' }, { commandRef: 'a:b' }, { commandRef: 'a/\u0001b' },
      { commandRef: '/command.json' },
      { commandRef: REF, resourceId: null }, { commandRef: REF, resourceId: ' with-space' },
      { commandRef: REF, resourceId: 'x'.repeat(129) },
      { commandRef: REF, project: PRIVATE }, { commandRef: REF, actor: PRIVATE },
    ];
    await withoutProjectReads(f, async () => {
      for (let index = 0; index < invalid.length; index++)
        assertError(await query(session, invalid[index], beforeProducer,
          'invalid-command-check-' + era + '-' + index), 'MCP_INPUT_INVALID');
    });

    // Preserve the original generator and its complete-frame arithmetic witnesses.
    // Both selected historical IDs exceed the current protocol admission limit;
    // they cannot exercise the application's output-refusal branch.
    const ids = escapedIds(firstValue, era);
    let legalId = 'command-check-legal-' + era + ':"\\\u{1f600}';
    while (Buffer.byteLength(JSON.stringify(legalId), 'utf8') < 512) legalId += 'x';
    const overId = legalId + 'x';
    assert.equal(Buffer.byteLength(JSON.stringify(legalId), 'utf8'), 512);
    assert.equal(Buffer.byteLength(JSON.stringify(overId), 'utf8'), 513);
    assert.equal(PROJECT.length, 96);
    assert.equal(RESOURCE.length, 128);
    assert.equal(Buffer.byteLength(JSON.stringify(REF), 'utf8'), 256);
    const bounded = await query(session, { commandRef: REF }, full, legalId);
    assertSuccess(bounded, normal);
    t.diagnostic('Portable command-check success frame bytes: ' + JSON.stringify({
      actual: bytes(bounded.frame),
      equivalentModern: bytes(modernFrame(bounded.neutral, legalId)),
    }));
    assert.ok(bytes(modernFrame(bounded.neutral, legalId)) <= 2048);
    for (const id of [ids.fitting, ids.refusing, overId]) {
      assert.ok(Buffer.byteLength(JSON.stringify(id), 'utf8') > 512);
      await withoutProjectReads(f, async () => {
        const before = io.snapshot();
        io.begin();
        let frame;
        try { frame = await session.callFrameWithId(TOOL, { commandRef: REF }, id); }
        finally { io.end(); }
        assert.equal(frame.jsonrpc, '2.0');
        assert.equal(frame.id, id, 'Protocol refusal preserves the complete original ID.');
        assert.equal(Object.hasOwn(frame, 'result'), false);
        assert.deepEqual(frame.error, {
          code: -32600, message: 'The JSON-RPC request ID exceeds 512 encoded bytes.',
        });
        assert.ok(bytes(frame) <= 2048);
        assert.deepEqual(io.snapshot(), before, 'Refused protocol IDs acquire no command or project data.');
        assert.deepEqual(io.forbidden, []);
        assert.deepEqual(processes.calls, []);
        assert.equal(f.inspectorState.calls, 0);
      });
    }

    // The real producer can return this whole result for a small RPC ID. Its
    // own timestamps and file facts determine the frame calculation; no result,
    // filesystem, clock, provider or serializer is replaced by a fixture.
    const boundaryProfile = { ...f.profile, projectId: f.boundaryProject };
    await withProfile(f, boundaryProfile, async () => {
      const boundarySession = await attach(createReadOnlyServer({ projectPath: f.projectRoot, env: {} }));
      try {
        const boundaryFull = { commands: 2, inputs: 1, inputBytes: f.boundaryInputBytes.length };
        const boundaryExpected = { ...normal,
          projectId: f.boundaryProject, commandRef: f.boundaryRef,
          commandDigest: f.commandFiles.get(f.boundaryRef).digest,
          resourceId: f.boundaryResource, inputBytes: f.boundaryInputBytes.length };
        const produced = await query(boundarySession, { commandRef: f.boundaryRef }, boundaryFull);
        const actualValue = assertSuccess(produced, boundaryExpected);
        assert.equal(actualValue.commandRef, f.boundaryRef);
        assert.equal(Object.hasOwn(actualValue, 'commandRefOmitted'), false);
        assert.ok(bytes(textResult(actualValue)) <= 1792);
        assert.equal(Buffer.byteLength(JSON.stringify(legalId), 'utf8'), 512);
        const actualBytes = bytes(modernFrame(textResult(actualValue), legalId));
        if (process.platform === 'win32') {
          // Win32 rejects literal quotes. Check the original overflow arithmetic
          // separately from the real, legal, equal-size filename on disk.
          const quoted = { ...actualValue, commandRef: f.quotedRef };
          assert.equal(bytes(quoted), bytes(actualValue));
          assert.ok(bytes(modernFrame(textResult(quoted), legalId)) > 2048);
          assert.ok(actualBytes <= 2048);
          // Project/resource IDs are bounded ASCII. Win32 excludes quotes,
          // backslashes and controls within path components, so a legal JSON
          // commandRef cannot gain a second layer of escape bytes. Even
          // overestimating all counters and both flags leaves frame space.
          const ceiling = { ...actualValue, inputFiles: 128, outputFiles: 16,
            inputBytes: 9999999999999999000, resourceBoundByCommand: false, inputPinsDeclared: false };
          const upperBytes = bytes(modernFrame(textResult(ceiling), legalId));
          assert.ok(upperBytes <= 2048);
          t.diagnostic('Win32 legal frame / conservative bound: ' + actualBytes + ' / ' + upperBytes);
          assertSuccess(await query(boundarySession, { commandRef: f.boundaryRef }, boundaryFull, legalId),
            boundaryExpected);
          t.diagnostic('Win32 refused the quoted filename. Verified the portable frame and quoted size separately.');
        } else {
          assert.equal(f.boundaryRef, f.quotedRef);
          assert.ok(actualBytes > 2048,
            'The complete actual producer result exceeds the legal-ID frame budget.');
          assertError(await query(boundarySession, { commandRef: f.boundaryRef }, boundaryFull, legalId),
            'MCP_OUTPUT_TOO_LARGE');
        }
      } finally { await boundarySession.close(); }
    });

    await withProfile(f, { ...f.profile, projectId: 'command-check-different' }, async () =>
      assertError(await query(session, { commandRef: REF }, beforeProducer), 'MCP_PROJECT_CHANGED'));
    await withProfile(f, { schemaVersion: 1, kind: 'source-only', projectId: PROJECT }, async () =>
      assertError(await query(session, { commandRef: REF }, beforeProducer), 'MCP_PROJECT_CHANGED'));

    let gameCalls = 0;
    const noGame = () => { gameCalls++; throw new Error('Command checking must not enter Game.'); };
    const caller = await attach(createCallerBoundServer({ projectPath: f.projectRoot, env: {},
      actor: ACTOR, gameCommand: noGame, gameDetailWriter: noGame, gameDetailReader: noGame }));
    const callerBefore = io.snapshot();
    assert.deepEqual((await caller.catalogue()).map(tool => tool.name),
      CALLER_TOOLS);
    assert.equal(io.snapshot().commandOpens, callerBefore.commandOpens);
    assertSuccess(await query(caller, { commandRef: REF, resourceId: RESOURCE }, full), normal);
    assert.equal(gameCalls, 0);

    const source = await attach(createReadOnlyServer({ projectPath: f.sourceRoot, env: {} }));
    assert.deepEqual((await source.catalogue()).map(tool => tool.name), SOURCE_TOOLS);
    await withoutProjectReads(f, async () =>
      assertError(await query(source, { commandRef: REF }, beforeProducer), 'MCP_TOOL_NOT_FOUND'));

    const negotiated = sessions.map(item => ({ era: item.negotiatedEra, version: item.protocolVersion }));
    for (const item of [...sessions].reverse()) await item.close();
    assert.deepEqual(processes.calls, []);
    assert.deepEqual(io.forbidden, []);
    assert.equal(gameCalls, 0);
    assert.equal(f.inspectorState.calls, 0);
    const metrics = io.snapshot();
    assert.equal(metrics.commandOpens, observations.reduce((sum, item) => sum + item.delta.commandOpens, 0));
    assert.equal(metrics.inputOpens, observations.reduce((sum, item) => sum + item.delta.inputOpens, 0));
    assert.equal(metrics.fixtureApprovalWrites, 1);
    io.restore();
    processes.restore();
    assert.deepEqual(tree(f.root), beforeTree);
    t.diagnostic('COMMAND_CHECK_MCP_WIRE ' + JSON.stringify({
      negotiated, toolCalls: observations.length, commandFileOpens: metrics.commandOpens,
      inputFileOpens: metrics.inputOpens, inputBytesRead: metrics.inputBytes,
      perCall: observations.map(item => ({ ...item.delta, resultCode: item.resultCode })),
      maxNeutralBytes: Math.max(...observations.map(item => item.neutralBytes)),
      maxFrameBytes: Math.max(...observations.map(item => item.frameBytes)),
      dbPathMetadataChecks: metrics.dbPathMetadataChecks, fixtureApprovalWrites: metrics.fixtureApprovalWrites,
      realChildExecutions: 0, helperCalls: 0, storeCalls: 0, gameCalls,
      inspectorCalls: f.inspectorState.calls, operationalWrites: 0,
      longRefUtf8Bytes: Buffer.byteLength(f.longRef), longRefCodeUnits: f.longRef.length,
      frozenFilesystemClaim: false, nativeCompatibilityClaim: false,
    }));
  });
}

// Separate dispatcher coverage. This does not claim that Windows can store
// the quoted reference, or substitute for either native producer test above.
for (const era of ['legacy', 'modern']) {
  test('command-check controlled producer exercises frame refusal in ' + era, async t => {
    const f = fixture(t);
    const id = 'Я'.repeat(255);
    assert.equal(Buffer.byteLength(JSON.stringify(id)), 512);
    const output = { ...expectedNormal(f), commandRef: f.quotedRef, inputBytes: f.boundaryInputBytes.length,
      startedAt: new Date().toISOString(), observedAt: new Date().toISOString() };
    let calls = 0;
    t.mock.module('../../src/command-preflight.mjs', { namedExports: {
      checkProjectCommand(profile, ref) {
        assert.equal(profile.projectId, PROJECT);
        assert.equal(ref, REF);
        calls++;
        return output;
      },
    } });
    const adapter = await import('../../src/mcp-server.mjs?controlled-command-' + era);
    const session = await connect(adapter.createReadOnlyServer({ projectPath: f.projectRoot, env: {} }), era);
    try {
      const small = await session.call(TOOL, { commandRef: REF });
      assert.deepEqual(small.payload, output);
      assert.ok(bytes(small.neutral) <= 1792);
      const expanded = bytes(modernFrame(small.neutral, id));
      assert.ok(expanded > 2048);
      // Derive two *admitted* IDs from the complete, branded envelope.
      const fit = 'x'.repeat(2048 - bytes(modernFrame(small.neutral, '')));
      const over = fit + 'x';
      assert.ok(Buffer.byteLength(JSON.stringify(over)) <= 512);
      assert.equal(bytes(modernFrame(small.neutral, fit)), 2048);
      assert.equal(bytes(modernFrame(small.neutral, over)), 2049);
      const exact = await session.callWithId(TOOL, { commandRef: REF }, fit);
      assert.deepEqual(exact.payload, output);
      assert.equal(bytes(modernFrame(exact.neutral, fit)), 2048);
      assertError(await session.callWithId(TOOL, { commandRef: REF }, over), 'MCP_OUTPUT_TOO_LARGE');
      const result = await session.callWithId(TOOL, { commandRef: REF }, id);
      assertError(result, 'MCP_OUTPUT_TOO_LARGE');
      assert.equal(calls, 4);
      t.diagnostic('Controlled modern-size candidate / actual refusal frame: ' + expanded + ' / ' + result.frameBytes);
    } finally { await session.close(); }
  });
}
