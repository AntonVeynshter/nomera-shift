import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { listSourcePage } from '../src/source-list.mjs';
import { runCLI } from '../src/cli.mjs';

const BEFORE = '2026-12-06T12:00:00Z';
const BEFORE_NORMALIZED = '2026-12-06T12:00:00.000Z';
const CUTOFF = Date.parse(BEFORE);
const sortUtf8 = values => [...values].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));

function fixture(t, sourceRead = { roots: ['src'] }) {
  const outer = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-source-age-')));
  const cleanups = [];
  t.after(async () => {
    try { for (const close of cleanups.reverse()) await close(); }
    finally {
      fs.rmSync(outer, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      assert.equal(fs.existsSync(outer), false);
    }
  });
  const root = path.join(outer, 'project');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  const profile = {
    schemaVersion: 1, projectId: 'source-age-fixture', root,
    privateRoot: path.join(root, '.nomera-shift'), artifactRoots: ['missing-artifacts'], sourceRead,
  };
  function write(relative, body = 'source fixture body\n') {
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    return file;
  }
  function note(name, mtimeMs = CUTOFF - 1000, body) {
    const file = write('src/' + name, body);
    fs.utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
    return file;
  }
  function persist() {
    write('.nomera-shift/profile.json', JSON.stringify({
      schemaVersion: 1, projectId: profile.projectId,
      storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(outer, 'missing-helper'), helperSha256: '0'.repeat(64) },
      artifactRoots: profile.artifactRoots,
      acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
      policy: { allowWaitRelease: false }, sourceRead: profile.sourceRead,
    }, null, 2) + '\n');
  }
  return { outer, root, profile, write, note, persist, cleanups };
}
function expectCode(action, code) {
  assert.throws(action, error => { assert.equal(error.code, code); return true; });
}
function assertBounded(page) {
  assert.equal(page.ok, true);
  assert.ok(Buffer.byteLength(JSON.stringify(page) + '\n', 'utf8') <= 2048);
  assert.match(page.snapshot, /^[a-f0-9]{64}$/);
}
function expectStats(page, { regular, matching, old, extensions = null, before = BEFORE_NORMALIZED }) {
  assertBounded(page);
  assert.deepEqual(page.fileStats, {
    before, extensions, regularFileCount: regular, matchingExtensionCount: matching,
    regularBeforeCount: old, coverage: 'all-permitted-entries-in-directory', atomic: false,
  });
}
function withPatch(target, property, replacement, action) {
  const original = target[property];
  target[property] = replacement(original);
  syncBuiltinESMExports();
  try { return action(); }
  finally { target[property] = original; syncBuiltinESMExports(); }
}

test('age counts exclude denied and linked entries but do not filter ordinary listing names', t => {
  const f = fixture(t, { roots: ['src'], deniedPaths: ['src/omit.md'] });
  for (const [name, time] of [
    ['a-old.MD', CUTOFF - 1000], ['b-boundary.md', CUTOFF], ['c-young.md', CUTOFF + 1000],
    ['d-old.txt', CUTOFF - 1000], ['e-old.bin', CUTOFF - 1000], ['README', CUTOFF - 1000],
    ['omit.md', CUTOFF - 1000], ['.env', CUTOFF - 1000],
  ]) f.note(name, time);
  fs.mkdirSync(path.join(f.root, 'src', 'folder.md'));
  f.write('src/folder.md/not-recursed.md');
  const external = path.join(f.outer, 'external-directory');
  fs.mkdirSync(external);
  fs.symlinkSync(external, path.join(f.root, 'src', 'linked.md'), process.platform === 'win32' ? 'junction' : 'dir');
  const plain = listSourcePage(f.profile, { path: 'src' });
  assert.equal(Object.hasOwn(plain, 'fileStats'), false, 'default response stays additive-compatible');
  const page = listSourcePage(f.profile, { path: 'src', countBefore: BEFORE, countExtensions: ['.TXT', '.mD'] });
  expectStats(page, { regular: 6, matching: 4, old: 2, extensions: ['.md', '.txt'] });
  assert.deepEqual(page.entries, plain.entries, 'countExtensions must never filter the directory page');
  assert.equal(page.totalEntries, 7);
  assert.equal(page.excludedCount, 3);
  assert.deepEqual(page.entries.find(entry => entry.name === 'folder.md'), { name: 'folder.md', type: 'directory' });
  for (const denied of ['omit.md', '.env', 'linked.md', 'not-recursed.md']) {
    assert.equal(page.entries.some(entry => entry.name === denied), false);
  }
  assert.equal(fs.readlinkSync(path.join(f.root, 'src', 'linked.md')).length > 0, true);
});

