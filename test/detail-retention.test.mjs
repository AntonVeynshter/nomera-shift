import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { detailWriter, readDetailPage } from '../src/format.mjs';
import { createGameMcpAdapter } from '../src/mcp-game-adapter.mjs';
import { createDeliveryMcpAdapter } from '../src/mcp-delivery-adapter.mjs';
import { cleanupDetails, DETAIL_LIFETIME_MS, MAX_DETAIL_BYTES, writeRetainedDetail, writeRetainedDetails } from '../src/detail-retention.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-detail-retention-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const privateRoot = path.join(root, '.nomera-shift'), directory = path.join(privateRoot, 'details');
  fs.mkdirSync(directory, { recursive: true });
  return { root, privateRoot, directory, projectId: 'retention-test' };
}
const METADATA_BUDGET = 64 * 1024;
const fileFor = (p, ref) => path.join(p.directory, ref.slice(8) + '.json');
function fileBytes(directory) {
  return fs.readdirSync(directory, { withFileTypes: true }).reduce((total, entry) =>
    total + (entry.isDirectory() ? fileBytes(path.join(directory, entry.name))
      : fs.lstatSync(path.join(directory, entry.name)).size), 0);
}
function sparse(file, bytes) {
  const descriptor = fs.openSync(file, 'wx');
  try { fs.ftruncateSync(descriptor, bytes); } finally { fs.closeSync(descriptor); }
}
// Directory timestamps move in filesystem clock ticks (about 1 ms on NTFS
// with a raised timer, 15.6 ms by default; a jiffy on Linux). A change made in
// the same tick as Shift's own last write leaves them unchanged, so an actor
// outside Shift is modelled as arriving at a later tick.
function laterDirectoryTick() {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
}
function oldPayload(p, bytes, ageMs) {
  const ref = 'details:' + randomUUID(), file = fileFor(p, ref);
  sparse(file, bytes);
  const time = new Date(Date.now() - ageMs);
  fs.utimesSync(file, time, time);
  return { ref, file };
}

test('one hour is creation-based; reads neither renew metadata nor require sidecars', t => {
  const p = fixture(t), ref = detailWriter(p)({ text: 'Unicode 😀' }), file = fileFor(p, ref);
  const before = fs.statSync(file), body = fs.readFileSync(file), names = fs.readdirSync(p.directory);
  const created = before.mtimeMs;
  const now = t.mock.method(Date, 'now', () => created + DETAIL_LIFETIME_MS - 1);
  assert.deepEqual(JSON.parse(readDetailPage(p, ref).chunk), { text: 'Unicode 😀' });
  assert.deepEqual(JSON.parse(readDetailPage(p, ref).chunk), { text: 'Unicode 😀' });
  assert.equal(fs.statSync(file).mtimeMs, created);
  now.mock.mockImplementation(() => created + DETAIL_LIFETIME_MS);
  assert.throws(() => readDetailPage(p, ref), { code: 'DETAIL_EXPIRED' });
  assert.deepEqual(fs.readdirSync(p.directory), names);
  assert.deepEqual(fs.readFileSync(file), body);
});

test('missing valid references expire, malformed references retain their input refusal', t => {
  const p = fixture(t);
  assert.throws(() => readDetailPage(p, 'details:' + randomUUID()), { code: 'DETAIL_EXPIRED' });
  assert.throws(() => readDetailPage(p, 'details:../evidence'), { code: 'DETAIL_REF_INVALID' });
  assert.deepEqual(fs.readdirSync(p.directory), []);
});

test('quota includes metadata and publisher reservation; evicts oldest young payload first', t => {
  const p = fixture(t);
  const first = oldPayload(p, 128 * 1024 * 1024, 2000);
  const second = oldPayload(p, 128 * 1024 * 1024 - 2048, 1000);
  fs.writeFileSync(path.join(p.directory, 'metadata.json'), '{}\n');
  const ref = detailWriter(p)({ text: 'x'.repeat(3000) });
  assert.equal(fs.existsSync(first.file), false);
  assert.equal(fs.existsSync(second.file), true);
  assert.throws(() => readDetailPage(p, first.ref), { code: 'DETAIL_EXPIRED' });
  assert.equal(readDetailPage(p, ref).offset, 0);
  assert.ok(fileBytes(p.privateRoot) <= MAX_DETAIL_BYTES);
  assert.equal(fs.readFileSync(path.join(p.directory, 'metadata.json'), 'utf8'), '{}\n');
  assert.equal(fs.existsSync(path.join(p.directory, '.retention.lock')), false);
});

test('quota failure preserves unrelated files and runs user serialization only once', t => {
  const p = fixture(t), sentinel = path.join(p.root, 'permanent-evidence.json');
  fs.writeFileSync(sentinel, 'durable evidence');
  const metadata = path.join(p.directory, 'unrelated-metadata.json');
  const corrupt = JSON.stringify({ file: sentinel, detailId: '../permanent-evidence', createdAt: 0 });
  fs.writeFileSync(metadata, corrupt);
  sparse(path.join(p.directory, 'unremovable.bin'), MAX_DETAIL_BYTES - corrupt.length - 128);
  let serialized = 0, published = 0;
  assert.throws(() => detailWriter(p, { onPublication() { published++; } })({
    toJSON() { serialized++; return { text: 'x'.repeat(16) }; },
  }), { code: 'DETAIL_QUOTA_EXCEEDED' });
  assert.equal(serialized, 1);
  assert.equal(published, 0);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'durable evidence');
  assert.equal(fs.readFileSync(metadata, 'utf8'), corrupt);
  assert.equal(fs.readdirSync(p.directory).length, 2);
});

test('shared cleanup uses bounded batches and ignores corrupt legacy redirect metadata', t => {
  const p = fixture(t), sentinel = path.join(p.root, 'permanent-evidence.json');
  fs.writeFileSync(sentinel, 'keep me');
  const references = Array.from({ length: 3 }, () => detailWriter(p)({ text: 'old' }));
  for (const ref of references) {
    const date = new Date(Date.now() - DETAIL_LIFETIME_MS - 1000);
    fs.utimesSync(fileFor(p, ref), date, date);
  }
  const current = detailWriter(p)({ text: 'current' });
  const index = path.join(p.privateRoot, 'details-index', 'sha256-v1');
  fs.mkdirSync(index, { recursive: true });
  fs.writeFileSync(path.join(index, 'detail-' + 'a'.repeat(64) + '.json'),
    JSON.stringify({ detailId: '../permanent-evidence', path: sentinel }));
  fs.writeFileSync(path.join(index, 'detail-' + 'b'.repeat(64) + '.json'), '{broken');
  const expiredAt = new Date(Date.now() - DETAIL_LIFETIME_MS - 1000);
  for (const name of fs.readdirSync(index)) fs.utimesSync(path.join(index, name), expiredAt, expiredAt);
  const first = cleanupDetails(p, { batchSize: 2 });
  assert.equal(first.removed, 2);
  assert.equal(first.hasMore, true);
  let removed = first.removed;
  for (;;) {
    const part = cleanupDetails(p, { batchSize: 2 });
    removed += part.removed;
    if (!part.hasMore) break;
  }
  assert.equal(removed, 5);
  for (const ref of references) assert.throws(() => readDetailPage(p, ref), { code: 'DETAIL_EXPIRED' });
  assert.deepEqual(JSON.parse(readDetailPage(p, current).chunk), { text: 'current' });
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep me');
  assert.deepEqual(fs.readdirSync(index), []);
});

