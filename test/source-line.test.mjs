import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readSourcePage } from '../src/source-read.mjs';
import { runCLI } from '../src/cli.mjs';

const repo = fileURLToPath(new URL('../', import.meta.url));
const mcpBin = path.join(repo, 'bin', 'nomera-shift-mcp.mjs');
const cliBin = path.join(repo, 'bin', 'nomera-shift.mjs');
const marker = 'PRIVATE_LINE_INPUT_MUST_NOT_ESCAPE_8421';
const digest = value => createHash('sha256').update(value).digest('hex');
const jsonBytes = value => Buffer.byteLength(JSON.stringify(value) + '\n');

function fixture(t) {
  const outer = fs.realpathSync(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'shift-line-')));
  const root = path.join(outer, 'project');
  const cleanups = [];
  t.after(async () => {
    try { for (const close of cleanups.reverse()) await close(); }
    finally { fs.rmSync(outer, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
  });
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  const profile = {
    schemaVersion: 1, projectId: 'line-fixture', root, privateRoot: path.join(root, '.nomera-shift'),
    sourceRead: { roots: ['src'] }, artifactRoots: ['absent-artifacts'],
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(outer, 'missing-helper.exe'), helperSha256: '0'.repeat(64) },
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: { allowWaitRelease: false },
  };
  const write = (relative, value) => {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, value);
    return file;
  };
  const persist = () => {
    const { root: _root, privateRoot: _privateRoot, ...configuration } = profile;
    return write('.nomera-shift/profile.json', JSON.stringify(configuration, null, 2) + '\n');
  };
  persist();
  return { outer, root, profile, write, persist, cleanups };
}

function noEcho(value, forbidden) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  for (const item of forbidden) {
    for (const spelling of new Set([item, item.replace(/\\/g, '/')])) {
      let encoded = spelling;
      for (let depth = 0; depth < 4; depth++) {
        assert.ok(!text.includes(encoded), 'Private fixture data was echoed');
        encoded = JSON.stringify(encoded).slice(1, -1);
      }
    }
  }
}

function expectCode(action, code, forbidden = []) {
  assert.throws(action, error => {
    assert.equal(error.code, code);
    noEcho(String(error) + JSON.stringify(error), forbidden);
    return true;
  });
}

function assertPage(page, original, offset) {
  assert.deepEqual(Object.keys(page).sort(), [
    'chunk', 'kind', 'nextOffset', 'offset', 'ok', 'projectId', 'sha256', 'snapshot', 'totalBytes',
  ]);
  assert.equal(page.ok, true);
  assert.equal(page.kind, 'source-page');
  assert.equal(page.projectId, 'line-fixture');
  assert.equal(page.offset, offset);
  assert.equal(page.totalBytes, original.length);
  assert.equal(page.sha256, digest(original));
  assert.match(page.snapshot, /^[a-f0-9]{64}$/);
  assert.equal(typeof page.chunk, 'string');
  assert.ok(jsonBytes(page) <= 2048);
  const end = offset + Buffer.byteLength(page.chunk);
  assert.deepEqual(Buffer.from(page.chunk), original.subarray(offset, end));
  assert.equal(page.nextOffset, end === original.length ? null : end);
  if (page.nextOffset !== null) assert.ok(end > offset);
}

function tree(root) {
  const result = [];
  const walk = (directory, prefix = '') => {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name);
      const relative = prefix ? prefix + '/' + name : name;
      const stat = fs.lstatSync(file);
      if (stat.isDirectory()) { result.push(relative + '/'); walk(file, relative); }
      else if (stat.isSymbolicLink()) result.push(relative + ':link');
      else result.push(relative + ':' + digest(fs.readFileSync(file)));
    }
  };
  walk(root);
  return result;
}

function cleanEnv(f) {
  const env = { TEMP: f.outer, TMP: f.outer, TMPDIR: f.outer, NOMERA_SHIFT_BEADS_HELPER: f.profile.storage.helperPath };
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'PATH', 'Path']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return env;
}

const noStore = () => assert.fail('A source line seek must not open the task store');
async function cli(f, args) {
  const result = await runCLI([...args, '--project', f.root], { env: {}, openStore: noStore });
  assert.ok(Buffer.byteLength(result.output) <= 2048);
  return { ...result, value: JSON.parse(result.output) };
}

