import test from 'node:test';
import assert from 'node:assert/strict';
import { createExecutionContext, remainingExecutionMs } from '../src/execution-context.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createReadOnlyServer, MCP_APPLICATION_RESULT_BYTES } from '../src/mcp-server.mjs';
import { projectInventory } from '../src/inventory.mjs';
import { runCLI } from '../src/cli.mjs';
import { ShiftError } from '../src/errors.mjs';
import { VERSION } from '../src/version.mjs';

const STATES = ['open', 'in_progress', 'waiting', 'blocked', 'awaiting_author', 'completed', 'cancelled'];
const ACTOR = { sessionUuid: '3bb9c381-c157-4f1f-8e4c-3170caf0ae44', name: 'Task list fixture' };
const PRIVATE_MARKER = 'SYNTHETIC_PRIVATE_TASK_DATA';
const SOURCE_TOOLS = ['shift_doctor', 'shift_source_read', 'shift_source_list', 'shift_source_find', 'shift_source_paths'];
const ORDINARY_TOOLS = [...SOURCE_TOOLS, 'shift_roles_list', 'shift_roles_show', 'shift_roles_next',
  'shift_usage_status', 'shift_usage_summary', 'shift_usage_page', 'shift_usage_compare', 'shift_tasks_list', 'shift_agents_census', 'shift_game_capabilities', 'shift_tasks_show', 'shift_requests_show', 'shift_history', 'shift_command_check', 'shift_deployments', 'shift_tasks_next', 'shift_tasks_acceptance', 'shift_tasks_text', 'shift_details_show'];
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');

function fixture() {
  const parent = process.env.NOMERA_SHIFT_TEST_TMP_ROOT || os.tmpdir();
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-task-list-mcp-')));
  const projectRoot = path.join(root, 'ordinary');
  const sourceRoot = path.join(root, 'source-only');
  fs.mkdirSync(path.join(projectRoot, '.nomera-shift'), { recursive: true });
  fs.mkdirSync(path.join(sourceRoot, '.nomera-shift'), { recursive: true });
  const helperPath = path.join(root, 'synthetic-helper.exe');
  const helperBytes = Buffer.from('Synthetic locator only; never execute this file.\n');
  fs.writeFileSync(helperPath, helperBytes, { flag: 'wx' });
  const helperSha256 = createHash('sha256').update(helperBytes).digest('hex');
  const profile = {
    schemaVersion: 1, projectId: 'task-list-mcp-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath, helperSha256 },
    artifactRoots: ['absent-artifact-root'],
    roles: [{ id: 'reviewer', capacity: 1 }],
  };
  const profileFile = path.join(projectRoot, '.nomera-shift', 'profile.json');
  const profileBytes = Buffer.from(JSON.stringify(profile) + '\n');
  fs.writeFileSync(profileFile, profileBytes, { flag: 'wx' });
  fs.writeFileSync(path.join(sourceRoot, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, kind: 'source-only', projectId: 'source-only-list-fixture',
    sourceRead: { files: ['permitted.txt'] },
  }) + '\n', { flag: 'wx' });
  return { root, projectRoot, sourceRoot, profile, profileFile, profileBytes, helperPath, helperSha256,
    dbPath: path.join(projectRoot, '.nomera-shift', 'coordination.sqlite') };
}

function guardSubprocesses() {
  const calls = [];
  const methods = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const originals = new Map(methods.map(name => [name, childProcess[name]]));
  for (const name of methods) childProcess[name] = () => {
    calls.push(name);
    throw new Error('An MCP task-list fixture attempted a subprocess.');
  };
  syncBuiltinESMExports();
  return { calls, restore() {
    for (const [name, method] of originals) childProcess[name] = method;
    syncBuiltinESMExports();
  } };
}

async function withoutProjectReads(f, operation) {
  const reads = [];
  const originals = new Map(['lstatSync', 'statSync', 'readFileSync'].map(name => [name, fs[name]]));
  for (const [name, original] of originals) fs[name] = function (file, ...args) {
    const absolute = typeof file === 'string' ? path.resolve(file) : null;
    if (absolute && (absolute.toLowerCase() === f.root.toLowerCase() ||
        absolute.toLowerCase().startsWith(f.root.toLowerCase() + path.sep))) {
      reads.push({ name, file: absolute });
      throw new Error('Invalid input reached project or helper I/O.');
    }
    return original.call(fs, file, ...args);
  };
  syncBuiltinESMExports();
  try {
    await operation();
    assert.deepEqual(reads, [], 'Invalid input must be refused before project/helper I/O.');
  } finally {
    for (const [name, original] of originals) fs[name] = original;
    syncBuiltinESMExports();
  }
}

async function deadline(promise, milliseconds = 15000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('MCP task-list fixture operation timed out.')), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

