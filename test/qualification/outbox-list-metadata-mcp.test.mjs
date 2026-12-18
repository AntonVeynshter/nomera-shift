// Focused caller-only OUTBOX metadata qualification. Every message is inert,
// owned synthetic JSON; the unchanged files producer performs the real reads.
// UUID filtering is attribution, not authentication. No send/delivery is tested.
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import * as actualOutbox from '../../src/outbox.mjs';
import * as actualStore from '../../src/store.mjs';
import { ShiftError } from '../../src/errors.mjs';
import { copyGameMcpActorInput, createGameMcpAdapter } from '../../src/mcp-game-adapter.mjs';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { VERSION } from '../../src/version.mjs';

const TOOL = 'shift_outbox_list';
const PROJECT = 'outbox-list-mcp-c7adfb63';
const RECIPIENT = 'synthetic-recipient';
const PRIVATE = 'SYNTHETIC_PRIVATE_OUTBOX_LIST_5774';
const AT = '2020-01-02T03:04:05.000Z';
const ACTOR = Object.freeze({
  sessionUuid: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
  name: '  Caller-\u0416\u{1f600}  ',
});
const FIXED_ACTOR = Object.freeze({ ...ACTOR, sessionUuid: ACTOR.sessionUuid.toLowerCase() });
const OTHER = Object.freeze({
  sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Other synthetic sender',
});
const OWNER = Object.freeze({
  sessionUuid: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'Configured synthetic owner',
});
const ID_PATTERN = '^om-([0-9a-f]{16})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-([0-9a-f]{64})$';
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
  OUTBOX_NOT_CONFIGURED: 'Configure an existing OUTBOX directory in the selected project.',
  OUTBOX_PROFILE_INVALID: 'The optional OUTBOX configuration is invalid.',
  OUTBOX_ACCESS_DENIED: 'The cursor is outside the selected project or permitted sender view.',
  OUTBOX_MESSAGE_INVALID: 'An eligible OUTBOX message is invalid for this project and recipient.',
  OUTBOX_DIRECTORY_CHANGED: 'The configured OUTBOX directory changed during the read.',
  OUTBOX_READ_UNAVAILABLE: 'The configured OUTBOX metadata could not be read.',
};
const CLIENT_INFO = { name: 'outbox-list-consumer', version: '1' };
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

// Observe before/after delegation; assertions about configured input happen in
// the test, never inside the wrapper where a caught assertion could mask failure.
let activeFixture = null;
function tracedListOutbox(profile, input, options) {
  const f = activeFixture;
  if (!f || !f.inQuery) throw new Error('Unexpected OUTBOX producer call.');
  const trace = {
    input: structuredClone(input), actor: structuredClone(options.actor),
    actorFrozen: Object.isFrozen(options.actor), projectId: profile.projectId,
    config: profile.outbox === undefined ? null : structuredClone(profile.outbox),
    realCalls: 0, result: null, injected: f.fault !== null,
  };
  f.traces.push(trace);
  if (f.fault) throw f.fault();
  trace.realCalls++;
  const value = actualOutbox.listOutbox(profile, input, options);
  // This exact acquisition alone is the oracle for MCP's complete-row prefix.
  trace.result = structuredClone(value);
  return value;
}
const outboxMock = mock.module('../../src/outbox.mjs', {
  namedExports: { ...actualOutbox, listOutbox: tracedListOutbox },
});
const storeExports = { ...actualStore };
for (const name of ['openStore', 'readRoleContext', 'readTaskInventory', 'readTaskSnapshot'])
  storeExports[name] = () => {
    activeFixture?.forbiddenStore.push(name);
    throw new Error('OUTBOX metadata must not acquire task authority.');
  };
const storeMock = mock.module('../../src/store.mjs', { namedExports: storeExports });
after(() => { storeMock.restore(); outboxMock.restore(); });
const { createReadOnlyServer, createCallerBoundServer } = await import('../../src/mcp-server.mjs');

const canonical = value => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
  : value && typeof value === 'object'
    ? '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
    : JSON.stringify(value);