test('line scalars and own offset conflicts fail before filesystem I/O', t => {
  const f = fixture(t);
  const names = ['lstatSync', 'statSync', 'realpathSync', 'openSync', 'readFileSync'];
  const saved = Object.fromEntries(names.map(name => [name, fs[name]]));
  let attempts = 0;
  try {
    for (const name of names) fs[name] = () => { attempts++; assert.fail('Invalid selector attempted filesystem I/O'); };
    syncBuiltinESMExports();
    for (const line of [undefined, null, false, 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1,
      '2', marker, [], [2], {}, 2n, Symbol(marker)]) {
      expectCode(() => readSourcePage(f.profile, { path: 'src/absent.mjs', line }),
        'SOURCE_READ_LINE_INVALID', [marker]);
    }
    for (const selectors of [
      { line: 1, offset: 0 }, { line: 2, offset: undefined },
      { line: undefined, offset: 0 }, { line: 1, offset: null },
    ]) {
      expectCode(() => readSourcePage(f.profile, { path: 'src/absent.mjs', ...selectors }),
        'SOURCE_READ_INPUT_INVALID');
    }
  } finally { Object.assign(fs, saved); syncBuiltinESMExports(); }
  assert.equal(attempts, 0);
});

test('line selection retains BOM and exact Unicode byte starts with LF, CRLF and bare CR', t => {
  const f = fixture(t);
  const original = Buffer.from('\ufeffØ😀A\r\nβ\rgamma\n\nomega\n');
  f.write('src/lines.mjs', original);
  const baseline = readSourcePage(f.profile, { path: 'src/lines.mjs' });
  const offsets = [0, 12, 21, 22, 28];
  assert.equal(original.length, 28);
  for (let index = 0; index < offsets.length; index++) {
    const page = readSourcePage(f.profile, { path: 'src/lines.mjs', line: index + 1 });
    assertPage(page, original, offsets[index]);
    assert.deepEqual(Buffer.from(page.chunk), original.subarray(offsets[index]));
    assert.equal(page.snapshot, baseline.snapshot);
    const bytePage = readSourcePage(f.profile, {
      path: 'src/lines.mjs', offset: offsets[index], snapshot: baseline.snapshot,
    });
    assert.deepEqual(page, bytePage);
  }
  assert.ok(baseline.chunk.startsWith('\ufeff'));
  expectCode(() => readSourcePage(f.profile, { path: 'src/lines.mjs', line: 6 }), 'SOURCE_READ_LINE_OUT_OF_RANGE');
  expectCode(() => readSourcePage(f.profile, { path: 'src/lines.mjs', line: Number.MAX_SAFE_INTEGER }),
    'SOURCE_READ_LINE_OUT_OF_RANGE');
});

test('empty input and a trailing LF expose a final empty line while bare CR does not split', t => {
  const f = fixture(t);
  for (const [name, text, offsets] of [
    ['empty', '', [0]], ['lf', '\n', [0, 1]], ['cr', 'a\rb', [0]], ['crlf', 'a\r\n', [0, 3]],
  ]) {
    const relative = 'src/' + name + '.mjs';
    const original = Buffer.from(text);
    f.write(relative, original);
    for (let index = 0; index < offsets.length; index++) {
      const page = readSourcePage(f.profile, { path: relative, line: index + 1 });
      assertPage(page, original, offsets[index]);
      assert.equal(page.nextOffset, null);
    }
    expectCode(() => readSourcePage(f.profile, { path: relative, line: offsets.length + 1 }),
      'SOURCE_READ_LINE_OUT_OF_RANGE');
  }
});

