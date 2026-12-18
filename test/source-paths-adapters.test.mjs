import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { runCLI } from '../src/cli.mjs';
import { loadProject } from '../src/profile-composition.mjs';
import { findSourcePathsPage } from '../src/source-paths.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const cliBin = path.join(repo, 'bin', 'nomera-shift.mjs');
const mcpBin = path.join(repo, 'bin', 'nomera-shift-mcp.mjs');
const marker = 'PRIVATE_PATHS_FIXTURE_VALUE_MUST_NOT_ESCAPE_5774';
const owner = '11111111-2222-4333-8444-555555555555';
const hash = value => createHash('sha256').update(value).digest('hex');
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const ordered = entries => [...entries].sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));

function fixture(t) {
  const parent = fs.realpathSync.native(os.tmpdir());
  const outer = fs.mkdtempSync(path.join(parent, 'shift-paths-adapter-'));
  const root = path.join(outer, 'project');
  const cleanups = [];
  t.after(async () => {
    const errors = [];
    for (const close of cleanups.reverse()) {
      try { await close(); } catch (error) { errors.push(error); }
    }
    try { fs.rmSync(outer, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Owned paths fixture cleanup failed');
  });
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  const configuration = {
    schemaVersion: 1, projectId: 'paths-adapter-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(outer, 'absent-helper.exe'), helperSha256: '0'.repeat(64) },
    artifactRoots: ['absent-unrelated-artifacts'],
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [owner] },
    policy: { allowWaitRelease: false }, sourceRead: { roots: ['src'] },
    privateExtension: { fixtureValue: marker, privateOwner: owner },
  };
  const write = (relative, value) => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
    return file;
  };
  const persist = ({ atomic = false } = {}) => {
    const value = JSON.stringify(configuration, null, 2) + '\n';
    if (!atomic) return write('.nomera-shift/profile.json', value);
    const temporary = write('.nomera-shift/profile.json.next', value);
    fs.renameSync(temporary, path.join(root, '.nomera-shift', 'profile.json'));
  };
  persist();
  return { outer, root, configuration, write, persist, cleanups };
}

function childEnv(fx) {
  const env = {
    NOMERA_SHIFT_BEADS_HELPER: fx.configuration.storage.helperPath,
    TMPDIR: fx.outer, TMP: fx.outer, TEMP: fx.outer,
  };
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'PATH', 'Path']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

function profile(fx) {
  return loadProject(fx.root, { resolveArtifactRoots: false });
}

function tree(root) {
  const entries = [];
  function visit(directory, prefix = '') {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name);
      const relative = prefix + name;
      const stat = fs.lstatSync(file);
      if (stat.isSymbolicLink()) entries.push({ path: relative, type: 'symlink', target: fs.readlinkSync(file) });
      else if (stat.isDirectory()) {
        entries.push({ path: relative, type: 'directory' });
        visit(file, relative + '/');
      } else entries.push({ path: relative, type: 'file', sha256: hash(fs.readFileSync(file)) });
    }
  }
  visit(root);
  return entries;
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

function assertNoTaskWrites(fx) {
  assert.equal(fs.existsSync(path.join(fx.root, '.nomera-shift', 'coordination.sqlite')), false);
  assert.equal(fs.existsSync(path.join(fx.root, '.nomera-shift', 'details')), false);
  assert.equal(fs.existsSync(path.join(fx.root, 'absent-unrelated-artifacts')), false);
  assert.equal(fs.existsSync(fx.configuration.storage.helperPath), false);
}