test('an unavailable oldest file is skipped; the next available payload supplies quota space', t => {
  const p = fixture(t), first = oldPayload(p, 128 * 1024 * 1024, 2000);
  const second = oldPayload(p, 128 * 1024 * 1024 - 2048, 1000);
  const unlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', file => {
    if (file === first.file) throw Object.assign(new Error('A reader holds this file'), { code: 'EBUSY' });
    return unlink(file);
  });
  const ref = detailWriter(p)({ text: 'x'.repeat(3000) });
  assert.equal(fs.existsSync(first.file), true);
  assert.equal(fs.existsSync(second.file), false);
  assert.equal(readDetailPage(p, ref).offset, 0);
  assert.ok(fileBytes(p.privateRoot) <= MAX_DETAIL_BYTES);
  t.mock.restoreAll();
});

test('native writers, readers and shared cleanup coexist without over-quota publication', { timeout: 30000 }, async t => {
  const p = fixture(t);
  sparse(path.join(p.directory, 'retained-metadata.bin'), MAX_DETAIL_BYTES - METADATA_BUDGET - 8192);
  for (let i = 0; i < 3; i++) oldPayload(p, 500, DETAIL_LIFETIME_MS + 1000);
  const worker = fileURLToPath(new URL('./support/detail-retention-worker.mjs', import.meta.url));
  const children = ['writer-a', 'writer-b', 'reader', 'cleanup'].map(mode => {
    const child = spawn(process.execPath, [worker, mode, p.root], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    let stderr = '', result;
    child.stderr.on('data', chunk => { stderr += chunk; });
    const ready = new Promise((resolve, reject) => {
      child.on('message', message => { if (message.ready) resolve(); else result = message; });
      child.once('error', reject);
      child.once('exit', code => { if (code !== 0) reject(new Error(stderr || mode + ' failed')); });
    });
    const finished = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve(result) : reject(new Error(stderr || JSON.stringify(result))));
    });
    return { child, ready, finished };
  });
  t.after(() => { for (const { child } of children) if (child.exitCode === null) child.kill(); });
  await Promise.all(children.map(item => item.ready));
  for (const { child } of children) child.send('go');
  const results = await Promise.all(children.map(item => item.finished));
  assert.equal(results[0].published, 40);
  assert.equal(results[1].published, 40);
  assert.ok(results[2].read + results[2].expired > 0);
  assert.ok(fileBytes(p.privateRoot) <= MAX_DETAIL_BYTES);
  assert.equal(fs.existsSync(path.join(p.directory, '.retention.lock')), false);
  assert.equal(fs.statSync(path.join(p.directory, 'retained-metadata.bin')).size, MAX_DETAIL_BYTES - METADATA_BUDGET - 8192);
});

test('500 distinct ordinary responses remain independent and within the total detail quota', { timeout: 60000 }, t => {
  const p = fixture(t), writer = detailWriter(p), references = [];
  const started = performance.now();
  for (let i = 0; i < 500; i++) references.push(writer({ sequence: i, text: 'detail ' + i }));
  assert.equal(new Set(references).size, 500);
  for (let i = 0; i < 500; i++) assert.equal(JSON.parse(readDetailPage(p, references[i]).chunk).sequence, i);
  assert.equal(fs.readdirSync(p.directory).length, 500);
  assert.ok(fileBytes(p.privateRoot) <= MAX_DETAIL_BYTES);
  t.diagnostic(JSON.stringify({ responses: 500, elapsedMs: performance.now() - started, retainedBytes: fileBytes(p.privateRoot) }));
});

test('expired payload cleanup removes its associated newer index without following paths', t => {
  const p = fixture(t), ref = detailWriter(p)({ text: 'old' }), file = fileFor(p, ref);
  const old = new Date(Date.now() - DETAIL_LIFETIME_MS - 1000);
  fs.utimesSync(file, old, old);
  const index = path.join(p.privateRoot, 'details-index', 'sha256-v1');
  fs.mkdirSync(index, { recursive: true });
  const associated = path.join(index, 'detail-' + 'c'.repeat(64) + '.json');
  fs.writeFileSync(associated, JSON.stringify({ detailId: ref.slice(8), path: '../outside' }));
  const unrelated = path.join(index, 'detail-' + 'd'.repeat(64) + '.json');
  const bytes = JSON.stringify({ detailId: '../outside', path: file });
  fs.writeFileSync(unrelated, bytes);
  const result = cleanupDetails(p, { batchSize: 1 });
  assert.equal(result.removed, 2);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(associated), false);
  assert.equal(fs.readFileSync(unrelated, 'utf8'), bytes);
});

for (const kind of ['Game', 'Delivery']) test(
  kind + ' details exposes expiry only after caller and project admission', async t => {
    const p = fixture(t), actor = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'retention caller' };
    const serverInfo = { name: 'retention-test', version: '1' };
    let providerCalls = 0, readerCalls = 0;
    const shared = { actor, serverInfo, detailWriter,
      readDetailPage(...args) { readerCalls++; return readDetailPage(...args); } };
    const adapter = kind === 'Game' ? createGameMcpAdapter({ ...shared, isGameError: () => false,
      async runGameCommand() { providerCalls++; return { value: { ok: true, text: 'x'.repeat(5000) }, exitCode: 0 }; },
    }) : createDeliveryMcpAdapter({ ...shared, isDeliveryError: () => false,
      async runDeliveryCommand() { providerCalls++; return { code: 0, text: 'x'.repeat(1800), bindingId: 'a'.repeat(64) }; },
    });
    const result = kind === 'Game'
      ? await adapter.execute(p, { operation: 'status', input: {} }, 'publish')
      : await adapter.execute(p, 'source-check', { revision: '1'.repeat(40) }, 'publish');
    const ref = JSON.parse(result.content[0].text).detail;
    assert.match(ref, /^details:/);
    const old = new Date(Date.now() - DETAIL_LIFETIME_MS - 1000);
    fs.utimesSync(fileFor(p, ref), old, old);
    const denied = await adapter.details({ ...p, projectId: 'another-project' }, { detail: ref }, 'denied');
    assert.equal(JSON.parse(denied.content[0].text).error.code, 'MCP_' + kind.toUpperCase() + '_DETAILS_UNAVAILABLE');
    assert.equal(readerCalls, 0, 'Expiry must not bypass project/caller admission.');
    const expired = await adapter.details(p, { detail: ref }, 'expired');
    assert.equal(expired.isError, true);
    assert.equal(JSON.parse(expired.content[0].text).error.code, 'DETAIL_EXPIRED');
    assert.equal(JSON.parse(expired.content[0].text).error.message, 'The temporary detail has expired or was evicted.');
    assert.equal(readerCalls, 1);
    assert.equal(providerCalls, 1, 'Reading an expired response never replays its operation.');
  });

