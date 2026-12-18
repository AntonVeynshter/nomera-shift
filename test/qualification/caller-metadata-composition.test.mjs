// Do not import older test modules or
// their process-wide loader/guards. Fixtures and guards start inside selected
// test bodies; this file registers exactly two new top-level groups.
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
import { createSqliteClient } from '../../src/sqlite-client.mjs';
import { inspectedResultValidator } from '../../src/runner.mjs';
import { runGameCommand } from '../../src/game.mjs';
import { VERSION } from '../../src/version.mjs';

const PROJECT = 'caller-metadata-composition';
const ACTOR = Object.freeze({
  sessionUuid: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA', name: 'Composition fixture caller',
});
const FIXED_ACTOR = { ...ACTOR, sessionUuid: ACTOR.sessionUuid.toLowerCase() };
const NOW = '2030-01-02T03:04:05.000Z';
const SESSION = 'inert-composition-session';
const PRIVATE = 'SYNTHETIC_PRIVATE_TASK_BODY';
const CAPABILITIES = 'shift_game_capabilities';
const QUALIFICATION = 'Configured operations do not prove native readiness or platform support.';
const READONLY_TOOLS = [
  'shift_doctor', 'shift_source_read', 'shift_source_list',
  'shift_source_find', 'shift_source_paths', 'shift_roles_list',
  'shift_roles_show', 'shift_roles_next', 'shift_usage_status',
  'shift_usage_summary', 'shift_usage_page', 'shift_usage_compare',
  'shift_tasks_list', 'shift_agents_census', 'shift_game_capabilities',
  'shift_tasks_show', 'shift_requests_show', 'shift_history',
  'shift_command_check', 'shift_deployments', 'shift_tasks_next',
  'shift_tasks_acceptance', 'shift_tasks_text',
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
const CLIENT_INFO = { name: 'caller-metadata-composition-consumer', version: '1' };
const SERVER_INFO = { name: 'nomera-shift-mcp', version: VERSION };
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const sha = value => createHash('sha256').update(value).digest('hex');
const textResult = (payload, error = false) => ({
  content: [{ type: 'text', text: JSON.stringify(payload) }], ...(error ? { isError: true } : {}),
});
const modernFrame = (result, id) => ({
  jsonrpc: '2.0', id, result: { ...result, resultType: 'complete',
    _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO } },
});
const normalized = file => typeof file !== 'string' ? null
  : process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);

let activeFixture = null;
const storeMock = mock.module('../../src/store.mjs', {
  namedExports: { ...actualStore, readRoleContext(options, roleIds, filters) {
    const f = activeFixture;
    if (!f || f.readingRoleContext) throw new Error('Unexpected composition role-context acquisition.');
    const trace = { dbPath: options.dbPath, adapter: options.adapter, projectId: options.projectId,
      roleIds: structuredClone(roleIds), filters: structuredClone(filters), actualCalls: 0, result: null };
    f.roleReads.push(trace);
    f.readingRoleContext = true;
    try {
      trace.actualCalls++;
      const result = actualStore.readRoleContext(options, roleIds, filters);
      trace.result = structuredClone(result);
      return result;
    } finally { f.readingRoleContext = false; }
  } },
});
after(() => storeMock.restore());
const { createCallerBoundServer } = await import('../../src/mcp-server.mjs');

function sqliteState(dbPath) {
  const client = createSqliteClient({ dbPath, projectId: PROJECT, readOnly: true });
  try { return client.call('export'); } finally { client.close(); }
}

