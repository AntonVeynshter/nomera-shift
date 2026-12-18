import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { loadProject } from '../src/profile-composition.mjs';
import { readSourcePage } from '../src/source-read.mjs';
import { findSourcePage } from '../src/source-find.mjs';

const mcpBin = fileURLToPath(new URL('../bin/nomera-shift-mcp.mjs', import.meta.url));
const marker = 'SOURCE_ONLY_MCP_PRIVATE_INPUT_5774';
const hash = value => createHash('sha256').update(value).digest('hex');
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const toolNames = ['shift_doctor', 'shift_source_read', 'shift_source_list', 'shift_source_find', 'shift_source_paths'];

function fixture(t) {
  const outer = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-source-only-mcp-'));
  const root = path.join(outer, 'view');
  const dbPath = path.join(root, '.nomera-shift', 'coordination.sqlite');
  const cleanups = [];
  t.after(async () => {
    const errors = [];
    for (const close of cleanups.reverse()) try { await close(); } catch (error) { errors.push(error); }
    try { fs.rmSync(outer, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Owned source-only fixture cleanup failed');
  });
  fs.mkdirSync(path.join(root, '.nomera-shift'), { recursive: true });
  let configuration = { schemaVersion: 1, kind: 'source-only', projectId: 'source-only-mcp-fixture',
    sourceRead: { roots: ['src'], files: ['DECISIONS.md'] } };
  const write = (relative, value) => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
    return file;
  };
  const persist = ({ atomic = false } = {}) => {
    const encoded = JSON.stringify(configuration, null, 2) + '\n';
    if (!atomic) return write('.nomera-shift/profile.json', encoded);
    const temporary = write('.nomera-shift/profile.json.next', encoded);
    fs.renameSync(temporary, path.join(root, '.nomera-shift', 'profile.json'));
  };
  const contents = '\ufeff' + ('const token = object;\r\n' + '\\'.repeat(32) + '\t"Ø😀"\r\n').repeat(60);
  write('DECISIONS.md', contents);
  write('src/alpha.mjs', 'ordinary source\n');
  write('src/nested/needle.mjs', 'ordinary nested source\n');
  persist();
  return { outer, root, dbPath, contents, cleanups, write, persist,
    get configuration() { return configuration; }, set configuration(value) { configuration = value; } };
}
function childEnv(fx) {
  const env = { TMPDIR: fx.outer, TMP: fx.outer, TEMP: fx.outer };
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'PATH', 'Path'])
    if (process.env[key] !== undefined) env[key] = process.env[key];
  return env;
}
function ordinary(fx) {
  return { schemaVersion: 1, projectId: fx.configuration.projectId,
    storage: { adapter: 'sqlite', file: 'coordination.sqlite' },
    artifactRoots: ['absent-artifacts'], sourceRead: { roots: ['src'], files: ['DECISIONS.md'] } };
}
function tree(root) {
  const entries = [];
  function visit(directory, prefix = '') {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name), relative = prefix + name, stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) entries.push({ path: relative, type: 'link', target: fs.readlinkSync(file) });
      else if (stat.isDirectory()) { entries.push({ path: relative, type: 'directory' }); visit(file, relative + '/'); }
      else entries.push({ path: relative, type: 'file', sha256: hash(fs.readFileSync(file)) });
    }
  }
  visit(root); return entries;
}
function assertPrivate(value, forbidden) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const item of forbidden) for (const spelling of new Set([item, item.replace(/\\/g, '/')])) {
    let encoded = spelling;
    for (let depth = 0; depth < 4; depth += 1) {
      assert.ok(!text.includes(encoded), 'Private fixture value escaped');
      encoded = JSON.stringify(encoded).slice(1, -1);
    }
  }
}
function sourceProfile(fx) {
  return loadProject(fx.root, { purpose: 'source', resolveArtifactRoots: false });
}