function message(projectId, sender, requestId, title) {
  const normalizedSender = { sessionUuid: sender.sessionUuid.toLowerCase(), name: sender.name };
  const intent = { projectId, operation: 'outbox.send', requestId, sender: normalizedSender,
    recipient: RECIPIENT, title, text: PRIVATE + ' synthetic body; never exposed.\n' };
  const messageId = 'om-' + sha(projectId).slice(0, 16) + '-' +
    normalizedSender.sessionUuid + '-' + sha(requestId);
  // The public producer's exact eleven-key record, without its publication API.
  return { schemaVersion: 1, kind: 'shift-outbox-message', messageId, projectId,
    recipient: RECIPIENT, requestId, requestDigest: sha(canonical(intent)),
    sender: normalizedSender, createdAt: AT, title, text: intent.text };
}
function fixture(t) {
  const selected = process.env.NOMERA_SHIFT_TEST_ROOT;
  assert.ok(typeof selected === 'string' && path.isAbsolute(selected),
    'The operator must provide an owned absolute NOMERA_SHIFT_TEST_ROOT.');
  const parent = fs.realpathSync.native(selected);
  assert.equal(normalized(parent), normalized(fs.realpathSync.native(os.tmpdir())),
    'TMPDIR/TEMP/TMP and NOMERA_SHIFT_TEST_ROOT must select the same owned parent.');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'outbox-list-')));
  const cleanups = [], inspectorKey = 'outbox-list-inspector:' + root;
  const inspectorState = { calls: 0 };
  globalThis[Symbol.for(inspectorKey)] = inspectorState;
  t.after(async () => {
    const errors = [];
    for (const close of cleanups.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    activeFixture = null;
    delete globalThis[Symbol.for(inspectorKey)];
    try { fs.rmSync(root, { recursive: true, force: true }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Owned OUTBOX-list cleanup failed.');
  });
  const projectRoot = path.join(root, 'ordinary'), sourceRoot = path.join(root, 'source-only');
  fs.mkdirSync(path.join(projectRoot, '.nomera-shift'), { recursive: true });
  fs.mkdirSync(path.join(sourceRoot, '.nomera-shift'), { recursive: true });
  const outbox = path.join(projectRoot, 'outbox');
  fs.mkdirSync(outbox);
  const helper = path.join(root, 'synthetic-helper.exe');
  const helperBytes = Buffer.from('Synthetic helper locator; never read or execute.\n');
  fs.writeFileSync(helper, helperBytes, { flag: 'wx' });
  const inspector = path.join(projectRoot, 'inspector.mjs');
  fs.writeFileSync(inspector, 'const state = globalThis[Symbol.for(' + JSON.stringify(inspectorKey) + ')];\n' +
    'if (state) state.calls++;\nthrow new Error("OUTBOX listing must not import an inspector.");\n', { flag: 'wx' });
  const profile = { schemaVersion: 1, projectId: PROJECT,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: helper, helperSha256: sha(helperBytes) },
    artifactRoots: ['missing-artifacts'], runner: { module: 'inspector.mjs' },
    outbox: { adapter: 'files', directory: 'outbox', recipient: RECIPIENT,
      ownerSessionIds: [OWNER.sessionUuid] } };
  const profileFile = path.join(projectRoot, '.nomera-shift', 'profile.json');
  const profileBytes = Buffer.from(JSON.stringify(profile) + '\n');
  fs.writeFileSync(profileFile, profileBytes, { flag: 'wx' });
  fs.writeFileSync(path.join(sourceRoot, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, kind: 'source-only', projectId: 'outbox-list-source-only',
  }) + '\n', { flag: 'wx' });
  const historicalSender = { ...FIXED_ACTOR, name: 'Sender "' + '\u0416\u{1f600}\\'.repeat(18) };
  assert.ok(historicalSender.name.length <= 200);
  assert.ok(Buffer.byteLength(historicalSender.name) > 64);
  const records = [];
  for (let i = 0; i < 9; i++) records.push(message(PROJECT, historicalSender, 'own-' + i,
    'Title-' + i + ' "' + 'Q"\\\u0416\u{1f600}\n'.repeat(24)));
  records.push(message(PROJECT, OTHER, 'other-0', 'Other sender title'));
  records.push(message(PROJECT, OWNER, 'owner-0', 'Owner sender title'));
  const foreign = message('other-project', FIXED_ACTOR, 'foreign-0', 'Other project title');
  records.push(foreign);
  const recordFiles = new Map();
  for (const record of records) {
    assert.equal(Object.keys(record).length, 11);
    assert.ok(Buffer.byteLength(record.title) <= 512);
    const file = path.join(outbox, record.messageId + '.json');
    const value = Buffer.from(JSON.stringify(record) + '\n');
    fs.writeFileSync(file, value, { flag: 'wx' });
    recordFiles.set(record.messageId, { file, bytes: value, record });
  }
  const legacy = path.join(outbox, 'legacy-private.txt');
  fs.writeFileSync(legacy, PRIVATE + ' legacy content; never opened.\n', { flag: 'wx' });
  const ownIds = records.filter(row => row.projectId === PROJECT &&
    row.sender.sessionUuid === FIXED_ACTOR.sessionUuid).map(row => row.messageId).sort();
  const allIds = records.filter(row => row.projectId === PROJECT).map(row => row.messageId).sort();
  return { root, projectRoot, sourceRoot, outbox, helper, inspector, inspectorState,
    profile, profileFile, profileBytes, recordFiles, ownIds, allIds, foreignId: foreign.messageId,
    otherId: records.find(row => row.sender.sessionUuid === OTHER.sessionUuid).messageId, legacy, cleanups,
    dbPath: path.join(projectRoot, '.nomera-shift', 'coordination.sqlite'),
    detailsPath: path.join(projectRoot, '.nomera-shift', 'details'),
    operationsPath: path.join(projectRoot, '.nomera-shift', 'operations'),
    missingArtifacts: path.join(projectRoot, 'missing-artifacts'),
    traces: [], forbiddenStore: [], gameCalls: [], detailCalls: [], fault: null, inQuery: false };
}

