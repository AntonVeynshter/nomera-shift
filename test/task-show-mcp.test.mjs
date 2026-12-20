import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutionContext, remainingExecutionMs } from '../src/execution-context.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { prepareTaskRecord } from '../src/sqlite-task-records.mjs';
import { encodeSqlString } from '../src/sqlite-utf8-strings.mjs';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createReadOnlyServer } from '../src/mcp-server.mjs';
import { StoreError } from '../src/store.mjs';
import { VERSION } from '../src/version.mjs';
import { assertSqliteReadOnlyTree, snapshotSqliteAuthority, withSqliteReadOnlySQL } from './support/sqlite-readonly.mjs';

const TOOL = 'shift_tasks_show';
const PROJECT = 'task-show-mcp-fixture';
const PRIVATE = 'SYNTHETIC_PRIVATE_TASK_METADATA_5774';
const HOLDER = 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA';
const APPLICATION_BYTES = 1792;
const SOURCE_TOOLS = ['shift_doctor', 'shift_source_read', 'shift_source_list', 'shift_source_find', 'shift_source_paths'];
const ORDINARY_TOOLS = [...SOURCE_TOOLS, 'shift_roles_list', 'shift_roles_show', 'shift_roles_next',
  'shift_usage_status', 'shift_usage_summary', 'shift_usage_page', 'shift_usage_compare',
  'shift_tasks_list', 'shift_agents_census', 'shift_game_capabilities', TOOL, 'shift_requests_show', 'shift_history', 'shift_command_check', 'shift_deployments', 'shift_tasks_next', 'shift_tasks_acceptance', 'shift_tasks_text', 'shift_details_show'];
const FIXED = {
  MCP_INPUT_INVALID: 'The tool arguments do not match its closed input schema.',
  MCP_TOOL_NOT_FOUND: 'This MCP server does not provide the requested tool.',
  MCP_PROJECT_CHANGED: 'The selected project identity changed. Restart the server for the intended project.',
  MCP_PROJECT_UNAVAILABLE: 'The selected project profile is unavailable or invalid.',
  MCP_OUTPUT_TOO_LARGE: 'A complete result item cannot fit the MCP output budget.',
  TASK_NOT_FOUND: 'The requested task was not found in the existing task authority.',
  TASK_METADATA_INVALID: 'The task authority did not provide valid stored task metadata.',
  TASKS_STORE_UNAVAILABLE: 'The existing task authority could not be read; no empty inventory was inferred.',
};
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const rpcIdBytes = id => Buffer.byteLength(JSON.stringify(id), 'utf8');
const sha = value => createHash('sha256').update(value).digest('hex');
const textResult = (value, isError = false) => ({
  content: [{ type: 'text', text: JSON.stringify(value) }], ...(isError ? { isError: true } : {}),
});
const modernFrame = (result, id) => ({
  jsonrpc: '2.0', id, result: { ...result, resultType: 'complete',
    _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'nomera-shift-mcp', version: VERSION } } },
});
const task = (changes = {}) => ({ projectId: PROJECT, id: 'fixture-task', revision: 7,
  state: 'open', assignment: null, run: null, title: PRIVATE,
  acceptance: { criterion: { private: PRIVATE } }, comments: [{ body: PRIVATE }],
  references: [PRIVATE], artifactPaths: [PRIVATE], ...changes });