async function deadline(promise, milliseconds = 20000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Source-only SDK fixture operation timed out')), milliseconds);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

async function connect(t, fx, era) {
  const [{ Client }, { StdioClientTransport }] = await Promise.all([
    import('@modelcontextprotocol/client'),
    import('@modelcontextprotocol/client/stdio'),
  ]);
  const incoming = [];
  const outgoing = [];
  const errors = [];
  const observations = [];
  let stderr = '';
  const transport = new StdioClientTransport({
    command: process.execPath, args: [mcpBin, '--project', fx.root],
    cwd: fx.outer, env: childEnv(fx), stderr: 'pipe',
  });
  // Record the official SDK transport boundary before Client's era normalization.
  const observed = new Proxy(transport, {
    set(target, property, value) {
      if (property === 'onmessage') {
        target.onmessage = (message, ...rest) => {
          incoming.push(structuredClone(message));
          return value?.(message, ...rest);
        };
      } else if (property === 'onerror') {
        target.onerror = error => { errors.push(error); return value?.(error); };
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
  const client = new Client({ name: 'shift-source-only-fixture', version: '1.0.0' }, options);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await deadline(client.close());
  };
  fx.cleanups.push(close);
  const pending = client.connect(observed);
  transport.stderr?.on('data', chunk => { stderr += chunk.toString(); });
  try { await deadline(pending); }
  catch (error) {
    t.diagnostic('SOURCE_ONLY_MCP_CONNECT_FAILURE ' + JSON.stringify({ era, code: error.code ?? null, stderr }));
    throw error;
  }
  assert.equal(client.getProtocolEra(), era);
  const call = async (name, args = {}) => {
    const start = incoming.length;
    const normalized = await deadline(client.callTool({ name, arguments: args }));
    const frame = incoming.slice(start).findLast(message => Array.isArray(message.result?.content));
    assert.ok(frame, 'No actual SDK source-only response was observed');
    const raw = frame.result;
    assert.equal(raw.content.length, 1);
    assert.deepEqual(Object.keys(raw.content[0]).sort(), ['text', 'type']);
    assert.equal(raw.content[0].type, 'text');
    assert.equal(typeof raw.content[0].text, 'string');
    assert.equal(Object.hasOwn(raw, 'structuredContent'), false);
    const neutral = { content: raw.content };
    if (Object.hasOwn(raw, 'isError')) neutral.isError = raw.isError;
    assert.ok(bytes(neutral) <= 1792, 'Neutral source-only CallToolResult exceeded 1792 bytes');
    assert.ok(bytes(raw) <= 2048, 'Actual SDK source-only result body exceeded 2048 bytes');
    assert.deepEqual(normalized.content, raw.content);
    assert.equal(normalized.isError ?? false, raw.isError ?? false);
    observations.push({ neutral: bytes(neutral), result: bytes(raw) });
    return { payload: JSON.parse(raw.content[0].text), raw, frame };
  };
  const error = async (name, args, code, forbidden = [], expectedDetails = undefined) => {
    const response = await call(name, args);
    assert.equal(response.raw.isError, true);
    assert.deepEqual(Object.keys(response.payload).sort(), ['error', 'ok']);
    assert.deepEqual(Object.keys(response.payload.error).sort(),
      expectedDetails === undefined ? ['code', 'message'] : ['code', 'details', 'message']);
    assert.equal(response.payload.ok, false);
    assert.equal(response.payload.error.code, code);
    if (expectedDetails !== undefined) assert.deepEqual(response.payload.error.details, expectedDetails);
    assertPrivate(response.frame, [marker, fx.root, fx.dbPath, ...forbidden]);
    return response;
  };
  const report = () => {
    assert.equal(stderr, '');
    assert.equal(errors.length, 0);
    const initialized = incoming.find(message => typeof message.result?.protocolVersion === 'string');
    t.diagnostic('SOURCE_ONLY_MCP_WIRE ' + JSON.stringify({
      era: client.getProtocolEra(), legacyProtocolVersion: initialized?.result.protocolVersion ?? null,
      pinnedModernVersion: era === 'modern' ? '2026-07-28' : null,
      resultCount: observations.length,
      maximumNeutralResultBytes: Math.max(0, ...observations.map(item => item.neutral)),
      maximumActualResultBytes: Math.max(0, ...observations.map(item => item.result)),
      maximumDecodedIncomingFrameBytes: Math.max(0, ...incoming.map(bytes)),
      maximumDecodedOutgoingFrameBytes: Math.max(0, ...outgoing.map(bytes)),
      frameMeasurement: 'Official transport JSON.stringify plus newline before Client normalization; JSON-RPC envelopes measured separately',
    }));
  };
  return { call, error, report, close, client };
}

for (const era of ['legacy', 'modern']) {
  test(era + ' source-only MCP supports all five tools with exact file bytes and bounded replies', { timeout: 60000 }, async t => {
    const fx = fixture(t), before = tree(fx.outer), session = await connect(t, fx, era);
    const convenient = await deadline(session.client.listTools({}));
    assert.deepEqual(convenient.tools.map(tool => tool.name), toolNames);
    const catalogue = [];
    let cursor = '0';
    for (let count = 0; count < toolNames.length; count++) {
      const page = await deadline(session.client.listTools({ cursor }));
      assert.ok(page.tools.length > 0);
      if (count === 0) assert.ok(page.tools.length > 1);
      catalogue.push(...page.tools.map(tool => tool.name));
      for (const tool of page.tools) assert.equal(tool.inputSchema.additionalProperties, false);
      assert.equal(page.nextCursor, catalogue.length < toolNames.length ? String(catalogue.length) : undefined);
      if (page.nextCursor === undefined) break;
      assert.equal(page.nextCursor, String(catalogue.length));
      cursor = page.nextCursor;
    }
    assert.deepEqual(catalogue, toolNames);
    const end = await deadline(session.client.listTools({ cursor: String(toolNames.length) }));
    assert.deepEqual(end.tools, []);
    assert.equal(end.nextCursor, undefined);
    for (const [name, args] of [
      ['shift_roles_list', {}],
      ['shift_roles_show', { roleId: 'fixture-role' }],
      ['shift_roles_next', {}],
      ['shift_usage_status', {}],
      ['shift_usage_summary', {}],
      ['shift_usage_page', {}],
      ['shift_usage_compare', { id: 'fixture-comparison' }],
      ['shift_tasks_list', {}],
    ]) await session.error(name, args, 'MCP_TOOL_NOT_FOUND');
    const doctor = await session.call('shift_doctor');
    assert.equal(doctor.payload.ok, true);
    assert.equal(doctor.payload.profileKind, 'source-only');
    assert.deepEqual(doctor.payload.task, { state: 'disabled', code: 'SOURCE_ONLY_PROFILE', storeOpened: false, operationTested: false });
    assertPrivate(doctor.frame, [fx.root, fx.dbPath, marker]);
    const chunks = [];
    let offset = 0, snapshot, pages = 0, wrapperRepaged = false;
    for (;;) {
      const args = { path: 'DECISIONS.md', offset, ...(snapshot ? { snapshot } : {}) };
      const native = readSourcePage(sourceProfile(fx), args);
      const returned = await session.call('shift_source_read', args), page = returned.payload;
      assert.equal(page.ok, true); assert.equal(page.kind, 'source-page'); assert.equal(page.offset, offset);
      assert.equal(page.sha256, hash(Buffer.from(fx.contents)));
      assert.equal(page.snapshot, native.snapshot);
      assert.equal(page.chunk, native.chunk.slice(0, page.chunk.length));
      wrapperRepaged ||= Buffer.byteLength(page.chunk) < Buffer.byteLength(native.chunk);
      chunks.push(page.chunk); pages += 1;
      snapshot ??= page.snapshot;
      if (page.nextOffset === null) break;
      assert.equal(page.nextOffset, offset + Buffer.byteLength(page.chunk));
      assert.ok(page.nextOffset > offset); assert.ok(pages < 100);
      offset = page.nextOffset;
    }
    assert.equal(chunks.join(''), fx.contents); assert.ok(pages > 1); assert.equal(wrapperRepaged, true);
    const searchArgs = { path: 'DECISIONS.md', literal: 'token', limit: 3 };
    assert.deepEqual((await session.call('shift_source_find', searchArgs)).payload, findSourcePage(sourceProfile(fx), searchArgs));
    const list = (await session.call('shift_source_list', { path: 'src' })).payload;
    assert.deepEqual(list.entries, [{ name: 'alpha.mjs', type: 'file' }, { name: 'nested', type: 'directory' }]);
    const paths = (await session.call('shift_source_paths', { path: 'src', literal: 'needle' })).payload;
    assert.deepEqual(paths.entries, [{ path: 'nested/needle.mjs', type: 'file' }]);
    assert.deepEqual(tree(fx.outer), before);
    await session.close(); session.report();
  });

  test(era + ' source-only MCP reloads grants and closed variants without task fallback', { timeout: 60000 }, async t => {
    const fx = fixture(t), session = await connect(t, fx, era);
    const initial = (await session.call('shift_source_read', { path: 'DECISIONS.md' })).payload;
    assert.ok(initial.nextOffset > 0);
    fx.configuration.sourceRead.deniedPaths = ['DECISIONS.md']; fx.persist({ atomic: true });
    let before = tree(fx.outer);
    await session.error('shift_source_read', { path: 'DECISIONS.md', offset: initial.nextOffset, snapshot: initial.snapshot }, 'SOURCE_READ_PATH_DENIED', [], { reason: 'configured-deny' });
    await session.error('shift_source_find', { path: 'DECISIONS.md', literal: 'token' }, 'SOURCE_READ_PATH_DENIED', [], { reason: 'configured-deny' });
    assert.deepEqual(tree(fx.outer), before);
    fx.configuration.sourceRead = { roots: [], files: [] }; fx.persist({ atomic: true });
    await session.error('shift_source_read', { path: 'DECISIONS.md' }, 'SOURCE_READ_PROFILE_INVALID');
    delete fx.configuration.sourceRead; fx.persist({ atomic: true });
    await session.error('shift_source_read', { path: 'DECISIONS.md' }, 'SOURCE_READ_NOT_CONFIGURED');
    fx.configuration.sourceRead = { files: ['DECISIONS.md'] }; fx.persist({ atomic: true });
    assert.equal((await session.call('shift_source_read', { path: 'DECISIONS.md' })).payload.ok, true);
    await session.error('shift_source_list', { path: '.' }, 'SOURCE_LIST_OUTSIDE_ROOTS');
    await session.error('shift_source_paths', { path: '.', literal: 'DECISIONS' }, 'SOURCE_PATHS_OUTSIDE_ROOTS');
    for (const key of ['project', 'projectPath', 'root', 'profile', 'kind', 'purpose', 'expectedKind']) {
      await session.error('shift_source_read', { path: 'DECISIONS.md', [key]: marker }, 'MCP_INPUT_INVALID');
    }
    await session.error('shift_task_next', {}, 'MCP_TOOL_NOT_FOUND');
    fx.configuration.storage = { adapter: 'sqlite', file: '../' + marker };
    fx.persist({ atomic: true }); before = tree(fx.outer);
    await session.error('shift_source_read', { path: 'DECISIONS.md' }, 'SOURCE_ONLY_PROFILE_INVALID');
    await session.error('shift_doctor', {}, 'SOURCE_ONLY_PROFILE_INVALID');
    assert.deepEqual(tree(fx.outer), before);
    delete fx.configuration.storage; fx.configuration.projectId = 'changed-id'; fx.persist({ atomic: true });
    await session.error('shift_source_read', { path: 'DECISIONS.md' }, 'MCP_PROJECT_CHANGED');
    await session.close(); session.report();
  });

  test(era + ' MCP pins source-only and ordinary kinds before task path resolution', { timeout: 60000 }, async t => {
    const source = fixture(t), sourceSession = await connect(t, source, era);
    assert.equal((await sourceSession.call('shift_source_read', { path: 'DECISIONS.md' })).payload.ok, true);
    delete source.configuration.kind;
    source.configuration.storage = { adapter: 'sqlite', file: '../' + marker };
    source.configuration.artifactRoots = [path.join(source.outer, marker)];
    source.persist({ atomic: true });
    const sourceBefore = tree(source.outer);
    await sourceSession.error('shift_source_read', { path: 'DECISIONS.md' }, 'MCP_PROJECT_CHANGED');
    await sourceSession.error('shift_doctor', {}, 'MCP_PROJECT_CHANGED');
    assert.deepEqual(tree(source.outer), sourceBefore);
    await sourceSession.close(); sourceSession.report();

    const task = fixture(t); task.configuration = ordinary(task); task.persist();
    const taskSession = await connect(t, task, era);
    assert.equal((await taskSession.call('shift_source_read', { path: 'DECISIONS.md' })).payload.ok, true);
    task.configuration.kind = 'source-only'; task.persist({ atomic: true });
    const taskBefore = tree(task.outer);
    // The leftover task fields would be an invalid source-only profile, but
    // changing a running server's kind must be detected before that branch.
    await taskSession.error('shift_source_read', { path: 'DECISIONS.md' }, 'MCP_PROJECT_CHANGED');
    await taskSession.error('shift_doctor', {}, 'MCP_PROJECT_CHANGED');
    for (const [name, args] of [
      ['shift_roles_list', {}],
      ['shift_roles_show', { roleId: 'fixture-role' }],
      ['shift_roles_next', {}],
      ['shift_usage_status', {}],
      ['shift_usage_summary', {}],
      ['shift_usage_page', {}],
      ['shift_usage_compare', { id: 'fixture-comparison' }],
      ['shift_tasks_list', {}],
    ]) await taskSession.error(name, args, 'MCP_PROJECT_CHANGED');
    assert.deepEqual(tree(task.outer), taskBefore);
    await taskSession.close(); taskSession.report();
  });
}

for (const era of ['legacy', 'modern']) {
  test(era + ' source-only files-only MCP line seek preserves byte continuation', { timeout: 60000 }, async t => {
    const fx = fixture(t);
    const suffix = ('Ø\ud83d\ude00\t"' + '\\'.repeat(48) + '"\r\n').repeat(60);
    const source = Buffer.from('\ufefffirst\r\n' + suffix, 'utf8');
    fx.configuration.sourceRead = { files: ['DECISIONS.md'] };
    fx.write('DECISIONS.md', source);
    fx.persist();
    const before = tree(fx.outer), profile = sourceProfile(fx);
    assert.deepEqual(Object.keys(fx.configuration.sourceRead), ['files']);
    for (const field of ['storage', 'dbPath', 'helperPath', 'helperSha256', 'artifactRoots', 'resolvedArtifactRoots'])
      assert.equal(Object.hasOwn(profile, field), false);
    assert.equal(Buffer.byteLength('\ufefffirst\r\n', 'utf8'), 10);
    const session = await connect(t, fx, era);
    const catalogue = await deadline(session.client.listTools({ cursor: String(toolNames.indexOf('shift_source_read')) }));
    assert.deepEqual(catalogue.tools.map(tool => tool.name), toolNames.slice(toolNames.indexOf('shift_source_read')));
    const readTool = catalogue.tools.find(tool => tool.name === 'shift_source_read');
    assert.ok(readTool);
    assert.equal(readTool.name, 'shift_source_read');
    assert.equal(readTool.inputSchema.additionalProperties, false);
    assert.equal(readTool.inputSchema.properties.line.type, 'integer');
    assert.equal(readTool.inputSchema.properties.line.minimum, 1);
    assert.equal(readTool.inputSchema.properties.line.maximum, Number.MAX_SAFE_INTEGER);
    assert.ok(!readTool.inputSchema.required.includes('line'));
    assert.equal(Object.hasOwn(readTool.inputSchema.properties.offset, 'default'), false);

    const assertPage = (page, native, offset) => {
      const chunk = Buffer.from(page.chunk, 'utf8');
      assert.equal(page.ok, true);
      assert.equal(page.kind, 'source-page');
      assert.equal(page.offset, offset);
      assert.equal(page.totalBytes, source.length);
      assert.equal(page.sha256, hash(source));
      assert.equal(page.snapshot, native.snapshot);
      assert.ok(chunk.length > 0);
      assert.deepEqual(chunk, source.subarray(offset, offset + chunk.length));
      assert.deepEqual(chunk, Buffer.from(native.chunk, 'utf8').subarray(0, chunk.length));
      assert.equal(page.nextOffset, offset + chunk.length);
      assert.ok(page.nextOffset < source.length);
    };
    const firstNative = readSourcePage(profile, { path: 'DECISIONS.md', line: 2 });
    const first = (await session.call('shift_source_read', { path: 'DECISIONS.md', line: 2 })).payload;
    assertPage(first, firstNative, 10);
    assert.ok(first.chunk.startsWith('Ø\ud83d\ude00\t"'));
    assert.ok(first.chunk.includes('\r\n'));
    assert.ok(Buffer.byteLength(first.chunk, 'utf8') < Buffer.byteLength(firstNative.chunk, 'utf8'),
      'The fixture must exercise wrapper repaging from the nonzero line offset');
    const continuation = { path: 'DECISIONS.md', offset: first.nextOffset, snapshot: first.snapshot };
    const nextNative = readSourcePage(profile, continuation);
    const next = (await session.call('shift_source_read', continuation)).payload;
    assertPage(next, nextNative, continuation.offset);
    assert.equal(next.snapshot, first.snapshot);
    await session.error('shift_source_read', { path: 'DECISIONS.md', line: 2, offset: 0 }, 'SOURCE_READ_INPUT_INVALID');
    await session.close();
    session.report();
    assert.deepEqual(tree(fx.outer), before);
  });
}