function seedRoleTask(dbPath) {
  // Seed the real authority before observation. The inert running observation is
  // accepted only by the unchanged exact-inspection validator, never a true hook.
  const inspection = { runId: 'composition-run', resourceId: 'fixture-resource',
    state: 'running', startedAt: NOW, observedAt: NOW, receiptRef: 'fixture:composition-observation' };
  const store = actualStore.openStore({ dbPath, projectId: PROJECT, initialize: true,
    now: () => Date.parse(NOW), rolePolicies: { ctx: { capacity: 1, criticality: 'critical' } },
    verifyInspection: inspectedResultValidator(inspection) });
  const context = (requestId, task) => ({ actor: FIXED_ACTOR, requestId,
    ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
      assignmentGeneration: task.assignmentGeneration } : {}) });
  // The short mutation receipt identifies the committed revision. Read its
  // card explicitly for the next assignment fence and the final run checks.
  const committed = receipt => {
    const card = store.getTask(receipt.target.id);
    assert.equal(card.revision, receipt.revision);
    return card;
  };
  try {
    let task = committed(store.createTask({ id: 'composition-task', title: 'Continue owned work',
      acceptance: PRIVATE, role: 'ctx', resource: 'fixture-resource', priority: 1 },
    context('composition-create')));
    task = committed(store.claimTask(task.id, {}, context('composition-claim', task)));
    task = committed(store.commentTask(task.id, { text: PRIVATE }, context('composition-comment', task)));
    task = committed(store.waitTask(task.id, { run: { runId: 'composition-run', resourceId: 'fixture-resource' },
      inspection, nextAction: 'Continue the existing scoped operation.' },
    context('composition-wait', task)));
    assert.equal(task.run.state, 'running');
    assert.equal(task.assignment.holder.sessionUuid, FIXED_ACTOR.sessionUuid);
    return task;
  } finally { store.close(); }
}

function definitions() {
  const escaped = '\u0416\u{1f600}"\\';
  return {
    description: 'Synthetic composition metadata. ' + escaped.repeat(8),
    actions: Array.from({ length: 3 }, (_, index) => ({
      name: 'move-' + index, description: 'Action ' + escaped.repeat(10),
      inputSchema: { type: 'object', properties: { value: { type: 'string' } },
        additionalProperties: false },
    })),
    keys: Array.from({ length: 7 }, (_, index) => ({
      name: 'key-' + index, description: 'Key ' + escaped.repeat(3),
    })),
  };
}

function providerSource() {
  return [
    'export const gameProviderApiVersion = 1;',
    'export async function createGameProvider(context) {',
    '  const state = globalThis[Symbol.for(context.configuration.counterKey)];',
    '  if (!state) throw new Error("Missing owned composition fixture.");',
    '  state.factories++;',
    '  return {',
    '    parse() { state.parses++; throw new Error("Typed calls must not parse CLI arguments."); },',
    '    describe(operation) {',
    '      state.describes.push(operation === undefined ? null : operation);',
    '      return structuredClone(state.definitions);',
    '    },',
    '    validate(operation, input) {',
    '      state.validations++;',
    '      if (operation !== "input" || input.action !== "move" || input.forward !== 1 ||',
    '          typeof input.agentId !== "string" || typeof input.sessionId !== "string" ||',
    '          Object.keys(input).some(key => !["agentId","sessionId","action","forward","durationMs"].includes(key)))',
    '        throw new Error("Invalid inert composition input.");',
    '      return { ...input, agentId: input.agentId.toLowerCase(), durationMs: input.durationMs ?? 250 };',
    '    },',
    '    async execute(operation, input) {',
    '      state.effects.push({ operation, input: structuredClone(input) });',
    '      return { code: 0, text: "One inert input was observed.", structuredContent: {',
    '        sessionId: input.sessionId, agentId: input.agentId, effectNumber: state.effects.length,',
    '      } };',
    '    },',
    '  };',
    '}',
    '',
  ].join('\n');
}

