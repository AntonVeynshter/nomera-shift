import test from 'node:test';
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
import { createReadOnlyServer, MCP_APPLICATION_RESULT_BYTES } from '../src/mcp-server.mjs';
import { buildAgentCensus, censusSummary, censusPage } from '../src/agent-census.mjs';
import { VERSION } from '../src/version.mjs';

const AS_OF = '2026-12-07T06:45:00.000Z';
const PROJECT = 'agent-census-mcp-fixture';
const SOURCE = 'evidence/observation.json';
const PRIVATE = 'SYNTHETIC_CENSUS_PRIVATE_5774';
const SOURCE_TOOLS = ['shift_doctor', 'shift_source_read', 'shift_source_list', 'shift_source_find', 'shift_source_paths'];
const ORDINARY_TOOLS = [...SOURCE_TOOLS, 'shift_roles_list', 'shift_roles_show', 'shift_roles_next',
  'shift_usage_status', 'shift_usage_summary', 'shift_usage_page', 'shift_usage_compare',
  'shift_tasks_list', 'shift_agents_census', 'shift_game_capabilities', 'shift_tasks_show', 'shift_requests_show', 'shift_history', 'shift_command_check', 'shift_deployments', 'shift_tasks_next', 'shift_tasks_acceptance', 'shift_tasks_text', 'shift_details_show'];
const FIXED = {
  CENSUS_PAGE_INVALID: 'Use page-only options with the page view and a valid UTF-8 byte offset.',
  CENSUS_SNAPSHOT_REQUIRED: 'Continue with the snapshot returned by the first census page.',
  CENSUS_SNAPSHOT_MISMATCH: 'The census changed. Restart from offset zero.',
  CENSUS_OUTPUT_LIMIT: 'The complete census result cannot fit the MCP output budget.',
  CENSUS_PROJECT_MISMATCH: 'The selected project and normalized observation must match.',
  CENSUS_TIME_INVALID: 'A fixed explicit as-of time with time zone is required.',
  CENSUS_INPUT_INVALID: 'Supply a valid normalized agent observation for the selected project.',
  CENSUS_INPUT_SENSITIVE: 'The observation contains sensitive material; supply only intentionally published normalized evidence.',
  SOURCE_READ_SHA256_MISMATCH: 'The source does not match the requested checksum.',
  SOURCE_READ_CREDENTIAL_CONTENT: 'A recognized credential value is protected. No source body was returned.',
};
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const rpcIdBytes = id => Buffer.byteLength(JSON.stringify(id), 'utf8');
const sha = value => createHash('sha256').update(value).digest('hex');
const uuid = number => 'a1b2c3d4-e5f6-4789-8abc-' + String(number).padStart(12, '0');
const modernFrame = (neutral, id) => ({
  jsonrpc: '2.0', id,
  result: { ...neutral, resultType: 'complete',
    _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'nomera-shift-mcp', version: VERSION } } },
});
const textResult = (payload, isError = false) => ({
  content: [{ type: 'text', text: JSON.stringify(payload) }], ...(isError ? { isError: true } : {}),
});

function evidence() {
  // Keep the Unicode/escaping tail while making the first 900-byte page fit
  // the ordinary frame; an admitted 512-byte ID must force the next page tier.
  const wide = 'public fixture '.repeat(40) + 'Ø\u{1f600}"\\'.repeat(180);
  return {
    schema: 'shift.agent-evidence.v1', projectId: PROJECT, asOf: AS_OF,
    timezone: 'UTC', machines: ['host-a'],
    identities: [1, 2].map(number => ({
      id: uuid(number), name: number === 1 ? wide : 'Second observed worker',
      aliases: [], sessionType: number === 1 ? 'mother' : 'daughter',
      parentId: number === 1 ? null : uuid(1),
      observedAt: '2026-12-07T06:00:00.000Z', evidenceRef: 'identity:' + number,
    })),
    events: [1, 2].map(number => ({
      id: 'action-' + number, source: 'desktop-commander', sourceId: 'owned-observation',
      machineId: 'host-a', occurredAt: '2026-12-07T06:35:00.000Z',
      actorId: uuid(number), actorName: null, kind: 'agent_action',
      action: number === 1 ? wide : 'Inspected a synthetic public result.',
      role: 'review', task: 'synthetic-task-' + number, evidenceRef: 'event:' + number,
    })),
    coverage: ['git', 'files', 'desktop-commander'].map(source => ({
      machineId: 'host-a', source, from: '2026-12-07T05:45:00.000Z', to: AS_OF,
      status: 'complete', reason: null, evidenceRef: 'coverage:' + source,
    })),
    roles: [],
  };
}

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-census-mcp-')));
  const cleanups = [];
  t.after(async () => {
    const errors = [];
    for (const close of cleanups.reverse()) try { await close(); } catch (error) { errors.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Owned Census MCP fixture cleanup failed.');
  });
  const projectRoot = path.join(root, 'ordinary'), sourceRoot = path.join(root, 'source-only');
  fs.mkdirSync(path.join(projectRoot, '.nomera-shift'), { recursive: true });
  fs.mkdirSync(path.join(projectRoot, 'evidence'));
  fs.mkdirSync(path.join(sourceRoot, '.nomera-shift'), { recursive: true });
  const helper = path.join(root, 'synthetic-helper.exe');
  const helperBytes = Buffer.from('Synthetic locator only; never execute this file.\n');
  fs.writeFileSync(helper, helperBytes, { flag: 'wx' });
  const profile = {
    schemaVersion: 1, projectId: PROJECT,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: helper, helperSha256: sha(helperBytes) },
    artifactRoots: ['deliberately-absent-artifacts'],
    sourceRead: { files: [SOURCE], maxFileBytes: 1048576 },
  };
  const profileFile = path.join(projectRoot, '.nomera-shift', 'profile.json');
  const profileBytes = Buffer.from(JSON.stringify(profile) + '\n');
  fs.writeFileSync(profileFile, profileBytes, { flag: 'wx' });
  fs.writeFileSync(path.join(sourceRoot, '.nomera-shift', 'profile.json'), JSON.stringify({
    schemaVersion: 1, kind: 'source-only', projectId: 'census-source-only-fixture',
    sourceRead: { files: [SOURCE] },
  }) + '\n', { flag: 'wx' });
  const data = evidence(), sourceFile = path.join(projectRoot, SOURCE);
  const sourceBytes = Buffer.from(JSON.stringify(data) + '\n');
  fs.writeFileSync(sourceFile, sourceBytes, { flag: 'wx' });
  return { root, projectRoot, sourceRoot, helper, profile, profileFile, profileBytes,
    sourceFile, sourceBytes, data, cleanups,
    dbPath: path.join(projectRoot, '.nomera-shift', 'coordination.sqlite'),
    detailsPath: path.join(projectRoot, '.nomera-shift', 'details') };
}