test('default publisher UUID is included in pre-publication accounting', t => {
  const p = fixture(t), value = { text: 'default identifier' };
  const id = '00000000-0000-0000-0000-000000000000';
  const payload = Buffer.byteLength(JSON.stringify(value, null, 2) + '\n');
  const temporary = path.join(p.directory, '.' + id + '.json.' + id + '.tmp');
  const overhead = Buffer.byteLength(JSON.stringify({ pid: process.pid, temporary, createdAt: new Date().toISOString() }) + '\n');
  sparse(path.join(p.directory, 'held.bin'), MAX_DETAIL_BYTES - METADATA_BUDGET - payload - overhead + 1);
  assert.throws(() => writeRetainedDetail(p, value), { code: 'DETAIL_QUOTA_EXCEEDED' });
  assert.equal(fs.readdirSync(p.directory).length, 1);
  assert.ok(fileBytes(p.privateRoot) <= MAX_DETAIL_BYTES);
});

test('legacy-only cleanup measures and removes expired metadata without a payload directory', t => {
  const p = fixture(t);
  fs.rmdirSync(p.directory);
  const index = path.join(p.privateRoot, 'details-index', 'sha256-v1');
  fs.mkdirSync(index, { recursive: true });
  const file = path.join(index, 'detail-' + 'e'.repeat(64) + '.json');
  fs.writeFileSync(file, JSON.stringify({ detailId: randomUUID() }));
  const old = new Date(Date.now() - DETAIL_LIFETIME_MS - 1000);
  fs.utimesSync(file, old, old);
  const result = cleanupDetails(p);
  assert.equal(result.removed, 1);
  assert.equal(result.hasMore, false);
  assert.equal(fs.existsSync(file), false);
  assert.equal(result.remainingBytes, fileBytes(p.privateRoot));
  assert.ok(result.remainingBytes <= METADATA_BUDGET);
});

test('busy expired payload remains visible as deferred cleanup work', t => {
  const p = fixture(t), ref = detailWriter(p)({ text: 'busy' }), file = fileFor(p, ref);
  const old = new Date(Date.now() - DETAIL_LIFETIME_MS - 1000);
  fs.utimesSync(file, old, old);
  const unlink = fs.unlinkSync;
  const hook = t.mock.method(fs, 'unlinkSync', target => {
    if (target === file) throw Object.assign(new Error('Busy'), { code: 'EBUSY' });
    return unlink(target);
  });
  const result = cleanupDetails(p, { batchSize: 1 });
  assert.equal(result.removed, 0);
  assert.equal(result.hasMore, true);
  assert.equal(fs.existsSync(file), true);
  hook.mock.restore();
  assert.equal(cleanupDetails(p).removed, 1);
});