test('a nonzero line seek acquires the whole file once and continues with exact bounded byte pages', t => {
  const f = fixture(t);
  const prefix = Buffer.from('\ufeffinitial Ø line\r\n');
  const suffix = Buffer.from('😀\\"\\\\\tØ\r\n'.repeat(320));
  const original = Buffer.concat([prefix, suffix]);
  const target = f.write('src/large.mjs', original);
  const sibling = f.write('src/unrequested.mjs', 'ghp_' + 'A'.repeat(36));
  const before = tree(f.root);
  const savedFs = { openSync: fs.openSync, readSync: fs.readSync, closeSync: fs.closeSync };
  const processNames = ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork'];
  const savedProcess = Object.fromEntries(processNames.map(name => [name, childProcess[name]]));
  const descriptors = new Set();
  let opens = 0, closes = 0, positiveReadBytes = 0, first;
  try {
    fs.openSync = function (file, ...args) {
      const resolved = typeof file === 'string' ? path.resolve(file) : file;
      assert.notEqual(resolved, sibling, 'Line seeking opened an unrequested sibling');
      const descriptor = savedFs.openSync(file, ...args);
      if (resolved === target) { opens++; descriptors.add(descriptor); }
      return descriptor;
    };
    fs.readSync = function (descriptor, ...args) {
      const count = savedFs.readSync(descriptor, ...args);
      if (descriptors.has(descriptor)) positiveReadBytes += Math.max(count, 0);
      return count;
    };
    fs.closeSync = function (descriptor) {
      if (descriptors.delete(descriptor)) closes++;
      return savedFs.closeSync(descriptor);
    };
    for (const name of processNames) childProcess[name] = () => assert.fail('Line seeking attempted a helper');
    syncBuiltinESMExports();
    first = readSourcePage(f.profile, { path: 'src/large.mjs', line: 2 });
  } finally {
    Object.assign(fs, savedFs); Object.assign(childProcess, savedProcess); syncBuiltinESMExports();
  }
  assert.equal(opens, 1);
  assert.equal(closes, 1);
  assert.equal(positiveReadBytes, original.length);
  assertPage(first, original, prefix.length);
  assert.notEqual(first.nextOffset, null);
  expectCode(() => readSourcePage(f.profile, { path: 'src/large.mjs', offset: first.nextOffset }),
    'SOURCE_READ_SNAPSHOT_REQUIRED');
  const chunks = [Buffer.from(first.chunk)];
  let next = first.nextOffset, pages = 1;
  while (next !== null) {
    const page = readSourcePage(f.profile, {
      path: 'src/large.mjs', offset: next, snapshot: first.snapshot, sha256: first.sha256,
    });
    assertPage(page, original, next);
    assert.equal(page.snapshot, first.snapshot);
    chunks.push(Buffer.from(page.chunk));
    next = page.nextOffset;
    assert.ok(++pages < 40);
  }
  assert.deepEqual(Buffer.concat(chunks), suffix);
  const eof = readSourcePage(f.profile, { path: 'src/large.mjs', offset: original.length, snapshot: first.snapshot });
  assertPage(eof, original, original.length);
  assert.equal(eof.chunk, '');
  assert.deepEqual(tree(f.root), before);
});

test('line selection preserves whole-file screening and source authority before even an absent line', t => {
  const f = fixture(t);
  const syntheticCredential = 'ghp_' + 'A'.repeat(36);
  for (const [relative, body, code] of [
    ['src/credential.mjs', Buffer.from('safe first line\n' + ' '.repeat(4096) + syntheticCredential), 'SOURCE_READ_CREDENTIAL_CONTENT'],
    ['src/utf8.mjs', Buffer.concat([Buffer.from('safe first line\n'), Buffer.alloc(4096, 32), Buffer.from([0xc3, 0x28])]), 'SOURCE_READ_INVALID_UTF8'],
    ['src/binary.mjs', Buffer.from('safe first line\n' + ' '.repeat(4096) + '\0'), 'SOURCE_READ_BINARY_REFUSED'],
  ]) {
    f.write(relative, body);
    for (const line of [1, 9999]) {
      expectCode(() => readSourcePage(f.profile, { path: relative, line }), code, [syntheticCredential]);
    }
  }
  f.write('src/large.mjs', 'safe\n'.repeat(30));
  f.profile.sourceRead.maxFileBytes = 64;
  expectCode(() => readSourcePage(f.profile, { path: 'src/large.mjs', line: 9999 }), 'SOURCE_READ_TOO_LARGE');
  delete f.profile.sourceRead.maxFileBytes;
  f.profile.sourceRead.deniedPaths = ['src/large.mjs'];
  expectCode(() => readSourcePage(f.profile, { path: 'src/large.mjs', line: 9999 }), 'SOURCE_READ_PATH_DENIED');
  delete f.profile.sourceRead;
  expectCode(() => readSourcePage(f.profile, { path: 'src/large.mjs', line: 1 }), 'SOURCE_READ_NOT_CONFIGURED');
});