function fixture(t) {
  const selected = process.env.NOMERA_SHIFT_TEST_ROOT;
  assert.ok(typeof selected === 'string' && path.isAbsolute(selected),
    'The operator must provide one owned absolute NOMERA_SHIFT_TEST_ROOT.');
  const parent = fs.realpathSync.native(selected);
  assert.equal(normalized(parent), normalized(fs.realpathSync.native(os.tmpdir())),
    'TMPDIR/TEMP/TMP and NOMERA_SHIFT_TEST_ROOT must select the same owned fixture parent.');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'caller-metadata-')));
  const cleanups = [], key = 'shift-caller-metadata:' + root;
  t.after(async () => {
    const errors = [];
    for (const close of cleanups.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    activeFixture = null;
    delete globalThis[Symbol.for(key)];
    try { fs.rmSync(root, { recursive: true, force: true }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Owned composition cleanup failed.');
  });
  assert.equal(fs.realpathSync.native(path.dirname(root)), parent,
    'The new fixture must be an owned direct child of the canonical temporary parent.');
  const projectRoot = path.join(root, 'project'), dbPath = path.join(projectRoot, '.nomera-shift', 'state.sqlite');
  const legacyDbPath = path.join(projectRoot, '.nomera-shift', 'beads');
  fs.mkdirSync(legacyDbPath, { recursive: true });
  fs.writeFileSync(path.join(legacyDbPath, 'sentinel.txt'), 'Retired helper authority; never read.\n', { flag: 'wx' });
  fs.mkdirSync(path.join(projectRoot, 'artifacts'));
  const helper = path.join(root, 'synthetic-helper.exe');
  const helperBytes = Buffer.from('Synthetic snapshot transport locator; never execute.\n');
  fs.writeFileSync(helper, helperBytes, { flag: 'wx' });
  const moduleBytes = Buffer.from(providerSource()), moduleFile = path.join(projectRoot, 'provider.mjs');
  fs.writeFileSync(moduleFile, moduleBytes, { flag: 'wx' });
  const inspector = path.join(projectRoot, 'inspector.mjs');
  fs.writeFileSync(inspector, 'throw new Error("No inspector may be imported.");\n', { flag: 'wx' });
  const selectedTask = seedRoleTask(dbPath);
  const profile = {
    schemaVersion: 1, projectId: PROJECT,
    storage: { adapter: 'sqlite', file: 'state.sqlite' },
    artifactRoots: ['artifacts'], runner: { module: 'inspector.mjs' },
    roles: [{ id: 'ctx', title: 'Context', criticality: 'critical', scope: 'resource',
      resource: 'fixture-resource', capacity: 1, instructions: 'Continue the existing scoped work.' }],
    game: { adapter: 'module', module: 'provider.mjs', sha256: sha(moduleBytes),
      operations: ['input'], configuration: { counterKey: key } },
  };
  const profileFile = path.join(projectRoot, '.nomera-shift', 'profile.json');
  fs.writeFileSync(profileFile, JSON.stringify(profile) + '\n', { flag: 'wx' });
  const state = { factories: 0, describes: [], parses: 0, validations: 0,
    effects: [], definitions: definitions() };
  globalThis[Symbol.for(key)] = state;
  const data = sqliteState(dbPath);
  return { root, projectRoot, dbPath, legacyDbPath, helper, inspector, state, data, selectedTask, cleanups,
    roleReads: [], readingRoleContext: false,
    detailsPath: path.join(projectRoot, '.nomera-shift', 'details') };
}

// No helper or native process is part of metadata composition. The separately
// traced role route delegates once to the actual in-process SQLite reader.
function installProcessGuard() {
  const names = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const originals = new Map(names.map(name => [name, childProcess[name]]));
  const forbidden = [];
  let restored = false;
  for (const name of names) childProcess[name] = () => {
    forbidden.push(name); throw new Error('No helper, Game or inspector process.');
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
  const database = new Set([f.dbPath, f.dbPath + '-wal', f.dbPath + '-shm'].map(normalized));
  const denied = [f.legacyDbPath, f.detailsPath, f.inspector].map(normalized), forbidden = [];
  const originalRealpath = fs.realpathSync, originalNativeRealpath = fs.realpathSync.native;
  let metadataChecks = 0, fileOperations = 0, restored = false;
  for (const [name, original] of originals) fs[name] = function (file, ...args) {
    fileOperations++;
    const resolved = normalized(file);
    if (['lstatSync', 'statSync'].includes(name) && resolved === normalized(f.dbPath)) {
      metadataChecks++;
      const stat = original.call(fs, file, ...args);
      assert.equal(stat.isFile(), true);
      return stat;
    }
    const destinations = name === 'renameSync' ? [resolved, normalized(args[0])] : [resolved];
    const write = ['writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'rmSync'].includes(name);
    if (destinations.some(value => database.has(value))) {
      const flags = args[0];
      const writeOpen = name === 'openSync' && (typeof flags === 'string'
        ? !['r', 'rs'].includes(flags)
        : typeof flags === 'number' && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR |
          fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND)) !== 0);
      if (write || writeOpen || !f.readingRoleContext) {
        forbidden.push(name); throw new Error('SQLite content is read-only and belongs only to role observation.');
      }
      return original.call(fs, file, ...args);
    }
    if (destinations.some(value => value && (denied.some(target =>
      value === target || value.startsWith(target + path.sep)) || write && value === normalized(f.helper)))) {
      forbidden.push(name); throw new Error('No database content, detail spill or inspector access.');
    }
    return original.call(fs, file, ...args);
  };
  fs.realpathSync = function (...args) {
    fileOperations++;
    return originalRealpath.apply(fs, args);
  };
  fs.realpathSync.native = function (...args) {
    fileOperations++;
    return originalNativeRealpath.apply(fs, args);
  };
  syncBuiltinESMExports();
  return { forbidden, get metadataChecks() { return metadataChecks; },
    get fileOperations() { return fileOperations; }, restore() {
    if (restored) return;
    restored = true;
    for (const [name, original] of originals) fs[name] = original;
    fs.realpathSync = originalRealpath;
    syncBuiltinESMExports();
  } };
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
      timer = setTimeout(() => reject(new Error('Composition fixture operation timed out.')), 15000);
    })]);
  } finally { clearTimeout(timer); }
}