test('a confirmed interrupted writer cannot strand the project detail mutex or cached inventory', t => {
  const p = fixture(t), previous = detailWriter(p)({ previous: true });
  const moduleUrl = new URL('../src/format.mjs', import.meta.url).href;
  const program = `
    import fs from 'node:fs';
    import path from 'node:path';
    const [url,root] = process.argv.slice(1);
    const {detailWriter} = await import(url);
    const rename = fs.renameSync;
    fs.renameSync = (from,to) => {
      const result = rename(from,to);
      if (path.dirname(to) === path.join(root,'.nomera-shift','details') && to.endsWith('.json')) process.exit(17);
      return result;
    };
    detailWriter({root,privateRoot:path.join(root,'.nomera-shift'),projectId:'retention-test'})({interrupted:true});
    process.exitCode = 99;
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', program, moduleUrl, p.root],
    { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 17, child.stderr);
  assert.equal(child.signal, null);
  const next = detailWriter(p)({ next: true });
  assert.deepEqual(JSON.parse(readDetailPage(p, previous).chunk), { previous: true });
  assert.deepEqual(JSON.parse(readDetailPage(p, next).chunk), { next: true });
  assert.equal(cleanupDetails(p).hasMore, false);
  assert.equal(fs.readdirSync(p.directory).filter(name => name.endsWith('.json')).length, 3);
  assert.ok(fileBytes(p.privateRoot) <= MAX_DETAIL_BYTES);
  const stale = new Date(Date.now() - DETAIL_LIFETIME_MS - 1000);
  for (const name of fs.readdirSync(p.directory)) fs.utimesSync(path.join(p.directory, name), stale, stale);
  cleanupDetails(p);
  assert.deepEqual(fs.readdirSync(p.directory), [], 'Interrupted publisher reservations expire with their payloads.');
});

test('cleanup still accounts for native metadata after the last payload directory is removed', t => {
  const p = fixture(t), ref = detailWriter(p)({ text: 'removed payload' });
  fs.unlinkSync(fileFor(p, ref));
  fs.rmdirSync(p.directory);
  const result = cleanupDetails(p);
  assert.equal(result.removed, 0);
  assert.equal(result.hasMore, false);
  assert.equal(result.remainingBytes, fileBytes(p.privateRoot));
  assert.ok(result.remainingBytes > 0);
  assert.equal(fs.existsSync(p.directory), false);
});

test('expired interrupted publication auxiliaries are removed without trusting their path fields', t => {
  const p = fixture(t), id = randomUUID(), sentinel = path.join(p.root, 'permanent.json');
  fs.writeFileSync(sentinel, 'permanent');
  const reservation = path.join(p.directory, id + '.json.lock');
  const temporary = path.join(p.directory, '.' + id + '.json.' + randomUUID() + '.tmp');
  fs.writeFileSync(reservation, JSON.stringify({ pid: -1, temporary: sentinel, createdAt: 'invalid' }));
  fs.writeFileSync(temporary, 'incomplete JSON');
  const old = new Date(Date.now() - DETAIL_LIFETIME_MS - 1000);
  fs.utimesSync(reservation, old, old); fs.utimesSync(temporary, old, old);
  const result = cleanupDetails(p);
  assert.equal(result.removed, 2);
  assert.equal(result.hasMore, false);
  assert.deepEqual(fs.readdirSync(p.directory), []);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'permanent');
});

test('late byte-observation failure preserves completed cleanup without inventing a count', t => {
  const p = fixture(t), old = oldPayload(p, 7, DETAIL_LIFETIME_MS + 1000);
  let expired = false;
  const close = DatabaseSync.prototype.close;
  t.mock.method(DatabaseSync.prototype, 'close', function(...args) {
    const result = close.apply(this, args); expired = true; return result;
  });
  const result = cleanupDetails(p, { operationContext: { remainingMs: () => expired ? 0 : 30000 } });
  assert.equal(result.removed, 1);
  assert.equal(result.hasMore, false);
  assert.equal(result.remainingBytes, null);
  assert.equal(fs.existsSync(old.file), false);
  assert.ok(result.cleanupErrors.some(error => error.phase === 'observe-detail-bytes'
    && error.code === 'RUN_DEADLINE_EXCEEDED'));
});

test('a stale bootstrap observation cannot discard another live publisher temporary', { timeout: 30000 }, async t => {
  const p = fixture(t), signals = path.join(p.root, 'signals');
  fs.mkdirSync(signals);
  sparse(path.join(p.directory, 'held.bin'), MAX_DETAIL_BYTES - METADATA_BUDGET - 4096);
  const worker = fileURLToPath(new URL('./support/detail-retention-bootstrap-worker.mjs', import.meta.url));
  const start = mode => {
    const child = spawn(process.execPath, [worker, mode, p.root, signals], {
      stdio: ['ignore', 'pipe', 'pipe'], timeout: 20000,
    });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const done = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (status, signal) => resolve({ status, signal, stdout, stderr }));
    });
    return { child, done };
  };
  const waitFor = async name => {
    const deadline = performance.now() + 10000;
    while (!fs.existsSync(path.join(signals, name))) {
      assert.ok(performance.now() < deadline, 'Missing barrier ' + name);
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  const observer = start('observer');
  let publisher, observerResult, publisherResult;
  try {
    await waitFor('observed');
    publisher = start('publisher');
    await waitFor('temporary-written');
    fs.writeFileSync(path.join(signals, 'continue-observer'), '');
    observerResult = await observer.done;
  } finally {
    fs.writeFileSync(path.join(signals, 'continue-observer'), '');
    fs.writeFileSync(path.join(signals, 'continue-publisher'), '');
    const results = await Promise.all([observer.done, ...(publisher ? [publisher.done] : [])]);
    observerResult ??= results[0];
    publisherResult = results[1];
  }
  assert.equal(observerResult.status, 0, observerResult.stderr);
  assert.equal(observerResult.signal, null);
  assert.equal(JSON.parse(observerResult.stdout).code, 'DETAIL_QUOTA_EXCEEDED');
  assert.ok(publisherResult, 'The competing publisher reached its actual temporary write.');
  assert.equal(publisherResult.status, 0, publisherResult.stderr);
  assert.equal(publisherResult.signal, null);
  const published = JSON.parse(publisherResult.stdout);
  assert.equal(published.ok, true, publisherResult.stdout);
  let content = '', offset = 0;
  for (;;) {
    const page = readDetailPage(p, published.ref, { offset });
    content += page.chunk;
    if (page.nextOffset === null) break;
    offset = page.nextOffset;
  }
  assert.equal(JSON.parse(content).text.length, 2000);
  assert.ok(fileBytes(p.privateRoot) <= MAX_DETAIL_BYTES);
});

// A large backlog of expired payloads
// and legacy index files made individual reads exhaust
// its 30 s budget while evicting one or two files. Eviction must stay linear.
test('a large expired backlog with legacy index is evicted inside one ordinary operation budget', t => {
  const p = fixture(t), payloads = 4000, bytes = 128 * 1024;
  const index = path.join(p.privateRoot, 'details-index', 'sha256-v1');
  fs.mkdirSync(index, { recursive: true });
  const age = DETAIL_LIFETIME_MS + 60_000, files = [];
  for (let n = 0; n < payloads; n++) {
    const { ref, file } = oldPayload(p, bytes, age + n);
    const indexFile = path.join(index, 'detail-' + n.toString(16).padStart(64, '0') + '.json');
    fs.writeFileSync(indexFile, JSON.stringify({ detailId: ref.slice(8) }));
    const time = new Date(Date.now() - age - n);
    fs.utimesSync(indexFile, time, time);
    files.push({ file, indexFile });
  }
  assert.ok(payloads * bytes > MAX_DETAIL_BYTES);
  const started = performance.now();
  const written = writeRetainedDetail(p, { text: 'after backlog' }, { id: randomUUID() });
  const elapsedMs = performance.now() - started;
  t.diagnostic(JSON.stringify({ payloads, logicalBytes: payloads * bytes, elapsedMs: Math.round(elapsedMs) }));
  assert.ok(fs.existsSync(written.file));
  assert.ok(fileBytes(p.directory) <= MAX_DETAIL_BYTES);
  // One-way pairing (M13): an evicted payload never leaves its legacy index
  // behind. Expired index files leave first, without a content read.
  for (const { file, indexFile } of files) if (!fs.existsSync(file)) assert.equal(fs.existsSync(indexFile), false);
  let calls = 0, result;
  do { result = cleanupDetails(p, { batchSize: 1024 }); calls++; }
  while (result.hasMore && result.removed > 0 && calls < 10);
  assert.equal(result.hasMore, false, 'Bounded cleanup must converge on the remaining expired backlog.');
  assert.ok(calls <= 5);
  for (const { file, indexFile } of files) {
    assert.equal(fs.existsSync(file), false);
    assert.equal(fs.existsSync(indexFile), false);
  }
  assert.ok(fs.existsSync(written.file), 'A fresh detail survives cleanup.');
});

function smallExpired(p, count, ageMs = DETAIL_LIFETIME_MS + 60_000) {
  const time = new Date(Date.now() - ageMs), body = Buffer.alloc(512, 120), files = [];
  for (let n = 0; n < count; n++) {
    const file = path.join(p.directory, randomUUID() + '.json');
    fs.writeFileSync(file, body);
    fs.utimesSync(file, time, time);
    files.push(file);
  }
  return files;
}

// Every CLI command is a new process, so an
// in-process inventory cache never helped. The ledger lives in the lock database.
test('an ordinary write in a new process uses the durable ledger and lists no directory', { timeout: 60000 }, t => {
  const p = fixture(t);
  smallExpired(p, 2000, 60_000);
  detailWriter(p)({ first: true });
  const moduleUrl = new URL('../src/format.mjs', import.meta.url).href;
  const program = `
    import fs from 'node:fs';
    import path from 'node:path';
    const [url, root] = process.argv.slice(1);
    const counts = { readdir: 0, opendir: 0 };
    const readdir = fs.readdirSync, opendir = fs.opendirSync;
    fs.readdirSync = (...args) => { counts.readdir++; return readdir(...args); };
    fs.opendirSync = (...args) => { counts.opendir++; return opendir(...args); };
    const { detailWriter } = await import(url);
    const ref = detailWriter({ root, privateRoot: path.join(root, '.nomera-shift'), projectId: 'retention-test' })({ second: true });
    console.log(JSON.stringify({ ref, ...counts }));
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', program, moduleUrl, p.root],
    { encoding: 'utf8', timeout: 30000 });
  assert.equal(child.status, 0, child.stderr);
  const result = JSON.parse(child.stdout.trim().split('\n').at(-1));
  assert.equal(result.readdir, 0, 'An ordinary publication must not inventory the detail directory.');
  assert.equal(result.opendir, 0);
  assert.deepEqual(JSON.parse(readDetailPage(p, result.ref).chunk), { second: true });
  assert.ok(fileBytes(p.privateRoot) <= MAX_DETAIL_BYTES);
});

