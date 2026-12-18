import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { readDetailPage } from '../src/format.mjs';
import { runCLI } from '../src/cli.mjs';

const jsonBytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const budgetMessage = 'The output budget must be between 1024 and 2048 UTF-8 bytes.';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-detail-budget-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const privateRoot = path.join(root, '.nomera-shift');
  fs.mkdirSync(path.join(privateRoot, 'details'), { recursive: true });
  return { root, privateRoot };
}

function saveDetail(profile, original) {
  const id = randomUUID();
  const file = path.join(profile.privateRoot, 'details', id + '.json');
  fs.writeFileSync(file, original, { flag: 'wx' });
  return { reference: 'details:' + id, file, original };
}

function expectedPage(record, offset, chunk, nextOffset) {
  return {
    ok: true, kind: 'detail-page', detail: record.reference, offset,
    nextOffset, totalBytes: record.original.length, chunk,
  };
}

function assertPage(page, record, offset, budget = 2048) {
  assert.deepEqual(Object.keys(page).sort(), ['chunk', 'detail', 'kind', 'nextOffset', 'offset', 'ok', 'totalBytes']);
  assert.equal(page.ok, true);
  assert.equal(page.kind, 'detail-page');
  assert.equal(page.detail, record.reference);
  assert.equal(page.offset, offset);
  assert.equal(page.totalBytes, record.original.length);
  assert.ok(jsonBytes(page) <= budget, 'The complete serialized page plus LF must fit.');
  const chunk = Buffer.from(page.chunk, 'utf8');
  assert.deepEqual(chunk, record.original.subarray(offset, offset + chunk.length));
  const end = offset + chunk.length;
  assert.equal(page.nextOffset, end < record.original.length ? end : null);
  if (page.nextOffset !== null) assert.ok(page.nextOffset > offset, 'Continuation must advance by returned bytes.');
  return chunk;
}

function reconstruct(profile, record, maxOutputBytes) {
  let offset = 0;
  let pages = 0;
  let maximumPageBytes = 0;
  const chunks = [];
  for (;;) {
    const options = { offset };
    if (maxOutputBytes !== undefined) options.maxOutputBytes = maxOutputBytes;
    const page = readDetailPage(profile, record.reference, options);
    chunks.push(assertPage(page, record, offset, maxOutputBytes ?? 2048));
    maximumPageBytes = Math.max(maximumPageBytes, jsonBytes(page));
    pages += 1;
    assert.ok(pages <= record.original.length + 1, 'Reconstruction must terminate.');
    if (page.nextOffset === null) break;
    offset = page.nextOffset;
  }
  assert.deepEqual(Buffer.concat(chunks), record.original);
  return { pages, maximumPageBytes };
}