test('expected SHA and supplied native snapshots are checked before line range and retain identity semantics', t => {
  const f = fixture(t);
  const original = Buffer.from('alpha\nβeta\n');
  const target = f.write('src/snapshot.mjs', original);
  const options = { path: 'src/snapshot.mjs' };
  const first = readSourcePage(f.profile, { ...options, line: 2, sha256: digest(original).toUpperCase() });
  assertPage(first, original, 6);
  assert.deepEqual(readSourcePage(f.profile, { ...options, line: 2, snapshot: first.snapshot }), first);
  expectCode(() => readSourcePage(f.profile, { ...options, line: 9999, sha256: '0'.repeat(64) }),
    'SOURCE_READ_SHA256_MISMATCH');
  expectCode(() => readSourcePage(f.profile, { ...options, line: 9999, snapshot: '0'.repeat(64) }),
    'SOURCE_READ_SNAPSHOT_MISMATCH');
  expectCode(() => readSourcePage(f.profile, { ...options, line: 9999, snapshot: first.snapshot }),
    'SOURCE_READ_LINE_OUT_OF_RANGE');
  f.profile.sourceRead.deniedPaths = ['src/unrelated.mjs'];
  expectCode(() => readSourcePage(f.profile, { ...options, line: 2, snapshot: first.snapshot }),
    'SOURCE_READ_SNAPSHOT_MISMATCH');
  const current = readSourcePage(f.profile, { ...options, line: 1 });
  const replacement = f.write('src/replacement.tmp', original);
  fs.renameSync(target, target + '.old');
  fs.renameSync(replacement, target);
  expectCode(() => readSourcePage(f.profile, {
    ...options, line: 9999, snapshot: current.snapshot, sha256: current.sha256,
  }), 'SOURCE_READ_SNAPSHOT_MISMATCH');
});

test('CLI line reads match the API and actual entry point without helpers, stores or detail writes', async t => {
  const f = fixture(t);
  const original = Buffer.from('\ufefffirst\r\nØ😀 second\nthird');
  f.write('src/cli.mjs', original);
  const before = tree(f.outer);
  const expected = readSourcePage(f.profile, { path: 'src/cli.mjs', line: 2 });
  const result = await cli(f, ['source', 'read', 'src/cli.mjs', '--line', '2']);
  assert.equal(result.exitCode, 0, result.output);
  assert.deepEqual(result.value, expected);
  const actual = childProcess.spawnSync(process.execPath, [
    cliBin, 'source', 'read', 'src/cli.mjs', '--line', '2', '--project', f.root,
  ], { cwd: f.outer, env: cleanEnv(f), encoding: 'utf8', timeout: 20000, maxBuffer: 1024 * 1024 });
  assert.equal(actual.error, undefined);
  assert.equal(actual.status, 0, actual.stderr);
  assert.equal(actual.stderr, '');
  assert.ok(Buffer.byteLength(actual.stdout) <= 2048);
  assert.deepEqual(JSON.parse(actual.stdout), expected);
  const oldByte = await cli(f, ['source', 'read', 'src/cli.mjs', '--offset', String(expected.offset), '--snapshot', expected.snapshot]);
  assert.equal(oldByte.exitCode, 0);
  assert.deepEqual(oldByte.value, expected);
  for (const line of ['0', '-1', '1.5', 'NaN', '9007199254740992', marker]) {
    const invalid = await cli(f, ['source', 'read', 'src/cli.mjs', '--line', line]);
    assert.equal(invalid.exitCode, 1);
    assert.equal(invalid.value.error.code, 'ARGUMENT_INVALID');
    noEcho(invalid.output, [marker, f.outer]);
  }
  const conflict = await cli(f, ['source', 'read', 'src/cli.mjs', '--line', '2', '--offset', '0']);
  assert.equal(conflict.exitCode, 1);
  assert.equal(conflict.value.error.code, 'SOURCE_READ_INPUT_INVALID');
  for (const args of [
    ['source', 'list', 'src', '--line', '1'],
    ['source', 'find', 'src/cli.mjs', '--literal', 'first', '--line', '1'],
  ]) {
    const invalid = await cli(f, args);
    assert.equal(invalid.exitCode, 1);
    assert.equal(invalid.value.error.code, 'OPTION_UNKNOWN');
  }
  const help = await runCLI(['--help'], { env: {}, openStore: noStore });
  assert.equal(help.exitCode, 0);
  assert.ok(Buffer.byteLength(help.output) <= 2048);
  assert.match(help.output, /--line/);
  assert.deepEqual(tree(f.outer), before);
});

async function deadline(promise, milliseconds = 20000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('SDK line fixture operation timed out')), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}