// A young interrupted publication must not
// force every later process to inventory the unchanged detail directory.
for (const kind of ['reservation', 'temporary']) test(
  'a young orphan ' + kind + ' retains the ledger across fresh writer processes', { timeout: 60000 }, t => {
    const p = fixture(t), retained = smallExpired(p, 16, 60_000), id = randomUUID();
    const auxiliary = kind === 'reservation' ? path.join(p.directory, id + '.json.lock')
      : path.join(p.directory, '.' + id + '.json.' + randomUUID() + '.tmp');
    const auxiliaryBody = 'interrupted ' + kind + '\n';
    fs.writeFileSync(auxiliary, auxiliaryBody);
    const young = new Date(Date.now() - 60_000);
    fs.utimesSync(auxiliary, young, young);
    const first = detailWriter(p)({ first: true, kind });
    const moduleUrl = new URL('../src/format.mjs', import.meta.url).href;
    const program = `
      import fs from 'node:fs';
      import path from 'node:path';
      const [url, root, sequence] = process.argv.slice(1);
      const counts = { readdir: 0, opendir: 0 };
      const readdir = fs.readdirSync, opendir = fs.opendirSync;
      fs.readdirSync = (...args) => { counts.readdir++; return readdir(...args); };
      fs.opendirSync = (...args) => { counts.opendir++; return opendir(...args); };
      const { detailWriter } = await import(url);
      const ref = detailWriter({ root, privateRoot: path.join(root, '.nomera-shift'), projectId: 'retention-test' })
        ({ sequence: Number(sequence) });
      console.log(JSON.stringify({ ref, ...counts }));
    `;
    // Both later writes run, even when the first count exposes the regression.
    const children = [2, 3].map(sequence => spawnSync(process.execPath,
      ['--input-type=module', '--eval', program, moduleUrl, p.root, String(sequence)],
      { encoding: 'utf8', timeout: 30000 }));
    const results = children.map(child => {
      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr);
      assert.equal(child.signal, null);
      return JSON.parse(child.stdout.trim().split('\n').at(-1));
    });
    t.diagnostic(JSON.stringify({ kind, writes: results.map(({ readdir, opendir }, n) =>
      ({ sequence: n + 2, readdir, opendir })) }));
    assert.equal(fs.readFileSync(auxiliary, 'utf8'), auxiliaryBody);
    assert.equal(fs.existsSync(path.join(p.directory, id + '.json')), false, 'The auxiliary has no payload.');
    for (const file of retained) assert.deepEqual(fs.readFileSync(file), Buffer.alloc(512, 120));
    assert.deepEqual(JSON.parse(readDetailPage(p, first).chunk), { first: true, kind });
    for (let n = 0; n < results.length; n++)
      assert.deepEqual(JSON.parse(readDetailPage(p, results[n].ref).chunk), { sequence: n + 2 });
    assert.ok(fileBytes(p.privateRoot) <= MAX_DETAIL_BYTES);
    for (let n = 0; n < results.length; n++) {
      assert.equal(results[n].readdir, 0, 'Write ' + (n + 2) + ' must reuse the inventory with a young orphan.');
      assert.equal(results[n].opendir, 0);
    }
  });

test('a file added outside Shift invalidates the ledger; the next write evicts oldest first', t => {
  const p = fixture(t);
  const oldest = oldPayload(p, 64 * 1024, 5000);
  const ref = detailWriter(p)({ text: 'ledger recorded' });
  // Not written by Shift: no ledger record follows it. Payload-directory
  // bytes only; the lock database is reserved inside the metadata budget.
  laterDirectoryTick();
  sparse(path.join(p.directory, 'foreign.bin'), MAX_DETAIL_BYTES - fileBytes(p.directory) - METADATA_BUDGET - 64);
  const next = detailWriter(p)({ text: 'x'.repeat(2000) });
  assert.equal(fs.existsSync(oldest.file), false, 'The stale ledger was trusted.');
  assert.equal(fs.existsSync(fileFor(p, ref)), true, 'Only the oldest entry was needed.');
  assert.ok(fileBytes(p.privateRoot) <= MAX_DETAIL_BYTES);
  assert.equal(readDetailPage(p, next).offset, 0);
});

test('a ledger whose epoch was superseded by a non-recording client is not trusted', t => {
  const p = fixture(t);
  detailWriter(p)({ text: 'ledger recorded' });
  const database = new DatabaseSync(path.join(p.privateRoot, 'details-retention.sqlite'));
  try {
    const row = database.prepare('SELECT ledger FROM retention_state WHERE id = 1').get();
    assert.equal(JSON.parse(row.ledger).v, 1);
    // An older Shift advances the epoch before its mutation and never records.
    database.prepare('UPDATE retention_state SET epoch = ? WHERE id = 1').run(randomUUID());
  } finally { database.close(); }
  const readdir = fs.readdirSync;
  let listed = 0;
  t.mock.method(fs, 'readdirSync', (...args) => {
    if (path.resolve(String(args[0])) === path.resolve(p.directory)) listed++;
    return readdir(...args);
  });
  const ref = detailWriter(p)({ text: 'after superseded epoch' });
  assert.equal(listed, 1, 'The directory signature alone must not make a superseded ledger trusted.');
  listed = 0;
  detailWriter(p)({ text: 'ledger recorded again' });
  assert.equal(listed, 0);
  t.mock.restoreAll();
  assert.equal(readDetailPage(p, ref).offset, 0);
});

// Cleanup rescanned and sorted everything per
// 128-entry batch. With a trusted ledger it streams until one batch is found.
test('ledger-backed cleanup streams one batch without listing or sorting the directory', { timeout: 60000 }, t => {
  const p = fixture(t);
  const expired = smallExpired(p, 1000);
  const current = detailWriter(p)({ current: true });
  const readdir = fs.readdirSync, opendir = fs.opendirSync;
  let listed = 0, directoryReads = 0;
  t.mock.method(fs, 'readdirSync', (...args) => {
    if (path.resolve(String(args[0])) === path.resolve(p.directory)) listed++;
    return readdir(...args);
  });
  t.mock.method(fs, 'opendirSync', (...args) => {
    const handle = opendir(...args);
    if (path.resolve(String(args[0])) === path.resolve(p.directory)) {
      const read = handle.readSync;
      t.mock.method(handle, 'readSync', function(...readArgs) {
        directoryReads++;
        return read.apply(this, readArgs);
      });
    }
    return handle;
  });
  const first = cleanupDetails(p, { batchSize: 128 });
  assert.equal(listed, 0, 'Cleanup with a trusted ledger must not list the whole directory.');
  assert.ok(directoryReads <= 129,
    'The first batch must stop after its expired entries and at most one fresh entry; read ' + directoryReads + '.');
  assert.equal(first.removed, 128);
  assert.equal(first.hasMore, true);
  assert.equal(first.remainingBytes, fileBytes(p.privateRoot));
  let removed = first.removed, calls = 1, part;
  do { part = cleanupDetails(p, { batchSize: 128 }); removed += part.removed; calls++; }
  while (part.hasMore && part.removed > 0 && calls < 20);
  assert.equal(part.hasMore, false);
  assert.equal(removed, expired.length);
  assert.equal(part.remainingBytes, fileBytes(p.privateRoot));
  assert.deepEqual(JSON.parse(readDetailPage(p, current).chunk), { current: true });
  t.mock.restoreAll();
});