test('adaptive native detail pages preserve legacy 512-byte behavior and exact UTF-8 reconstruction within the output budget', t => {
  const profile = fixture(t);
  const ascii = saveDetail(profile, Buffer.from(JSON.stringify({ text: 'ordinary source evidence '.repeat(600) }) + '\n'));
  const escaped = saveDetail(profile, Buffer.from(JSON.stringify({
    text: 'Café ◆◆◆◆ 😀 "quoted" \\ \r\n\t / line 🌍 '.repeat(400),
  }, null, 2) + '\n'));
  const short = saveDetail(profile, Buffer.from(JSON.stringify({ text: 'Brief 😀' }) + '\n'));
  const records = [ascii, escaped, short];

  const legacy = readDetailPage(profile, ascii.reference);
  assert.equal(Buffer.byteLength(legacy.chunk, 'utf8'), 512);
  assert.equal(legacy.nextOffset, 512);
  assert.deepEqual(legacy, expectedPage(ascii, 0, ascii.original.subarray(0, 512).toString('utf8'), 512));
  assert.deepEqual(readDetailPage(profile, ascii.reference, { maxOutputBytes: undefined }), legacy);

  for (const record of [ascii, escaped]) {
    assert.ok(reconstruct(profile, record).pages > 1);
    for (const maxOutputBytes of [1024, 2048]) {
      const observed = reconstruct(profile, record, maxOutputBytes);
      assert.ok(observed.pages > 1);
      const eof = readDetailPage(profile, record.reference, { offset: record.original.length, maxOutputBytes });
      assert.deepEqual(eof, expectedPage(record, record.original.length, '', null));
      assertPage(eof, record, record.original.length, maxOutputBytes);
    }
  }
  const whole = readDetailPage(profile, short.reference, { maxOutputBytes: 1024 });
  assert.deepEqual(whole, expectedPage(short, 0, short.original.toString('utf8'), null));
  assertPage(whole, short, 0, 1024);

  // A real U+FEFF inside valid JSON remains content when an adaptive page
  // begins at that scalar. Force trimming, then reconstruct the exact suffix.
  const bom = saveDetail(profile, Buffer.from(JSON.stringify({ text: '\uFEFF' + 'B'.repeat(5000) }) + '\n'));
  records.push(bom);
  const bomOffset = bom.original.indexOf(Buffer.from('\uFEFF', 'utf8'));
  assert.equal(bomOffset, 9);
  let bomCursor = bomOffset;
  const bomChunks = [];
  let bomPages = 0;
  for (;;) {
    const page = readDetailPage(profile, bom.reference, { offset: bomCursor, maxOutputBytes: 1024 });
    const bytes = assertPage(page, bom, bomCursor, 1024);
    if (bomPages === 0) {
      assert.equal(page.chunk.codePointAt(0), 0xfeff, 'Page-leading U+FEFF must remain source content.');
      assert.ok(bytes.length < 1024, 'The envelope must force adaptive trimming.');
      assert.notEqual(page.nextOffset, null);
    }
    bomChunks.push(bytes);
    bomPages += 1;
    assert.ok(bomPages <= bom.original.length + 1, 'BOM suffix reconstruction must terminate.');
    if (page.nextOffset === null) break;
    bomCursor = page.nextOffset;
  }
  assert.ok(bomPages > 1);
  assert.deepEqual(Buffer.concat(bomChunks), bom.original.subarray(bomOffset));

  // At EOF null can cost less than a six-digit continuation. This valid JSON
  // fixture intentionally has no final LF: dropping its last ASCII byte makes
  // the non-EOF envelope larger, so a prefix-only search would miss the full fit.
  const tail = saveDetail(profile, Buffer.from(JSON.stringify({ text: 'E'.repeat(105000) })));
  records.push(tail);
  let boundary;
  for (let offset = tail.original.length - 2048; offset < tail.original.length; offset += 1) {
    const chunk = tail.original.subarray(offset).toString('utf8');
    const full = expectedPage(tail, offset, chunk, null);
    if (jsonBytes(full) === 2048) { boundary = { offset, full }; break; }
  }
  assert.ok(boundary, 'Construct an actual complete-envelope boundary.');
  assert.ok(boundary.offset >= 100000);
  const shorter = expectedPage(tail, boundary.offset,
    tail.original.subarray(boundary.offset, tail.original.length - 1).toString('utf8'), tail.original.length - 1);
  assert.equal(jsonBytes(shorter), 2049);
  const atBoundary = readDetailPage(profile, tail.reference, { offset: boundary.offset, maxOutputBytes: 2048 });
  assert.deepEqual(atBoundary, boundary.full);
  assertPage(atBoundary, tail, boundary.offset, 2048);

  for (const maxOutputBytes of [null, true, false, '2048', NaN, Infinity, -Infinity, 0, 1023, 2049, 1024.5, {}, []]) {
    assert.throws(() => readDetailPage(profile, ascii.reference, { maxOutputBytes }), {
      code: 'OUTPUT_BUDGET_INVALID', message: budgetMessage,
    });
  }
  for (const record of records) assert.deepEqual(fs.readFileSync(record.file), record.original);
  assert.equal(fs.readdirSync(path.join(profile.privateRoot, 'details')).length, records.length);
});