// Reuses the accepted current931 official codec/recorder pattern. One actual
// caller-bound server is constructed before connection, matching caller startup.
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
      try { if (serving) await deadline(serving.close()); }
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
      assert.ok(bytes(frame) <= 2048, 'This observed actual-ID frame must fit.');
      assert.ok(bytes(modernFrame(neutral, frame.id)) <= 2048, 'Prospective modern frame uses current VERSION.');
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

function documentFor(f) {
  return Buffer.from(JSON.stringify({
    projectId: PROJECT, operation: null, value: {
      ok: true, kind: 'game-capabilities', projectId: PROJECT, provider: 'module',
      enabledOperations: ['input'], qualification: QUALIFICATION,
      definitions: structuredClone(f.state.definitions),
    },
  }) + '\n');
}
function assertPage(observation, document, offset) {
  assert.equal(observation.frame.result.isError ?? false, false);
  const page = observation.payload;
  assert.deepEqual(Object.keys(page).sort(),
    ['ok', 'schemaVersion', 'format', 'snapshot', 'offset', 'nextOffset', 'totalBytes', 'chunk'].sort());
  assert.equal(page.ok, true);
  assert.equal(page.schemaVersion, 1);
  assert.equal(page.format, 'json');
  assert.equal(page.snapshot, sha(document));
  assert.equal(page.offset, offset);
  assert.equal(page.totalBytes, document.length);
  const chunk = Buffer.from(page.chunk, 'utf8');
  assert.ok(chunk.length <= 900);
  assert.deepEqual(chunk, document.subarray(offset, offset + chunk.length));
  const end = offset + chunk.length;
  assert.ok(end > offset || offset === document.length);
  assert.equal(page.nextOffset, end === document.length ? null : end);
  return chunk;
}
function escapedIds(firstPage, document) {
  const prefix = document.subarray(0, 64);
  assert.equal(Buffer.byteLength(prefix.toString('utf8')), 64);
  const normal = textResult(firstPage);
  const minimum = textResult({ ...firstPage, chunk: prefix.toString('utf8'), nextOffset: 64 });
  const refusal = textResult({ ok: false, error: {
    code: 'MCP_OUTPUT_TOO_LARGE', message: 'A complete result item cannot fit the MCP output budget.',
  } }, true);
  let reduced, refused;
  for (let count = 1; count <= 512; count++) {
    const id = 'caller-page:' + '"\\\u{1f600}'.repeat(count);
    if (!reduced && bytes(modernFrame(normal, id)) > 2048 &&
        bytes(modernFrame(minimum, id)) <= 2048) reduced = id;
    if (bytes(modernFrame(minimum, id)) > 2048 && bytes(modernFrame(refusal, id)) <= 2048) {
      refused = id; break;
    }
  }
  assert.ok(reduced && refused, 'Choose finite correlation cases without provider queries.');
  return { reduced, refused };
}