test('omitted extensions include every regular file and mtimes at the cutoff are excluded', t => {
  const f = fixture(t);
  f.note('old.md', CUTOFF - 1000);
  f.note('old.bin', CUTOFF - 1000);
  f.note('noextension', CUTOFF - 1000);
  const boundary = f.note('equal.md', CUTOFF);
  f.note('younger.md', CUTOFF + 1000);
  assert.equal(fs.statSync(boundary, { bigint: true }).mtimeNs, BigInt(CUTOFF) * 1000000n);
  expectStats(listSourcePage(f.profile, { path: 'src', countBefore: BEFORE }), {
    regular: 5, matching: 5, old: 3,
  });
  expectStats(listSourcePage(f.profile, { path: 'src', countBefore: '2024-02-29T12:00:00.123Z' }), {
    regular: 5, matching: 5, old: 0, before: '2024-02-29T12:00:00.123Z',
  });
});

test('fileStats cover the whole permitted directory on partial pages and the exact end page', t => {
  const f = fixture(t);
  for (const name of ['a.md', 'b.txt', 'c.md', 'd.bin']) f.note(name);
  const initial = listSourcePage(f.profile, { path: 'src', countBefore: BEFORE, countExtensions: ['.md'], limit: 1 });
  expectStats(initial, { regular: 4, matching: 2, old: 2, extensions: ['.md'] });
  assert.equal(initial.entries.length, 1);
  assert.equal(initial.nextOffset, 1);
  const remainder = listSourcePage(f.profile, {
    path: 'src', offset: 1, snapshot: initial.snapshot, limit: 100,
    countBefore: BEFORE, countExtensions: ['.md'],
  });
  assert.deepEqual(remainder.fileStats, initial.fileStats);
  assert.deepEqual([...initial.entries, ...remainder.entries].map(entry => entry.name), ['a.md', 'b.txt', 'c.md', 'd.bin']);
  const end = listSourcePage(f.profile, {
    path: 'src', offset: 4, snapshot: initial.snapshot, countBefore: BEFORE, countExtensions: ['.md'],
  });
  assert.deepEqual(end.entries, []);
  assert.equal(end.nextOffset, null);
  assert.deepEqual(end.fileStats, initial.fileStats);
});

test('touching an unmatched regular file outside the selected page invalidates count snapshots only', t => {
  const f = fixture(t);
  f.note('a.md');
  const outsidePage = f.note('z.bin', CUTOFF + 1000, 'old body');
  const plain = listSourcePage(f.profile, { path: 'src', limit: 1 });
  const counted = listSourcePage(f.profile, { path: 'src', limit: 1, countBefore: BEFORE, countExtensions: ['.md'] });
  fs.writeFileSync(outsidePage, 'an in-place replacement body of a different length');
  fs.utimesSync(outsidePage, new Date(CUTOFF + 9000), new Date(CUTOFF + 9000));
  expectCode(() => listSourcePage(f.profile, {
    path: 'src', offset: 1, snapshot: counted.snapshot, countBefore: BEFORE, countExtensions: ['.md'],
  }), 'SOURCE_LIST_SNAPSHOT_MISMATCH');
  const plainContinuation = listSourcePage(f.profile, { path: 'src', offset: 1, snapshot: plain.snapshot });
  assert.equal(plainContinuation.snapshot, plain.snapshot, 'default metadata listing still ignores in-place body/mtime edits');
  assert.equal(Object.hasOwn(plainContinuation, 'fileStats'), false);
  const fresh = listSourcePage(f.profile, { path: 'src', countBefore: BEFORE, countExtensions: ['.md'] });
  assert.notEqual(fresh.snapshot, counted.snapshot);
  assert.deepEqual(fresh.fileStats, counted.fileStats, 'even an unchanged numeric total does not excuse stale mtime evidence');
});

test('count snapshots bind normalized cutoff and extension parameters', t => {
  const f = fixture(t);
  f.note('a.md'); f.note('b.txt');
  const first = listSourcePage(f.profile, {
    path: 'src', limit: 1, countBefore: BEFORE, countExtensions: ['.TXT', '.md'],
  });
  const equivalent = listSourcePage(f.profile, {
    path: 'src', offset: 1, snapshot: first.snapshot,
    countBefore: BEFORE_NORMALIZED, countExtensions: ['.MD', '.txt'],
  });
  assert.equal(equivalent.snapshot, first.snapshot);
  for (const parameters of [
    { countBefore: '2026-12-06T12:00:01Z', countExtensions: ['.md', '.txt'] },
    { countBefore: BEFORE, countExtensions: ['.md'] },
    { countBefore: BEFORE },
    {},
  ]) expectCode(() => listSourcePage(f.profile, {
    path: 'src', offset: 1, snapshot: first.snapshot, ...parameters,
  }), 'SOURCE_LIST_SNAPSHOT_MISMATCH');
});