function guardSubprocesses() {
  const calls = [];
  const methods = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const originals = new Map(methods.map(name => [name, childProcess[name]]));
  let restored = false;
  for (const name of methods) childProcess[name] = () => {
    calls.push(name);
    throw new Error('The Census fixture must not start a helper, collector or child process.');
  };
  syncBuiltinESMExports();
  return { calls, restore() {
    if (restored) return;
    restored = true;
    for (const [name, method] of originals) childProcess[name] = method;
    syncBuiltinESMExports();
  } };
}

function normalized(file) {
  if (typeof file !== 'string') return null;
  const absolute = path.resolve(file);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

function guardSourceAcquisition(f) {
  const originals = new Map(['openSync', 'lstatSync', 'statSync', 'readFileSync'].map(name => [name, fs[name]]));
  const denied = [f.helper, f.dbPath, f.detailsPath].map(normalized);
  const forbidden = [];
  let sourceOpens = 0, absentDbPathChecks = 0, restored = false;
  for (const [name, original] of originals) fs[name] = function (file, ...args) {
    const resolved = normalized(file);
    if (name === 'lstatSync' && resolved === normalized(f.dbPath)) {
      // loadProject validates this absent lexical path without opening a store.
      try { original.call(fs, file, ...args); }
      catch (error) {
        if (error?.code === 'ENOENT') absentDbPathChecks++;
        throw error;
      }
      forbidden.push(name);
      throw new Error('The synthetic task-store path must remain absent.');
    }
    if (resolved && denied.some(value => resolved === value || resolved.startsWith(value + path.sep))) {
      forbidden.push(name);
      throw new Error('Census attempted helper, task-store or detail access.');
    }
    if (name === 'openSync' && resolved === normalized(f.sourceFile)) sourceOpens++;
    return original.call(fs, file, ...args);
  };
  syncBuiltinESMExports();
  return { forbidden, get sourceOpens() { return sourceOpens; },
    get absentDbPathChecks() { return absentDbPathChecks; }, restore() {
    if (restored) return;
    restored = true;
    for (const [name, original] of originals) fs[name] = original;
    syncBuiltinESMExports();
  } };
}

async function withoutProjectReads(f, operation) {
  const reads = [];
  const root = normalized(f.root);
  const originals = new Map(['lstatSync', 'statSync', 'readFileSync', 'openSync'].map(name => [name, fs[name]]));
  for (const [name, original] of originals) fs[name] = function (file, ...args) {
    const absolute = normalized(file);
    if (absolute && (absolute === root || absolute.startsWith(root + path.sep))) {
      reads.push(name);
      throw new Error('Invalid or hidden Census input reached project I/O.');
    }
    return original.call(fs, file, ...args);
  };
  syncBuiltinESMExports();
  try {
    await operation();
    assert.deepEqual(reads, []);
  } finally {
    for (const [name, original] of originals) fs[name] = original;
    syncBuiltinESMExports();
  }
}

async function deadline(promise, milliseconds = 15000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Census MCP fixture operation timed out.')), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

// Reuse the already-qualified task-list MCP official serving/transport pattern.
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
  let serving, client, closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try { if (client) await deadline(client.close()); }
    finally {
      try { if (serving) await deadline(serving.close()); }
      finally {
        try { await wire.close(); }
        finally { await serverWire.close(); }
      }
    }
  };
  try {
    serving = await serveStdio(() => createReadOnlyServer({
      projectPath: root, env: {},
    }), { transport: serverWire });
    const options = { capabilities: {} };
    if (era === 'modern') options.versionNegotiation = { mode: { pin: '2026-07-28' } };
    client = new Client({ name: 'census-inmemory-consumer', version: '1' }, options);
    await deadline(client.connect(observed));
    const negotiatedEra = client.getProtocolEra();
    assert.equal(negotiatedEra, era);
    let protocolVersion;
    if (era === 'modern') {
      const discovery = outgoing.find(message => message.method === 'server/discover');
      assert.ok(discovery);
      assert.equal(discovery.params?._meta?.['io.modelcontextprotocol/protocolVersion'], '2026-07-28');
      const discovered = incoming.find(message => message.id === discovery.id);
      assert.ok(discovered?.result);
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
      assert.ok(initialization);
      assert.equal(initialization.result.protocolVersion, '2025-11-25');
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
      assert.ok(bytes(frame) <= 2048, 'This observed complete frame and its actual bounded ID must fit.');
      return { payload: JSON.parse(raw.content[0].text), frame, neutral,
        neutralBytes: bytes(neutral), frameBytes: bytes(frame) };
    };
    const call = async (name, args = {}) => {
      const start = incoming.length;
      const result = await deadline(client.callTool({ name, arguments: args }));
      const frame = incoming.slice(start).findLast(message => Array.isArray(message.result?.content));
      assert.ok(frame);
      assert.deepEqual(result.content, frame.result.content);
      assert.equal(result.isError ?? false, frame.result.isError ?? false);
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
          assert.deepEqual(request.params._meta, template.params._meta);
          assert.equal(request.params._meta['io.modelcontextprotocol/protocolVersion'], protocolVersion);
          assert.deepEqual(request.params._meta['io.modelcontextprotocol/clientInfo'],
            { name: 'census-inmemory-consumer', version: '1' });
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
        assert.ok(count++ < ORDINARY_TOOLS.length);
        const page = await deadline(client.listTools(cursor === undefined ? {} : { cursor }));
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor !== undefined);
      return tools;
    };
    return { call, callWithId, protocolIdRefusalWithId, catalogue, close, protocolVersion, negotiatedEra };
  } catch (error) {
    await close();
    throw error;
  }
}