// An associated
// index to leave with its payload. On every cleanup step, on the trusted
// ledger path and on the full path, a removed payload has no index left.
for (const order of ['ledger-after-legacy', 'legacy-after-ledger']) test(
  'expired payload never outlives-its-index rule holds at every cleanup step (' + order + ')', t => {
    const p = fixture(t);
    const index = path.join(p.privateRoot, 'details-index', 'sha256-v1');
    const pairs = [];
    const make = () => {
      fs.mkdirSync(index, { recursive: true });
      for (let n = 0; n < 5; n++) {
        const id = randomUUID(), payload = path.join(p.directory, id + '.json');
        const indexFile = path.join(index, 'detail-' + (order.length + n).toString(16).padStart(64, '0') + '.json');
        fs.writeFileSync(payload, JSON.stringify({ expired: n }));
        fs.writeFileSync(indexFile, JSON.stringify({ detailId: id }));
        const payloadTime = new Date(Date.now() - 2 * DETAIL_LIFETIME_MS - n);
        const indexTime = new Date(Date.now() - DETAIL_LIFETIME_MS - 30 * 60_000 - n);
        fs.utimesSync(payload, payloadTime, payloadTime);
        fs.utimesSync(indexFile, indexTime, indexTime);
        pairs.push({ payload, indexFile });
      }
    };
    let fresh;
    if (order === 'ledger-after-legacy') { make(); fresh = detailWriter(p)({ fresh: true }); }
    else { fresh = detailWriter(p)({ fresh: true }); make(); }
    let calls = 0, result;
    do {
      result = cleanupDetails(p, { batchSize: 1 });
      calls++;
      for (const { payload, indexFile } of pairs)
        if (!fs.existsSync(payload)) assert.equal(fs.existsSync(indexFile), false, 'A payload left its index behind.');
    } while (result.hasMore && calls < 50);
    assert.equal(result.hasMore, false);
    for (const { payload, indexFile } of pairs) {
      assert.equal(fs.existsSync(payload), false);
      assert.equal(fs.existsSync(indexFile), false);
    }
    assert.deepEqual(JSON.parse(readDetailPage(p, fresh).chunk), { fresh: true });
  });

test('a busy expired index keeps every expired payload until it can leave', t => {
  const p = fixture(t);
  const index = path.join(p.privateRoot, 'details-index', 'sha256-v1');
  fs.mkdirSync(index, { recursive: true });
  const expired = oldPayload(p, 64, DETAIL_LIFETIME_MS + 60_000);
  const indexFile = path.join(index, 'detail-' + 'f'.repeat(64) + '.json');
  fs.writeFileSync(indexFile, JSON.stringify({ detailId: expired.ref.slice(8) }));
  const time = new Date(Date.now() - DETAIL_LIFETIME_MS - 30_000);
  fs.utimesSync(indexFile, time, time);
  detailWriter(p)({ fresh: true });
  const unlink = fs.unlinkSync;
  const hook = t.mock.method(fs, 'unlinkSync', target => {
    if (target === indexFile) throw Object.assign(new Error('Busy'), { code: 'EBUSY' });
    return unlink(target);
  });
  for (let n = 0; n < 3; n++) {
    const result = cleanupDetails(p, { batchSize: 8 });
    assert.equal(result.hasMore, true);
    assert.equal(fs.existsSync(expired.file), true, 'The payload must wait for its busy index.');
  }
  hook.mock.restore();
  let result;
  do { result = cleanupDetails(p, { batchSize: 8 }); } while (result.hasMore && result.removed > 0);
  assert.equal(fs.existsSync(indexFile), false);
  assert.equal(fs.existsSync(expired.file), false);
});

test('an index crossing TTL during payload removal is still removed with that payload', t => {
  const p = fixture(t), start = Date.now();
  const expired = oldPayload(p, 64, 2 * DETAIL_LIFETIME_MS);
  const index = path.join(p.privateRoot, 'details-index', 'sha256-v1');
  fs.mkdirSync(index, { recursive: true });
  const indexFile = path.join(index, 'detail-' + 'e'.repeat(64) + '.json');
  fs.writeFileSync(indexFile, JSON.stringify({ detailId: expired.ref.slice(8) }));
  const indexTime = new Date(start - DETAIL_LIFETIME_MS + 500);
  fs.utimesSync(indexFile, indexTime, indexTime);
  let clock = start, unlinkHook;
  const nowHook = t.mock.method(Date, 'now', () => clock), unlink = fs.unlinkSync;
  try {
    const current = detailWriter(p)({ current: true });
    unlinkHook = t.mock.method(fs, 'unlinkSync', (target, ...args) => {
      const result = unlink(target, ...args);
      if (path.resolve(String(target)) === expired.file) clock = start + 1000;
      return result;
    });
    const result = cleanupDetails(p, { batchSize: 1 });
    assert.equal(clock, start + 1000, 'The clock moves only after the actual payload unlink.');
    assert.equal(fs.existsSync(expired.file), false);
    assert.equal(fs.existsSync(indexFile), false, 'Crossing TTL must not lose the associated index.');
    assert.equal(result.removed, 2);
    assert.equal(result.hasMore, false);
    assert.equal(result.remainingBytes, fileBytes(p.privateRoot));
    assert.deepEqual(JSON.parse(readDetailPage(p, current).chunk), { current: true });
  } finally {
    unlinkHook?.mock.restore();
    nowHook.mock.restore();
  }
});

test('full cleanup bounds retries of a busy expired index across a payload batch', t => {
  const p = fixture(t), expired = smallExpired(p, 128);
  const current = detailWriter(p)({ current: true });
  // Adding the indexes after publication invalidates its recorded signature.
  const index = path.join(p.privateRoot, 'details-index', 'sha256-v1');
  fs.mkdirSync(index, { recursive: true });
  const indexes = ['a', 'b'].map((digit, n) => {
    const file = path.join(index, 'detail-' + digit.repeat(64) + '.json');
    fs.writeFileSync(file, JSON.stringify({ detailId: path.basename(expired[n], '.json') }));
    const time = new Date(Date.now() - 2 * DETAIL_LIFETIME_MS);
    fs.utimesSync(file, time, time);
    return file;
  });
  const [busy, available] = indexes, unlink = fs.unlinkSync;
  let attempts = 0;
  const hook = t.mock.method(fs, 'unlinkSync', (target, ...args) => {
    if (path.resolve(String(target)) === busy) {
      attempts++;
      throw Object.assign(new Error('Busy expired index'), { code: 'EBUSY' });
    }
    return unlink(target, ...args);
  });
  try {
    const result = cleanupDetails(p, { batchSize: 128 });
    assert.ok(attempts > 0 && attempts <= 2,
      'One busy index must not be retried for every payload; attempts: ' + attempts + '.');
    for (const file of expired) assert.equal(fs.existsSync(file), true, 'Payloads wait for the busy index.');
    assert.equal(fs.existsSync(busy), true);
    assert.equal(fs.existsSync(available), false);
    assert.equal(result.removed, 1, 'A successfully removed index still counts when another index is busy.');
    assert.equal(result.hasMore, true);
    assert.equal(result.remainingBytes, fileBytes(p.privateRoot));
    assert.deepEqual(JSON.parse(readDetailPage(p, current).chunk), { current: true });
  } finally { hook.mock.restore(); }
});

