// Focused caller-only OUTBOX content qualification. Inert owned JSON records
// are read by the unchanged real producer; no publication or delivery occurs.
// Authorized content has its own marker, separate from forbidden diagnostics.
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
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { VERSION } from '../../src/version.mjs';

const TOOL = 'shift_outbox_show';
const PROJECT = 'outbox-show-mcp-c7adfb63';
const RECIPIENT = 'synthetic-content-recipient';
const CONTENT = 'AUTHORIZED_SYNTHETIC_OUTBOX_CONTENT_5774';
const PRIVATE = 'NEVER_EMIT_SYNTHETIC_OUTBOX_ERROR_OR_FOREIGN_5774';
const AT = '2020-01-02T03:04:05.000Z';
const ACTOR = Object.freeze({
  sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: '  Content caller-\u0416  ',
});
const OTHER = Object.freeze({
  sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Other synthetic sender',
});
const ID_PATTERN = '^om-([0-9a-f]{16})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-([0-9a-f]{64})$';
const SOURCE_TOOLS = [
  'shift_doctor', 'shift_source_read', 'shift_source_list', 'shift_source_find', 'shift_source_paths',
];
const ORDINARY_TOOLS = [...SOURCE_TOOLS,
  'shift_roles_list', 'shift_roles_show', 'shift_roles_next',
  'shift_usage_status', 'shift_usage_summary', 'shift_usage_page', 'shift_usage_compare',
  'shift_tasks_list', 'shift_agents_census', 'shift_game_capabilities', 'shift_tasks_show',
  'shift_requests_show', 'shift_history', 'shift_command_check', 'shift_deployments', 'shift_tasks_next',
  'shift_tasks_acceptance', 'shift_tasks_text', 'shift_details_show',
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
  OUTBOX_ACCESS_DENIED: 'The message is outside the selected project or permitted sender view.',
  OUTBOX_MESSAGE_INVALID: 'An eligible OUTBOX message is invalid for this project and recipient.',
  OUTBOX_MESSAGE_CHANGED: 'The OUTBOX message content or file identity changed; restart from its first page.',
  OUTBOX_OFFSET_INVALID: 'Use a byte offset at a complete UTF-8 character boundary within the message.',
  OUTBOX_READ_UNAVAILABLE: 'The configured OUTBOX message could not be read.',
};
const CLIENT_INFO = { name: 'outbox-show-consumer', version: '1' };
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

let activeFixture = null;
function tracedShowOutbox(profile, messageId, input, options) {
  const f = activeFixture;
  if (!f || !f.inQuery) throw new Error('Unexpected OUTBOX content acquisition.');
  const trace = { messageId, input: structuredClone(input), actor: structuredClone(options.actor),
    actorFrozen: Object.isFrozen(options.actor), projectId: profile.projectId,
    realCalls: 0, result: null, injected: f.fault !== null };
  f.traces.push(trace);
  if (f.fault) throw f.fault();
  trace.realCalls++;
  const value = actualOutbox.showOutbox(profile, messageId, input, options);
  // Exact result of this acquisition, before any MCP-only scalar prefix fitting.
  trace.result = structuredClone(value);
  return value;
}
const outboxExports = { ...actualOutbox, showOutbox: tracedShowOutbox };
for (const name of ['listOutbox', 'sendOutbox']) outboxExports[name] = () => {
  activeFixture?.forbiddenOutbox.push(name);
  throw new Error('Content paging must neither enumerate nor publish messages.');
};
const outboxMock = mock.module('../../src/outbox.mjs', { namedExports: outboxExports });
const storeExports = { ...actualStore };
for (const name of ['openStore', 'readRoleContext', 'readTaskInventory', 'readTaskSnapshot'])
  storeExports[name] = () => {
    activeFixture?.forbiddenStore.push(name);
    throw new Error('OUTBOX content must not acquire task authority.');
  };
const storeMock = mock.module('../../src/store.mjs', { namedExports: storeExports });
after(() => { storeMock.restore(); outboxMock.restore(); });
const { createReadOnlyServer, createCallerBoundServer } = await import('../../src/mcp-server.mjs');

const canonical = value => Array.isArray(value) ? '[' + value.map(canonical).join(',') + ']'
  : value && typeof value === 'object'
    ? '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
    : JSON.stringify(value);
