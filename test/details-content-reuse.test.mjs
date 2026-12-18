import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { detailWriter, formatBounded, readDetailPage } from '../src/format.mjs';
import { createGameMcpAdapter, measureGameMcpEnvelope } from '../src/mcp-game-adapter.mjs';
import { createDeliveryMcpAdapter } from '../src/mcp-delivery-adapter.mjs';

const UUID4_REF = /^details:[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const jsonBytes = value => Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8');
const formatModule = new URL('../src/format.mjs', import.meta.url).href;
const fixtureValue = { kind: 'detail-reuse-fixture', text: 'Complete immutable result.', revision: 3 };

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-detail-reuse-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, privateRoot: path.join(root, '.nomera-shift'), projectId: 'detail-reuse-fixture' };
}
function payloadDirectory(profile) { return path.join(profile.privateRoot, 'details'); }
function payloadFile(profile, reference) {
  assert.match(reference, UUID4_REF);
  return path.join(payloadDirectory(profile), reference.slice('details:'.length) + '.json');
}
function indexDirectory(profile) { return path.join(profile.privateRoot, 'details-index', 'sha256-v1'); }
function payloadNames(profile) {
  return fs.readdirSync(payloadDirectory(profile)).filter(name => name.endsWith('.json')).sort();
}
function assertRecord(profile, reference, expected) {
  const file = payloadFile(profile, reference);
  assert.ok(fs.lstatSync(file).isFile(), 'a returned reference must name a regular payload');
  assert.deepEqual(fs.readFileSync(file), expected, 'a returned reference must resolve to the complete expected bytes');
  const page = readDetailPage(profile, reference, { maxOutputBytes: 1024 });
  assert.equal(page.totalBytes, expected.length);
  assert.deepEqual(Buffer.from(page.chunk, 'utf8'), expected.subarray(0, Buffer.byteLength(page.chunk, 'utf8')));
  return file;
}
function seedLegacyIndex(profile, expected, reference) {
  // Fixtures retain the former content-index format. New publications must not
  // consult, repair or remove these pre-existing records or their payloads.
  assert.match(reference, UUID4_REF);
  const scopeSha256 = sha256(JSON.stringify(['shift-detail-context-v1',
    profile.root, profile.privateRoot, profile.projectId]));
  const payloadSha256 = sha256(expected);
  const name = 'detail-' + sha256(JSON.stringify(['shift-detail-index-v1',
    scopeSha256, payloadSha256])) + '.json';
  const unsigned = {
    schemaVersion: 1, kind: 'shift-detail-content-index', scopeSha256,
    payloadSha256, bytes: expected.length, detailId: reference.slice(8),
  };
  const record = { ...unsigned, recordDigest: sha256(JSON.stringify(unsigned)) };
  fs.mkdirSync(indexDirectory(profile), { recursive: true });
  const file = path.join(indexDirectory(profile), name);
  fs.writeFileSync(file, jsonBytes(record));
  return { file, record };
}
function reseal(file, change) {
  const { recordDigest, ...unsigned } = JSON.parse(fs.readFileSync(file, 'utf8'));
  change(unsigned);
  fs.writeFileSync(file, jsonBytes({ ...unsigned, recordDigest: sha256(JSON.stringify(unsigned)) }));
}
function samePath(left, right) {
  return typeof left === 'string' && path.resolve(left) === path.resolve(right);
}
function directlyInside(file, directory) {
  return typeof file === 'string' && path.dirname(path.resolve(file)) === path.resolve(directory);
}

test('each publication preserves its own immutable payload even for identical bytes', t => {
  const profile = fixture(t), otherProject = fixture(t);
  const a = { alpha: 1, beta: 2 }, reordered = { beta: 2, alpha: 1 }, changed = { alpha: 1, beta: 3 };
  const write = detailWriter(profile);
  const first = write(a), identical = write({ alpha: 1, beta: 2 });
  assert.notEqual(identical, first, 'identical bytes need a separate publication and lifetime');
  const second = write(reordered), third = write(changed);
  const references = [first, identical, second, third];
  assert.equal(new Set(references).size, references.length);
  const other = detailWriter(otherProject)(a);
  assert.ok(!references.includes(other), 'another project needs its own independent record');
  for (const [ref, value] of [[first, a], [identical, a], [second, reordered], [third, changed]]) {
    assertRecord(profile, ref, jsonBytes(value));
  }
  assertRecord(otherProject, other, jsonBytes(a));
  assert.deepEqual(payloadNames(profile), references.map(ref => ref.slice(8) + '.json').sort());
  assert.equal(payloadNames(otherProject).length, 1);
  assert.equal(fs.existsSync(indexDirectory(profile)), false, 'publication must not create content-reuse metadata');
});

