import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { prepareTaskRecord } from '../src/sqlite-task-records.mjs';
import { encodeSqlString, decodeSqlString } from '../src/sqlite-utf8-strings.mjs';
import { syncBuiltinESMExports } from 'node:module';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createReadOnlyServer } from '../src/mcp-server.mjs';
import { VERSION } from '../src/version.mjs';
import { snapshotSqliteTree as tree, assertSqliteReadOnlyTree, snapshotSqliteAuthority,
  withSqliteReadOnlySQL } from './support/sqlite-readonly.mjs';

const TOOL = 'shift_roles_next';
const PROJECT = 'role-next-context-mcp-fixture';
const PRIVATE = 'SYNTHETIC_PRIVATE_ROLE_CONTEXT_5774';
const NOW = '2030-01-02T03:04:05.000Z';
const ACTOR = { sessionUuid: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', name: 'Fixture holder' };
const APPLICATION_BYTES = 1792;
const FIXED = {
  MCP_INPUT_INVALID: 'The tool arguments do not match its closed input schema.',
  MCP_TOOL_NOT_FOUND: 'This MCP server does not provide the requested tool.',
  MCP_OUTPUT_TOO_LARGE: 'A complete result item cannot fit the MCP output budget.',
};
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const rpcIdBytes = id => Buffer.byteLength(JSON.stringify(id), 'utf8');
const textResult = (value, isError = false) => ({
  content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError ? { isError: true } : {}),
});
const modernFrame = (result, id) => ({
  jsonrpc: '2.0', id, result: { ...result, resultType: 'complete',
    _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'nomera-shift-mcp', version: VERSION } } },
});
const role = (changes = {}) => ({ id: 'ctx', title: 'Context', criticality: 'high',
  scope: 'project', capacity: 1, instructions: 'Continue the scoped fixture work.', ...changes });
const assignment = (changes = {}) => ({ id: 'assignment-context', generation: 1,
  holder: { ...ACTOR }, expiresAt: '2099-01-01T00:00:00.000Z', ...changes });