function assertPage(page) {
  assert.deepEqual(Object.keys(page).sort(),
    ['entries', 'excludedCount', 'kind', 'nextOffset', 'offset', 'ok', 'projectId', 'snapshot', 'totalEntries']);
  assert.equal(page.ok, true);
  assert.equal(page.kind, 'source-paths');
  assert.equal(page.projectId, 'paths-adapter-fixture');
  assert.ok(Number.isSafeInteger(page.offset) && page.offset >= 0);
  assert.ok(Number.isSafeInteger(page.totalEntries) && page.totalEntries >= 0);
  assert.ok(Number.isSafeInteger(page.excludedCount) && page.excludedCount >= 0);
  assert.match(page.snapshot, /^[a-f0-9]{64}$/i);
  assert.ok(bytes(page) <= 2048);
  for (const entry of page.entries) {
    assert.deepEqual(Object.keys(entry).sort(), ['path', 'type']);
    assert.equal(typeof entry.path, 'string');
    assert.ok(entry.path.length > 0 && !path.isAbsolute(entry.path));
    assert.ok(['file', 'directory'].includes(entry.type));
  }
  assertPrivate(page, [marker, owner]);
}

async function cli(fx, args, { explicitProject = true, cwd = fx.root } = {}) {
  const argv = explicitProject ? [...args, '--project', fx.root] : args;
  const result = await runCLI(argv, {
    cwd, env: childEnv(fx),
    openStore() { assert.fail('Source paths must not open the task store or resolve its helper'); },
  });
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  return { ...result, value: JSON.parse(result.output) };
}