const expected = (changes = {}) => ({ ok: true, schema: 'shift.task-metadata.v1',
  projectId: PROJECT, id: 'fixture-task', revision: 7, state: 'open',
  assignmentStatus: { state: changes.assignment ? (changes.assignment.expiresAt ? 'expired' : 'unknown') : 'unassigned',
    expiresAt: changes.assignment?.expiresAt ?? null, lastConfirmationAt: null, lastWork: null, activity: 'unknown' },
  assignment: null, run: null, ...changes });

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-task-show-mcp-')));
  const cleanups = [];
  t.after(async () => {
    const errors = [];
    for (const close of cleanups.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    try { fs.rmSync(root, { recursive: true, force: true }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Owned task show MCP cleanup failed.');
  });
  const projectRoot = path.join(root, 'ordinary'), sourceRoot = path.join(root, 'source-only');
  const dbPath = path.join(projectRoot, '.nomera-shift', 'coordination.sqlite');
  const authority = createSqliteClient({ dbPath, projectId: PROJECT });
  let authorityBefore;
  try {
    authority.call('init');
    authorityBefore = authority.call('export');
  } finally { authority.close(); }
  fs.mkdirSync(path.join(sourceRoot, '.nomera-shift'), { recursive: true });
  const helper = path.join(root, 'synthetic-helper.exe');
  const helperBytes = Buffer.from('Synthetic transport target only; never execute this file.\n');
  fs.writeFileSync(helper, helperBytes, { flag: 'wx' });
  const inspector = path.join(projectRoot, 'synthetic-inspector.mjs');
  fs.writeFileSync(inspector, 'throw new Error("The metadata view must never import an inspector.");\n', { flag: 'wx' });
  const profile = { schemaVersion: 1, projectId: PROJECT,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite' },
    artifactRoots: ['missing-artifacts'], runner: { module: 'synthetic-inspector.mjs' } };
  const profileFile = path.join(projectRoot, '.nomera-shift', 'profile.json');
  const profileBytes = Buffer.from(JSON.stringify(profile) + '\n');
  fs.writeFileSync(profileFile, profileBytes, { flag: 'wx' });
  fs.writeFileSync(path.join(sourceRoot, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, kind: 'source-only', projectId: 'task-show-source-only',
  }) + '\n', { flag: 'wx' });
  const data = { tasks: [{ nativeRevision: '17', task: task() }], resources: [],
    ledger: { seq: 9, nativeRevision: '19', events: [] } };
  return { root, projectRoot, sourceRoot, helper, helperBytes, inspector, profile, profileFile, profileBytes,
    dbPath, authorityBefore, detailsPath: path.join(projectRoot, '.nomera-shift', 'details'),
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
  const prepare = DatabaseSync.prototype.prepare;
  const requests = [], forbidden = [];
  let restored = false;
  for (const name of names) childProcess[name] = () => {
    forbidden.push(name);
    throw new Error('No helper, payload or inspector may execute.');
  };
  const observe = op => {
    requests.push({ op });
    if (f.helperError) throw Object.assign(new Error(f.helperError.message), structuredClone(f.helperError));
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
  DatabaseSync.prototype.prepare = function (sql) {
    if (sql === 'SELECT task_id,native_revision,metadata_json FROM task_meta WHERE task_id=?') return {
      all(id) {
        observe('metadata');
        // Keep the deliberately overfull fixture to prove wire projection too.
        return f.data.tasks.filter(entry => encodeSqlString(entry.task.id) === id).map(entry => ({
          task_id: id, native_revision: entry.nativeRevision, metadata_json: JSON.stringify(entry.task),
        }));
      },
    };
    if (sql === 'SELECT id,native_revision,json,comments_count,run_history_count FROM tasks ORDER BY id') return {
      all() {
        observe('snapshot');
        return taskRows(f.data.tasks);
      },
    };
    if (sql === 'SELECT id,native_revision,json FROM resources ORDER BY id') return {
      all() {
        return f.data.resources.map(entry => ({ id: encodeSqlString(entry.resourceId), native_revision: entry.nativeRevision, json: JSON.stringify(entry.record) }));
      },
    };
    if (/^SELECT id,native_revision,json,comments_count,run_history_count FROM tasks WHERE id IN \(\?(?:,\?)*\)$/.test(sql)) return {
      all(...ids) {
        observe('getTask');
        assert.equal(ids.length, (sql.match(/\?/g) ?? []).length);
        return taskRows(f.data.tasks.filter(entry => ids.includes(encodeSqlString(entry.task.id))));
      },
    };
    const history = /^SELECT task_id,ordinal,json FROM (task_comments|task_run_history) WHERE task_id IN \(\?(?:,\?)*\) ORDER BY task_id,ordinal$/.exec(sql.trim().replace(/\s+/g, ' '));
    if (history) return {
      all(...ids) {
        assert.equal(ids.length, (sql.match(/\?/g) ?? []).length);
        return historyRows(history[1], ids);
      },
    };
    return Reflect.apply(prepare, this, [sql]);
  };
  syncBuiltinESMExports();
  return { requests, forbidden, restore() {
    if (restored) return;
    restored = true;
    DatabaseSync.prototype.prepare = prepare;
    for (const [name, original] of originals) childProcess[name] = original;
    syncBuiltinESMExports();
  } };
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
      throw new Error('Task show attempted store content, detail, artifact or inspector I/O.');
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
  const previous = f.data.tasks;
  f.data.tasks = tasks.map((value, index) => ({ nativeRevision: String(index + 17), task: value }));
  try { return await operation(); }
  finally { f.data.tasks = previous; }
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

async function deadline(promise, milliseconds = 15000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Task show fixture operation timed out.')), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

// The already-qualified official serveStdio / InMemoryTransport pattern selects
// the real legacy or modern codec; a bare Server transport is not a modern proof.
async function connect(root, era, taskReader) {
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
  const client = new Client({ name: 'task-show-inmemory-consumer', version: '1' }, options);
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
    serving = await serveStdio(() => createReadOnlyServer({ projectPath: root, env: {},
      ...(taskReader === undefined ? {} : { taskReader }) }),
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
      const value = await withSqliteReadOnlySQL(() => deadline(client.callTool({ name, arguments: args })));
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
            { name: 'task-show-inmemory-consumer', version: '1' });
        }
        await observed.send(request);
        const frame = await deadline(pending);
        assert.equal(frame.id, id);
        return frame;
      } finally { manual.delete(id); }
    };
    const callWithId = async (...args) => withSqliteReadOnlySQL(async () => inspect(await sendWithId(...args)));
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
        assert.ok(count++ < ORDINARY_TOOLS.length);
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

function assertSuccess(observation, value) {
  assert.equal(observation.frame.result.isError ?? false, false);
  assert.deepEqual(observation.payload, value);
  assert.equal(JSON.stringify(observation.payload).includes(PRIVATE), false);
}
function assertError(observation, code) {
  assert.equal(typeof FIXED[code], 'string');
  assert.equal(observation.frame.result.isError, true);
  assert.deepEqual(observation.payload, { ok: false, error: { code, message: FIXED[code] } });
  assert.equal(JSON.stringify(observation.payload).includes(PRIVATE), false);
}
function escapedIds(value) {
  const success = textResult(value);
  const refusal = textResult({ ok: false, error: {
    code: 'MCP_OUTPUT_TOO_LARGE', message: FIXED.MCP_OUTPUT_TOO_LARGE,
  } }, true);
  let fitting, refusing;
  for (let count = 1; count <= 512; count++) {
    const id = 'task-id:' + '"\\\u{1f600}'.repeat(count);
    if (bytes(modernFrame(success, id)) <= 2048) fitting = id;
    else if (bytes(modernFrame(refusal, id)) <= 2048) { refusing = id; break; }
  }
  assert.ok(fitting && refusing, 'Retain the original response-sized vectors for RPC admission refusal.');
  assert.ok(rpcIdBytes(fitting) > 512 && rpcIdBytes(refusing) > 512);
  assert.ok(bytes(success) <= APPLICATION_BYTES);
  assert.ok(bytes(modernFrame(success, fitting)) <= 2048);
  assert.ok(bytes(modernFrame(success, refusing)) > 2048);
  assert.ok(bytes(modernFrame(refusal, refusing)) <= 2048);
  return { fitting, refusing };
}
function poisonMetadata(error, observed) {
  for (const key of ['stack', 'message', 'details']) Object.defineProperty(error, key, {
    configurable: true,
    get() { observed.push(key); throw new Error(PRIVATE); },
  });
  return error;
}

for (const era of ['legacy', 'modern']) {
  test(era + ' MCP task show preserves the existing SQLite metadata boundary',
    { timeout: 45000, concurrency: false }, async t => {
      const f = fixture(t), beforeTree = tree(f.root), beforeData = structuredClone(f.data);
      const transport = installSqliteRows(f);
      f.cleanups.push(() => transport.restore());
      const io = guardFiles(f);
      f.cleanups.push(() => io.restore());
      // Exercise the exported Store reader with controlled SQLite result rows.
      const session = await connect(f.projectRoot, era);
      f.cleanups.push(() => session.close());
      const requests = [];
      const query = async (args, reads = 1, id) => {
        const before = transport.requests.length, logicalBefore = structuredClone(f.data);
        const response = id === undefined ? await session.call(TOOL, args)
          : await session.callWithId(TOOL, args, id);
        const acquired = transport.requests.length - before;
        assert.equal(acquired, reads, 'An admitted default call uses one task lookup, never a retry or mutation.');
        assert.deepEqual(f.data, logicalBefore);
        assert.deepEqual(transport.forbidden, []);
        requests.push({ reads: acquired, neutralBytes: response.neutralBytes, frameBytes: response.frameBytes });
        return response;
      };
      const tools = await session.catalogue();
      assert.deepEqual(tools.map(tool => tool.name), ORDINARY_TOOLS);
      const descriptor = tools.find(tool => tool.name === TOOL);
      assert.equal(descriptor.inputSchema.type, 'object');
      assert.equal(descriptor.inputSchema.additionalProperties, false);
      assert.deepEqual(descriptor.inputSchema.required, ['taskId']);
      assert.deepEqual(Object.keys(descriptor.inputSchema.properties), ['taskId']);
      assert.deepEqual(descriptor.inputSchema.properties.taskId, { type: 'string', minLength: 1, maxLength: 200 });
      assert.equal(descriptor.annotations.readOnlyHint, true);
      assert.equal(transport.requests.length, 0, 'Discovery must not read a task authority.');

      assertSuccess(await query({ taskId: 'fixture-task' }), expected());
      const assignment = { id: '  original-assignment  ', generation: 4,
        holder: { sessionUuid: HOLDER, name: '  Owner "Ø\u{1f600}"\\  ' } };
      await withTasks(f, [task({ state: 'in_progress',
        assignment: { ...assignment, holder: { ...assignment.holder, role: PRIVATE },
          expiresAt: '2000-01-01T00:00:00.000Z', claimedAt: PRIVATE } })], async () => {
        const observedAssignment = { ...assignment, expiresAt: '2000-01-01T00:00:00.000Z' };
        assertSuccess(await query({ taskId: 'fixture-task' }),
          expected({ state: 'in_progress', assignment: observedAssignment }));
        const maximumId = 'task-id:' + '"\\\u{1f600}'.repeat(62) + 'x'.repeat(6);
        assert.equal(rpcIdBytes(maximumId), 512);
        assertSuccess(await query({ taskId: 'fixture-task' }, 1, maximumId),
          expected({ state: 'in_progress', assignment: observedAssignment }));
        const oldIds = escapedIds(expected({ state: 'in_progress', assignment: observedAssignment }));
        await withoutProjectReads(f, async () => {
          const before = transport.requests.length;
          for (const id of [oldIds.fitting, oldIds.refusing])
            await session.protocolIdRefusalWithId(TOOL, { taskId: 'fixture-task' }, id);
          assert.equal(transport.requests.length, before, 'Oversized IDs never acquire a snapshot.');
        });
      });

      for (const renewalNumber of [0, 51, Number.MAX_SAFE_INTEGER]) {
        const held = { ...assignment, renewalNumber };
        await withTasks(f, [task({ state: 'in_progress', assignment: { ...held, progress: PRIVATE } })],
          async () => {
            assertSuccess(await query({ taskId: 'fixture-task' }),
              expected({ state: 'in_progress', assignment: held }));
          });
      }
      // The actual metadata reader permits launch-attached IDs up to 1000 JS units.
      // Enlarge only this source scenario; keep the ordinary assignment fixture above.
      const boundaryRun = { runId: '', state: 'uninspected' };
      // No time was stored. Retain the original boundary for the complete legacy payload.
      const { assignmentStatus, ...boundaryValue } = expected({ state: 'in_progress', assignment, run: boundaryRun });
      assert.equal(assignmentStatus.state, 'unknown');
      const fittingId = 'task-id:' + '"\\\u{1f600}'.repeat(62) + 'x'.repeat(5);
      const refusingId = fittingId + 'x';
      const padding = 2048 - bytes(modernFrame(textResult(boundaryValue), fittingId));
      assert.ok(padding > 0 && padding <= 1000);
      boundaryRun.runId = 'r'.repeat(padding);
      assert.equal(rpcIdBytes(fittingId), 511);
      assert.equal(rpcIdBytes(refusingId), 512);
      assert.ok(bytes(textResult(boundaryValue)) <= APPLICATION_BYTES);
      assert.equal(bytes(modernFrame(textResult(boundaryValue), fittingId)), 2048);
      assert.equal(bytes(modernFrame(textResult(boundaryValue), refusingId)), 2049);
      await withTasks(f, [task({ state: 'in_progress', assignment, run: boundaryRun })], async () => {
        assertSuccess(await query({ taskId: 'fixture-task' }, 1, fittingId), boundaryValue);
        assertError(await query({ taskId: 'fixture-task' }, 1, refusingId), 'MCP_OUTPUT_TOO_LARGE');
      });

      const minimalRun = { runId: 'existing-wait-run', state: 'unknown' };
      await withTasks(f, [task({ state: 'blocked', assignment: null,
        assignmentGeneration: 9, run: minimalRun })], async () => {
        assertSuccess(await query({ taskId: 'fixture-task' }),
          expected({ state: 'blocked', assignmentGeneration: 9, assignment: null, run: minimalRun }));
        f.data.tasks[0].task.revision = 8;
        f.data.tasks[0].task.state = 'waiting';
        f.data.tasks[0].task.run.state = 'running';
        assertSuccess(await query({ taskId: 'fixture-task' }),
          expected({ revision: 8, state: 'waiting', assignmentGeneration: 9,
            run: { runId: 'existing-wait-run', state: 'running' } }));
      });
      const cancelled = { state: 'cancelled', assignmentGeneration: 2,
        role: 'quality.reviewer', resource: 'Build.cpu', assignment: null, run: minimalRun };
      await withTasks(f, [task({ ...cancelled,
        cancellation: { reason: 'not_relevant', explanation: PRIVATE } })], async () => {
        assertSuccess(await query({ taskId: 'fixture-task' }), expected(cancelled));
      });
      const longRun = { runId: 'r'.repeat(1000), state: 'uninspected' };
      await withTasks(f, [task({ state: 'waiting', run: {
        ...longRun, attemptId: PRIVATE, receiptRef: PRIVATE, launchGrant: { private: PRIVATE },
        instance: { processId: 123, private: PRIVATE }, inspection: { private: PRIVATE },
      } })], async () => {
        assertSuccess(await query({ taskId: 'fixture-task' }), expected({ state: 'waiting', run: longRun }));
      });
      for (const id of ['  original-task-Ø\u{1f600}  ', '\u{1f600}'.repeat(100)]) {
        await withTasks(f, [task({ id })], async () => {
          assertSuccess(await query({ taskId: id }), expected({ id }));
        });
      }

      // All are valid RPC argument records. Non-record envelopes belong to the
      // SDK's protocol-error path, already separately qualified in Game tests.
      const invalid = [{}, { taskId: 7 }, { taskId: '' }, { taskId: ' \t\n' },
        { taskId: 'x'.repeat(201) }, { taskId: '\u{1f600}'.repeat(101) },
        { taskId: 'fixture-task', project: PRIVATE }, { taskId: 'fixture-task', actor: PRIVATE },
        { taskId: 'fixture-task', expectedRevision: 7 }];
      await withoutProjectReads(f, async () => {
        for (let index = 0; index < invalid.length; index++)
          assertError(await query(invalid[index], 0, 'invalid-task-show-' + index), 'MCP_INPUT_INVALID');
      });

      const escapedRun = { runId: '"\\\u{1f600}'.repeat(250), state: 'uninspected' };
      assert.equal(escapedRun.runId.length, 1000);
      assert.ok(bytes(textResult(expected({ run: escapedRun }))) > APPLICATION_BYTES);
      await withTasks(f, [task({ run: escapedRun })], async () => {
        assertError(await query({ taskId: 'fixture-task' }), 'MCP_OUTPUT_TOO_LARGE');
      });
      await withTasks(f, [], async () => {
        assertError(await query({ taskId: 'fixture-task' }), 'TASK_NOT_FOUND');
      });
      try {
        f.helperError = { code: 'SOURCE_READ_CREDENTIAL_CONTENT', message: PRIVATE,
          details: { diagnostic: PRIVATE, path: f.dbPath } };
        const refusal = await query({ taskId: 'fixture-task' });
        assertError(refusal, 'TASKS_STORE_UNAVAILABLE');
        assert.equal(JSON.stringify(refusal.payload).includes('SOURCE_READ_CREDENTIAL_CONTENT'), false);
        assert.equal(JSON.stringify(refusal.payload).includes(f.dbPath), false);
      } finally { f.helperError = null; }

      const missingRun = task();
      delete missingRun.run;
      for (const malformed of [
        missingRun,
        task({ assignment: { id: 'assignment', generation: 1, holder: { name: PRIVATE } } }),
        task({ run: { runId: 'run-without-state' } }),
      ]) await withTasks(f, [malformed], async () => {
        assertError(await query({ taskId: 'fixture-task' }), 'TASK_METADATA_INVALID');
      });

      // Current storage selection is reloaded. A legacy Beads authority must
      // refuse before SQLite reads; restoring SQLite enables the same project.
      await withProfile(f, { ...f.profile,
        storage: { adapter: 'beads', directory: 'beads' } }, async () => {
        assertError(await query({ taskId: 'fixture-task' }, 0), 'MCP_PROJECT_UNAVAILABLE');
      });
      assertSuccess(await query({ taskId: 'fixture-task' }), expected());
      await withProfile(f, { ...f.profile, projectId: PROJECT + '-changed' }, async () => {
        assertError(await query({ taskId: 'fixture-task' }, 0), 'MCP_PROJECT_CHANGED');
      });
      await withProfile(f, { schemaVersion: 1, kind: 'source-only', projectId: PROJECT }, async () => {
        assertError(await query({ taskId: 'fixture-task' }, 0), 'MCP_PROJECT_CHANGED');
      });

      const sourceSession = await connect(f.sourceRoot, era);
      f.cleanups.push(() => sourceSession.close());
      assert.deepEqual((await sourceSession.catalogue()).map(tool => tool.name), SOURCE_TOOLS);
      const beforeHidden = transport.requests.length;
      await withoutProjectReads(f, async () => {
        assertError(await sourceSession.call(TOOL, { taskId: 'fixture-task' }), 'MCP_TOOL_NOT_FOUND');
      });
      assert.equal(transport.requests.length, beforeHidden);

      // Factory injection is limited to error-object classification. It is
      // deliberately separate from the default-reader snapshot evidence above.
      let injectedCalls = 0, selectedError;
      const metadataReads = [];
      const injectedReader = (options, id) => {
        injectedCalls++;
        assert.equal(id, 'fixture-task');
        const { operationContext, ...scope } = options;
        assert.equal(createExecutionContext({ operationContext }), operationContext,
          'The reader receives the existing shared operation context without renewing it.');
        const remaining = remainingExecutionMs(operationContext);
        assert.ok(remaining >= 0 && remaining <= 60000);
        assert.ok(remainingExecutionMs(operationContext) <= remaining);
        assert.deepEqual(Object.keys(scope).sort(), ['adapter', 'dbPath', 'kind', 'projectId']);
        assert.equal(scope.dbPath, f.dbPath);
        assert.equal(scope.projectId, PROJECT);
        assert.equal(scope.adapter, 'sqlite');
        throw selectedError;
      };
      const errorSession = await connect(f.projectRoot, era, injectedReader);
      f.cleanups.push(() => errorSession.close());
      const nominal = poisonMetadata(new StoreError('TASK_NOT_FOUND', 'unused'), metadataReads);
      const accessor = poisonMetadata(new StoreError('UNUSED', 'unused'), metadataReads);
      Object.defineProperty(accessor, 'code', {
        get() { metadataReads.push('code'); throw new Error(PRIVATE); },
      });
      const foreign = poisonMetadata(Object.assign(new Error('unused'), {
        name: 'StoreError', code: 'TASK_NOT_FOUND',
      }), metadataReads);
      const injectedObservations = [];
      for (const [error, code] of [
        [nominal, 'TASK_NOT_FOUND'], [accessor, 'TASKS_STORE_UNAVAILABLE'],
        [foreign, 'TASKS_STORE_UNAVAILABLE'],
      ]) {
        selectedError = error;
        const beforeReads = transport.requests.length, beforeCalls = injectedCalls;
        const response = await errorSession.call(TOOL, { taskId: 'fixture-task' });
        assertError(response, code);
        assert.equal(injectedCalls - beforeCalls, 1);
        assert.equal(transport.requests.length, beforeReads);
        assert.deepEqual(metadataReads, []);
        injectedObservations.push({ neutralBytes: response.neutralBytes, frameBytes: response.frameBytes });
      }

      // Capture actual negotiated values before close can clear client state.
      const negotiated = { era: session.negotiatedEra, version: session.protocolVersion,
        sourceEra: sourceSession.negotiatedEra, sourceVersion: sourceSession.protocolVersion,
        errorEra: errorSession.negotiatedEra, errorVersion: errorSession.protocolVersion };
      await errorSession.close();
      await sourceSession.close();
      await session.close();
      assert.equal(transport.requests.length, requests.reduce((sum, item) => sum + item.reads, 0));
      assert.ok(transport.requests.every(request => request.op === 'metadata'));
      assert.deepEqual(transport.forbidden, []);
      assert.deepEqual(io.forbidden, []);
      assert.ok(io.dbMetadataChecks > 0);
      assert.equal(injectedCalls, 3);
      io.restore();
      transport.restore();
      assert.deepEqual(f.data, beforeData, 'All owned in-memory tasks, resources and ledger are restored.');
      // Read-only SQLite may update its exact WAL-index cache, but the database,
      // existing WAL, task data and every unrelated file remain unchanged.
      assertSqliteReadOnlyTree(beforeTree, tree(f.root), { root: f.root, dbPath: f.dbPath });
      assert.deepEqual(snapshotSqliteAuthority(f.dbPath, PROJECT), f.authorityBefore,
        'No stored task, resource, event, receipt or authority metadata changed.');
      t.diagnostic('TASK_SHOW_MCP_WIRE ' + JSON.stringify({
        ...negotiated, mainToolCalls: requests.length, reads: transport.requests.length,
        preReadRefusals: requests.filter(item => item.reads === 0).length,
        injectedReaderCalls: injectedCalls, dbPathMetadataChecks: io.dbMetadataChecks,
        nativeExecutions: 0, forbiddenOperations: transport.forbidden.length,
        maxNeutralBytes: Math.max(...requests.map(item => item.neutralBytes),
          ...injectedObservations.map(item => item.neutralBytes)),
        maxFrameBytes: Math.max(...requests.map(item => item.frameBytes),
          ...injectedObservations.map(item => item.frameBytes)),
      }));
    });
}
