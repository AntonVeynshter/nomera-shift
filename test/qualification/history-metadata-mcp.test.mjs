// Focused history metadata qualification through actual SQLite openStore/events.
// Successful pages read complete imported history. Explicit delegate faults alter
// a completed SQLite query only for malformed/unavailable-envelope controls.
// No old test modules are imported; a bounded page is not a scale measurement.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../../src/store.mjs';
import { createSqliteClient } from '../../src/sqlite-client.mjs';
import { importStore } from '../../src/sqlite-import.mjs';
import { encodeSqlString } from '../../src/sqlite-utf8-strings.mjs';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createReadOnlyServer, createCallerBoundServer } from '../../src/mcp-server.mjs';
import { projectHistoryMetadata } from '../../src/history-metadata.mjs';
import { VERSION } from '../../src/version.mjs';

const TOOL = 'shift_history';
const PROJECT = 'history-probe';
const TASK = '  history-\u0416\u{1f600}  ';
const OTHER_TASK = 'other-history-task';
// Keep short receipts live through the real import. One explicit extended year tests timestamp fidelity.
const AT = new Date().toISOString();
const PRIVATE = 'SYNTHETIC_PRIVATE_HISTORY_5774';
const PROJECTION_ACTION = 'history "\u0416\u{1f600}\\" '.repeat(45);
// Import caps each identity at 200 UTF-16 units. Match the original 1,215
// encoded action bytes after double JSON escaping, preserving both RPC edges.
const WIDE_ACTION = '\u0001'.repeat(173) + '"';
const oversizedEvent = () => event({ seq: 2, action: '\u0001'.repeat(200), requestId: '"'.repeat(160) });
const ACTOR = Object.freeze({
  sessionUuid: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', name: 'History metadata fixture caller',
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
  MCP_PROJECT_UNAVAILABLE: 'The selected project profile is unavailable or invalid.',
  MCP_OUTPUT_TOO_LARGE: 'A complete result item cannot fit the MCP output budget.',
  HISTORY_STORE_UNAVAILABLE: 'The selected task authority could not provide the event history.',
  HISTORY_METADATA_INVALID: 'The stored event metadata is invalid or inconsistent.',
};
const CLIENT_INFO = { name: 'history-metadata-consumer', version: '1' };
const SERVER_INFO = { name: 'nomera-shift-mcp', version: VERSION };
assert.equal(Buffer.byteLength(PROJECT + SERVER_INFO.name), 29);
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

function event({ seq, taskId = TASK, action = 'comment', at = AT,
  requestId = '  event-request-' + seq + '  ', beforeRevision = 0,
  afterRevision = beforeRevision + 1, projectId = PROJECT } = {}) {
  return {
    seq, id: '00000000-0000-4000-8000-' + String(seq).padStart(12, '0'),
    projectId, taskId, action, at, beforeRevision, afterRevision,
    actor: { sessionUuid: ACTOR.sessionUuid, name: PRIVATE },
    details: { requestId, stateBefore: beforeRevision === 0 ? null : 'open',
      stateAfter: 'in_progress', assignmentBefore: null, assignmentAfter: PRIVATE,
      text: PRIVATE, evidence: [PRIVATE], privateDetail: { path: PRIVATE } },
    privateTaskBody: { acceptance: PRIVATE, comments: [PRIVATE] },
  };
}
function log() {
  return [
    event({ seq: 2, action: 'create', at: '+010000-01-01T00:00:00.000Z' }),
    event({ seq: 3, taskId: OTHER_TASK, action: 'create' }),
    event({ seq: 5, action: 'claim', beforeRevision: 1 }),
    event({ seq: 9, action: WIDE_ACTION, beforeRevision: 2 }),
    event({ seq: 10, taskId: OTHER_TASK, beforeRevision: 1 }),
    event({ seq: 12, action: 'renew', beforeRevision: 3 }),
    event({ seq: 20, beforeRevision: 4 }),
    event({ seq: 27, action: 'finish', beforeRevision: 5 }),
  ];
}
function row(value) {
  return { seq: value.seq, taskId: value.taskId, action: value.action, at: value.at,
    requestId: value.details.requestId, beforeRevision: value.beforeRevision,
    afterRevision: value.afterRevision };
}
function expectedPage({ taskId = null, afterSeq = 0, items = [], hasMore = false } = {}) {
  return { ok: true, schema: 'shift.history-metadata.v1', projectId: PROJECT,
    taskId, afterSeq, items, nextSeq: items.at(-1)?.seq ?? afterSeq, hasMore };
}
function inputFor(args) {
  return {
    taskId: Object.hasOwn(args, 'taskId') ? args.taskId : null,
    afterSeq: Object.hasOwn(args, 'afterSeq') ? args.afterSeq : 0,
    limit: Object.hasOwn(args, 'limit') ? args.limit : 20,
  };
}

// Produce every original request through Store before the supported import.
// The selected retained event action is intentionally independent of request
// operation, as allowed by the history projection. Canonical receipts remain
// byte-identical; no claim/renew/finish behavior is asserted by these labels.
function sqliteHistory(dbPath, selected) {
  const seedPath = dbPath + '.seed.sqlite';
  const bySequence = new Map(selected.map(value => [value.seq, value]));
  const revisions = new Map();
  let now = Date.parse(AT);
  const store = openStore({ dbPath: seedPath, projectId: PROJECT, initialize: true,
    now: () => now });
  try {
    const maximum = selected.at(-1)?.seq ?? 0;
    for (let seq = 1; seq <= maximum; seq++) {
      const wanted = bySequence.get(seq);
      const next = new Map();
      for (const value of selected)
        if (value.seq > seq && !next.has(value.taskId)) next.set(value.taskId, value);
      const prelude = [...next.values()].find(value =>
        (revisions.get(value.taskId) ?? 0) < value.beforeRevision);
      const taskId = wanted?.taskId ?? prelude?.taskId ?? 'history-gap-fill';
      const previous = revisions.get(taskId);
      if (wanted) assert.equal(previous ?? 0, wanted.beforeRevision);
      now = Date.parse(wanted?.at ?? AT);
      const ctx = { actor: { ...ACTOR, name: PRIVATE },
        requestId: wanted?.details.requestId ?? 'history-fill-' + seq,
        ...(previous ? { expectedRevision: previous } : {}) };
      const result = previous
        ? store.commentTask(taskId, { text: PRIVATE }, ctx)
        : store.createTask({ id: taskId, title: PRIVATE, acceptance: PRIVATE }, ctx);
      assert.equal(result.eventSeq, seq);
      assert.equal(result.target.id, taskId);
      assert.equal(result.revision, (previous ?? 0) + 1);
      revisions.set(taskId, result.revision);
    }
  } finally { store.close(); }
  const source = createSqliteClient({ dbPath: seedPath, projectId: PROJECT, readOnly: true });
  let data;
  try { data = source.call('export'); } finally { source.close(); }
  const receipts = JSON.stringify(data.receipts);
  for (const value of data.events) {
    const wanted = bySequence.get(value.seq);
    if (wanted) {
      value.action = wanted.action;
      assert.deepEqual(row(value), row(wanted));
    }
    value.details.text = PRIVATE;
    value.details.evidence = [PRIVATE];
    value.details.privateDetail = { path: PRIVATE };
    value.privateTaskBody = { acceptance: PRIVATE, comments: [PRIVATE] };
  }
  assert.equal(JSON.stringify(data.receipts), receipts);
  assert.equal(data.events.length, data.ledger.seq, 'Import a complete sequence, including unrelated gap rows.');
  assert.equal(importStore({ dbPath, projectId: PROJECT, data }).imported, true);
  // Verify the imported authority through the history reader's read-only lifecycle.
  // Close this initial read before capturing the exact filesystem baseline.
  const target = createSqliteClient({ dbPath, projectId: PROJECT, readOnly: true });
  try {
    const actual = target.call('export');
    assert.deepEqual(actual.events, data.events);
    assert.equal(JSON.stringify(actual.receipts), receipts, 'Keep the actual original canonical requests and receipts.');
  } finally { target.close(); }
  return { dbPath, seedPath, file: path.basename(dbPath), events: data.events };
}

function fixture(t) {
  const selected = process.env.NOMERA_SHIFT_TEST_ROOT;
  assert.ok(typeof selected === 'string' && path.isAbsolute(selected),
    'The operator must provide an owned absolute NOMERA_SHIFT_TEST_ROOT.');
  const parent = fs.realpathSync.native(selected);
  assert.equal(normalized(parent), normalized(fs.realpathSync.native(os.tmpdir())),
    'TMPDIR/TEMP/TMP and NOMERA_SHIFT_TEST_ROOT must select the same owned parent.');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'history-metadata-')));
  const cleanups = [], inspectorKey = 'history-metadata-inspector:' + root;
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
    if (errors.length) throw new AggregateError(errors, 'Owned history metadata cleanup failed.');
  });
  assert.equal(fs.realpathSync.native(path.dirname(root)), parent,
    'The new fixture must be an owned direct child of the canonical temporary parent.');
  const projectRoot = path.join(root, 'ordinary'), sourceRoot = path.join(root, 'source-only');
  fs.mkdirSync(path.join(projectRoot, '.nomera-shift'), { recursive: true });
  fs.mkdirSync(path.join(sourceRoot, '.nomera-shift'), { recursive: true });
  const datasets = new Map();
  const add = (name, selectedRows) => {
    const value = sqliteHistory(path.join(projectRoot, '.nomera-shift', name + '.sqlite'), selectedRows);
    datasets.set(JSON.stringify(selectedRows), value);
    return value;
  };
  const ordinary = add('history', log());
  const unicodeId = '\u{1f600}'.repeat(100);
  add('unicode', [event({ seq: 41, taskId: unicodeId, requestId: unicodeId,
    action: 'x'.repeat(200), beforeRevision: 8 })]);
  add('oversized', [oversizedEvent()]);
  add('one-wide-row', [event({ seq: 2, action: WIDE_ACTION })]);
  add('empty', []);
  const inspector = path.join(projectRoot, 'inspector.mjs');
  fs.writeFileSync(inspector, 'const state = globalThis[Symbol.for(' + JSON.stringify(inspectorKey) + ')];\n' +
    'if (state) state.calls++;\nthrow new Error("History must not import an inspector.");\n', { flag: 'wx' });
  const profile = { schemaVersion: 1, projectId: PROJECT,
    storage: { adapter: 'sqlite', file: ordinary.file },
    artifactRoots: ['missing-artifacts'], runner: { module: 'inspector.mjs' } };
  const profileFile = path.join(projectRoot, '.nomera-shift', 'profile.json');
  const profileBytes = Buffer.from(JSON.stringify(profile) + '\n');
  fs.writeFileSync(profileFile, profileBytes, { flag: 'wx' });
  fs.writeFileSync(path.join(sourceRoot, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, kind: 'source-only', projectId: 'history-metadata-source-only',
  }) + '\n', { flag: 'wx' });
  return { root, projectRoot, sourceRoot, dbPath: ordinary.dbPath, datasets,
    databasePaths: [...datasets.values()].flatMap(value => [value.dbPath, value.seedPath]),
    inspector, inspectorState, profile, profileFile, profileBytes, cleanups,
    detailsPath: path.join(projectRoot, '.nomera-shift', 'details'),
    missingArtifacts: path.join(projectRoot, 'missing-artifacts'),
    events: ordinary.events, rawEvents: undefined, expectedInput: null,
    delegateError: null, delegateIoFailure: false };
}