function actualCLI(fx, args) {
  const result = childProcess.spawnSync(process.execPath, [cliBin, ...args], {
    cwd: fx.root, env: childEnv(fx), encoding: 'utf8', timeout: 30000,
    killSignal: 'SIGKILL', maxBuffer: 65536,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null);
  assert.equal(result.stderr, '');
  assert.ok(Buffer.byteLength(result.stdout) <= 2048);
  return { status: result.status, value: JSON.parse(result.stdout) };
}

async function deadline(promise, milliseconds = 20000) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Paths SDK fixture operation timed out')), milliseconds);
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
  const client = new Client({ name: 'shift-paths-fixture', version: '1.0.0' }, options);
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
    t.diagnostic('PATHS_MCP_CONNECT_FAILURE ' + JSON.stringify({ era, code: error.code ?? null, stderr }));
    throw error;
  }
  assert.equal(client.getProtocolEra(), era);
  const call = async args => {
    const start = incoming.length;
    const normalized = await deadline(client.callTool({ name: 'shift_source_paths', arguments: args }));
    const frame = incoming.slice(start).findLast(message => Array.isArray(message.result?.content));
    assert.ok(frame, 'No actual SDK path response was observed');
    const raw = frame.result;
    assert.equal(raw.content.length, 1);
    assert.deepEqual(Object.keys(raw.content[0]).sort(), ['text', 'type']);
    assert.equal(raw.content[0].type, 'text');
    assert.equal(typeof raw.content[0].text, 'string');
    assert.equal(Object.hasOwn(raw, 'structuredContent'), false);
    const neutral = { content: raw.content };
    if (Object.hasOwn(raw, 'isError')) neutral.isError = raw.isError;
    assert.ok(bytes(neutral) <= 1792, 'Neutral path CallToolResult exceeded 1792 bytes');
    assert.ok(bytes(raw) <= 2048, 'Actual SDK path result body exceeded 2048 bytes');
    assert.deepEqual(normalized.content, raw.content);
    assert.equal(normalized.isError ?? false, raw.isError ?? false);
    observations.push({ neutral: bytes(neutral), result: bytes(raw) });
    return { payload: JSON.parse(raw.content[0].text), raw, frame };
  };
  const error = async (args, code, forbidden = []) => {
    const response = await call(args);
    assert.equal(response.raw.isError, true);
    assert.deepEqual(Object.keys(response.payload).sort(), ['error', 'ok']);
    assert.deepEqual(Object.keys(response.payload.error).sort(), ['code', 'message']);
    assert.equal(response.payload.ok, false);
    assert.equal(response.payload.error.code, code);
    assertPrivate(response.frame, [marker, owner, fx.root, ...forbidden]);
    return response;
  };
  const report = () => {
    assert.equal(stderr, '');
    assert.equal(errors.length, 0);
    const initialized = incoming.find(message => typeof message.result?.protocolVersion === 'string');
    t.diagnostic('PATHS_MCP_WIRE ' + JSON.stringify({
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
  return { call, error, report, close };
}

test('CLI source paths agrees with native match pages and the real bin without task writes', { timeout: 60000 }, async t => {
  const fx = fixture(t);
  const expected = ordered([
    { path: 'alpha/needle.mjs', type: 'file' },
    { path: 'beta/needle-Ø😀.mjs', type: 'file' },
    { path: 'credentials/needle-session.mjs', type: 'file' },
    { path: 'needle-dir', type: 'directory' },
    { path: 'needle-dir/child.txt', type: 'file' },
  ]);
  for (const entry of expected.filter(entry => entry.type === 'file')) {
    fx.write('src/' + entry.path, Buffer.from([0, 255, 1, 2]));
  }
  fx.write('src/Needle-other.mjs', 'case-sensitive control');
  fx.write('src/.env.needle', 'excluded filename control');
  const before = tree(fx.root);
  const initialOptions = { path: 'src', literal: 'needle', limit: 2 };
  const initial = findSourcePathsPage(profile(fx), initialOptions);
  assertPage(initial);
  assert.equal(initial.totalEntries, expected.length);
  const actual = actualCLI(fx, ['source', 'paths', 'src', '--literal', 'needle', '--limit', '2', '--project', fx.root]);
  assert.equal(actual.status, 0);
  assert.deepEqual(actual.value, initial);
  const all = [];
  let offset = 0;
  let snapshot;
  for (let pages = 0; pages < 10; pages++) {
    const options = { ...initialOptions, offset, ...(snapshot ? { snapshot } : {}) };
    const argv = ['source', 'paths', 'src', '--literal', 'needle', '--limit', '2', '--offset', String(offset),
      ...(snapshot ? ['--snapshot', snapshot] : [])];
    const response = await cli(fx, argv);
    assert.equal(response.exitCode, 0);
    assertPage(response.value);
    assert.deepEqual(response.value, findSourcePathsPage(profile(fx), options));
    all.push(...response.value.entries);
    snapshot ??= response.value.snapshot;
    assert.equal(response.value.snapshot, snapshot);
    if (response.value.nextOffset === null) break;
    assert.equal(response.value.nextOffset, offset + response.value.entries.length);
    offset = response.value.nextOffset;
  }
  assert.deepEqual(all, expected);
  const end = await cli(fx, ['source', 'paths', 'src', '--literal', 'needle', '--offset', String(expected.length), '--snapshot', snapshot]);
  assert.equal(end.exitCode, 0);
  assert.deepEqual(end.value.entries, []);
  assert.equal(end.value.nextOffset, null);
  assert.deepEqual(tree(fx.root), before);
  assertNoTaskWrites(fx);
});

test('CLI source paths preserves literal spelling and rejects unrelated flags and malformed arguments', async t => {
  const fx = fixture(t);
  fx.write('src/with  two-spaces.mjs', 'safe');
  fx.write('src/--flag.mjs', 'safe');
  fx.write('src/ordinary.mjs', 'safe');
  const before = tree(fx.root);
  const spaces = await cli(fx, ['source', 'paths', 'src', '--literal', '  ']);
  assert.equal(spaces.exitCode, 0);
  assert.deepEqual(spaces.value.entries, [{ path: 'with  two-spaces.mjs', type: 'file' }]);
  const flagLike = await cli(fx, ['source', 'paths', 'src', '--literal=--flag']);
  assert.equal(flagLike.exitCode, 0);
  assert.deepEqual(flagLike.value.entries, [{ path: '--flag.mjs', type: 'file' }]);
  const glob = await cli(fx, ['source', 'paths', 'src', '--literal', '*.mjs']);
  assert.equal(glob.exitCode, 0);
  assert.deepEqual(glob.value.entries, []);
  const cases = [
    { args: ['source', 'paths', 'src'], code: 'ARGUMENT_MISSING' },
    { args: ['source', 'paths', '--literal', 'needle'], code: 'ARGUMENT_INVALID' },
    { args: ['source', 'paths', 'src', 'extra', '--literal', 'needle'], code: 'ARGUMENT_INVALID' },
    { args: ['source', 'paths', 'src', '--literal', ''], code: 'ARGUMENT_MISSING' },
    { args: ['source', 'paths', 'src', '--literal', 'a', '--literal', 'b'], code: 'ARGUMENT_INVALID' },
    { args: ['source', 'paths', 'src', '--literal', 'a', '--offset', '-1'], code: 'ARGUMENT_INVALID' },
    { args: ['source', 'paths', 'src', '--literal', 'a', '--offset', '1.5'], code: 'ARGUMENT_INVALID' },
    { args: ['source', 'paths', 'src', '--literal', 'a', '--limit', '0'], code: 'SOURCE_PATHS_LIMIT_INVALID' },
    { args: ['source', 'paths', 'src', '--literal', 'a', '--offset', '1'], code: 'SOURCE_PATHS_SNAPSHOT_REQUIRED' },
    { args: ['source', 'paths', 'src', '--literal', 'a\0'], code: 'SOURCE_PATHS_LITERAL_INVALID' },
    { args: ['source', 'paths', 'src', '--literal', '😀'.repeat(257)], code: 'SOURCE_PATHS_LITERAL_INVALID' },
  ];
  for (const [option, value] of [
    ['query', marker], ['sha256', '0'.repeat(64)], ['line', '1'],
    ['count-before', '2026-01-01T00:00:00Z'], ['count-extensions', '.mjs'],
    ['request-id', marker], ['revision', '1'], ['assignment', marker],
  ]) cases.push({ args: ['source', 'paths', 'src', '--literal', 'a', '--' + option, value], code: 'OPTION_UNKNOWN' });
  for (const item of cases) {
    const response = await cli(fx, item.args);
    assert.equal(response.exitCode, 1);
    assert.equal(response.value.ok, false);
    assert.equal(response.value.error.code, item.code);
    assertPrivate(response.output, [marker, owner, fx.root]);
  }
  assert.deepEqual(tree(fx.root), before);
  assertNoTaskWrites(fx);
});

test('CLI source paths requires a project before ambiguous discovery and remains present in bounded help', async t => {
  const fx = fixture(t);
  const nested = path.join(fx.root, 'nested');
  fs.mkdirSync(path.join(nested, '.nomera-shift'), { recursive: true });
  fs.writeFileSync(path.join(nested, '.nomera-shift', 'profile.json'), JSON.stringify({
    ...fx.configuration, projectId: 'paths-nested-fixture',
  }) + '\n');
  const before = tree(fx.root);
  const response = await cli(fx, ['source', 'paths', 'src', '--literal', 'needle'], { explicitProject: false, cwd: nested });
  assert.equal(response.exitCode, 1);
  assert.equal(response.value.error.code, 'ARGUMENT_MISSING');
  assert.equal(Object.hasOwn(response.value.error, 'details'), false);
  assertPrivate(response.output, [fx.root, nested, marker, owner]);
  const help = await cli(fx, ['--help'], { explicitProject: false });
  assert.equal(help.exitCode, 0);
  assert.equal(help.value.ok, true);
  assert.ok(help.value.usage.some(line => line.includes('source paths DIR --literal TEXT') && line.includes('--project PATH')));
  assert.deepEqual(tree(fx.root), before);
  assertNoTaskWrites(fx);
});

for (const era of ['legacy', 'modern']) {
  test(era + ' official MCP source paths preserves all full relative paths across wrapper repaging', { timeout: 60000 }, async t => {
    const fx = fixture(t);
    const expected = [];
    for (let index = 0; index < 40; index++) {
      const relative = 'group-' + (index % 4) + '/needle-' + String(index).padStart(3, '0') + '-' + 'Ø😀'.repeat(22) + '.mjs';
      fx.write('src/' + relative, Buffer.from([0, 255, 1, 2]));
      expected.push({ path: relative, type: 'file' });
    }
    const sortedExpected = ordered(expected);
    const before = tree(fx.root);
    const session = await connect(t, fx, era);
    let offset = 0;
    let snapshot;
    let repaged = false;
    const observed = [];
    for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
      const options = { path: 'src', literal: 'needle', offset, limit: 100, ...(snapshot ? { snapshot } : {}) };
      const direct = findSourcePathsPage(profile(fx), options);
      const response = await session.call(options);
      assert.equal(response.raw.isError ?? false, false);
      const page = response.payload;
      assertPage(page);
      assert.equal(page.totalEntries, sortedExpected.length);
      assert.equal(page.offset, offset);
      assert.deepEqual(page.entries, sortedExpected.slice(offset, offset + page.entries.length));
      assert.ok(page.entries.length > 0);
      assert.equal(page.snapshot, direct.snapshot);
      assert.equal(page.excludedCount, direct.excludedCount);
      assert.ok(page.entries.length <= direct.entries.length);
      if (page.entries.length < direct.entries.length) repaged = true;
      snapshot ??= page.snapshot;
      assert.equal(page.snapshot, snapshot);
      observed.push(...page.entries);
      const next = offset + page.entries.length;
      assert.equal(page.nextOffset, next < sortedExpected.length ? next : null);
      if (page.nextOffset === null) break;
      offset = page.nextOffset;
    }
    assert.equal(repaged, true, 'Fixture must force the MCP wrapper to return fewer complete paths than the native page');
    assert.deepEqual(observed, sortedExpected);
    assert.equal(new Set(observed.map(entry => entry.path)).size, sortedExpected.length);
    const end = await session.call({ path: 'src', literal: 'needle', offset: sortedExpected.length, snapshot });
    assert.deepEqual(end.payload.entries, []);
    assert.equal(end.payload.nextOffset, null);
    await session.error({ path: 'src', literal: 'Needle', offset: 0, snapshot }, 'SOURCE_PATHS_SNAPSHOT_MISMATCH');
    session.report();
    await session.close();
    assert.deepEqual(tree(fx.root), before);
    assertNoTaskWrites(fx);
  });

  test(era + ' official MCP source paths reloads policy and refuses invalid or broader scope without echoes', { timeout: 60000 }, async t => {
    const fx = fixture(t);
    fx.write('src/drop/needle-b.mjs', 'safe');
    fx.write('src/keep/needle-a.mjs', 'safe');
    const outside = path.join(fx.outer, marker + '-outside');
    fs.mkdirSync(outside);
    const session = await connect(t, fx, era);
    let before = tree(fx.root);
    const initial = await session.call({ path: 'src', literal: 'needle', limit: 1 });
    assertPage(initial.payload);
    assert.equal(initial.payload.totalEntries, 2);
    assert.deepEqual(initial.payload, findSourcePathsPage(profile(fx), { path: 'src', literal: 'needle', limit: 1 }));
    const invalid = [
      { args: {}, code: 'MCP_INPUT_INVALID' },
      { args: { path: 'src' }, code: 'MCP_INPUT_INVALID' },
      { args: { path: 'src', literal: '' }, code: 'MCP_INPUT_INVALID' },
      { args: { path: 'src', literal: 'needle', offset: -1 }, code: 'MCP_INPUT_INVALID' },
      { args: { path: 'src', literal: 'needle', limit: 101 }, code: 'MCP_INPUT_INVALID' },
      { args: { path: 'src', literal: 'needle', snapshot: marker }, code: 'MCP_INPUT_INVALID' },
      { args: { path: 'src', literal: 'needle\0' }, code: 'SOURCE_PATHS_LITERAL_INVALID' },
      { args: { path: 'src', literal: '😀'.repeat(257) }, code: 'SOURCE_PATHS_LITERAL_INVALID' },
      { args: { path: outside, literal: 'needle' }, code: 'SOURCE_PATHS_OUTSIDE_ROOTS' },
    ];
    for (const override of [
      { project: outside }, { projectPath: outside }, { root: outside }, { roots: [outside] },
      { env: { PRIVATE_FIXTURE: marker } }, { agentId: owner }, { command: marker }, { query: marker },
      { sha256: '0'.repeat(64) }, { countBefore: '2026-01-01T00:00:00Z' }, { [marker]: marker },
    ]) invalid.push({ args: { path: 'src', literal: 'needle', ...override }, code: 'MCP_INPUT_INVALID' });
    for (const item of invalid) await session.error(item.args, item.code, [outside]);
    assert.deepEqual(tree(fx.root), before);
    fx.configuration.sourceRead.deniedPaths = ['src/drop'];
    fx.persist({ atomic: true });
    before = tree(fx.root);
    const current = await session.call({ path: 'src', literal: 'needle' });
    assert.deepEqual(current.payload, findSourcePathsPage(profile(fx), { path: 'src', literal: 'needle' }));
    assert.deepEqual(current.payload.entries, [{ path: 'keep/needle-a.mjs', type: 'file' }]);
    await session.error({ path: 'src', literal: 'needle', offset: 1, snapshot: initial.payload.snapshot }, 'SOURCE_PATHS_SNAPSHOT_MISMATCH');
    await session.error({ path: 'src/drop', literal: 'needle' }, 'SOURCE_PATHS_PATH_DENIED');
    assert.deepEqual(tree(fx.root), before);
    delete fx.configuration.sourceRead;
    fx.persist({ atomic: true });
    before = tree(fx.root);
    await session.error({ path: 'src', literal: 'needle' }, 'SOURCE_READ_NOT_CONFIGURED');
    session.report();
    await session.close();
    assert.deepEqual(tree(fx.root), before);
    assertNoTaskWrites(fx);
  });

  test(era + ' official MCP source paths refuses an indivisible path that fits only the native budget', { timeout: 60000 }, async t => {
    const fx = fixture(t);
    // Quotes exercise JSON wrapper growth without exceeding POSIX path limits.
    const relative = process.platform === 'win32'
      ? Array.from({ length: 8 }, (_, index) => 'd' + index + '_' + 'x'.repeat(197)).join('/') + '/terminal-needle.mjs'
      : Array.from({ length: 4 }, (_, index) => 'd' + index + '_' + '"'.repeat(97)).join('/') + '/terminal-needle.mjs';
    fx.write('src/' + relative, Buffer.from([0, 255]));
    const before = tree(fx.root);
    const options = { path: 'src', literal: 'terminal-needle.mjs' };
    const direct = findSourcePathsPage(profile(fx), options);
    assertPage(direct);
    assert.deepEqual(direct.entries, [{ path: relative, type: 'file' }]);
    assert.equal(direct.totalEntries, 1);
    assert.equal(direct.nextOffset, null);
    const completeWrapper = { content: [{ type: 'text', text: JSON.stringify(direct) }] };
    assert.ok(bytes(direct) <= 2048, 'Native page must fit its own complete-output budget');
    assert.ok(bytes(completeWrapper) > 1792, 'Fixture must make its one full path indivisible under the MCP wrapper budget');
    const session = await connect(t, fx, era);
    await session.error(options, 'MCP_OUTPUT_TOO_LARGE', [relative]);
    session.report();
    await session.close();
    assert.deepEqual(tree(fx.root), before);
    assertNoTaskWrites(fx);
  });
}
