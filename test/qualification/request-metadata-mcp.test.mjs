// Real SQLite committed-receipt metadata through the actual Store and SDK.
// All mutation/setup occurs before the guarded reads. Malformed-return probes
// are labelled delegate faults, not a synthetic helper or claimed stored history.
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
import { snapshotSqliteTree, assertSqliteReadOnlyTree, snapshotSqliteAuthority } from '../support/sqlite-readonly.mjs';
import { projectRequestMetadata } from '../../src/request-metadata.mjs';
import { VERSION } from '../../src/version.mjs';

const TOOL = 'shift_requests_show';
const PROJECT = 'request-metadata-mcp';
const REQUEST = '  receipt-\u0416\u{1f600}  ';
const TASK = 'historical-task';
const AT = '2000-01-02T03:04:05.000Z';
const PRIVATE = 'SYNTHETIC_PRIVATE_RECEIPT_5774';
const ACTOR = Object.freeze({
  sessionUuid: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', name: 'Request metadata fixture caller',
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
  REQUEST_NOT_FOUND: 'No committed request with this ID was found. This does not authorize restarting an external operation.',
  REQUEST_METADATA_INVALID: 'The stored request metadata is invalid or inconsistent.',
  REQUESTS_STORE_UNAVAILABLE: 'The selected task authority could not provide the request receipt.',
};
const CLIENT_INFO = { name: 'request-metadata-consumer', version: '1' };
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

function receipt({ requestId = REQUEST, taskId = TASK, operation = 'claim', committedAt = AT,
  eventSeq = 23, revision = 7, targetId = operation === 'create' ? null : taskId } = {}) {
  return {
    requestId, digest: 'd'.repeat(64), operation, at: committedAt,
    request: { projectId: PROJECT, operation, targetId,
      actor: { sessionUuid: ACTOR.sessionUuid, name: PRIVATE }, input: { private: PRIVATE },
      expectedRevision: operation === 'create' ? null : revision - 1, assignmentId: PRIVATE },
    result: { requestId, eventSeq, task: {
      projectId: PROJECT, id: taskId, revision, state: 'in_progress', title: PRIVATE,
      acceptance: { criterion: { private: PRIVATE } }, comments: [{ body: PRIVATE }],
      references: [PRIVATE], artifactPaths: [PRIVATE], assignment: { private: PRIVATE },
      run: { runId: PRIVATE, state: 'unknown', inspection: { private: PRIVATE } },
    }, privateResult: PRIVATE },
    privateReceipt: PRIVATE,
  };
}
function expected({ requestId = REQUEST, taskId = TASK, operation = 'claim', committedAt = AT,
  eventSeq = 23, revision = 7 } = {}) {
  return { ok: true, schema: 'shift.request-metadata.v1', committed: true,
    projectId: PROJECT, requestId, operation, committedAt, eventSeq, taskId, revision };
}

let activeFixture = null;
function tracedOpenStore(options) {
  const f = activeFixture;
  assert.ok(f && f.expectedCall, 'Only a selected request lookup may open a Store.');
  assert.deepEqual(Object.keys(options).sort(),
    ['kind', 'adapter', 'dbPath', 'projectId', 'operationContext', 'cleanupDetails', 'initialize', 'readOnly'].sort());
  assert.equal(typeof options.cleanupDetails, 'function');
  assert.notEqual(options.kind, 'source-only');
  assert.equal(options.adapter, 'sqlite');
  assert.equal(options.dbPath, f.dbPath);
  assert.equal(options.projectId, PROJECT);
  assert.equal(options.initialize, false);
  assert.equal(options.readOnly, true);
  assert.equal(options.operationContext, f.requestContexts.at(-1),
    'Use the same original request context passed through the actual profile.');
  const trace = { opened: false, openErrorCode: null, getCalls: 0, realGetCalls: 0,
    closeCalls: 0, realCloseCalls: 0, requestId: null, fault: f.fault?.kind ?? null };
  f.storeTraces.push(trace);
  let store;
  try { store = actualStore.openStore(options); }
  catch (error) {
    const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
    if (descriptor && Object.hasOwn(descriptor, 'value')) trace.openErrorCode = descriptor.value;
    throw error;
  }
  trace.opened = true;
  const wrapped = { ...store };
  for (const key of Object.keys(wrapped)) if (key !== 'getRequestEvidence' && key !== 'close') {
    wrapped[key] = () => {
      f.forbiddenStoreMethods.push(key);
      throw new Error('Only getRequestEvidence and close are admitted, never current task state.');
    };
  }
  wrapped.getRequestEvidence = requestId => {
    trace.getCalls++;
    assert.equal(trace.getCalls, 1);
    assert.equal(requestId, f.expectedCall.requestId, 'Preserve the exact application key.');
    trace.requestId = requestId;
    trace.realGetCalls++;
    const value = store.getRequestEvidence(requestId);
    if (f.fault?.kind === 'throw') throw f.fault.error;
    if (f.fault?.kind === 'return') return {
      receipt: f.fault.value, committed: null, journalChecked: false,
    };
    return value;
  };
  wrapped.close = () => {
    trace.closeCalls++;
    assert.equal(trace.closeCalls, 1);
    const value = store.close();
    trace.realCloseCalls++;
    if (f.fault?.kind === 'close') throw f.fault.error;
    return value;
  };
  return wrapped;
}
// Observe the existing profile boundary; the ordinary server does not expose a
// context factory. Delegate unchanged and retain the original request handle.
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
  namedExports: { ...actualStore, openStore: tracedOpenStore },
});
after(() => storeMock.restore());
const { createReadOnlyServer, createCallerBoundServer } = await import('../../src/mcp-server.mjs');

