// Incremental actual-request-ID fitting for the existing guarded source byte reader.
// Real owned source files and both official SDK eras; no native process or source policy changes.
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
import { createReadOnlyServer } from '../../src/mcp-server.mjs';
import { loadProject } from '../../src/profile-composition.mjs';
import { readSourcePage } from '../../src/source-read.mjs';
import { VERSION } from '../../src/version.mjs';

const TOOL = 'shift_source_read';
const PROJECT = 'source-read-actual-id-c7adfb63';
const PRIVATE = 'NEVER_EMIT_SOURCE_READ_PRIVATE_FIXTURE_5774';
const SOURCE_TOOLS = [
  'shift_doctor', TOOL, 'shift_source_list', 'shift_source_find', 'shift_source_paths',
];
const ORDINARY_TOOLS = [...SOURCE_TOOLS,
  'shift_roles_list', 'shift_roles_show', 'shift_roles_next',
  'shift_usage_status', 'shift_usage_summary', 'shift_usage_page', 'shift_usage_compare',
  'shift_tasks_list', 'shift_agents_census', 'shift_game_capabilities', 'shift_tasks_show',
  'shift_requests_show', 'shift_history', 'shift_command_check', 'shift_deployments', 'shift_tasks_next',
  'shift_tasks_acceptance', 'shift_tasks_text', 'shift_details_show',
];
const FIXED = {
  MCP_OUTPUT_TOO_LARGE: 'A complete result item cannot fit the MCP output budget.',
  SOURCE_READ_SHA256_MISMATCH: 'The source does not match the requested checksum.',
};
const CLIENT_INFO = { name: 'source-read-actual-id-consumer', version: '1' };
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

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-source-read-actual-id-')));
  const cleanups = [];
  t.after(async () => {
    const errors = [];
    for (const close of cleanups.reverse()) try { await close(); } catch (error) { errors.push(error); }
    try { fs.rmSync(root, { recursive: true, force: true }); } catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Owned source-read actual-ID cleanup failed.');
  });
  const helper = path.join(root, 'absent-helper-' + PRIVATE + '.exe');
  const unicodeHead = '\ufefffirst\r\nsecond\r\n';
  const unicode = Buffer.from(unicodeHead + ('\u96ea\u{1f600}"\\ third line\r\n').repeat(90) + 'tail\r\n');
  const contents = new Map([
    ['src/ascii.txt', Buffer.from('A'.repeat(2048))],
    ['src/unicode.txt', unicode],
    ['src/terminal.txt', Buffer.from('T'.repeat(700))],
    ['src/one-scalar.txt', Buffer.from('\u{1f600}', 'utf8')],
    ['src/empty.txt', Buffer.alloc(0)],
  ]);
  const make = (name, sourceOnly) => {
    const projectRoot = path.join(root, name), privateRoot = path.join(projectRoot, '.nomera-shift');
    fs.mkdirSync(privateRoot, { recursive: true }); fs.mkdirSync(path.join(projectRoot, 'src'));
    // Keep enough legal project metadata to narrow a full ASCII page
    // under both server identities, including short release versions.
    const projectId = sourceOnly ? (PROJECT + '-source').padEnd(64, 'x') : PROJECT;
    const profile = sourceOnly
      ? { schemaVersion: 1, kind: 'source-only', projectId, sourceRead: { roots: ['src'] } }
      : { schemaVersion: 1, projectId,
        storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: helper, helperSha256: '0'.repeat(64) },
        artifactRoots: ['absent-artifacts'], runner: { module: 'absent-inspector.mjs' },
        sourceRead: { roots: ['src'] } };
    const profileFile = path.join(privateRoot, 'profile.json');
    const profileBytes = Buffer.from(JSON.stringify(profile) + '\n');
    fs.writeFileSync(profileFile, profileBytes, { flag: 'wx' });
    const files = new Map();
    for (const [relative, data] of contents) {
      const file = path.join(projectRoot, ...relative.split('/'));
      fs.writeFileSync(file, data, { flag: 'wx' }); files.set(relative, file);
    }
    return { projectRoot, privateRoot, projectId, profile, profileFile, profileBytes, files,
      dbPath: path.join(privateRoot, 'coordination.sqlite'), missingArtifacts: path.join(projectRoot, 'absent-artifacts'),
      inspector: path.join(projectRoot, 'absent-inspector.mjs'), details: path.join(privateRoot, 'details') };
  };
  const source = make('source-only', true), ordinary = make('ordinary', false);
  return { root, helper, cleanups, source, ordinary, contents, unicodeHead };
}
function normalized(file) {
  if (typeof file !== 'string') return null;
  const value = path.resolve(file);
  return process.platform === 'win32' ? value.toLowerCase() : value;
}
async function deadline(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Source-read actual-ID fixture timed out.')), 15000);
    })]);
  } finally { clearTimeout(timer); }
}