test('valid JSON scalars and nested omission/null semantics remain unchanged', t => {
  const profile = fixture(t), write = detailWriter(profile);
  for (const value of [null, true, -7.25, '❄ 😀', [1, undefined, 'x'], { keep: 2, omit: undefined }]) {
    const expected = jsonBytes(value), reference = write(value);
    assertRecord(profile, reference, expected);
    const repeated = write(JSON.parse(expected.toString('utf8')));
    assert.notEqual(repeated, reference);
    assertRecord(profile, repeated, expected);
    assertRecord(profile, reference, expected);
  }
  assert.equal(payloadNames(profile).length, 12);
});

test('a changing toJSON callback runs once per independent publication', t => {
  const profile = fixture(t), write = detailWriter(profile);
  let calls = 0;
  const value = { toJSON() { return { invocation: ++calls, text: 'callback result' }; } };
  const first = write(value);
  assert.equal(calls, 1);
  assertRecord(profile, first, jsonBytes({ invocation: 1, text: 'callback result' }));
  const second = write(value);
  assert.equal(calls, 2);
  assert.notEqual(first, second);
  assertRecord(profile, second, jsonBytes({ invocation: 2, text: 'callback result' }));
  const repeated = write({ invocation: 1, text: 'callback result' });
  assert.notEqual(repeated, first);
  assert.notEqual(repeated, second);
  assertRecord(profile, repeated, jsonBytes({ invocation: 1, text: 'callback result' }));
  assertRecord(profile, first, jsonBytes({ invocation: 1, text: 'callback result' }));
  assert.equal(calls, 2, 'publishing equal bytes must not call the earlier user object again');
});

test('primary serialization and payload-write errors propagate rather than becoming advisory fallback', async t => {
  await t.test('serialization errors', child => {
    const profile = fixture(child), write = detailWriter(profile);
    const sentinel = new Error('own callback failure');
    assert.throws(() => write({ toJSON() { throw sentinel; } }), error => error === sentinel);
    assert.throws(() => write(1n), TypeError);
    const circular = {}; circular.self = circular;
    assert.throws(() => write(circular), TypeError);
    // Generic immutable-writer orphan handling is separately owned; this test
    // verifies propagation only and does not claim to change that primitive.
  });
  await t.test('payload open failure', child => {
    const profile = fixture(child), originalOpen = fs.openSync.bind(fs);
    const sentinel = Object.assign(new Error('own payload access failure'), { code: 'EACCES' });
    let intercepted = 0;
    child.mock.method(fs, 'openSync', (file, flags, ...rest) => {
      if (directlyInside(file, payloadDirectory(profile)) && file.endsWith('.tmp') && flags === 'wx') {
        intercepted += 1; throw sentinel;
      }
      return originalOpen(file, flags, ...rest);
    });
    assert.throws(() => detailWriter(profile)(fixtureValue), error => error === sentinel);
    assert.equal(intercepted, 1);
    assert.equal(payloadNames(profile).length, 0);
  });
});

test('existing content indexes cannot redirect independently published results', async t => {
  const cases = [
    ['valid sealed record', () => {}],
    ['malformed JSON', file => fs.writeFileSync(file, '{broken')],
    ['invalid seal', file => {
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      record.recordDigest = '0'.repeat(64); fs.writeFileSync(file, jsonBytes(record));
    }],
    ['unknown schema', file => reseal(file, record => { record.schemaVersion = 2; })],
    ['unexpected field', file => reseal(file, record => { record.extra = true; })],
    ['wrong payload digest', file => reseal(file, record => { record.payloadSha256 = 'f'.repeat(64); })],
    ['wrong logical project scope', file => reseal(file, record => { record.scopeSha256 = '0'.repeat(64); })],
    ['wrong byte count', file => reseal(file, record => { record.bytes += 1; })],
    ['non-v4 identifier', file => reseal(file, record => {
      record.detailId = record.detailId.slice(0, 14) + '5' + record.detailId.slice(15);
    })],
    ['path-shaped identifier', file => reseal(file, record => { record.detailId = '../unrelated'; })],
  ];
  for (const [name, corrupt] of cases) await t.test(name, child => {
    const profile = fixture(child), expected = jsonBytes(fixtureValue), write = detailWriter(profile);
    const first = write(fixtureValue), { file } = seedLegacyIndex(profile, expected, first);
    corrupt(file);
    const originalIndex = fs.readFileSync(file);
    const fresh = write(fixtureValue);
    assert.notEqual(fresh, first, 'an unusable index must leave the fresh successful record available');
    assertRecord(profile, fresh, expected);
    assertRecord(profile, first, expected);
    assert.deepEqual(fs.readFileSync(file), originalIndex, 'publication must not repair or erase the existing index');
  });
});

