// SQLite advisory metadata qualification through the real openStore/nextTask.
// Setup imports complete retained task histories through the supported public
// importer; it does not execute those historical runs or certify their outcomes.
// Delegate faults below are labelled separately from real storage selection.
import test, { after, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import * as actualStore from '../../src/store.mjs';
import * as actualProfile from '../../src/profile.mjs';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteClient } from '../../src/sqlite-client.mjs';
import { importStore } from '../../src/sqlite-import.mjs';
import { snapshotSqliteTree, assertSqliteReadOnlyTree, snapshotSqliteAuthority } from '../support/sqlite-readonly.mjs';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { VERSION } from '../../src/version.mjs';

const TOOL = 'shift_tasks_next';
const PROJECT = 'task-next-advisory-mcp-c7adfb63-e458-4994-8a57-aec6b2116409';
const TASK = '  candidate-\u0416\u{1f600}  ';
const AT = '2000-01-02T03:04:05.000Z';
const PAST = '2001-01-02T03:04:05.000Z';
const FUTURE = '9999-01-02T03:04:05.000Z';
const PRIVATE = 'SYNTHETIC_PRIVATE_TASK_NEXT_5774';
const ACTOR = Object.freeze({
  sessionUuid: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', name: 'Task next fixture caller',
});
const OTHER_ACTOR = Object.freeze({
  sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Other fixture holder',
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
  TASKS_STORE_UNAVAILABLE: 'The existing task authority could not be read; no empty inventory was inferred.',
  TASK_METADATA_INVALID: 'The task authority did not provide valid stored task metadata.',
};
const CLIENT_INFO = { name: 'task-next-advisory-consumer', version: '1' };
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

// Fields follow the existing createTask producer, including fields needed by
// ordering/dependency/resource selection. Excluded bodies contain a canary.
function task(id = TASK, changes = {}) {
  return {
    id, projectId: PROJECT, revision: 1, state: 'open', priority: 2,
    title: PRIVATE, acceptance: { criterion: PRIVATE, requiresAuthorAcceptance: false },
    source: PRIVATE, role: null, resource: null, dependencies: [],
    assignmentGeneration: 0, assignment: null, comments: [],
    run: null, runHistory: [], lastConfirmed: null, lastVerified: null, evidence: null,
    authorAcceptance: null, blocker: null, nextAction: PRIVATE,
    createdAt: AT, updatedAt: AT, ...changes,
  };
}
function assignment(holder = ACTOR, expiresAt = FUTURE, label = 'fixture') {
  return { id: 'fixture-assignment-' + label + '-' + holder.sessionUuid, generation: 3, renewalNumber: 0,
    holder: { sessionUuid: holder.sessionUuid.toLowerCase(), name: holder.name, role: null },
    claimedAt: AT, expiresAt };
}
function metadata(value) {
  return {
    ok: true, schema: 'shift.task-metadata.v1', projectId: PROJECT,
    id: value.id, revision: value.revision, state: value.state,
    assignmentGeneration: value.assignmentGeneration, role: value.role, resource: value.resource,
    assignment: value.assignment === null ? null : {
      id: value.assignment.id, generation: value.assignment.generation,
      renewalNumber: value.assignment.renewalNumber, expiresAt: value.assignment.expiresAt,
      holder: { sessionUuid: value.assignment.holder.sessionUuid, name: value.assignment.holder.name },
    },
    run: value.run === null ? null : { runId: value.run.runId, state: value.run.state },
  };
}
function expected(value) {
  return { ok: true, schema: 'shift.task-next-metadata.v1', projectId: PROJECT,
    advisory: true, task: value === null ? null : metadata(value) };
}

let activeFixture = null;
function tracedOpenStore(options) {
  const f = activeFixture;
  assert.ok(f && f.expectedCall, 'Only a selected tool call may open a store.');
  assert.deepEqual(Object.keys(options).sort(),
    ['kind', 'adapter', 'dbPath', 'projectId', 'operationContext', 'initialize', 'readOnly', 'rolePolicies', 'cleanupDetails', ...(f.expectedCall.bound ? ['authorize'] : [])].sort());
  assert.notEqual(options.kind, 'source-only');
  assert.equal(options.adapter, 'sqlite');
  assert.equal(options.dbPath, f.dbPath);
  assert.equal(options.projectId, PROJECT);
  assert.equal(options.operationContext, f.requestContexts.at(-1),
    'Profile composition must preserve this request factory handle without refreshing it.');
  assert.equal(options.initialize, false);
  assert.equal(options.readOnly, true);
  assert.equal(typeof options.cleanupDetails, 'function');
  assert.deepEqual(options.rolePolicies, f.expectedCall.policies);
  const trace = { opened: false, openErrorCode: null, nextCalls: 0, realNextCalls: 0,
    closeCalls: 0, realCloseCalls: 0, fault: f.fault?.kind ?? null, filters: null };
  f.storeTraces.push(trace);
  let store;
  try { store = actualStore.openStore(options); }
  catch (error) {
    // Observe only an own data code from the real constructor; never getters.
    try {
      const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
      if (descriptor && Object.hasOwn(descriptor, 'value')) trace.openErrorCode = descriptor.value;
    } catch {}
    throw error;
  }
  trace.opened = true;
  const wrapped = { ...store };
  for (const key of Object.keys(wrapped)) if (key !== 'nextTask' && key !== 'close') {
    wrapped[key] = () => {
      f.forbiddenStoreMethods.push(key);
      throw new Error('Only nextTask and close are admitted by this fixture.');
    };
  }
  wrapped.nextTask = (filters, advice) => {
    assert.equal(advice, true, 'Keep a null selection and its directive advice in one read.');
    trace.nextCalls++;
    assert.equal(trace.nextCalls, 1);
    const expectedFilters = f.expectedCall.bound ? { ...f.expectedCall.filters,
      actor: { ...ACTOR, sessionUuid: ACTOR.sessionUuid.toLowerCase() }, personal: true,
      includeExpired: true, focusTaskIds: undefined } : f.expectedCall.filters;
    assert.deepEqual(filters, expectedFilters, 'Only a fixed caller may receive personal advice.');
    trace.filters = structuredClone(filters);
    trace.realNextCalls++;
    const selected = store.nextTask(filters, advice);
    // These are explicit wrapper faults, not evidence about JSON accessors.
    if (f.fault?.kind === 'return') return { ...selected, task: f.fault.value };
    if (f.fault?.kind === 'throw') throw f.fault.error;
    return selected;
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
// Observe the actual profile-to-Store boundary while preserving its original
// operation context. The reader must not create a replacement budget.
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
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'task-next-advisory-')));
  const cleanups = [], inspectorKey = 'task-next-inspector:' + root;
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
    if (errors.length) throw new AggregateError(errors, 'Owned task next advisory cleanup failed.');
  });
  assert.equal(fs.realpathSync.native(path.dirname(root)), parent,
    'The new fixture must be an owned direct child of the canonical temporary parent.');
  const projectRoot = path.join(root, 'ordinary'), sourceRoot = path.join(root, 'source-only');
  const dbPath = path.join(projectRoot, '.nomera-shift', 'coordination.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.mkdirSync(path.join(sourceRoot, '.nomera-shift'), { recursive: true });
  const inspector = path.join(projectRoot, 'inspector.mjs');
  fs.writeFileSync(inspector, 'const state = globalThis[Symbol.for(' + JSON.stringify(inspectorKey) + ')];\n' +
    'if (state) state.calls++;\nthrow new Error("Advisory selection must not import an inspector.");\n', { flag: 'wx' });
  const profile = { schemaVersion: 1, projectId: PROJECT,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite' },
    artifactRoots: ['missing-artifacts'], runner: { module: 'inspector.mjs' } };
  const profileFile = path.join(projectRoot, '.nomera-shift', 'profile.json');
  const profileBytes = Buffer.from(JSON.stringify(profile) + '\n');
  fs.writeFileSync(profileFile, profileBytes, { flag: 'wx' });
  fs.writeFileSync(path.join(sourceRoot, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, kind: 'source-only', projectId: 'task-next-source-only',
  }) + '\n', { flag: 'wx' });
  const f = { root, projectRoot, sourceRoot, dbPath, inspector, inspectorState,
    profile, profileFile, profileBytes, cleanups, seedCounter: 0, requestContexts: [],
    detailsPath: path.join(projectRoot, '.nomera-shift', 'details'),
    missingArtifacts: path.join(projectRoot, 'missing-artifacts'), expectedCall: null,
    storeTraces: [], forbiddenStoreMethods: [], fault: null };
  seedRetainedAuthority(f, [task()], dbPath);
  return f;
}