function forbidProcesses() {
  const names = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const originals = new Map(names.map(name => [name, childProcess[name]]));
  const calls = [];
  let restored = false;
  for (const name of names) childProcess[name] = () => {
    calls.push(name); throw new Error('A source read must not execute any process.');
  };
  syncBuiltinESMExports();
  return { calls, restore() {
    if (restored) return; restored = true;
    for (const [name, original] of originals) childProcess[name] = original;
    syncBuiltinESMExports();
  } };
}

function guardFiles(f) {
  const writes = ['writeFileSync', 'appendFileSync', 'writeSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'rmSync'];
  const names = [...writes, 'lstatSync', 'statSync', 'openSync', 'readFileSync',
    'readdirSync', 'readSync', 'closeSync', 'realpathSync', 'existsSync', 'accessSync'];
  const originals = new Map(names.map(name => [name, fs[name]]));
  const views = [f.ordinary, f.source];
  const denied = [f.helper, ...views.flatMap(view => [view.dbPath, view.missingArtifacts, view.inspector,
    view.details, path.join(view.privateRoot, 'verifications')])].map(normalized);
  const databases = views.map(view => normalized(view.dbPath));
  const sourcePaths = new Set(views.flatMap(view => [...view.files.values()].map(normalized)));
  const root = normalized(f.root), reads = [], operations = [], forbidden = [], descriptors = new Map();
  let active = false, restored = false, dbMetadataChecks = 0, helperAccesses = 0, storeAccesses = 0;
  const reject = label => { forbidden.push(label); throw new Error('Source JSON attempted forbidden I/O.'); };
  for (const [name, original] of originals) {
    if (name === 'readSync') {
      fs[name] = function (fd, ...args) {
        const count = original.call(fs, fd, ...args);
        if (active && descriptors.has(fd)) descriptors.get(fd).bytes += count;
        return count;
      }; continue;
    }
    if (name === 'closeSync') {
      fs[name] = function (fd) {
        try { return original.call(fs, fd); } finally { descriptors.delete(fd); }
      }; continue;
    }
    const wrap = (label, fn) => function (file, ...args) {
      const resolved = normalized(file);
      if (active && resolved && (resolved === root || resolved.startsWith(root + path.sep)))
        operations.push({ operation: label, file: resolved });
      if (name === 'existsSync' || name === 'accessSync') return fn.call(fs, file, ...args);
      if (name === 'lstatSync' && databases.includes(resolved)) {
        dbMetadataChecks++;
        // loadProject may inspect this exact absent path without opening a store.
        fn.call(fs, file, ...args); // The real ENOENT is handled by the existing loader.
        assert.fail('The owned SQLite path must remain absent.');
      }
      const destinations = name === 'renameSync' ? [resolved, normalized(args[0])] : [resolved];
      if (destinations.some(value => value && denied.some(target =>
        value === target || value.startsWith(target + path.sep)))) {
        if (destinations.some(value => value === normalized(f.helper))) helperAccesses++;
        if (destinations.some(value => value && databases.some(db => value === db || value.startsWith(db + path.sep)))) storeAccesses++;
        reject(label);
      }
      if (active && (writes.includes(name) || name === 'readdirSync') &&
        destinations.some(value => value && (value === root || value.startsWith(root + path.sep)))) reject(label);
      if (active && name === 'writeSync') reject(label);
      if (active && sourcePaths.has(resolved) && name === 'openSync') {
        const flags = args[0];
        const readOnly = typeof flags === 'number'
          ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_TRUNC |
            fs.constants.O_CREAT | fs.constants.O_APPEND)) === 0 : flags === 'r' || flags === 'rs';
        if (!readOnly) reject('source open flags');
      }
      const result = fn.call(fs, file, ...args);
      if (active && name === 'openSync' && sourcePaths.has(resolved)) {
        const item = { file: resolved, bytes: 0 }; reads.push(item); descriptors.set(result, item);
      }
      return result;
    };
    fs[name] = wrap(name, original);
    if (name === 'realpathSync') fs[name].native = wrap('realpathSync.native', original.native);
  }
  syncBuiltinESMExports();
  return { reads, operations, forbidden, get dbMetadataChecks() { return dbMetadataChecks; },
    get helperAccesses() { return helperAccesses; }, get storeAccesses() { return storeAccesses; },
    async run(work) {
      assert.equal(active, false); active = true;
      try { return await work(); } finally {
        active = false; assert.equal(descriptors.size, 0, 'Every counted source descriptor closes.');
      }
    },
    restore() {
      if (restored) return; restored = true; active = false;
      for (const [name, original] of originals) fs[name] = original;
      syncBuiltinESMExports();
    },
  };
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
        if (protocolError) {
          // Preserve the SDK's invalid-params control; encoded-ID admission is
          // a separate raw protocol refusal before this application's handler.
          const code = protocolError === true ? -32602 : protocolError;
          assert.equal(frame.result, undefined);
          assert.equal(frame.error?.code, code);
          if (code === -32600) assert.deepEqual(frame.error, {
            code, message: 'The JSON-RPC request ID exceeds 512 encoded bytes.',
          });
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
        assert.ok(count++ < ORDINARY_TOOLS.length);
        const page = await deadline(client.listTools(cursor === undefined ? {} : { cursor }));
        tools.push(...page.tools); cursor = page.nextCursor;
      } while (cursor !== undefined);
      return tools;
    };
    return { call, callWithId, catalogue, close, negotiatedEra, protocolVersion };
  } catch (error) { await close(); throw error; }
}