test('missing, nonregular and oversized index entries preserve a fresh result and existing payload', async t => {
  for (const mode of ['missing', 'directory', 'oversized']) await t.test(mode, child => {
    const profile = fixture(child), expected = jsonBytes(fixtureValue), write = detailWriter(profile);
    const first = write(fixtureValue), { file } = seedLegacyIndex(profile, expected, first);
    fs.unlinkSync(file);
    if (mode === 'directory') fs.mkdirSync(file);
    if (mode === 'oversized') fs.writeFileSync(file, Buffer.alloc(1024 * 1024 + 1, 0x20));
    const fresh = write(fixtureValue);
    assert.notEqual(fresh, first);
    assertRecord(profile, fresh, expected);
    assertRecord(profile, first, expected);
    if (mode === 'missing') assert.equal(fs.existsSync(file), false, 'publication must not rebuild a removed content index');
    if (mode === 'directory') assert.ok(fs.lstatSync(file).isDirectory());
    if (mode === 'oversized') assert.equal(fs.statSync(file).size, 1024 * 1024 + 1);
  });
});

test('dangling, corrupt, nonregular and oversized indexed payloads cannot replace fresh output', async t => {
  for (const mode of ['missing', 'changed-valid-json', 'malformed-json', 'directory', 'oversized']) {
    await t.test(mode, child => {
      const profile = fixture(child), expected = jsonBytes(fixtureValue), write = detailWriter(profile);
      const first = write(fixtureValue), original = payloadFile(profile, first);
      const { file: indexFile } = seedLegacyIndex(profile, expected, first), indexBytes = fs.readFileSync(indexFile);
      fs.unlinkSync(original);
      if (mode === 'changed-valid-json') fs.writeFileSync(original, jsonBytes({ wrong: 'different result' }));
      if (mode === 'malformed-json') fs.writeFileSync(original, '{partial');
      if (mode === 'directory') fs.mkdirSync(original);
      if (mode === 'oversized') fs.writeFileSync(original, Buffer.alloc(1024 * 1024 + 1, 0x20));
      const fresh = write(fixtureValue);
      assert.notEqual(fresh, first);
      assertRecord(profile, fresh, expected);
      assert.deepEqual(fs.readFileSync(indexFile), indexBytes);
      if (mode === 'missing') assert.equal(fs.existsSync(original), false);
      if (mode === 'directory') assert.ok(fs.lstatSync(original).isDirectory());
      if (mode === 'changed-valid-json') assert.deepEqual(fs.readFileSync(original), jsonBytes({ wrong: 'different result' }));
      if (mode === 'malformed-json') assert.equal(fs.readFileSync(original, 'utf8'), '{partial');
      if (mode === 'oversized') assert.equal(fs.statSync(original).size, 1024 * 1024 + 1);
    });
  }
});

test('publication never opens a legacy index or its replaceable payload', async t => {
  for (const target of ['index', 'payload']) await t.test(target, child => {
    const profile = fixture(child), expected = jsonBytes(fixtureValue), write = detailWriter(profile);
    const first = write(fixtureValue), index = seedLegacyIndex(profile, expected, first);
    const file = target === 'index' ? index.file : payloadFile(profile, first);
    const before = fs.readFileSync(file), retained = file + '.previous';
    const originalOpen = fs.openSync.bind(fs);
    let replaced = false;
    const replacement = child.mock.method(fs, 'openSync', (selected, flags, ...rest) => {
      if (!replaced && samePath(selected, file) && (flags === 'r' || typeof flags === 'number')) {
        replaced = true;
        fs.renameSync(file, retained);
        fs.writeFileSync(file, before);
      }
      return originalOpen(selected, flags, ...rest);
    });
    const fresh = write(fixtureValue);
    assert.equal(replaced, false, 'a new publication must not open an older index or payload for reuse');
    replacement.mock.restore();
    assert.notEqual(fresh, first);
    assertRecord(profile, fresh, expected);
    assertRecord(profile, first, expected);
    assert.deepEqual(fs.readFileSync(file), before);
    assert.equal(fs.existsSync(retained), false, 'the legacy file must not enter the advisory read race');
  });
});

test('an oversized fresh detail remains complete and available without bounded reuse', t => {
  const profile = fixture(t), value = { text: 'x'.repeat(1024 * 1024 + 1) }, expected = jsonBytes(value);
  const write = detailWriter(profile), first = write(value), second = write(value);
  assert.notEqual(first, second);
  assertRecord(profile, first, expected);
  assertRecord(profile, second, expected);
  assert.equal(payloadNames(profile).length, 2);
});