test('mtime drift during a counted scan refuses the observation instead of returning stale totals', t => {
  const f = fixture(t);
  const target = f.note('a.md');
  let injected = false;
  withPatch(fs, 'lstatSync', original => function (...args) {
    const stat = original.apply(fs, args);
    if (!injected && typeof args[0] === 'string' && path.resolve(args[0]) === target) {
      injected = true;
      fs.utimesSync(target, new Date(CUTOFF + 1000), new Date(CUTOFF + 1000));
    }
    return stat;
  }, () => expectCode(() => listSourcePage(f.profile, {
    path: 'src', countBefore: BEFORE,
  }), 'SOURCE_LIST_CHANGED'));
  assert.equal(injected, true);
  expectStats(listSourcePage(f.profile, { path: 'src', countBefore: BEFORE }), { regular: 1, matching: 1, old: 0 });
});

test('malformed or rolling calendar cutoffs are rejected before directory enumeration', t => {
  const f = fixture(t);
  const invalid = [
    null, 1, new Date(CUTOFF), '', '2026-12-06', '2026-12-06T12:00:00',
    '2026-12-06T12:00:00+00:00', '2026-12-06t12:00:00z', '2026-12-06T12:00:00.1Z',
    '2026-12-06T12:00:00.1234Z', '2026-02-29T12:00:00Z', '2026-04-31T12:00:00Z',
    '2026-13-01T12:00:00Z', '2026-12-06T24:00:00Z', '2026-12-06T12:60:00Z',
    '2026-12-06T12:00:60Z', '2026-12-06T12:00:00Z\n',
  ];
  let enumerations = 0;
  withPatch(fs, 'opendirSync', () => () => { enumerations++; throw new Error('INVALID_INPUT_MUST_NOT_SCAN'); }, () => {
    for (const countBefore of invalid) expectCode(() => listSourcePage(f.profile, {
      path: 'src', countBefore,
    }), 'SOURCE_LIST_COUNT_BEFORE_INVALID');
  });
  assert.equal(enumerations, 0);
});

test('count extension filters require a cutoff and reject duplicates, oversized sets and malformed extensions', t => {
  const f = fixture(t);
  expectCode(() => listSourcePage(f.profile, { path: 'src', countExtensions: ['.md'] }),
    'SOURCE_LIST_COUNT_BEFORE_REQUIRED');
  for (const countExtensions of [
    null, '.md', [], [null], ['md'], ['.'], ['.*'], ['.a-b'], ['.foo.bar'], ['.café'], ['.md', '.MD'],
    ['.md', ' .txt'], ['.' + 'x'.repeat(17)], Array.from({ length: 17 }, (_, index) => '.x' + index),
  ]) expectCode(() => listSourcePage(f.profile, { path: 'src', countBefore: BEFORE, countExtensions }),
    'SOURCE_LIST_COUNT_EXTENSIONS_INVALID');
  const valid = Array.from({ length: 16 }, (_, index) => '.x' + index);
  expectStats(listSourcePage(f.profile, { path: 'src', countBefore: BEFORE, countExtensions: valid }), {
    regular: 0, matching: 0, old: 0, extensions: valid.sort(),
  });
});