test('a young temporary follows its expired payload after a successful publication', t => {
  const p = fixture(t), expired = oldPayload(p, 64, DETAIL_LIFETIME_MS + 60_000);
  const temporary = path.join(p.directory, '.' + expired.ref.slice(8) + '.json.' + randomUUID() + '.tmp');
  fs.writeFileSync(temporary, 'incomplete publication');
  // Publication after the temporary used to record a trusted ledger containing it.
  const current = detailWriter(p)({ current: true });
  assert.equal(fs.existsSync(temporary), true);
  const result = cleanupDetails(p, { batchSize: 1 });
  assert.equal(fs.existsSync(expired.file), false);
  assert.equal(fs.existsSync(temporary), false, 'A young temporary must not outlive its expired payload.');
  assert.equal(result.removed, 2);
  assert.equal(result.hasMore, false);
  assert.equal(result.remainingBytes, fileBytes(p.privateRoot));
  assert.deepEqual(JSON.parse(readDetailPage(p, current).chunk), { current: true });
});

for (const kind of ['reservation', 'temporary']) test(
  'removing the final ' + kind + ' restores bounded ledger cleanup', t => {
    const p = fixture(t), paired = oldPayload(p, 64, 2 * DETAIL_LIFETIME_MS);
    const pending = smallExpired(p, 8), id = paired.ref.slice(8);
    const companions = kind === 'reservation' ? [paired.file + '.lock']
      : Array.from({ length: 2 }, () => path.join(p.directory, '.' + id + '.json.' + randomUUID() + '.tmp'));
    for (const companion of companions) fs.writeFileSync(companion, 'young paired ' + kind);
    const current = detailWriter(p)({ current: true });
    const first = cleanupDetails(p, { batchSize: 1 });
    assert.equal(fs.existsSync(paired.file), false);
    for (const companion of companions)
      assert.equal(fs.existsSync(companion), false, 'Every young companion leaves with its expired payload.');
    for (const file of pending) assert.equal(fs.existsSync(file), true);
    assert.equal(first.removed, 1 + companions.length);
    assert.equal(first.hasMore, true);
    assert.equal(first.remainingBytes, fileBytes(p.privateRoot));

    const readdir = fs.readdirSync, opendir = fs.opendirSync;
    let listed = 0, directoryReads = 0, second;
    t.mock.method(fs, 'readdirSync', (...args) => {
      if (path.resolve(String(args[0])) === path.resolve(p.directory)) listed++;
      return readdir(...args);
    });
    t.mock.method(fs, 'opendirSync', (...args) => {
      const handle = opendir(...args);
      if (path.resolve(String(args[0])) === path.resolve(p.directory)) {
        const read = handle.readSync;
        t.mock.method(handle, 'readSync', function(...readArgs) {
          directoryReads++;
          return read.apply(this, readArgs);
        });
      }
      return handle;
    });
    try { second = cleanupDetails(p, { batchSize: 2 }); }
    finally { t.mock.restoreAll(); }
    assert.equal(second.removed, 2);
    assert.equal(second.hasMore, true);
    assert.equal(second.remainingBytes, fileBytes(p.privateRoot));
    assert.equal(pending.filter(file => fs.existsSync(file)).length, 6);
    assert.deepEqual(JSON.parse(readDetailPage(p, current).chunk), { current: true });
    assert.ok(fileBytes(p.privateRoot) <= MAX_DETAIL_BYTES);
    t.diagnostic(JSON.stringify({ kind, listed, directoryReads }));
    assert.equal(listed, 0, 'Removing the final auxiliary must immediately restore the durable ledger.');
    assert.ok(directoryReads > 0 && directoryReads <= 3,
      'The next batch reads two expired entries and at most one fresh entry; read ' + directoryReads + '.');
  });

for (const kind of ['reservation', 'temporary', 'legacy index']) test(
  'a busy young ' + kind + ' keeps its payload until removal can complete', t => {
    const p = fixture(t), expired = oldPayload(p, 64, DETAIL_LIFETIME_MS + 60_000);
    const id = expired.ref.slice(8);
    let companion;
    if (kind === 'legacy index') {
      const index = path.join(p.privateRoot, 'details-index', 'sha256-v1');
      fs.mkdirSync(index, { recursive: true });
      companion = path.join(index, 'detail-' + 'd'.repeat(64) + '.json');
      fs.writeFileSync(companion, JSON.stringify({ detailId: id }));
    } else {
      companion = kind === 'reservation' ? expired.file + '.lock'
        : path.join(p.directory, '.' + id + '.json.' + randomUUID() + '.tmp');
      fs.writeFileSync(companion, 'young publication auxiliary');
    }
    const current = detailWriter(p)({ current: true }), unlink = fs.unlinkSync;
    let attempts = 0;
    const hook = t.mock.method(fs, 'unlinkSync', (target, ...args) => {
      if (path.resolve(String(target)) === companion) {
        attempts++;
        throw Object.assign(new Error('Busy associated ' + kind), { code: 'EBUSY' });
      }
      return unlink(target, ...args);
    });
    try {
      const blocked = cleanupDetails(p, { batchSize: 1 });
      assert.equal(fs.existsSync(expired.file), true, 'A payload must wait for its busy associated metadata.');
      assert.equal(fs.existsSync(companion), true);
      assert.ok(attempts > 0, 'Cleanup must attempt the associated metadata.');
      assert.equal(blocked.removed, 0);
      assert.equal(blocked.hasMore, true);
      assert.equal(blocked.remainingBytes, fileBytes(p.privateRoot));
    } finally { hook.mock.restore(); }
    const result = cleanupDetails(p, { batchSize: 1 });
    assert.equal(fs.existsSync(expired.file), false);
    assert.equal(fs.existsSync(companion), false);
    assert.equal(result.removed, 2);
    assert.equal(result.hasMore, false);
    assert.equal(result.remainingBytes, fileBytes(p.privateRoot));
    assert.deepEqual(JSON.parse(readDetailPage(p, current).chunk), { current: true });
  });

for (const level of ['details', 'details-index', 'details-index/sha256-v1']) {
  test('RV-5 in-place growth cannot bypass admission in ' + level, t => {
    const p = fixture(t), dir = path.join(p.privateRoot, level), held = path.join(dir, 'held.bin');
    fs.mkdirSync(dir, { recursive: true });
    sparse(held, 1);
    const write = detailWriter(p), prior = write({ prior: true });
    laterDirectoryTick();
    const grown = MAX_DETAIL_BYTES - METADATA_BUDGET - 4096;
    fs.truncateSync(held, grown);
    assert.throws(() => write({ text: 'x'.repeat(70000) }), { code: 'DETAIL_QUOTA_EXCEEDED' });
    assert.equal(fs.statSync(held).size, grown);
    assert.ok(fileBytes(p.privateRoot) <= MAX_DETAIL_BYTES);
    assert.deepEqual(JSON.parse(readDetailPage(p, prior).chunk), { prior: true });
    fs.truncateSync(held, 7);
    assert.ok(readDetailPage(p, write({ text: 'x'.repeat(70000) })).ok);
  });

  test('RV-5 cleanup counts growth and shrinkage without a rename in ' + level, t => {
    const p = fixture(t), dir = path.join(p.privateRoot, level), held = path.join(dir, 'held.bin');
    fs.mkdirSync(dir, { recursive: true });
    sparse(held, 1);
    const prior = detailWriter(p)({ prior: true });
    for (const size of [2048, 37, 0]) {
      fs.truncateSync(held, size);
      const result = cleanupDetails(p);
      assert.equal(result.removed, 0);
      assert.equal(result.remainingBytes, fileBytes(p.privateRoot));
      assert.equal(fs.statSync(held).size, size);
    }
    assert.ok(readDetailPage(p, prior).ok);
  });
}