// Reuse the existing physical/logical SQLite checks. Admit only the exact
// connection settings and bare schema pragmas; no mutation SQL or writer lock.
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
      reads.push(name); throw new Error('Closed or hidden task-next arguments reached project I/O.');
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
  const previous = fs.readFileSync(f.profileFile);
  fs.writeFileSync(f.profileFile, JSON.stringify(value) + '\n');
  try { return await operation(); }
  finally { fs.writeFileSync(f.profileFile, previous); }
}
async function deadline(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Task next advisory fixture operation timed out.')), 15000);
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

// Seed actual create/comment receipts, then import retained current-card fields.
// A fresh fixed seed clock keeps native receipts live through import; retained
// card/assignment dates still drive the existing ordering and expiry cases.
// This qualifies advisory reads, not expired-receipt retention pressure.
// Original events, request fingerprints and short receipts remain exact;
// the retained task revision is the actual final revision already produced.
function seedRetainedAuthority(f, values, target, resources = []) {
  const source = path.join(f.root, 'seed-' + (++f.seedCounter) + '.sqlite');
  const clock = Date.now();
  const store = actualStore.openStore({ adapter: 'sqlite', dbPath: source, projectId: PROJECT,
    initialize: true, authorize: () => true, now: () => clock });
  try {
    for (let index = 0; index < values.length; index++) {
      const value = values[index];
      assert.equal(value.projectId, PROJECT);
      assert.equal(value.role === null || typeof value.role === 'string' &&
        value.role.length <= 200 && value.role.trim() === value.role && value.role.length > 0, true);
      assert.equal(value.resource === null || /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value.resource), true);
      let current = store.createTask({ id: value.id, title: value.title, acceptance: value.acceptance,
        source: value.source, role: value.role, resource: value.resource, priority: value.priority,
        nextAction: value.nextAction }, { actor: ACTOR, requestId: 'seed-create-' + index });
      while (current.revision < value.revision) {
        current = store.commentTask(current.target.id, { text: PRIVATE }, {
          actor: ACTOR, requestId: 'seed-note-' + index + '-' + current.revision,
          expectedRevision: current.revision, assignmentId: null, assignmentGeneration: 0,
        });
      }
      assert.equal(current.revision, value.revision);
    }
  } finally { store.close(); }
  const exporter = createSqliteClient({ dbPath: source, projectId: PROJECT, readOnly: true });
  let data;
  try { data = exporter.call('export'); } finally { exporter.close(); }
  assert.equal(data.events.length, data.ledger.seq, 'Keep the complete native create/comment journal.');
  assert.equal(data.requestEvents.length, data.ledger.seq, 'Every seeded event retains its request fingerprint.');
  assert.equal(data.receipts.length, data.ledger.seq, 'Every seeded create/comment retains its live short receipt.');
  const evidence = {
    events: JSON.stringify(data.events),
    requestEvents: JSON.stringify(data.requestEvents),
    receipts: JSON.stringify(data.receipts),
  };
  const cards = new Map(values.map(value => [value.id, structuredClone(value)]));
  for (const entry of data.tasks) entry.task = cards.get(entry.task.id);
  data.resources = structuredClone(resources);
  for (const field of Object.keys(evidence)) assert.equal(JSON.stringify(data[field]), evidence[field],
    'Retained-card setup must preserve original ' + field + '.');
  assert.deepEqual(importStore({ dbPath: target, projectId: PROJECT, data }), { projectId: PROJECT, imported: true });
  const verifier = createSqliteClient({ dbPath: target, projectId: PROJECT, readOnly: true });
  try {
    const actual = verifier.call('export');
    for (const field of Object.keys(evidence)) assert.equal(JSON.stringify(actual[field]), evidence[field],
      'Imported authority must retain original ' + field + '.');
    assert.deepEqual(actual.tasks, data.tasks);
    assert.deepEqual(actual.resources, data.resources);
  } finally { verifier.close(); }
  assert.equal(fs.readFileSync(target).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
}

async function withTasks(f, values, operation, resources = []) {
  const previous = f.dbPath;
  const file = 'selection-' + (f.seedCounter + 1) + '.sqlite';
  const selected = path.join(f.projectRoot, '.nomera-shift', file);
  seedRetainedAuthority(f, values, selected, resources);
  const profile = JSON.parse(fs.readFileSync(f.profileFile, 'utf8'));
  f.dbPath = selected;
  try { return await withProfile(f, { ...profile, storage: { adapter: 'sqlite', file } }, operation); }
  finally { f.dbPath = previous; }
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
async function withFault(f, value, operation) {
  assert.equal(f.fault, null);
  f.fault = value;
  try { return await operation(); }
  finally { f.fault = null; }
}
function assertSuccess(observation, value) {
  assert.equal(observation.frame.result.isError ?? false, false);
  assert.deepEqual(observation.payload, expected(value));
}
function assertError(observation, code) {
  assert.equal(observation.frame.result.isError, true);
  assert.deepEqual(observation.payload, { ok: false, error: { code, message: FIXED[code] } });
}
function escapedIds(value, era, label) {
  // Preserve the exact pre-migration vectors, whose original DTO omitted these
  // three present coordination fields. Their admission is now tested as protocol.
  const original = expected(value);
  if (original.task) for (const key of ['assignmentGeneration', 'role', 'resource']) delete original.task[key];
  const success = textResult(original), refusal = textResult({ ok: false, error: {
    code: 'MCP_OUTPUT_TOO_LARGE', message: FIXED.MCP_OUTPUT_TOO_LARGE,
  } }, true);
  let fitting, refusing;
  for (let count = 1; count <= 512; count++) {
    const id = 'task-next-frame-' + era + '-' + label + ':' + '"\\\u{1f600}'.repeat(count);
    if (bytes(modernFrame(success, id)) <= 2048) fitting = id;
    else if (bytes(modernFrame(refusal, id)) <= 2048) { refusing = id; break; }
  }
  assert.ok(fitting && refusing, 'Select finite whole-result and fixed-error frames.');
  assert.ok(bytes(success) <= 1792);
  assert.ok(bytes(modernFrame(success, fitting)) <= 2048);
  assert.ok(bytes(modernFrame(success, refusing)) > 2048);
  assert.ok(bytes(modernFrame(refusal, refusing)) <= 2048);
  return { fitting, refusing };
}

for (const era of ['legacy', 'modern']) {
  test('MCP task next advisory: ' + era, { timeout: 45000, concurrency: false }, async t => {
    const f = fixture(t), beforeData = snapshotSqliteAuthority(f.dbPath, PROJECT);
    assert.equal(activeFixture, null);
    activeFixture = f;
    const transport = forbidProcesses();
    f.cleanups.push(() => transport.restore());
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
    const query = async (selected, args = {}, options = {}) => {
      const acquisitions = options.acquisitions ?? 1;
      const openAttempts = options.openAttempts ?? acquisitions;
      const beforeStores = f.storeTraces.length, beforeContexts = f.requestContexts.length;
      assert.equal(f.expectedCall, null);
      const result = await unchangedAuthority(f, { ...options, openAttempts }, async () => {
        f.expectedCall = { filters: args ?? {}, policies: options.policies ?? {}, bound: selected !== session };
        try { return options.id === undefined ? await selected.call(TOOL, args)
          : await selected.callWithId(TOOL, args, options.id); }
        finally { f.expectedCall = null; }
      });
      assert.equal(f.requestContexts.length - beforeContexts, openAttempts, 'One original profile context for each Store acquisition attempt.');
      const traces = f.storeTraces.slice(beforeStores);
      assert.equal(traces.length, openAttempts);
      const opened = traces.filter(trace => trace.opened);
      assert.equal(opened.length, acquisitions);
      for (const trace of traces) {
        if (!trace.opened) {
          assert.equal(trace.openErrorCode, options.openErrorCode);
          assert.equal(trace.nextCalls, 0);
          assert.equal(trace.realNextCalls, 0);
          assert.equal(trace.closeCalls, 0);
          assert.equal(trace.realCloseCalls, 0);
        } else {
          assert.equal(trace.openErrorCode, null);
          assert.equal(trace.nextCalls, 1);
          assert.equal(trace.realNextCalls, 1, 'One actual SQLite-backed selector; no second selection.');
          assert.equal(trace.closeCalls, 1);
          assert.equal(trace.realCloseCalls, 1, 'Close the real acquired Store even after a labelled failure.');
        }
      }
      assert.deepEqual(f.forbiddenStoreMethods, []);
      assert.deepEqual(transport.forbidden, []);
      assert.equal(f.inspectorState.calls, 0);
      observations.push({ openAttempts: traces.length, storeOpens: opened.length,
        nextCalls: traces.reduce((sum, value) => sum + value.nextCalls, 0),
        closeCalls: traces.reduce((sum, value) => sum + value.closeCalls, 0),
        injectedFault: f.fault?.kind ?? null, neutralBytes: result.neutralBytes, frameBytes: result.frameBytes });
      return result;
    };
    const protocolRefusals = [];
    const refuseId = async (selected, id) => {
      assert.ok(Buffer.byteLength(JSON.stringify(id), 'utf8') > 512);
      const beforeStores = f.storeTraces.length, beforeContexts = f.requestContexts.length;
      await withoutProjectReads(f, async () => {
        const frame = await selected.callWithId(TOOL, {}, id, true);
        assert.deepEqual(frame, { jsonrpc: '2.0', id, error: { code: -32600,
          message: 'The JSON-RPC request ID exceeds 512 encoded bytes.' } });
        assert.ok(bytes(frame) <= 65536);
      });
      assert.equal(f.storeTraces.length, beforeStores);
      assert.equal(f.requestContexts.length, beforeContexts, 'Common RPC admission precedes tool context and project work.');
      protocolRefusals.push(id);
    };
    const tools = await session.catalogue();
    assert.deepEqual(tools.map(tool => tool.name), ORDINARY_TOOLS);
    assert.equal(tools.length, 24);
    const descriptor = tools.find(tool => tool.name === TOOL);
    assert.equal(descriptor.inputSchema.type, 'object');
    assert.equal(descriptor.inputSchema.additionalProperties, false);
    assert.deepEqual(Object.keys(descriptor.inputSchema.properties), ['skip', 'role', 'resource']);
    assert.deepEqual(descriptor.inputSchema.required ?? [], []);
    for (const key of ['skip', 'role', 'resource'])
      assert.deepEqual(descriptor.inputSchema.properties[key], { type: 'string', minLength: 1, maxLength: 200 });
    assert.equal(descriptor.annotations.readOnlyHint, true);
    assert.deepEqual(transport.forbidden, []);
    assert.equal(f.storeTraces.length, 0);
    assert.equal(f.requestContexts.length, 0);

    // No role registry is needed; the complete existing metadata projection is
    // nested unchanged, with an explicit advisory marker and no body fields.
    assertSuccess(await query(session), task());
    assert.equal(Object.hasOwn(f.profile, 'roles'), false);

    const done = task('dependency-done', { state: 'completed', priority: 0 });
    const pending = task('dependency-pending', { state: 'blocked', blocker: 'manual', priority: 0 });
    const blockedByDependency = task('earlier-pending', { dependencies: [pending.id], priority: 0 });
    const active = task('earlier-active', { assignment: assignment(ACTOR, FUTURE, 'active'), assignmentGeneration: 3, priority: 0 });
    const expired = task('earlier-expired', {
      assignment: assignment(ACTOR, PAST, 'expired'), assignmentGeneration: 3, priority: 0,
    });
    const manualBlocked = task('earlier-blocked', { state: 'blocked', blocker: 'manual', priority: 0 });
    const winner = task('eligible-first', { dependencies: [done.id], priority: 1, revision: 7 });
    const lower = task('lower-priority', { priority: 2, createdAt: '1999-01-01T00:00:00.000Z' });
    await withTasks(f, [lower, blockedByDependency, done, winner, pending, active, expired, manualBlocked],
      async () => assertSuccess(await query(session), winner));

    const exactRole = 'Role-\u0416\u{1f600}', exactResource = 'Resource-ordinary';
    const exact = task('exact-filter', { role: exactRole, resource: exactResource });
    await withTasks(f, [
      task('other-role', { role: exactRole + '-other', resource: exactResource, priority: 0 }),
      task('wrong-resource', { role: exactRole, resource: exactResource + '-other', priority: 0 }), exact,
    ], async () => {
      assertSuccess(await query(session, { role: exactRole, resource: exactResource }), exact);
      // Padded filters remain exact transport values, but invalid padded stored
      // role/resource cards are not fabricated as ordinary createTask outputs.
      const paddedRole = '  Role-\u0416\u{1f600}  ', paddedResource = '  Resource-\u0416\u{1f600}  ';
      assertSuccess(await query(session, { role: paddedRole, resource: paddedResource }), null);
      assertSuccess(await query(session, { role: paddedRole, resource: exactResource }), null);
      assertSuccess(await query(session, { role: exactRole, resource: paddedResource }), null);
    });
    const unicode200 = '\u{1f600}'.repeat(100);
    assert.equal(unicode200.length, 200);
    assert.equal(Buffer.byteLength(unicode200, 'utf8'), 400);
    const unicode = task('unicode-filter', { role: unicode200, resource: 'unicode-resource' });
    await withTasks(f, [unicode], async () => {
      assertSuccess(await query(session, { role: unicode200, resource: 'unicode-resource' }), unicode);
      assertSuccess(await query(session, { role: unicode200, resource: unicode200 }), null);
    });

    // An unresolved operation holds its resource despite an expired assignment.
    // The resource mirror alone is not used as a substitute for real task rows.
    const contender = task('resource-contender', { role: 'work', resource: 'shared-target' });
    const occupant = task('resource-occupant', {
      role: 'holder', resource: 'shared-target', state: 'waiting',
      assignment: assignment(OTHER_ACTOR, PAST, 'resource-owner'), assignmentGeneration: 3,
      run: { runId: 'older-operation', state: 'unknown', private: PRIVATE }, priority: 0,
    });
    await withTasks(f, [contender, occupant], async () =>
      assertSuccess(await query(session, { role: 'work', resource: 'shared-target' }), null),
    [{ resourceId: 'shared-target', nativeRevision: '23',
      record: { resourceId: 'shared-target', taskId: occupant.id,
        assignmentId: occupant.assignment.id, expiresAt: occupant.assignment.expiresAt,
        runId: 'older-operation', runState: 'unknown' } }]);
    const terminal = { ...occupant, run: { ...occupant.run, state: 'completed' } };
    await withTasks(f, [contender, terminal], async () =>
      assertSuccess(await query(session, { role: 'work', resource: 'shared-target' }), contender));

    const continuing = task('reconcile-own-operation', {
      state: 'blocked', blocker: 'reconciliation_required', resource: 'own-target', revision: 12,
      run: { runId: 'unchanged-run-"\u0416\u{1f600}\\', state: 'unknown', receiptRef: PRIVATE },
    });
    await withTasks(f, [continuing], async () => {
      const observation = await query(session);
      assertSuccess(observation, continuing);
      assert.equal(observation.payload.advisory, true);
      assert.deepEqual(observation.payload.task.run,
        { runId: continuing.run.runId, state: 'unknown' });
    });

    const roles = [{ id: 'limited' }, { id: 'paired', capacity: 2 }];
    const projectRole = capacity => ({ capacity, criticality: 'normal', scope: 'project', resource: null });
    const policies = { limited: projectRole(1), paired: projectRole(2) };
    const limited = task('limited-free', { role: 'limited' });
    const limitedHolder = task('limited-holder', {
      role: 'limited', state: 'in_progress', assignment: assignment(ACTOR, FUTURE, 'limited'), assignmentGeneration: 3,
    });
    const paired = task('paired-free', { role: 'paired' });
    const pairA = task('paired-holder-a', {
      role: 'paired', state: 'in_progress', assignment: assignment(ACTOR, FUTURE, 'paired-a'), assignmentGeneration: 3,
    });
    const pairB = task('paired-holder-b', { ...pairA, id: 'paired-holder-b',
      assignment: assignment(ACTOR, FUTURE, 'paired-b') });
    // Without a registry the role has no capacity limit. Once other roles
    // are registered, this missing role is unavailable for new work.
    const unlimited = task('unlimited-free', { role: 'unlimited' });
    const freeA = task('unlimited-holder-a', {
      role: 'unlimited', state: 'in_progress', assignment: assignment(ACTOR, FUTURE, 'unlimited-a'), assignmentGeneration: 3,
    });
    const freeB = task('unlimited-holder-b', {
      role: 'unlimited', state: 'in_progress', assignment: assignment(OTHER_ACTOR, FUTURE, 'unlimited-b'), assignmentGeneration: 3,
    });
    const capacityTasks = [limitedHolder, pairA, pairB, freeA, freeB, limited, paired, unlimited];
    await withTasks(f, capacityTasks, async () =>
      assertSuccess(await query(session, { role: 'unlimited' }), unlimited));
    await withProfile(f, { ...f.profile, roles }, async () => {
      await withTasks(f, capacityTasks, async () => {
        assertSuccess(await query(session, { role: 'limited' }, { policies }), null);
        assertSuccess(await query(session, { role: 'paired' }, { policies }), paired);
        assertSuccess(await query(session, { role: 'unlimited' }, { policies }), null);
      });
      const distinctPair = capacityTasks.map(value => value.id === pairB.id
        ? { ...value, assignment: assignment(OTHER_ACTOR, FUTURE, 'paired-b-other') } : value);
      await withTasks(f, distinctPair, async () =>
        assertSuccess(await query(session, { role: 'paired' }, { policies }), null));
    });
    // The same live server reloads a different admitted capacity on the next call.
    await withProfile(f, { ...f.profile, roles: [{ id: 'limited', capacity: 2 }] }, async () =>
      withTasks(f, [limitedHolder, limited], async () =>
        assertSuccess(await query(session, { role: 'limited' },
          { policies: { limited: projectRole(2) } }), limited)));

    await withTasks(f, [], async () => assertSuccess(await query(session), null));
    await withTasks(f, [active, expired], async () => assertSuccess(await query(session), null));

    // An actual foreign SQLite identity refuses acquisition. Malformed selected
    // values and thrown metadata are labelled delegate faults after one real read.
    await withUnavailableAuthority(f, 'foreign', async () =>
      assertError(await query(session, {}, { acquisitions: 0, openAttempts: 1,
        authorityProjectId: PROJECT + '-other', openErrorCode: 'PROJECT_MISMATCH' }), 'TASKS_STORE_UNAVAILABLE'));
    const missingRun = task('missing-run');
    delete missingRun.run;
    await withFault(f, { kind: 'return', value: missingRun }, async () =>
      assertError(await query(session), 'TASK_METADATA_INVALID'));
    await withFault(f, { kind: 'throw',
      error: new actualStore.StoreError('SOURCE_READ_CREDENTIAL_CONTENT', PRIVATE, { path: f.dbPath }) },
    async () => assertError(await query(session), 'TASKS_STORE_UNAVAILABLE'));

    // Explicit delegate-wrapper fault probes. These do not claim that a JSON
    // transport preserves undefined or getters in stored task objects.
    await withFault(f, { kind: 'return', value: undefined }, async () =>
      assertError(await query(session), 'TASK_METADATA_INVALID'));
    let selectedGetterReads = 0;
    const accessorId = task();
    Object.defineProperty(accessorId, 'id', { enumerable: true, get() {
      selectedGetterReads++; throw new Error(PRIVATE);
    } });
    await withFault(f, { kind: 'return', value: accessorId }, async () =>
      assertError(await query(session), 'TASK_METADATA_INVALID'));
    assert.equal(selectedGetterReads, 0);
    let errorMetadataReads = 0;
    const closeFault = Object.create(null);
    for (const key of ['stack', 'message', 'code', 'details']) Object.defineProperty(closeFault, key, {
      get() { errorMetadataReads++; throw new Error(PRIVATE); },
    });
    await withFault(f, { kind: 'close', error: closeFault }, async () =>
      assertError(await query(session), 'TASKS_STORE_UNAVAILABLE'));
    assert.equal(errorMetadataReads, 0);

    const invalid = [{ role: null }, { resource: null }, { role: '' }, { resource: ' \t\n' },
      { role: 7 }, { resource: [] }, { role: 'x'.repeat(201) }, { resource: '\u{1f600}'.repeat(101) },
      { actor: ACTOR }, { includeExpired: true }, { now: 0 }, { rolePolicies: {} }, { project: PRIVATE }];
    await withoutProjectReads(f, async () => {
      for (let index = 0; index < invalid.length; index++)
        assertError(await query(session, invalid[index], {
          acquisitions: 0, id: 'invalid-task-next-' + era + '-' + index,
        }), 'MCP_INPUT_INVALID');
      // Explicit own-undefined values are in-memory SDK vectors, not JSON wire data.
      for (const key of ['skip', 'role', 'resource'])
        assertError(await query(session, { [key]: undefined }, {
          acquisitions: 0, id: 'undefined-task-next-' + era + '-' + key,
        }), 'MCP_INPUT_INVALID');
    });

    const huge = task('whole-overflow', {
      state: 'blocked', blocker: 'reconciliation_required',
      run: { runId: '"\\\u{1f600}'.repeat(250), state: 'unknown' },
    });
    assert.equal(huge.run.runId.length, 1000);
    assert.ok(bytes(textResult(expected(huge))) > 1792);
    await withTasks(f, [huge], async () =>
      assertError(await query(session), 'MCP_OUTPUT_TOO_LARGE'));
    const selectedIds = escapedIds(task(), era, 'selected');
    await refuseId(session, selectedIds.fitting);
    await refuseId(session, selectedIds.refusing);
    await withTasks(f, [], async () => {
      const ids = escapedIds(null, era, 'null');
      await refuseId(session, ids.fitting);
      await refuseId(session, ids.refusing);
      const legalId = 'I'.repeat(510);
      assert.equal(Buffer.byteLength(JSON.stringify(legalId), 'utf8'), 512);
      assertSuccess(await query(session, {}, { id: legalId }), null);
    });
    const legalId = 'I'.repeat(510);
    const frameBoundary = task('admitted-frame-boundary', {
      state: 'blocked', blocker: 'reconciliation_required',
      run: { runId: 'R'.repeat(1000), state: 'unknown' },
    });
    const complete = textResult(expected(frameBoundary));
    assert.equal(frameBoundary.run.runId.length, 1000, 'Actual stored run metadata limit; no shortened quota.');
    assert.equal(Buffer.byteLength(JSON.stringify(legalId), 'utf8'), 512);
    assert.ok(bytes(complete) <= 1792);
    assert.ok(bytes({ jsonrpc: '2.0', id: legalId, result: complete }) > 2048);
    await withTasks(f, [frameBoundary], async () => {
      assertSuccess(await query(session), frameBoundary);
      assertError(await query(session, {}, { id: legalId }), 'MCP_OUTPUT_TOO_LARGE');
    });

    // Current replacement for the obsolete helper-pin failure: an absent SQLite
    // authority refuses without initialization, selection or a fabricated empty set.
    await withUnavailableAuthority(f, 'missing', async () => {
      assert.equal(fs.existsSync(f.dbPath), false);
      assertError(await query(session, {}, { acquisitions: 0, openAttempts: 1,
        logical: false, openErrorCode: 'NOT_INITIALIZED' }), 'TASKS_STORE_UNAVAILABLE');
      assert.equal(fs.existsSync(f.dbPath), false);
    });
    assertSuccess(await query(session), task());
    await withProfile(f, { ...f.profile, projectId: PROJECT + '-changed' }, async () =>
      assertError(await query(session, {}, { acquisitions: 0 }), 'MCP_PROJECT_CHANGED'));
    await withProfile(f, { schemaVersion: 1, kind: 'source-only', projectId: PROJECT }, async () =>
      assertError(await query(session, {}, { acquisitions: 0 }), 'MCP_PROJECT_CHANGED'));

    let gameCalls = 0;
    const noGame = () => { gameCalls++; throw new Error('Advisory selection must not enter Game.'); };
    const caller = await attach(createCallerBoundServer({ projectPath: f.projectRoot, env: {},
      actor: ACTOR, gameCommand: noGame, gameDetailWriter: noGame, gameDetailReader: noGame }));
    const beforeCallerCatalogue = f.storeTraces.length, beforeCallerContexts = f.requestContexts.length;
    assert.deepEqual((await caller.catalogue()).map(tool => tool.name), CALLER_TOOLS);
    assert.equal(f.storeTraces.length, beforeCallerCatalogue);
    assert.equal(f.requestContexts.length, beforeCallerContexts);
    // The original retained card is visible to an unbound read. Personal
    // selection omits inactive work unless the caller explicitly narrows it.
    const skipped = value => ({ ...expected(null), selection: {
      action: 'none', basis: 'noEligibleWork', skipped: { inactive: 1 },
      firstSkipped: { id: value.id, reason: 'inactive' },
    } });
    assert.deepEqual((await query(caller)).payload, skipped(task()));
    const week = 7 * 86400000;
    const updated = age => new Date(Date.now() - age).toISOString();
    const recent = task(TASK, { updatedAt: updated(week - 3600000) });
    await withTasks(f, [recent], async () =>
      assert.deepEqual((await query(caller)).payload, { ...expected(recent),
        selection: { action: 'claim', basis: 'queue' } }));
    const inactive = task(TASK, { updatedAt: updated(week), resource: 'selected-resource' });
    await withTasks(f, [inactive], async () => {
      assert.deepEqual((await query(caller)).payload, skipped(inactive));
      assert.deepEqual((await query(caller, { resource: inactive.resource })).payload, {
        ...expected(inactive), selection: { action: 'claim', basis: 'queue' } });
      assert.deepEqual((await query(caller)).payload, skipped(inactive));
    });
    await withTasks(f, [active, expired], async () =>
      assert.deepEqual((await query(caller)).payload, { ...expected(active),
        selection: { action: 'continue', basis: 'assigned' } }));
    assert.equal(gameCalls, 0, 'Caller attribution does not become task-selection authority.');

    const source = await attach(createReadOnlyServer({ projectPath: f.sourceRoot, env: {} }));
    const beforeSourceCatalogue = f.storeTraces.length, beforeSourceContexts = f.requestContexts.length;
    assert.deepEqual((await source.catalogue()).map(tool => tool.name), SOURCE_TOOLS);
    assert.equal(f.storeTraces.length, beforeSourceCatalogue);
    assert.equal(f.requestContexts.length, beforeSourceContexts);
    await withoutProjectReads(f, async () =>
      assertError(await query(source, {}, { acquisitions: 0 }), 'MCP_TOOL_NOT_FOUND'));

    const negotiated = sessions.map(item => ({ era: item.negotiatedEra, version: item.protocolVersion }));
    for (const item of [...sessions].reverse()) await item.close();
    assert.equal(f.storeTraces.length, observations.reduce((sum, item) => sum + item.openAttempts, 0));
    assert.equal(f.storeTraces.filter(item => item.opened).length,
      observations.reduce((sum, item) => sum + item.storeOpens, 0));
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
    t.diagnostic('TASK_NEXT_ADVISORY_MCP_WIRE ' + JSON.stringify({
      negotiated, toolCalls: observations.length, protocolRefusals: protocolRefusals.length,
      requestContexts: f.requestContexts.length,
      storeOpenAttempts: f.storeTraces.length,
      storeOpens: f.storeTraces.filter(item => item.opened).length,
      constructorErrorCodes: f.storeTraces.filter(item => !item.opened).map(item => item.openErrorCode),
      realNextCalls: f.storeTraces.reduce((sum, item) => sum + item.realNextCalls, 0),
      realCloseCalls: f.storeTraces.reduce((sum, item) => sum + item.realCloseCalls, 0),
      preStoreRefusals: observations.filter(item => item.openAttempts === 0).length,
      constructorRefusals: f.storeTraces.filter(item => !item.opened).length,
      injectedFaultProbes: observations.filter(item => item.injectedFault !== null).length,
      selectedGetterReads, errorMetadataReads, dbPathMetadataChecks: io.metadataChecks,
      initCalls: 0, commitCalls: 0, otherStoreMethods: 0, realChildExecutions: 0,
      gameCalls, inspectorCalls: f.inspectorState.calls,
      maxNeutralBytes: Math.max(...observations.map(item => item.neutralBytes)),
      maxFrameBytes: Math.max(...observations.map(item => item.frameBytes)),
      realSqliteSelection: true, historicalRunProducerQualified: false, currentTaskAuthorityClaimed: false,
    }));
  });
}