const fits = (page, id) => bytes(textResult(page)) <= 1792 && bytes(modernFrame(textResult(page), id)) <= 2048;
const fixedOutputError = textResult({ ok: false, error: {
  code: 'MCP_OUTPUT_TOO_LARGE', message: FIXED.MCP_OUTPUT_TOO_LARGE,
} }, true);
const errorFits = id => bytes(modernFrame(fixedOutputError, id)) <= 2048;
const encodedIdBytes = id => Buffer.byteLength(JSON.stringify(id), 'utf8');
function legalBoundaryId() {
  const label = 'source-read-legal:"\\\u{1f600}';
  const id = label + 'x'.repeat(512 - encodedIdBytes(label));
  assert.equal(encodedIdBytes(id), 512);
  return id;
}
function finiteId(label, predicate) {
  for (let count = 0; count <= 2048; count++) {
    const id = 'source-read-' + label + ':"\\\u{1f600}' + 'x'.repeat(count);
    if (predicate(id)) return id;
  }
  assert.fail('No finite actual-ID boundary for ' + label + '.');
}
function assertError(observation, code) {
  assert.equal(typeof FIXED[code], 'string');
  assert.equal(observation.frame.result.isError, true);
  assert.deepEqual(observation.payload, { ok: false, error: { code, message: FIXED[code] } });
}
function prefix(page, text) {
  const next = page.offset + Buffer.byteLength(text);
  return { ...page, chunk: text, nextOffset: next < page.totalBytes ? next : null };
}
function assertPage(observation, data, projectId, offset, snapshot) {
  assert.equal(observation.frame.result.isError ?? false, false);
  const page = observation.payload;
  assert.deepEqual(Object.keys(page), ['ok', 'kind', 'projectId', 'offset', 'nextOffset',
    'totalBytes', 'sha256', 'snapshot', 'chunk']);
  assert.equal(page.ok, true); assert.equal(page.kind, 'source-page'); assert.equal(page.projectId, projectId);
  assert.equal(page.offset, offset); assert.equal(page.totalBytes, data.length);
  assert.equal(page.sha256, sha(data)); assert.match(page.snapshot, /^[0-9a-f]{64}$/);
  if (snapshot !== undefined) assert.equal(page.snapshot, snapshot);
  assert.equal(typeof page.chunk, 'string'); assert.equal(page.chunk.isWellFormed(), true);
  const chunk = Buffer.from(page.chunk), end = offset + chunk.length;
  assert.ok(end <= data.length);
  assert.deepEqual(chunk, data.subarray(offset, end));
  assert.equal(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(chunk), page.chunk);
  assert.equal(page.nextOffset, end < data.length ? end : null);
  assert.ok(chunk.length > 0 || offset === data.length, 'A nonterminal source page must make positive byte progress.');
  return page;
}



