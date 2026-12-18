import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadProject } from '../src/profile-composition.mjs';
import { inspectProject } from '../src/doctor.mjs';
import { readSourcePage } from '../src/source-read.mjs';
import { listSourcePage } from '../src/source-list.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const bin = path.join(repo, 'bin', 'nomera-shift-mcp.mjs');
const marker = 'PRIVATE_FIXTURE_INPUT_MUST_NOT_ESCAPE_4731';
const owner = '11111111-2222-4333-8444-555555555555';
const eras = ['legacy', 'modern'];
const names = ['shift_doctor', 'shift_source_read', 'shift_source_list', 'shift_source_find', 'shift_source_paths',
  'shift_roles_list', 'shift_roles_show', 'shift_roles_next',
  'shift_usage_status', 'shift_usage_summary', 'shift_usage_page', 'shift_usage_compare',
  'shift_tasks_list', 'shift_agents_census', 'shift_game_capabilities', 'shift_tasks_show', 'shift_requests_show', 'shift_history', 'shift_command_check', 'shift_deployments', 'shift_tasks_next', 'shift_tasks_acceptance', 'shift_tasks_text', 'shift_details_show'];
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const bytes = (value) => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const sorted = (values) => [...values].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));

function fixture(t) {
  const outer = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-mcp-'));
  const root = path.join(outer, 'project');
  const cleanups = [];
  t.after(async () => {
    for (const close of cleanups.reverse()) await close();
    fs.rmSync(outer, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  const configuration = {
    schemaVersion: 1, projectId: 'mcp-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(outer, 'missing-helper.exe'), helperSha256: '0'.repeat(64) },
    artifactRoots: ['absent-unrelated-artifacts'],
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [owner] },
    policy: { allowWaitRelease: false }, sourceRead: { roots: ['src'] },
    privateExtension: { fixtureValue: marker, privateOwner: owner },
  };
  const write = (relative, value) => {
    const target = path.join(root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, value);
    return target;
  };
  const persist = ({ atomic = false } = {}) => {
    const value = JSON.stringify(configuration, null, 2) + '\n';
    if (!atomic) return write('.nomera-shift/profile.json', value);
    const temporary = write('.nomera-shift/profile.json.next', value);
    const target = path.join(root, '.nomera-shift', 'profile.json');
    fs.renameSync(temporary, target);
    return target;
  };
  persist();
  return { outer, root, configuration, write, persist, cleanups };
}

function childEnv(fx) {
  const env = {
    NOMERA_SHIFT_BEADS_HELPER: fx.configuration.storage.helperPath,
    TEMP: fx.outer, TMP: fx.outer,
  };
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'PATH', 'Path']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function profile(fx, doctor = false) {
  return loadProject(fx.root, {
    resolveArtifactRoots: false,
    validateCapabilityProfiles: !doctor,
  });
}

function tree(root) {
  const result = [];
  const walk = (directory, prefix = '') => {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name);
      const relative = prefix ? prefix + '/' + name : name;
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) {
        result.push({ path: relative, type: 'directory' });
        walk(file, relative);
      } else {
        result.push({ path: relative, type: 'file', sha256: hash(fs.readFileSync(file)) });
      }
    }
  };
  walk(root);
  return result;
}

async function deadline(promise, milliseconds = 20000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('SDK fixture operation timed out')), milliseconds);
      }),
    ]);
  } finally { clearTimeout(timer); }
}

function assertPrivate(value, forbidden) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const item of forbidden) {
    for (const spelling of new Set([item, item.replace(/\\/g, '/')])) {
      let encoded = spelling;
      for (let depth = 0; depth < 4; depth++) {
        assert.ok(!text.includes(encoded), 'Private fixture value escaped');
        encoded = JSON.stringify(encoded).slice(1, -1);
      }
    }
  }
}