test('an unavailable advisory directory does not turn a successful payload write into failure', t => {
  const profile = fixture(t), expected = jsonBytes(fixtureValue);
  fs.mkdirSync(profile.privateRoot);
  const obstructingFile = path.join(profile.privateRoot, 'details-index');
  fs.writeFileSync(obstructingFile, 'existing unrelated fixture');
  const reference = detailWriter(profile)(fixtureValue);
  assertRecord(profile, reference, expected);
  assert.equal(fs.readFileSync(obstructingFile, 'utf8'), 'existing unrelated fixture');
});

test('independent publication does not attempt an unsupported content-index link', t => {
  const profile = fixture(t), expected = jsonBytes(fixtureValue), originalLink = fs.linkSync.bind(fs);
  let attempts = 0;
  const replacement = t.mock.method(fs, 'linkSync', (source, target) => {
    if (directlyInside(target, indexDirectory(profile))) {
      attempts += 1;
      throw Object.assign(new Error('own unsupported publication fixture'), { code: 'EXDEV' });
    }
    return originalLink(source, target);
  });
  const first = detailWriter(profile)(fixtureValue);
  assert.equal(attempts, 0, 'content-index support must not participate in independent publication');
  assertRecord(profile, first, expected);
  assert.equal(fs.existsSync(indexDirectory(profile)), false, 'publication must not create content-index artifacts');
  replacement.mock.restore();
  const next = detailWriter(profile)(fixtureValue);
  assert.notEqual(next, first, 'an older result must not be discovered by scanning unrelated files');
  assertRecord(profile, first, expected);
  assertRecord(profile, next, expected);
  assert.equal(payloadNames(profile).length, 2);
});

test('publication callbacks identify each independent file without content-index links', t => {
  const profile = fixture(t), expected = jsonBytes(fixtureValue), originalLink = fs.linkSync.bind(fs);
  const published = [], write = detailWriter(profile, { onPublication: written => published.push(written) });
  let linked = 0;
  const replacement = t.mock.method(fs, 'linkSync', (source, target) => {
    const result = originalLink(source, target);
    if (directlyInside(target, indexDirectory(profile))) {
      linked += 1;
      throw Object.assign(new Error('own lost publication result fixture'), { code: 'EIO' });
    }
    return result;
  });
  const first = write(fixtureValue);
  assert.equal(linked, 0, 'an ambiguous legacy-index link must be unreachable');
  assert.equal(published.length, 1);
  assert.equal(first, 'details:' + published[0].id);
  assertRecord(profile, first, expected);
  assert.equal(fs.existsSync(indexDirectory(profile)), false);
  replacement.mock.restore();
  const next = write(fixtureValue);
  assert.notEqual(next, first);
  assert.equal(published.length, 2);
  assert.equal(next, 'details:' + published[1].id);
  for (const [index, reference] of [first, next].entries()) {
    assert.equal(path.resolve(published[index].file), path.resolve(payloadFile(profile, reference)));
    assertRecord(profile, reference, expected);
  }
  assert.equal(payloadNames(profile).length, 2);
});

test('independent publication never removes either immutable payload as a duplicate', t => {
  const profile = fixture(t), expected = jsonBytes(fixtureValue), write = detailWriter(profile);
  const first = write(fixtureValue);
  const originalUnlink = fs.unlinkSync.bind(fs), attempted = [];
  t.mock.method(fs, 'unlinkSync', file => {
    if (directlyInside(file, payloadDirectory(profile)) && file.endsWith('.json')) {
      attempted.push(file);
      throw Object.assign(new Error('own duplicate cleanup failure'), { code: 'EACCES' });
    }
    return originalUnlink(file);
  });
  const next = write(fixtureValue);
  assert.notEqual(next, first);
  assert.equal(attempted.length, 0, 'publishing equal bytes must not attempt to remove a complete payload');
  assertRecord(profile, first, expected);
  assertRecord(profile, next, expected);
  assert.equal(payloadNames(profile).length, 2);
  assert.equal(fs.existsSync(indexDirectory(profile)), false);
});