async function connect(root, era, inventoryReader) {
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
  // The official serving entry selects the actual codec. A bare factory Server
  // with an unclassified InMemoryTransport remains legacy in the pinned SDK.
  const serving = await serveStdio(() => createReadOnlyServer({
    projectPath: root, env: {}, inventoryReader,
  }), { transport: serverWire });
  const options = { capabilities: {} };
  if (era === 'modern') options.versionNegotiation = { mode: { pin: '2026-07-28' } };
  const client = new Client({ name: 'task-list-inmemory-consumer', version: '1' }, options);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { await deadline(client.close()); }
    finally {
      try { await deadline(serving.close()); }
      finally { await wire.close(); await serverWire.close(); }
    }
  };
  try {
    await deadline(client.connect(observed));
    assert.equal(client.getProtocolEra(), era);
    let protocolVersion;
    if (era === 'modern') {
      // Modern uses server/discover and per-message metadata, not initialize.
      const discovery = outgoing.find(message => message.method === 'server/discover');
      assert.ok(discovery, 'Observe the official Client discovery request.');
      assert.equal(discovery.params?._meta?.['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
      const discovered = incoming.find(message => message.id === discovery.id);
      assert.ok(discovered?.result, 'Observe the matching discovery reply.');
      assert.equal(discovered.error, undefined);
      assert.ok(discovered.result.supportedVersions.includes('2026-07-28'));
      assert.equal(discovered.result.resultType, 'complete');
      assert.deepEqual(discovered.result._meta?.['io.modelcontextprotocol/serverInfo'],
        { name: 'nomera-shift-mcp', version: VERSION });
      protocolVersion = client.getNegotiatedProtocolVersion();
      assert.equal(protocolVersion, '2026-07-28');
      assert.equal(outgoing.some(message => message.method === 'initialize'), false);
    } else {
      const initialization = incoming.find(message => message.result?.serverInfo &&
        typeof message.result.protocolVersion === 'string');
      assert.ok(initialization, 'Observe the actual initialize reply.');
      assert.equal(initialization.result.protocolVersion, era === 'modern' ? '2026-07-28' : '2025-11-25');
      assert.deepEqual(initialization.result.serverInfo, { name: 'nomera-shift-mcp', version: VERSION });
      protocolVersion = initialization.result.protocolVersion;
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
      assert.ok(bytes(neutral) <= MCP_APPLICATION_RESULT_BYTES);
      assert.ok(bytes(frame) <= 2048, 'The observed complete frame with its actual ID must fit.');
      return { payload: JSON.parse(raw.content[0].text), frame, neutral, neutralBytes: bytes(neutral) };
    };
    const call = async (name, argumentsValue = {}) => {
      const start = incoming.length;
      const result = await deadline(client.callTool({ name, arguments: argumentsValue }));
      const frame = incoming.slice(start).findLast(message => Array.isArray(message.result?.content));
      assert.ok(frame, 'The official transport must deliver a tools/call reply.');
      assert.deepEqual(result.content, frame.result.content);
      assert.equal(result.isError ?? false, frame.result.isError ?? false);
      return inspect(frame);
    };
    const callWithId = async (name, args, id, { rawFrame = false } = {}) => {
      // One ordinary request on the same official transport observes an escaped
      // ID. The official Client still owns negotiation and the normal calls.
      const pending = new Promise(resolve => { manual.set(id, resolve); });
      try {
        let request = { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } };
        if (era === 'modern') {
          // Preserve the actual Client's revision/client metadata on this same
          // escaped-ID vector; a metadata-free modern request is invalid.
          const template = outgoing.findLast(message => message.method === 'tools/call');
          assert.ok(template?.params?._meta, 'Retain an official modern tools/call request.');
          request = { ...structuredClone(template), id,
            params: { ...structuredClone(template.params), name, arguments: args } };
          assert.deepEqual(request.params._meta, template.params._meta);
          assert.equal(request.params._meta['io.modelcontextprotocol/protocolVersion'],
            client.getNegotiatedProtocolVersion());
          assert.deepEqual(request.params._meta['io.modelcontextprotocol/clientInfo'],
            { name: 'task-list-inmemory-consumer', version: '1' });
        }
        await observed.send(request);
        const frame = await deadline(pending);
        assert.equal(frame.id, id);
        return rawFrame ? frame : inspect(frame);
      } finally { manual.delete(id); }
    };
    const catalogue = async () => {
      const tools = [];
      let cursor;
      let count = 0;
      do {
        assert.ok(count++ < ORDINARY_TOOLS.length, 'The finite catalogue must terminate.');
        const page = await deadline(client.listTools(cursor === undefined ? {} : { cursor }));
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return tools;
    };
    return { call, callWithId, catalogue, close, protocolVersion };
  } catch (error) {
    await close();
    throw error;
  }
}

test('post-release role advice preserves the vacant generation for a fresh claimant on both transports', async t => {
  const { openStore } = await import('../src/store.mjs');
  const f = fixture(), root = f.projectRoot, at = Date.now();
  const taskId = 'post-release', roleId = 'reviewer';
  const actor = { sessionUuid: 'ca873285-f0e2-4c2c-9b8c-58943182da14', name: 'Second fixture holder' };
  const sessions = [];
  let store;
  t.after(async () => {
    try { await Promise.all(sessions.map(s => s.close())); }
    finally {
      try { store?.close(); }
      finally { fs.rmSync(f.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    }
  });
  store = openStore({ adapter: 'sqlite', dbPath: f.dbPath, projectId: f.profile.projectId,
    roles: f.profile.roles, initialize: true, now: () => at, leaseMs: 3600000 });
  store.createTask({ id: taskId, role: roleId, title: 'Voluntary release', acceptance: 'Use the observed generation.' },
    { actor: ACTOR, requestId: 'create-release' });
  const first = store.getTask(taskId);
  store.claimTask(taskId, {}, { actor: ACTOR, requestId: 'claim-release', expectedRevision: first.revision,
    assignmentId: null, assignmentGeneration: first.assignmentGeneration });
  const old = store.getTask(taskId);
  const fence = { actor: ACTOR, expectedRevision: old.revision,
    assignmentId: old.assignment.id, assignmentGeneration: old.assignmentGeneration };
  store.renewTask(taskId, { progress: 'First holder.', evidence: 'fixture' }, {
    ...fence, requestId: 'renew-release', expectedRenewalNumber: old.assignment.renewalNumber,
  });
  assert.equal(store.getTask(taskId).assignment.renewalNumber, 1);
  store.releaseTask(taskId, { reason: 'Handing off.', nextAction: 'Start a fresh lease.' },
    { ...fence, requestId: 'give-up' });
  const vacant = store.getTask(taskId);
  assert.equal(vacant.assignment, null);
  assert.equal(vacant.assignmentGeneration, old.assignmentGeneration + 1);
  const cli = async (...args) => {
    const env = { NOMERA_SHIFT_SESSION_ID: actor.sessionUuid, NOMERA_SHIFT_AGENT: actor.name };
    const reply = await runCLI([...args, '--project', root], { cwd: root, env });
    assert.equal(reply.exitCode, 0, reply.output);
    return JSON.parse(reply.output).task;
  };
  function check(task, expected) {
    assert.equal(task?.id, taskId);
    assert.equal(task.revision, expected.revision);
    assert.equal(task.assignmentGeneration ?? task.generation, expected.assignmentGeneration);
    if (expected.assignment === null) assert.equal(task.assignment, null);
    else {
      assert.equal(task.assignment.id, expected.assignment.id);
      assert.equal(task.assignment.renewalNumber, 0);
    }
  }
  for (const era of ['legacy', 'modern']) sessions.push(await connect(root, era));
  const read = async (s, name, args) => (await s.call('shift_' + name, args)).payload;
  check(await cli('task', 'show', taskId), vacant);
  check(await cli('task', 'next', '--role', roleId), vacant);
  check(await cli('role', 'next', '--role', roleId), vacant);
  let observed;
  for (const session of sessions) {
    check(await read(session, 'tasks_show', { taskId }), vacant);
    check((await read(session, 'tasks_next', { role: roleId })).task, vacant);
    const { selection } = await read(session, 'roles_next', { actor });
    assert.equal(selection.action, 'claim');
    assert.equal(selection.assignmentId, null);
    assert.equal(selection.taskId, taskId);
    assert.equal(selection.expectedRevision, vacant.revision);
    assert.equal(selection.assignmentGeneration, vacant.assignmentGeneration);
    assert.equal(Object.hasOwn(selection, 'renewalNumber'), false);
    observed = selection;
  }
  store.claimTask(observed.taskId, {}, {
    actor, requestId: 'fresh-claim', expectedRevision: observed.expectedRevision,
    assignmentId: observed.assignmentId, assignmentGeneration: observed.assignmentGeneration,
  });
  const fresh = store.getTask(taskId);
  assert.notEqual(fresh.assignment.id, old.assignment.id);
  assert.equal(fresh.assignmentGeneration, vacant.assignmentGeneration + 1);
  assert.equal(fresh.assignment.holder.sessionUuid, actor.sessionUuid);
  assert.equal(fresh.assignment.renewalNumber, 0);
  check(await cli('task', 'show', taskId), fresh);
  check(await cli('role', 'next', '--role', roleId), fresh);
  check(await cli('task', 'next', '--role', roleId), fresh);
  for (const session of sessions) {
    check(await read(session, 'tasks_show', { taskId }), fresh);
    assert.equal((await read(session, 'tasks_next', { role: roleId })).task, null);
    const { selection } = await read(session, 'roles_next', { actor });
    assert.equal(selection.action, 'continue');
    assert.equal(selection.assignmentId, fresh.assignment.id);
    assert.equal(selection.assignmentGeneration, fresh.assignmentGeneration);
    assert.equal(selection.renewalNumber, 0);
  }
});

function assertError(observation, code) {
  assert.equal(observation.frame.result.isError, true);
  assert.deepEqual(Object.keys(observation.payload).sort(), ['error', 'ok']);
  assert.equal(observation.payload.ok, false);
  assert.deepEqual(Object.keys(observation.payload.error).sort(), ['code', 'message']);
  assert.equal(observation.payload.error.code, code);
  assert.equal(typeof observation.payload.error.message, 'string');
  assert.equal(JSON.stringify(observation.payload).includes(PRIVATE_MARKER), false);
}

function tree(root) {
  const rows = [];
  function walk(directory, relative = '') {
    for (const name of fs.readdirSync(directory).sort()) {
      const absolute = path.join(directory, name);
      const entry = relative ? relative + '/' + name : name;
      const stat = fs.lstatSync(absolute);
      assert.equal(stat.isSymbolicLink(), false);
      if (stat.isDirectory()) {
        rows.push({ path: entry, type: 'directory' });
        walk(absolute, entry);
      } else {
        assert.equal(stat.isFile(), true);
        const bytes = fs.readFileSync(absolute);
        rows.push({ path: entry, type: 'file', bytes: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex') });
      }
    }
  }
  walk(root);
  return rows;
}

function sourceFixture(f, count) {
  const entries = [];
  for (let index = 0; index < count; index += 1) {
    const id = 'card-' + String(index).padStart(3, '0');
    entries.push([id, {
      nativeRevision: String(index + 1),
      task: {
        id, projectId: f.profile.projectId, revision: index + 1,
        title: 'Current card ' + index, state: STATES[index % STATES.length],
        role: 'reviewer', resource: 'fixture-resource',
        assignment: { holder: { sessionUuid: ACTOR.sessionUuid, name: PRIVATE_MARKER } },
        acceptance: { criterion: PRIVATE_MARKER },
        source: 'fixture://' + PRIVATE_MARKER,
        comments: [{ text: PRIVATE_MARKER }],
        futureExtension: { reference: 'fixture://' + PRIVATE_MARKER },
      },
    }]);
  }
  return {
    projectId: f.profile.projectId, authorityPath: f.dbPath,
    tasks: new Map(entries.reverse()),
    resources: new Map([['fixture-resource', {
      resourceId: 'fixture-resource', nativeRevision: '90',
      record: { resourceId: 'fixture-resource', privateField: PRIVATE_MARKER },
    }]]),
    ledger: { seq: 42, nativeRevision: '91' },
  };
}

function assertMetadata(page, source, expectedOffset) {
  assert.equal(page.ok, true);
  assert.equal(page.kind, 'task-list');
  assert.equal(page.projectId, source.projectId);
  assert.match(page.authorityId, /^[a-f0-9]{64}$/);
  assert.match(page.snapshotId, /^[a-f0-9]{64}$/);
  assert.equal(page.total, source.tasks.size);
  assert.equal(page.offset, expectedOffset);
  assert.equal(page.returned, page.tasks.length);
  assert.equal(page.nextOffset,
    expectedOffset + page.returned < page.total ? expectedOffset + page.returned : null);
  assert.deepEqual(Object.keys(page).sort(), [
    'ok', 'kind', 'projectId', 'authorityId', 'snapshotId', 'total',
    'offset', 'returned', 'nextOffset', 'countsByState', 'tasks',
  ].sort());
  const counts = Object.fromEntries(STATES.map(state => [state, 0]));
  for (const { task } of source.tasks.values()) counts[task.state] += 1;
  assert.deepEqual(page.countsByState, counts);
  for (const row of page.tasks) {
    const task = source.tasks.get(row.id)?.task;
    assert.ok(task, 'Every complete returned ID must identify an actual task.');
    assert.deepEqual(Object.keys(row).sort(),
      ['id', 'revision', 'state', 'titlePreview', 'titleTruncated'].sort());
    assert.equal(row.revision, task.revision);
    assert.equal(row.state, task.state);
    assert.equal(typeof row.titlePreview, 'string');
    assert.equal(typeof row.titleTruncated, 'boolean');
    assert.ok(Buffer.byteLength(row.titlePreview, 'utf8') <= 256);
    assert.ok(Buffer.byteLength(JSON.stringify(row.titlePreview), 'utf8') <= 512);
    assert.equal(Buffer.from(row.titlePreview, 'utf8').toString('utf8'), row.titlePreview);
    if (row.titleTruncated) {
      assert.notEqual(row.titlePreview, task.title);
      assert.ok(row.titlePreview === '' || row.titlePreview.endsWith('\u2026'));
      assert.ok(task.title.startsWith(row.titlePreview === '' ? '' : row.titlePreview.slice(0, -1)));
    } else assert.equal(row.titlePreview, task.title);
  }
  const encoded = JSON.stringify(page);
  for (const forbidden of [PRIVATE_MARKER, source.authorityPath, 'nativeRevision',
    'acceptance', 'comments', 'futureExtension', 'detail', 'requestId']) {
    assert.equal(encoded.includes(forbidden), false, 'Unexpected inventory field or private value: ' + forbidden);
  }
}

for (const era of ['legacy', 'modern']) {
  test(era + ' MCP task inventory preserves bounded metadata and read-only authority scope',
    { timeout: 60000 }, async t => {
      const f = fixture();
      const subprocesses = guardSubprocesses();
      const sessions = [];
      const calls = [];
      const state = { source: sourceFixture(f, 18), fault: null };
      for (const [id, entry] of state.source.tasks) {
        const index = Number(id.slice(-3));
        entry.task.title = index < 4 ? 'Short current card ' + index
          : index % 2 ? ('Ø\u{1f600}\r\n"\\').repeat(100) : '\u0000'.repeat(500);
      }
      const originalSource = structuredClone(state.source);
      const originalTree = tree(f.root);
      const reader = (settings, page) => {
        calls.push({ settings: { ...settings }, page: { ...page } });
        const { operationContext, cleanupDetails, ...scope } = settings;
        assert.equal(typeof cleanupDetails, 'function', 'Read-only inventory carries the lazy cleanup capability without invoking it.');
        assert.equal(createExecutionContext({ operationContext }), operationContext,
          'The reader receives the existing shared operation context without renewing it.');
        const remaining = remainingExecutionMs(operationContext);
        assert.ok(remaining >= 0 && remaining <= 60000);
        assert.ok(remainingExecutionMs(operationContext) <= remaining);
        assert.deepEqual(scope, {
          kind: undefined, adapter: 'sqlite', dbPath: f.dbPath, projectId: f.profile.projectId,
        });
        if (state.fault !== null) throw state.fault;
        return projectInventory(state.source, page);
      };
      try {
        const session = await connect(f.projectRoot, era, reader);
        sessions.push(session);
        assert.equal(calls.length, 0, 'Startup and negotiation must not read task inventory.');
        const tools = await session.catalogue();
        assert.deepEqual(tools.map(tool => tool.name), ORDINARY_TOOLS);
        assert.ok(tools.every(tool => tool.annotations.readOnlyHint === true));
        const definition = tools.find(tool => tool.name === 'shift_tasks_list');
        assert.equal(definition.inputSchema.additionalProperties, false);
        assert.deepEqual(Object.keys(definition.inputSchema.properties).sort(),
          ['compact', 'limit', 'literal', 'offset', 'resource', 'role', 'runId', 'snapshotId', 'state']);
        assert.deepEqual(definition.inputSchema.properties.state.enum, STATES);
        assert.equal(definition.inputSchema.properties.role.maxLength, 200);
        assert.equal(definition.inputSchema.properties.resource.maxLength, 128);
        assert.equal(definition.inputSchema.properties.offset.maximum, Number.MAX_SAFE_INTEGER);
        assert.equal(definition.inputSchema.properties.limit.default, 25);
        assert.equal(calls.length, 0);

        const query = async (input = {}, code, expectedCalls = 1) => {
          const before = calls.length;
          const result = await session.call('shift_tasks_list', input);
          assert.equal(calls.length - before, expectedCalls, 'One request must use exactly one injected snapshot reader.');
          if (code) assertError(result, code);
          return result;
        };
        await withoutProjectReads(f, async () => {
          for (const [input, code] of [
            [{ offset: 1 }, 'INVENTORY_SNAPSHOT_REQUIRED'],
            [{ offset: -1 }, 'MCP_INPUT_INVALID'],
            [{ offset: Number.MAX_SAFE_INTEGER + 1 }, 'MCP_INPUT_INVALID'],
            [{ limit: 0 }, 'MCP_INPUT_INVALID'],
            [{ limit: 101 }, 'MCP_INPUT_INVALID'],
            [{ compact: 'true' }, 'MCP_INPUT_INVALID'],
            [{ all: true }, 'MCP_INPUT_INVALID'],
            [{ snapshotId: '' }, 'MCP_INPUT_INVALID'],
            [{ project: f.projectRoot }, 'MCP_INPUT_INVALID'],
            [{ actor: ACTOR }, 'MCP_INPUT_INVALID'],
            [{ state: 'Open' }, 'MCP_INPUT_INVALID'],
          ]) await query(input, code, 0);
        });

        const firstObservation = await query();
        const first = firstObservation.payload;
        assertMetadata(first, state.source, 0);
        assert.deepEqual(calls.at(-1).page, { offset: 0, limit: 25 });
        assert.ok(first.returned > 0 && first.returned < state.source.tasks.size);
        const replay = await query();
        assert.deepEqual(replay.payload, first);
        const compact = (await query({ compact: true, limit: 100 })).payload;
        assert.deepEqual(compact.columns, ['id', 'state', 'revision']);
        assert.equal(compact.snapshotId, first.snapshotId);
        assert.ok(compact.returned > first.returned);
        assert.deepEqual(compact.tasks, [...state.source.tasks.keys()].sort().slice(0, compact.returned)
          .map(id => { const { task } = state.source.tasks.get(id); return [id, task.state, task.revision]; }));
        assert.equal(JSON.stringify(compact).includes(PRIVATE_MARKER), false);

        const escapedId = 'task-id-' + 'Q"\\'.repeat(100) + '-x';
        assert.equal(Buffer.byteLength(JSON.stringify(escapedId), 'utf8'), 512);
        const beforeLongId = calls.length;
        const withId = await session.callWithId('shift_tasks_list', {}, escapedId);
        assert.equal(calls.length - beforeLongId, 1);
        assertMetadata(withId.payload, state.source, 0);
        assert.ok(withId.payload.returned > 0 && withId.payload.returned < first.returned,
          'An escaped caller ID must reduce this page rather than exceed the wire budget.');
        const modernEnvelope = {
          jsonrpc: '2.0', id: escapedId, result: { ...withId.neutral, resultType: 'complete',
            _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'nomera-shift-mcp', version: VERSION } } },
        };
        assert.ok(bytes(modernEnvelope) <= 2048, 'Both eras use the conservative current modern allowance.');

        const oversizedId = 'task-id-' + 'Q"\\'.repeat(200);
        assert.equal(Buffer.byteLength(JSON.stringify(oversizedId), 'utf8'), 1010);
        const beforeOversizedId = calls.length;
        await withoutProjectReads(f, async () => {
          const refused = await session.callWithId('shift_tasks_list', {}, oversizedId, { rawFrame: true });
          assert.equal(refused.jsonrpc, '2.0');
          assert.equal(refused.id, oversizedId);
          assert.equal(refused.error?.code, -32600);
          assert.equal(Object.hasOwn(refused, 'result'), false);
          assert.ok(bytes(refused) <= 2048, 'The protocol refusal must remain a bounded complete frame.');
        });
        assert.equal(calls.length, beforeOversizedId);

        const collected = [...first.tasks];
        let offset = first.nextOffset, steps = 0;
        while (offset !== null) {
          assert.ok(steps++ < state.source.tasks.size);
          const limit = [1, 7, 100][steps % 3];
          const observation = await query({ offset, limit, snapshotId: first.snapshotId });
          const page = observation.payload;
          assertMetadata(page, state.source, offset);
          assert.equal(page.snapshotId, first.snapshotId);
          assert.equal(page.authorityId, first.authorityId);
          assert.ok(page.returned > 0 && page.returned <= limit);
          collected.push(...page.tasks);
          offset = page.nextOffset;
        }
        assert.deepEqual(collected.map(row => row.id), [...state.source.tasks.keys()].sort());
        assert.deepEqual(new Set(collected.map(row => row.state)), new Set(STATES));
        assert.ok(collected.some(row => row.titleTruncated));
        assert.ok(collected.some(row => !row.titleTruncated));
        const end = await query({ offset: state.source.tasks.size, snapshotId: first.snapshotId });
        assertMetadata(end.payload, state.source, state.source.tasks.size);
        assert.deepEqual(end.payload.tasks, []);
        assert.equal(end.payload.nextOffset, null);
        await query({ offset: state.source.tasks.size + 1, snapshotId: first.snapshotId }, 'INVENTORY_PAGE_INVALID');
        await query({ offset: Number.MAX_SAFE_INTEGER, snapshotId: first.snapshotId }, 'INVENTORY_PAGE_INVALID');
        await query({ offset: 1, snapshotId: 'not-a-hash' }, 'INVENTORY_SNAPSHOT_CHANGED');
        assert.deepEqual(state.source, originalSource);

        // A private change beyond the delivered prefix still invalidates the
        // existing native snapshot; its content must never enter the response.
        state.source.tasks.get('card-017').task.comments.push({ text: PRIVATE_MARKER + '-changed' });
        await query({ offset: first.nextOffset, snapshotId: first.snapshotId }, 'INVENTORY_SNAPSHOT_CHANGED');
        await query({ snapshotId: first.snapshotId }, 'INVENTORY_SNAPSHOT_CHANGED');
        state.source = sourceFixture(f, 0);
        const empty = await query();
        assertMetadata(empty.payload, state.source, 0);
        assert.deepEqual(empty.payload.tasks, []);
        assert.equal(empty.payload.nextOffset, null);

        state.source = sourceFixture(f, 1);
        state.source.ledger.seq = -1;
        await query({}, 'INVENTORY_SOURCE_INVALID');
        state.source = sourceFixture(f, 1);
        const wide = state.source.tasks.get('card-000');
        const wideId = 'wide-' + '\u0001'.repeat(195);
        wide.task.id = wideId;
        state.source.tasks = new Map([[wideId, wide]]);
        await query({}, 'MCP_OUTPUT_TOO_LARGE');

        state.source = sourceFixture(f, 1);
        let codeGetterCalls = 0;
        const accessorError = Object.create(ShiftError.prototype);
        Object.defineProperty(accessorError, 'code', { get() {
          codeGetterCalls++;
          throw new Error(PRIVATE_MARKER);
        } });
        state.fault = accessorError;
        await query({}, 'TASKS_STORE_UNAVAILABLE');
        assert.equal(codeGetterCalls, 0);
        let prototypeCalls = 0;
        state.fault = new Proxy({}, { getPrototypeOf() {
          prototypeCalls++;
          throw new Error(PRIVATE_MARKER);
        } });
        await query({}, 'TASKS_STORE_UNAVAILABLE');
        assert.ok(prototypeCalls > 0);
        state.fault = { name: 'ShiftError', code: 'INVENTORY_PAGE_INVALID', message: PRIVATE_MARKER };
        await query({}, 'TASKS_STORE_UNAVAILABLE');
        state.fault = null;

        // A running ordinary instance cannot turn into a source-only authority
        // reader after an atomic policy change.
        try {
          const replacement = f.profileFile + '.next';
          fs.writeFileSync(replacement, JSON.stringify({
            schemaVersion: 1, kind: 'source-only', projectId: f.profile.projectId,
            sourceRead: { files: ['permitted.txt'] },
          }) + '\n', { flag: 'wx' });
          fs.renameSync(replacement, f.profileFile);
          await query({}, 'MCP_PROJECT_CHANGED', 0);
        } finally { fs.writeFileSync(f.profileFile, f.profileBytes); }

        let sourceOnlyCalls = 0;
        const sourceOnly = await connect(f.sourceRoot, era, () => {
          sourceOnlyCalls++;
          throw new Error('Source-only must never read task authority.');
        });
        sessions.push(sourceOnly);
        assert.deepEqual((await sourceOnly.catalogue()).map(tool => tool.name), SOURCE_TOOLS);
        await withoutProjectReads(f, async () => {
          assertError(await sourceOnly.call('shift_tasks_list', {}), 'MCP_TOOL_NOT_FOUND');
        });
        assert.equal(sourceOnlyCalls, 0);
        for (const connection of sessions) await connection.close();
        assert.deepEqual(tree(f.root), originalTree, 'The own fixture and pinned fake helper must remain unchanged.');
        assert.equal(fs.existsSync(f.dbPath), false);
        assert.equal(fs.existsSync(path.join(f.projectRoot, '.nomera-shift', 'details')), false);
        assert.deepEqual(subprocesses.calls, []);
        t.diagnostic(JSON.stringify({ era, protocolVersion: session.protocolVersion,
          inventoryCalls: calls.length, nativeHelperCalls: 0, fixtureUnchanged: true }));
      } finally {
        try {
          for (const connection of sessions.reverse()) await connection.close();
        } finally {
          subprocesses.restore();
          fs.rmSync(f.root, { recursive: true, force: true });
          assert.equal(fs.existsSync(f.root), false);
        }
      }
    });
}


for (const transport of ['cli', 'legacy', 'modern']) {
  test(transport + ' task inventory preserves observed renewal numbers across compact pages', async t => {
    const f = fixture(), source = sourceFixture(f, 18);
    let session;
    t.after(async () => {
      try { if (session) await session.close(); }
      finally { fs.rmSync(f.root, { recursive: true, force: true }); }
    });
    const expected = [];
    for (const [id, { task }] of [...source.tasks].reverse()) {
      const i = Number(id.slice(-3)), n = [null, undefined, 0, 52, Number.MAX_SAFE_INTEGER][i % 5];
      task.state = n === null ? 'open' : 'in_progress';
      task.title = ('Ø\u{1f600}"\\' + i).repeat(100);
      task.assignment = n === null ? null : { ...task.assignment, id: 'held-' + i, generation: 3,
        progress: PRIVATE_MARKER, ...(n === undefined ? {} : { renewalNumber: n }) };
      expected.push([id, n ?? undefined]);
    }
    const before = structuredClone(source);
    const read = (_, page) => projectInventory(source, page);
    if (transport !== 'cli') session = await connect(f.projectRoot, transport, read);
    let offset = 0, snapshotId;
    const seen = [];
    do {
      let page;
      if (session) {
        page = (await session.call('shift_tasks_list', offset ? { offset, snapshotId } : {})).payload;
      } else {
        const args = ['task', 'list', '--project', f.projectRoot];
        if (offset) args.push('--offset', String(offset), '--snapshot-id', snapshotId);
        const reply = await runCLI(args, { cwd: f.projectRoot, env: {}, readTaskInventory: read });
        assert.equal(reply.exitCode, 0, reply.output);
        assert.ok(Buffer.byteLength(reply.output) <= 2048);
        page = JSON.parse(reply.output);
      }
      snapshotId ??= page.snapshotId;
      assert.equal(page.snapshotId, snapshotId);
      assert.equal(page.offset, seen.length);
      assert.ok(page.returned > 0 && page.returned < source.tasks.size);
      assert.equal(JSON.stringify(page).includes(PRIVATE_MARKER), false);
      for (const row of page.tasks) seen.push([row.id, row.renewalNumber]);
      offset = page.nextOffset;
      assert.ok(offset === null || offset === seen.length);
    } while (offset !== null);
    assert.deepEqual(seen, expected);
    assert.deepEqual(source, before);
  });
}

for (const era of ['legacy', 'modern']) {
  test(era + ' MCP discovers known runs and related cards with filter-bound continuation', async t => {
    const f = fixture(), subprocesses = guardSubprocesses();
    let session;
    t.after(async () => {
      try { if (session) await session.close(); }
      finally {
        subprocesses.restore();
        fs.rmSync(f.root, { recursive: true, force: true });
      }
    });
    const source = sourceFixture(f, 18);
    source.tasks.get('card-000').task.title = 'pilot4 withdrawn original';
    source.tasks.get('card-001').task.title = 'pilot4 corrected delivery';
    source.tasks.get('card-000').task.run = { runId: 'retained-run-1', state: 'running' };
    source.tasks.get('card-001').task.runHistory = [{ runId: 'retained-run-1', state: 'completed' }];
    source.tasks.get('card-002').task.comments.push({ text: 'pilot4 retained-run-1' });
    const originalSource = structuredClone(source), originalTree = tree(f.root), calls = [];
    session = await connect(f.projectRoot, era, (settings, page) => {
      calls.push({ settings, page });
      return projectInventory(source, page);
    });
    const definition = (await session.catalogue()).find(tool => tool.name === 'shift_tasks_list');
    assert.equal(definition.inputSchema.properties.literal.type, 'string');
    assert.equal(definition.inputSchema.properties.runId.type, 'string');
    const first = (await session.call('shift_tasks_list', { literal: 'pilot4', limit: 1 })).payload;
    assert.equal(first.total, 2);
    assert.equal(first.sourceTotal, 18);
    assert.deepEqual(first.filters, ['literal']);
    assert.deepEqual(first.tasks.map(row => row.id), ['card-000']);
    const second = (await session.call('shift_tasks_list', {
      literal: 'pilot4', offset: first.nextOffset, snapshotId: first.snapshotId,
    })).payload;
    assert.deepEqual(second.tasks.map(row => row.id), ['card-001']);
    assert.equal(second.nextOffset, null);
    assertError(await session.call('shift_tasks_list', {
      literal: 'pilot', snapshotId: first.snapshotId,
    }), 'INVENTORY_SNAPSHOT_CHANGED');
    const run = (await session.call('shift_tasks_list', { runId: 'retained-run-1' })).payload;
    assert.deepEqual(run.tasks.map(row => [row.id, row.runMatch]), [
      ['card-000', 'current'], ['card-001', 'history'],
    ]);
    const combined = (await session.call('shift_tasks_list', {
      literal: 'corrected', runId: 'retained-run-1',
    })).payload;
    assert.deepEqual(combined.tasks.map(row => row.id), ['card-001']);
    const none = (await session.call('shift_tasks_list', { literal: PRIVATE_MARKER })).payload;
    assert.equal(none.total, 0);
    assert.equal(JSON.stringify(none).includes(PRIVATE_MARKER), false);
    const count = calls.length;
    await withoutProjectReads(f, async () => {
      for (const key of ['literal', 'runId']) {
        for (const value of ['   ', '\u0001', '\ud800', 'Ø'.repeat(101)]) {
          assertError(await session.call('shift_tasks_list', { [key]: value }), 'INVENTORY_FILTER_INVALID');
        }
        assertError(await session.call('shift_tasks_list', { [key]: {} }), 'MCP_INPUT_INVALID');
      }
    });
    assert.equal(calls.length, count);
    assert.deepEqual(source, originalSource);
    assert.deepEqual(tree(f.root), originalTree);
    assert.deepEqual(subprocesses.calls, []);
  });
}


for (const era of ['legacy', 'modern']) {
  test(era + ' MCP exposes exact state, role and resource filters with AND and stable continuation', async t => {
    const f = fixture(), subprocesses = guardSubprocesses();
    let session;
    t.after(async () => {
      try { if (session) await session.close(); }
      finally {
        subprocesses.restore();
        fs.rmSync(f.root, { recursive: true, force: true });
        assert.equal(fs.existsSync(f.root), false);
      }
    });
    const source = sourceFixture(f, 8);
    for (const { task } of source.tasks.values()) {
      task.state = 'open';
      task.title = 'needle ' + task.id;
      task.run = { runId: 'retained-run-1' };
    }
    delete source.tasks.get('card-001').task.run;
    source.tasks.get('card-001').task.runHistory = [{ runId: 'retained-run-1' }];
    source.tasks.get('card-002').task.state = 'blocked';
    source.tasks.get('card-003').task.role = 'builder';
    source.tasks.get('card-004').task.resource = 'other-resource';
    source.tasks.get('card-005').task.title = 'unrelated';
    delete source.tasks.get('card-006').task.run;
    source.tasks.get('card-007').task.state = 'cancelled';
    delete source.tasks.get('card-007').task.role;
    delete source.tasks.get('card-007').task.resource;
    const originalSource = structuredClone(source), originalTree = tree(f.root), calls = [];
    session = await connect(f.projectRoot, era, (settings, page) => {
      calls.push({ settings, page: { ...page } });
      return projectInventory(source, page);
    });
    const allThree = { state: 'open', role: 'reviewer', resource: 'fixture-resource' };
    const cases = [
      [{ state: 'open' }, ['card-000', 'card-001', 'card-003', 'card-004', 'card-005', 'card-006']],
      [{ state: 'blocked' }, ['card-002']],
      [{ state: 'cancelled' }, ['card-007']],
      ...['in_progress', 'waiting', 'awaiting_author', 'completed'].map(state => [{ state }, []]),
      [{ role: 'reviewer' }, ['card-000', 'card-001', 'card-002', 'card-004', 'card-005', 'card-006']],
      [{ resource: 'fixture-resource' }, ['card-000', 'card-001', 'card-002', 'card-003', 'card-005', 'card-006']],
      [{ state: 'open', role: 'reviewer' }, ['card-000', 'card-001', 'card-004', 'card-005', 'card-006']],
      [allThree, ['card-000', 'card-001', 'card-005', 'card-006']],
      [{ ...allThree, literal: 'needle' }, ['card-000', 'card-001', 'card-006']],
      [{ ...allThree, runId: 'retained-run-1' }, ['card-000', 'card-001', 'card-005']],
      [{ ...allThree, literal: 'needle', runId: 'retained-run-1' }, ['card-000', 'card-001']],
      ...[{ role: 'Reviewer' }, { role: 'review' }, { resource: 'Fixture-resource' },
        { resource: 'fixture' }, { role: 'r'.repeat(200) }, { resource: 'r'.repeat(128) }]
        .map(query => [query, []]),
    ];
    for (const [filters, expectedIds] of cases) {
      const ids = [], expectedCounts = Object.fromEntries(STATES.map(state => [state, 0]));
      for (const id of expectedIds) expectedCounts[source.tasks.get(id).task.state]++;
      let offset = 0, snapshotId;
      do {
        const query = { ...filters, limit: 2, offset, ...(snapshotId === undefined ? {} : { snapshotId }) };
        const { payload: page } = await session.call('shift_tasks_list', query);
        assert.equal(page.ok, true);
        assert.equal(page.total, expectedIds.length);
        assert.equal(page.sourceTotal, 8);
        assert.deepEqual([...page.filters].sort(), Object.keys(filters).sort());
        assert.deepEqual(page.countsByState, expectedCounts);
        assert.equal(page.offset, offset);
        assert.equal(page.returned, Math.min(2, expectedIds.length - offset));
        assert.equal(page.returned, page.tasks.length);
        assert.deepEqual(page.tasks.map(row => row.id), expectedIds.slice(offset, offset + page.returned));
        for (const [key, value] of Object.entries(filters)) assert.equal(calls.at(-1).page[key], value);
        if (snapshotId === undefined) snapshotId = page.snapshotId;
        else assert.equal(page.snapshotId, snapshotId);
        assert.equal(page.nextOffset, offset + page.returned < expectedIds.length ? offset + page.returned : null);
        ids.push(...page.tasks.map(row => row.id));
        offset = page.nextOffset;
      } while (offset !== null);
      assert.deepEqual(ids, expectedIds);
    }
    const combined = (await session.call('shift_tasks_list',
      { ...allThree, literal: 'needle', runId: 'retained-run-1' })).payload;
    assert.deepEqual(combined.tasks.map(row => [row.id, row.runMatch]),
      [['card-000', 'current'], ['card-001', 'history']]);
    const first = (await session.call('shift_tasks_list', { ...allThree, limit: 2 })).payload;
    assert.equal(first.nextOffset, 2);
    for (const [key, value] of [['state', 'blocked'], ['role', 'builder'], ['resource', 'other-resource']]) {
      const removed = { ...allThree };
      delete removed[key];
      for (const changed of [{ ...allThree, [key]: value }, removed]) {
        assertError(await session.call('shift_tasks_list',
          { ...changed, offset: first.nextOffset, snapshotId: first.snapshotId }), 'INVENTORY_SNAPSHOT_CHANGED');
      }
    }
    const before = calls.length;
    await withoutProjectReads(f, async () => {
      for (const [key, values] of [
        ['state', ['', 'Open', 'open ', null, {}]],
        ['role', ['', 'r'.repeat(201), null, {}]],
        ['resource', ['', '_cpu', 'resource/name', 'r'.repeat(129), 'fixture-resource\n', null, {}]],
      ]) {
        for (const value of values) {
          assertError(await session.call('shift_tasks_list', { [key]: value }), 'MCP_INPUT_INVALID');
        }
      }
      for (const input of [{ role: ' reviewer' }, { role: 'reviewer ' }]) {
        assertError(await session.call('shift_tasks_list', input), 'INVENTORY_FILTER_INVALID');
      }
    });
    assert.equal(calls.length, before, 'Invalid filters must fail before reading task authority.');
    assert.deepEqual(source, originalSource);
    assert.deepEqual(tree(f.root), originalTree);
    assert.deepEqual(subprocesses.calls, []);
  });
}