async function connect(t, fx, era, extraArgs = []) {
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
    command: process.execPath,
    args: [...extraArgs, bin, '--project', fx.root],
    cwd: fx.outer, env: childEnv(fx), stderr: 'pipe',
  });
  // Observe the official transport boundary before Client's protocol codec.
  // This is a recorder, not a second framing or RPC implementation.
  const observed = new Proxy(transport, {
    set(target, property, value) {
      if (property === 'onmessage') {
        target.onmessage = (message, ...rest) => {
          incoming.push(structuredClone(message));
          return value?.(message, ...rest);
        };
      } else if (property === 'onerror') {
        target.onerror = (error) => { errors.push(error); return value?.(error); };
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
  const client = new Client({ name: 'shift-fixture-client', version: '1.0.0' }, options);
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
    t.diagnostic('MCP_CONNECT_FAILURE ' + JSON.stringify({ era, code: error.code ?? null, stderr }));
    throw error;
  }
  assert.equal(client.getProtocolEra(), era);
  const checkResult = (raw, normalized) => {
    assert.ok(Array.isArray(raw.content));
    assert.equal(raw.content.length, 1);
    assert.deepEqual(Object.keys(raw.content[0]).sort(), ['text', 'type']);
    assert.equal(raw.content[0].type, 'text');
    assert.equal(typeof raw.content[0].text, 'string');
    assert.ok(!Object.hasOwn(raw, 'structuredContent'));
    const neutral = { content: raw.content };
    if (Object.hasOwn(raw, 'isError')) neutral.isError = raw.isError;
    assert.ok(bytes(neutral) <= 1792, 'Neutral CallToolResult exceeded 1792 bytes');
    assert.ok(bytes(raw) <= 2048, 'Actual SDK result body exceeded 2048 bytes');
    assert.deepEqual(normalized.content, raw.content);
    assert.equal(normalized.isError ?? false, raw.isError ?? false);
    observations.push({ neutral: bytes(neutral), result: bytes(raw) });
    return JSON.parse(raw.content[0].text);
  };
  const call = async (name, argumentsValue = {}) => {
    const start = incoming.length;
    const result = await deadline(client.callTool({ name, arguments: argumentsValue }));
    const frame = incoming.slice(start).findLast(message => Array.isArray(message.result?.content));
    assert.ok(frame, 'No actual SDK tools/call response was observed');
    const payload = checkResult(frame.result, result);
    return { payload, result, raw: frame.result, frame };
  };
  const catalogue = async (args = {}) => {
    const start = incoming.length;
    const result = await deadline(client.listTools(args));
    const frames = incoming.slice(start).filter(message => Array.isArray(message.result?.tools));
    assert.ok(frames.length > 0, 'No actual SDK tools/list response was observed');
    for (const frame of frames) {
      assert.ok(bytes(frame) <= 65536, 'The complete SDK catalogue frame exceeded 65536 bytes');
    }
    return result;
  };
  const assertError = async (name, args, code, forbidden = [], expectedDetails = undefined) => {
    const response = await call(name, args);
    assert.equal(response.raw.isError, true);
    assert.deepEqual(Object.keys(response.payload).sort(), ['error', 'ok']);
    assert.deepEqual(Object.keys(response.payload.error).sort(),
      expectedDetails === undefined ? ['code', 'message'] : ['code', 'details', 'message']);
    assert.equal(response.payload.ok, false);
    assert.equal(response.payload.error.code, code);
    if (expectedDetails !== undefined) assert.deepEqual(response.payload.error.details, expectedDetails);
    assertPrivate(response.frame, [marker, owner, fx.root, ...forbidden]);
    return response;
  };
  const report = () => {
    assert.equal(stderr, '', 'Unexpected stderr from valid MCP traffic');
    assert.equal(errors.length, 0, 'SDK transport reported invalid server output');
    const initialized = incoming.find(message => typeof message.result?.protocolVersion === 'string');
    const record = {
      era: client.getProtocolEra(),
      legacyProtocolVersion: initialized?.result.protocolVersion ?? null,
      pinnedModernVersion: era === 'modern' ? '2026-07-28' : null,
      resultCount: observations.length,
      maximumNeutralResultBytes: Math.max(0, ...observations.map(item => item.neutral)),
      maximumActualResultBytes: Math.max(0, ...observations.map(item => item.result)),
      maximumDecodedIncomingFrameBytes: Math.max(0, ...incoming.map(bytes)),
      maximumDecodedOutgoingFrameBytes: Math.max(0, ...outgoing.map(bytes)),
      frameMeasurement: 'UTF-8 JSON.stringify of official transport onmessage/send plus newline; JSON-RPC envelope measured separately',
    };
    t.diagnostic('MCP_WIRE ' + JSON.stringify(record));
    return record;
  };
  return { client, call, catalogue, assertError, incoming, outgoing, report, close, stderr: () => stderr };
}

async function directChild(fx, args, { cwd = fx.outer } = {}) {
  const child = childProcess.spawn(process.execPath, args, {
    cwd, env: childEnv(fx), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', chunk => { stdout += chunk.toString(); });
  child.stderr.on('data', chunk => { stderr += chunk.toString(); });
  const completion = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
  child.stdin.end();
  try { return await deadline(completion); }
  catch (error) { child.kill(); await completion.catch(() => {}); throw error; }
}

for (const era of eras) {
  test(era + ' official stdio catalogue pages and unchanged small API payloads', { timeout: 60000 }, async t => {
    const fx = fixture(t);
    fx.write('src/ok.mjs', 'const token = { value: 1 }; // ordinary credential-handling code\r\n');
    fs.mkdirSync(path.join(fx.root, 'src', 'credentials'));
    const before = tree(fx.root);
    const session = await connect(t, fx, era);
    const convenient = await session.catalogue();
    assert.deepEqual(convenient.tools.map(tool => tool.name), names);
    const tools = [];
    let cursor = '0', firstPage;
    for (let count = 0; count < names.length; count++) {
      const page = await session.catalogue({ cursor });
      assert.ok(page.tools.length > 0);
      if (firstPage === undefined) {
        firstPage = page;
        assert.ok(page.tools.length > 1, 'Catalogue pages use their separate control budget.');
      }
      for (const descriptor of page.tools) {
        assert.equal(descriptor.inputSchema.type, 'object');
        assert.equal(descriptor.inputSchema.additionalProperties, false);
        for (const forbidden of ['project', 'projectPath', 'root', 'roots', 'env', 'agentId', 'command']) {
          assert.ok(!Object.hasOwn(descriptor.inputSchema.properties ?? {}, forbidden));
        }
      }
      tools.push(...page.tools);
      if (page.nextCursor === undefined) break;
      assert.equal(page.nextCursor, String(tools.length));
      cursor = page.nextCursor;
    }
    assert.deepEqual(tools.map(tool => tool.name), names);
    const first = await session.catalogue({ cursor: '0' });
    assert.deepEqual(first, firstPage);
    assert.deepEqual(first.tools, tools.slice(0, first.tools.length));
    const end = await session.catalogue({ cursor: String(names.length) });
    assert.deepEqual(end.tools, []);
    assert.equal(end.nextCursor, undefined);
    const doctor = await session.call('shift_doctor');
    assert.deepEqual(doctor.payload, inspectProject(profile(fx, true), { env: childEnv(fx) }));
    const read = await session.call('shift_source_read', { path: 'src/ok.mjs' });
    assert.deepEqual(read.payload, readSourcePage(profile(fx), { path: 'src/ok.mjs' }));
    const list = await session.call('shift_source_list', { path: 'src' });
    assert.deepEqual(list.payload, listSourcePage(profile(fx), { path: 'src' }));
    assertPrivate(doctor.frame, [marker, owner, fx.root, fx.configuration.storage.helperPath]);
    session.report();
    await session.close();
    assert.deepEqual(tree(fx.root), before);
  });
}

for (const era of eras) {
  test(era + ' exact escaped UTF-8 source reconstruction survives MCP repaging', { timeout: 60000 }, async t => {
    const fx = fixture(t);
    const line = '\\'.repeat(12) + '"'.repeat(12) + '\tØ😀\r\n';
    const original = Buffer.from('\ufeff// token and password are ordinary source identifiers\r\n' + line.repeat(100), 'utf8');
    fx.write('src/escaped.mjs', original);
    const before = tree(fx.root);
    const direct = readSourcePage(profile(fx), { path: 'src/escaped.mjs' });
    const session = await connect(t, fx, era);
    let offset = 0;
    let snapshot;
    const chunks = [];
    let pageCount = 0;
    do {
      const response = await session.call('shift_source_read', {
        path: 'src/escaped.mjs', offset, sha256: hash(original),
        ...(snapshot === undefined ? {} : { snapshot }),
      });
      const page = response.payload;
      assert.equal(page.ok, true);
      assert.equal(page.kind, 'source-page');
      assert.equal(page.offset, offset);
      assert.equal(page.totalBytes, original.length);
      assert.equal(page.sha256, hash(original));
      assert.ok(!page.chunk.includes('\ufffd'), 'A UTF-8 scalar was split');
      if (snapshot === undefined) {
        snapshot = page.snapshot;
        assert.ok(page.nextOffset < direct.nextOffset, 'Fixture did not exercise wrapper repaging');
      } else assert.equal(page.snapshot, snapshot);
      const chunk = Buffer.from(page.chunk, 'utf8');
      assert.ok(chunk.length > 0);
      chunks.push(chunk);
      if (page.nextOffset !== null) assert.equal(page.nextOffset, offset + chunk.length);
      offset = page.nextOffset;
      pageCount++;
      assert.ok(pageCount < 100);
    } while (offset !== null);
    assert.ok(pageCount > 2);
    assert.deepEqual(Buffer.concat(chunks), original);
    const eof = await session.call('shift_source_read', { path: 'src/escaped.mjs', offset: original.length, snapshot });
    assert.equal(eof.payload.chunk, '');
    assert.equal(eof.payload.nextOffset, null);
    await session.assertError('shift_source_read', { path: 'src/escaped.mjs', offset: 3 }, 'SOURCE_READ_SNAPSHOT_REQUIRED');
    session.report();
    await session.close();
    assert.deepEqual(tree(fx.root), before);
  });

  test(era + ' source-list MCP pages retain complete sorted names and exclusions', { timeout: 60000 }, async t => {
    const fx = fixture(t);
    const fileNames = Array.from({ length: 22 }, (_, index) =>
      String(index).padStart(2, '0') + '-Ø'.repeat(45) + '😀'.repeat(8) + '.mjs');
    fileNames.push('token-password-comment.mjs');
    if (process.platform !== 'win32') fileNames.push('quotes"and\\slashes.mjs');
    for (const name of fileNames) fx.write(path.join('src', name), 'body must not matter\n');
    fs.mkdirSync(path.join(fx.root, 'src', 'credentials'));
    fx.write('src/.env.local', marker);
    fx.write('src/credentials.json', marker);
    fx.write('src/excluded.txt', marker);
    const secretShape = 'ghp_' + 'A'.repeat(36) + '.mjs';
    fx.write(path.join('src', secretShape), marker);
    fx.configuration.sourceRead.deniedPaths = ['src/excluded.txt'];
    fx.persist();
    const expected = sorted([...fileNames, 'credentials']);
    const before = tree(fx.root);
    const direct = listSourcePage(profile(fx), { path: 'src', limit: 100 });
    const session = await connect(t, fx, era);
    let offset = 0;
    let snapshot;
    const entries = [];
    let pageCount = 0;
    do {
      const response = await session.call('shift_source_list', {
        path: 'src', offset, limit: 100,
        ...(snapshot === undefined ? {} : { snapshot }),
      });
      const page = response.payload;
      assert.equal(page.kind, 'source-list');
      assert.equal(page.offset, offset);
      assert.equal(page.totalEntries, expected.length);
      assert.equal(page.excludedCount, 4);
      assert.ok(page.entries.length > 0);
      if (snapshot === undefined) {
        snapshot = page.snapshot;
        assert.ok(page.nextOffset < direct.nextOffset, 'Fixture did not exercise catalogue wrapper repaging');
      } else assert.equal(page.snapshot, snapshot);
      for (const entry of page.entries) {
        assert.ok(expected.includes(entry.name), 'A filename was truncated or synthesized');
        assert.equal(entry.type, entry.name === 'credentials' ? 'directory' : 'file');
      }
      entries.push(...page.entries);
      if (page.nextOffset !== null) assert.equal(page.nextOffset, offset + page.entries.length);
      offset = page.nextOffset;
      pageCount++;
      assert.ok(pageCount < 30);
      assertPrivate(response.frame, [marker, secretShape, '.env.local', 'credentials.json', 'excluded.txt']);
    } while (offset !== null);
    assert.ok(pageCount > 1);
    assert.deepEqual(entries.map(entry => entry.name), expected);
    assert.equal(new Set(entries.map(entry => entry.name)).size, expected.length);
    const end = await session.call('shift_source_list', { path: 'src', offset: expected.length, snapshot });
    assert.deepEqual(end.payload.entries, []);
    assert.equal(end.payload.nextOffset, null);
    session.report();
    await session.close();
    assert.deepEqual(tree(fx.root), before);
  });

  test(era + ' application input and scope errors do not echo private values', { timeout: 60000 }, async t => {
    const fx = fixture(t);
    fx.write('src/ok.mjs', 'const token = { password: false };\n');
    const outside = path.join(fx.outer, marker + '.mjs');
    fs.writeFileSync(outside, marker);
    const before = tree(fx.root);
    const session = await connect(t, fx, era);
    await session.assertError(marker, {}, 'MCP_TOOL_NOT_FOUND');
    for (const name of names) {
      const valid = name === 'shift_doctor' || name === 'shift_roles_list' || name === 'shift_roles_next' ||
        name === 'shift_usage_status' || name === 'shift_usage_summary' || name === 'shift_usage_page' ||
        name === 'shift_tasks_list' || name === 'shift_game_capabilities' || name === 'shift_tasks_next' ? {}
        : name === 'shift_roles_show' ? { roleId: 'fixture-role' }
        : name === 'shift_usage_compare' ? { id: 'fixture-comparison' }
        : name === 'shift_agents_census' ? { source: 'src/ok.mjs' }
        : name === 'shift_tasks_show' || name === 'shift_tasks_acceptance' || name === 'shift_tasks_text' ? { taskId: 'fixture-task' }
        : name === 'shift_requests_show' ? { requestId: 'fixture-request' }
        : name === 'shift_command_check' ? { commandRef: 'commands/fixture.json' }
        : name === 'shift_deployments' ? { view: 'list' }
        : name === 'shift_source_paths' ? { path: 'src', literal: 'ok' }
        : { path: name === 'shift_source_read' ? 'src/ok.mjs' : 'src' };
      for (const override of [
        { project: fx.outer }, { projectPath: fx.outer }, { roots: [fx.outer] },
        { env: { PRIVATE_FIXTURE: marker } }, { agentId: owner }, { command: marker },
        { [marker]: marker },
      ]) await session.assertError(name, { ...valid, ...override }, 'MCP_INPUT_INVALID', [fx.outer]);
    }
    await session.assertError('shift_source_read', {}, 'MCP_INPUT_INVALID');
    await session.assertError('shift_source_read', { path: { [marker]: marker } }, 'MCP_INPUT_INVALID');
    await session.assertError('shift_source_read', { path: 'src/ok.mjs', offset: -1 }, 'MCP_INPUT_INVALID');
    await session.assertError('shift_source_read', { path: 'src/ok.mjs', sha256: marker }, 'MCP_INPUT_INVALID');
    await session.assertError('shift_source_list', { path: 'src', limit: 0 }, 'MCP_INPUT_INVALID');
    await session.assertError('shift_source_list', { path: 'src', snapshot: marker }, 'MCP_INPUT_INVALID');
    await session.assertError('shift_source_read', { path: outside }, 'SOURCE_READ_OUTSIDE_ROOTS', [outside, fx.outer]);
    await session.assertError('shift_source_read', { path: '.nomera-shift/profile.json' }, 'SOURCE_READ_PATH_DENIED', [], { reason: 'private-metadata' });
    const start = session.incoming.length;
    await assert.rejects(() => deadline(session.client.listTools({ cursor: marker })), error => {
      assertPrivate(String(error), [marker, owner, fx.root]);
      return true;
    });
    const frames = session.incoming.slice(start);
    assert.ok(frames.some(frame => frame.error), 'Invalid cursor was not rejected by the real server');
    assertPrivate(frames, [marker, owner, fx.root]);
    session.report();
    await session.close();
    assert.deepEqual(tree(fx.root), before);
  });
}

test('live server reloads atomic policy updates and source capability revocation', { timeout: 60000 }, async t => {
  const fx = fixture(t);
  fx.write('src/a.mjs', 'const token = { value: 1 };\n');
  fx.write('src/b.mjs', 'const password = false;\n');
  const session = await connect(t, fx, 'modern');
  assert.equal((await session.call('shift_source_read', { path: 'src/a.mjs' })).payload.ok, true);
  fx.configuration.sourceRead.maxFileBytes = 1024;
  fx.persist({ atomic: true });
  assert.equal((await session.call('shift_source_read', { path: 'src/a.mjs' })).payload.ok, true);
  assert.equal((await session.call('shift_doctor')).payload.sourceRead.maxFileBytes, 1024);
  fx.configuration.sourceRead.deniedPaths = ['src/a.mjs'];
  fx.persist({ atomic: true });
  await session.assertError('shift_source_read', { path: 'src/a.mjs' }, 'SOURCE_READ_PATH_DENIED', [], { reason: 'configured-deny' });
  const listed = (await session.call('shift_source_list', { path: 'src' })).payload;
  assert.deepEqual(listed.entries, [{ name: 'b.mjs', type: 'file' }]);
  assert.equal(listed.excludedCount, 1);
  assert.equal((await session.call('shift_source_read', { path: 'src/b.mjs' })).payload.ok, true);
  delete fx.configuration.sourceRead;
  fx.persist({ atomic: true });
  await session.assertError('shift_source_read', { path: 'src/b.mjs' }, 'SOURCE_READ_NOT_CONFIGURED');
  await session.assertError('shift_source_list', { path: 'src' }, 'SOURCE_READ_NOT_CONFIGURED');
  assert.equal((await session.call('shift_doctor')).payload.sourceRead.configured, false);
  session.report();
  await session.close();
  assert.deepEqual(fs.readdirSync(path.join(fx.root, '.nomera-shift')).sort(), ['profile.json']);
});

test('server refuses a replaced project directory and changed project identity', { timeout: 60000 }, async t => {
  const fx = fixture(t);
  fx.write('src/a.mjs', 'export const original = true;\n');
  const session = await connect(t, fx, 'legacy');
  assert.equal((await session.call('shift_doctor')).payload.ok, true);
  const oldRoot = path.join(fx.outer, 'original-project');
  fs.renameSync(fx.root, oldRoot);
  fs.mkdirSync(path.join(fx.root, 'src'), { recursive: true });
  fx.persist();
  fx.write('src/a.mjs', 'export const replacement = true;\n');
  const before = tree(fx.root);
  await session.assertError('shift_doctor', {}, 'MCP_PROJECT_CHANGED');
  await session.assertError('shift_source_read', { path: 'src/a.mjs' }, 'MCP_PROJECT_CHANGED');
  await session.assertError('shift_source_list', { path: 'src' }, 'MCP_PROJECT_CHANGED');
  session.report();
  await session.close();
  assert.deepEqual(tree(fx.root), before);
});

test('server refuses a replaced ancestor while the original project directory is preserved', { timeout: 60000 }, async t => {
  const fx = fixture(t);
  fx.write('src/a.mjs', 'export const original = true;\n');
  const parent = path.join(fx.outer, 'selected-parent');
  const parked = path.join(fx.outer, 'original-parent');
  fs.mkdirSync(parent);
  const selected = { ...fx, root: path.join(parent, 'project') };
  fs.renameSync(fx.root, selected.root);
  const identity = directory => {
    const stat = fs.lstatSync(directory, { bigint: true });
    return [stat.dev, stat.ino, stat.birthtimeNs];
  };
  const rootIdentity = identity(selected.root), parentIdentity = identity(parent);
  const canonicalRoot = fs.realpathSync.native(selected.root), before = tree(selected.root);
  const session = await connect(t, selected, 'modern');
  assert.equal((await session.call('shift_doctor')).payload.ok, true);

  // The child's working directory stays at fx.outer. Replace only the selected
  // parent, then move the same project inode back to its original absolute path.
  fs.renameSync(parent, parked);
  fs.mkdirSync(parent);
  fs.renameSync(path.join(parked, 'project'), selected.root);
  assert.notDeepEqual(identity(parent), parentIdentity);
  assert.deepEqual(identity(selected.root), rootIdentity);
  assert.equal(fs.realpathSync.native(selected.root), canonicalRoot);

  await session.assertError('shift_doctor', {}, 'MCP_PROJECT_CHANGED');
  await session.assertError('shift_source_read', { path: 'src/a.mjs' }, 'MCP_PROJECT_CHANGED');
  session.report();
  await session.close();
  assert.deepEqual(tree(selected.root), before);
});

test('server refuses a changed projectId at the original directory', { timeout: 60000 }, async t => {
  const fx = fixture(t);
  fx.write('src/a.mjs', 'export const original = true;\n');
  const session = await connect(t, fx, 'modern');
  assert.equal((await session.call('shift_doctor')).payload.ok, true);
  fx.configuration.projectId = marker;
  fx.persist({ atomic: true });
  await session.assertError('shift_doctor', {}, 'MCP_PROJECT_CHANGED');
  await session.assertError('shift_source_read', { path: 'src/a.mjs' }, 'MCP_PROJECT_CHANGED');
  session.report();
});

test('real MCP doctor and list never read source bodies, spawn helpers, or write project state', { timeout: 60000 }, async t => {
  const fx = fixture(t);
  const guardedFile = fx.write('src/guarded.bin', Buffer.from([0, 255, 1, 2, 3]));
  const guardLog = path.join(fx.outer, 'forbidden-side-effect.jsonl');
  const preload = path.join(fx.outer, 'guard.mjs');
  const preloadSource = [
    "import fs from 'node:fs';",
    "import fsp from 'node:fs/promises';",
    "import cp from 'node:child_process';",
    "import path from 'node:path';",
    "import { fileURLToPath } from 'node:url';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const guarded = ' + JSON.stringify(guardedFile) + ';',
    'const logPath = ' + JSON.stringify(guardLog) + ';',
    'const writeLog = fs.appendFileSync.bind(fs);',
    "function reject(kind) { writeLog(logPath, JSON.stringify({kind})+'\\n'); throw new Error('Forbidden fixture operation'); }",
    "function isGuarded(file) { if (file instanceof URL) file = fileURLToPath(file); return typeof file === 'string' && path.resolve(file) === guarded; }",
    "for (const name of ['openSync','readFileSync','open','readFile']) {",
    '  const original = fs[name].bind(fs);',
    "  fs[name] = function(file, ...args) { if (isGuarded(file)) return reject('source-body:' + name); return original(file, ...args); };",
    '}',
    "for (const name of ['open','readFile']) {",
    '  const original = fsp[name].bind(fsp);',
    "  fsp[name] = function(file, ...args) { if (isGuarded(file)) return reject('source-body:' + name); return original(file, ...args); };",
    '}',
    "for (const name of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork']) {",
    "  cp[name] = function() { return reject('child-process:' + name); };",
    '}',
    'syncBuiltinESMExports();',
  ].join('\n') + '\n';
  fs.writeFileSync(preload, preloadSource);
  const before = tree(fx.root);
  const session = await connect(t, fx, 'modern', ['--import', pathToFileURL(preload).href]);
  const doctor = (await session.call('shift_doctor')).payload;
  assert.equal(doctor.task.storeOpened, false);
  assert.equal(doctor.task.operationTested, false);
  assert.equal(doctor.sourceRead.roots.present, 1);
  assert.equal(doctor.sourceRead.operationTested, false);
  const listing = (await session.call('shift_source_list', { path: 'src' })).payload;
  assert.deepEqual(listing.entries, [{ name: 'guarded.bin', type: 'file' }]);
  session.report();
  await session.close();
  assert.ok(!fs.existsSync(guardLog), 'A prohibited child operation was attempted');
  assert.deepEqual(tree(fx.root), before);
  assert.deepEqual(fs.readdirSync(path.join(fx.root, '.nomera-shift')).sort(), ['profile.json']);
});

test('actual transport preserves source and directory snapshot mismatch refusals', { timeout: 60000 }, async t => {
  const fx = fixture(t);
  fx.write('src/a.mjs', 'export const original = true;\n');
  const session = await connect(t, fx, 'modern');
  const initialRead = (await session.call('shift_source_read', { path: 'src/a.mjs' })).payload;
  const initialList = (await session.call('shift_source_list', { path: 'src' })).payload;
  fx.write('src/a.mjs', 'export const modified = true;\n');
  await session.assertError('shift_source_read', { path: 'src/a.mjs', offset: 1, snapshot: initialRead.snapshot }, 'SOURCE_READ_SNAPSHOT_MISMATCH');
  fx.write('src/b.mjs', 'export const added = true;\n');
  await session.assertError('shift_source_list', { path: 'src', offset: 1, snapshot: initialList.snapshot }, 'SOURCE_LIST_SNAPSHOT_MISMATCH');
  session.report();
});

test('CLI startup requires an explicit project and does not echo invalid arguments', { timeout: 60000 }, async t => {
  const fx = fixture(t);
  const before = tree(fx.root);
  const absent = await directChild(fx, [bin], { cwd: fx.root });
  assert.equal(absent.code, 1);
  assert.equal(absent.stdout, '');
  assert.match(absent.stderr, /MCP_PROJECT_REQUIRED/);
  assertPrivate(absent.stderr, [marker, owner, fx.root]);
  assert.ok(Buffer.byteLength(absent.stderr) <= 2048);
  const invalid = await directChild(fx, [bin, '--project', fx.root, '--command', marker]);
  assert.equal(invalid.code, 1);
  assert.equal(invalid.stdout, '');
  assert.match(invalid.stderr, /MCP_ARGUMENTS_INVALID/);
  assertPrivate(invalid.stderr, [marker, owner, fx.root]);
  assert.ok(Buffer.byteLength(invalid.stderr) <= 2048);
  assert.deepEqual(tree(fx.root), before);
});

test('missing SDK startup reports a safe dynamic-import failure from an isolated source copy', { timeout: 60000 }, async t => {
  const fx = fixture(t);
  const copy = path.join(fx.outer, 'source-copy-without-dependencies');
  fs.mkdirSync(path.join(copy, 'bin'), { recursive: true });
  fs.copyFileSync(bin, path.join(copy, 'bin', 'nomera-shift-mcp.mjs'));
  fs.cpSync(path.join(repo, 'src'), path.join(copy, 'src'), { recursive: true });
  fs.copyFileSync(path.join(repo, 'package.json'), path.join(copy, 'package.json'));
  assert.ok(!fs.existsSync(path.join(copy, 'node_modules')));
  const before = tree(fx.root);
  const result = await directChild(fx, [path.join(copy, 'bin', 'nomera-shift-mcp.mjs'), '--project', fx.root]);
  assert.equal(result.code, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /MCP_SDK_UNAVAILABLE/);
  assert.ok(Buffer.byteLength(result.stderr) <= 2048);
  assertPrivate(result.stderr, [marker, owner, fx.root, copy, repo, 'ERR_MODULE_NOT_FOUND', 'node:internal']);
  assert.deepEqual(tree(fx.root), before);
});

test('real stdio server exits cleanly on EOF without stray stdout or project writes', { timeout: 60000 }, async t => {
  const fx = fixture(t);
  fx.write('src/a.mjs', 'export const untouched = true;\n');
  const before = tree(fx.root);
  const result = await directChild(fx, [bin, '--project', fx.root]);
  assert.equal(result.code, 0);
  assert.equal(result.signal, null);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  assert.deepEqual(tree(fx.root), before);
});


for (const era of eras) {
  test(era + ' usage reads are bounded, exact and never mutate ledger or invoke task helper', { timeout: 60000 }, async t => {
    const fx=fixture(t);
    fx.configuration.usage={schemaVersion:1,allowedRoots:['data'],sources:[
      {id:'api',adapter:'openai-api',path:'data/usage.json',scopeId:'fixture-account',context:{taskId:'task-usage',machineId:'fixture-machine'}}]};
    fx.write('data/usage.json',JSON.stringify({id:'response-one',model:'fixture-model',created_at:1796551200,
      usage:{input_tokens:'9007199254740993',output_tokens:200,input_tokens_details:{cached_tokens:600,cache_write_tokens:0},
        output_tokens_details:{reasoning_tokens:80}},input:marker,output:marker}));
    fx.persist();
    const {importUsage}=await import('../src/usage-ledger.mjs');
    assert.equal(importUsage(profile(fx),{sourceId:'api'}).inserted,1);
    const before=tree(fx.root);
    const session=await connect(t,fx,era);
    const status=await session.call('shift_usage_status');
    assert.equal(status.payload.records,1);
    const summary=await session.call('shift_usage_summary',{filters:{taskId:'task-usage'}});
    assert.equal(summary.payload.ok,true);
    assert.equal(summary.payload.metrics.inputTokens.measured,'9007199254740993');
    assert.equal(summary.payload.acceptedTasks,null);
    assertPrivate(summary.frame,[marker,owner,fx.root]);
    let offset=0,snapshot=null,content='';
    do{
      const response=await session.call('shift_usage_page',{filters:{taskId:'task-usage'},offset,...(snapshot?{snapshot}:{})});
      assert.equal(response.payload.ok,true);assertPrivate(response.frame,[marker,owner,fx.root]);
      content+=response.payload.chunk;snapshot=response.payload.snapshot;offset=response.payload.nextOffset;
    }while(offset!==null);
    const report=JSON.parse(content);assert.equal(report.totals.inputTokens.measured,'9007199254740993');
    assert.equal(report.cost.actual.amount,null);
    await session.assertError('shift_usage_summary',{filters:{path:marker}},'USAGE_FILTER_INVALID');
    await session.assertError('shift_usage_page',{report:'status',format:'csv'},'USAGE_REPORT_INVALID');
    await session.assertError('shift_usage_compare',{id:'missing'},'USAGE_COMPARISON_UNKNOWN');
    session.report();await session.close();assert.deepEqual(tree(fx.root),before);
  });
}
test('usage status ignores unrelated invalid source configuration while source reads still refuse', { timeout: 60000 }, async t => {
  const fx = fixture(t);
  fx.configuration.usage = { schemaVersion: 1, allowedRoots: ['data'], sources: [
    { id: 'api', adapter: 'openai-api', path: 'data/usage.json', scopeId: 'fixture-account' },
  ] };
  fx.write('data/usage.json', JSON.stringify({ id: 'usage-isolation', model: 'fixture-model', created_at: 1796551200,
    usage: { input_tokens: 10, output_tokens: 2 } }));
  fx.write('src/a.mjs', 'export const unchanged = true;\n');
  fx.persist();
  const { importUsage } = await import('../src/usage-ledger.mjs');
  assert.equal(importUsage(profile(fx), { sourceId: 'api' }).inserted, 1);
  fx.configuration.sourceRead.maxFileBytes = 0;
  fx.persist({ atomic: true });
  const before = tree(fx.root);
  const session = await connect(t, fx, 'modern');
  const status = await session.call('shift_usage_status');
  assert.equal(status.raw.isError ?? false, false);
  assert.equal(status.payload.records, 1);
  await session.assertError('shift_source_read', { path: 'src/a.mjs' }, 'SOURCE_READ_PROFILE_INVALID');
  session.report();
  await session.close();
  assert.deepEqual(tree(fx.root), before);
});

test('usage status on absent configuration leaves private tree byte-for-byte unchanged', {timeout:60000},async t=>{
  const fx=fixture(t),before=tree(fx.root),session=await connect(t,fx,'modern');
  const status=await session.call('shift_usage_status');
  assert.equal(status.payload.initialized,false);assert.equal(status.payload.coverage.complete,false);
  const summary=await session.call('shift_usage_summary');
  assert.equal(summary.payload.metrics.inputTokens.measured,null);assert.equal(summary.payload.coverage.complete,false);
  session.report();await session.close();assert.deepEqual(tree(fx.root),before);
});
