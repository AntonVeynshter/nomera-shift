// Real SQLite stored-content qualification through the default snapshot reader.
// Explicit descriptor/delegate faults remain separate from stored JSON cases.
import test, { after, mock } from 'node:test';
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
import * as actualStore from '../../src/store.mjs';
import * as actualProfile from '../../src/profile.mjs';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteClient } from '../../src/sqlite-client.mjs';
import { importStore } from '../../src/sqlite-import.mjs';
import { snapshotSqliteTree, assertSqliteReadOnlyTree, withSqliteReadOnlySQL } from '../support/sqlite-readonly.mjs';
import { projectTaskAcceptance } from '../../src/task-acceptance.mjs';
import { StoreError } from '../../src/store.mjs';
import { VERSION } from '../../src/version.mjs';

const TOOL = 'shift_tasks_acceptance';
const PROJECT = 'task-acceptance-content-c7adfb63';
const TASK_ID = 'stored-acceptance-task';
const CONTENT = 'AUTHORIZED_SYNTHETIC_ACCEPTANCE_CONTENT_5774';
const PRIVATE = 'NEVER_EMIT_SYNTHETIC_TASK_OR_ERROR_DATA_5774';
const ACTOR = Object.freeze({
  sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Acceptance reader',
});
const SOURCE_TOOLS = [
  'shift_doctor', 'shift_source_read', 'shift_source_list', 'shift_source_find', 'shift_source_paths',
];
const ORDINARY_TOOLS = [...SOURCE_TOOLS,
  'shift_roles_list', 'shift_roles_show', 'shift_roles_next',
  'shift_usage_status', 'shift_usage_summary', 'shift_usage_page', 'shift_usage_compare',
  'shift_tasks_list', 'shift_agents_census', 'shift_game_capabilities', 'shift_tasks_show',
  'shift_requests_show', 'shift_history', 'shift_command_check', 'shift_deployments', 'shift_tasks_next', TOOL,
  'shift_tasks_text', 'shift_details_show',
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
  TASK_NOT_FOUND: 'The requested task was not found in the existing task authority.',
  TASKS_STORE_UNAVAILABLE: 'The existing task authority could not be read; no empty inventory was inferred.',
  TASK_ACCEPTANCE_INVALID: 'The task authority did not provide valid stored task acceptance.',
  TASK_ACCEPTANCE_PAGE_INVALID: 'Use a complete UTF-8 byte offset within the task acceptance document.',
  TASK_ACCEPTANCE_SNAPSHOT_MISMATCH: 'The task acceptance document changed; restart from offset zero.',
  TASK_ACCEPTANCE_UNAVAILABLE: 'Task acceptance content could not be returned.',
};
const CLIENT_INFO = { name: 'task-acceptance-content-consumer', version: '1' };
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
function acceptance() {
  return {
    criterion: {
      type: 'synthetic-independent-check', note: CONTENT,
      evidence: { sha256: '7'.repeat(64), deployment: 'owned-synthetic-deployment' },
      text: 'A'.repeat(80) + '\u{1f9ea}\u0416"\\\n'.repeat(90),
    },
    requiresAuthorAcceptance: true,
    authority: { label: 'Complete author requirement', optional: null, enabled: false },
    extension: [CONTENT, 0, -7.5, true, false, null, { keep: 'all JSON extension fields' }],
  };
}
const task = (changes = {}) => ({
  projectId: PROJECT, id: TASK_ID, revision: 7, state: 'open',
  assignment: null, run: null, acceptance: acceptance(),
  title: PRIVATE, comments: [{ body: PRIVATE }], references: [PRIVATE], artifactPaths: [PRIVATE],
  ...changes,
});
// Independent oracle from the owned fixture, never a second producer call.
const documentFor = value => ({
  schema: 'shift.task-acceptance.v1', projectId: value.projectId, taskId: value.id,
  revision: value.revision, acceptance: value.acceptance,
});
const documentBytes = value => Buffer.from(JSON.stringify(documentFor(value)) + '\n', 'utf8');

// Build ordinary committed history, then import the selected historical JSON
// card through the public portable-store path before any guarded MCP read.
function seedTasks(dbPath, values) {
  const seedPath = dbPath + '.seed.sqlite';
  const store = actualStore.openStore({ adapter: 'sqlite', dbPath: seedPath,
    projectId: PROJECT, initialize: true, authorize: () => true });
  try {
    for (const [index, value] of values.entries()) {
      let current = store.createTask({ id: value.id, title: 'Owned content fixture',
        acceptance: 'Owned content fixture', source: 'qualification', nextAction: 'Read stored content' },
      { actor: ACTOR, requestId: 'seed-' + index + '-create' });
      while (current.revision < value.revision) current = store.commentTask(current.target.id,
        { text: 'Owned historical revision ' + current.revision }, {
          actor: ACTOR, requestId: 'seed-' + index + '-comment-' + current.revision,
          expectedRevision: current.revision, assignmentId: null, assignmentGeneration: 0,
        });
      assert.equal(current.target.kind, 'task');
      assert.equal(current.target.id, value.id);
      assert.equal(current.revision, value.revision);
    }
  } finally { store.close(); }
  const source = createSqliteClient({ dbPath: seedPath, projectId: PROJECT });
  let data;
  try { data = source.call('export'); } finally { source.close(); }
  for (const entry of data.tasks) entry.task = {
    assignmentGeneration: entry.task.assignmentGeneration,
    ...structuredClone(values.find(value => value.id === entry.task.id)),
  };
  assert.equal(importStore({ dbPath, projectId: PROJECT, data }).imported, true);
  const imported = createSqliteClient({ dbPath, projectId: PROJECT });
  try {
    const result = imported.call('export');
    assert.deepEqual(result.tasks.map(entry => entry.task), data.tasks.map(entry => entry.task));
    assert.deepEqual(result.events, data.events);
    assert.deepEqual(result.receipts, data.receipts);
    assert.deepEqual(result.requestEvents, data.requestEvents);
    return result;
  } finally { imported.close(); }
}