for (const era of ['legacy', 'modern']) {
  test('MCP source read actual ID: ' + era, { timeout: 45000, concurrency: false }, async t => {
    const f = fixture(t), beforeTree = tree(f.root), sessions = [], observations = [], directCases = [], protocolCases = [];
    const processes = forbidProcesses(); f.cleanups.push(() => processes.restore());
    const io = guardFiles(f); f.cleanups.push(() => io.restore());
    const attach = async server => {
      let session;
      f.cleanups.push(async () => { if (session) await session.close(); else await deadline(server.close()); });
      session = await connect(server, era); sessions.push(session); return session;
    };
    const primary = await attach(createReadOnlyServer({ projectPath: f.source.projectRoot, env: {} }));
    const ordinary = await attach(createReadOnlyServer({ projectPath: f.ordinary.projectRoot, env: {} }));
    assert.deepEqual((await primary.catalogue()).map(tool => tool.name), SOURCE_TOOLS);
    assert.deepEqual((await ordinary.catalogue()).map(tool => tool.name), ORDINARY_TOOLS);
    assert.equal(io.reads.length, 0);
    const query = async (label, session, view, args, id) => {
      const before = io.reads.length;
      const result = await io.run(() => id === undefined ? session.call(TOOL, args) : session.callWithId(TOOL, args, id));
      const acquisitions = io.reads.slice(before), data = f.contents.get(args.path);
      assert.equal(acquisitions.length, 1, label + ': fitting must not acquire the source again.');
      assert.equal(acquisitions[0].file, normalized(view.files.get(args.path)));
      assert.equal(acquisitions[0].bytes, data.length, label + ': the guarded reader acquires the whole source.');
      assert.deepEqual(io.forbidden, []); assert.deepEqual(processes.calls, []);
      observations.push({ label, mode: view === f.source ? 'source-only' : 'ordinary',
        sourceBodyReads: acquisitions.length, sourceBytesRead: acquisitions[0].bytes,
        idBytes: typeof result.frame.id === 'string' ? Buffer.byteLength(result.frame.id) : null,
        encodedIdBytes: typeof result.frame.id === 'string' ? encodedIdBytes(result.frame.id) : null,
        neutralBytes: result.neutralBytes, frameBytes: result.frameBytes });
      return result;
    };
    const read = (label, args, id) => query(label, primary, f.source, args, id);
    const refuseId = async (label, args, id) => {
      assert.ok(encodedIdBytes(id) > 512);
      const before = { reads: io.reads.length, operations: io.operations.length,
        dbMetadataChecks: io.dbMetadataChecks, helperAccesses: io.helperAccesses, storeAccesses: io.storeAccesses };
      const result = await io.run(() => primary.callWithId(TOOL, args, id, -32600));
      assert.equal(result.frame.id, id);
      assert.deepEqual({ reads: io.reads.length, operations: io.operations.length,
        dbMetadataChecks: io.dbMetadataChecks, helperAccesses: io.helperAccesses, storeAccesses: io.storeAccesses }, before,
      label + ': protocol admission must perform no project/profile/source acquisition.');
      assert.deepEqual(io.forbidden, []); assert.deepEqual(processes.calls, []);
      protocolCases.push({ label, encodedIdBytes: encodedIdBytes(id), frameBytes: result.frameBytes,
        wholeId: result.frame.id === id, sourceBodyReads: 0, ownedFileOperations: 0, code: result.frame.error.code });
      return result;
    };
    const legalId = legalBoundaryId();
    const ascii = f.contents.get('src/ascii.txt');
    const loaded = loadProject(f.source.projectRoot, {
      purpose: 'source', expectedKind: 'source-only',
      resolveArtifactRoots: false, validateCapabilityProfiles: true,
    });
    const directBefore = io.reads.length;
    const nativePage = await io.run(() => readSourcePage(loaded, { path: 'src/ascii.txt' }));
    const acquired = io.reads.slice(directBefore);
    assert.equal(acquired.length, 1); assert.equal(acquired[0].bytes, ascii.length);
    assert.equal(acquired[0].file, normalized(f.source.files.get('src/ascii.txt')));
    directCases.push({ label: 'real-producer-control', sourceBodyReads: 1, sourceBytesRead: acquired[0].bytes });
    assert.equal(Buffer.byteLength(nativePage.chunk), 1024); assert.equal(nativePage.nextOffset, 1024);
    assert.ok(bytes(textResult(nativePage)) <= 1792, 'The unchanged old neutral predicate accepts this acquired page.');
    const small = await read('small-id-exact-producer-page', { path: 'src/ascii.txt' });
    assert.deepEqual(assertPage(small, ascii, f.source.projectId, 0), nativePage);

    const narrowingId = finiteId('ascii-narrow', id =>
      !fits(nativePage, id) && fits(prefix(nativePage, 'A'.repeat(400)), id)
        && !fits(prefix(nativePage, 'A'.repeat(700)), id) && errorFits(id));
    assert.ok(bytes(modernFrame(textResult(nativePage), narrowingId)) > 2048);
    assert.ok(encodedIdBytes(narrowingId) > 512);
    await refuseId('historical-ascii-narrow-id', { path: 'src/ascii.txt' }, narrowingId);
    assert.equal(encodedIdBytes(legalId + 'x'), 513);
    await refuseId('encoded-id-513-boundary', { path: 'src/ascii.txt' }, legalId + 'x');
    assert.ok(bytes(modernFrame(textResult(nativePage), legalId)) > 2048,
      'The legal 512-byte ID must exercise actual-frame narrowing of this acquired ASCII page.');
    const fitId = 'a'.repeat(2048 - bytes(modernFrame(textResult(nativePage), '')));
    assert.ok(encodedIdBytes(fitId) < 512);
    assert.equal(bytes(modernFrame(textResult(nativePage), fitId)), 2048);
    const exact = await read('exact-ascii-page', { path: 'src/ascii.txt' }, fitId);
    assert.deepEqual(assertPage(exact, ascii, f.source.projectId, 0), nativePage);
    const firstResult = await read('legal-512-ascii-page', { path: 'src/ascii.txt' }, legalId);
    assert.equal(bytes(modernFrame(firstResult.neutral, legalId)), 2048);
    const first = assertPage(firstResult, ascii, f.source.projectId, 0, nativePage.snapshot);
    assert.ok(first.chunk.length >= 400 && first.chunk.length < nativePage.chunk.length);
    assert.equal(fits(prefix(nativePage, nativePage.chunk.slice(0, first.chunk.length + 1)), legalId), false,
      'One more ASCII byte cannot fit the admitted request frame.');
    const chunks = [Buffer.from(first.chunk)], asciiCursors = [{ offset: 0, nextOffset: first.nextOffset }];
    let offset = first.nextOffset, iterations = 0;
    while (offset !== null) {
      assert.ok(iterations++ < 20);
      const page = assertPage(await read('ascii-continuation-' + iterations,
        { path: 'src/ascii.txt', offset, snapshot: first.snapshot }, legalId),
      ascii, f.source.projectId, offset, first.snapshot);
      chunks.push(Buffer.from(page.chunk)); asciiCursors.push({ offset, nextOffset: page.nextOffset });
      offset = page.nextOffset;
    }
    assert.deepEqual(Buffer.concat(chunks), ascii);
    const asciiFitting = { oldNeutralBytes: bytes(textResult(nativePage)),
      unchangedPageModernBytes: bytes(modernFrame(textResult(nativePage), legalId)),
      narrowedModernBytes: bytes(modernFrame(firstResult.neutral, legalId)),
      idBytes: Buffer.byteLength(legalId), firstChunkBytes: Buffer.byteLength(first.chunk),
      totalBytes: ascii.length, cursors: asciiCursors, reconstructed: true };

    const unicode = f.contents.get('src/unicode.txt'), unicodeChunks = [], unicodeCursors = [];
    const unicodeSmall = await read('unicode-small-id-frame-witness', { path: 'src/unicode.txt' });
    const unicodeSmallPage = assertPage(unicodeSmall, unicode, f.source.projectId, 0);
    assert.ok(bytes(modernFrame(unicodeSmall.neutral, legalId)) > 2048,
      'The unchanged Unicode data has a real actual-ID output boundary under the legal 512-byte ID.');
    let unicodeSnapshot, unicodeOffset = 0, unicodePages = 0;
    do {
      assert.ok(unicodePages++ < 30);
      const page = assertPage(await read('unicode-page-' + unicodePages, { path: 'src/unicode.txt',
        ...(unicodeOffset === 0 ? {} : { offset: unicodeOffset, snapshot: unicodeSnapshot }) }, legalId),
      unicode, f.source.projectId, unicodeOffset, unicodeSnapshot);
      unicodeSnapshot ??= page.snapshot;
      if (unicodeOffset === 0) {
        assert.equal(page.chunk.startsWith('\ufeff'), true);
        assert.ok(Buffer.byteLength(page.chunk) < Buffer.byteLength(unicodeSmallPage.chunk));
      }
      unicodeChunks.push(Buffer.from(page.chunk)); unicodeCursors.push({ offset: unicodeOffset, nextOffset: page.nextOffset });
      unicodeOffset = page.nextOffset;
    } while (unicodeOffset !== null);
    assert.deepEqual(Buffer.concat(unicodeChunks), unicode);
    const lineOffset = Buffer.byteLength(f.unicodeHead);
    const line = assertPage(await read('line-three-initial', { path: 'src/unicode.txt', line: 3 }, legalId),
      unicode, f.source.projectId, lineOffset, unicodeSnapshot);
    assert.ok(line.nextOffset !== null);
    const lineNext = assertPage(await read('line-then-byte-continuation', { path: 'src/unicode.txt',
      offset: line.nextOffset, snapshot: line.snapshot }, legalId),
    unicode, f.source.projectId, line.nextOffset, line.snapshot);
    assert.deepEqual(Buffer.from(line.chunk + lineNext.chunk),
      unicode.subarray(lineOffset, line.nextOffset + Buffer.byteLength(lineNext.chunk)));

    const terminalBytes = f.contents.get('src/terminal.txt');
    const terminal = assertPage(await read('terminal-small-id-control', { path: 'src/terminal.txt' }),
      terminalBytes, f.source.projectId, 0);
    assert.equal(terminal.chunk, terminalBytes.toString('utf8')); assert.equal(terminal.nextOffset, null);
    const terminalId = finiteId('terminal-narrow', id =>
      !fits(terminal, id) && fits(prefix(terminal, 'T'.repeat(100)), id) && errorFits(id));
    assert.ok(encodedIdBytes(terminalId) > 512);
    assert.ok(bytes(modernFrame(textResult(terminal), terminalId)) > 2048);
    await refuseId('historical-terminal-narrow-id', { path: 'src/terminal.txt' }, terminalId);
    assert.equal(fits(terminal, legalId), true);
    const legalTerminal = assertPage(await read('legal-512-original-terminal', { path: 'src/terminal.txt' }, legalId),
      terminalBytes, f.source.projectId, 0, terminal.snapshot);
    assert.deepEqual(legalTerminal, terminal);

    // Use a real scalar-aligned terminal suffix of the unchanged Unicode file.
    // It fits whole with the small ID, but needs continuation with an admitted 512-byte ID.
    const terminalSuffix = Buffer.from(('\u96ea\u{1f600}"\\ third line\r\n').repeat(40) + 'tail\r\n');
    assert.equal(terminalSuffix.length, 886);
    const terminalOffset = unicode.length - terminalSuffix.length;
    assert.deepEqual(unicode.subarray(terminalOffset), terminalSuffix);
    const unicodeTerminalResult = await read('unicode-terminal-small-id-control', {
      path: 'src/unicode.txt', offset: terminalOffset, snapshot: unicodeSnapshot });
    const unicodeTerminal = assertPage(unicodeTerminalResult, unicode, f.source.projectId, terminalOffset, unicodeSnapshot);
    assert.equal(unicodeTerminal.nextOffset, null);
    assert.deepEqual(Buffer.from(unicodeTerminal.chunk), terminalSuffix);
    assert.ok(bytes(modernFrame(unicodeTerminalResult.neutral, legalId)) > 2048);
    const partial = assertPage(await read('legal-512-acquired-terminal-narrowing', {
      path: 'src/unicode.txt', offset: terminalOffset, snapshot: unicodeSnapshot }, legalId),
      unicode, f.source.projectId, terminalOffset, unicodeSnapshot);
    assert.ok(partial.nextOffset > terminalOffset && partial.nextOffset < unicode.length);
    const remainder = assertPage(await read('terminal-narrowing-resume', { path: 'src/unicode.txt',
      offset: partial.nextOffset, snapshot: unicodeSnapshot }),
    unicode, f.source.projectId, partial.nextOffset, unicodeSnapshot);
    assert.equal(remainder.nextOffset, null);
    assert.deepEqual(Buffer.from(partial.chunk + remainder.chunk), terminalSuffix);

    const empty = assertPage(await read('empty-file', { path: 'src/empty.txt' }),
      f.contents.get('src/empty.txt'), f.source.projectId, 0);
    assert.equal(empty.chunk, ''); assert.equal(empty.nextOffset, null);
    const eof = assertPage(await read('true-eof', { path: 'src/ascii.txt', offset: ascii.length,
      snapshot: nativePage.snapshot }), ascii, f.source.projectId, ascii.length, nativePage.snapshot);
    assert.equal(eof.chunk, ''); assert.equal(eof.nextOffset, null);
    // The actual producer emits no source path: it bounds projectId to 96 ASCII
    // characters, counters to 16 MiB and both hashes to 64 hexadecimal digits.
    // EOF therefore fits every admitted ID; the original wider ID below now
    // exercises protocol admission before the producer can be called.
    const eofId = finiteId('eof-refusal', id => !fits(eof, id) && errorFits(id));
    assert.ok(encodedIdBytes(eofId) > 512);
    assert.ok(bytes(modernFrame(textResult(eof), eofId)) > 2048);
    await refuseId('historical-eof-metadata-id', { path: 'src/ascii.txt', offset: ascii.length,
      snapshot: nativePage.snapshot }, eofId);
    const legalEof = assertPage(await read('legal-512-true-eof', { path: 'src/ascii.txt', offset: ascii.length,
      snapshot: nativePage.snapshot }, legalId), ascii, f.source.projectId, ascii.length, nativePage.snapshot);
    assert.deepEqual(legalEof, eof);
    // ASCII prefixes here grow monotonically: the acquired page is nonterminal,
    // its first scalar is one byte, and increasing numeric cursors cannot shrink.
    const minimum = prefix(nativePage, 'A');
    const minimumId = finiteId('one-scalar-refusal', id => !fits(minimum, id) && errorFits(id));
    assert.ok(encodedIdBytes(minimumId) > 512);
    assert.ok(bytes(modernFrame(textResult(minimum), minimumId)) > 2048);
    await refuseId('historical-minimum-one-scalar-id', { path: 'src/ascii.txt' }, minimumId);
    // The same bounded header plus any one allowed Unicode scalar also fits.
    // Do not manufacture a legal application refusal using an unsupported page.
    assert.equal(fits(minimum, legalId), true,
      'The original minimum-scalar overflow premise is not present under this legal ID.');
    // This is an actual one-scalar file, independently read at offset zero.
    // The full admitted 512-byte ID preserves its complete page and real snapshot.
    const oneScalarPath = 'src/one-scalar.txt', oneScalarBytes = f.contents.get(oneScalarPath);
    assert.equal(oneScalarBytes.length, 4);
    assert.equal([...oneScalarBytes.toString('utf8')].length, 1);
    const oneScalarSmall = assertPage(await read('one-scalar-small-id-control',
      { path: oneScalarPath, offset: 0 }), oneScalarBytes, f.source.projectId, 0);
    assert.equal(oneScalarSmall.chunk, '\u{1f600}');
    assert.equal(oneScalarSmall.nextOffset, null);
    const oneScalarResult = await read('legal-512-initial-one-scalar',
      { path: oneScalarPath, offset: 0 }, legalId);
    const oneScalar = assertPage(oneScalarResult, oneScalarBytes, f.source.projectId, 0, oneScalarSmall.snapshot);
    assert.equal(oneScalarResult.frame.id, legalId);
    assert.equal(encodedIdBytes(oneScalarResult.frame.id), 512);
    assert.deepEqual(oneScalar, oneScalarSmall);
    assert.equal(oneScalar.chunk, '\u{1f600}');
    assert.equal(oneScalar.nextOffset, null);
    assert.ok(bytes(oneScalarResult.frame) <= 2048, 'The real initial one-scalar response fits with the whole legal ID.');
    assert.ok(bytes(modernFrame(oneScalarResult.neutral, legalId)) <= 2048);
    assertError(await read('unchanged-expected-sha-refusal',
      { path: 'src/ascii.txt', sha256: '0'.repeat(64) }), 'SOURCE_READ_SHA256_MISMATCH');

    const ordinaryPage = assertPage(await query('ordinary-small-id-control', ordinary, f.ordinary,
      { path: 'src/ascii.txt' }), ascii, f.ordinary.projectId, 0);
    assert.deepEqual({ ...ordinaryPage, projectId: nativePage.projectId, snapshot: nativePage.snapshot }, nativePage);
    assert.notEqual(ordinaryPage.snapshot, nativePage.snapshot);
    const actualEra = primary.negotiatedEra, protocolVersion = primary.protocolVersion;
    let sessionsClosed = 0;
    for (const session of sessions) {
      assert.equal(session.negotiatedEra, era); assert.equal(session.protocolVersion, protocolVersion);
      await session.close(); sessionsClosed++;
    }
    assert.equal(sessionsClosed, 2);
    const sourceBodyReads = observations.reduce((sum, row) => sum + row.sourceBodyReads, 0);
    const directSourceBodyReads = directCases.reduce((sum, row) => sum + row.sourceBodyReads, 0);
    assert.equal(io.reads.length, sourceBodyReads + directSourceBodyReads);
    assert.equal(sourceBodyReads, observations.length);
    assert.equal(protocolCases.length, 5);
    assert.ok(protocolCases.every(row => row.code === -32600 && row.wholeId && row.sourceBodyReads === 0 && row.ownedFileOperations === 0));
    assert.deepEqual(processes.calls, []); assert.deepEqual(io.forbidden, []);
    assert.equal(io.helperAccesses, 0); assert.equal(io.storeAccesses, 0);
    const dbPathMetadataChecks = io.dbMetadataChecks;
    io.restore(); processes.restore();
    for (const view of [f.source, f.ordinary]) {
      assert.deepEqual(fs.readFileSync(view.profileFile), view.profileBytes);
      assert.equal(fs.existsSync(view.dbPath), false); assert.equal(fs.existsSync(view.details), false);
      assert.equal(fs.existsSync(view.inspector), false); assert.equal(fs.existsSync(view.missingArtifacts), false);
    }
    assert.deepEqual(tree(f.root), beforeTree);
    fs.rmSync(f.root, { recursive: true, force: true });
    assert.equal(fs.existsSync(f.root), false);
    t.diagnostic('SOURCE_READ_ACTUAL_ID_MCP_DIAGNOSTIC ' + JSON.stringify({
      era: actualEra, protocolVersion, calls: observations.length, appResults: observations.length,
      cases: observations, protocolCases, protocolRefusals: protocolCases.length,
      sourceBodyReads, directProducerCalls: directCases.length,
      directSourceBodyReads, directCases, dbPathMetadataChecks, asciiFitting,
      unicode: { totalBytes: unicode.length, pages: unicodePages, cursors: unicodeCursors, reconstructed: true,
        line: { number: 3, byteOffset: lineOffset, nextOffset: line.nextOffset, continuedOffset: lineNext.offset } },
      terminal: { originalAsciiBytes: terminalBytes.length, originalAsciiLegalIdComplete: true,
        actualSource: 'src/unicode.txt', suffixBytes: terminalSuffix.length, initialOffset: terminalOffset,
        acquiredNextOffset: unicodeTerminal.nextOffset, exposedNextOffset: partial.nextOffset,
        resumedNextOffset: remainder.nextOffset, reconstructed: true },
      emptyAndEof: { emptyBytes: 0, eofOffset: eof.offset, historicalProtocolRefusals: 2,
        legal512EofComplete: true, legal512MinimumScalarFits: true },
      oneScalar: { source: oneScalarPath, scalar: oneScalar.chunk, byteLength: oneScalarBytes.length,
        offset: oneScalar.offset, nextOffset: oneScalar.nextOffset, sha256: oneScalar.sha256,
        snapshot: oneScalar.snapshot, encodedIdBytes: encodedIdBytes(oneScalarResult.frame.id),
        neutralBytes: oneScalarResult.neutralBytes, frameBytes: oneScalarResult.frameBytes,
        modernFrameBytes: bytes(modernFrame(oneScalarResult.neutral, legalId)) },
      unchangedFailureSmoke: 'SOURCE_READ_SHA256_MISMATCH',
      maxNeutralBytes: Math.max(...observations.map(row => row.neutralBytes)),
      maxFrameBytes: Math.max(...observations.map(row => row.frameBytes)),
      forbiddenProcesses: processes.calls.length, forbiddenFileAccesses: io.forbidden.length,
      helperAccesses: io.helperAccesses, storeAccesses: io.storeAccesses,
      sessionsClosed, fixtureUnchanged: true, fixtureRemoved: true,
      note: 'One real source descriptor acquisition per admitted MCP request, including errors/EOF; one separately counted direct producer control. Five whole-ID protocol refusals perform no project/profile/source acquisition. Original over-cap output predicates remain arithmetic witnesses, not admitted application-output refusals. Existing guarded filesystem and official in-memory SDK transport; no native backend/installed acceptance, grant change or caller feature.',
    }));
  });
}