function assertError(observation, code, details) {
  assert.equal(observation.frame.result.isError, true);
  assert.deepEqual(Object.keys(observation.payload).sort(), ['error', 'ok']);
  assert.equal(observation.payload.ok, false);
  const error = observation.payload.error;
  assert.deepEqual(Object.keys(error).sort(), details === undefined ? ['code', 'message'] : ['code', 'details', 'message']);
  assert.equal(error.code, code);
  assert.equal(typeof error.message, 'string');
  if (Object.hasOwn(FIXED, code)) assert.equal(error.message, FIXED[code]);
  if (details !== undefined) assert.deepEqual(error.details, details);
  assert.equal(JSON.stringify(error).includes(PRIVATE), false);
}

function assertNoPrivatePaths(observation, f) {
  const wire = JSON.stringify(observation.frame);
  for (const value of [f.root, f.helper, PRIVATE]) {
    for (const spelling of new Set([value, value.replace(/\\/g, '/')])) {
      let encoded = spelling;
      for (let depth = 0; depth < 4; depth++) {
        assert.equal(wire.includes(encoded), false, 'No private fixture path/value may escape.');
        encoded = JSON.stringify(encoded).slice(1, -1);
      }
    }
  }
}

function tree(root) {
  const rows = [];
  function walk(directory, relative = '') {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name), entry = relative ? relative + '/' + name : name;
      const stat = fs.lstatSync(file);
      assert.equal(stat.isSymbolicLink(), false);
      if (stat.isDirectory()) { rows.push({ path: entry, type: 'directory' }); walk(file, entry); }
      else {
        assert.equal(stat.isFile(), true);
        const content = fs.readFileSync(file);
        rows.push({ path: entry, type: 'file', bytes: content.length, sha256: sha(content) });
      }
    }
  }
  walk(root);
  return rows;
}

function nativeSection(report, section) {
  let page = censusPage(report, { section, limitBytes: 1200 });
  const first = page, chunks = [];
  for (let steps = 0; ; steps++) {
    assert.ok(steps < 256, 'The finite synthetic section must terminate.');
    chunks.push(page.chunk);
    if (page.nextOffset === null) break;
    assert.ok(page.nextOffset > page.offset);
    page = censusPage(report, { section, offset: page.nextOffset, snapshot: first.snapshot, limitBytes: 1200 });
  }
  return { text: chunks.join(''), snapshot: first.snapshot, reportSnapshot: first.reportSnapshot };
}

function assertPage(page, expected, offset) {
  assert.equal(page.ok, true);
  assert.equal(page.schema, 'shift.agent-census-page.v1');
  assert.equal(page.projectId, PROJECT);
  assert.equal(page.asOf, AS_OF);
  assert.equal(page.section, 'roster');
  assert.equal(page.offsetUnit, 'UTF-8-bytes');
  assert.equal(page.offset, offset);
  assert.equal(page.snapshot, expected.snapshot);
  assert.equal(page.reportSnapshot, expected.reportSnapshot);
  const all = Buffer.from(expected.text), chunk = Buffer.from(page.chunk);
  assert.equal(page.totalBytes, all.length);
  assert.deepEqual(chunk, all.subarray(offset, offset + chunk.length));
  assert.equal(page.chunk.includes('\uFFFD'), false);
  if (offset + chunk.length === all.length) assert.equal(page.nextOffset, null);
  else {
    assert.ok(chunk.length > 0);
    assert.equal(page.nextOffset, offset + chunk.length);
  }
}