function message(projectId, sender, requestId, text) {
  const normalizedSender = { sessionUuid: sender.sessionUuid.toLowerCase(), name: sender.name };
  const title = 'Synthetic content "\u0416\u{1f9ea}"';
  const intent = { projectId, operation: 'outbox.send', requestId, sender: normalizedSender,
    recipient: RECIPIENT, title, text };
  const messageId = 'om-' + sha(projectId).slice(0, 16) + '-' +
    normalizedSender.sessionUuid + '-' + sha(requestId);
  return { schemaVersion: 1, kind: 'shift-outbox-message', messageId, projectId,
    recipient: RECIPIENT, requestId, requestDigest: sha(canonical(intent)),
    sender: normalizedSender, createdAt: AT, title, text };
}
const recordBytes = record => Buffer.from('\ufeff \n' + JSON.stringify(record, null, 2) + ' \r\n', 'utf8');
function fixture(t) {
  const selected = process.env.NOMERA_SHIFT_TEST_ROOT;
  assert.ok(typeof selected === 'string' && path.isAbsolute(selected),
    'The operator must provide an owned absolute NOMERA_SHIFT_TEST_ROOT.');
  const parent = fs.realpathSync.native(selected);
  assert.equal(normalized(parent), normalized(fs.realpathSync.native(os.tmpdir())),
    'TMPDIR/TEMP/TMP and NOMERA_SHIFT_TEST_ROOT must select the same owned parent.');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'outbox-show-')));
  const cleanups = [], inspectorKey = 'outbox-show-inspector:' + root;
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
    if (errors.length) throw new AggregateError(errors, 'Owned OUTBOX-content cleanup failed.');
  });
  const projectRoot = path.join(root, 'ordinary'), sourceRoot = path.join(root, 'source-only');
  fs.mkdirSync(path.join(projectRoot, '.nomera-shift'), { recursive: true });
  fs.mkdirSync(path.join(sourceRoot, '.nomera-shift'), { recursive: true });
  const outbox = path.join(projectRoot, 'outbox'); fs.mkdirSync(outbox);
  const helper = path.join(root, 'synthetic-helper.exe');
  const helperBytes = Buffer.from('Synthetic helper locator; never read or execute.\n');
  fs.writeFileSync(helper, helperBytes, { flag: 'wx' });
  const inspector = path.join(projectRoot, 'inspector.mjs');
  fs.writeFileSync(inspector, 'const state = globalThis[Symbol.for(' + JSON.stringify(inspectorKey) + ')];\n' +
    'if (state) state.calls++;\nthrow new Error("OUTBOX content must not import an inspector.");\n', { flag: 'wx' });
  const profile = { schemaVersion: 1, projectId: PROJECT,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: helper, helperSha256: sha(helperBytes) },
    artifactRoots: ['missing-artifacts'], runner: { module: 'inspector.mjs' },
    outbox: { adapter: 'files', directory: 'outbox', recipient: RECIPIENT,
      ownerSessionIds: [ACTOR.sessionUuid] } };
  const profileFile = path.join(projectRoot, '.nomera-shift', 'profile.json');
  const profileBytes = Buffer.from(JSON.stringify(profile) + '\n');
  fs.writeFileSync(profileFile, profileBytes, { flag: 'wx' });
  fs.writeFileSync(path.join(sourceRoot, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, kind: 'source-only', projectId: 'outbox-show-source-only',
  }) + '\n', { flag: 'wx' });
  const main = message(PROJECT, ACTOR, 'owned-content-0',
    CONTENT + ' ' + 'quoted:"\\ \u0416\u{1f9ea}\ufeff\n'.repeat(80));
  const alternate = message(PROJECT, ACTOR, 'owned-content-1', CONTENT + ' second owned message.');
  const other = message(PROJECT, OTHER, 'other-sender-0', CONTENT + ' configured-owner visibility.');
  const foreign = message('foreign-project', ACTOR, 'foreign-content-0', PRIVATE + ' foreign body.');
  const recordFiles = new Map();
  for (const record of [main, alternate, other, foreign]) {
    assert.equal(Object.keys(record).length, 11);
    const file = path.join(outbox, record.messageId + '.json'), value = recordBytes(record);
    fs.writeFileSync(file, value, { flag: 'wx' });
    recordFiles.set(record.messageId, { file, bytes: value, record });
  }
  return { root, projectRoot, sourceRoot, outbox, helper, inspector, inspectorState,
    profile, profileFile, profileBytes, recordFiles, mainId: main.messageId,
    alternateId: alternate.messageId, otherId: other.messageId, foreignId: foreign.messageId, cleanups,
    dbPath: path.join(projectRoot, '.nomera-shift', 'coordination.sqlite'), detailsPath: path.join(projectRoot, '.nomera-shift', 'details'),
    operationsPath: path.join(projectRoot, '.nomera-shift', 'operations'),
    missingArtifacts: path.join(projectRoot, 'missing-artifacts'),
    traces: [], forbiddenStore: [], forbiddenOutbox: [], gameCalls: [], detailCalls: [],
    fault: null, inQuery: false, fixtureMetadataChanges: 0 };
}