let activeFixture = null;
function tracedReadTaskSnapshot(options, taskId, selection) {
  const f = activeFixture;
  assert.ok(f?.expectedCall, 'Only an admitted task read may acquire its SQLite authority.');
  assert.deepEqual(Object.keys(options).sort(),
    ['kind', 'adapter', 'dbPath', 'projectId', 'operationContext'].sort());
  assert.equal(options.adapter, 'sqlite');
  assert.equal(options.dbPath, f.dbPath);
  assert.equal(options.projectId, PROJECT);
  assert.equal(options.operationContext, f.requestContexts.at(-1),
    'The real default reader receives the original operation context.');
  assert.equal(taskId, f.expectedCall.taskId);
  const trace = { kind: 'readTaskSnapshot', taskId, closeCalls: 0, actualCloses: 0, returned: false };
  f.readTraces.push(trace);
  const close = DatabaseSync.prototype.close;
  DatabaseSync.prototype.close = function (...args) {
    trace.closeCalls++;
    const result = Reflect.apply(close, this, args);
    trace.actualCloses++;
    return result;
  };
  try {
    const value = actualStore.readTaskSnapshot(options, taskId, selection);
    trace.returned = true;
    if (f.readerFault) throw f.readerFault;
    return value;
  } finally { DatabaseSync.prototype.close = close; }
}
// Observe the native profile-to-Store boundary; ordinary reader factories do
// not expose a context hook. Delegate unchanged and retain its original handle.
function tracedTaskStoreOptions(profile) {
  const options = actualProfile.taskStoreOptions(profile);
  assert.ok(activeFixture?.expectedCall, 'Only an admitted read may select task storage.');
  assert.ok(options.operationContext && typeof options.operationContext === 'object');
  activeFixture.requestContexts.push(options.operationContext);
  return options;
}
const profileMock = mock.module('../../src/profile.mjs', {
  namedExports: { ...actualProfile, taskStoreOptions: tracedTaskStoreOptions },
});
after(() => profileMock.restore());
const storeMock = mock.module('../../src/store.mjs', {
  namedExports: { ...actualStore, readTaskSnapshot: tracedReadTaskSnapshot },
});
after(() => storeMock.restore());
const { createReadOnlyServer, createCallerBoundServer } = await import('../../src/mcp-server.mjs');

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-task-acceptance-mcp-')));
  const cleanups = [];
  t.after(async () => {
    const errors = [];
    for (const close of cleanups.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    activeFixture = null;
    try { fs.rmSync(root, { recursive: true, force: true }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Owned acceptance MCP cleanup failed.');
  });
  const projectRoot = path.join(root, 'ordinary'), sourceRoot = path.join(root, 'source-only');
  const dbPath = path.join(projectRoot, '.nomera-shift', 'coordination.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.mkdirSync(path.join(sourceRoot, '.nomera-shift'), { recursive: true });
  const inspector = path.join(projectRoot, 'synthetic-inspector.mjs');
  fs.writeFileSync(inspector, 'throw new Error("Acceptance content must never import an inspector.");\n', { flag: 'wx' });
  const profile = { schemaVersion: 1, projectId: PROJECT,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite' },
    artifactRoots: ['missing-artifacts'], runner: { module: 'synthetic-inspector.mjs' } };
  const profileFile = path.join(projectRoot, '.nomera-shift', 'profile.json');
  const profileBytes = Buffer.from(JSON.stringify(profile) + '\n');
  fs.writeFileSync(profileFile, profileBytes, { flag: 'wx' });
  fs.writeFileSync(path.join(sourceRoot, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, kind: 'source-only', projectId: 'acceptance-source-only',
  }) + '\n', { flag: 'wx' });
  const data = seedTasks(dbPath, [task()]);
  const f = { root, projectRoot, sourceRoot, inspector, profile, profileFile, profileBytes,
    dbPath, detailsPath: path.join(projectRoot, '.nomera-shift', 'details'),
    missingArtifacts: path.join(projectRoot, 'missing-artifacts'), cleanups, data,
    seedCounter: 0, expectedCall: null, readerFault: null, requestContexts: [], readTraces: [] };
  activeFixture = f;
  return f;
}

function normalized(file) {
  if (typeof file !== 'string') return null;
  const value = path.resolve(file);
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

// The observer runs outside the measured tool call and keeps the reader marks
// stable while the real Store opens/closes. It never substitutes the selector.
async function unchangedAuthority(f, options, operation) {
  if (options.openAttempts === 0) return withSqliteReadOnlySQL(operation);
  let observer, before;
  try {
    if (options.logical !== false) {
      observer = createSqliteClient({ dbPath: f.dbPath,
        projectId: options.authorityProjectId ?? PROJECT, readOnly: true });
      before = observer.call('export');
    }
    const physical = snapshotSqliteTree(f.root);
    const value = await withSqliteReadOnlySQL(operation);
    if (observer) assert.deepEqual(observer.call('export'), before,
      'One read cannot alter any task, resource, event, receipt or ledger.');
    assertSqliteReadOnlyTree(physical, snapshotSqliteTree(f.root), { root: f.root, dbPath: f.dbPath });
    return value;
  } finally { observer?.close(); }
}

function forbidProcesses() {
  const names = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const originals = new Map(names.map(name => [name, childProcess[name]]));
  const forbidden = [];
  let restored = false;
  for (const name of names) childProcess[name] = () => {
    forbidden.push(name);
    throw new Error('Content reads must not execute a helper, payload or inspector.');
  };
  syncBuiltinESMExports();
  return { forbidden, restore() {
    if (restored) return;
    restored = true;
    for (const [name, original] of originals) childProcess[name] = original;
    syncBuiltinESMExports();
  } };
}

function guardFiles(f) {
  const names = ['lstatSync', 'statSync', 'openSync', 'readFileSync', 'readdirSync',
    'writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'rmSync'];
  const originals = new Map(names.map(name => [name, fs[name]]));
  const forbidden = [];
  let dbMetadataChecks = 0, restored = false;
  for (const [name, original] of originals) fs[name] = function (file, ...args) {
    if (!f.expectedCall) return original.call(fs, file, ...args);
    const resolved = normalized(file), database = normalized(f.dbPath);
    if (['lstatSync', 'statSync'].includes(name) && resolved === database) {
      dbMetadataChecks++;
      const stat = original.call(fs, file, ...args);
      assert.equal(stat.isFile(), true);
      return stat;
    }
    const destinations = name === 'renameSync' ? [resolved, normalized(args[0])] : [resolved];
    const openWrite = name === 'openSync' && (typeof args[0] === 'string'
      ? /[wa+]/.test(args[0]) : (args[0] & (fs.constants.O_WRONLY | fs.constants.O_RDWR |
        fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND)) !== 0);
    const write = openWrite || ['writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'rmSync'].includes(name);
    const denied = [database, normalized(f.detailsPath), normalized(f.inspector), normalized(f.missingArtifacts)];
    if (destinations.some(value => value && (denied.some(target => value === target ||
        value.startsWith(target + path.sep)) || write &&
        (value === normalized(f.root) || value.startsWith(normalized(f.root) + path.sep))))) {
      forbidden.push(name);
      throw new Error('No raw authority, detail, artifact, inspector or fixture write during a content call.');
    }
    return original.call(fs, file, ...args);
  };
  syncBuiltinESMExports();
  return { forbidden, get dbMetadataChecks() { return dbMetadataChecks; }, restore() {
    if (restored) return;
    restored = true;
    for (const [name, original] of originals) fs[name] = original;
    syncBuiltinESMExports();
  } };
}
async function withoutProjectReads(f, operation) {
  const names = ['lstatSync', 'statSync', 'openSync', 'readFileSync', 'readdirSync', 'realpathSync'];
  const originals = new Map(names.map(name => [name, fs[name]]));
  const reads = [], root = normalized(f.root);
  const wrap = (name, original) => function (file, ...args) {
    const resolved = normalized(file);
    if (resolved && (resolved === root || resolved.startsWith(root + path.sep))) {
      reads.push(name);
      throw new Error('Closed or hidden task-show arguments reached project I/O.');
    }
    return original.call(fs, file, ...args);
  };
  for (const [name, original] of originals) {
    fs[name] = wrap(name, original);
    if (name === 'realpathSync') fs[name].native = wrap('realpathSync.native', original.native);
  }
  syncBuiltinESMExports();
  try {
    await operation();
    assert.deepEqual(reads, []);
  } finally {
    for (const [name, original] of originals) fs[name] = original;
    syncBuiltinESMExports();
  }
}
async function withProfile(f, value, operation) {
  fs.writeFileSync(f.profileFile, JSON.stringify(value) + '\n');
  try { return await operation(); }
  finally { fs.writeFileSync(f.profileFile, f.profileBytes); }
}
async function withTasks(f, tasks, operation) {
  const previous = { dbPath: f.dbPath, data: f.data };
  const file = 'content-' + (++f.seedCounter) + '.sqlite';
  const selected = path.join(f.projectRoot, '.nomera-shift', file);
  const data = seedTasks(selected, tasks);
  f.dbPath = selected; f.data = data;
  try {
    return await withProfile(f, { ...f.profile, storage: { adapter: 'sqlite', file } }, operation);
  } finally {
    f.dbPath = previous.dbPath; f.data = previous.data;
    for (const name of [selected, selected + '.seed.sqlite'])
      for (const suffix of ['', '-wal', '-shm']) fs.rmSync(name + suffix, { force: true });
  }
}
function tree(root) {
  const rows = [];
  function walk(directory, relative = '') {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name), entry = relative ? relative + '/' + name : name;
      const stat = fs.lstatSync(file);
      assert.equal(stat.isSymbolicLink(), false);
      if (stat.isDirectory()) {
        rows.push({ path: entry, type: 'directory' });
        walk(file, entry);
      } else {
        assert.equal(stat.isFile(), true);
        const data = fs.readFileSync(file);
        rows.push({ path: entry, type: 'file', bytes: data.length, sha256: sha(data) });
      }
    }
  }
  walk(root);
  return rows;
}

async function deadline(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Acceptance-content fixture operation timed out.')), 15000);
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

function assertError(observation, code) {
  assert.equal(typeof FIXED[code], 'string');
  assert.equal(observation.frame.result.isError, true);
  assert.deepEqual(observation.payload, { ok: false, error: { code, message: FIXED[code] } });
}
function assertPage(observation, raw, offset = 0) {
  assert.equal(observation.frame.result.isError ?? false, false);
  const page = observation.payload;
  assert.deepEqual(Object.keys(page).sort(),
    ['ok', 'schemaVersion', 'format', 'snapshot', 'offset', 'nextOffset', 'totalBytes', 'chunk'].sort());
  assert.equal(page.ok, true);
  assert.equal(page.schemaVersion, 1);
  assert.equal(page.format, 'json');
  assert.equal(page.snapshot, sha(raw));
  assert.equal(page.offset, offset);
  assert.equal(page.totalBytes, raw.length);
  assert.equal(typeof page.chunk, 'string');
  const returned = Buffer.from(page.chunk, 'utf8'), end = offset + returned.length;
  assert.ok(returned.length <= 900);
  assert.deepEqual(returned, raw.subarray(offset, end));
  assert.equal(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(returned), page.chunk);
  assert.equal(page.nextOffset, end === raw.length ? null : end);
  if (offset < raw.length) assert.ok(returned.length > 0, 'No empty nonterminal success.');
  else { assert.equal(returned.length, 0); assert.equal(page.nextOffset, null); }
  return page;
}
// Only a document prefix oracle for selecting finite request IDs. It does not
// reproduce the production candidate loop or claim maximal-prefix behavior.
function prefixPage(raw, count) {
  const prefix = raw.subarray(0, count);
  return { ok: true, schemaVersion: 1, format: 'json', snapshot: sha(raw), offset: 0,
    nextOffset: count === raw.length ? null : count, totalBytes: raw.length,
    chunk: new TextDecoder('utf-8', { fatal: true }).decode(prefix) };
}
const fits = (value, id) => bytes(textResult(value)) <= 1792 &&
  bytes(modernFrame(textResult(value), id)) <= 2048;
const fixedOutputError = textResult({ ok: false, error: {
  code: 'MCP_OUTPUT_TOO_LARGE', message: FIXED.MCP_OUTPUT_TOO_LARGE,
} }, true);
const errorFits = id => bytes(modernFrame(fixedOutputError, id)) <= 2048;
function finiteId(label, predicate) {
  for (let count = 0; count <= 2048; count++) {
    const id = 'acceptance-' + label + ':"\\\u{1f600}' + 'x'.repeat(count);
    if (predicate(id)) return id;
  }
  assert.fail('No selected finite output boundary for ' + label + '.');
}
const differentHash = hash => (hash[0] === '0' ? '1' : '0') + hash.slice(1);
function poisonMetadata(error, state) {
  for (const field of ['stack', 'message', 'details']) Object.defineProperty(error, field, {
    configurable: true, get() { state.getterReads++; throw new Error(PRIVATE); },
  });
  return error;
}
function complexAcceptance() {
  const shared = { allowed: CONTENT, vector: [null, true, false, 7] };
  let deep = { terminal: CONTENT };
  for (let count = 0; count < 48; count++) deep = { next: deep };
  const criterion = Object.assign(Object.create(null), {
    type: 'future-unlisted-criterion', left: shared, right: shared, deep,
  });
  const inert = JSON.parse('{"__proto__":{"safe":true},"constructor":"inert","prototype":"data","toJSON":"literal"}');
  return Object.assign(Object.create(null), {
    criterion, requiresAuthorAcceptance: false, inert,
  });
}
function malformedTasks(state) {
  const getter = () => { state.getterReads++; throw new Error(PRIVATE); };
  const cases = [];
  const add = (label, value) => cases.push({ label, value });
  const selectedGetter = task();
  Object.defineProperty(selectedGetter, 'acceptance', { enumerable: true, get: getter });
  add('selected acceptance getter', selectedGetter);
  const criterionGetter = acceptance();
  Object.defineProperty(criterionGetter, 'criterion', { enumerable: true, get: getter });
  add('criterion getter', task({ acceptance: criterionGetter }));
  const jsonHook = acceptance();
  jsonHook.toJSON = () => { state.getterReads++; throw new Error(PRIVATE); };
  add('toJSON function is never invoked', task({ acceptance: jsonHook }));
  const arrayAccessor = [0];
  Object.defineProperty(arrayAccessor, '0', { enumerable: true, get: getter });
  add('array index getter', task({ acceptance: { ...acceptance(), extension: arrayAccessor } }));
  add('array hole', task({ acceptance: { ...acceptance(), extension: new Array(1) } }));
  const arrayExtra = [0]; arrayExtra.extra = 'invalid array property';
  add('array extra field', task({ acceptance: { ...acceptance(), extension: arrayExtra } }));
  const nonenumerable = acceptance();
  Object.defineProperty(nonenumerable, 'hidden', { value: 'not ordinary JSON data' });
  add('nonenumerable JSON property', task({ acceptance: nonenumerable }));
  const symbolic = acceptance(); symbolic[Symbol('not-json')] = CONTENT;
  add('symbol JSON property', task({ acceptance: symbolic }));
  for (const [label, extension] of [
    ['undefined', undefined], ['bigint', 1n], ['nonfinite number', Infinity],
    ['custom prototype', new Date('2020-01-01T00:00:00.000Z')],
  ]) add(label, task({ acceptance: { ...acceptance(), extension } }));
  const cycle = acceptance(); cycle.loop = cycle;
  add('active ancestor cycle', task({ acceptance: cycle }));
  add('direct criterion over100000', task({ acceptance: {
    criterion: 'x'.repeat(100001), requiresAuthorAcceptance: true,
  } }));
  add('missing author flag', task({ acceptance: { criterion: CONTENT } }));
  add('nonboolean author flag', task({ acceptance: { criterion: CONTENT, requiresAuthorAcceptance: 0 } }));
  add('empty criterion object', task({ acceptance: { criterion: {}, requiresAuthorAcceptance: false } }));
  add('blank criterion', task({ acceptance: { criterion: ' \t\n', requiresAuthorAcceptance: false } }));
  const absent = task(); delete absent.acceptance;
  add('missing acceptance', absent);
  add('invalid revision', task({ revision: 0 }));
  add('wrong task identity', task({ id: TASK_ID + '-different' }));
  const wrongProject = task({ projectId: PROJECT + '-different' });
  Object.defineProperty(wrongProject, 'acceptance', { enumerable: true, get: getter });
  add('project mismatch before acceptance getter', wrongProject);
  const reflected = new Proxy(acceptance(), {
    getOwnPropertyDescriptor(target, key) {
      if (key === 'criterion') { state.reflectionFaults++; throw new Error(PRIVATE); }
      return Reflect.getOwnPropertyDescriptor(target, key);
    },
  });
  add('selected reflection fault', task({ acceptance: reflected }));
  return cases;
}

for (const era of ['legacy', 'modern']) {
  test('MCP task acceptance content: ' + era, { timeout: 45000, concurrency: false }, async t => {
    const f = fixture(t), beforeTree = tree(f.root), beforeData = structuredClone(f.data);
    const processes = forbidProcesses(); f.cleanups.push(() => processes.restore());
    const io = guardFiles(f); f.cleanups.push(() => io.restore());
    const sessions = [], observations = [], injectedTraces = [];
    const state = { value: task(), error: null, getterReads: 0, reflectionFaults: 0 };
    const gameCalls = [], detailCalls = [];
    const gameTrap = () => { gameCalls.push('game'); throw new Error('Acceptance content never operates Game.'); };
    const detailTrap = () => { detailCalls.push('detail'); throw new Error('Acceptance content never spills details.'); };
    const attach = async server => {
      let session;
      f.cleanups.push(async () => {
        if (session) await session.close(); else await deadline(server.close());
      });
      session = await connect(server, era); sessions.push(session); return session;
    };
    const session = await attach(createReadOnlyServer({ projectPath: f.projectRoot, env: {} }));
    const injectedReader = (options, id) => {
      injectedTraces.push({ options: { ...options }, taskId: id, outcome: state.error ? 'throw' : 'return' });
      if (state.error) throw state.error;
      return state.value;
    };
    const query = async (selected, args, options = {}) => {
      const expectedSnapshots = options.snapshots ?? 1;
      const expectedInjected = options.injected ?? 0;
      const before = f.readTraces.length, beforeInjected = injectedTraces.length;
      const logicalBefore = structuredClone(f.data);
      const selectedTool = options.tool ?? TOOL;
      const result = await unchangedAuthority(f, {
        openAttempts: expectedSnapshots, logical: options.logical,
      }, async () => {
        assert.equal(f.expectedCall, null);
        f.expectedCall = { taskId: args?.taskId };
        try {
          return options.id === undefined ? await selected.call(selectedTool, args)
            : await selected.callWithId(selectedTool, args, options.id,
              options.protocolError ?? false);
        } finally { f.expectedCall = null; }
      });
      const acquired = f.readTraces.length - before;
      const injected = injectedTraces.slice(beforeInjected);
      assert.equal(acquired, expectedSnapshots, 'One real SQLite snapshot per admitted request; no fitting reread.');
      for (const trace of f.readTraces.slice(before)) {
        assert.equal(trace.closeCalls, options.closes ?? 1);
        assert.equal(trace.actualCloses, options.closes ?? 1);
      }
      assert.equal(injected.length, expectedInjected);
      for (const trace of injected) {
        assert.equal(trace.taskId, TASK_ID);
        assert.deepEqual(Object.keys(trace.options).sort(),
          ['adapter', 'dbPath', 'kind', 'operationContext', 'projectId']);
        assert.equal(trace.options.dbPath, f.dbPath);
        assert.equal(trace.options.projectId, PROJECT);
        assert.equal(trace.options.adapter, 'sqlite');
        assert.equal(trace.options.operationContext, f.requestContexts.at(-1));
      }
      assert.deepEqual(f.data, logicalBefore, 'Reading never mutates the owned authority snapshot.');
      assert.deepEqual(processes.forbidden, []); assert.deepEqual(io.forbidden, []);
      assert.deepEqual(gameCalls, []); assert.deepEqual(detailCalls, []);
      observations.push({
        tool: selectedTool, defaultRoute: expectedInjected === 0,
        snapshots: acquired, injected: injected.length,
        injectedReturns: injected.filter(trace => trace.outcome === 'return').length,
        injectedErrors: injected.filter(trace => trace.outcome === 'throw').length,
        preIO: options.preIO === true, protocolError: result.protocolError === true,
        neutralBytes: result.neutralBytes, frameBytes: result.frameBytes,
      });
      return result;
    };
    const tools = await session.catalogue();
    assert.deepEqual(tools.map(tool => tool.name), ORDINARY_TOOLS);
    assert.equal(tools.length, 24);
    const descriptor = tools.find(tool => tool.name === TOOL);
    assert.deepEqual(descriptor.inputSchema, { type: 'object', properties: {
      taskId: { type: 'string', minLength: 1, maxLength: 200 },
      offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      snapshot: { type: 'string', pattern: '^[0-9a-f]{64}$' },
    }, required: ['taskId'], additionalProperties: false });
    assert.deepEqual(descriptor.annotations, {
      readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
    });
    const oldDescriptor = tools.find(tool => tool.name === 'shift_tasks_show');
    assert.deepEqual(Object.keys(oldDescriptor.inputSchema.properties), ['taskId']);
    assert.equal(f.readTraces.length, 0, 'Catalogue discovery never reads task authority.');

    const currentTask = f.data.tasks[0].task, raw = documentBytes(currentTask);
    assert.ok(raw.length > 900);
    const first = await query(session, { taskId: TASK_ID });
    const firstPage = assertPage(first, raw);
    const chunks = [], offsets = [];
    let page = firstPage, pages = 0;
    while (true) {
      assert.ok(pages++ < 64, 'Bound this selected Unicode fixture traversal.');
      offsets.push(page.offset); chunks.push(Buffer.from(page.chunk, 'utf8'));
      assert.equal(page.snapshot, firstPage.snapshot);
      if (page.nextOffset === null) break;
      page = assertPage(await query(session, { taskId: TASK_ID, offset: page.nextOffset,
        snapshot: firstPage.snapshot }), raw, page.nextOffset);
    }
    const recovered = Buffer.concat(chunks);
    assert.deepEqual(recovered, raw);
    assert.deepEqual(JSON.parse(recovered.toString('utf8')), documentFor(currentTask));
    assert.equal(recovered.at(-1), 10);
    assert.equal(sha(recovered), firstPage.snapshot);
    assert.ok(recovered.includes(Buffer.from(CONTENT)));
    assert.equal(recovered.includes(Buffer.from(PRIVATE)), false);
    assert.equal(new Set(offsets).size, offsets.length);
    assert.ok(pages > 1);
    assert.deepEqual(assertPage(await query(session, { taskId: TASK_ID, offset: 0,
      snapshot: firstPage.snapshot }), raw), firstPage);

    // The old metadata view is still metadata-only, despite available content.
    const metadata = await query(session, { taskId: TASK_ID }, { tool: 'shift_tasks_show' });
    assert.deepEqual(metadata.payload, { ok: true, schema: 'shift.task-metadata.v1',
      projectId: PROJECT, id: TASK_ID, revision: 7, state: 'open', assignment: null, assignmentGeneration: 0, run: null,
      assignmentStatus: {
        state: 'unassigned', expiresAt: null, lastConfirmationAt: null, lastWork: null, activity: 'unknown',
      },
    });
    assert.equal(Object.hasOwn(metadata.payload, 'acceptance'), false);

    const midScalar = raw.indexOf(Buffer.from('\u{1f9ea}')) + 1;
    assert.ok(midScalar > 0 && (raw[midScalar] & 0xc0) === 0x80);
    for (const offset of [midScalar, raw.length + 1])
      assertError(await query(session, { taskId: TASK_ID, offset, snapshot: firstPage.snapshot }),
        'TASK_ACCEPTANCE_PAGE_INVALID');
    const eofArgs = { taskId: TASK_ID, offset: raw.length, snapshot: firstPage.snapshot };
    const eof = assertPage(await query(session, eofArgs), raw, raw.length);
    assert.equal(eof.chunk, ''); assert.equal(eof.nextOffset, null);

    // Former output-boundary IDs now fail common admission before any profile
    // or SQLite read. Keep all selected cases and the exact echoed refusal.
    const refuseRpcId = async (id, args) => {
      const beforeContexts = f.requestContexts.length;
      assert.ok(Buffer.byteLength(JSON.stringify(id), 'utf8') > 512);
      await withoutProjectReads(f, async () => {
        const result = await query(session, args, {
          id, snapshots: 0, preIO: true, protocolError: 'rpc-id',
        });
        assert.equal(result.protocolError, true);
      });
      assert.equal(f.requestContexts.length, beforeContexts);
    };
    const minPage = prefixPage(raw, 64);
    const reducedId = finiteId('reduced-' + era,
      id => fits(minPage, id) && !fits(firstPage, id) && errorFits(id));
    await refuseRpcId(reducedId, { taskId: TASK_ID });
    const refuseId = finiteId('refuse-' + era, id => !fits(minPage, id) && errorFits(id));
    await refuseRpcId(refuseId, { taskId: TASK_ID });
    const eofFitId = finiteId('eof-fit-' + era,
      id => fits(eof, id) && bytes(modernFrame(textResult(eof), id)) >= 2038);
    await refuseRpcId(eofFitId, eofArgs);
    const eofRefuseId = finiteId('eof-refuse-' + era, id => !fits(eof, id) && errorFits(id));
    await refuseRpcId(eofRefuseId, eofArgs);

    const legalId = 'I'.repeat(510);
    assert.equal(Buffer.byteLength(JSON.stringify(legalId), 'utf8'), 512);
    assertPage(await query(session, { taskId: TASK_ID }, { id: legalId }), raw);
    assert.deepEqual(assertPage(await query(session, eofArgs, { id: legalId }), raw, raw.length), eof);
    await refuseRpcId(legalId + 'I', { taskId: TASK_ID });

    // Escaped stored content, rather than an inadmissible ID, exercises actual
    // frame trimming under the unchanged application and wire budgets.
    const escapedTask = task({ acceptance: {
      criterion: '"\\\n'.repeat(400), requiresAuthorAcceptance: true,
    } });
    await withTasks(f, [escapedTask], async () => {
      const escapedRaw = documentBytes(escapedTask);
      const wide = assertPage(await query(session, { taskId: TASK_ID }), escapedRaw);
      assert.equal(fits(wide, legalId), false);
      const reduced = assertPage(await query(session, { taskId: TASK_ID }, { id: legalId }), escapedRaw);
      assert.ok(Buffer.byteLength(reduced.chunk) < Buffer.byteLength(wide.chunk));
      const continuation = assertPage(await query(session, { taskId: TASK_ID,
        offset: reduced.nextOffset, snapshot: reduced.snapshot }, { id: legalId }),
      escapedRaw, reduced.nextOffset);
      assert.ok(continuation.chunk.length > 0);
    });

    const invalid = [
      {}, { taskId: '' }, { taskId: ' \t\n' }, { taskId: 7 }, { taskId: '\u{1f600}'.repeat(101) },
      { taskId: TASK_ID, offset: -1 }, { taskId: TASK_ID, offset: 1.5 },
      { taskId: TASK_ID, offset: Number.MAX_SAFE_INTEGER + 1 },
      { taskId: TASK_ID, offset: null }, { taskId: TASK_ID, offset: 1 },
      { taskId: TASK_ID, snapshot: null }, { taskId: TASK_ID, snapshot: 'A'.repeat(64) },
      { taskId: TASK_ID, snapshot: 'a'.repeat(63) }, { taskId: TASK_ID, snapshot: 'a'.repeat(65) },
      { taskId: TASK_ID, snapshot: 'a'.repeat(64) + '\n' },
      { taskId: TASK_ID, snapshot: 'a'.repeat(64) + '\r\n' },
      { taskId: TASK_ID, project: PRIVATE }, { taskId: TASK_ID, actor: ACTOR },
      { taskId: TASK_ID, path: PRIVATE }, { taskId: TASK_ID, limitBytes: 64 },
      { taskId: TASK_ID, format: 'json' },
    ];
    for (const args of invalid) await withoutProjectReads(f, async () =>
      assertError(await query(session, args, { snapshots: 0, preIO: true }), 'MCP_INPUT_INVALID'));
    // Deliberate InMemoryTransport probes: own undefined is not JSON wire data.
    for (const key of ['taskId', 'offset', 'snapshot']) await withoutProjectReads(f, async () =>
      assertError(await query(session, { taskId: TASK_ID, [key]: undefined }, {
        id: 'undefined-' + key + '-' + era, snapshots: 0, preIO: true,
      }), 'MCP_INPUT_INVALID'));
    for (const [index, args] of [null, []].entries()) await withoutProjectReads(f, async () => {
      const result = await query(session, args, { id: 'protocol-' + era + '-' + index,
        snapshots: 0, preIO: true, protocolError: true });
      assert.equal(result.protocolError, true);
    });

    assertError(await query(session, { taskId: TASK_ID, offset: 0,
      snapshot: differentHash(firstPage.snapshot) }), 'TASK_ACCEPTANCE_SNAPSHOT_MISMATCH');
    for (const changed of [
      task({ revision: 8 }),
      task({ acceptance: { ...acceptance(), requiresAuthorAcceptance: false } }),
      task({ id: TASK_ID + '-other' }),
    ]) await withTasks(f, [changed], async () => {
      assertError(await query(session, { taskId: changed.id, offset: 0,
        snapshot: firstPage.snapshot }), 'TASK_ACCEPTANCE_SNAPSHOT_MISMATCH');
      const nextRaw = documentBytes(changed);
      const next = assertPage(await query(session, { taskId: changed.id }), nextRaw);
      assert.notEqual(next.snapshot, firstPage.snapshot);
    });
    const originalId = ' \u{1f600}' + 'x'.repeat(196) + ' ';
    assert.equal(originalId.length, 200);
    await withTasks(f, [task({ id: originalId })], async () => {
      assertPage(await query(session, { taskId: originalId }), documentBytes(f.data.tasks[0].task));
    });

    // Existing large domains are checked without a hundred-page SDK replay.
    // Full document byte count/hash still cover every stored criterion character.
    const largeDomains = [];
    for (const [kind, criterion] of [
      ['direct', 'd'.repeat(100000)],
      ['nested', { novelCriterion: 'n'.repeat(100001) }],
    ]) {
      const selected = task({ acceptance: { criterion, requiresAuthorAcceptance: false, extra: CONTENT } });
      const expectedRaw = documentBytes(selected);
      await withTasks(f, [selected], async () => {
        const value = assertPage(await query(session, { taskId: TASK_ID }), expectedRaw);
        largeDomains.push({ kind, criterionUnits: kind === 'direct' ? criterion.length : criterion.novelCriterion.length,
          totalBytes: value.totalBytes, snapshot: value.snapshot });
      });
    }

    await withTasks(f, [], async () =>
      assertError(await query(session, { taskId: TASK_ID }), 'TASK_NOT_FOUND'));
    // An explicit delegate error follows one real read/close. It is not a
    // fabricated native transport response or an asserted SQLite corruption.
    try {
      f.readerFault = new StoreError('SOURCE_READ_CREDENTIAL_CONTENT', PRIVATE,
        { diagnostic: PRIVATE, path: f.dbPath });
      assertError(await query(session, { taskId: TASK_ID }), 'TASKS_STORE_UNAVAILABLE');
    } finally { f.readerFault = null; }
    // A genuinely absent selected SQLite file refuses without initialization.
    const previousDbPath = f.dbPath;
    f.dbPath = path.join(f.projectRoot, '.nomera-shift', 'missing.sqlite');
    try {
      await withProfile(f, { ...f.profile, storage: { adapter: 'sqlite', file: 'missing.sqlite' } }, async () =>
        assertError(await query(session, { taskId: TASK_ID },
          { snapshots: 1, closes: 0, logical: false }), 'TASKS_STORE_UNAVAILABLE'));
      assert.equal(fs.existsSync(f.dbPath), false);
    } finally { f.dbPath = previousDbPath; }
    assertPage(await query(session, { taskId: TASK_ID }), raw);
    await withProfile(f, { ...f.profile, projectId: PROJECT + '-changed' }, async () =>
      assertError(await query(session, { taskId: TASK_ID }, { snapshots: 0 }), 'MCP_PROJECT_CHANGED'));
    await withProfile(f, { schemaVersion: 1, kind: 'source-only', projectId: PROJECT }, async () =>
      assertError(await query(session, { taskId: TASK_ID }, { snapshots: 0 }), 'MCP_PROJECT_CHANGED'));

    // Factory-reader injection begins here. These graph/descriptor cases cannot
    // be represented by the real transport's JSON serialization/detachment.
    const injectedSession = await attach(createReadOnlyServer({
      projectPath: f.projectRoot, env: {}, taskReader: injectedReader,
    }));
    const graphTask = task({ acceptance: complexAcceptance() });
    const graphRaw = documentBytes(graphTask);
    for (const key of ['title', 'comments', 'references', 'artifactPaths', 'toJSON'])
      Object.defineProperty(graphTask, key, { configurable: true, enumerable: true,
        get() { state.getterReads++; throw new Error(PRIVATE); } });
    const prototypeBefore = Object.getOwnPropertyDescriptor(Object.prototype, 'safe');
    const projected = projectTaskAcceptance(graphTask, { projectId: PROJECT, taskId: TASK_ID });
    assert.equal(JSON.stringify(projected) + '\n', graphRaw.toString('utf8'));
    assert.notEqual(projected.acceptance, graphTask.acceptance);
    assert.notEqual(projected.acceptance.criterion.left, graphTask.acceptance.criterion.left);
    assert.deepEqual(projected.acceptance.criterion.left, projected.acceptance.criterion.right);
    assert.equal(Object.hasOwn(projected.acceptance.inert, '__proto__'), true);
    assert.equal(projected.acceptance.inert.constructor, 'inert');
    assert.equal(projected.acceptance.inert.prototype, 'data');
    assert.equal(projected.acceptance.inert.toJSON, 'literal');
    assert.deepEqual(Object.getOwnPropertyDescriptor(Object.prototype, 'safe'), prototypeBefore);
    assert.equal(state.getterReads, 0);
    state.value = graphTask;
    const graphPage = assertPage(await query(injectedSession, { taskId: TASK_ID },
      { snapshots: 0, injected: 1 }), graphRaw);
    assert.equal(graphPage.snapshot, sha(graphRaw));
    assert.equal(state.getterReads, 0);

    // Project binding is part of the serialized document as well as admission.
    // This is a pure projector oracle, not a second authority or profile read.
    const otherProjectTask = task({ projectId: PROJECT + '-other' });
    const otherProjectDocument = projectTaskAcceptance(otherProjectTask,
      { projectId: otherProjectTask.projectId, taskId: TASK_ID });
    assert.equal(JSON.stringify(otherProjectDocument) + '\n', documentBytes(otherProjectTask).toString('utf8'));
    assert.notEqual(sha(Buffer.from(JSON.stringify(otherProjectDocument) + '\n')), firstPage.snapshot);

    const malformed = malformedTasks(state);
    for (const entry of malformed) {
      state.value = entry.value;
      assertError(await query(injectedSession, { taskId: TASK_ID },
        { snapshots: 0, injected: 1 }), 'TASK_ACCEPTANCE_INVALID');
    }
    assert.equal(state.getterReads, 0, 'Ordinary task/acceptance/index getters and toJSON were never called.');
    assert.equal(state.reflectionFaults, 1, 'A selected reflection trap is not a side-effect sandbox.');

    const nominal = poisonMetadata(new StoreError('TASK_NOT_FOUND', 'unused'), state);
    const codeAccessor = poisonMetadata(new StoreError('UNUSED', 'unused'), state);
    Object.defineProperty(codeAccessor, 'code', { configurable: true,
      get() { state.getterReads++; throw new Error(PRIVATE); } });
    const foreign = poisonMetadata(Object.assign(new Error('unused'), {
      name: 'StoreError', code: 'TASK_NOT_FOUND',
    }), state);
    for (const [error, code] of [
      [nominal, 'TASK_NOT_FOUND'], [codeAccessor, 'TASKS_STORE_UNAVAILABLE'],
      [foreign, 'TASKS_STORE_UNAVAILABLE'],
    ]) {
      state.error = error;
      try {
        assertError(await query(injectedSession, { taskId: TASK_ID },
          { snapshots: 0, injected: 1 }), code);
      } finally { state.error = null; }
    }
    assert.equal(state.getterReads, 0);

    const caller = await attach(createCallerBoundServer({
      projectPath: f.projectRoot, env: {}, actor: ACTOR,
      gameCommand: gameTrap, gameDetailWriter: detailTrap, gameDetailReader: detailTrap,
    }));
    const callerCatalogue = await caller.catalogue();
    assert.deepEqual(callerCatalogue.map(tool => tool.name), CALLER_TOOLS);
    assert.equal(callerCatalogue.length, 67);
    assert.deepEqual(assertPage(await query(caller, { taskId: TASK_ID }), raw), firstPage);
    const source = await attach(createReadOnlyServer({ projectPath: f.sourceRoot, env: {} }));
    assert.deepEqual((await source.catalogue()).map(tool => tool.name), SOURCE_TOOLS);
    await withoutProjectReads(f, async () =>
      assertError(await query(source, { taskId: TASK_ID },
        { snapshots: 0, preIO: true }), 'MCP_TOOL_NOT_FOUND'));

    // Save negotiated protocol observations before the close path clears them.
    const actualEra = session.negotiatedEra, actualVersion = session.protocolVersion;
    let sessionsClosed = 0;
    for (const selected of sessions) {
      assert.equal(selected.negotiatedEra, era);
      assert.equal(selected.protocolVersion, actualVersion);
      await selected.close(); sessionsClosed++;
    }
    assert.equal(f.readTraces.length, observations.reduce((sum, row) => sum + row.snapshots, 0));
    assert.equal(injectedTraces.length, observations.reduce((sum, row) => sum + row.injected, 0));
    assert.ok(f.readTraces.every(trace => trace.kind === 'readTaskSnapshot'));
    assert.deepEqual(processes.forbidden, []); assert.deepEqual(io.forbidden, []);
    assert.deepEqual(gameCalls, []); assert.deepEqual(detailCalls, []);
    assert.equal(state.getterReads, 0);
    const dbPathMetadataChecks = io.dbMetadataChecks;
    assert.ok(dbPathMetadataChecks > 0);
    io.restore(); processes.restore();
    assert.deepEqual(f.data, beforeData);
    assert.deepEqual(fs.readFileSync(f.profileFile), f.profileBytes);
    assert.equal(fs.existsSync(f.detailsPath), false);
    assertSqliteReadOnlyTree(beforeTree, tree(f.root), { root: f.root, dbPath: f.dbPath });
    t.diagnostic('TASK_ACCEPTANCE_CONTENT_MCP_WIRE ' + JSON.stringify({
      era: actualEra, protocolVersion: actualVersion, calls: observations.length,
      applicationResults: observations.filter(row => !row.protocolError).length,
      protocolRefusals: observations.filter(row => row.protocolError).length,
      defaultRouteCalls: observations.filter(row => row.defaultRoute).length,
      authoritySnapshots: f.readTraces.length,
      preIORefusals: observations.filter(row => row.preIO).length,
      injectedReaderCalls: injectedTraces.length,
      injectedReturnedTasks: observations.reduce((sum, row) => sum + row.injectedReturns, 0),
      injectedErrorCalls: observations.reduce((sum, row) => sum + row.injectedErrors, 0),
      dbPathMetadataChecks, recoveredBytes: recovered.length, recoveredSha256: sha(recovered),
      reconstructionPages: pages, largeDomains, malformedReaderCases: malformed.map(entry => entry.label),
      maxNeutralBytes: Math.max(...observations.filter(row => row.neutralBytes !== null).map(row => row.neutralBytes)),
      maxFrameBytes: Math.max(...observations.map(row => row.frameBytes)),
      sqliteCloseCalls: f.readTraces.reduce((sum, trace) => sum + trace.actualCloses, 0),
      forbiddenProcesses: processes.forbidden.length, forbiddenFileAccesses: io.forbidden.length,
      gameCalls: gameCalls.length, detailCalls: detailCalls.length,
      descriptorGetterReads: state.getterReads, reflectionFaults: state.reflectionFaults,
      sessionsClosed, fixtureUnchanged: true,
      note: 'Actual default SQLite snapshot reads and closes; explicit reader graph faults are separate. Acceptance content is not verification or action authority.',
    }));
  });
}