// The barrier makes all workers ready before permitting their actual writes.
// It does not impose a scheduler order on the independent publications.
async function concurrentWorker() {
  const assert = (await import('node:assert/strict')).default;
  const path = (await import('node:path')).default;
  const { createHash } = await import('node:crypto');
  const [moduleUrl, root, rawValue, projectId] = process.argv.slice(1);
  const { detailWriter, readDetailPage } = await import(moduleUrl);
  const profile = { root, privateRoot: path.join(root, '.nomera-shift'), projectId };
  process.stdout.write('READY\n');
  await new Promise(resolve => process.stdin.once('data', resolve));
  process.stdin.destroy();
  const value = JSON.parse(rawValue), reference = detailWriter(profile)(value);
  let offset = 0;
  const chunks = [];
  for (;;) {
    const page = readDetailPage(profile, reference, { offset });
    chunks.push(page.chunk);
    if (page.nextOffset === null) break;
    assert.ok(page.nextOffset > offset);
    offset = page.nextOffset;
  }
  const bytes = Buffer.from(chunks.join(''), 'utf8');
  assert.equal(bytes.toString('utf8'), JSON.stringify(value, null, 2) + '\n');
  process.stdout.write(JSON.stringify({
    reference, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'),
  }) + '\n');
}
function startWorker(t, profile, value) {
  const child = spawn(process.execPath, [
    '--input-type=module', '--eval', '(' + concurrentWorker.toString() + ')();',
    formatModule, profile.root, JSON.stringify(value), profile.projectId,
  ], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 20_000 });
  let stdout = '', stderr = '', readyResolve, readyReject;
  const ready = new Promise((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { stdout += chunk; if (stdout.startsWith('READY\n')) readyResolve(); });
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdin.on('error', () => { /* The process close/error outcome below remains authoritative. */ });
  const done = new Promise((resolve, reject) => {
    child.once('error', error => { readyReject(error); reject(error); });
    child.once('close', (code, signal) => {
      try {
        assert.equal(signal, null);
        assert.equal(code, 0, 'concurrent writer failed: ' + stderr);
        const lines = stdout.trim().split('\n');
        assert.equal(lines.shift(), 'READY');
        resolve(JSON.parse(lines.join('\n')));
      } catch (error) { readyReject(error); reject(error); }
    });
  });
  done.catch(() => {}); // Failure is consumed below after the readiness barrier.
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
  return { child, ready, done };
}

test('concurrent identical writers retain one complete independent file per publication', { timeout: 60_000 }, async t => {
  const profile = fixture(t), value = { text: 'concurrent completed payload '.repeat(60) }, expected = jsonBytes(value);
  const workers = Array.from({ length: 4 }, () => startWorker(t, profile, value));
  await Promise.all(workers.map(worker => worker.ready));
  for (const worker of workers) worker.child.stdin.end('GO\n');
  const results = await Promise.all(workers.map(worker => worker.done));
  const references = results.map(result => result.reference);
  assert.equal(new Set(references).size, workers.length, 'each concurrent publication needs its own UUID');
  for (const result of results) {
    assert.equal(result.bytes, expected.length);
    assert.equal(result.sha256, sha256(expected));
    assertRecord(profile, result.reference, expected);
  }
  assert.deepEqual(payloadNames(profile), references.map(ref => ref.slice(8) + '.json').sort());
  const next = detailWriter(profile)(value);
  assert.ok(!references.includes(next), 'a later identical publication also needs a new UUID');
  for (const reference of [...references, next]) assertRecord(profile, reference, expected);
  assert.deepEqual(payloadNames(profile), [...references, next].map(ref => ref.slice(8) + '.json').sort());
  assert.equal(fs.existsSync(indexDirectory(profile)), false);
});

test('legacy references and bounded UTF-8 detail/projection continuations retain exact content', t => {
  const profile = fixture(t);
  fs.mkdirSync(payloadDirectory(profile), { recursive: true });
  const legacy = 'details:' + randomUUID();
  const original = Buffer.from(' { "legacy": "Previous result 😀" }\r\n', 'utf8');
  fs.writeFileSync(payloadFile(profile, legacy), original, { flag: 'wx' });
  assertRecord(profile, legacy, original);

  const value = { ok: true, kind: 'task-show', task: {
    id: 'vt-detail-projection-fixture', revision: 7, state: 'in_progress',
    title: 'Café ◆◆◆◆ 😀 "quoted" \\ \n'.repeat(120),
    acceptance: { type: 'manual', description: 'Complete criterion 🌍 '.repeat(100) },
    comments: [],
  } };
  const expected = jsonBytes(value), references = [];
  for (const maxBytes of [1024, 2048]) {
    const output = formatBounded(value, { maxBytes, writeDetail: detailWriter(profile) });
    assert.ok(Buffer.byteLength(output, 'utf8') <= maxBytes);
    const reference = JSON.parse(output).detail;
    references.push(reference);
    assertRecord(profile, reference, expected);
    let offset = 0, pages = 0;
    const chunks = [];
    for (;;) {
      const page = readDetailPage(profile, reference, { offset, maxOutputBytes: maxBytes });
      assert.ok(Buffer.byteLength(JSON.stringify(page) + '\n', 'utf8') <= maxBytes);
      assert.equal(page.offset, offset);
      assert.equal(page.totalBytes, expected.length);
      const chunk = Buffer.from(page.chunk, 'utf8');
      assert.deepEqual(chunk, expected.subarray(offset, offset + chunk.length));
      chunks.push(chunk); pages += 1;
      assert.ok(pages <= expected.length + 1);
      if (page.nextOffset === null) break;
      assert.equal(page.nextOffset, offset + chunk.length);
      assert.ok(page.nextOffset > offset);
      offset = page.nextOffset;
    }
    assert.ok(pages > 1);
    assert.deepEqual(Buffer.concat(chunks), expected);
  }
  assert.notEqual(references[0], references[1], 'each bounded rendering retains its own complete detail');
  for (const reference of references) assertRecord(profile, reference, expected);
  assertRecord(profile, legacy, original);
  assert.equal(payloadNames(profile).length, 3, 'legacy record remains alongside both independent publications');
});