function fixture(t) {
  const selected = process.env.NOMERA_SHIFT_TEST_ROOT;
  assert.ok(typeof selected === 'string' && path.isAbsolute(selected),
    'The operator must provide an owned absolute NOMERA_SHIFT_TEST_ROOT.');
  const parent = fs.realpathSync.native(selected);
  assert.equal(normalized(parent), normalized(fs.realpathSync.native(os.tmpdir())),
    'TMPDIR/TEMP/TMP and NOMERA_SHIFT_TEST_ROOT must select the same owned parent.');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'request-metadata-')));
  const cleanups = [], inspectorKey = 'request-metadata-inspector:' + root;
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
    if (errors.length) throw new AggregateError(errors, 'Owned request metadata cleanup failed.');
  });
  assert.equal(fs.realpathSync.native(path.dirname(root)), parent,
    'The new fixture must be an owned direct child of the canonical temporary parent.');
  const projectRoot = path.join(root, 'ordinary'), sourceRoot = path.join(root, 'source-only');
  const dbPath = path.join(projectRoot, '.nomera-shift', 'coordination.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.mkdirSync(path.join(sourceRoot, '.nomera-shift'), { recursive: true });
  const inspector = path.join(projectRoot, 'inspector.mjs');
  fs.writeFileSync(inspector, 'const state = globalThis[Symbol.for(' + JSON.stringify(inspectorKey) + ')];\n' +
    'if (state) state.calls++;\nthrow new Error("Historical receipts must not import an inspector.");\n', { flag: 'wx' });
  const profile = { schemaVersion: 1, projectId: PROJECT,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite' },
    artifactRoots: ['missing-artifacts'], runner: { module: 'inspector.mjs' } };
  const profileFile = path.join(projectRoot, '.nomera-shift', 'profile.json');
  const profileBytes = Buffer.from(JSON.stringify(profile) + '\n');
  fs.writeFileSync(profileFile, profileBytes, { flag: 'wx' });
  fs.writeFileSync(path.join(sourceRoot, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, kind: 'source-only', projectId: 'request-metadata-source-only',
  }) + '\n', { flag: 'wx' });
  const f = { root, projectRoot, sourceRoot, dbPath, inspector, inspectorState,
    profile, profileFile, profileBytes, cleanups, seedCounter: 0,
    detailsPath: path.join(projectRoot, '.nomera-shift', 'details'),
    missingArtifacts: path.join(projectRoot, 'missing-artifacts'),
    expectedCall: null, fault: null, requestContexts: [], storeTraces: [], forbiddenStoreMethods: [] };
  f.baseline = seedReceipt(f.dbPath);
  return f;
}