// Each admitted call delegates one actual SQLite events query, then closes the
// same connection. Only explicitly labelled fault probes replace its rows or
// throw after that real query. Success never substitutes the query result.
function installEventsTransport(f) {
  const names = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const originals = new Map(names.map(name => [name, childProcess[name]]));
  const requests = [], forbidden = [], connections = new Set(), closes = [], faults = [];
  const prepare = DatabaseSync.prototype.prepare, exec = DatabaseSync.prototype.exec;
  const close = DatabaseSync.prototype.close;
  let restored = false;
  const deny = label => { forbidden.push(label); throw new Error('Only existing read-only history work is allowed.'); };
  const checkSQL = sql => {
    if (/^\s*PRAGMA\b/i.test(sql) &&
        !/^\s*PRAGMA\s+(?:busy_timeout\s*=\s*\d+|foreign_keys\s*=\s*ON|synchronous\s*=\s*FULL|journal_mode|auto_vacuum)\s*;?\s*$/i.test(sql))
      deny('Persistent or unsupported PRAGMA: ' + sql);
    if (/\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b|\bBEGIN\s+IMMEDIATE\b/i.test(sql))
      deny('SQL mutation: ' + sql);
    if (/\bFROM\s+(?:tasks|resources|receipts|task_comments|task_run_history)\b/i.test(sql))
      deny('Unrelated authority read: ' + sql);
  };
  for (const name of names) childProcess[name] = () => deny(name);
  DatabaseSync.prototype.exec = function (sql, ...args) {
    connections.add(this);
    checkSQL(sql);
    return exec.call(this, sql, ...args);
  };
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    connections.add(this);
    checkSQL(sql);
    const statement = prepare.call(this, sql, ...args);
    if (!/\bFROM events\b/.test(sql)) return statement;
    assert.ok(f.expectedInput, 'History SQL is allowed only inside an admitted tool call.');
    const filtered = sql === 'SELECT json FROM events WHERE task_id=? AND seq>? ORDER BY seq LIMIT ?';
    assert.ok(filtered || sql === 'SELECT json FROM events WHERE seq>? ORDER BY seq LIMIT ?');
    return { all(...parameters) {
      const input = { afterSeq: f.expectedInput.afterSeq, taskId: f.expectedInput.taskId,
        limit: f.expectedInput.limit + 1 };
      assert.equal(filtered, input.taskId !== null);
      assert.deepEqual(parameters, filtered
        ? [encodeSqlString(input.taskId), input.afterSeq, input.limit]
        : [input.afterSeq, input.limit]);
      const rows = statement.all(...parameters);
      requests.push({ op: 'events', input: structuredClone(input), actualRows: rows.length });
      if (f.delegateError) {
        faults.push('declared-error-after-real-query');
        throw Object.assign(new Error(f.delegateError.message), structuredClone(f.delegateError));
      }
      if (f.delegateIoFailure) {
        faults.push('declared-io-error-after-real-query');
        throw Object.assign(new Error(PRIVATE), { code: 'ERR_SQLITE_ERROR', errcode: 10 });
      }
      if (f.rawEvents !== undefined) {
        faults.push('declared-malformed-envelope-after-real-query');
        return f.rawEvents.map(value => ({ json: JSON.stringify(value) }));
      }
      return rows;
    } };
  };
  DatabaseSync.prototype.close = function (...args) {
    const value = close.call(this, ...args);
    closes.push(this);
    return value;
  };
  syncBuiltinESMExports();
  return { requests, forbidden, connections, closes, faults, restore() {
    if (restored) return;
    restored = true;
    DatabaseSync.prototype.prepare = prepare;
    DatabaseSync.prototype.exec = exec;
    DatabaseSync.prototype.close = close;
    for (const [name, original] of originals) childProcess[name] = original;
    syncBuiltinESMExports();
  } };
}
async function withEvents(f, value, operation) {
  const selected = f.datasets.get(JSON.stringify(value));
  assert.ok(selected, 'Every successful dataset was imported completely before the observation guard.');
  const previous = { events: f.events, dbPath: f.dbPath };
  f.events = selected.events;
  f.dbPath = selected.dbPath;
  try {
    return await withProfile(f, { ...f.profile,
      storage: { adapter: 'sqlite', file: selected.file } }, operation);
  } finally { f.events = previous.events; f.dbPath = previous.dbPath; }
}
async function withRawEvents(f, value, operation) {
  const previous = f.rawEvents;
  f.rawEvents = value;
  try { return await operation(); }
  finally { f.rawEvents = previous; }
}