const task = (changes = {}) => ({ id: 'task-context', projectId: PROJECT, revision: 7,
  assignmentGeneration: 1,
  title: 'Fixture task', state: 'in_progress', role: 'ctx', resource: null, priority: 1,
  createdAt: '2026-01-01T00:00:00.000Z', dependencies: [], blocker: null,
  assignment: assignment(), run: { runId: 'run-context', state: 'running' },
  acceptance: { criterion: { private: PRIVATE } }, comments: [{ body: PRIVATE }], ...changes });

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-role-next-context-mcp-')));
  const cleanups = [];
  t.after(async () => {
    const errors = [];
    for (const close of cleanups.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    try { fs.rmSync(root, { recursive: true, force: true }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Owned role context MCP cleanup failed.');
  });
  const projectRoot = path.join(root, 'ordinary'), sourceRoot = path.join(root, 'source-only');
  const dbPath = path.join(projectRoot, '.nomera-shift', 'coordination.sqlite');
  const authority = createSqliteClient({ dbPath, projectId: PROJECT });
  let authoritySnapshot;
  try {
    authority.call('init');
    authoritySnapshot = authority.call('export');
  } finally { authority.close(); }
  fs.mkdirSync(path.join(sourceRoot, '.nomera-shift'), { recursive: true });
  const helper = path.join(root, 'synthetic-helper.exe');
  const helperBytes = Buffer.from('Synthetic snapshot transport only; never execute this file.\n');
  fs.writeFileSync(helper, helperBytes, { flag: 'wx' });
  const inspector = path.join(projectRoot, 'synthetic-inspector.mjs');
  fs.writeFileSync(inspector, 'throw new Error("Role context must not import an inspector.");\n', { flag: 'wx' });
  const profile = { schemaVersion: 1, projectId: PROJECT,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite' },
    artifactRoots: ['missing-artifacts'], runner: { module: 'synthetic-inspector.mjs' }, roles: [role()] };
  const profileFile = path.join(projectRoot, '.nomera-shift', 'profile.json');
  const profileBytes = Buffer.from(JSON.stringify(profile) + '\n');
  fs.writeFileSync(profileFile, profileBytes, { flag: 'wx' });
  fs.writeFileSync(path.join(sourceRoot, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, kind: 'source-only', projectId: 'role-next-context-source-only',
  }) + '\n', { flag: 'wx' });
  const data = { tasks: [{ nativeRevision: '17', task: task() }], resources: [],
    ledger: { seq: 0, nativeRevision: '0' } };
  return { root, projectRoot, sourceRoot, helper, helperBytes, inspector, profile, profileFile, profileBytes,
    dbPath, authoritySnapshot, detailsPath: path.join(projectRoot, '.nomera-shift', 'details'),
    missingArtifacts: path.join(projectRoot, 'missing-artifacts'), cleanups, data, helperError: null };
}

function normalized(file) {
  if (typeof file !== 'string') return null;
  const value = path.resolve(file);
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

// Use the real read-only SQLite connection and Store/MCP path. Only the
// selected SQL rows are controlled here; policy, projection and wire framing
// remain production code. This fixture is not a persistence/import test.
function installSqliteRows(f) {
  const names = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const originals = new Map(names.map(name => [name, childProcess[name]]));
  const prepare = DatabaseSync.prototype.prepare, exec = DatabaseSync.prototype.exec;
  const requests = [], forbidden = [], transactions = [], hydrations = [];
  const active = new Map();
  let restored = false;
  for (const name of names) childProcess[name] = () => {
    forbidden.push(name);
    throw new Error('No helper, payload or inspector may execute.');
  };
  const observe = op => {
    requests.push({ op });
    if (f.helperError) throw Object.assign(new Error(f.helperError.message), structuredClone(f.helperError));
  };
  const transactionFor = connection => {
    const transaction = active.get(connection);
    assert.ok(transaction, 'Controlled rows require the actual connection BEGIN.');
    return transaction;
  };
  const metadata = value => {
    const result = {};
    for (const key of ['id', 'projectId', 'revision', 'title', 'state', 'role', 'resource',
      'priority', 'createdAt', 'updatedAt', 'assignmentGeneration', 'dependencies',
      'blocker', 'nextAction', 'assignment']) {
      if (Object.hasOwn(value, key)) result[key] = structuredClone(value[key]);
    }
    if (Object.hasOwn(value, 'run')) {
      result.run = value.run === null ? null : Object.fromEntries(
        ['runId', 'state'].filter(key => Object.hasOwn(value.run, key)).map(key => [key, value.run[key]]));
    }
    return result;
  };
  const taskRows = entries => entries.map(entry => {
    const prepared = prepareTaskRecord(entry.task);
    return { id: encodeSqlString(entry.task.id), native_revision: entry.nativeRevision, json: prepared.coreJSON,
      comments_count: prepared.comments?.length ?? null,
      run_history_count: prepared.runHistory?.length ?? null };
  });
  const historyRows = (table, ids) => {
    const field = table === 'task_comments' ? 'comments' : 'runHistory';
    return f.data.tasks.filter(entry => ids.includes(encodeSqlString(entry.task.id))).flatMap(entry =>
      (prepareTaskRecord(entry.task)[field] ?? []).map(record => ({
        task_id: encodeSqlString(entry.task.id), ordinal: record.ordinal, json: record.json,
      }))).sort((a, b) => Buffer.compare(Buffer.from(a.task_id), Buffer.from(b.task_id))
        || a.ordinal - b.ordinal);
  };
  DatabaseSync.prototype.exec = function (sql, ...args) {
    const result = Reflect.apply(exec, this, [sql, ...args]);
    const command = typeof sql === 'string' ? sql.trim().replace(/;$/, '').toUpperCase() : '';
    if (command === 'BEGIN') {
      assert.equal(active.has(this), false, 'A role read has one original transaction.');
      const transaction = { id: transactions.length + 1, policyReads: 0, disposition: null };
      active.set(this, transaction);
      transactions.push(transaction);
    } else if (command === 'COMMIT' || command === 'ROLLBACK') {
      const transaction = transactionFor(this);
      transaction.disposition = command;
      active.delete(this);
    }
    return result;
  };
  DatabaseSync.prototype.prepare = function (sql) {
    const connection = this;
    if (sql === 'SELECT task_id,native_revision,metadata_json FROM task_meta ORDER BY task_id') return {
      all() {
        const transaction = transactionFor(connection);
        assert.equal(transaction.policyReads++, 0, 'Only one policy metadata snapshot is read.');
        observe('snapshot');
        return f.data.tasks.map(entry => ({
          task_id: encodeSqlString(entry.task.id), native_revision: entry.nativeRevision,
          metadata_json: JSON.stringify(metadata(entry.task)),
        }));
      },
    };
    if (/^SELECT id,native_revision,json,comments_count,run_history_count FROM tasks WHERE id IN \(\?(?:,\?)*\)$/.test(sql)) return {
      all(...ids) {
        const transaction = transactionFor(connection);
        assert.equal(transaction.policyReads, 1, 'Full cards hydrate in the same metadata read transaction.');
        assert.equal(ids.length, (sql.match(/\?/g) ?? []).length);
        hydrations.push({ transactionId: transaction.id, ids: ids.map(id => decodeSqlString(id)) });
        return taskRows(f.data.tasks.filter(entry => ids.includes(encodeSqlString(entry.task.id))));
      },
    };
    const history = /^SELECT task_id,ordinal,json FROM (task_comments|task_run_history) WHERE task_id IN \(\?(?:,\?)*\) ORDER BY task_id,ordinal$/.exec(sql.trim().replace(/\s+/g, ' '));
    if (history) return {
      all(...ids) {
        const transaction = transactionFor(connection);
        assert.equal(transaction.policyReads, 1, 'Detached history uses the same metadata read transaction.');
        assert.equal(ids.length, (sql.match(/\?/g) ?? []).length);
        assert.ok(hydrations.some(hydration => hydration.transactionId === transaction.id
          && ids.every(id => hydration.ids.includes(decodeSqlString(id)))),
        'Only the already selected task histories may be hydrated.');
        return historyRows(history[1], ids);
      },
    };
    if (sql === 'SELECT id,native_revision,json FROM resources ORDER BY id') return {
      all() {
        assert.equal(transactionFor(connection).policyReads, 1);
        return f.data.resources.map(entry => ({ id: encodeSqlString(entry.resourceId), native_revision: entry.nativeRevision, json: JSON.stringify(entry.record) }));
      },
    };
    return Reflect.apply(prepare, this, [sql]);
  };
  syncBuiltinESMExports();
  return { requests, forbidden, transactions, hydrations,
    get activeCount() { return active.size; },
    restore() {
      if (restored) return;
      restored = true;
      DatabaseSync.prototype.prepare = prepare;
      DatabaseSync.prototype.exec = exec;
      for (const [name, original] of originals) childProcess[name] = original;
      syncBuiltinESMExports();
    },
  };
}

function guardFiles(f) {
  const names = ['lstatSync', 'statSync', 'openSync', 'readFileSync', 'readdirSync',
    'writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'rmSync'];
  const originals = new Map(names.map(name => [name, fs[name]]));
  const denied = [f.dbPath, f.detailsPath, f.inspector, f.missingArtifacts].map(normalized);
  const forbidden = [];
  let dbMetadataChecks = 0, restored = false;
  for (const [name, original] of originals) fs[name] = function (file, ...args) {
    const resolved = normalized(file);
    if (['lstatSync', 'statSync'].includes(name) && resolved === normalized(f.dbPath)) {
      dbMetadataChecks++;
      const stat = original.call(fs, file, ...args);
      assert.equal(stat.isFile(), true);
      return stat;
    }
    const destinations = name === 'renameSync' ? [resolved, normalized(args[0])] : [resolved];
    const write = ['writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'rmSync'].includes(name);
    if (destinations.some(value => value && (denied.some(target =>
      value === target || value.startsWith(target + path.sep)) || write && value === normalized(f.helper)))) {
      forbidden.push(name);
      throw new Error('Role next context attempted store content, detail, artifact or inspector I/O.');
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
      throw new Error('Closed or hidden role-next-context arguments reached project I/O.');
    }
    return original.call(fs, file, ...args);
  };
  for (const [name, original] of originals) {
    fs[name] = wrap(name, original);
    if (name === 'realpathSync') fs[name].native = wrap('realpathSync.native', original.native);
  }
  syncBuiltinESMExports();
  try {
    const result = await operation();
    assert.deepEqual(reads, []);
    return result;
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
  const previous = f.data.tasks;
  f.data.tasks = tasks.map((value, index) => ({ nativeRevision: String(index + 17), task: value }));
  try { return await operation(); }
  finally { f.data.tasks = previous; }
}
async function deadline(promise, milliseconds = 15000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Role next context fixture operation timed out.')), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

// The already-qualified official serveStdio / InMemoryTransport pattern selects
// the real legacy or modern codec; a bare Server transport is not a modern proof.
async function connect(root, era) {
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const incoming = [], outgoing = [], manual = new Map();
  const observed = new Proxy(wire, {
    set(target, property, value) {
      if (property === 'onmessage') {
        target.onmessage = (message, ...rest) => {
          incoming.push(structuredClone(message));
          if (manual.has(message.id)) {
            manual.get(message.id)(message);
            manual.delete(message.id);
            return;
          }
          return value?.(message, ...rest);
        };
      } else Reflect.set(target, property, value, target);
      return true;
    },
    get(target, property) {
      if (property === 'send') return (...args) => {
        outgoing.push(structuredClone(args[0]));
        return target.send(...args);
      };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const options = { capabilities: {} };
  if (era === 'modern') options.versionNegotiation = { mode: { pin: '2026-07-28' } };
  const client = new Client({ name: 'role-next-context-inmemory-consumer', version: '1' }, options);
  let serving, closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { await deadline(client.close()); }
    finally {
      try { if (serving) await deadline(serving.close()); }
      finally {
        try { await wire.close(); }
        finally { await serverWire.close(); }
      }
    }
  };
  try {
    serving = await serveStdio(() => createReadOnlyServer({ projectPath: root, env: {} }),
      { transport: serverWire });
    await deadline(client.connect(observed));
    const negotiatedEra = client.getProtocolEra();
    assert.equal(negotiatedEra, era);
    let protocolVersion;
    if (era === 'modern') {
      const discovery = outgoing.find(message => message.method === 'server/discover');
      assert.ok(discovery, 'Observe official modern discovery.');
      assert.equal(discovery.params?._meta?.['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
      const response = incoming.find(message => message.id === discovery.id);
      assert.equal(response?.error, undefined);
      assert.ok(response?.result?.supportedVersions.includes('2026-07-28'));
      assert.equal(response.result.resultType, 'complete');
      assert.deepEqual(response.result._meta?.['io.modelcontextprotocol/serverInfo'],
        { name: 'nomera-shift-mcp', version: VERSION });
      protocolVersion = client.getNegotiatedProtocolVersion();
      assert.equal(protocolVersion, '2026-07-28');
      assert.equal(outgoing.some(message => message.method === 'initialize'), false);
    } else {
      const response = incoming.find(message => message.result?.serverInfo &&
        typeof message.result.protocolVersion === 'string');
      assert.ok(response, 'Observe the actual legacy initialization.');
      protocolVersion = response.result.protocolVersion;
      assert.equal(protocolVersion, '2025-11-25');
      assert.deepEqual(response.result.serverInfo, { name: 'nomera-shift-mcp', version: VERSION });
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
        assert.deepEqual(raw._meta?.['io.modelcontextprotocol/serverInfo'],
          { name: 'nomera-shift-mcp', version: VERSION });
      } else {
        assert.equal(Object.hasOwn(raw, 'resultType'), false);
        assert.equal(raw._meta?.['io.modelcontextprotocol/serverInfo'], undefined);
      }
      const neutral = { content: raw.content, ...(Object.hasOwn(raw, 'isError') ? { isError: raw.isError } : {}) };
      assert.ok(bytes(neutral) <= APPLICATION_BYTES);
      assert.ok(bytes(frame) <= 2048, 'This observed frame, including its actual ID, must fit.');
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
    const sendWithId = async (name, args, id) => {
      const pending = new Promise(resolve => { manual.set(id, resolve); });
      try {
        let request = { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } };
        if (era === 'modern') {
          const template = outgoing.findLast(message => message.method === 'tools/call');
          assert.ok(template?.params?._meta);
          request = { ...structuredClone(template), id,
            params: { ...structuredClone(template.params), name, arguments: args } };
          assert.equal(request.params._meta['io.modelcontextprotocol/protocolVersion'], protocolVersion);
          assert.deepEqual(request.params._meta['io.modelcontextprotocol/clientInfo'],
            { name: 'role-next-context-inmemory-consumer', version: '1' });
        }
        await observed.send(request);
        const frame = await deadline(pending);
        assert.equal(frame.id, id);
        return frame;
      } finally { manual.delete(id); }
    };
    const callWithId = async (...args) => inspect(await sendWithId(...args));
    const protocolIdRefusalWithId = async (name, args, id) => {
      assert.ok(rpcIdBytes(id) > 512, 'This retained vector exceeds RPC-ID admission.');
      const frame = await sendWithId(name, args, id);
      assert.equal(frame.jsonrpc, '2.0');
      assert.equal(frame.id, id, 'Protocol refusal preserves the complete correlation ID.');
      assert.equal(Object.hasOwn(frame, 'result'), false);
      assert.equal(frame.error?.code, -32600);
      assert.equal(frame.error.message, 'The JSON-RPC request ID exceeds 512 encoded bytes.');
      assert.equal(JSON.stringify(frame).includes(PRIVATE), false);
      assert.ok(bytes(frame) <= 2048, 'This bounded protocol refusal fits the actual frame.');
      return { frame, frameBytes: bytes(frame), protocolError: frame.error.code };
    };
    const catalogue = async () => {
      const tools = [];
      let cursor, count = 0;
      do {
        assert.ok(count++ < 25);
        const page = await deadline(client.listTools(cursor === undefined ? {} : { cursor }));
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return tools;
    };
    return { call, callWithId, protocolIdRefusalWithId, catalogue, close, negotiatedEra, protocolVersion };
  } catch (error) {
    await close();
    throw error;
  }
}


function assertError(observation, code) {
  assert.equal(observation.frame.result.isError, true);
  assert.deepEqual(observation.payload, { ok: false, error: { code, message: FIXED[code] } });
  assert.equal(JSON.stringify(observation.payload).includes(PRIVATE), false);
}
function assertContext(observation, selectedTask, expectedContext, action = 'continue') {
  const value = observation.payload;
  assert.equal(observation.frame.result.isError ?? false, false);
  assert.equal(value.ok, true);
  assert.equal(value.readOnly, true);
  assert.equal(value.coverageAt, NOW);
  assert.deepEqual(value.roleContext, expectedContext);
  assert.deepEqual(value.selection, {
    action, roleId: selectedTask.role, taskId: selectedTask.id,
    expectedRevision: selectedTask.revision, assignmentId: selectedTask.assignment?.id ?? null,
    assignmentGeneration: selectedTask.assignmentGeneration,
    resource: selectedTask.resource, claimRequired: action === 'claim',
    ...(selectedTask.run ? { run: { runId: selectedTask.run.runId, state: selectedTask.run.state } } : {}),
  });
  assert.equal(JSON.stringify(value).includes(PRIVATE), false);
  assert.equal(value.omittedFields?.includes('roleContext') ?? false, false);
}
const context = (criticality, scope, status) => ({
  criticality, scope, coverage: { source: 'shift_assignments', status },
});

// Retain the original response-sized IDs as explicit RPC admission refusals.
// Legal response-budget cases below use a separate larger stored Run identity.
function correlationCases(value) {
  const minimal = structuredClone(value);
  for (const key of ['instructions', 'taskTitle', 'roleTitle']) delete minimal[key];
  minimal.omittedFields = ['instructions', 'taskTitle', 'roleTitle'];
  const error = textResult({ ok: false, error: {
    code: 'MCP_OUTPUT_TOO_LARGE', message: FIXED.MCP_OUTPUT_TOO_LARGE,
  } }, true);
  let full, compact, refused;
  for (let n = 1; n <= 512; n++) {
    const id = 'context-id:' + '"\\\u{1f600}'.repeat(n);
    if (bytes(modernFrame(textResult(value), id)) <= 2048) full = id;
    else if (bytes(modernFrame(textResult(minimal), id)) <= 2048) compact ??= id;
    else if (bytes(modernFrame(error, id)) <= 2048) { refused = id; break; }
  }
  assert.ok(full && compact && refused);
  assert.ok([full, compact, refused].every(id => rpcIdBytes(id) > 512));
  assert.ok(bytes(textResult(minimal)) <= APPLICATION_BYTES);
  return { full, compact, refused };
}

for (const era of ['legacy', 'modern']) {
  test(era + ' MCP role holder and continuation retain only the actual observed renewal number',
    { timeout: 30000, concurrency: false }, async t => {
      const f = fixture(t), before = tree(f.root);
      const transport = installSqliteRows(f);
      f.cleanups.push(() => transport.restore());
      const session = await connect(f.projectRoot, era);
      f.cleanups.push(() => session.close());
      t.mock.method(Date, 'now', () => Date.parse(NOW));
      const call = async (name, input) => {
        const count = transport.requests.length;
        const { payload } = await withSqliteReadOnlySQL(() => session.call(name, input));
        assert.equal(transport.requests.length, count + 1);
        assert.equal(transport.activeCount, 0);
        assert.equal(JSON.stringify(payload).includes(PRIVATE), false);
        return payload;
      };
      const holder = { roleId: 'ctx', view: 'holders' };
      const numbers = [undefined, 0, 52, Number.MAX_SAFE_INTEGER], seen = [];
      let snapshot;
      for (const renewalNumber of numbers) {
        const held = assignment(renewalNumber === undefined ? {} : { renewalNumber });
        const current = task({ assignment: held, title: 'Long role task title '.repeat(170) });
        await withTasks(f, [current], async () => {
          if (snapshot) {
            // Only the observed number changed: card revision and assignment ID did not.
            const stale = await call('shift_roles_show', { ...holder, offset: 1, snapshot });
            assert.equal(stale.error?.code, 'ROLES_SNAPSHOT_MISMATCH');
          }
          const page = await call('shift_roles_show', holder);
          snapshot = page.snapshot;
          assert.equal(page.items[0].assignmentId, held.id);
          assert.equal(page.items[0].expiresAt, held.expiresAt);
          const next = await call(TOOL, { actor: ACTOR });
          assert.equal(next.selection.action, 'continue');
          assert.equal(next.selection.assignmentId, held.id);
          assert.equal(next.selection.assignmentGeneration, held.generation);
          assert.ok(next.omittedFields.includes('taskTitle'));
          seen.push([page.items[0].renewalNumber, next.selection.renewalNumber]);
        });
      }
      assert.deepEqual(seen, numbers.map(n => [n, n]));
      assert.deepEqual(transport.forbidden, []);
      await session.close();
      transport.restore();
      assertSqliteReadOnlyTree(before, tree(f.root), { root: f.root, dbPath: f.dbPath });
      assert.deepEqual(snapshotSqliteAuthority(f.dbPath, PROJECT), f.authoritySnapshot);
    });

  test(era + ' MCP role-next preserves same-observation context and identities',
    { timeout: 45000, concurrency: false }, async t => {
      const f = fixture(t), beforeTree = tree(f.root), beforeData = structuredClone(f.data);
      const transport = installSqliteRows(f);
      f.cleanups.push(() => transport.restore());
      const io = guardFiles(f);
      f.cleanups.push(() => io.restore());
      // The production role reader uses one read-only SQLite transaction.
      // The controlled SQL row adapter supplies the stored role fixture.
      const session = await connect(f.projectRoot, era);
      f.cleanups.push(() => session.close());
      t.mock.method(Date, 'now', () => Date.parse(NOW));
      const observations = [];
      const query = async (args = { actor: ACTOR }, snapshots = 1, id) => {
        const count = transport.requests.length, before = structuredClone(f.data);
        const transactionStart = transport.transactions.length, hydrationStart = transport.hydrations.length;
        const result = await withSqliteReadOnlySQL(() => id === undefined ? session.call(TOOL, args)
          : session.callWithId(TOOL, args, id));
        assert.equal(transport.requests.length - count, snapshots,
          'Read one existing snapshot; never init/next/commit, reread or mutate.');
        const currentTransactions = transport.transactions.slice(transactionStart);
        assert.equal(currentTransactions.length, snapshots, 'Use one real SQLite read transaction per snapshot.');
        assert.equal(transport.activeCount, 0, 'The same actual transaction must finish before returning.');
        for (const transaction of currentTransactions) {
          assert.equal(transaction.policyReads, 1);
          assert.equal(transaction.disposition, 'COMMIT');
        }
        const currentHydrations = transport.hydrations.slice(hydrationStart);
        for (const hydration of currentHydrations) {
          assert.ok(currentTransactions.some(transaction => transaction.id === hydration.transactionId));
        }
        if (result.payload.selection?.taskId) {
          assert.ok(currentHydrations.some(hydration => hydration.ids.includes(result.payload.selection.taskId)),
            'A selected continuation or candidate is hydrated without a second policy snapshot.');
        }
        assert.deepEqual(f.data, before);
        assert.deepEqual(transport.forbidden, []);
        assert.deepEqual(io.forbidden, []);
        observations.push({ snapshots, neutralBytes: result.neutralBytes, frameBytes: result.frameBytes });
        return result;
      };
      const scenario = async (tasks, registry, operation) => withProfile(f,
        { ...f.profile, roles: registry }, () => withTasks(f, tasks, operation));

      const initial = task();
      const baseline = await query();
      assertContext(baseline, initial, context('high', 'project', 'covered'));

      const resourceRole = role({ criticality: 'critical', scope: 'resource', resource: 'fixture-resource' });
      const resourceTask = task({ resource: 'fixture-resource' });
      await scenario([resourceTask], [resourceRole], async () => {
        assertContext(await query(), resourceTask, context('critical', 'resource', 'covered'));
      });

      const unknownSibling = task({ id: 'task-unknown-sibling', assignment: {}, run: null });
      await scenario([initial, unknownSibling], [role()], async () => {
        assertContext(await query(), initial, context('high', 'project', 'unknown'));
      });

      for (const retiredRole of [null, 'retired-context-role']) {
        const own = task({ role: retiredRole });
        await scenario([own], [role()], async () => {
          assertContext(await query(), own, context(null, null, 'unknown'));
        });
      }

      const reconciliation = task({ state: 'blocked', blocker: 'reconciliation_required',
        run: { runId: 'original-reconciliation-run', state: 'unknown' } });
      await scenario([reconciliation], [role()], async () => {
        assertContext(await query(), reconciliation, context('high', 'project', 'covered'));
      });

      const claim = task({ id: 'available-context-task', state: 'open', assignment: null, run: null });
      await scenario([claim], [role()], async () => {
        assertContext(await query({}), claim, context('high', 'project', 'vacant'), 'claim');
      });

      await scenario([], [role()], async () => {
        const empty = await query();
        assert.deepEqual(empty.payload, {
          ok: true, readOnly: true, coverageAt: NOW, selection: null, counts: { no_work: 1 },
          reason: 'No eligible recommendation in this snapshot. Blockers, unknown coverage and existing assignments remain visible in role views.',
        });
      });

      const longRoleId = 'r'.repeat(199) + '\u00e9';
      const unicode = task({ id: '\u{1f600}'.repeat(100), role: longRoleId,
        assignment: assignment({ id: 'original-assignment-\u{1f600}' }),
        run: { runId: 'original-run-"\\-\u{1f600}', state: 'running' } });
      assert.equal(longRoleId.length, 200);
      assert.equal(unicode.id.length, 200);
      await scenario([unicode], [role({ id: longRoleId })], async () => {
        assertContext(await query(), unicode, context('high', 'project', 'covered'));
      });

      const longRole = role({ title: '"\\'.repeat(250),
        instructions: 'Ø"\\\u{1f600}'.repeat(1500) });
      const longTask = task({ title: 'Ø"\\\u{1f600}'.repeat(500) });
      assert.ok(longRole.title.length <= 500 && longRole.instructions.length <= 10000);
      await scenario([longTask], [longRole], async () => {
        const compacted = await query();
        assertContext(compacted, longTask, context('high', 'project', 'covered'));
        assert.deepEqual(compacted.payload.omittedFields, ['instructions', 'taskTitle', 'roleTitle']);
        for (const field of compacted.payload.omittedFields)
          assert.equal(Object.hasOwn(compacted.payload, field), false);
      });

      const maximumId = 'context-id:' + '"\\\u{1f600}'.repeat(62) + 'x'.repeat(3);
      assert.equal(rpcIdBytes(maximumId), 512);
      assertContext(await query({ actor: ACTOR }, 1, maximumId), initial,
        context('high', 'project', 'covered'));
      const oldIds = correlationCases(baseline.payload);
      await withoutProjectReads(f, async () => {
        const before = transport.requests.length;
        for (const id of [oldIds.full, oldIds.compact, oldIds.refused])
          await session.protocolIdRefusalWithId(TOOL, { actor: ACTOR }, id);
        assert.equal(transport.requests.length, before, 'Oversized IDs never acquire role context.');
      });

      // Size a legal stored Run against the current metadata fields so a generation
      // fence does not shift the exact response-boundary witness.
      const boundaryTask = task({ run: { runId: '', state: 'running' } });
      const boundaryValue = { ...baseline.payload,
        selection: { ...baseline.payload.selection, run: { ...boundaryTask.run } } };
      const minimum = structuredClone(boundaryValue);
      for (const key of ['instructions', 'taskTitle', 'roleTitle']) delete minimum[key];
      minimum.omittedFields = ['instructions', 'taskTitle', 'roleTitle'];
      const ids = {
        full: 'context-id:' + '"\\\u{1f600}'.repeat(56),
        compact: 'context-id:' + '"\\\u{1f600}'.repeat(62) + 'x'.repeat(2),
        refused: maximumId,
      };
      const runId = 'r'.repeat(2048 - bytes(modernFrame(textResult(minimum), ids.compact)));
      assert.ok(runId.length > 0 && runId.length <= 1000,
        'The boundary witness stays within the stored launch identity contract.');
      boundaryTask.run.runId = runId;
      boundaryValue.selection.run.runId = runId;
      minimum.selection.run.runId = runId;
      assert.ok(rpcIdBytes(ids.full) <= 512);
      assert.equal(rpcIdBytes(ids.compact), 511);
      assert.equal(rpcIdBytes(ids.refused), 512);
      assert.ok(bytes(modernFrame(textResult(boundaryValue), ids.full)) <= 2048);
      assert.ok(bytes(modernFrame(textResult(boundaryValue), ids.compact)) > 2048);
      assert.equal(bytes(modernFrame(textResult(minimum), ids.compact)), 2048);
      assert.equal(bytes(modernFrame(textResult(minimum), ids.refused)), 2049);
      assert.ok(bytes(textResult(minimum)) <= APPLICATION_BYTES);
      await scenario([boundaryTask], [role()], async () => {
        assertContext(await query({ actor: ACTOR }, 1, ids.full), boundaryTask,
          context('high', 'project', 'covered'));
        const compactId = await query({ actor: ACTOR }, 1, ids.compact);
        assertContext(compactId, boundaryTask, context('high', 'project', 'covered'));
        assert.ok(compactId.payload.omittedFields.length > 0);
        assert.deepEqual(compactId.payload.omittedFields, ['instructions', 'taskTitle', 'roleTitle']);
        assertError(await query({ actor: ACTOR }, 1, ids.refused), 'MCP_OUTPUT_TOO_LARGE');
      });

      const irreducible = task({ run: { runId: '\u{1f600}'.repeat(500), state: 'running' } });
      assert.equal(irreducible.run.runId.length, 1000);
      await scenario([irreducible], [role()], async () => {
        assertError(await query(), 'MCP_OUTPUT_TOO_LARGE');
      });

      await withoutProjectReads(f, async () => {
        assertError(await query({ actor: ACTOR, unexpected: true }, 0), 'MCP_INPUT_INVALID');
      });

      const source = await connect(f.sourceRoot, era);
      f.cleanups.push(() => source.close());
      const beforeHidden = transport.requests.length;
      const hidden = await withoutProjectReads(f, () => source.call(TOOL, { actor: ACTOR }));
      assertError(hidden, 'MCP_TOOL_NOT_FOUND');
      assert.equal(transport.requests.length, beforeHidden);

      const eraBeforeClose = session.negotiatedEra, sourceEraBeforeClose = source.negotiatedEra;
      const protocolBeforeClose = session.protocolVersion;
      await source.close();
      await session.close();
      io.restore();
      transport.restore();
      assert.deepEqual(f.data, beforeData);
      assertSqliteReadOnlyTree(beforeTree, tree(f.root), { root: f.root, dbPath: f.dbPath });
      assert.deepEqual(snapshotSqliteAuthority(f.dbPath, PROJECT), f.authoritySnapshot);
      assert.deepEqual(transport.forbidden, []);
      assert.deepEqual(io.forbidden, []);
      assert.ok(transport.requests.every(value => value.op === 'snapshot'));
      t.diagnostic(JSON.stringify({ boundary: 'production-role-reader-controlled-sqlite-rows',
        era: eraBeforeClose, sourceEra: sourceEraBeforeClose, protocol: protocolBeforeClose,
        calls: observations.length, snapshots: transport.requests.length, hiddenSnapshotReads: 0,
        readTransactions: transport.transactions.length, selectedHydrations: transport.hydrations.length,
        nativeExecutions: 0, forbidden: 0, dbFileMetadataChecks: io.dbMetadataChecks,
        neutralMax: Math.max(...observations.map(x => x.neutralBytes)),
        actualFrameMax: Math.max(...observations.map(x => x.frameBytes)),
        escapedFullIdUnits: ids.full.length, escapedCompactIdUnits: ids.compact.length,
        escapedRefusalIdUnits: ids.refused.length, authorityAndOtherFilesUnchanged: true,
        sqliteReadCachesOnly: true }));
    });
}