const actor = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'fixture-caller-one' };
const otherActor = { sessionUuid: '22222222-2222-4222-8222-222222222222', name: 'fixture-caller-two' };
const serverInfo = { name: 'shift-detail-reuse-test', version: '1.0.0' };
function body(result) {
  assert.equal(result.content[0].type, 'text');
  return JSON.parse(result.content[0].text);
}
function uuid5Reference(reference) {
  const uuid = reference.slice(8);
  return 'details:' + uuid.slice(0, 14) + '5' + uuid.slice(15);
}
function assertRefusal(result, code) {
  assert.equal(result.isError, true);
  assert.equal(body(result).error.code, code);
}
async function adapterContent(adapter, profile, reference) {
  let offset = 0;
  const chunks = [];
  for (;;) {
    const result = await adapter.details(profile, { detail: reference, offset }, 'detail-page-fixture');
    assert.notEqual(result.isError, true);
    const measured = measureGameMcpEnvelope(result, 'detail-page-fixture', serverInfo);
    assert.ok(measured.neutralBytes <= 1792);
    assert.ok(measured.frameBytes <= 2048);
    const page = body(result);
    assert.equal(page.detail, reference);
    assert.equal(page.offset, offset);
    chunks.push(page.chunk);
    if (page.nextOffset === null) break;
    assert.ok(page.nextOffset > offset);
    offset = page.nextOffset;
  }
  return Buffer.from(chunks.join(''), 'utf8');
}

test('Game adapter accepts independent UUIDv4 details only after its own project-bound issuance', async t => {
  const profile = fixture(t), otherProject = fixture(t);
  const value = { ok: true, text: 'Game output Ø 😀 '.repeat(500) };
  let providerCalls = 0, readerCalls = 0;
  const make = selectedActor => createGameMcpAdapter({
    actor: selectedActor, serverInfo, detailWriter,
    readDetailPage(...args) { readerCalls += 1; return readDetailPage(...args); },
    isGameError: () => false,
    async runGameCommand(selectedProfile, operation, input, options) {
      providerCalls += 1;
      assert.equal(selectedProfile.root, profile.root);
      assert.equal(operation, 'status');
      assert.deepEqual(options.actor, selectedActor);
      return { value, exitCode: 0 };
    },
  });
  const adapter = make(actor);
  const first = body(await adapter.execute(profile, { operation: 'status', input: {} }, 'game-one'));
  const second = body(await adapter.execute(profile, { operation: 'status', input: {} }, 'game-two'));
  assert.equal(first.shortened, true);
  assert.match(first.detail, UUID4_REF);
  assert.match(second.detail, UUID4_REF);
  assert.notEqual(second.detail, first.detail);
  for (const reference of [first.detail, second.detail]) {
    assert.deepEqual(await adapterContent(adapter, profile, reference), jsonBytes(value));
    assertRecord(profile, reference, jsonBytes(value));
  }

  const beforeRefusals = readerCalls, callerTwo = make(otherActor), restarted = make(actor);
  for (const [selectedAdapter, selectedProject] of [
    [adapter, otherProject], [adapter, { ...profile, projectId: 'changed-project' }],
    [callerTwo, profile], [restarted, profile],
  ]) assertRefusal(await selectedAdapter.details(selectedProject, { detail: first.detail }, 'denied'),
    'MCP_GAME_DETAILS_UNAVAILABLE');
  const unrelated = detailWriter(profile)({ unrelated: true });
  assertRefusal(await adapter.details(profile, { detail: unrelated }, 'unissued'), 'MCP_GAME_DETAILS_UNAVAILABLE');
  assertRefusal(await adapter.details(profile, { detail: uuid5Reference(first.detail) }, 'non-v4'), 'MCP_GAME_INPUT_INVALID');
  assert.equal(readerCalls, beforeRefusals, 'failed admission must not invoke the generic reader');
  assert.equal(providerCalls, 2, 'detail reads must not repeat a provider operation');

  const issuedToSecond = body(await callerTwo.execute(profile, { operation: 'status', input: {} }, 'game-three'));
  assert.ok(![first.detail, second.detail].includes(issuedToSecond.detail),
    'independently authorized equal output must retain a separate file');
  assert.deepEqual(await adapterContent(callerTwo, profile, issuedToSecond.detail), jsonBytes(value));
  assertRecord(profile, issuedToSecond.detail, jsonBytes(value));
  const beforeCrossCaller = readerCalls;
  assertRefusal(await callerTwo.details(profile, { detail: first.detail }, 'other-caller-first'),
    'MCP_GAME_DETAILS_UNAVAILABLE');
  assertRefusal(await adapter.details(profile, { detail: issuedToSecond.detail }, 'other-caller-third'),
    'MCP_GAME_DETAILS_UNAVAILABLE');
  assert.equal(readerCalls, beforeCrossCaller, 'independent issuance does not admit another caller\'s file');
  assert.deepEqual(await adapterContent(adapter, profile, first.detail), jsonBytes(value));
  assert.deepEqual(await adapterContent(adapter, profile, second.detail), jsonBytes(value));
  assert.equal(providerCalls, 3);
});