async function withSource(f, value, operation) {
  const previous = fs.readFileSync(f.sourceFile);
  try {
    fs.writeFileSync(f.sourceFile, typeof value === 'string' ? value : JSON.stringify(value) + '\n');
    return await operation();
  } finally { fs.writeFileSync(f.sourceFile, previous); }
}

async function withProfile(f, value, operation) {
  const previous = fs.readFileSync(f.profileFile), next = f.profileFile + '.next';
  try {
    fs.writeFileSync(next, JSON.stringify(value) + '\n', { flag: 'wx' });
    fs.renameSync(next, f.profileFile);
    return await operation();
  } finally {
    fs.writeFileSync(f.profileFile, previous);
    if (fs.existsSync(next)) fs.rmSync(next);
  }
}

for (const era of ['legacy', 'modern']) {
  test(era + ' MCP agent census preserves admitted observation snapshots and bounded byte pages',
    { timeout: 60000, concurrency: false }, async t => {
      const f = fixture(t), originalTree = tree(f.root);
      const subprocesses = guardSubprocesses();
      f.cleanups.push(() => subprocesses.restore());
      const io = guardSourceAcquisition(f);
      f.cleanups.push(() => io.restore());
      const sessions = [], requests = [];
      const register = session => {
        sessions.push(session);
        f.cleanups.push(() => session.close());
        return session;
      };
      const session = register(await connect(f.projectRoot, era));
      assert.equal(io.sourceOpens, 0, 'Negotiation must not acquire the observation.');
      const tools = await session.catalogue();
      assert.deepEqual(tools.map(tool => tool.name), ORDINARY_TOOLS);
      const definition = tools.find(tool => tool.name === 'shift_agents_census');
      assert.equal(definition.annotations.readOnlyHint, true);
      assert.equal(definition.inputSchema.additionalProperties, false);
      assert.deepEqual(definition.inputSchema.required, ['source']);
      assert.deepEqual(Object.keys(definition.inputSchema.properties).sort(),
        ['asOf', 'freshnessMinutes', 'limitBytes', 'offset', 'section', 'sha256', 'snapshot', 'source', 'timezone', 'view']);
      assert.equal(io.sourceOpens, 0, 'Catalogue access must not acquire the observation.');

      const query = async (args, code, expectedOpens = 1, details, id) => {
        const before = io.sourceOpens;
        const observed = id === undefined
          ? await session.call('shift_agents_census', args)
          : await session.callWithId('shift_agents_census', args, id);
        const acquired = io.sourceOpens - before;
        assert.equal(acquired, expectedOpens, 'Each admitted call acquires once; fitting must not reread source.');
        assertNoPrivatePaths(observed, f);
        if (code) assertError(observed, code, details);
        else {
          assert.notEqual(observed.frame.result.isError, true);
          assert.equal(observed.payload.ok, true);
        }
        requests.push({ view: args.view || 'summary', code: code || null, acquisitions: acquired,
          neutralBytes: observed.neutralBytes, frameBytes: observed.frameBytes });
        return observed;
      };

      await withoutProjectReads(f, async () => {
        const bad = [
          [{}, 'MCP_INPUT_INVALID'],
          [{ source: '' }, 'MCP_INPUT_INVALID'],
          [{ source: SOURCE, project: f.projectRoot }, 'MCP_INPUT_INVALID'],
          [{ source: SOURCE, actor: PRIVATE }, 'MCP_INPUT_INVALID'],
          [{ source: SOURCE, input: '-' }, 'MCP_INPUT_INVALID'],
          [{ source: SOURCE, view: 'raw' }, 'MCP_INPUT_INVALID'],
          [{ source: SOURCE, sha256: 'A'.repeat(64) }, 'MCP_INPUT_INVALID'],
          [{ source: SOURCE, freshnessMinutes: 1.5 }, 'MCP_INPUT_INVALID'],
          [{ source: SOURCE, freshnessMinutes: 61 }, 'MCP_INPUT_INVALID'],
          [{ source: SOURCE, view: 'page', limitBytes: 63 }, 'MCP_INPUT_INVALID'],
          [{ source: SOURCE, view: 'page', offset: -1 }, 'MCP_INPUT_INVALID'],
          [{ source: SOURCE, view: 'page', offset: Number.MAX_SAFE_INTEGER + 1 }, 'MCP_INPUT_INVALID'],
          [{ source: SOURCE, view: 'page', snapshot: 'A'.repeat(64) }, 'MCP_INPUT_INVALID'],
          [{ source: SOURCE, view: 'page', section: 'private-state' }, 'MCP_INPUT_INVALID'],
          [{ source: SOURCE, offset: 0 }, 'CENSUS_PAGE_INVALID'],
          [{ source: SOURCE, section: 'roster' }, 'CENSUS_PAGE_INVALID'],
          [{ source: SOURCE, snapshot: '0'.repeat(64) }, 'CENSUS_PAGE_INVALID'],
          [{ source: SOURCE, limitBytes: 900 }, 'CENSUS_PAGE_INVALID'],
          [{ source: SOURCE, view: 'page', offset: 1 }, 'CENSUS_SNAPSHOT_REQUIRED'],
        ];
        for (const [args, code] of bad) await query(args, code, 0);
      });

      const report = buildAgentCensus(f.data, { asOf: AS_OF, timezone: 'UTC', freshnessMinutes: 30 });
      const expectedSummary = censusSummary(report);
      const summary = await query({ source: SOURCE, sha256: sha(f.sourceBytes) });
      assert.deepEqual(summary.payload, expectedSummary, 'The summary must be complete and unchanged.');
      const alternate = await query({ source: SOURCE, asOf: AS_OF, timezone: 'Europe/Berlin', freshnessMinutes: 15 });
      assert.deepEqual(alternate.payload,
        censusSummary(buildAgentCensus(f.data, { asOf: AS_OF, timezone: 'Europe/Berlin', freshnessMinutes: 15 })));

      const expected = nativeSection(report, 'roster');
      assert.ok(bytes(report.roster[0]) > 2048, 'This complete row must span multiple responses.');
      const pageArgs = { source: SOURCE, view: 'page', limitBytes: 1200 };
      const firstObserved = await query(pageArgs);
      const first = firstObserved.payload;
      assertPage(first, expected, 0);
      assert.notEqual(first.nextOffset, null);
      assert.deepEqual((await query(pageArgs)).payload, first, 'An identical observation has stable pages.');

      // Preserve the old over-cap vectors as protocol refusals before source I/O.
      const oversizedBase = 'census-id-' + 'Q"\\'.repeat(200);
      await withoutProjectReads(f, async () => {
        const before = io.sourceOpens;
        await session.protocolIdRefusalWithId('shift_agents_census',
          { source: SOURCE }, oversizedBase + 's');
        await session.protocolIdRefusalWithId('shift_agents_census', pageArgs, oversizedBase + 'p');
        assert.equal(io.sourceOpens, before, 'Oversized IDs never acquire observation bytes.');
      });
      // Each admitted ID is exactly 512 encoded bytes. The same summary still
      // refuses its output budget, while a positive page shrinks to fit.
      const escapedBase = 'censusid-' + 'Q"\\'.repeat(100);
      const summaryId = escapedBase + 's', pageId = escapedBase + 'p';
      assert.equal(rpcIdBytes(summaryId), 512);
      assert.equal(rpcIdBytes(pageId), 512);
      const errorNeutral = textResult({ ok: false,
        error: { code: 'CENSUS_OUTPUT_LIMIT', message: FIXED.CENSUS_OUTPUT_LIMIT } }, true);
      assert.ok(bytes(modernFrame(summary.neutral, summaryId)) > 2048);
      assert.ok(bytes(modernFrame(errorNeutral, summaryId)) <= 2048);
      await query({ source: SOURCE }, 'CENSUS_OUTPUT_LIMIT', 1, undefined, summaryId);
      assert.ok(bytes(modernFrame(firstObserved.neutral, pageId)) > 2048,
        'The unchanged ordinary page must exceed the complete frame with the admitted ID.');
      const escaped = await query(pageArgs, undefined, 1, undefined, pageId);
      assertPage(escaped.payload, expected, 0);
      assert.ok(Buffer.byteLength(escaped.payload.chunk) > 0);
      assert.ok(Buffer.byteLength(escaped.payload.chunk) < Buffer.byteLength(first.chunk));
      assert.ok(bytes(modernFrame(escaped.neutral, pageId)) <= 2048);

      const chunks = [];
      let page = first, steps = 0;
      while (true) {
        assert.ok(steps++ < 256, 'MCP continuation must make finite byte progress.');
        assertPage(page, expected, chunks.reduce((total, chunk) => total + Buffer.byteLength(chunk), 0));
        chunks.push(page.chunk);
        if (page.nextOffset === null) break;
        page = (await query({ ...pageArgs, offset: page.nextOffset, snapshot: first.snapshot })).payload;
      }
      const reconstructed = chunks.join('');
      assert.equal(reconstructed, expected.text);
      assert.deepEqual(JSON.parse(reconstructed).roster, report.roster);
      const fullBytes = Buffer.from(reconstructed);
      const end = await query({ ...pageArgs, offset: fullBytes.length, snapshot: first.snapshot });
      assertPage(end.payload, expected, fullBytes.length);
      assert.equal(end.payload.chunk, '');
      await query({ ...pageArgs, offset: fullBytes.length + 1, snapshot: first.snapshot }, 'CENSUS_PAGE_INVALID');
      const scalar = fullBytes.indexOf(Buffer.from('\u{1f600}'));
      assert.ok(scalar >= 0);
      await query({ ...pageArgs, offset: scalar + 1, snapshot: first.snapshot }, 'CENSUS_PAGE_INVALID');

      await query({ ...pageArgs, offset: first.nextOffset, snapshot: '0'.repeat(64) }, 'CENSUS_SNAPSHOT_MISMATCH');
      await query({ ...pageArgs, section: 'coverage', offset: 1, snapshot: first.snapshot }, 'CENSUS_SNAPSHOT_MISMATCH');
      await query({ ...pageArgs, offset: first.nextOffset, snapshot: first.snapshot,
        asOf: '2026-12-07T06:46:00.000Z' }, 'CENSUS_SNAPSHOT_MISMATCH');

      const changedAction = structuredClone(f.data);
      changedAction.events[0].action = 'A different intentionally published synthetic action.';
      await withSource(f, changedAction, async () => {
        await query({ ...pageArgs, offset: first.nextOffset, snapshot: first.snapshot }, 'CENSUS_SNAPSHOT_MISMATCH');
      });
      const changedCoverage = structuredClone(f.data);
      changedCoverage.coverage[0].status = 'partial';
      changedCoverage.coverage[0].reason = 'Synthetic observation gap.';
      const coverageReport = buildAgentCensus(changedCoverage, { asOf: AS_OF, timezone: 'UTC', freshnessMinutes: 30 });
      assert.deepEqual(coverageReport.roster, report.roster);
      assert.notEqual(coverageReport.snapshot, report.snapshot);
      await withSource(f, changedCoverage, async () => {
        await query({ ...pageArgs, offset: first.nextOffset, snapshot: first.snapshot }, 'CENSUS_SNAPSHOT_MISMATCH');
        const fresh = await query(pageArgs);
        assert.equal(fresh.payload.reportSnapshot, coverageReport.snapshot);
        assert.notEqual(fresh.payload.snapshot, first.snapshot);
      });

      await withSource(f, f.sourceBytes.toString('utf8') + '\n', async () => {
        await query({ source: SOURCE, sha256: sha(f.sourceBytes) }, 'SOURCE_READ_SHA256_MISMATCH');
      });
      await withSource(f, { ...f.data, projectId: 'different-' + PRIVATE }, async () => {
        await query({ source: SOURCE }, 'CENSUS_PROJECT_MISMATCH');
      });
      const noTime = structuredClone(f.data);
      delete noTime.asOf;
      await withSource(f, noTime, async () => {
        await query({ source: SOURCE }, 'CENSUS_TIME_INVALID');
        assert.deepEqual((await query({ source: SOURCE, asOf: AS_OF })).payload, expectedSummary);
      });
      await withSource(f, '{broken-' + PRIVATE, async () => {
        await query({ source: SOURCE }, 'CENSUS_INPUT_INVALID');
      });
      const mockToken = 'ghp_' + 'A'.repeat(36);
      await withSource(f, { ...f.data, unexpectedText: mockToken }, async () => {
        const refused = await query({ source: SOURCE }, 'SOURCE_READ_CREDENTIAL_CONTENT', 1, { rule: 'github-token' });
        assert.equal(JSON.stringify(refused.frame).includes(mockToken), false);
      });
      const pem = '-----BEGIN ' + 'PRIVATE KEY-----\n' + 'A'.repeat(48) + '\n-----END PRIVATE KEY-----';
      await withSource(f, { ...f.data, unexpectedText: pem }, async () => {
        const refused = await query({ source: SOURCE }, 'CENSUS_INPUT_SENSITIVE');
        assert.equal(JSON.stringify(refused.frame).includes('PRIVATE KEY'), false);
      });

      await withProfile(f, { ...f.profile, sourceRead: { ...f.profile.sourceRead, deniedPaths: [SOURCE] } }, async () => {
        await query({ source: SOURCE }, 'SOURCE_READ_PATH_DENIED', 0, { reason: 'configured-deny' });
      });
      const revoked = structuredClone(f.profile);
      delete revoked.sourceRead;
      await withProfile(f, revoked, async () => {
        await query({ source: SOURCE }, 'SOURCE_READ_NOT_CONFIGURED', 0);
      });
      await withProfile(f, { ...f.profile, projectId: 'changed-' + PRIVATE }, async () => {
        await query({ source: SOURCE }, 'MCP_PROJECT_CHANGED', 0);
      });
      await withProfile(f, { schemaVersion: 1, kind: 'source-only', projectId: PROJECT,
        sourceRead: { files: [SOURCE] } }, async () => {
        await query({ source: SOURCE }, 'MCP_PROJECT_CHANGED', 0);
      });
      assert.deepEqual((await query({ source: SOURCE })).payload, expectedSummary);

      const sourceOnly = register(await connect(f.sourceRoot, era));
      assert.deepEqual((await sourceOnly.catalogue()).map(tool => tool.name), SOURCE_TOOLS);
      await withoutProjectReads(f, async () => {
        const before = io.sourceOpens;
        const refusal = await sourceOnly.call('shift_agents_census', { source: SOURCE });
        assertError(refusal, 'MCP_TOOL_NOT_FOUND');
        assertNoPrivatePaths(refusal, f);
        assert.equal(io.sourceOpens, before);
      });

      // Preserve the negotiated facts before close; getters may reset afterward.
      const negotiated = { era: session.negotiatedEra, protocolVersion: session.protocolVersion };
      for (const connection of sessions) await connection.close();
      assert.deepEqual(io.forbidden, []);
      assert.deepEqual(subprocesses.calls, []);
      io.restore();
      subprocesses.restore();
      assert.deepEqual(fs.readFileSync(f.profileFile), f.profileBytes);
      assert.deepEqual(fs.readFileSync(f.sourceFile), f.sourceBytes);
      assert.deepEqual(tree(f.root), originalTree);
      assert.equal(fs.existsSync(f.dbPath), false);
      assert.equal(fs.existsSync(f.detailsPath), false);
      t.diagnostic(JSON.stringify({ ...negotiated, tool: 'shift_agents_census',
        requests: requests.length, sourceAcquisitions: requests.reduce((n, row) => n + row.acquisitions, 0),
        failBeforeAcquisition: requests.filter(row => row.acquisitions === 0).length,
        reconstructedBytes: fullBytes.length, pages: chunks.length,
        maximumNeutralBytes: Math.max(...requests.map(row => row.neutralBytes)),
        maximumObservedFrameBytes: Math.max(...requests.map(row => row.frameBytes)),
        absentDbPathMetadataChecks: io.absentDbPathChecks,
        nativeHelperCalls: 0, fixtureUnchanged: true }));
    });
}