test('ordinary CLI details show reconstructs a fitting 1709-byte detail with fewer calls and no secondary detail', async t => {
  const profile = fixture(t);
  const helperPath = path.join(profile.root, 'synthetic-helper.exe');
  const helperBytes = Buffer.from('Synthetic locator only; no native helper is executed in this fixture.\n');
  fs.writeFileSync(helperPath, helperBytes, { flag: 'wx' });
  const profileFile = path.join(profile.privateRoot, 'profile.json');
  const configuration = {
    schemaVersion: 1, projectId: 'detail-page-cli-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath,
      helperSha256: createHash('sha256').update(helperBytes).digest('hex') },
    artifactRoots: ['.'],
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    policy: { allowWaitRelease: false },
  };
  const profileBytes = Buffer.from(JSON.stringify(configuration, null, 2) + '\n');
  fs.writeFileSync(profileFile, profileBytes, { flag: 'wx' });

  const value = {
    ok: true,
    task: { id: 'vt-detail-fixture', revision: 7, state: 'open', title: 'Read the agreed condition',
      acceptance: { criterion: { type: 'manual', description: 'Criterion 😀: preserve the complete original record. ' },
        requiresAuthorAcceptance: true } },
  };
  const serialize = () => Buffer.from(JSON.stringify(value, null, 2) + '\n');
  const padding = 1709 - serialize().length;
  assert.ok(padding > 0);
  value.task.acceptance.criterion.description += 'a'.repeat(padding);
  const record = saveDetail(profile, serialize());
  assert.equal(record.original.length, 1709);
  assert.ok(jsonBytes(expectedPage(record, 0, record.original.toString('utf8'), null)) <= 2048,
    'This representative whole detail, including envelope and escapes, fits in one page.');
  const legacy = reconstruct(profile, record);
  assert.equal(legacy.pages, 4);

  const calls = { stores: 0, roles: 0 };
  const options = {
    cwd: profile.root, env: {},
    openStore() { calls.stores += 1; throw new Error('Detail reading must not open a task store or invoke its helper.'); },
    readRoleContext() { calls.roles += 1; throw new Error('Detail reading must not read role context.'); },
  };
  let offset = 0;
  let adaptiveCliPages = 0;
  let maximumStdoutBytes = 0;
  const chunks = [];
  for (;;) {
    const args = ['details', 'show', record.reference, '--project', profile.root];
    if (offset > 0) args.push('--offset', String(offset));
    const result = await runCLI(args, options);
    assert.equal(result.exitCode, 0, result.output);
    assert.ok(result.output.endsWith('\n'));
    const stdoutBytes = Buffer.byteLength(result.output, 'utf8');
    assert.ok(stdoutBytes <= 2048);
    maximumStdoutBytes = Math.max(maximumStdoutBytes, stdoutBytes);
    const page = JSON.parse(result.output);
    assert.equal(result.output, JSON.stringify(page) + '\n');
    chunks.push(assertPage(page, record, offset));
    adaptiveCliPages += 1;
    assert.ok(adaptiveCliPages <= legacy.pages, 'The fixture must not regress to extra page calls.');
    if (page.nextOffset === null) break;
    offset = page.nextOffset;
  }
  assert.equal(adaptiveCliPages, 1);
  assert.ok(adaptiveCliPages < legacy.pages);
  assert.deepEqual(Buffer.concat(chunks), record.original);
  assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString('utf8')), value);
  assert.deepEqual(calls, { stores: 0, roles: 0 });
  assert.deepEqual(fs.readFileSync(record.file), record.original);
  assert.deepEqual(fs.readFileSync(profileFile), profileBytes);
  assert.deepEqual(fs.readFileSync(helperPath), helperBytes);
  assert.deepEqual(fs.readdirSync(path.join(profile.privateRoot, 'details')), [path.basename(record.file)]);
  assert.equal(fs.existsSync(path.join(profile.privateRoot, 'coordination.sqlite')), false);
  assert.deepEqual(fs.readdirSync(profile.privateRoot).sort(), ['details', 'profile.json']);
  assert.deepEqual(fs.readdirSync(profile.root).sort(), ['.nomera-shift', 'synthetic-helper.exe']);
  t.diagnostic('DETAIL_PAGE_BUDGET ' + JSON.stringify({
    scope: 'representative fixture reconstruction only',
    storedBytes: record.original.length, legacyApiPages: legacy.pages,
    adaptiveCliPages, maximumStdoutBytes, storeCalls: calls.stores, roleReaderCalls: calls.roles,
  }));
});