test('Game details keep logical and raw-path project bindings at one physical root', async t => {
  const projectA = fixture(t);
  const projectB = { ...projectA, projectId: 'other-logical-project' };
  const pathAlias = {
    ...projectA,
    root: projectA.root + path.sep + '.',
    privateRoot: projectA.privateRoot + path.sep + '.',
  };
  const contexts = [projectA, projectB, pathAlias];
  assert.notEqual(pathAlias.root, projectA.root);
  assert.notEqual(pathAlias.privateRoot, projectA.privateRoot);
  assert.equal(path.resolve(pathAlias.root), path.resolve(projectA.root));
  assert.equal(path.resolve(pathAlias.privateRoot), path.resolve(projectA.privateRoot));
  const value = { ok: true, text: 'Equal result under distinct project identities. '.repeat(120) };
  const expected = jsonBytes(value);
  let providerCalls = 0, readerCalls = 0;
  const adapter = createGameMcpAdapter({
    actor, serverInfo, detailWriter, isGameError: () => false,
    readDetailPage(...args) { readerCalls += 1; return readDetailPage(...args); },
    async runGameCommand(selectedProfile, operation, input, options) {
      providerCalls += 1;
      assert.ok(contexts.some(context => context.root === selectedProfile.root
        && context.privateRoot === selectedProfile.privateRoot
        && context.projectId === selectedProfile.projectId));
      assert.equal(operation, 'status');
      assert.deepEqual(options.actor, actor);
      return { value, exitCode: 0 };
    },
  });
  const issued = [];
  for (const [index, context] of contexts.entries()) {
    const result = body(await adapter.execute(context, { operation: 'status', input: {} }, 'scope-' + index));
    assert.equal(result.shortened, true);
    assert.match(result.detail, UUID4_REF);
    issued.push(result.detail);
  }
  assert.equal(new Set(issued).size, contexts.length,
    'distinct supplied project identities must not overwrite previously issued reference bindings');
  const files = [];
  for (const [index, context] of contexts.entries()) {
    assert.deepEqual(await adapterContent(adapter, context, issued[index]), expected);
    files.push(path.resolve(assertRecord(context, issued[index], expected)));
  }
  assert.equal(new Set(files).size, contexts.length, 'distinct contexts retain separate physical files');
  const beforeRefusals = readerCalls;
  for (const [contextIndex, context] of contexts.entries()) {
    for (const [referenceIndex, reference] of issued.entries()) {
      if (contextIndex === referenceIndex) continue;
      assertRefusal(await adapter.details(context, { detail: reference }, 'cross-scope-' + contextIndex + '-' + referenceIndex),
        'MCP_GAME_DETAILS_UNAVAILABLE');
    }
  }
  assert.equal(readerCalls, beforeRefusals, 'cross-context denial must precede the generic reader');
  const repeatedReferences = [];
  for (const [index, context] of contexts.entries()) {
    const repeated = body(await adapter.execute(context, { operation: 'status', input: {} }, 'scope-again-' + index));
    assert.ok(![...issued, ...repeatedReferences].includes(repeated.detail));
    repeatedReferences.push(repeated.detail);
    assert.deepEqual(await adapterContent(adapter, context, repeated.detail), expected);
    assert.deepEqual(await adapterContent(adapter, context, issued[index]), expected);
    assertRecord(context, repeated.detail, expected);
    assertRecord(context, issued[index], expected);
  }
  assert.deepEqual(payloadNames(projectA),
    [...issued, ...repeatedReferences].map(ref => ref.slice(8) + '.json').sort());
  assert.equal(providerCalls, 2 * contexts.length);
});