async function connectLine(t, f, era) {
  const [{ Client }, { StdioClientTransport }] = await Promise.all([
    import('@modelcontextprotocol/client'), import('@modelcontextprotocol/client/stdio'),
  ]);
  const guard = path.join(f.outer, 'helper-guard.mjs');
  const guardLog = path.join(f.outer, 'forbidden-spawn.jsonl');
  fs.writeFileSync(guard, [
    "import fs from 'node:fs'; import cp from 'node:child_process';",
    "import { syncBuiltinESMExports } from 'node:module';",
    'const output = ' + JSON.stringify(guardLog) + ';',
    "for (const name of ['spawn','spawnSync','exec','execSync','execFile','execFileSync','fork'])",
    "  cp[name] = function() { fs.appendFileSync(output,name+'\\n'); throw new Error('Forbidden helper attempt'); };",
    'syncBuiltinESMExports();',
  ].join('\n') + '\n');
  const transport = new StdioClientTransport({
    command: process.execPath, args: ['--import', pathToFileURL(guard).href, mcpBin, '--project', f.root],
    cwd: f.outer, env: cleanEnv(f), stderr: 'pipe',
  });
  const incoming = [], errors = [], observations = [];
  let stderr = '';
  const observed = new Proxy(transport, {
    set(target, property, value) {
      if (property === 'onmessage') target.onmessage = (message, ...rest) => {
        incoming.push(structuredClone(message)); return value?.(message, ...rest);
      };
      else if (property === 'onerror') target.onerror = error => { errors.push(error); return value?.(error); };
      else Reflect.set(target, property, value, target);
      return true;
    },
    get(target, property) {
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const options = { capabilities: {} };
  if (era === 'modern') options.versionNegotiation = { mode: { pin: '2026-07-28' } };
  const client = new Client({ name: 'shift-line-fixture', version: '1.0.0' }, options);
  let closed = false;
  const close = async () => { if (!closed) { closed = true; await deadline(client.close()); } };
  f.cleanups.push(close);
  const pending = client.connect(observed);
  transport.stderr?.on('data', chunk => { stderr += chunk.toString(); });
  try { await deadline(pending); }
  catch (error) {
    t.diagnostic('LINE_MCP_CONNECT_FAILURE ' + JSON.stringify({ era, code: error.code ?? null, stderr }));
    throw error;
  }
  assert.equal(client.getProtocolEra(), era);
  const catalogue = await deadline(client.listTools());
  assert.deepEqual(catalogue.tools.map(tool => tool.name), [
    'shift_doctor', 'shift_source_read', 'shift_source_list', 'shift_source_find', 'shift_source_paths',
    'shift_roles_list', 'shift_roles_show', 'shift_roles_next',
    'shift_usage_status', 'shift_usage_summary', 'shift_usage_page', 'shift_usage_compare',
    'shift_tasks_list', 'shift_agents_census', 'shift_game_capabilities', 'shift_tasks_show', 'shift_requests_show', 'shift_history', 'shift_command_check', 'shift_deployments', 'shift_tasks_next', 'shift_tasks_acceptance', 'shift_tasks_text', 'shift_details_show',
  ]);
  const readTool = catalogue.tools.find(tool => tool.name === 'shift_source_read');
  assert.equal(readTool.inputSchema.properties.line.type, 'integer');
  assert.equal(readTool.inputSchema.properties.line.minimum, 1);
  assert.equal(readTool.inputSchema.properties.line.maximum, Number.MAX_SAFE_INTEGER);
  assert.ok(!readTool.inputSchema.required.includes('line'));
  for (const message of incoming.filter(item => Array.isArray(item.result?.tools)))
    assert.ok(jsonBytes(message) <= 65536, 'The complete catalogue reply fits its control budget.');
  const call = async argumentsValue => {
    const start = incoming.length;
    const normalized = await deadline(client.callTool({ name: 'shift_source_read', arguments: argumentsValue }));
    const frame = incoming.slice(start).findLast(message => Array.isArray(message.result?.content));
    assert.ok(frame, 'No actual SDK result was observed');
    const result = frame.result;
    assert.equal(result.content.length, 1);
    assert.deepEqual(Object.keys(result.content[0]).sort(), ['text', 'type']);
    assert.equal(result.content[0].type, 'text');
    assert.ok(!Object.hasOwn(result, 'structuredContent'));
    const neutral = { content: result.content };
    if (Object.hasOwn(result, 'isError')) neutral.isError = result.isError;
    assert.ok(jsonBytes(neutral) <= 1792);
    assert.ok(jsonBytes(result) <= 2048);
    assert.deepEqual(normalized.content, result.content);
    observations.push({ neutral: jsonBytes(neutral), result: jsonBytes(result), frame: jsonBytes(frame) });
    return { payload: JSON.parse(result.content[0].text), result, frame };
  };
  const report = () => {
    assert.equal(stderr, '');
    assert.equal(errors.length, 0);
    assert.ok(!fs.existsSync(guardLog), 'MCP line reading attempted a helper');
    const initialized = incoming.find(message => typeof message.result?.protocolVersion === 'string');
    t.diagnostic('LINE_MCP_WIRE ' + JSON.stringify({
      era: client.getProtocolEra(), legacyProtocolVersion: initialized?.result.protocolVersion ?? null,
      pinnedModernVersion: era === 'modern' ? '2026-07-28' : null,
      verifiedResults: observations.length,
      maximumNeutralResultBytes: Math.max(...observations.map(item => item.neutral)),
      maximumActualResultBytes: Math.max(...observations.map(item => item.result)),
      maximumDecodedIncomingFrameBytes: Math.max(...incoming.map(jsonBytes)),
      frameMeasurement: 'Official transport onmessage before Client normalization, JSON.stringify plus newline; envelopes and IDs separate',
    }));
  };
  return { call, report, close };
}

for (const era of ['legacy', 'modern']) {
  test(era + ' real MCP line seek preserves nonzero offsets during Unicode wrapper repaging and byte continuation',
    { timeout: 60000 }, async t => {
      const f = fixture(t);
      const prefix = Buffer.from('\ufeffintro Ø\r\n');
      const suffix = Buffer.from('😀\\"\\\\\tØ\r\n'.repeat(320));
      const original = Buffer.concat([prefix, suffix]);
      f.write('src/mcp.mjs', original);
      const smallBytes = Buffer.from('\ufeffsmall\nβ');
      f.write('src/small.mjs', smallBytes);
      const before = tree(f.root);
      const nativeFirst = readSourcePage(f.profile, { path: 'src/mcp.mjs', line: 2 });
      const session = await connectLine(t, f, era);
      const chunks = [];
      let snapshot, next, pages = 0;
      do {
        const response = await session.call(pages === 0
          ? { path: 'src/mcp.mjs', line: 2, sha256: digest(original) }
          : { path: 'src/mcp.mjs', offset: next, snapshot, sha256: digest(original) });
        const page = response.payload;
        assertPage(page, original, pages === 0 ? prefix.length : next);
        if (pages === 0) {
          snapshot = page.snapshot;
          assert.equal(snapshot, nativeFirst.snapshot);
          assert.ok(Buffer.byteLength(page.chunk) < Buffer.byteLength(nativeFirst.chunk),
            'Fixture must force MCP wrapper trimming after a nonzero line seek');
        } else assert.equal(page.snapshot, snapshot);
        chunks.push(Buffer.from(page.chunk));
        next = page.nextOffset;
        assert.ok(++pages < 40);
      } while (next !== null);
      assert.deepEqual(Buffer.concat(chunks), suffix);
      const small = (await session.call({ path: 'src/small.mjs', line: 2 })).payload;
      assert.deepEqual(small, readSourcePage(f.profile, { path: 'src/small.mjs', line: 2 }));
      const oldByte = (await session.call({ path: 'src/small.mjs', offset: 0 })).payload;
      assert.deepEqual(oldByte, readSourcePage(f.profile, { path: 'src/small.mjs', offset: 0 }));
      const eof = (await session.call({ path: 'src/mcp.mjs', offset: original.length, snapshot })).payload;
      assertPage(eof, original, original.length);
      for (const [argumentsValue, code] of [
        [{ path: 'src/mcp.mjs', line: 2, offset: 0 }, 'SOURCE_READ_INPUT_INVALID'],
        [{ path: 'src/mcp.mjs', line: 0 }, 'MCP_INPUT_INVALID'],
        [{ path: 'src/mcp.mjs', line: marker }, 'MCP_INPUT_INVALID'],
        [{ path: 'src/mcp.mjs', line: 9999 }, 'SOURCE_READ_LINE_OUT_OF_RANGE'],
        [{ path: 'src/mcp.mjs', line: 2, snapshot: '0'.repeat(64) }, 'SOURCE_READ_SNAPSHOT_MISMATCH'],
      ]) {
        const failure = await session.call(argumentsValue);
        assert.equal(failure.result.isError, true);
        assert.equal(failure.payload.ok, false);
        assert.equal(failure.payload.error.code, code);
        noEcho(failure.frame, [marker, f.root, f.outer]);
      }
      session.report();
      await session.close();
      assert.deepEqual(tree(f.root), before);
    });
}