// Pilot9 names parity; the two earlier broad scenarios above remain unchanged.
for (const era of ['legacy', 'modern']) {
  test(era + ' MCP census names pages match discovery and preserve snapshot binding',
    { timeout: 60000, concurrency: false }, async t => {
      const f = fixture(t), originalTree = tree(f.root);
      const subprocesses = guardSubprocesses();
      f.cleanups.push(() => subprocesses.restore());
      const io = guardSourceAcquisition(f);
      f.cleanups.push(() => io.restore());
      const session = await connect(f.projectRoot, era);
      f.cleanups.push(() => session.close());
      const requests = [];
      const query = async (args, code, id) => {
        const before = io.sourceOpens;
        const observed = id === undefined
          ? await session.call('shift_agents_census', args)
          : await session.callWithId('shift_agents_census', args, id);
        const acquired = io.sourceOpens - before;
        assert.equal(acquired, 1, 'A names request acquires its observation once.');
        assertNoPrivatePaths(observed, f);
        if (code) assertError(observed, code);
        else {
          assert.notEqual(observed.frame.result.isError, true);
          assert.equal(observed.payload.ok, true);
        }
        requests.push({ code: code || null, acquisitions: acquired, neutralBytes: observed.neutralBytes,
          frameBytes: observed.frameBytes });
        return observed;
      };
      assert.equal(io.sourceOpens, 0);
      const tools = await session.catalogue();
      const definitions = tools.filter(tool => tool.name === 'shift_agents_census');
      assert.equal(definitions.length, 1);
      const supportedSections = definitions[0].inputSchema.properties.section.enum;
      assert.ok(supportedSections.includes('names'));
      assert.equal(io.sourceOpens, 0, 'Discovery does not acquire source bytes.');

      const report = buildAgentCensus(f.data, { asOf: AS_OF, timezone: 'UTC', freshnessMinutes: 30 });
      const expectedSummary = censusSummary(report);
      const summary = await query({ source: SOURCE, sha256: sha(f.sourceBytes) });
      assert.deepEqual(summary.payload, expectedSummary);
      assert.deepEqual([...supportedSections].sort(), [...summary.payload.pages.sections].sort());
      const expected = nativeSection(report, 'names');
      const expectedBytes = Buffer.from(expected.text, 'utf8');
      const expectedDocument = JSON.parse(expected.text);
      assert.equal(expectedDocument.schema, 'shift.agent-census-section.v1');
      assert.equal(expectedDocument.projectId, PROJECT);
      assert.equal(expectedDocument.asOf, AS_OF);
      assert.equal(expectedDocument.reportSnapshot, report.snapshot);
      assert.equal(expectedDocument.section, 'names');
      assert.equal(expectedDocument.timezone, 'UTC');
      assert.equal(expectedDocument.fullEvidenceSection, 'roster');
      assert.equal(expectedDocument.names.length, report.roster.length);
      for (let index = 0; index < report.roster.length; index++) {
        const { aliases, identityEvidence, evidence, ...named } = report.roster[index];
        assert.deepEqual(expectedDocument.names[index], { ...named, evidenceCount: evidence.length });
      }
      assert.ok(bytes(expectedDocument.names[0]) > 2048,
        'The intact named row requires multiple bounded responses.');

      const assertNamesPage = (page, reference, offset, limitBytes) => {
        assert.equal(page.ok, true);
        assert.equal(page.schema, 'shift.agent-census-page.v1');
        assert.equal(page.schemaVersion, 1);
        assert.equal(page.format, 'json');
        assert.equal(page.projectId, PROJECT);
        assert.equal(page.asOf, AS_OF);
        assert.equal(page.section, 'names');
        assert.equal(page.offsetUnit, 'UTF-8-bytes');
        assert.equal(page.offset, offset);
        assert.equal(page.snapshot, reference.snapshot);
        assert.equal(page.reportSnapshot, reference.reportSnapshot);
        const whole = Buffer.from(reference.text, 'utf8'), chunk = Buffer.from(page.chunk, 'utf8');
        assert.equal(page.totalBytes, whole.length);
        assert.ok(chunk.length <= limitBytes);
        assert.deepEqual(chunk, whole.subarray(offset, offset + chunk.length));
        assert.equal(page.chunk.includes('\uFFFD'), false);
        if (offset + chunk.length === whole.length) assert.equal(page.nextOffset, null);
        else {
          assert.ok(chunk.length > 0, 'Every non-EOF names page advances.');
          assert.equal(page.nextOffset, offset + chunk.length);
        }
      };
      const pageArgs = { source: SOURCE, view: 'page', section: 'names', limitBytes: 900 };
      const firstObserved = await query(pageArgs), first = firstObserved.payload;
      assertNamesPage(first, expected, 0, 900);
      assert.notEqual(first.nextOffset, null);
      const minimum = await query({ ...pageArgs, limitBytes: 64 });
      assertNamesPage(minimum.payload, expected, 0, 64);
      assert.ok(Buffer.byteLength(minimum.payload.chunk, 'utf8') > 0);

      const oversizedId = 'census-id-' + 'Q"\\'.repeat(200) + 'names';
      await withoutProjectReads(f, async () => {
        const before = io.sourceOpens;
        await session.protocolIdRefusalWithId('shift_agents_census', pageArgs, oversizedId);
        assert.equal(io.sourceOpens, before, 'Oversized names IDs never acquire observation bytes.');
      });
      const escapedId = 'census-id-' + 'Q"\\'.repeat(99) + 'names';
      assert.equal(rpcIdBytes(escapedId), 512);
      assert.ok(bytes(modernFrame(firstObserved.neutral, escapedId)) > 2048);
      const escaped = await query(pageArgs, undefined, escapedId);
      assertNamesPage(escaped.payload, expected, 0, 900);
      assert.ok(Buffer.byteLength(escaped.payload.chunk, 'utf8') > 0);
      assert.ok(Buffer.byteLength(escaped.payload.chunk, 'utf8') <
        Buffer.byteLength(first.chunk, 'utf8'));
      assert.ok(bytes(modernFrame(escaped.neutral, escapedId)) <= 2048);

      const chunks = [];
      let page = first, offset = 0;
      while (true) {
        assert.ok(chunks.length < 256, 'Names traversal must finish with finite byte progress.');
        assertNamesPage(page, expected, offset, 900);
        chunks.push(Buffer.from(page.chunk, 'utf8'));
        if (page.nextOffset === null) break;
        offset = page.nextOffset;
        page = (await query({ ...pageArgs, offset, snapshot: first.snapshot })).payload;
      }
      const reconstructed = Buffer.concat(chunks);
      assert.deepEqual(reconstructed, expectedBytes);
      assert.deepEqual(JSON.parse(reconstructed.toString('utf8')), expectedDocument);
      const eof = await query({ ...pageArgs, offset: expectedBytes.length, snapshot: first.snapshot });
      assertNamesPage(eof.payload, expected, expectedBytes.length, 900);
      assert.equal(eof.payload.chunk, '');
      await query({ ...pageArgs, section: 'roster', offset: first.nextOffset,
        snapshot: first.snapshot }, 'CENSUS_SNAPSHOT_MISMATCH');

      const changedCoverage = structuredClone(f.data);
      changedCoverage.coverage[0].status = 'partial';
      changedCoverage.coverage[0].reason = 'Synthetic observation gap.';
      const changedReport = buildAgentCensus(changedCoverage,
        { asOf: AS_OF, timezone: 'UTC', freshnessMinutes: 30 });
      const changedNames = nativeSection(changedReport, 'names');
      assert.deepEqual(JSON.parse(changedNames.text).names, expectedDocument.names);
      assert.notEqual(changedReport.snapshot, report.snapshot);
      assert.notEqual(changedNames.snapshot, first.snapshot);
      await withSource(f, changedCoverage, async () => {
        await query({ ...pageArgs, offset: first.nextOffset, snapshot: first.snapshot },
          'CENSUS_SNAPSHOT_MISMATCH');
        const fresh = await query(pageArgs);
        assertNamesPage(fresh.payload, changedNames, 0, 900);
        assert.equal(fresh.payload.reportSnapshot, changedReport.snapshot);
      });

      const negotiated = { era: session.negotiatedEra, protocolVersion: session.protocolVersion };
      await session.close();
      assert.deepEqual(io.forbidden, []);
      assert.deepEqual(subprocesses.calls, []);
      const sourceAcquisitions = requests.reduce((total, request) => total + request.acquisitions, 0);
      assert.equal(sourceAcquisitions, requests.length);
      io.restore();
      subprocesses.restore();
      assert.deepEqual(fs.readFileSync(f.profileFile), f.profileBytes);
      assert.deepEqual(fs.readFileSync(f.sourceFile), f.sourceBytes);
      assert.deepEqual(tree(f.root), originalTree);
      assert.equal(fs.existsSync(f.dbPath), false);
      assert.equal(fs.existsSync(f.detailsPath), false);
      t.diagnostic(JSON.stringify({ ...negotiated, tool: 'shift_agents_census', section: 'names',
        requests: requests.length, sourceAcquisitions,
        sourcePathOpensIncludingFixtureWork: io.sourceOpens,
        reconstructedBytes: reconstructed.length, pages: chunks.length,
        minimumPageBytes: Buffer.byteLength(minimum.payload.chunk, 'utf8'),
        escapedIdPageBytes: Buffer.byteLength(escaped.payload.chunk, 'utf8'),
        maximumNeutralBytes: Math.max(...requests.map(row => row.neutralBytes)),
        maximumObservedFrameBytes: Math.max(...requests.map(row => row.frameBytes)),
        nativeHelperCalls: 0, fixtureUnchanged: true }));
    });
}
