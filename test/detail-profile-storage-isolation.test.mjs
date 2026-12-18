import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { runCLI } from '../src/cli.mjs';
import { loadProject } from '../src/profile-composition.mjs';
import { createReadOnlyServer } from '../src/mcp-server.mjs';
import { detailWriter } from '../src/format.mjs';

const TOOL = 'shift_details_show';
const SENTINEL = Buffer.from('Unrelated task-storage parent is a regular file.\n');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const normalize = file => {
  const absolute = path.resolve(file);
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
};
function files(root) {
  const rows = [];
  function visit(directory, prefix = '') {
    for (const item of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(directory, item.name), relative = prefix + item.name;
      if (item.isDirectory()) { rows.push([relative, 'directory']); visit(file, relative + '/'); }
      else rows.push([relative, 'file', sha(fs.readFileSync(file))]);
    }
  }
  visit(root); return rows;
}
function fixture(t, shape) {
  const parent = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-detail-storage-isolation-')));
  const root = path.join(parent, 'project'), privateRoot = path.join(root, '.nomera-shift');
  const dbParent = path.join(privateRoot, 'db'), profileFile = path.join(privateRoot, 'profile.json');
  const profile = { schemaVersion: 1, projectId: 'detail-storage-isolation',
    storage: { adapter: 'sqlite', file: 'db/tasks.sqlite' }, artifactRoots: ['.'], roles: [],
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: { allowWaitRelease: false } };
  const save = () => fs.writeFileSync(profileFile, JSON.stringify(profile) + '\n');
  fs.mkdirSync(dbParent, { recursive: true }); save();
  const value = { kind: 'immutable-detail-storage-fixture',
    text: 'Ø \ud83c\udf3f "quoted" \\ text '.repeat(150) };
  const publications = [];
  const detail = detailWriter({ root, privateRoot, projectId: profile.projectId },
    { onPublication: outcome => publications.push(outcome) })(value);
  const detailFile = path.join(privateRoot, 'details', detail.slice('details:'.length) + '.json');
  const original = fs.readFileSync(detailFile);
  assert.deepEqual(original, Buffer.from(JSON.stringify(value, null, 2) + '\n'));
  assert.equal(publications.length, 1);
  assert.ok(original.length > 2048, 'Both transports must exercise continuation.');
  fs.rmdirSync(dbParent);
  if (shape === 'file') fs.writeFileSync(dbParent, SENTINEL, { flag: 'wx' });
  const sessions = [];
  t.after(async () => {
    const errors = [];
    for (const { client, serving } of sessions.reverse()) {
      for (const close of [() => client.close(), () => serving.close()]) {
        try { await close(); } catch (error) { errors.push(error); }
      }
    }
    try { fs.rmSync(parent, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Owned detail-storage fixture cleanup failed.');
  });
  return { parent, root, privateRoot, dbParent, profileFile, profile, save, detail, original,
    publications, sessions, initialFiles: files(parent), taskStoreOpens: 0 };
}
function observeTaskPathOpenSync(f) {
  const originalOpen = fs.openSync, opened = [];
  const prefix = normalize(f.dbParent);
  fs.openSync = function(file, ...args) {
    if (typeof file === 'string') {
      const actual = normalize(file);
      if (actual === prefix || actual.startsWith(prefix + path.sep)) opened.push(actual);
    }
    return originalOpen.call(this, file, ...args);
  };
  return { restore() { fs.openSync = originalOpen; }, opened };
}
function unchanged(f, observed) {
  assert.equal(f.taskStoreOpens, 0, 'The CLI must not construct a task Store.');
  assert.deepEqual(observed.opened, [], 'No observed fs.openSync call may target the unrelated DB path.');
  assert.equal(f.publications.length, 1, 'Reading must not publish another detail.');
  assert.deepEqual(files(f.parent), f.initialFiles);
}
function page(reply, f, offset) {
  assert.notEqual(reply.isError, true, JSON.stringify(reply));
  const value = reply.value;
  assert.equal(value.ok, true, JSON.stringify(value));
  assert.equal(value.kind, 'detail-page');
  assert.equal(value.detail, f.detail);
  assert.equal(value.offset, offset);
  assert.equal(value.totalBytes, f.original.length);
  assert.equal(typeof value.chunk, 'string');
  const bytes = Buffer.from(value.chunk);
  assert.ok(bytes.length > 0, 'A nonterminal page must make byte progress.');
  assert.deepEqual(bytes, f.original.subarray(offset, offset + bytes.length));
  const next = offset + bytes.length;
  assert.equal(value.nextOffset, next === f.original.length ? null : next);
  return { bytes, next: value.nextOffset };
}
async function reconstruct(f, call) {
  const pieces = [];
  let offset = 0, pages = 0;
  do {
    const current = page(await call(f.detail, offset), f, offset);
    pieces.push(current.bytes); offset = current.next;
    assert.ok(++pages < 64, 'Finite fixture page count.');
  } while (offset !== null);
  assert.ok(pages > 1);
  assert.deepEqual(Buffer.concat(pieces), f.original);
  const expired = await call('details:' + randomUUID(), 0);
  assert.equal(expired.value.ok, false);
  assert.equal(expired.value.error.code, 'DETAIL_EXPIRED', JSON.stringify(expired.value));
}
async function cliCall(f, detail, offset) {
  const result = await runCLI(['details', 'show', detail, '--offset', String(offset), '--project', f.root], {
    cwd: f.root, env: {},
    openStore() { f.taskStoreOpens++; throw Error('UNEXPECTED_TASK_STORE_OPEN'); },
  });
  assert.ok(result.output.endsWith('\n'));
  assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
  const value = JSON.parse(result.output);
  assert.equal(result.exitCode, value.ok ? 0 : 1);
  return { value, isError: result.exitCode !== 0 };
}
async function connect(f, era) {
  const server = createReadOnlyServer({ projectPath: f.root, env: {} });
  const [wire, serverWire] = InMemoryTransport.createLinkedPair();
  const frames = [], send = serverWire.send.bind(serverWire);
  serverWire.send = (...args) => { frames.push(structuredClone(args[0])); return send(...args); };
  const client = new Client({ name: 'detail-storage-isolation-test', version: '1' }, {
    capabilities: {},
    ...(era === 'modern' ? { versionNegotiation: { mode: { pin: '2026-07-28' } } } : {}),
  });
  const serving = await serveStdio(() => server, { transport: serverWire });
  const session = { client, serving, frames }; f.sessions.push(session);
  await client.connect(wire);
  assert.equal(client.getProtocolEra(), era);
  return session;
}
async function mcpCall(session, detail, offset) {
  const before = session.frames.length;
  await session.client.callTool({ name: TOOL, arguments: { detail, offset } });
  const replies = session.frames.slice(before).filter(frame => frame.result?.content);
  assert.equal(replies.length, 1, 'Exactly one native SDK result per invocation.');
  const frame = replies[0];
  assert.ok(Buffer.byteLength(JSON.stringify(frame) + '\n', 'utf8') <= 2048);
  return { value: JSON.parse(frame.result.content[0].text), isError: frame.result.isError };
}

for (const shape of ['missing', 'file']) {
  test('CLI details preserves immutable pages with unrelated DB parent ' + shape, async t => {
    const f = fixture(t, shape), observed = observeTaskPathOpenSync(f);
    try { await reconstruct(f, (detail, offset) => cliCall(f, detail, offset)); }
    finally { observed.restore(); }
    unchanged(f, observed);
  });
  for (const era of ['legacy', 'modern']) {
    test(era + ' MCP details preserves immutable pages with unrelated DB parent ' + shape, async t => {
      const f = fixture(t, shape), observed = observeTaskPathOpenSync(f);
      try {
        const session = await connect(f, era);
        await reconstruct(f, (detail, offset) => mcpCall(session, detail, offset));
      } finally { observed.restore(); }
      unchanged(f, observed);
    });
  }
}
test('Task and role admission still reject both broken physical DB parents', t => {
  for (const shape of ['missing', 'file']) {
    const f = fixture(t, shape);
    for (const capability of ['task', 'roles']) {
      assert.throws(() => loadProject(f.root, { capability, resolveArtifactRoots: false }),
        error => error.code === (shape === 'missing' ? 'ENOENT' : 'PATH_NOT_DIRECTORY'));
    }
    assert.deepEqual(files(f.parent), f.initialFiles);
  }
});
test('Artifacts admission retains structural storage and source-only restrictions', t => {
  const f = fixture(t, 'missing');
  const cases = [
    [{ adapter: 'other', file: 'db/tasks.sqlite' }, 'STORAGE_ADAPTER_UNSUPPORTED'],
    [{ adapter: 'sqlite', file: '' }, 'STORAGE_PATH_INVALID'],
    [{ adapter: 'sqlite', file: path.join(f.root, 'outside.sqlite') }, 'STORAGE_PATH_INVALID'],
    [{ adapter: 'sqlite', file: '../outside.sqlite' }, 'STORAGE_PATH_INVALID'],
  ];
  for (const [storage, code] of cases) {
    f.profile.storage = storage; f.save();
    assert.throws(() => loadProject(f.root, { capability: 'artifacts', resolveArtifactRoots: false }),
      error => error.code === code);
  }
  fs.writeFileSync(f.profileFile, JSON.stringify({
    schemaVersion: 1, kind: 'source-only', projectId: 'detail-source-only',
  }) + '\n');
  assert.throws(() => loadProject(f.root, { capability: 'artifacts', resolveArtifactRoots: false }),
    error => error.code === 'SOURCE_ONLY_OPERATION_REFUSED');
  assert.equal(fs.existsSync(f.dbParent), false);
});