function guardFiles(f) {
  const names = ['lstatSync', 'statSync', 'openSync', 'readFileSync', 'readdirSync',
    'writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'rmSync'];
  const originals = new Map(names.map(name => [name, fs[name]]));
  const databases = new Set(f.databasePaths.map(normalized));
  const missingDatabase = normalized(path.join(f.projectRoot, '.nomera-shift', 'missing-authority.sqlite'));
  const denied = [...f.databasePaths.flatMap(file => [file, file + '-wal', file + '-shm', file + '-journal']),
    f.detailsPath, f.inspector, f.missingArtifacts].map(normalized);
  const forbidden = [];
  let metadataChecks = 0, restored = false;
  for (const [name, original] of originals) fs[name] = function (file, ...args) {
    const resolved = normalized(file);
    if (['lstatSync', 'statSync'].includes(name) && (databases.has(resolved) || resolved === missingDatabase)) {
      metadataChecks++;
      const stat = original.call(fs, file, ...args);
      assert.equal(stat.isFile(), true);
      return stat;
    }
    const destinations = name === 'renameSync' ? [resolved, normalized(args[0])] : [resolved];
    if (destinations.some(value => value && (denied.some(target =>
      value === target || value.startsWith(target + path.sep))))) {
      forbidden.push(name);
      throw new Error('No direct authority-file content, detail, artifact or inspector access.');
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
      reads.push(name); throw new Error('Closed or hidden history arguments reached project I/O.');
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
      timer = setTimeout(() => reject(new Error('History metadata fixture operation timed out.')), 15000);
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
    const callWithId = async (name, args, id, protocolErrorCode = null) => {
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
        if (protocolErrorCode !== null) {
          assert.equal(frame.result, undefined);
          assert.equal(frame.error?.code, protocolErrorCode);
          assert.equal(frame.error?.message, 'The JSON-RPC request ID exceeds 512 encoded bytes.');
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
  assert.equal(Object.hasOwn(observation.payload, 'committed'), false);
}
function assertError(observation, code) {
  assert.equal(typeof FIXED[code], 'string');
  assert.equal(observation.frame.result.isError, true);
  assert.deepEqual(observation.payload, { ok: false, error: { code, message: FIXED[code] } });
}
const encodedIdBytes = id => Buffer.byteLength(JSON.stringify(id));
function historyId(era, label, count) {
  return 'history-frame-' + era + '-' + label + ':' + '"\\\u{1f600}'.repeat(count);
}
function escapedIds(value, era, label) {
  const success = textResult(value), refusal = textResult({ ok: false, error: {
    code: 'MCP_OUTPUT_TOO_LARGE', message: FIXED.MCP_OUTPUT_TOO_LARGE,
  } }, true);
  let fitting, refusing;
  for (let count = 1; count <= 512; count++) {
    const id = historyId(era, label, count);
    if (bytes(modernFrame(success, id)) <= 2048) fitting = id;
    else if (bytes(modernFrame(refusal, id)) <= 2048) { refusing = id; break; }
  }
  assert.ok(fitting && refusing, 'Find finite whole-result success/refusal IDs.');
  assert.ok(bytes(success) <= 1792);
  assert.ok(bytes(modernFrame(success, fitting)) <= 2048);
  assert.ok(bytes(modernFrame(success, refusing)) > 2048);
  assert.ok(bytes(modernFrame(refusal, refusing)) <= 2048);
  // Independently compute the exact ID capacity including the negotiated
  // server name, version and newline. Escaped probes advance eight bytes.
  const base = historyId(era, label, 0);
  const step = encodedIdBytes(historyId(era, label, 1)) - encodedIdBytes(base);
  assert.equal(step, 8);
  const remaining = 2048 - bytes(modernFrame(success, base));
  const size = encodedIdBytes(base) + Math.floor(remaining / step) * step;
  assert.equal(encodedIdBytes(fitting), size);
  assert.equal(encodedIdBytes(refusing), size + step);
  const exact = fitting + 'x'.repeat(remaining % step);
  assert.equal(bytes(modernFrame(success, exact)), 2048);
  assert.equal(bytes(modernFrame(success, exact + 'x')), 2049);
  return { fitting, refusing, exact };
}
function assertPrefix(observation, rawEvents, options) {
  const filtered = rawEvents.filter(item => item.seq > options.afterSeq &&
    (options.taskId === null || item.taskId === options.taskId));
  const acquired = filtered.slice(0, options.limit);
  const value = observation.payload;
  assert.ok(Array.isArray(value.items));
  assert.ok(value.items.length <= acquired.length);
  if (acquired.length) assert.ok(value.items.length > 0, 'Never invent empty progress for an oversized row.');
  const rows = acquired.slice(0, value.items.length).map(row);
  const nativeHasMore = filtered.length > options.limit;
  const omitted = acquired.length - rows.length;
  assertSuccess(observation, expectedPage({
    taskId: options.taskId, afterSeq: options.afterSeq, items: rows,
    hasMore: nativeHasMore || omitted > 0,
  }));
  return { acquired: acquired.length, returned: rows.length, nativeHasMore, omitted,
    afterSeq: options.afterSeq, nextSeq: value.nextSeq, hasMore: value.hasMore };
}

// Separate pure checks for properties no JSON-wire fixture can preserve.
// The store's prior JSON-copy of full events is not claimed to ignore getters.
function pureProjectionChecks() {
  const context = { projectId: PROJECT, taskId: null, afterSeq: 0, limit: 2 };
  const first = event({ seq: 2 }), expected = expectedPage({ items: [row(first)] });
  const page = { items: [first], nextSeq: 2, hasMore: false }, reads = [];
  for (const [record, key] of [
    [page, 'privatePage'], [first, 'actor'], [first, 'id'], [first, 'privateTaskBody'],
    [first.details, 'text'], [first.details, 'evidence'], [first.details, 'privateDetail'],
  ]) Object.defineProperty(record, key, {
    configurable: true, enumerable: true,
    get() { reads.push(key); throw new Error(PRIVATE); },
  });
  assert.deepEqual(projectHistoryMetadata(page, context), expected);
  assert.deepEqual(reads, []);
  // The projection itself must still preserve long actions, independently
  // of the current import contract. Keep the original over-budget probe too.
  for (const action of [PROJECTION_ACTION, 'x'.repeat(201), '"\\\u{1f600}'.repeat(1000)]) {
    assert.ok(action.length > 200);
    const wide = event({ seq: 2, action });
    assert.deepEqual(projectHistoryMetadata({ items: [wide], nextSeq: 2, hasMore: false }, context),
      expectedPage({ items: [row(wide)] }));
  }
  const normal = () => ({ items: [event({ seq: 2 })], nextSeq: 2, hasMore: false });
  const invalid = [];
  const add = change => { const value = normal(); change(value); invalid.push(value); };
  add(value => { value.nextSeq = 99; });
  add(value => { value.hasMore = true; }); // One acquired item cannot have more at limit2.
  invalid.push({ items: [], nextSeq: 0, hasMore: true });
  add(value => { value.items = [event({ seq: 2 }), event({ seq: 5 }), event({ seq: 9 })]; value.nextSeq = 9; });
  add(value => { value.items = new Array(1); }); // A missing own index is not a row.
  add(value => {
    Object.defineProperty(value.items, '0', {
      get() { reads.push('array-index'); throw new Error(PRIVATE); },
    });
  });
  add(value => {
    Object.defineProperty(value, 'hasMore', {
      get() { reads.push('hasMore'); throw new Error(PRIVATE); },
    });
  });
  add(value => { value.items[0].afterRevision = 2; });
  add(value => { value.items[0].beforeRevision = -1; });
  add(value => { value.items[0].at = '2000-01-02T03:04:05Z'; });
  for (const value of invalid) assert.throws(
    () => projectHistoryMetadata(value, context),
    error => error instanceof Error && error.message === FIXED.HISTORY_METADATA_INVALID,
  );
  assert.deepEqual(reads, []);
  return { successes: 4, refusals: invalid.length, ignoredAccessorReads: reads.length };
}

for (const era of ['legacy', 'modern']) {
  test('MCP history metadata: ' + era, { timeout: 45000, concurrency: false }, async t => {
    const pure = era === 'legacy' ? pureProjectionChecks() : null;
    const f = fixture(t), beforeTree = tree(f.root), beforeEvents = structuredClone(f.events);
    const transport = installEventsTransport(f);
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
    const query = async (selected, args, acquisitions = 1, id, protocolErrorCode = null) => {
      const before = transport.requests.length;
      const openedBefore = transport.connections.size, closedBefore = transport.closes.length;
      const logicalBefore = structuredClone({ events: f.events, rawEvents: f.rawEvents });
      const oldInput = f.expectedInput;
      f.expectedInput = inputFor(args);
      try {
        const result = id === undefined ? await selected.call(TOOL, args)
          : await selected.callWithId(TOOL, args, id, protocolErrorCode);
        const acquired = transport.requests.length - before;
        assert.equal(acquired, acquisitions, 'Exactly one actual SQLite events query per admitted read; no retry.');
        assert.equal(transport.connections.size - openedBefore, acquisitions, 'One real connection per acquired page.');
        assert.equal(transport.closes.length - closedBefore, acquisitions, 'Close that one owned connection, including faults.');
        assert.deepEqual({ events: f.events, rawEvents: f.rawEvents }, logicalBefore);
        assert.deepEqual(transport.forbidden, []);
        assert.equal(f.inspectorState.calls, 0);
        observations.push({ acquisitions: acquired, input: { ...f.expectedInput },
          neutralBytes: result.neutralBytes, frameBytes: result.frameBytes });
        return result;
      } finally { f.expectedInput = oldInput; }
    };
    const tools = await session.catalogue();
    assert.deepEqual(tools.map(tool => tool.name), ORDINARY_TOOLS);
    const descriptor = tools.find(tool => tool.name === TOOL);
    assert.equal(descriptor.inputSchema.type, 'object');
    assert.equal(descriptor.inputSchema.additionalProperties, false);
    assert.deepEqual(Object.keys(descriptor.inputSchema.properties), ['taskId', 'afterSeq', 'limit']);
    assert.deepEqual(descriptor.inputSchema.properties.taskId, { type: 'string', minLength: 1, maxLength: 200 });
    assert.equal(descriptor.inputSchema.properties.afterSeq.type, 'integer');
    assert.equal(descriptor.inputSchema.properties.afterSeq.minimum, 0);
    assert.equal(descriptor.inputSchema.properties.afterSeq.default, 0);
    assert.deepEqual(descriptor.inputSchema.properties.limit,
      { type: 'integer', minimum: 1, maximum: 1000, default: 20 });
    assert.equal(descriptor.annotations.readOnlyHint, true);
    assert.equal(transport.requests.length, 0);

    const defaultPage = await query(session, {});
    const defaultObservation = assertPrefix(defaultPage, f.events, inputFor({}));
    assert.ok(defaultObservation.omitted > 0, 'The default response must exercise byte prefix fitting.');
    assert.equal(transport.requests[0].input.limit, 21);

    const filtered = f.events.filter(item => item.taskId === TASK);
    assert.ok(WIDE_ACTION.length <= 200);
    assert.equal(bytes(JSON.stringify(WIDE_ACTION)), bytes(JSON.stringify(PROJECTION_ACTION)));
    assert.ok(bytes(textResult(expectedPage({ taskId: TASK,
      items: filtered.slice(0, 3).map(row), hasMore: true }))) > 1792,
    'A later wide whole row forces a shorter initial prefix.');
    assert.ok(bytes(textResult(expectedPage({ taskId: TASK, afterSeq: 5,
      items: [row(filtered[2])], hasMore: true }))) <= 1792,
    'The same wide row remains individually readable.');
    const recovered = [], pages = [];
    let cursor = 0, ended = false;
    for (let count = 0; count < filtered.length + 1; count++) {
      const args = { taskId: TASK, afterSeq: cursor, limit: 4 };
      const result = await query(session, args);
      const page = assertPrefix(result, f.events, inputFor(args));
      pages.push(page);
      recovered.push(...result.payload.items);
      assert.ok(page.nextSeq > cursor);
      if (!page.hasMore) { ended = true; break; }
      cursor = page.nextSeq;
    }
    assert.equal(ended, true);
    assert.deepEqual(recovered, filtered.map(row), 'Actual continuation queries must not skip or duplicate events.');
    assert.ok(pages.some(page => page.nativeHasMore), 'Exercise the store overfetch sentinel.');
    assert.ok(pages.some(page => !page.nativeHasMore && page.omitted > 0),
      'A budget-trimmed final acquired page must still advertise continuation.');
    assert.ok(new Set(pages.map(page => page.afterSeq)).size > 1);
    assert.ok(recovered.some(item => item.action === WIDE_ACTION));
    assert.equal(recovered[0].at, '+010000-01-01T00:00:00.000Z');
    assert.equal(recovered[0].beforeRevision, 0);
    assert.equal(recovered[0].afterRevision, 1);

    const emptyFilter = { taskId: 'absent-history-task', afterSeq: 37, limit: 1 };
    assertSuccess(await query(session, emptyFilter),
      expectedPage({ taskId: emptyFilter.taskId, afterSeq: 37 }));
    const unicodeId = '\u{1f600}'.repeat(100);
    assert.equal(unicodeId.length, 200);
    const unicode = event({ seq: 41, taskId: unicodeId, requestId: unicodeId, action: 'x'.repeat(200),
      beforeRevision: 8 });
    await withEvents(f, [unicode], async () => {
      // The complete imported history retains the preceding revisions and gap rows.
      const args = { taskId: unicodeId, afterSeq: 40, limit: 1000 };
      assertSuccess(await query(session, args), expectedPage({ taskId: unicodeId,
        afterSeq: 40, items: [row(unicode)] }));
      assert.equal(transport.requests.at(-1).input.limit, 1001);
    });

    const firstWide = event({ seq: 2, action: WIDE_ACTION });
    const validLater = event({ seq: 5, action: WIDE_ACTION, beforeRevision: 1 });
    assert.ok(bytes(textResult(expectedPage({ items: [row(firstWide), row(validLater)] }))) > 1792);
    const badLater = structuredClone(validLater);
    badLater.projectId = PROJECT + '-wrong';
    await withRawEvents(f, [firstWide, badLater], async () =>
      assertError(await query(session, { limit: 2 }), 'HISTORY_METADATA_INVALID'));
    await withRawEvents(f, [event({ seq: 9 }), event({ seq: 5 })], async () =>
      assertError(await query(session, { limit: 2 }), 'HISTORY_METADATA_INVALID'));
    await withRawEvents(f, [event({ seq: 2, taskId: OTHER_TASK })], async () =>
      assertError(await query(session, { taskId: TASK, limit: 2 }), 'HISTORY_METADATA_INVALID'));

    // The hidden limit+1 row is not returned by store.events. Its sequence is
    // checked there; this does not qualify its unexposed other metadata.
    await withRawEvents(f, [event({ seq: 2 }), { seq: 0, privateHidden: PRIVATE }], async () =>
      assertError(await query(session, { limit: 1 }), 'HISTORY_STORE_UNAVAILABLE'));
    try {
      f.delegateError = { code: 'SOURCE_READ_CREDENTIAL_CONTENT', message: PRIVATE,
        details: { path: f.dbPath, private: PRIVATE } };
      assertError(await query(session, {}), 'HISTORY_STORE_UNAVAILABLE');
    } finally { f.delegateError = null; }
    try {
      f.delegateIoFailure = true;
      assertError(await query(session, {}), 'HISTORY_STORE_UNAVAILABLE');
    } finally { f.delegateIoFailure = false; }

    // All vectors are real JSON argument records, not undefined/NaN/Infinity or
    // SDK-level non-record protocol errors.
    const invalid = [{ taskId: null }, { taskId: 7 }, { taskId: ' \t\n' },
      { taskId: 'x'.repeat(201) }, { taskId: '\u{1f600}'.repeat(101) },
      { afterSeq: -1 }, { afterSeq: 1.5 }, { afterSeq: Number.MAX_SAFE_INTEGER + 1 },
      { afterSeq: null }, { limit: 0 }, { limit: 1001 }, { limit: null },
      { project: PRIVATE }, { actor: PRIVATE }];
    await withoutProjectReads(f, async () => {
      for (let index = 0; index < invalid.length; index++)
        assertError(await query(session, invalid[index], 0, 'invalid-history-' + era + '-' + index), 'MCP_INPUT_INVALID');
    });

    const oversized = oversizedEvent();
    assert.ok(bytes(textResult(expectedPage({ items: [row(oversized)] }))) > 1792);
    await withEvents(f, [oversized], async () =>
      assertError(await query(session, { afterSeq: 1 }), 'MCP_OUTPUT_TOO_LARGE'));
    await withEvents(f, [firstWide], async () => {
      // Sequence 1 is unrelated. Keep both historical IDs and exercise
      // the actual fitting and first refusing sizes with the current identity.
      const value = expectedPage({ afterSeq: 1, items: [row(firstWide)] });
      const ids = escapedIds(value, era, 'row');
      const original = escapedIds(expectedPage({ items: [row(firstWide)] }), era, 'row');
      assert.deepEqual(ids, original);
      for (const [count, size] of [[33, 291], [34, 299]]) {
        const id = historyId(era, 'row', count);
        assert.equal(encodedIdBytes(id), size);
        const observed = await query(session, { afterSeq: 1 }, 1, id);
        if (bytes(modernFrame(textResult(value), id)) <= 2048) assertSuccess(observed, value);
        else assertError(observed, 'MCP_OUTPUT_TOO_LARGE');
      }
      assert.ok(encodedIdBytes(ids.refusing) <= 512);
      assertSuccess(await query(session, { afterSeq: 1 }, 1, ids.exact), value);
      assertError(await query(session, { afterSeq: 1 }, 1, ids.exact + 'x'), 'MCP_OUTPUT_TOO_LARGE');
      t.diagnostic('History encoded ID bytes (escaped fit, refusal, exact): ' +
        [ids.fitting, ids.refusing, ids.exact].map(encodedIdBytes).join(', '));
      assertSuccess(await query(session, { afterSeq: 1 }, 1, ids.fitting), value);
      assertError(await query(session, { afterSeq: 1 }, 1, ids.refusing), 'MCP_OUTPUT_TOO_LARGE');
    });
    await withEvents(f, [], async () => {
      const value = expectedPage({ afterSeq: 37 }), ids = escapedIds(value, era, 'empty');
      // Both historical pairs and today's empty-page pair exceed the ID cap.
      const historical = [206, 207, 208].map(count => historyId(era, 'empty', count));
      assert.deepEqual(historical.map(encodedIdBytes), [1677, 1685, 1693]);
      for (const id of new Set([...historical, ids.fitting, ids.refusing])) {
        assert.ok(encodedIdBytes(id) > 512);
        await withoutProjectReads(f, async () =>
          assert.equal((await query(session, { afterSeq: 37 }, 0, id, -32600)).protocolError, true));
      }
      let id = 'history-legal-' + era + ':"\\\u{1f600}';
      while (Buffer.byteLength(JSON.stringify(id)) < 512) id += 'x';
      assert.equal(Buffer.byteLength(JSON.stringify(id)), 512);
      assertSuccess(await query(session, { afterSeq: 37 }, 1, id), value);
      await withoutProjectReads(f, async () =>
        assert.equal((await query(session, { afterSeq: 37 }, 0, id + 'x', -32600)).protocolError, true));
    });

    // The old bad-helper declaration is retained as an unsupported legacy
    // backend refusal, not a claim that current SQLite checks helper digests.
    await withProfile(f, { ...f.profile, storage: { adapter: 'beads', directory: 'beads',
      helperPath: path.join(f.root, 'synthetic-helper.exe'), helperSha256: '0'.repeat(64) } }, async () =>
      assertError(await query(session, {}, 0), 'MCP_PROJECT_UNAVAILABLE'));
    const missingDatabase = path.join(f.projectRoot, '.nomera-shift', 'missing-authority.sqlite');
    await withProfile(f, { ...f.profile, storage: { adapter: 'sqlite', file: 'missing-authority.sqlite' } }, async () =>
      assertError(await query(session, {}, 0), 'HISTORY_STORE_UNAVAILABLE'));
    assert.equal(fs.existsSync(missingDatabase), false, 'An ordinary read must not initialize missing storage.');
    assertPrefix(await query(session, {}), f.events, inputFor({}));
    await withProfile(f, { ...f.profile, projectId: PROJECT + '-changed' }, async () =>
      assertError(await query(session, {}, 0), 'MCP_PROJECT_CHANGED'));
    await withProfile(f, { schemaVersion: 1, kind: 'source-only', projectId: PROJECT }, async () =>
      assertError(await query(session, {}, 0), 'MCP_PROJECT_CHANGED'));

    let gameCalls = 0;
    const noGame = () => { gameCalls++; throw new Error('Historical metadata must not enter Game.'); };
    const caller = await attach(createCallerBoundServer({ projectPath: f.projectRoot, env: {},
      actor: ACTOR, gameCommand: noGame, gameDetailWriter: noGame, gameDetailReader: noGame }));
    const beforeCallerCatalogue = transport.requests.length;
    assert.deepEqual((await caller.catalogue()).map(tool => tool.name),
      CALLER_TOOLS);
    assert.equal(transport.requests.length, beforeCallerCatalogue);
    assertPrefix(await query(caller, { limit: 1 }), f.events, inputFor({ limit: 1 }));
    assert.equal(gameCalls, 0);

    const source = await attach(createReadOnlyServer({ projectPath: f.sourceRoot, env: {} }));
    const beforeSourceCatalogue = transport.requests.length;
    assert.deepEqual((await source.catalogue()).map(tool => tool.name), SOURCE_TOOLS);
    assert.equal(transport.requests.length, beforeSourceCatalogue);
    await withoutProjectReads(f, async () =>
      assertError(await query(source, {}, 0), 'MCP_TOOL_NOT_FOUND'));

    const negotiated = sessions.map(item => ({ era: item.negotiatedEra, version: item.protocolVersion }));
    for (const item of [...sessions].reverse()) await item.close();
    assert.equal(transport.requests.length, observations.reduce((sum, item) => sum + item.acquisitions, 0));
    assert.ok(transport.requests.every(request => request.op === 'events'));
    assert.deepEqual(transport.forbidden, []);
    assert.deepEqual(io.forbidden, []);
    assert.ok(io.metadataChecks > 0);
    assert.equal(gameCalls, 0);
    assert.equal(f.inspectorState.calls, 0);
    io.restore();
    transport.restore();
    assert.deepEqual(f.events, beforeEvents);
    assert.equal(f.rawEvents, undefined);
    assert.equal(f.expectedInput, null);
    assert.equal(f.delegateError, null);
    assert.equal(f.delegateIoFailure, false);
    assert.equal(transport.connections.size, transport.requests.length);
    assert.equal(transport.closes.length, transport.requests.length);
    assert.equal(new Set(transport.closes).size, transport.requests.length);
    assert.equal(transport.faults.length, 6, 'Four malformed row probes and two labelled read failures.');
    assert.deepEqual(tree(f.root), beforeTree);
    t.diagnostic('HISTORY_METADATA_MCP_WIRE ' + JSON.stringify({
      negotiated, toolCalls: observations.length, eventsCalls: transport.requests.length,
      preAcquisitionRefusals: observations.filter(item => item.acquisitions === 0).length,
      continuationPages: pages, recoveredSequences: recovered.map(item => item.seq),
      dbPathMetadataChecks: io.metadataChecks, sqliteConnections: transport.connections.size,
      sqliteCloses: transport.closes.length, labelledDelegateFaults: transport.faults,
      initCalls: 0, snapshotCalls: 0, commitCalls: 0, getRequestCalls: 0,
      realChildExecutions: 0, gameCalls, inspectorCalls: f.inspectorState.calls,
      maxNeutralBytes: Math.max(...observations.map(item => item.neutralBytes)),
      maxFrameBytes: Math.max(...observations.map(item => item.frameBytes)),
      backendScanQualified: false, pureProjection: pure,
    }));
  });
}