function prohibitProcesses() {
  const names = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const originals = new Map(names.map(name => [name, childProcess[name]]));
  const calls = [];
  let restored = false;
  for (const name of names) childProcess[name] = () => {
    calls.push(name); throw new Error('OUTBOX listing must not start any process.');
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
  const readNames = ['lstatSync', 'statSync', 'existsSync', 'openSync', 'readFileSync', 'readdirSync', 'opendirSync', 'readSync', 'closeSync'];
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
  const recordPaths = new Set([...f.recordFiles.values()].map(item => normalized(item.file)));
  const opened = new Map(), directories = new Map(), forbidden = [];
  const stats = { lists: 0, recordAttempts: 0, recordOpens: 0, recordBytes: 0,
    profileOpens: 0, dbPathMetadataChecks: 0 };
  let active = false, restored = false, paths = [], deniedBodies = new Set(), readFault = null;
  const fail = name => { forbidden.push(name); throw new Error('Forbidden OUTBOX side effect: ' + name); };
  const writing = flags => typeof flags === 'string' ? flags !== 'r' && flags !== 'rs'
    : typeof flags === 'number' && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR |
      fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND)) !== 0;
  for (const [name, original] of originals) fs[name] = function (file, ...args) {
    if (active && writeNames.includes(name)) return fail(name);
    if (name === 'readSync') {
      const count = original.call(fs, file, ...args), row = opened.get(file);
      if (active && row?.record && count > 0) { stats.recordBytes += count; row.bytes += count; }
      return count;
    }
    if (name === 'closeSync') {
      try { return original.call(fs, file, ...args); }
      finally { opened.delete(file); }
    }
    const resolved = normalized(file);
    if (active && name === 'openSync' && writing(args[0])) return fail('openSync:write');
    // The loader may lstat the exact absent SQLite file. Delegate
    // and retain its ENOENT; content/subtree/store access is still forbidden.
    if (name === 'lstatSync' && resolved === normalized(f.dbPath)) {
      stats.dbPathMetadataChecks++;
      return original.call(fs, file, ...args);
    }
    if (resolved && denied.some(target => resolved === target || resolved.startsWith(target + path.sep)))
      return fail(name + ':protected-fixture-path');
    if (active && ['openSync', 'readFileSync'].includes(name) && deniedBodies.has(resolved))
      return fail(name + ':excluded-message-body');
    if (active && ['readdirSync', 'opendirSync'].includes(name) && resolved === normalized(f.outbox)) stats.lists++;
    if (name === 'opendirSync') {
      const directory = original.call(fs, file, ...args);
      if (active) {
        const close = directory.closeSync;
        directories.set(directory, close);
        directory.closeSync = function (...closeArgs) {
          const result = close.apply(this, closeArgs);
          directories.delete(directory);
          return result;
        };
      }
      return directory;
    }
    if (name === 'openSync') {
      const record = recordPaths.has(resolved);
      if (active && record) {
        stats.recordAttempts++;
        if (readFault && resolved === readFault.path) throw readFault.error;
      }
      const descriptor = original.call(fs, file, ...args);
      if (active) {
        const row = { path: resolved, record, bytes: 0 };
        opened.set(descriptor, row);
        if (record) { stats.recordOpens++; paths.push(row); }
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
    begin(excluded = [], fault = null) {
      assert.equal(active, false); assert.equal(opened.size, 0); assert.equal(directories.size, 0);
      paths = []; deniedBodies = new Set(excluded.map(normalized)); readFault = fault;
      active = true;
    },
    end() {
      active = false; deniedBodies.clear(); readFault = null;
      assert.equal(opened.size, 0, 'Every profile/message descriptor closes.');
      assert.equal(directories.size, 0, 'Every enumerated directory closes.');
      return paths.map(row => ({ ...row }));
    },
    restore() {
      if (restored) return;
      restored = true; active = false; deniedBodies.clear(); readFault = null;
      for (const [name, original] of originals) fs[name] = original;
      for (const [name, original] of promiseOriginals) promises[name] = original;
      syncBuiltinESMExports();
      for (const [directory, close] of directories) {
        try { close.call(directory); }
        catch (error) { if (error.code !== 'ERR_DIR_CLOSED') throw error; }
      }
      directories.clear();
    },
  };
}
async function withoutProjectReads(f, operation) {
  const names = ['lstatSync', 'statSync', 'openSync', 'readFileSync', 'readdirSync', 'opendirSync', 'realpathSync'];
  const originals = new Map(names.map(name => [name, fs[name]]));
  const reads = [], root = normalized(f.root);
  const wrap = (name, original) => function (file, ...args) {
    const resolved = normalized(file);
    if (resolved && (resolved === root || resolved.startsWith(root + path.sep))) {
      reads.push(name); throw new Error('Closed or hidden OUTBOX arguments reached project I/O.');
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
      timer = setTimeout(() => reject(new Error('OUTBOX-list fixture operation timed out.')), 15000);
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
    const callWithId = async (name, args, id, protocolError = false) => {
      const frame = await callFrameWithId(name, args, id);
      if (protocolError) {
        // Non-record arguments retain their original SDK-level refusal.
        assert.equal(frame.result, undefined);
        assert.equal(frame.error?.code, -32602);
        assert.equal(JSON.stringify(frame).includes(PRIVATE), false);
        assert.ok(bytes(frame) <= 2048);
        return { frame, protocolError: true, neutralBytes: null, frameBytes: bytes(frame) };
      }
      return inspect(frame);
    };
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
function assertError(observation, code) {
  assert.equal(typeof FIXED[code], 'string');
  assert.equal(observation.frame.result.isError, true);
  assert.deepEqual(observation.payload, { ok: false, error: { code, message: FIXED[code] } });
}
const fits = (value, id) => bytes(textResult(value)) <= 1792 &&
  bytes(modernFrame(textResult(value), id)) <= 2048;
function prefix(value, count) {
  if (count === value.items.length) return value;
  const items = value.items.slice(0, count);
  assert.ok(items.length > 0);
  return { ...value, items, nextAfter: items.at(-1).messageId, hasMore: true };
}
function assertPage(observation) {
  assert.equal(observation.frame.result.isError ?? false, false);
  const value = observation.payload, acquired = observation.acquired;
  assert.ok(acquired && Array.isArray(acquired.items));
  assert.equal(value.ok, true);
  assert.equal(value.kind, 'outbox-list');
  assert.equal(value.snapshot, false);
  assert.ok(value.items.length <= acquired.items.length);
  if (acquired.items.length) assert.ok(value.items.length >= 1);
  assert.deepEqual(value, acquired.items.length === 0 ? acquired : prefix(acquired, value.items.length));
  if (fits(acquired, observation.frame.id)) assert.deepEqual(value, acquired,
    'A fitting full terminal page must not acquire a needless continuation cursor.');
  else if (value.items.length < acquired.items.length)
    assert.equal(fits(prefix(acquired, value.items.length + 1), observation.frame.id), false,
      'Retain a maximal complete prefix, never clip a row.');
  assert.equal(value.hasMore, acquired.hasMore || value.items.length < acquired.items.length);
  assert.equal(value.nextAfter, value.hasMore ? value.items.at(-1).messageId : null);
  for (const row of value.items) {
    assert.match(row.messageId, new RegExp(ID_PATTERN));
    assert.equal(row.messageId.length, 121);
    assert.equal(row.createdAt, AT);
    assert.deepEqual(Object.keys(row).sort(),
      ['messageId', 'createdAt', 'senderId', 'senderNamePreview', 'titlePreview',
        ...(row.titleShortened === true ? ['titleShortened'] : []),
        ...(row.senderNameShortened === true ? ['senderNameShortened'] : [])].sort());
  }
  return value;
}
function finiteId(label, predicate) {
  for (let count = 1; count <= 512; count++) {
    const id = 'outbox-' + label + ':' + '"\\\u{1f600}'.repeat(count);
    if (predicate(id)) return id;
  }
  assert.fail('A finite selected actual-ID boundary must exist for ' + label + '.');
}
const fixedOutputError = textResult({ ok: false, error: {
  code: 'MCP_OUTPUT_TOO_LARGE', message: FIXED.MCP_OUTPUT_TOO_LARGE,
} }, true);
const errorFits = id => bytes(modernFrame(fixedOutputError, id)) <= 2048;
function poisonMetadata(error, state) {
  // Replace stack first: V8's lazy stack must not observe a poisoned message.
  for (const field of ['stack', 'message', 'details']) Object.defineProperty(error, field, {
    configurable: true, get() { state.reads++; throw new Error(PRIVATE); },
  });
  return error;
}

for (const era of ['legacy', 'modern']) {
  test('MCP outbox list metadata: ' + era, { timeout: 45000, concurrency: false }, async t => {
    const f = fixture(t), beforeTree = tree(f.root);
    assert.equal(activeFixture, null); activeFixture = f;
    const processes = prohibitProcesses(); f.cleanups.push(() => processes.restore());
    const io = guardFiles(f); f.cleanups.push(() => io.restore());
    const sessions = [], observations = [];
    const attach = async server => {
      let session;
      f.cleanups.push(async () => {
        if (session) await session.close(); else await deadline(server.close());
      });
      session = await connect(server, era); sessions.push(session);
      return session;
    };
    const gameCommand = async (profile, operation, input, { actor }) => {
      f.gameCalls.push({ profile: structuredClone(profile), operation,
        input: structuredClone(input), actor: structuredClone(actor), frozen: Object.isFrozen(actor) });
      return { value: { ok: true, kind: 'synthetic-identity-observer', projectId: profile.projectId }, exitCode: 0 };
    };
    const detailTrap = () => { f.detailCalls.push('detail'); throw new Error('No detail spill is permitted.'); };
    const callerOptions = { projectPath: f.projectRoot, env: {}, gameCommand,
      gameDetailWriter: detailTrap, gameDetailReader: detailTrap };
    const inputActor = { ...ACTOR }, traversals = { prototypes: 0, keys: 0, descriptors: 0 };
    const actorProxy = new Proxy(inputActor, {
      getPrototypeOf(target) { traversals.prototypes++; return Reflect.getPrototypeOf(target); },
      ownKeys(target) { traversals.keys++; return Reflect.ownKeys(target); },
      getOwnPropertyDescriptor(target, key) { traversals.descriptors++; return Reflect.getOwnPropertyDescriptor(target, key); },
    });
    const session = await attach(createCallerBoundServer({ ...callerOptions, actor: actorProxy }));
    assert.deepEqual(traversals, { prototypes: 1, keys: 1, descriptors: 2 },
      'The original actor is traversed once, before the detached adapter copy.');
    Object.assign(inputActor, OWNER);
    const tools = await session.catalogue();
    assert.deepEqual(tools.map(tool => tool.name), CALLER_TOOLS);
    assert.equal(tools.length, 67);
    const descriptor = tools.find(tool => tool.name === TOOL);
    assert.equal(descriptor.inputSchema.type, 'object');
    assert.equal(descriptor.inputSchema.additionalProperties, false);
    assert.deepEqual(Object.keys(descriptor.inputSchema.properties), ['after', 'limit']);
    assert.deepEqual(descriptor.inputSchema.required ?? [], []);
    assert.deepEqual(descriptor.inputSchema.properties.after, { type: ['string', 'null'], pattern: ID_PATTERN });
    assert.deepEqual(descriptor.inputSchema.properties.limit, { type: 'integer', minimum: 1, maximum: 100 });
    assert.deepEqual(descriptor.annotations, {
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    assert.equal(f.traces.length, 0);
    const excluded = owner => [f.legacy, f.recordFiles.get(f.foreignId).file,
      ...(owner ? [] : [...f.recordFiles.values()].filter(item =>
        item.record.projectId === PROJECT && item.record.sender.sessionUuid !== FIXED_ACTOR.sessionUuid)
        .map(item => item.file))];
    const query = async (selected, args = {}, options = {}) => {
      const count = options.producers ?? 1, real = options.real ?? count;
      const before = io.snapshot(), start = f.traces.length, gameBefore = f.gameCalls.length;
      let result, paths;
      assert.equal(f.inQuery, false); f.inQuery = true;
      io.begin(excluded(options.owner === true), options.readFault ?? null);
      try {
        result = options.id === undefined ? await selected.call(TOOL, args)
          : await selected.callWithId(TOOL, args, options.id, options.protocolError === true);
      } finally { paths = io.end(); f.inQuery = false; }
      const after = io.snapshot(), traces = f.traces.slice(start);
      assert.equal(traces.length, count);
      assert.equal(traces.reduce((sum, trace) => sum + trace.realCalls, 0), real);
      for (const trace of traces) {
        assert.deepEqual(trace.input, {
          after: Object.hasOwn(args, 'after') ? args.after : null,
          limit: Object.hasOwn(args, 'limit') ? args.limit : 20,
        });
        assert.deepEqual(trace.actor, options.actor ?? FIXED_ACTOR);
        assert.equal(trace.actorFrozen, true);
        assert.equal(trace.projectId, PROJECT);
      }
      const delta = Object.fromEntries(Object.keys(after).map(key => [key, after[key] - before[key]]));
      assert.equal(delta.lists, options.lists ?? real,
        'One real directory enumeration for a valid acquisition, none for pre-enumeration refusal.');
      if (options.recordOpens !== undefined) assert.equal(delta.recordOpens, options.recordOpens);
      if (options.preIO) assert.equal(delta.profileOpens, 0);
      assert.equal(new Set(paths.map(row => row.path)).size, paths.length,
        'Fitting never reopens a record inside one acquisition.');
      assert.equal(paths.length, delta.recordOpens);
      assert.equal(paths.reduce((sum, row) => sum + row.bytes, 0), delta.recordBytes);
      assert.equal(f.gameCalls.length, gameBefore);
      assert.deepEqual(f.forbiddenStore, []); assert.deepEqual(processes.calls, []);
      assert.deepEqual(io.forbidden, []); assert.deepEqual(f.detailCalls, []);
      assert.equal(f.inspectorState.calls, 0);
      assert.deepEqual(traversals, { prototypes: 1, keys: 1, descriptors: 2 });
      const captured = traces.length === 1 ? traces[0].result : null;
      observations.push({ producers: count, realProducerCalls: real,
        injectedError: f.fault !== null, protocolError: result.protocolError === true,
        ...delta, neutralBytes: result.neutralBytes, frameBytes: result.frameBytes });
      return { ...result, acquired: captured, readPaths: paths };
    };

    const first = await query(session), firstPage = assertPage(first);
    assert.equal(firstPage.scope, 'own');
    assert.equal(firstPage.coverage, 'current-sender-generated');
    assert.deepEqual(firstPage.legacy, { count: null, read: false });
    assert.equal(firstPage.complete, true);
    assert.equal(firstPage.hasMore, true);
    assert.ok(firstPage.items.every(row => row.senderId === FIXED_ACTOR.sessionUuid));
    assert.ok(firstPage.items.some(row => row.titleShortened && row.senderNameShortened));
    const explicitNull = await query(session, { after: null });
    assert.deepEqual(assertPage(explicitNull), firstPage);
    const one = assertPage(await query(session, { limit: 1 }));
    assert.equal(one.items.length, 1);
    const maximum = assertPage(await query(session, { limit: 100 }));
    assert.deepEqual(maximum.items, firstPage.items);
    const recovered = [...firstPage.items.map(row => row.messageId)];
    let page = firstPage, pages = 1;
    while (page.hasMore) {
      assert.ok(pages++ < f.ownIds.length + 1);
      const previous = page.nextAfter;
      page = assertPage(await query(session, { after: previous }));
      assert.ok(page.items.every(row => row.messageId > previous));
      recovered.push(...page.items.map(row => row.messageId));
    }
    assert.deepEqual(recovered, f.ownIds);
    assert.equal(new Set(recovered).size, recovered.length);
    assert.equal(page.nextAfter, null);
    const emptyArgs = { after: f.ownIds.at(-1) };
    const empty = await query(session, emptyArgs, { recordOpens: 0 });
    assert.deepEqual(assertPage(empty).items, []);

    // Data-only size choices use an already acquired result; each actual
    // admitted call still checks its own single fresh producer acquisition.
    const protocolIdRefusal = async (args, id) => {
      assert.ok(Buffer.byteLength(JSON.stringify(id), 'utf8') > 512);
      await withoutProjectReads(f, async () => {
        const before = io.snapshot(), traceCount = f.traces.length, gameCount = f.gameCalls.length;
        assert.equal(f.inQuery, false); f.inQuery = true;
        io.begin(excluded(false), null);
        let frame, paths;
        try { frame = await session.callFrameWithId(TOOL, args, id); }
        finally { paths = io.end(); f.inQuery = false; }
        assert.equal(frame.jsonrpc, '2.0');
        assert.equal(frame.id, id, 'Refuse the complete original ID without truncation.');
        assert.equal(Object.hasOwn(frame, 'result'), false);
        assert.deepEqual(frame.error, {
          code: -32600, message: 'The JSON-RPC request ID exceeds 512 encoded bytes.',
        });
        assert.ok(bytes(frame) <= 2048);
        assert.deepEqual(io.snapshot(), before);
        assert.deepEqual(paths, []);
        assert.equal(f.traces.length, traceCount);
        assert.equal(f.gameCalls.length, gameCount);
        assert.deepEqual(f.forbiddenStore, []); assert.deepEqual(processes.calls, []);
        assert.deepEqual(io.forbidden, []); assert.deepEqual(f.detailCalls, []);
        assert.equal(f.inspectorState.calls, 0);
      });
    };
    assert.ok(first.acquired.items.length >= 2);
    const oneRow = prefix(first.acquired, 1), twoRows = prefix(first.acquired, 2);
    const reducedId = finiteId('prefix-' + era, id =>
      fits(oneRow, id) && !fits(twoRows, id) && errorFits(id));
    assert.ok(Buffer.byteLength(JSON.stringify(reducedId), 'utf8') <= 512);
    const reduced = await query(session, {}, { id: reducedId });
    assert.equal(assertPage(reduced).items.length, 1);
    let legalId = 'outbox-legal-' + era + ':"\\\u{1f600}';
    while (Buffer.byteLength(JSON.stringify(legalId), 'utf8') < 512) legalId += 'x';
    assert.equal(Buffer.byteLength(JSON.stringify(legalId), 'utf8'), 512);
    assert.equal(fits(oneRow, legalId), true);
    const legalPage = await query(session, {}, { id: legalId });
    assert.equal(assertPage(legalPage).items.length, 1);
    const refusingId = finiteId('row-refusal-' + era, id => !fits(oneRow, id) && errorFits(id));
    await protocolIdRefusal({}, refusingId);
    await protocolIdRefusal({}, legalId + 'x');
    const terminalArgs = { after: f.ownIds.at(-2) };
    const terminal = await query(session, terminalArgs);
    const terminalValue = assertPage(terminal);
    assert.equal(terminalValue.items.length, 1); assert.equal(terminalValue.hasMore, false);
    const needlessCursor = { ...terminalValue, hasMore: true, nextAfter: terminalValue.items[0].messageId };
    const terminalId = finiteId('terminal-' + era, id =>
      fits(terminalValue, id) && !fits(needlessCursor, id) && errorFits(id));
    await protocolIdRefusal(terminalArgs, terminalId);
    assert.deepEqual(assertPage(await query(session, terminalArgs, { id: legalId })), terminalValue);
    const emptyFitId = finiteId('empty-fit-' + era, id => fits(empty.payload, id) && id.includes('\\'));
    assert.ok(Buffer.byteLength(JSON.stringify(emptyFitId), 'utf8') <= 512);
    assertPage(await query(session, emptyArgs, { id: emptyFitId, recordOpens: 0 }));
    assert.deepEqual(assertPage(await query(session, emptyArgs, { id: legalId, recordOpens: 0 })), empty.payload);
    const emptyRefusalId = finiteId('empty-refusal-' + era, id => !fits(empty.payload, id) && errorFits(id));
    await protocolIdRefusal(emptyArgs, emptyRefusalId);

    // A separate valid historical record makes the first complete metadata row
    // unreportable at a legal ID. Keep the native512/200 text limits and actual
    // producer/digest checks; restore the original ordinary fixture afterward.
    const firstMessage = f.recordFiles.get(f.ownIds[0]);
    const wideSender = { ...firstMessage.record.sender, name: 'Sender-' + '\u0001'.repeat(190) };
    const wideTitle = 'Title-' + '\u0001'.repeat(500);
    assert.ok(wideSender.name.length <= 200);
    assert.ok(Buffer.byteLength(wideTitle, 'utf8') <= 512);
    const wideRecord = message(PROJECT, wideSender, firstMessage.record.requestId, wideTitle);
    assert.equal(wideRecord.messageId, firstMessage.record.messageId);
    await withBytes(firstMessage.file, Buffer.from(JSON.stringify(wideRecord) + '\n'), async () => {
      const overflow = await query(session, {}, { id: legalId });
      assert.ok(overflow.acquired.items.length > 0, 'The real files producer completed a nonempty acquisition.');
      const required = prefix(overflow.acquired, 1);
      assert.ok(bytes(required) <= 2048, 'The complete native row fits its unchanged producer budget.');
      assert.equal(fits(required, legalId), false, 'The actual legal-ID MCP envelope cannot hold that row.');
      assertError(overflow, 'MCP_OUTPUT_TOO_LARGE');
    });

    // One inert Game callback is separate from all OUTBOX acquisitions. It does
    // not call the Game API, provider, native runtime, inspector or a process.
    io.begin(excluded(false));
    let game;
    try { game = await session.call('shift_game_execute', {
      operation: 'status', input: { agentId: FIXED_ACTOR.sessionUuid },
    }); } finally { io.end(); }
    assert.equal(game.frame.result.isError ?? false, false);
    assert.deepEqual(game.payload, { ok: true, kind: 'synthetic-identity-observer', projectId: PROJECT });
    assert.equal(f.gameCalls.length, 1);
    assert.deepEqual(f.gameCalls[0].actor, FIXED_ACTOR);
    assert.equal(f.gameCalls[0].frozen, true);
    assert.equal(f.gameCalls[0].operation, 'status');
    assert.deepEqual(f.gameCalls[0].input, { agentId: FIXED_ACTOR.sessionUuid });
    assert.equal(f.gameCalls[0].profile.projectId, PROJECT);
    assert.equal(normalized(f.gameCalls[0].profile.root), normalized(f.projectRoot));
    assert.equal(normalized(f.gameCalls[0].profile.privateRoot), normalized(path.join(f.projectRoot, '.nomera-shift')));
    assert.deepEqual(traversals, { prototypes: 1, keys: 1, descriptors: 2 });

    const ownerSession = await attach(createCallerBoundServer({ ...callerOptions, actor: OWNER }));
    const ownerPage = assertPage(await query(ownerSession, { limit: 100 }, { actor: OWNER, owner: true }));
    assert.equal(ownerPage.scope, 'all');
    assert.equal(ownerPage.coverage, 'selected-project-generated');
    assert.deepEqual(ownerPage.legacy, { count: 1, read: false });
    assert.equal(ownerPage.complete, false);
    const ownerIds = [...ownerPage.items.map(row => row.messageId)];
    let ownerNext = ownerPage;
    while (ownerNext.hasMore) {
      assert.ok(ownerIds.length < f.allIds.length);
      ownerNext = assertPage(await query(ownerSession, { after: ownerNext.nextAfter }, { actor: OWNER, owner: true }));
      ownerIds.push(...ownerNext.items.map(row => row.messageId));
    }
    assert.deepEqual(ownerIds, f.allIds);
    await withProfile(f, { ...f.profile, outbox: { ...f.profile.outbox,
      ownerSessionIds: [OWNER.sessionUuid, FIXED_ACTOR.sessionUuid] } }, async () => {
      const current = assertPage(await query(session, {}, { owner: true }));
      assert.equal(current.scope, 'all'); assert.equal(current.complete, false);
    });
    assert.equal(assertPage(await query(session)).scope, 'own');

    const invalidObjects = [
      { after: '' }, { after: f.ownIds[0].toUpperCase() }, { after: f.ownIds[0] + ' ' },
      { after: 'om-incomplete' }, { after: 0 }, { limit: 0 }, { limit: 101 },
      { limit: 1.5 }, { limit: null }, { limit: '1' }, { limit: Number.MAX_SAFE_INTEGER + 1 },
      { actor: FIXED_ACTOR }, { directory: PRIVATE }, { recipient: RECIPIENT },
      { ownerSessionIds: [ACTOR.sessionUuid] }, { project: PRIVATE }, { snapshot: 'x' },
    ];
    for (const args of invalidObjects) await withoutProjectReads(f, async () =>
      assertError(await query(session, args, { producers: 0, preIO: true, recordOpens: 0 }), 'MCP_INPUT_INVALID'));
    // InMemoryTransport retains own undefined fields; these are deliberately
    // labelled non-JSON values, not evidence that a JSON wire can encode them.
    for (const key of ['after', 'limit']) await withoutProjectReads(f, async () =>
      assertError(await query(session, { [key]: undefined }, {
        id: 'undefined-' + key + '-' + era, producers: 0, preIO: true, recordOpens: 0,
      }), 'MCP_INPUT_INVALID'));
    for (const [index, args] of [null, [], PRIVATE, 1, false].entries()) {
      await withoutProjectReads(f, async () => {
        const result = await query(session, args, { id: 'protocol-' + era + '-' + index,
          producers: 0, preIO: true, recordOpens: 0, protocolError: true });
        assert.equal(result.protocolError, true);
      });
    }
    for (const afterId of [f.foreignId, f.otherId])
      assertError(await query(session, { after: afterId }, { lists: 0, recordOpens: 0 }), 'OUTBOX_ACCESS_DENIED');

    const noOutbox = { ...f.profile }; delete noOutbox.outbox;
    await withProfile(f, noOutbox, async () =>
      assertError(await query(session, {}, { lists: 0, recordOpens: 0 }), 'OUTBOX_NOT_CONFIGURED'));
    await withProfile(f, { ...f.profile, outbox: { ...f.profile.outbox, adapter: 'not-files' } }, async () =>
      assertError(await query(session, {}, { producers: 0, recordOpens: 0 }), 'OUTBOX_PROFILE_INVALID'));
    await withProfile(f, { ...f.profile, outbox: { ...f.profile.outbox, directory: 'missing-outbox' } }, async () =>
      assertError(await query(session, {}, { lists: 0, recordOpens: 0 }), 'OUTBOX_READ_UNAVAILABLE'));
    await withProfile(f, { ...f.profile, outbox: { ...f.profile.outbox, recipient: 'different-recipient' } }, async () =>
      assertError(await query(session, {}, { recordOpens: 1 }), 'OUTBOX_MESSAGE_INVALID'));
    const firstRecord = f.recordFiles.get(f.ownIds[0]);
    for (const changed of [
      { ...firstRecord.record, requestDigest: '0'.repeat(64) },
      { ...firstRecord.record, createdAt: '2020-01-02T03:04:05Z' },
      { ...firstRecord.record, extra: PRIVATE },
    ]) await withBytes(firstRecord.file, JSON.stringify(changed) + '\n', async () =>
      assertError(await query(session, {}, { recordOpens: 1 }), 'OUTBOX_MESSAGE_INVALID'));
    const ioFailure = Object.assign(new Error(PRIVATE + ' synthetic read fault'), { code: 'EACCES' });
    assertError(await query(session, {}, {
      recordOpens: 0, readFault: { path: normalized(firstRecord.file), error: ioFailure },
    }), 'OUTBOX_READ_UNAVAILABLE');

    // These explicit exception injections qualify only the consumer's local
    // finite error projection; they are distinct from the real filesystem cases.
    const poisoned = { reads: 0, descriptorFaults: 0 };
    const known = poisonMetadata(new ShiftError('OUTBOX_DIRECTORY_CHANGED', PRIVATE), poisoned);
    const unknown = poisonMetadata(new ShiftError('SOURCE_READ_PATH_DENIED', PRIVATE), poisoned);
    const accessor = poisonMetadata(new ShiftError('OUTBOX_MESSAGE_INVALID', PRIVATE), poisoned);
    Object.defineProperty(accessor, 'code', {
      get() { poisoned.reads++; throw new Error(PRIVATE); }, configurable: true,
    });
    const foreign = poisonMetadata(Object.assign(new Error(PRIVATE), {
      name: 'ShiftError', code: 'OUTBOX_MESSAGE_INVALID',
    }), poisoned);
    const faulting = new Proxy(new ShiftError('OUTBOX_MESSAGE_INVALID', PRIVATE), {
      getOwnPropertyDescriptor(target, key) {
        if (key === 'code') { poisoned.descriptorFaults++; throw new Error(PRIVATE); }
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    for (const [error, code] of [
      [known, 'OUTBOX_DIRECTORY_CHANGED'], [unknown, 'OUTBOX_READ_UNAVAILABLE'],
      [accessor, 'OUTBOX_READ_UNAVAILABLE'], [foreign, 'OUTBOX_READ_UNAVAILABLE'],
      [faulting, 'OUTBOX_READ_UNAVAILABLE'],
    ]) {
      f.fault = () => error;
      try { assertError(await query(session, {}, { real: 0, lists: 0, recordOpens: 0 }), code); }
      finally { f.fault = null; }
    }
    assert.equal(poisoned.reads, 0);
    assert.equal(poisoned.descriptorFaults, 1);

    await withProfile(f, { ...f.profile, projectId: 'different-project' }, async () =>
      assertError(await query(session, {}, { producers: 0, recordOpens: 0 }), 'MCP_PROJECT_CHANGED'));
    await withProfile(f, { schemaVersion: 1, kind: 'source-only', projectId: PROJECT }, async () =>
      assertError(await query(session, {}, { producers: 0, recordOpens: 0 }), 'MCP_PROJECT_CHANGED'));
    assertPage(await query(session));

    const ordinary = await attach(createReadOnlyServer({
      projectPath: f.projectRoot, env: {}, actor: FIXED_ACTOR,
    }));
    assert.deepEqual((await ordinary.catalogue()).map(tool => tool.name), ORDINARY_TOOLS);
    assert.equal(ORDINARY_TOOLS.length, 24);
    await withoutProjectReads(f, async () =>
      assertError(await query(ordinary, {}, { producers: 0, preIO: true, recordOpens: 0 }), 'MCP_TOOL_NOT_FOUND'));

    // The source-only builder skips caller binding, including its invalid
    // actor/dependencies. Existing profile capture at construction still occurs.
    const skipped = { reads: 0 };
    const skippedActor = new Proxy({}, {
      getPrototypeOf() { skipped.reads++; throw new Error('Source-only actor must stay unused.'); },
    });
    const source = await attach(createCallerBoundServer({ projectPath: f.sourceRoot, env: {},
      actor: skippedActor, gameCommand: null, gameDetailWriter: null, gameDetailReader: null }));
    assert.deepEqual((await source.catalogue()).map(tool => tool.name), SOURCE_TOOLS);
    await withoutProjectReads(f, async () =>
      assertError(await query(source, {}, { producers: 0, preIO: true, recordOpens: 0 }), 'MCP_TOOL_NOT_FOUND'));
    assert.equal(skipped.reads, 0);

    // Copy-only export does not move semantic actor validation earlier. These
    // are startup JSON/ordering checks, not remote actor authentication.
    const semanticInvalid = { sessionUuid: 'not-a-uuid', name: 'fixture', extra: true };
    const detached = copyGameMcpActorInput(semanticInvalid);
    assert.deepEqual(detached, semanticInvalid); assert.notEqual(detached, semanticInvalid);
    assert.throws(() => createCallerBoundServer({ ...callerOptions,
      actor: { ...ACTOR, extra: true } }), error =>
      error instanceof TypeError && error.message === 'Invalid trusted Game MCP startup configuration');
    let actorGetterReads = 0;
    const getterActor = { sessionUuid: ACTOR.sessionUuid };
    Object.defineProperty(getterActor, 'name', { enumerable: true,
      get() { actorGetterReads++; throw new Error(PRIVATE); } });
    assert.throws(() => createCallerBoundServer({ ...callerOptions, actor: getterActor,
      gameDetailWriter: null }), error => error.message === 'Invalid JSON member');
    assert.equal(actorGetterReads, 0);
    let earlierActorReads = 0;
    const earlierActor = new Proxy({}, {
      getPrototypeOf() { earlierActorReads++; throw new Error('Actor copy reached too early.'); },
    });
    assert.throws(() => createCallerBoundServer({ ...callerOptions, actor: earlierActor,
      gameCommand: null }), error =>
      error instanceof ShiftError && Object.getOwnPropertyDescriptor(error, 'code')?.value === 'MCP_INPUT_INVALID');
    assert.equal(earlierActorReads, 0);
    let infoGetterReads = 0;
    const invalidInfo = { version: '1' };
    Object.defineProperty(invalidInfo, 'name', { enumerable: true,
      get() { infoGetterReads++; throw new Error(PRIVATE); } });
    assert.throws(() => createGameMcpAdapter({ actor: semanticInvalid, serverInfo: invalidInfo,
      runGameCommand: gameCommand, detailWriter: detailTrap, readDetailPage: detailTrap,
      isGameError: () => false }), error => error.message === 'Invalid JSON member');
    assert.equal(infoGetterReads, 0);

    const actualEra = session.negotiatedEra, actualVersion = session.protocolVersion;
    for (const selected of sessions) {
      assert.equal(selected.negotiatedEra, era);
      await selected.close();
    }
    assert.deepEqual(f.forbiddenStore, []); assert.deepEqual(processes.calls, []);
    assert.deepEqual(io.forbidden, []); assert.deepEqual(f.detailCalls, []);
    assert.equal(f.inspectorState.calls, 0);
    assert.equal(f.gameCalls.length, 1);
    assert.deepEqual(traversals, { prototypes: 1, keys: 1, descriptors: 2 });
    const finalIO = io.snapshot();
    io.restore(); processes.restore(); activeFixture = null;
    assert.deepEqual(fs.readFileSync(f.profileFile), f.profileBytes);
    assert.equal(fs.existsSync(f.dbPath), false);
    assert.equal(fs.existsSync(f.detailsPath), false);
    assert.equal(fs.existsSync(f.operationsPath), false);
    assert.deepEqual(tree(f.root), beforeTree);
    t.diagnostic('OUTBOX_LIST_METADATA_MCP_WIRE ' + JSON.stringify({
      era: actualEra, protocolVersion: actualVersion, calls: observations.length,
      applicationResults: observations.filter(row => !row.protocolError).length,
      protocolRefusals: observations.filter(row => row.protocolError).length,
      producerCalls: observations.reduce((sum, row) => sum + row.producers, 0),
      realProducerCalls: observations.reduce((sum, row) => sum + row.realProducerCalls, 0),
      injectedErrorCalls: observations.filter(row => row.injectedError).length,
      directoryReads: observations.reduce((sum, row) => sum + row.lists, 0),
      recordOpens: observations.reduce((sum, row) => sum + row.recordOpens, 0),
      recordBytes: observations.reduce((sum, row) => sum + row.recordBytes, 0),
      dbPathMetadataChecks: finalIO.dbPathMetadataChecks,
      ownRecoveredIds: recovered.length, ownPages: pages, ownerRecoveredIds: ownerIds.length,
      maxNeutralBytes: Math.max(...observations.filter(row => row.neutralBytes !== null).map(row => row.neutralBytes)),
      maxFrameBytes: Math.max(...observations.map(row => row.frameBytes)),
      sharedIdentityGameObserverCalls: f.gameCalls.length,
      taskStoreCalls: f.forbiddenStore.length, processCalls: processes.calls.length,
      detailCalls: f.detailCalls.length, inspectorCalls: f.inspectorState.calls,
      note: 'Synthetic full records are read internally; pages are live, not snapshots or delivery proof.',
    }));
  });
}