// Reuse the existing physical/logical SQLite checks. openStore also performs
// these two exact connection pragmas; neither admits mutation SQL or a writer lock.
async function withExistingStoreReadOnlySQL(operation) {
  const prepare = DatabaseSync.prototype.prepare, exec = DatabaseSync.prototype.exec;
  const forbidden = [];
  const check = (sql, allowed) => {
    if (!allowed) forbidden.push(String(sql));
    assert.equal(allowed, true, 'Metadata read attempted mutation SQL.');
  };
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    check(sql, typeof sql === 'string' && (/^\s*SELECT\b[^;]*;?\s*$/iu.test(sql) ||
      /^\s*PRAGMA\s+(?:journal_mode|auto_vacuum)\s*;?\s*$/iu.test(sql)));
    return Reflect.apply(prepare, this, [sql, ...args]);
  };
  DatabaseSync.prototype.exec = function (sql, ...args) {
    const value = typeof sql === 'string' ? sql.trim() : '';
    check(sql, /^(?:BEGIN|COMMIT|ROLLBACK);?$/iu.test(value) ||
      /^PRAGMA\s+busy_timeout\s*=\s*\d+;?$/iu.test(value) ||
      /^PRAGMA\s+foreign_keys\s*=\s*ON;?$/iu.test(value) ||
      /^PRAGMA\s+synchronous\s*=\s*FULL;?$/iu.test(value));
    return Reflect.apply(exec, this, [sql, ...args]);
  };
  try {
    const value = await operation();
    assert.deepEqual(forbidden, [], 'Handled SQL refusals still count as attempted writes.');
    return value;
  } finally {
    DatabaseSync.prototype.prepare = prepare;
    DatabaseSync.prototype.exec = exec;
  }
}