function interruptedPair(t, p, stop, interrupt) {
  const rename = fs.renameSync;
  let spent = false, moves = 0;
  const operationContext = { remainingMs: () => spent ? 0 : 30000 };
  const hook = t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (path.dirname(to) === p.directory && ++moves === stop) {
      spent = true;
      interrupt?.(to, rename);
    }
  });
  const pair = () => [1, 2].map(n => ({ id: randomUUID(), value: { n, text: 'x'.repeat(4000) } }));
  let failure;
  try { writeRetainedDetails(p, pair(), { operationContext }); }
  catch (error) { failure = error; }
  finally { hook.mock.restore(); }
  assert.equal(moves, stop);
  assert.ok(failure);
  return { failure, retry: () => writeRetainedDetails(p, pair()) };
}

for (const stop of [1, 2]) test('RV-6 deadline after rename ' + stop + ' leaves room for retry and the prior result', t => {
  const p = fixture(t);
  sparse(path.join(p.directory, 'held.bin'), MAX_DETAIL_BYTES - METADATA_BUDGET - 13000);
  const prior = detailWriter(p)({ prior: 'p'.repeat(3500) }), before = fs.readdirSync(p.directory).sort();
  const { failure, retry } = interruptedPair(t, p, stop);
  assert.equal(failure.code, 'RUN_DEADLINE_EXCEEDED');
  assert.deepEqual(fs.readdirSync(p.directory).sort(), before);
  const fresh = retry();
  assert.equal(fresh.length, 2);
  for (const item of fresh) assert.ok(readDetailPage(p, 'details:' + item.id).ok);
  assert.ok(readDetailPage(p, prior).ok);
  assert.equal(fs.readdirSync(p.directory).length, before.length + 2);
  assert.ok(fileBytes(p.privateRoot) <= MAX_DETAIL_BYTES);
});

for (const replace of ['file', 'directory']) test('RV-6 expired rollback refuses a replaced ' + replace, t => {
  const p = fixture(t);
  let target;
  const { failure } = interruptedPair(t, p, 2, (file, rename) => {
    target = file;
    if (replace === 'file') {
      rename(file, path.join(p.root, 'original'));
      fs.writeFileSync(file, 'other');
    } else {
      const moved = p.directory + '-old';
      rename(p.directory, moved);
      fs.mkdirSync(p.directory);
      // The final identity still matches. The parent identity must be checked too.
      rename(path.join(moved, path.basename(file)), file);
    }
  });
  assert.equal(failure.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(failure.cleanupErrors[0].phase, 'rollback-detail');
  if (replace === 'file') assert.equal(fs.readFileSync(target, 'utf8'), 'other');
  else assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).n, 2);
});

test('RV-6 an ambiguous rename keeps its original error and cleans only its own pair', t => {
  const p = fixture(t), error = Object.assign(new Error('Lost confirmation'), { code: 'EIO' });
  const { failure } = interruptedPair(t, p, 2, () => { throw error; });
  assert.equal(failure, error);
  assert.equal(failure.details.effect, 'unknown');
  assert.deepEqual(fs.readdirSync(p.directory), []);
});

for (const mode of ['before', 'lost', 'confirmed']) test('Single detail rename: ' + mode, t => {
  const p = fixture(t), id = randomUUID(), file = fileFor(p, 'details:' + id);
  sparse(path.join(p.directory, 'held.bin'), MAX_DETAIL_BYTES - METADATA_BUDGET - 9000);
  const prior = detailWriter(p)({ prior: 'p'.repeat(3500) }), before = fs.readdirSync(p.directory).sort();
  const rename = fs.renameSync, error = Object.assign(new Error('Rename failed'), { code: 'EIO' });
  let expired = false;
  const hook = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to !== file) return rename(from, to);
    if (mode !== 'before') rename(from, to);
    expired = true;
    if (mode !== 'confirmed') throw error;
  });
  const value = { text: 'x'.repeat(4000) };
  const publish = () => writeRetainedDetail(p, value, { id,
    operationContext: { remainingMs: () => expired ? 0 : 30000 } });
  try {
    if (mode === 'confirmed') {
      const result = publish();
      assert.equal(result.warning.code, 'RUN_DEADLINE_EXCEEDED');
      assert.ok(readDetailPage(p, 'details:' + result.id).ok);
    } else {
      assert.throws(publish, cause => cause === error && cause.details.effect === 'unknown');
      assert.deepEqual(fs.readdirSync(p.directory).sort(), before);
    }
  } finally { hook.mock.restore(); }
  assert.equal(expired, true);
  if (mode !== 'confirmed') assert.ok(readDetailPage(p, detailWriter(p)(value)).ok);
  assert.ok(readDetailPage(p, prior).ok);
  assert.equal(fs.readdirSync(p.directory).length, before.length + 1);
  assert.ok(fileBytes(p.privateRoot) <= MAX_DETAIL_BYTES);
});

for (const replace of ['file', 'directory', 'busy']) test('Single detail rollback preserves ' + replace, t => {
  const p = fixture(t), id = randomUUID(), file = fileFor(p, 'details:' + id);
  const rename = fs.renameSync, unlink = fs.unlinkSync;
  const error = Object.assign(new Error('Lost confirmation'), { code: 'EIO' });
  const hook = t.mock.method(fs, 'renameSync', (from, to) => {
    rename(from, to);
    if (to !== file) return;
    if (replace === 'file') {
      rename(file, path.join(p.root, 'original'));
      fs.writeFileSync(file, 'replacement');
    } else if (replace === 'directory') {
      const moved = p.directory + '-old';
      rename(p.directory, moved);
      fs.mkdirSync(p.directory);
      rename(path.join(moved, path.basename(file)), file);
    }
    throw error;
  });
  const busy = t.mock.method(fs, 'unlinkSync', target => {
    if (target === file && replace === 'busy') throw Object.assign(new Error('Busy'), { code: 'EBUSY' });
    return unlink(target);
  });
  try {
    assert.throws(() => writeRetainedDetail(p, { test: true }, { id }), cause => cause === error);
  } finally { busy.mock.restore(); hook.mock.restore(); }
  assert.equal(error.cleanupErrors[0].phase, 'rollback-detail');
  if (replace === 'busy') assert.equal(error.cleanupErrors[0].code, 'EBUSY');
  if (replace === 'file') assert.equal(fs.readFileSync(file, 'utf8'), 'replacement');
  else assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { test: true });
});