test('Delivery adapter retains caller/project/restart admission with independent UUIDv4 output', async t => {
  const profile = fixture(t), otherProject = fixture(t);
  let providerCalls = 0, readerCalls = 0;
  const make = selectedActor => createDeliveryMcpAdapter({
    actor: selectedActor, serverInfo, detailWriter,
    readDetailPage(...args) { readerCalls += 1; return readDetailPage(...args); },
    isDeliveryError: () => false,
    async runDeliveryCommand(selectedProfile, operation, input, options) {
      providerCalls += 1;
      assert.equal(selectedProfile.root, profile.root);
      assert.equal(operation, 'source-check');
      assert.deepEqual(input, { revision: '1'.repeat(40) });
      assert.deepEqual(options.actor, selectedActor);
      return { code: 0, text: 'd'.repeat(1800), bindingId: 'a'.repeat(64) };
    },
  });
  const adapter = make(actor), input = { revision: '1'.repeat(40) };
  const first = body(await adapter.execute(profile, 'source-check', input, 'delivery-one'));
  const second = body(await adapter.execute(profile, 'source-check', input, 'delivery-two'));
  assert.equal(first.shortened, true);
  assert.match(first.detail, UUID4_REF);
  assert.match(second.detail, UUID4_REF);
  assert.notEqual(second.detail, first.detail);
  const delivered = await adapterContent(adapter, profile, first.detail);
  assert.deepEqual(delivered, fs.readFileSync(payloadFile(profile, first.detail)));
  assert.deepEqual(await adapterContent(adapter, profile, second.detail), delivered);
  assertRecord(profile, first.detail, delivered);
  assertRecord(profile, second.detail, delivered);
  assert.deepEqual(JSON.parse(delivered.toString('utf8')).caller, actor);

  const beforeRefusals = readerCalls;
  for (const [selectedAdapter, selectedProject] of [
    [adapter, otherProject], [adapter, { ...profile, projectId: 'changed-project' }],
    [make(otherActor), profile], [make(actor), profile],
  ]) assertRefusal(await selectedAdapter.details(selectedProject, { detail: first.detail }, 'denied'),
    'MCP_DELIVERY_DETAILS_UNAVAILABLE');
  const unrelated = detailWriter(profile)({ unrelated: true });
  assertRefusal(await adapter.details(profile, { detail: unrelated }, 'unissued'), 'MCP_DELIVERY_DETAILS_UNAVAILABLE');
  assertRefusal(await adapter.details(profile, { detail: uuid5Reference(first.detail) }, 'non-v4'), 'MCP_DELIVERY_INPUT_INVALID');
  assert.equal(readerCalls, beforeRefusals);
  assert.equal(providerCalls, 2);
  assert.deepEqual(await adapterContent(adapter, profile, first.detail), delivered);
});

test('Game output persistence failure retains the completed-provider boundary without a retry', async t => {
  const profile = fixture(t);
  let providerCalls = 0, writes = 0;
  const adapter = createGameMcpAdapter({
    actor, serverInfo, isGameError: () => false,
    detailWriter: () => () => { writes += 1; throw new Error('own persistence failure'); },
    readDetailPage: () => { throw new Error('unissued detail must not be read'); },
    async runGameCommand() {
      providerCalls += 1;
      return { value: { ok: true, text: 'x'.repeat(5000) }, exitCode: 0 };
    },
  });
  const result = await adapter.execute(profile, { operation: 'status', input: {} }, 'failure-fixture');
  assertRefusal(result, 'MCP_GAME_OUTPUT_UNAVAILABLE');
  const facts = body(result).error.details;
  assert.equal(facts.providerCalled, true);
  assert.equal(facts.dispatchResultReceived, true);
  assert.equal(facts.retryOperation, false);
  assert.equal(facts.operationOutcome, 'unavailable');
  assert.equal(providerCalls, 1);
  assert.equal(writes, 1);
});