// The observer runs outside the measured tool call and keeps the reader marks
// stable while the real Store opens/closes. It never substitutes the selector.
async function unchangedAuthority(f, options, operation) {
  if (options.openAttempts === 0) return withExistingStoreReadOnlySQL(operation);
  let observer, before;
  try {
    if (options.logical !== false) {
      observer = createSqliteClient({ dbPath: f.dbPath,
        projectId: options.authorityProjectId ?? PROJECT, readOnly: true });
      before = observer.call('export');
    }
    const physical = snapshotSqliteTree(f.root);
    const value = await withExistingStoreReadOnlySQL(operation);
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
    throw new Error('SQLite metadata readers must not execute a helper, provider or inspector.');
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
  let metadataChecks = 0, restored = false;
  for (const [name, original] of originals) fs[name] = function (file, ...args) {
    if (!f.expectedCall) return original.call(fs, file, ...args);
    const resolved = normalized(file), database = normalized(f.dbPath);
    if (['lstatSync', 'statSync'].includes(name) && resolved === database) {
      metadataChecks++;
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
      throw new Error('No raw authority, detail, artifact, inspector or fixture write during a metadata call.');
    }
    return original.call(fs, file, ...args);
  };
  syncBuiltinESMExports();
  return { forbidden, get metadataChecks() { return metadataChecks; }, restore() {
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
      reads.push(name); throw new Error('Closed or hidden request arguments reached project I/O.');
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
function seedReceipt(dbPath, { requestId = REQUEST, taskId = TASK, operation = 'claim', committedAt = AT } = {}) {
  assert.ok(['create', 'claim', 'bind_resource'].includes(operation));
  const store = actualStore.openStore({ adapter: 'sqlite', dbPath, projectId: PROJECT,
    initialize: true, authorize: () => true, now: () => Date.parse(committedAt) });
  try {
    store.createTask({ id: taskId, title: PRIVATE, acceptance: PRIVATE,
      source: PRIVATE, nextAction: PRIVATE }, {
      actor: ACTOR, requestId: operation === 'create' ? requestId : 'fixture-create',
    });
    let current = store.getTask(taskId);
    if (operation !== 'create') {
      store.claimTask(current.id, {}, {
        actor: ACTOR, requestId: operation === 'claim' ? requestId : 'fixture-claim',
        expectedRevision: current.revision, assignmentId: null, assignmentGeneration: 0,
      });
      current = store.getTask(taskId);
    }
    if (operation === 'bind_resource') {
      store.bindResource(current.id, { resource: 'fixture-resource' }, {
        actor: ACTOR, requestId, expectedRevision: current.revision,
        assignmentId: current.assignment.id, assignmentGeneration: current.assignmentGeneration,
      });
      current = store.getTask(taskId);
    }
    const revision = operation === 'create' ? 1 : operation === 'claim' ? 2 : 3;
    const saved = store.getRequest(requestId);
    assert.equal(saved.result.revision, revision);
    assert.equal(saved.result.eventSeq, revision);
    assert.equal(saved.at, committedAt);
    assert.equal(saved.operation, operation);
    assert.equal(saved.requestId, requestId);
    // A real later mutation separates historical receipt facts from current task state.
    store.commentTask(current.id, { text: PRIVATE }, {
      actor: ACTOR, requestId: 'fixture-later-comment', expectedRevision: current.revision,
      assignmentId: current.assignment?.id ?? null, assignmentGeneration: current.assignmentGeneration,
    });
    current = store.getTask(taskId);
    assert.equal(current.revision, revision + 1);
    assert.deepEqual(store.getRequest(requestId), saved);
    return { receipt: saved, expected: expected({ requestId, taskId, operation, committedAt,
      eventSeq: revision, revision }), currentRevision: current.revision };
  } finally { store.close(); }
}
async function withReceiptScenario(f, options, operation) {
  const previous = f.dbPath, file = 'receipt-' + (++f.seedCounter) + '.sqlite';
  const selected = path.join(f.projectRoot, '.nomera-shift', file);
  const scenario = seedReceipt(selected, options);
  const profile = JSON.parse(fs.readFileSync(f.profileFile, 'utf8'));
  f.dbPath = selected;
  try { return await withProfile(f, { ...profile, storage: { adapter: 'sqlite', file } }, () => operation(scenario)); }
  finally { f.dbPath = previous; }
}
async function withFault(f, value, operation) {
  assert.equal(f.fault, null);
  f.fault = value;
  try { return await operation(); }
  finally { f.fault = null; }
}
async function withUnavailableAuthority(f, kind, operation) {
  const previous = f.dbPath, file = 'unavailable-' + kind + '.sqlite';
  const selected = path.join(f.projectRoot, '.nomera-shift', file);
  if (kind === 'foreign') {
    const store = actualStore.openStore({ dbPath: selected, projectId: PROJECT + '-other', initialize: true });
    store.close();
  }
  const profile = JSON.parse(fs.readFileSync(f.profileFile, 'utf8'));
  f.dbPath = selected;
  try { return await withProfile(f, { ...profile, storage: { adapter: 'sqlite', file } }, operation); }
  finally { f.dbPath = previous; }
}
async function withProfile(f, value, operation) {
  const previous = fs.readFileSync(f.profileFile);
  fs.writeFileSync(f.profileFile, JSON.stringify(value) + '\n');
  try { return await operation(); }
  finally { fs.writeFileSync(f.profileFile, previous); }
}
async function deadline(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Request metadata fixture operation timed out.')), 15000);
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
        return protocolError ? frame : inspect(frame);
      } finally { manual.delete(id); }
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
    return { call, callWithId, catalogue, close, negotiatedEra, protocolVersion };
  } catch (error) { await close(); throw error; }
}
function assertSuccess(observation, value) {
  assert.equal(observation.frame.result.isError ?? false, false);
  assert.deepEqual(observation.payload, value);
  assert.equal(observation.payload.committed, true);
}
function assertError(observation, code) {
  assert.equal(typeof FIXED[code], 'string');
  assert.equal(observation.frame.result.isError, true);
  assert.deepEqual(observation.payload, { ok: false, error: { code, message: FIXED[code] } });
  assert.equal(Object.hasOwn(observation.payload, 'committed'), false);
}
function escapedIds(value, era) {
  const success = textResult(value), refusal = textResult({ ok: false, error: {
    code: 'MCP_OUTPUT_TOO_LARGE', message: FIXED.MCP_OUTPUT_TOO_LARGE,
  } }, true);
  let fitting, refusing;
  for (let count = 1; count <= 512; count++) {
    const id = 'receipt-frame-' + era + ':' + '"\\\u{1f600}'.repeat(count);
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

// Pure projector checks are separate from the real transport's JSON detachment.
// No assertion here claims that the store's earlier JSON-copy ignores accessors.
function pureProjectionChecks() {
  const reads = [], value = receipt();
  for (const [record, key] of [
    [value, 'digest'], [value, 'privateReceipt'], [value.request, 'actor'],
    [value.request, 'input'], [value.result, 'privateResult'],
    [value.result.task, 'title'], [value.result.task, 'comments'],
    [value.result.task, 'acceptance'], [value.result.task, 'run'],
  ]) Object.defineProperty(record, key, {
    configurable: true, enumerable: true,
    get() { reads.push(key); throw new Error(PRIVATE); },
  });
  assert.deepEqual(projectRequestMetadata(value, { projectId: PROJECT, requestId: REQUEST }), expected());
  assert.deepEqual(reads, []);
  const accessor = receipt();
  Object.defineProperty(accessor.request, 'projectId', {
    enumerable: true, get() { reads.push('selectedProject'); throw new Error(PRIVATE); },
  });
  const invalid = [accessor];
  const add = change => { const item = receipt(); change(item); invalid.push(item); };
  add(item => { item.result.task.projectId = PROJECT + '-other'; });
  add(item => { item.request.operation = 'renew'; });
  add(item => { item.at = '2000-01-02T03:04:05Z'; });
  add(item => { item.result.eventSeq = 0; });
  add(item => { item.result.task.revision = Number.MAX_SAFE_INTEGER + 1; });
  add(item => { delete item.result.task.revision; });
  const invalidCreateTarget = receipt({ operation: 'create', revision: 1, targetId: TASK });
  const invalidCreateRevision = receipt({ operation: 'create', revision: 2 });
  invalid.push(invalidCreateTarget, invalidCreateRevision);
  for (const item of invalid) assert.throws(
    () => projectRequestMetadata(item, { projectId: PROJECT, requestId: REQUEST }),
    error => error instanceof Error && error.message === FIXED.REQUEST_METADATA_INVALID,
  );
  assert.deepEqual(reads, []);
  return { successes: 1, refusals: invalid.length, ignoredAccessorReads: reads.length };
}

for (const era of ['legacy', 'modern']) {
  test('MCP request metadata: ' + era, { timeout: 45000, concurrency: false }, async t => {
    const pure = era === 'legacy' ? pureProjectionChecks() : null;
    const f = fixture(t), beforeData = snapshotSqliteAuthority(f.dbPath, PROJECT);
    assert.equal(activeFixture, null);
    activeFixture = f;
    const transport = forbidProcesses();
    f.cleanups.push(() => transport.restore());
    const io = guardFiles(f);
    f.cleanups.push(() => io.restore());
    const sessions = [], observations = [], protocolRefusals = [];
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
    const query = async (selected, args, options = {}) => {
      const acquisitions = options.acquisitions ?? 1, openAttempts = options.openAttempts ?? acquisitions;
      const beforeStores = f.storeTraces.length, beforeContexts = f.requestContexts.length;
      assert.equal(f.expectedCall, null);
      const result = await unchangedAuthority(f, { ...options, openAttempts }, async () => {
        f.expectedCall = { requestId: args.requestId };
        try { return options.id === undefined ? await selected.call(TOOL, args)
          : await selected.callWithId(TOOL, args, options.id); }
        finally { f.expectedCall = null; }
      });
      assert.equal(f.requestContexts.length - beforeContexts, openAttempts, 'One original profile context for each Store acquisition attempt.');
      const traces = f.storeTraces.slice(beforeStores), opened = traces.filter(value => value.opened);
      assert.equal(traces.length, openAttempts);
      assert.equal(opened.length, acquisitions);
      for (const trace of traces) {
        if (!trace.opened) {
          assert.equal(trace.openErrorCode, options.openErrorCode);
          assert.equal(trace.getCalls, 0);
          assert.equal(trace.realGetCalls, 0);
          assert.equal(trace.closeCalls, 0);
          assert.equal(trace.realCloseCalls, 0);
        } else {
          assert.equal(trace.openErrorCode, null);
          assert.equal(trace.getCalls, 1);
          assert.equal(trace.realGetCalls, 1, 'One real historical receipt read, never a current task read or retry.');
          assert.equal(trace.requestId, args.requestId);
          assert.equal(trace.closeCalls, 1);
          assert.equal(trace.realCloseCalls, 1);
        }
      }
      assert.deepEqual(f.forbiddenStoreMethods, []);
      assert.deepEqual(transport.forbidden, []);
      assert.equal(f.inspectorState.calls, 0);
      observations.push({ acquisitions: opened.length, openAttempts: traces.length,
        injectedFault: f.fault?.kind ?? null, neutralBytes: result.neutralBytes, frameBytes: result.frameBytes });
      return result;
    };
    const refuseId = async id => {
      assert.ok(Buffer.byteLength(JSON.stringify(id), 'utf8') > 512);
      const beforeStores = f.storeTraces.length, beforeContexts = f.requestContexts.length;
      await withoutProjectReads(f, async () => {
        const frame = await session.callWithId(TOOL, { requestId: REQUEST }, id, true);
        assert.deepEqual(frame, { jsonrpc: '2.0', id, error: { code: -32600,
          message: 'The JSON-RPC request ID exceeds 512 encoded bytes.' } });
        assert.ok(bytes(frame) <= 65536);
      });
      assert.equal(f.storeTraces.length, beforeStores);
      assert.equal(f.requestContexts.length, beforeContexts);
      protocolRefusals.push(id);
    };
    const tools = await session.catalogue();
    assert.deepEqual(tools.map(tool => tool.name), ORDINARY_TOOLS);
    assert.equal(tools.length, 24);
    const descriptor = tools.find(tool => tool.name === TOOL);
    assert.equal(descriptor.inputSchema.type, 'object');
    assert.equal(descriptor.inputSchema.additionalProperties, false);
    assert.deepEqual(descriptor.inputSchema.required, ['requestId']);
    assert.deepEqual(Object.keys(descriptor.inputSchema.properties), ['requestId']);
    assert.deepEqual(descriptor.inputSchema.properties.requestId, { type: 'string', minLength: 1, maxLength: 200 });
    assert.equal(descriptor.annotations.readOnlyHint, true);
    assert.equal(f.storeTraces.length, 0);
    assert.equal(f.requestContexts.length, 0);
    assert.deepEqual(transport.forbidden, []);

    assert.equal(f.baseline.currentRevision, 3);
    assert.equal(f.baseline.expected.revision, 2);
    assertSuccess(await query(session, { requestId: REQUEST }), f.baseline.expected);
    // Each returned receipt is committed by the actual Store before the task is
    // changed again; historical time/revision is not copied from current state.
    await withReceiptScenario(f, { operation: 'create' }, async value =>
      assertSuccess(await query(session, { requestId: REQUEST }), value.expected));
    await withReceiptScenario(f, { operation: 'bind_resource', committedAt: '+010000-01-01T00:00:00.000Z' }, async value =>
      assertSuccess(await query(session, { requestId: REQUEST }), value.expected));
    const boundaryId = '\u{1f600}'.repeat(100);
    assert.equal(boundaryId.length, 200);
    await withReceiptScenario(f, { requestId: boundaryId }, async value =>
      assertSuccess(await query(session, { requestId: boundaryId }), value.expected));

    // Labelled delegate projection faults: the real SQLite getRequestEvidence still
    // executes once and closes. No false claim that Store produced these cards.
    const mismatchedProject = receipt();
    mismatchedProject.request.projectId = PROJECT + '-other';
    const mismatchedTarget = receipt({ targetId: 'another-task' });
    const invalidSequence = receipt({ eventSeq: 0 });
    for (const value of [mismatchedProject, mismatchedTarget, invalidSequence])
      await withFault(f, { kind: 'return', value }, async () =>
        assertError(await query(session, { requestId: REQUEST }), 'REQUEST_METADATA_INVALID'));

    assertError(await query(session, { requestId: 'actually-absent-request' }), 'REQUEST_NOT_FOUND');
    // The former transport-envelope case now labels the same nominal Store
    // failure explicitly; it does not substitute an unsupported helper response.
    const malformedEnvelope = receipt();
    malformedEnvelope.result.requestId = 'other-request';
    await withFault(f, { kind: 'throw',
      error: new actualStore.StoreError('HELPER_PROTOCOL', PRIVATE, { received: malformedEnvelope }) },
    async () => assertError(await query(session, { requestId: REQUEST }), 'REQUESTS_STORE_UNAVAILABLE'));
    await withFault(f, { kind: 'throw',
      error: new actualStore.StoreError('SOURCE_READ_CREDENTIAL_CONTENT', PRIVATE, { path: f.dbPath }) },
    async () => assertError(await query(session, { requestId: REQUEST }), 'REQUESTS_STORE_UNAVAILABLE'));
    await withFault(f, { kind: 'close', error: new Error(PRIVATE + ' ' + f.dbPath) }, async () =>
      assertError(await query(session, { requestId: REQUEST }), 'REQUESTS_STORE_UNAVAILABLE'));
    await withUnavailableAuthority(f, 'foreign', async () =>
      assertError(await query(session, { requestId: REQUEST }, { acquisitions: 0, openAttempts: 1,
        authorityProjectId: PROJECT + '-other', openErrorCode: 'PROJECT_MISMATCH' }), 'REQUESTS_STORE_UNAVAILABLE'));

    const invalid = [{}, { requestId: 7 }, { requestId: '' }, { requestId: ' \t\n' },
      { requestId: 'x'.repeat(201) }, { requestId: '\u{1f600}'.repeat(101) },
      { requestId: REQUEST, project: PRIVATE }, { requestId: REQUEST, actor: PRIVATE }];
    await withoutProjectReads(f, async () => {
      for (let index = 0; index < invalid.length; index++)
        assertError(await query(session, invalid[index], {
          acquisitions: 0, id: 'invalid-receipt-' + era + '-' + index,
        }), 'MCP_INPUT_INVALID');
    });

    // Retain the original synthetic projection-size control as a labelled
    // delegate return. Its arbitrary operation name is not called a Store producer.
    const oversized = { requestId: '\u0001'.repeat(200), taskId: '\u0002'.repeat(200),
      operation: '\u0003'.repeat(200) };
    assert.ok(bytes(textResult(expected(oversized))) > 1792);
    await withFault(f, { kind: 'return', value: receipt(oversized) }, async () =>
      assertError(await query(session, { requestId: oversized.requestId }), 'MCP_OUTPUT_TOO_LARGE'));
    // A real supported create receipt also reaches the whole-item refusal.
    await withReceiptScenario(f, { operation: 'create', requestId: oversized.requestId, taskId: oversized.taskId }, async value => {
      assert.ok(bytes(textResult(value.expected)) > 1792);
      assertError(await query(session, { requestId: oversized.requestId }), 'MCP_OUTPUT_TOO_LARGE');
    });

    // Preserve both exact old escaped-ID vectors, now above the common 512-byte
    // admission cap. They must refuse before any profile or Store work.
    const ids = escapedIds(expected(), era);
    await refuseId(ids.fitting);
    await refuseId(ids.refusing);
    const legalId = 'I'.repeat(510);
    assert.equal(Buffer.byteLength(JSON.stringify(legalId), 'utf8'), 512);
    await withReceiptScenario(f, { operation: 'create', requestId: '\u0001'.repeat(200),
      taskId: 'actual-frame-boundary' }, async value => {
      const complete = textResult(value.expected);
      assert.ok(bytes(complete) <= 1792);
      assert.ok(bytes({ jsonrpc: '2.0', id: legalId, result: complete }) > 2048);
      assertSuccess(await query(session, { requestId: value.expected.requestId }), value.expected);
      assertError(await query(session, { requestId: value.expected.requestId, }, { id: legalId }), 'MCP_OUTPUT_TOO_LARGE');
    });

    // SQLite absence replaces obsolete helper-pin/process setup. The reader
    // must not create a database or report a missing committed receipt instead.
    await withUnavailableAuthority(f, 'missing', async () => {
      assert.equal(fs.existsSync(f.dbPath), false);
      assertError(await query(session, { requestId: REQUEST }, { acquisitions: 0, openAttempts: 1,
        logical: false, openErrorCode: 'NOT_INITIALIZED' }), 'REQUESTS_STORE_UNAVAILABLE');
      assert.equal(fs.existsSync(f.dbPath), false);
    });
    assertSuccess(await query(session, { requestId: REQUEST }), f.baseline.expected);
    await withProfile(f, { ...f.profile, projectId: PROJECT + '-changed' }, async () =>
      assertError(await query(session, { requestId: REQUEST }, { acquisitions: 0 }), 'MCP_PROJECT_CHANGED'));
    await withProfile(f, { schemaVersion: 1, kind: 'source-only', projectId: PROJECT }, async () =>
      assertError(await query(session, { requestId: REQUEST }, { acquisitions: 0 }), 'MCP_PROJECT_CHANGED'));

    let gameCalls = 0;
    const noGame = () => { gameCalls++; throw new Error('Receipt metadata must not enter Game.'); };
    const caller = await attach(createCallerBoundServer({ projectPath: f.projectRoot, env: {},
      actor: ACTOR, gameCommand: noGame, gameDetailWriter: noGame, gameDetailReader: noGame }));
    const beforeCallerCatalogue = f.storeTraces.length, beforeCallerContexts = f.requestContexts.length;
    assert.deepEqual((await caller.catalogue()).map(tool => tool.name), CALLER_TOOLS);
    assert.equal(f.storeTraces.length, beforeCallerCatalogue);
    assert.equal(f.requestContexts.length, beforeCallerContexts);
    assertSuccess(await query(caller, { requestId: REQUEST }), f.baseline.expected);
    assert.equal(gameCalls, 0);

    const source = await attach(createReadOnlyServer({ projectPath: f.sourceRoot, env: {} }));
    const beforeSourceCatalogue = f.storeTraces.length, beforeSourceContexts = f.requestContexts.length;
    assert.deepEqual((await source.catalogue()).map(tool => tool.name), SOURCE_TOOLS);
    assert.equal(f.storeTraces.length, beforeSourceCatalogue);
    assert.equal(f.requestContexts.length, beforeSourceContexts);
    await withoutProjectReads(f, async () =>
      assertError(await query(source, { requestId: REQUEST }, { acquisitions: 0 }), 'MCP_TOOL_NOT_FOUND'));

    const negotiated = sessions.map(item => ({ era: item.negotiatedEra, version: item.protocolVersion }));
    for (const item of [...sessions].reverse()) await item.close();
    assert.equal(f.storeTraces.length, observations.reduce((sum, item) => sum + item.openAttempts, 0));
    assert.equal(f.storeTraces.filter(item => item.opened).length,
      observations.reduce((sum, item) => sum + item.acquisitions, 0));
    assert.equal(f.storeTraces.reduce((sum, item) => sum + item.realGetCalls, 0),
      observations.reduce((sum, item) => sum + item.acquisitions, 0));
    assert.equal(f.storeTraces.reduce((sum, item) => sum + item.realCloseCalls, 0),
      observations.reduce((sum, item) => sum + item.acquisitions, 0));
    assert.deepEqual(transport.forbidden, []);
    assert.deepEqual(f.forbiddenStoreMethods, []);
    assert.deepEqual(io.forbidden, []);
    assert.ok(io.metadataChecks > 0);
    assert.equal(gameCalls, 0);
    assert.equal(f.inspectorState.calls, 0);
    io.restore();
    transport.restore();
    assert.deepEqual(snapshotSqliteAuthority(f.dbPath, PROJECT), beforeData);
    assert.equal(f.expectedCall, null);
    assert.equal(f.fault, null);
    assert.deepEqual(fs.readFileSync(f.profileFile), f.profileBytes);
    activeFixture = null;
    t.diagnostic('REQUEST_METADATA_MCP_WIRE ' + JSON.stringify({
      negotiated, toolCalls: observations.length, protocolRefusals: protocolRefusals.length,
      requestContexts: f.requestContexts.length, storeOpenAttempts: f.storeTraces.length,
      getRequestEvidenceCalls: f.storeTraces.reduce((sum, item) => sum + item.realGetCalls, 0),
      realCloseCalls: f.storeTraces.reduce((sum, item) => sum + item.realCloseCalls, 0),
      preAcquisitionRefusals: observations.filter(item => item.openAttempts === 0).length,
      dbPathMetadataChecks: io.metadataChecks, initCalls: 0, snapshotCalls: 0, commitCalls: 0,
      realChildExecutions: 0, gameCalls, inspectorCalls: f.inspectorState.calls, forbiddenOperations: transport.forbidden.length,
      maxNeutralBytes: Math.max(...observations.map(item => item.neutralBytes)),
      maxFrameBytes: Math.max(...observations.map(item => item.frameBytes)),
      pureProjection: pure, realSqliteReceipts: true, currentTaskAuthorityClaimed: false,
    }));
  });
}