test('counting does not read bodies, recurse, invoke helpers, write cache or initialize private state', t => {
  const f = fixture(t);
  f.note('old.md', CUTOFF - 1000, 'body must not be read');
  f.note('binary.bin', CUTOFF - 1000, Buffer.from([255, 0, 128]));
  f.write('src/child/ignored.md', 'must not recurse');
  const source = path.join(f.root, 'src');
  const restore = [];
  let bodyReads = 0, spawns = 0, writes = 0, recursiveReads = 0;
  const patch = (object, key, factory) => {
    const original = object[key];
    restore.push(() => { object[key] = original; });
    object[key] = factory(original);
  };
  for (const key of ['readFileSync', 'openSync', 'createReadStream']) patch(fs, key, original => function (...args) {
    if (typeof args[0] === 'string' && path.resolve(args[0]).startsWith(source + path.sep)) {
      bodyReads++; throw new Error('SOURCE_BODY_READ');
    }
    return original.apply(fs, args);
  });
  patch(fs, 'opendirSync', original => function (...args) {
    if (path.resolve(args[0]) !== source) { recursiveReads++; throw new Error('RECURSIVE_LIST'); }
    return original.apply(fs, args);
  });
  for (const key of ['writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'rmSync', 'rmdirSync']) {
    patch(fs, key, () => () => { writes++; throw new Error('COUNT_MUST_NOT_WRITE'); });
  }
  for (const key of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {
    patch(childProcess, key, () => () => { spawns++; throw new Error('COUNT_MUST_NOT_SPAWN'); });
  }
  syncBuiltinESMExports();
  let page;
  try { page = listSourcePage(f.profile, { path: 'src', countBefore: BEFORE, countExtensions: ['.md'] }); }
  finally { for (const undo of restore.reverse()) undo(); syncBuiltinESMExports(); }
  expectStats(page, { regular: 2, matching: 1, old: 1, extensions: ['.md'] });
  assert.deepEqual({ bodyReads, spawns, writes, recursiveReads }, { bodyReads: 0, spawns: 0, writes: 0, recursiveReads: 0 });
  assert.equal(fs.existsSync(f.profile.privateRoot), false);
});

test('long-name count pages stay bounded with full names and unchanged whole-directory statistics', t => {
  const f = fixture(t);
  const names = Array.from({ length: 12 }, (_, index) => String(index).padStart(2, '0') + '-' + 'Ｌ'.repeat(80) + '.md');
  for (const name of names) f.note(name);
  let offset = 0, snapshot;
  const observed = [];
  let pages = 0;
  do {
    const page = listSourcePage(f.profile, {
      path: 'src', offset, ...(snapshot ? { snapshot } : {}), limit: 100, countBefore: BEFORE,
    });
    expectStats(page, { regular: 12, matching: 12, old: 12 });
    snapshot ||= page.snapshot;
    assert.equal(page.snapshot, snapshot);
    observed.push(...page.entries.map(entry => entry.name));
    offset = page.nextOffset;
    assert.ok(++pages <= names.length);
  } while (offset !== null);
  assert.ok(pages > 1);
  assert.deepEqual(observed, sortUtf8(names));
});

test('CLI count flags preserve API results without helpers, artifacts, detail spill or task storage', async t => {
  const f = fixture(t);
  f.note('a-old.md'); f.note('b-old.txt'); f.note('c-young.md', CUTOFF + 1000);
  f.persist();
  const profileBytes = fs.readFileSync(path.join(f.profile.privateRoot, 'profile.json'));
  let storeOpens = 0;
  const environment = { env: {}, openStore() { storeOpens++; throw new Error('COUNT_MUST_NOT_OPEN_STORE'); } };
  const expected = listSourcePage(f.profile, { path: 'src', limit: 1, countBefore: BEFORE, countExtensions: ['.md', '.txt'] });
  const first = await runCLI(['source', 'list', 'src', '--project', f.root, '--limit', '1',
    '--count-before', BEFORE, '--count-extensions', '.MD,.txt'], environment);
  assert.equal(first.exitCode, 0, first.output);
  assert.ok(Buffer.byteLength(first.output, 'utf8') <= 2048);
  assert.deepEqual(JSON.parse(first.output), expected);
  const next = await runCLI(['source', 'list', 'src', '--project', f.root, '--offset', String(expected.nextOffset),
    '--snapshot', expected.snapshot, '--count-before', BEFORE_NORMALIZED, '--count-extensions', '.txt,.md'], environment);
  assert.equal(next.exitCode, 0, next.output);
  const page = JSON.parse(next.output);
  assert.deepEqual(page.fileStats, expected.fileStats);
  assert.equal(page.nextOffset, null);
  assert.equal(storeOpens, 0);
  assert.deepEqual(fs.readdirSync(f.profile.privateRoot), ['profile.json']);
  assert.deepEqual(fs.readFileSync(path.join(f.profile.privateRoot, 'profile.json')), profileBytes);
  assert.equal(fs.existsSync(path.join(f.root, 'missing-artifacts')), false);
});

test('CLI refuses empty or duplicate comma extension tokens without writing details or task data', async t => {
  const f = fixture(t);
  f.note('old.md'); f.persist();
  const environment = { env: {}, openStore() { assert.fail('invalid count request opened the task store'); } };
  for (const filter of ['', ',', '.md,', ',.md', '.md,,.txt', '.md,.MD']) {
    const result = await runCLI(['source', 'list', 'src', '--project', f.root,
      '--count-before', BEFORE, '--count-extensions', filter], environment);
    assert.notEqual(result.exitCode, 0, filter);
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    assert.equal(JSON.parse(result.output).error.code, 'SOURCE_LIST_COUNT_EXTENSIONS_INVALID', filter);
  }
  const missing = await runCLI(['source', 'list', 'src', '--project', f.root,
    '--count-extensions', '.md'], environment);
  assert.notEqual(missing.exitCode, 0);
  assert.equal(JSON.parse(missing.output).error.code, 'SOURCE_LIST_COUNT_BEFORE_REQUIRED');
  assert.deepEqual(fs.readdirSync(f.profile.privateRoot), ['profile.json']);
});

async function deadline(promise, milliseconds = 20000) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Source age-count MCP operation timed out')), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}
async function mcpSession(f) {
  const [{ Client }, { StdioClientTransport }] = await Promise.all([
    import('@modelcontextprotocol/client'), import('@modelcontextprotocol/client/stdio'),
  ]);
  const bin = fileURLToPath(new URL('../bin/nomera-shift-mcp.mjs', import.meta.url));
  const childEnv = { TEMP: f.outer, TMP: f.outer, TMPDIR: f.outer };
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'PATH', 'Path']) {
    if (process.env[key] !== undefined) childEnv[key] = process.env[key];
  }
  const transport = new StdioClientTransport({
    command: process.execPath, args: [bin, '--project', f.root], cwd: f.outer, env: childEnv, stderr: 'pipe',
  });
  const incoming = [];
  let stderr = '';
  const observed = new Proxy(transport, {
    set(target, property, value) {
      if (property === 'onmessage') target.onmessage = (message, ...rest) => {
        incoming.push(structuredClone(message));
        return value?.(message, ...rest);
      };
      else Reflect.set(target, property, value, target);
      return true;
    },
    get(target, property) {
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const client = new Client({ name: 'source-age-count-fixture', version: '1.0.0' }, {
    capabilities: {}, versionNegotiation: { mode: { pin: '2026-07-28' } },
  });
  let closed = false;
  const close = async () => { if (!closed) { await deadline(client.close()); closed = true; } };
  f.cleanups.push(close);
  const connect = client.connect(observed);
  transport.stderr?.on('data', chunk => { stderr += chunk.toString(); });
  await deadline(connect);
  async function call(argumentsValue) {
    const start = incoming.length;
    const result = await deadline(client.callTool({ name: 'shift_source_list', arguments: argumentsValue }));
    const frame = incoming.slice(start).findLast(message => Array.isArray(message.result?.content));
    assert.ok(frame, 'No actual SDK tools/call result was observed');
    const raw = frame.result;
    assert.equal(raw.content.length, 1);
    assert.equal(raw.content[0].type, 'text');
    const neutral = { content: raw.content, ...(Object.hasOwn(raw, 'isError') ? { isError: raw.isError } : {}) };
    assert.ok(Buffer.byteLength(JSON.stringify(neutral) + '\n', 'utf8') <= 1792);
    assert.ok(Buffer.byteLength(JSON.stringify(raw) + '\n', 'utf8') <= 2048);
    assert.deepEqual(raw.content, result.content);
    return { raw, payload: JSON.parse(raw.content[0].text) };
  }
  return { client, call, close, incoming, stderr: () => stderr };
}

const maximalExtensions = () => ['.md', ...Array.from({ length: 15 }, (_, index) => '.' + 'x'.repeat(13) + String(index).padStart(2, '0'))];

test('MCP schemas and repaged count results preserve totals, full names and the original snapshot', { timeout: 60000 }, async t => {
  const f = fixture(t);
  const names = Array.from({ length: 12 }, (_, index) => String(index).padStart(2, '0') + '-' + 'Ｌ'.repeat(80) + '.md');
  names.forEach((name, index) => f.note(name, index % 2 ? CUTOFF + 1000 : CUTOFF - 1000));
  f.persist();
  const parameters = { path: 'src', limit: 100, countBefore: BEFORE, countExtensions: maximalExtensions() };
  const direct = listSourcePage(f.profile, parameters);
  const session = await mcpSession(f);
  const catalogue = await deadline(session.client.listTools());
  const descriptor = catalogue.tools.find(tool => tool.name === 'shift_source_list');
  assert.ok(descriptor);
  assert.equal(descriptor.inputSchema.properties.countBefore.type, 'string');
  assert.equal(descriptor.inputSchema.properties.countExtensions.type, 'array');
  assert.equal(descriptor.inputSchema.properties.countExtensions.minItems, 1);
  assert.equal(descriptor.inputSchema.properties.countExtensions.maxItems, 16);
  assert.equal(descriptor.inputSchema.additionalProperties, false);
  for (const [argumentsValue, code] of [
    [{ path: 'src', countBefore: '2026-02-29T12:00:00Z' }, 'SOURCE_LIST_COUNT_BEFORE_INVALID'],
    [{ path: 'src', countBefore: BEFORE, countExtensions: ['.md', '.MD'] }, 'SOURCE_LIST_COUNT_EXTENSIONS_INVALID'],
    [{ path: 'src', countExtensions: ['.md'] }, 'SOURCE_LIST_COUNT_BEFORE_REQUIRED'],
    [{ path: 'src', countBefore: BEFORE, countExtensions: [] }, 'MCP_INPUT_INVALID'],
    [{ path: 'src', countBefore: '2026-12-06T12:00:00' }, 'MCP_INPUT_INVALID'],
    [{ path: 'src', countBefore: BEFORE, countExtensions: '.md' }, 'MCP_INPUT_INVALID'],
  ]) {
    const failure = await session.call(argumentsValue);
    assert.equal(failure.raw.isError, true);
    assert.equal(failure.payload.error.code, code);
    assert.equal(JSON.stringify(failure.raw).includes(f.root), false);
  }
  let offset = 0, snapshot;
  const entries = [];
  let pageCount = 0;
  do {
    const response = await session.call({ ...parameters, offset, ...(snapshot ? { snapshot } : {}) });
    assert.equal(response.raw.isError ?? false, false);
    const page = response.payload;
    assert.deepEqual(page.fileStats, direct.fileStats);
    assert.equal(page.snapshot, direct.snapshot);
    assert.equal(page.totalEntries, names.length);
    assert.equal(page.offset, offset);
    if (!snapshot) {
      snapshot = page.snapshot;
      assert.ok(page.entries.length < direct.entries.length, 'fixture must exercise actual MCP wrapper repaging');
    }
    assert.ok(page.entries.length > 0);
    for (const entry of page.entries) assert.ok(names.includes(entry.name), 'a name cannot be shortened to fit');
    entries.push(...page.entries.map(entry => entry.name));
    if (page.nextOffset !== null) assert.equal(page.nextOffset, offset + page.entries.length);
    offset = page.nextOffset;
    assert.ok(++pageCount <= names.length);
  } while (offset !== null);
  assert.ok(pageCount > 1);
  assert.deepEqual(entries, sortUtf8(names));
  assert.equal(new Set(entries).size, names.length);
  const terminal = await session.call({ ...parameters, offset: names.length, snapshot });
  assert.deepEqual(terminal.payload.entries, []);
  assert.equal(terminal.payload.nextOffset, null);
  assert.deepEqual(terminal.payload.fileStats, direct.fileStats);
  assert.equal(session.stderr(), '');
  await session.close();
  assert.deepEqual(fs.readdirSync(f.profile.privateRoot), ['profile.json']);
});

test('MCP refuses an individually oversized escaped POSIX name instead of nonprogress pagination', {
  timeout: 60000, skip: process.platform === 'win32' ? 'Windows filenames cannot contain quotation marks' : false,
}, async t => {
  const f = fixture(t);
  const name = '"'.repeat(252) + '.md';
  try { f.note(name); }
  catch (error) {
    if (['ENAMETOOLONG', 'EINVAL', 'ENOTSUP'].includes(error.code)) return t.skip('filesystem refuses the 255-byte quote-name fixture: ' + error.code);
    throw error;
  }
  f.persist();
  const parameters = { path: 'src', countBefore: BEFORE, countExtensions: maximalExtensions() };
  const direct = listSourcePage(f.profile, parameters);
  assert.deepEqual(direct.entries, [{ name, type: 'file' }]);
  assertBounded(direct);
  const session = await mcpSession(f);
  const response = await session.call(parameters);
  assert.equal(response.raw.isError, true);
  assert.equal(response.payload.error.code, 'MCP_OUTPUT_TOO_LARGE');
  assert.equal(Object.hasOwn(response.payload, 'entries'), false);
  assert.equal(Object.hasOwn(response.payload, 'nextOffset'), false);
  assert.equal(session.stderr(), '');
  await session.close();
});