function prohibitProcesses() {
  const names = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const originals = new Map(names.map(name => [name, childProcess[name]]));
  const calls = [];
  let restored = false;
  for (const name of names) childProcess[name] = () => {
    calls.push(name); throw new Error('OUTBOX content must not start any process.');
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
  const recordPaths = new Set([...f.recordFiles.values()].map(item => normalized(item.file)));
  const opened = new Map(), forbidden = [];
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
    if (active && name === 'readdirSync' && resolved === normalized(f.outbox)) stats.lists++;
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
      assert.equal(active, false); assert.equal(opened.size, 0);
      paths = []; deniedBodies = new Set(excluded.map(normalized)); readFault = fault;
      active = true;
    },
    end() {
      active = false; deniedBodies.clear(); readFault = null;
      assert.equal(opened.size, 0, 'Every profile/message descriptor closes.');
      return paths.map(row => ({ ...row }));
    },
    restore() {
      if (restored) return;
      restored = true; active = false; deniedBodies.clear(); readFault = null;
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
      timer = setTimeout(() => reject(new Error('OUTBOX-content fixture operation timed out.')), 15000);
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
    const callWithId = async (name, args, id, protocolError = false) => {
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
        if (protocolError === 'rpc-id') {
          assert.ok(Buffer.byteLength(JSON.stringify(id), 'utf8') > 512);
          assert.deepEqual(frame, { jsonrpc: '2.0', id, error: { code: -32600,
            message: 'The JSON-RPC request ID exceeds 512 encoded bytes.' } });
          assert.equal(JSON.stringify(frame).includes(PRIVATE), false);
          assert.ok(bytes(frame) <= 65536, 'Transport control replies retain their own fixed cap.');
          return { frame, protocolError: true, neutralBytes: null, frameBytes: bytes(frame) };
        }
        if (protocolError) {
          // Non-record arguments are rejected by the SDK envelope before this
          // application's validator. They are not application text results.
          assert.equal(frame.result, undefined);
          assert.equal(frame.error?.code, -32602);
          assert.equal(JSON.stringify(frame).includes(PRIVATE), false);
          assert.ok(bytes(frame) <= 2048);
          return { frame, protocolError: true, neutralBytes: null, frameBytes: bytes(frame) };
        }
        return inspect(frame);
      } finally { manual.delete(id); }
    };
    const catalogue = async () => {
      const tools = [];
      let cursor, count = 0;
      do {
        assert.ok(count++ < CALLER_TOOLS.length);
        const page = await deadline(client.listTools(cursor === undefined ? {} : { cursor }));
        tools.push(...page.tools); cursor = page.nextCursor;
      } while (cursor !== undefined);
      return tools;
    };
    return { call, callWithId, catalogue, close, negotiatedEra, protocolVersion };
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
function scalarPrefix(value, count) {
  const points = Array.from(value.chunk);
  if (count === points.length) return value;
  assert.ok(count > 0 && count < points.length);
  const chunk = points.slice(0, count).join('');
  return { ...value, chunk, nextOffset: value.offset + Buffer.byteLength(chunk, 'utf8') };
}
function assertPage(observation, raw) {
  assert.equal(observation.frame.result.isError ?? false, false);
  const page = observation.payload, acquired = observation.acquired;
  assert.ok(acquired && typeof acquired.chunk === 'string');
  assert.deepEqual(Object.keys(page).sort(),
    ['ok', 'kind', 'messageId', 'offset', 'nextOffset', 'totalBytes', 'sha256', 'snapshot', 'chunk'].sort());
  assert.equal(page.ok, true);
  assert.equal(page.kind, 'outbox-message-page');
  assert.equal(page.messageId, acquired.messageId);
  assert.equal(page.offset, acquired.offset);
  assert.equal(page.totalBytes, raw.length);
  assert.equal(page.sha256, sha(raw));
  assert.match(page.snapshot, /^[a-f0-9]{64}$/);
  assert.equal(page.snapshot, acquired.snapshot);
  const returned = Buffer.from(page.chunk, 'utf8'), end = page.offset + returned.length;
  assert.deepEqual(returned, raw.subarray(page.offset, end));
  assert.equal(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(returned), page.chunk);
  assert.equal(page.nextOffset, end === raw.length ? null : end);
  if (page.offset < raw.length) assert.ok(returned.length > 0, 'No empty nonterminal success.');
  else { assert.equal(returned.length, 0); assert.equal(page.nextOffset, null); }
  const count = Array.from(page.chunk).length, available = Array.from(acquired.chunk).length;
  assert.ok(count <= available);
  assert.deepEqual(page, count === available ? acquired : scalarPrefix(acquired, count));
  if (fits(acquired, observation.frame.id)) assert.deepEqual(page, acquired,
    'Keep the complete fitting producer page, especially a terminal page.');
  else {
    assert.ok(count > 0 && count < available);
    assert.equal(fits(scalarPrefix(acquired, count + 1), observation.frame.id), false,
      'No larger complete scalar prefix fits this actual request ID.');
  }
  return page;
}
function finiteId(label, predicate) {
  // One-byte increments retain escaped Unicode in every actual selected ID,
  // without skipping a narrow output-budget boundary.
  for (let count = 0; count <= 2048; count++) {
    const id = 'outbox-show-' + label + ':"\\\u{1f600}' + 'x'.repeat(count);
    if (predicate(id)) return id;
  }
  assert.fail('No selected finite output boundary for ' + label + '.');
}
const fixedOutputError = textResult({ ok: false, error: {
  code: 'MCP_OUTPUT_TOO_LARGE', message: FIXED.MCP_OUTPUT_TOO_LARGE,
} }, true);
const errorFits = id => bytes(modernFrame(fixedOutputError, id)) <= 2048;
const differentHash = hash => (hash[0] === '0' ? '1' : '0') + hash.slice(1);
function poisonMetadata(error, state) {
  for (const field of ['stack', 'message', 'details']) Object.defineProperty(error, field, {
    configurable: true, get() { state.reads++; throw new Error(PRIVATE); },
  });
  return error;
}

for (const era of ['legacy', 'modern']) {
  test('MCP outbox show content: ' + era, { timeout: 45000, concurrency: false }, async t => {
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
      session = await connect(server, era); sessions.push(session); return session;
    };
    const gameTrap = () => { f.gameCalls.push('game'); throw new Error('No Game operation belongs to content paging.'); };
    const detailTrap = () => { f.detailCalls.push('detail'); throw new Error('No content spill is permitted.'); };
    const session = await attach(createCallerBoundServer({ projectPath: f.projectRoot, env: {}, actor: ACTOR,
      gameCommand: gameTrap, gameDetailWriter: detailTrap, gameDetailReader: detailTrap }));
    const query = async (selected, args, options = {}) => {
      const producers = options.producers ?? 1, real = options.real ?? producers;
      const expectedOpens = options.recordOpens ?? real;
      const record = args && typeof args === 'object' ? f.recordFiles.get(args.messageId) : undefined;
      const expectedRaw = options.raw ?? record?.bytes;
      const before = io.snapshot(), start = f.traces.length;
      let result, paths;
      assert.equal(f.inQuery, false); f.inQuery = true;
      io.begin([f.recordFiles.get(f.foreignId).file, ...(options.excluded ?? [])], options.readFault ?? null);
      try {
        result = options.id === undefined ? await selected.call(TOOL, args)
          : await selected.callWithId(TOOL, args, options.id, options.protocolError ?? false);
      } finally { paths = io.end(); f.inQuery = false; }
      const after = io.snapshot(), traces = f.traces.slice(start);
      assert.equal(traces.length, producers);
      assert.equal(traces.reduce((sum, trace) => sum + trace.realCalls, 0), real);
      for (const trace of traces) {
        const expected = { offset: Object.hasOwn(args, 'offset') ? args.offset : 0, maxOutputBytes: 2048 };
        for (const key of ['snapshot', 'sha256']) if (Object.hasOwn(args, key)) expected[key] = args[key];
        assert.equal(trace.messageId, args.messageId);
        assert.deepEqual(trace.input, expected, 'Only original pins plus the fixed internal producer budget.');
        assert.deepEqual(trace.actor, ACTOR); assert.equal(trace.actorFrozen, true);
        assert.equal(trace.projectId, PROJECT);
      }
      const delta = Object.fromEntries(Object.keys(after).map(key => [key, after[key] - before[key]]));
      assert.equal(delta.lists, 0, 'Show opens one selected record; it never enumerates the directory.');
      assert.equal(delta.recordOpens, expectedOpens);
      assert.equal(delta.recordAttempts, options.recordAttempts ?? expectedOpens);
      assert.equal(delta.recordBytes, expectedOpens ? expectedRaw.length : 0,
        'Every successful record acquisition reads the complete raw record, including at EOF.');
      assert.equal(paths.length, expectedOpens);
      if (expectedOpens) assert.equal(paths[0].path, normalized(record.file));
      if (options.preIO) assert.equal(delta.profileOpens, 0);
      assert.deepEqual(f.forbiddenStore, []); assert.deepEqual(f.forbiddenOutbox, []);
      assert.deepEqual(f.gameCalls, []); assert.deepEqual(f.detailCalls, []);
      assert.deepEqual(processes.calls, []); assert.deepEqual(io.forbidden, []);
      assert.equal(f.inspectorState.calls, 0);
      observations.push({ producers, realProducerCalls: real, injectedError: f.fault !== null,
        protocolError: result.protocolError === true, ...delta,
        neutralBytes: result.neutralBytes, frameBytes: result.frameBytes });
      return { ...result, acquired: traces.length === 1 ? traces[0].result : null };
    };
    const tools = await session.catalogue();
    assert.deepEqual(tools.map(tool => tool.name), CALLER_TOOLS);
    assert.equal(tools.length, 67);
    const descriptor = tools.find(tool => tool.name === TOOL);
    assert.deepEqual(descriptor.inputSchema, { type: 'object', properties: {
      messageId: { type: 'string', pattern: ID_PATTERN },
      offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      snapshot: { type: 'string', pattern: '^[0-9a-f]{64}$' },
      sha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    }, required: ['messageId'], additionalProperties: false });
    assert.deepEqual(descriptor.annotations, {
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    assert.equal(f.traces.length, 0);
    const main = f.recordFiles.get(f.mainId), raw = main.bytes;
    assert.ok(raw.length > 2048);
    assert.ok(raw.subarray(0, 3).equals(Buffer.from('\ufeff')));
    assert.ok(raw.subarray(-3).equals(Buffer.from(' \r\n')));
    const first = await query(session, { messageId: f.mainId });
    const firstPage = assertPage(first, raw);
    assert.ok(firstPage.chunk.startsWith('\ufeff'));
    let current = firstPage;
    const chunks = [], returnedOffsets = [];
    let page = firstPage, pages = 0;
    while (true) {
      assert.ok(pages++ < 64, 'Bound this selected small fixture traversal.');
      returnedOffsets.push(page.offset); chunks.push(Buffer.from(page.chunk, 'utf8'));
      assert.equal(page.snapshot, firstPage.snapshot); assert.equal(page.sha256, firstPage.sha256);
      if (page.nextOffset === null) break;
      page = assertPage(await query(session, { messageId: f.mainId, offset: page.nextOffset,
        snapshot: firstPage.snapshot, sha256: firstPage.sha256 }), raw);
    }
    const recovered = Buffer.concat(chunks);
    assert.deepEqual(recovered, raw);
    assert.equal(sha(recovered), firstPage.sha256);
    assert.ok(recovered.includes(Buffer.from(CONTENT)));
    assert.equal(new Set(returnedOffsets).size, returnedOffsets.length);
    assert.ok(pages > 1);

    const interiorBom = raw.indexOf(Buffer.from('\ufeff'), 3);
    assert.ok(interiorBom > 3);
    const bom = assertPage(await query(session, { messageId: f.mainId, offset: interiorBom,
      snapshot: current.snapshot, sha256: current.sha256 }), raw);
    assert.ok(bom.chunk.startsWith('\ufeff'));
    const badBoundary = raw.indexOf(Buffer.from('\u{1f9ea}')) + 1;
    assert.ok(badBoundary > 0 && (raw[badBoundary] & 0xc0) === 0x80);
    assertError(await query(session, { messageId: f.mainId, offset: badBoundary,
      snapshot: current.snapshot }), 'OUTBOX_OFFSET_INVALID');
    assertError(await query(session, { messageId: f.mainId, offset: raw.length + 1,
      snapshot: current.snapshot }), 'OUTBOX_OFFSET_INVALID');

    const refuseRpcId = async (id, args) => {
      assert.ok(Buffer.byteLength(JSON.stringify(id), 'utf8') > 512);
      await withoutProjectReads(f, async () => {
        const result = await query(session, args, {
          id, producers: 0, preIO: true, protocolError: 'rpc-id',
        });
        assert.equal(result.protocolError, true);
        assert.equal(result.acquired, null);
      });
    };
    const onePoint = scalarPrefix(first.acquired, 1);
    const reducedId = finiteId('reduced-' + era, id =>
      fits(onePoint, id) && !fits(firstPage, id) && errorFits(id));
    assert.ok(Buffer.byteLength(JSON.stringify(reducedId), 'utf8') <= 512);
    const reduced = assertPage(await query(session, { messageId: f.mainId }, { id: reducedId }), raw);
    assert.ok(Buffer.byteLength(reduced.chunk) < Buffer.byteLength(firstPage.chunk));
    const noPointId = finiteId('no-scalar-' + era, id => !fits(onePoint, id) && errorFits(id));
    await refuseRpcId(noPointId, { messageId: f.mainId });

    let terminalOffset = raw.length - 200;
    while ((raw[terminalOffset] & 0xc0) === 0x80) terminalOffset++;
    const terminalArgs = { messageId: f.mainId, offset: terminalOffset,
      snapshot: current.snapshot, sha256: current.sha256 };
    const terminal = await query(session, terminalArgs);
    const terminalPage = assertPage(terminal, raw);
    assert.equal(terminal.acquired.nextOffset, null);
    assert.equal(terminalPage.nextOffset, null);
    const terminalShortId = finiteId('terminal-short-' + era, id =>
      fits(scalarPrefix(terminal.acquired, 1), id) && !fits(terminalPage, id) && errorFits(id));
    await refuseRpcId(terminalShortId, terminalArgs);
    const tailArgs = { messageId: f.mainId, offset: raw.length - 3, snapshot: current.snapshot };
    const tail = assertPage(await query(session, tailArgs), raw);
    assert.equal(tail.chunk, ' \r\n'); assert.equal(tail.nextOffset, null);
    const tailFitId = finiteId('terminal-fit-' + era, id =>
      fits(tail, id) && bytes(modernFrame(textResult(tail), id)) >= 2038);
    await refuseRpcId(tailFitId, tailArgs);
    const eofArgs = { messageId: f.mainId, offset: raw.length,
      snapshot: current.snapshot, sha256: current.sha256 };
    const eof = assertPage(await query(session, eofArgs), raw);
    assert.equal(eof.chunk, ''); assert.equal(eof.nextOffset, null);
    const eofFitId = finiteId('eof-fit-' + era, id =>
      fits(eof, id) && bytes(modernFrame(textResult(eof), id)) >= 2038);
    await refuseRpcId(eofFitId, eofArgs);
    const eofRefuseId = finiteId('eof-refusal-' + era, id => !fits(eof, id) && errorFits(id));
    await refuseRpcId(eofRefuseId, eofArgs);

    // The admitted maximum still trims a nonterminal page, and keeps complete
    // terminal/tail/EOF pages that fit. No producer runs for an oversized ID.
    const legalId = 'I'.repeat(510);
    assert.equal(Buffer.byteLength(JSON.stringify(legalId), 'utf8'), 512);
    const legalReduced = assertPage(await query(session, { messageId: f.mainId }, { id: legalId }), raw);
    assert.ok(Buffer.byteLength(legalReduced.chunk) < Buffer.byteLength(firstPage.chunk));
    assert.deepEqual(assertPage(await query(session, terminalArgs, { id: legalId }), raw), terminalPage);
    assert.deepEqual(assertPage(await query(session, tailArgs, { id: legalId }), raw), tail);
    assert.deepEqual(assertPage(await query(session, eofArgs, { id: legalId }), raw), eof);
    await refuseRpcId(legalId + 'I', { messageId: f.mainId });

    const invalidObjects = [
      {}, { messageId: f.mainId.toUpperCase() }, { messageId: f.mainId + ' ' }, { messageId: 7 },
      { messageId: f.mainId, offset: -1 }, { messageId: f.mainId, offset: 1.5 },
      { messageId: f.mainId, offset: Number.MAX_SAFE_INTEGER + 1 },
      { messageId: f.mainId, offset: 1 },
      { messageId: f.mainId, snapshot: null }, { messageId: f.mainId, snapshot: 'A'.repeat(64) },
      { messageId: f.mainId, sha256: 'f'.repeat(63) }, { messageId: f.mainId, sha256: null },
      { messageId: f.mainId, actor: ACTOR }, { messageId: f.mainId, directory: PRIVATE },
      { messageId: f.mainId, maxOutputBytes: 1024 },
    ];
    for (const args of invalidObjects) await withoutProjectReads(f, async () =>
      assertError(await query(session, args, { producers: 0, preIO: true }), 'MCP_INPUT_INVALID'));
    // Own undefined fields are an InMemoryTransport probe, not JSON wire data.
    for (const key of ['messageId', 'offset', 'snapshot', 'sha256'])
      await withoutProjectReads(f, async () =>
        assertError(await query(session, { messageId: f.mainId, [key]: undefined }, {
          id: 'undefined-' + key + '-' + era, producers: 0, preIO: true,
        }), 'MCP_INPUT_INVALID'));
    for (const [index, args] of [null, [], PRIVATE].entries())
      await withoutProjectReads(f, async () => {
        const result = await query(session, args, { id: 'protocol-' + era + '-' + index,
          producers: 0, preIO: true, protocolError: true });
        assert.equal(result.protocolError, true);
      });

    assertError(await query(session, { messageId: f.mainId,
      sha256: differentHash(current.sha256) }), 'OUTBOX_MESSAGE_CHANGED');
    assertError(await query(session, { messageId: f.mainId,
      snapshot: differentHash(current.snapshot) }), 'OUTBOX_MESSAGE_CHANGED');
    const alternate = f.recordFiles.get(f.alternateId);
    const alternatePage = assertPage(await query(session, { messageId: f.alternateId }), alternate.bytes);
    assert.notEqual(alternatePage.snapshot, current.snapshot);
    assertError(await query(session, { messageId: f.mainId, offset: 3,
      snapshot: alternatePage.snapshot, sha256: current.sha256 }), 'OUTBOX_MESSAGE_CHANGED');
    assertError(await query(session, { messageId: f.foreignId }, { recordOpens: 0 }), 'OUTBOX_ACCESS_DENIED');

    const other = f.recordFiles.get(f.otherId);
    const ownerPage = assertPage(await query(session, { messageId: f.otherId }), other.bytes);
    await withProfile(f, { ...f.profile, outbox: { ...f.profile.outbox, ownerSessionIds: [] } }, async () =>
      assertError(await query(session, { messageId: f.otherId, offset: 3,
        snapshot: ownerPage.snapshot, sha256: ownerPage.sha256 },
      { recordOpens: 0, excluded: [other.file] }), 'OUTBOX_ACCESS_DENIED'));
    await withProfile(f, { ...f.profile, outbox: { ...f.profile.outbox, recipient: 'changed-recipient' } }, async () =>
      assertError(await query(session, { messageId: f.mainId, offset: 3,
        snapshot: current.snapshot, sha256: current.sha256 }), 'OUTBOX_MESSAGE_INVALID'));
    await withProfile(f, { ...f.profile, projectId: 'changed-project' }, async () =>
      assertError(await query(session, { messageId: f.mainId }, { producers: 0 }), 'MCP_PROJECT_CHANGED'));
    await withProfile(f, { schemaVersion: 1, kind: 'source-only', projectId: PROJECT }, async () =>
      assertError(await query(session, { messageId: f.mainId }, { producers: 0 }), 'MCP_PROJECT_CHANGED'));
    const noOutbox = { ...f.profile }; delete noOutbox.outbox;
    await withProfile(f, noOutbox, async () =>
      assertError(await query(session, { messageId: f.mainId }, { recordOpens: 0 }), 'OUTBOX_NOT_CONFIGURED'));
    const missingId = message(PROJECT, ACTOR, 'missing-inert-record', CONTENT).messageId;
    assertError(await query(session, { messageId: missingId }, { recordOpens: 0 }), 'OUTBOX_READ_UNAVAILABLE');
    const readFailure = Object.assign(new Error(PRIVATE + ' synthetic I/O failure'), { code: 'EACCES' });
    assertError(await query(session, { messageId: f.mainId }, { recordOpens: 0, recordAttempts: 1,
      readFault: { path: normalized(main.file), error: readFailure } }), 'OUTBOX_READ_UNAVAILABLE');

    // These are owned fixture changes outside guarded queries. Each restoration
    // is followed by a genuine new first page; old identity snapshots are not
    // reused as though restoring bytes also restored file metadata.
    let fixtureByteMutationCases = 0;
    const invalidRecord = recordBytes({ ...main.record, requestDigest: differentHash(main.record.requestDigest) });
    await withBytes(main.file, invalidRecord, async () => {
      fixtureByteMutationCases++;
      assertError(await query(session, { messageId: f.mainId }, { raw: invalidRecord }), 'OUTBOX_MESSAGE_INVALID');
    });
    current = assertPage(await query(session, { messageId: f.mainId }), raw);
    const changedRecord = recordBytes(message(PROJECT, ACTOR, main.record.requestId, CONTENT + ' changed intent.'));
    await withBytes(main.file, changedRecord, async () => {
      fixtureByteMutationCases++;
      assertError(await query(session, { messageId: f.mainId, offset: 3,
        snapshot: current.snapshot, sha256: current.sha256 }, { raw: changedRecord }), 'OUTBOX_MESSAGE_CHANGED');
    });
    current = assertPage(await query(session, { messageId: f.mainId }), raw);
    const oldIdentitySnapshot = current.snapshot, metadata = fs.statSync(main.file);
    fs.utimesSync(main.file, metadata.atime, new Date(metadata.mtimeMs + 2000));
    f.fixtureMetadataChanges++;
    assert.notEqual(fs.statSync(main.file).mtimeMs, metadata.mtimeMs);
    assertError(await query(session, { messageId: f.mainId, offset: 3,
      snapshot: oldIdentitySnapshot, sha256: current.sha256 }), 'OUTBOX_MESSAGE_CHANGED');
    current = assertPage(await query(session, { messageId: f.mainId }), raw);
    assert.equal(current.sha256, firstPage.sha256);
    assert.notEqual(current.snapshot, oldIdentitySnapshot);
    assert.deepEqual(fs.readFileSync(main.file), raw);

    // Local error-map probes are explicit wrapper faults, not filesystem proof.
    // OUTBOX_LIMIT_INVALID belongs to List and must not enter Show's allowlist.
    const poisoned = { reads: 0, descriptorFaults: 0 };
    const known = poisonMetadata(new ShiftError('OUTBOX_OFFSET_INVALID', PRIVATE), poisoned);
    const notShow = poisonMetadata(new ShiftError('OUTBOX_LIMIT_INVALID', PRIVATE), poisoned);
    const foreign = poisonMetadata(Object.assign(new Error(PRIVATE), { name: 'ShiftError' }), poisoned);
    Object.defineProperty(foreign, 'code', {
      get() { poisoned.reads++; throw new Error(PRIVATE); }, configurable: true,
    });
    const descriptorFault = new Proxy(new ShiftError('OUTBOX_MESSAGE_CHANGED', PRIVATE), {
      getOwnPropertyDescriptor(target, key) {
        if (key === 'code') { poisoned.descriptorFaults++; throw new Error(PRIVATE); }
        return Reflect.getOwnPropertyDescriptor(target, key);
      },
    });
    for (const [error, code] of [
      [known, 'OUTBOX_OFFSET_INVALID'], [notShow, 'OUTBOX_READ_UNAVAILABLE'],
      [foreign, 'OUTBOX_READ_UNAVAILABLE'], [descriptorFault, 'OUTBOX_READ_UNAVAILABLE'],
    ]) {
      f.fault = () => error;
      try { assertError(await query(session, { messageId: f.mainId }, { real: 0 }), code); }
      finally { f.fault = null; }
    }
    assert.equal(poisoned.reads, 0); assert.equal(poisoned.descriptorFaults, 1);

    const ordinary = await attach(createReadOnlyServer({ projectPath: f.projectRoot, env: {} }));
    assert.deepEqual((await ordinary.catalogue()).map(tool => tool.name), ORDINARY_TOOLS);
    const source = await attach(createCallerBoundServer({ projectPath: f.sourceRoot, env: {},
      actor: ACTOR, gameCommand: gameTrap, gameDetailWriter: detailTrap, gameDetailReader: detailTrap }));
    assert.deepEqual((await source.catalogue()).map(tool => tool.name), SOURCE_TOOLS);
    for (const hidden of [ordinary, source]) await withoutProjectReads(f, async () =>
      assertError(await query(hidden, { messageId: f.mainId }, { producers: 0, preIO: true }), 'MCP_TOOL_NOT_FOUND'));

    const actualEra = session.negotiatedEra, actualVersion = session.protocolVersion;
    for (const selected of sessions) {
      assert.equal(selected.negotiatedEra, era); await selected.close();
    }
    const finalIO = io.snapshot();
    assert.deepEqual(f.forbiddenStore, []); assert.deepEqual(f.forbiddenOutbox, []);
    assert.deepEqual(f.gameCalls, []); assert.deepEqual(f.detailCalls, []);
    assert.deepEqual(processes.calls, []); assert.deepEqual(io.forbidden, []);
    assert.equal(f.inspectorState.calls, 0);
    io.restore(); processes.restore(); activeFixture = null;
    assert.deepEqual(fs.readFileSync(f.profileFile), f.profileBytes);
    assert.equal(fs.existsSync(f.dbPath), false); assert.equal(fs.existsSync(f.detailsPath), false);
    assert.equal(fs.existsSync(f.operationsPath), false);
    assert.deepEqual(tree(f.root), beforeTree);
    t.diagnostic('OUTBOX_SHOW_CONTENT_MCP_WIRE ' + JSON.stringify({
      era: actualEra, protocolVersion: actualVersion, calls: observations.length,
      applicationResults: observations.filter(row => !row.protocolError).length,
      protocolRefusals: observations.filter(row => row.protocolError).length,
      producerCalls: observations.reduce((sum, row) => sum + row.producers, 0),
      realProducerCalls: observations.reduce((sum, row) => sum + row.realProducerCalls, 0),
      injectedErrorCalls: observations.filter(row => row.injectedError).length,
      recordOpens: observations.reduce((sum, row) => sum + row.recordOpens, 0),
      recordBytes: observations.reduce((sum, row) => sum + row.recordBytes, 0),
      directoryReads: observations.reduce((sum, row) => sum + row.lists, 0),
      dbPathMetadataChecks: finalIO.dbPathMetadataChecks,
      recoveredBytes: recovered.length, recoveredSha256: sha(recovered), reconstructionPages: pages,
      fixtureByteMutationCases, fixtureTimestampChanges: f.fixtureMetadataChanges,
      maxNeutralBytes: Math.max(...observations.filter(row => row.neutralBytes !== null).map(row => row.neutralBytes)),
      maxFrameBytes: Math.max(...observations.map(row => row.frameBytes)),
      taskStoreCalls: f.forbiddenStore.length, otherOutboxCalls: f.forbiddenOutbox.length,
      gameCalls: f.gameCalls.length, processCalls: processes.calls.length,
      detailCalls: f.detailCalls.length, inspectorCalls: f.inspectorState.calls,
      note: 'Exact authorized record bytes; each accepted page reads a full bounded record. No delivery proof.',
    }));
  });
}