for (const era of ['legacy', 'modern']) {
  test('caller metadata composition: ' + era, { timeout: 45000, concurrency: false }, async t => {
    const f = fixture(t), beforeTree = tree(f.root), beforeData = structuredClone(f.data);
    assert.equal(activeFixture, null); activeFixture = f;
    const transport = installProcessGuard();
    f.cleanups.push(() => transport.restore());
    const io = guardFiles(f);
    f.cleanups.push(() => io.restore());
    const apiCalls = [], observations = [];
    const server = createCallerBoundServer({
      projectPath: f.projectRoot, env: {}, actor: ACTOR,
      async gameCommand(current, operation, input, options) {
        assert.deepEqual(Object.keys(options), ['actor', 'operationContext']);
        assert.ok(options.operationContext.remainingMs() > 0);
        assert.deepEqual(options.actor, FIXED_ACTOR);
        assert.equal(Object.isFrozen(options.actor), true);
        apiCalls.push({ operation, input: structuredClone(input), actor: { ...options.actor },
          actorFrozen: Object.isFrozen(options.actor), projectId: current.projectId });
        return runGameCommand(current, operation, input, options);
      },
    });
    let session;
    f.cleanups.push(async () => {
      if (session) await session.close();
      else await deadline(server.close());
    });
    session = await connect(server, era);
    t.mock.method(Date, 'now', () => Date.parse(NOW));
    const tools = await session.catalogue();
    assert.deepEqual(tools.map(tool => tool.name),
      CALLER_TOOLS);
    const capabilitySchema = tools.find(tool => tool.name === CAPABILITIES).inputSchema;
    assert.deepEqual(Object.keys(capabilitySchema.properties), ['operation', 'view', 'offset', 'snapshot', 'limitBytes']);
    assert.deepEqual(capabilitySchema.properties.view.enum, ['full', 'page']);
    assert.equal(f.state.factories, 0);
    assert.equal(apiCalls.length, 0);
    assert.equal(f.roleReads.length, 0);

    const cap = async (args, id) => {
      const before = { factory: f.state.factories, describe: f.state.describes.length,
        validate: f.state.validations, effects: f.state.effects.length,
        api: apiCalls.length, snapshots: f.roleReads.length };
      const result = id === undefined ? await session.call(CAPABILITIES, args)
        : await session.callWithId(CAPABILITIES, args, id);
      assert.equal(f.state.factories - before.factory, 1);
      assert.equal(f.state.describes.length - before.describe, 1, 'Acquire one fresh description, then fit in memory.');
      assert.equal(f.state.validations, before.validate);
      assert.equal(f.state.effects.length, before.effects);
      assert.equal(apiCalls.length, before.api);
      assert.equal(f.roleReads.length, before.snapshots);
      observations.push({ route: 'capabilities', describes: 1,
        neutralBytes: result.neutralBytes, frameBytes: result.frameBytes });
      return result;
    };
    const document = documentFor(f), chunks = [];
    assert.ok(document.length > 900);
    let offset = 0, first, pages = 0;
    do {
      assert.ok(pages++ < 40);
      const response = await cap({ view: 'page', offset, limitBytes: 900,
        ...(offset ? { snapshot: sha(document) } : {}) });
      first ??= response.payload;
      chunks.push(assertPage(response, document, offset));
      offset = response.payload.nextOffset;
    } while (offset !== null);
    assert.deepEqual(Buffer.concat(chunks), document);
    assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString('utf8')), JSON.parse(document.toString('utf8')));
    assert.ok(first.nextOffset > 0);
    // Both documents have an ASCII prefix here; the filter, not a scalar error, invalidates the token.
    const stale = await cap({ view: 'page', operation: 'input',
      offset: 64, snapshot: first.snapshot });
    assert.equal(stale.frame.result.isError, true);
    assert.deepEqual(stale.payload, { ok: false, error: {
      code: 'GAME_CAPABILITIES_SNAPSHOT_MISMATCH',
      message: 'The capability document changed. Restart from offset zero.',
    } });
    const ids = escapedIds(first, document);
    assert.ok(Buffer.byteLength(JSON.stringify(ids.reduced), 'utf8') <= 512);
    assert.ok(bytes(modernFrame(textResult(first), ids.reduced)) > 2048);
    const reduced = await cap({ view: 'page', limitBytes: 900 }, ids.reduced);
    assert.ok(assertPage(reduced, document, 0).length < Buffer.byteLength(first.chunk, 'utf8'));

    const boundaryId = 'caller-page:' + '"\\\u{1f600}'.repeat(62) + 'xx';
    assert.equal(Buffer.byteLength(JSON.stringify(boundaryId), 'utf8'), 512);
    assert.ok(bytes(modernFrame(textResult(first), boundaryId)) > 2048,
      'The observed ordinary page must actually need shrinking for the legal boundary ID.');
    const boundaryPage = await cap({ view: 'page', limitBytes: 900 }, boundaryId);
    assert.ok(assertPage(boundaryPage, document, 0).length < Buffer.byteLength(first.chunk, 'utf8'));

    // The whole public value is valid domain data but cannot fit a full-view response.
    const completeValue = JSON.parse(document.toString('utf8')).value;
    assert.ok(bytes(modernFrame(textResult(completeValue), boundaryId)) > 2048);
    const refused = await cap({ view: 'full' }, boundaryId);
    assert.equal(refused.frame.result.isError, true);
    assert.deepEqual(refused.payload, { ok: false, error: {
      code: 'MCP_OUTPUT_TOO_LARGE', message: 'A complete result item cannot fit the MCP output budget.',
    } });

    // Preserve the historical oversized operand as a protocol refusal before dispatch.
    assert.ok(Buffer.byteLength(JSON.stringify(ids.refused), 'utf8') > 512);
    const counters = () => ({ files: io.fileOperations,
      metadataChecks: io.metadataChecks, factories: f.state.factories,
      describes: f.state.describes.length, parses: f.state.parses, validations: f.state.validations,
      effects: f.state.effects.length, api: apiCalls.length, snapshots: f.roleReads.length,
      forbiddenProcesses: transport.forbidden.length, forbiddenFiles: io.forbidden.length });
    const beforeProtocolRefusal = counters();
    const protocolRefusal = await session.callFrameWithId(CAPABILITIES,
      { view: 'page', limitBytes: 900 }, ids.refused);
    assert.deepEqual(protocolRefusal, { jsonrpc: '2.0', id: ids.refused, error: {
      code: -32600, message: 'The JSON-RPC request ID exceeds 512 encoded bytes.',
    } });
    assert.ok(bytes(protocolRefusal) <= 2048, 'The complete exact-ID protocol refusal remains bounded.');
    assert.deepEqual(counters(), beforeProtocolRefusal);

    const providerBeforeRole = { factories: f.state.factories, describes: f.state.describes.length };
    const snapshotsBefore = f.roleReads.length;
    const role = await session.call('shift_roles_next', { actor: ACTOR });
    assert.equal(f.roleReads.length - snapshotsBefore, 1, JSON.stringify(role.payload));
    const roleRead = f.roleReads.at(-1);
    assert.deepEqual({ dbPath: roleRead.dbPath, adapter: roleRead.adapter, projectId: roleRead.projectId,
      roleIds: roleRead.roleIds, filters: roleRead.filters, actualCalls: roleRead.actualCalls }, {
      dbPath: f.dbPath, adapter: 'sqlite', projectId: PROJECT, roleIds: ['ctx'],
      filters: { actor: ACTOR, includeExpired: false, useEffectiveRoleIds: true,
        continuationInput: { continueExisting: true, selection: { kind: 'role-join-v1' } } }, actualCalls: 1,
    });
    assert.equal(roleRead.result.tasks.find(task => task.id === f.selectedTask.id).run.state, 'running');
    assert.deepEqual({ factories: f.state.factories, describes: f.state.describes.length }, providerBeforeRole);
    assert.equal(apiCalls.length, 0);
    assert.equal(role.frame.result.isError ?? false, false);
    assert.equal(role.payload.ok, true);
    assert.equal(role.payload.readOnly, true);
    assert.equal(role.payload.coverageAt, NOW);
    assert.deepEqual(role.payload.roleContext, {
      criticality: 'critical', scope: 'resource',
      coverage: { source: 'shift_assignments', status: 'covered' },
    });
    assert.deepEqual(role.payload.selection, {
      action: 'continue', roleId: 'ctx', taskId: 'composition-task', expectedRevision: f.selectedTask.revision,
      assignmentId: f.selectedTask.assignment.id, assignmentGeneration: f.selectedTask.assignmentGeneration,
      renewalNumber: f.selectedTask.assignment.renewalNumber,
      resource: 'fixture-resource', claimRequired: false,
      run: { runId: 'composition-run', state: 'running' },
    });
    assert.equal(role.payload.omittedFields?.includes('roleContext') ?? false, false);
    assert.equal(JSON.stringify(role.payload).includes(PRIVATE), false);
    observations.push({ route: 'role-next', snapshots: 1,
      neutralBytes: role.neutralBytes, frameBytes: role.frameBytes });

    const beforeExecution = { factories: f.state.factories, describes: f.state.describes.length,
      snapshots: f.roleReads.length };
    const input = { agentId: ACTOR.sessionUuid, sessionId: SESSION, action: 'move', forward: 1 };
    const executed = await session.call('shift_game_execute', { operation: 'input', input });
    assert.equal(executed.frame.result.isError ?? false, false);
    assert.deepEqual(executed.payload, {
      ok: true, kind: 'game-result', projectId: PROJECT, operation: 'input', provider: 'module',
      text: 'One inert input was observed.',
      result: { sessionId: SESSION, agentId: FIXED_ACTOR.sessionUuid, effectNumber: 1 },
    });
    assert.deepEqual(apiCalls, [{ operation: 'input', input, actor: FIXED_ACTOR,
      actorFrozen: true, projectId: PROJECT }]);
    assert.equal(f.state.factories - beforeExecution.factories, 1);
    assert.equal(f.state.describes.length, beforeExecution.describes);
    assert.equal(f.roleReads.length, beforeExecution.snapshots);
    assert.equal(f.state.validations, 1);
    assert.deepEqual(f.state.effects, [{ operation: 'input',
      input: { ...input, agentId: FIXED_ACTOR.sessionUuid, durationMs: 250 } }]);
    observations.push({ route: 'game-execute', realGameExecutionApiCalls: 1, inertEffects: 1,
      neutralBytes: executed.neutralBytes, frameBytes: executed.frameBytes });

    // Save negotiation before close; no lifecycle query after disposal.
    const protocol = { era: session.negotiatedEra, version: session.protocolVersion };
    await session.close();
    assert.equal(apiCalls.length, 1);
    assert.equal(f.state.effects.length, 1);
    assert.equal(f.state.parses, 0);
    assert.equal(f.state.factories, f.state.describes.length + 1);
    assert.equal(f.roleReads.length, 1);
    assert.deepEqual(transport.forbidden, []);
    assert.deepEqual(io.forbidden, []);
    assert.deepEqual(f.data, beforeData);
    io.restore();
    transport.restore();
    assert.deepEqual(sqliteState(f.dbPath), beforeData, 'Role advice must not alter tasks, resources, events or receipts.');
    assert.deepEqual(tree(f.root), beforeTree);
    t.diagnostic('CALLER_METADATA_COMPOSITION ' + JSON.stringify({
      protocol, callerCatalogue: tools.length, pages, reconstructedBytes: document.length,
      reconstructedSha256: sha(document), metadataDescriptions: f.state.describes.length,
      providerFactories: f.state.factories, roleSnapshots: f.roleReads.length,
      realGameExecutionApiCalls: apiCalls.length, inertEffects: f.state.effects.length,
      parses: f.state.parses, validates: f.state.validations,
      maximumNeutralBytes: Math.max(...observations.map(row => row.neutralBytes)),
      maximumActualFrameBytes: Math.max(...observations.map(row => row.frameBytes)),
      escapedSuccessIdBytes: Buffer.byteLength(JSON.stringify(ids.reduced)),
      escapedRefusalIdBytes: Buffer.byteLength(JSON.stringify(ids.refused)),
      legalBoundaryIdBytes: Buffer.byteLength(JSON.stringify(boundaryId)),
      oversizedProtocolFrameBytes: bytes(protocolRefusal),
      structuralDbMetadataChecks: io.metadataChecks,
      forbiddenProcesses: transport.forbidden.length, forbiddenFileOperations: io.forbidden.length,
      fixtureTreeUnchanged: true, connectionClosed: true, observations,
    }));
  });
}
