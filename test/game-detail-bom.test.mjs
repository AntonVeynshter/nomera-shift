import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { detailWriter, formatBounded, readDetailPage } from '../src/format.mjs';

function fixture(t) {
  const parent = process.env.NOMERA_SHIFT_TEST_ROOT || os.tmpdir();
  fs.mkdirSync(parent, { recursive: true });
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(parent, 'shift-detail-bom-')));
  t.after(() => {
    try { assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'coordination.sqlite')), false); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  return { root, privateRoot: path.join(root, '.nomera-shift') };
}

function checkDetail(t, bomOffset) {
  const profile = fixture(t);
  // The actual immutable writer's pretty JSON prefix is 13 ASCII bytes.
  const value = { text: 'a'.repeat(bomOffset - 13) + '\uFEFF' + 'b'.repeat(32) };
  const expected = Buffer.from(JSON.stringify(value, null, 2) + '\n', 'utf8');
  assert.equal(expected.indexOf(Buffer.from('\uFEFF', 'utf8')), bomOffset);
  const reference = detailWriter(profile)(value);
  const file = path.join(profile.privateRoot, 'details', reference.slice('details:'.length) + '.json');
  assert.deepEqual(fs.readFileSync(file), expected);

  // An explicit offset inside this codepoint remains invalid.
  assert.throws(() => readDetailPage(profile, reference, { offset: bomOffset + 1 }),
    { code: 'DETAIL_OFFSET_INVALID' });

  let offset = 0, body = '', ended = false;
  for (let pages = 0; pages < 8; pages += 1) {
    const page = readDetailPage(profile, reference, { offset });
    assert.equal(page.detail, reference);
    assert.equal(page.offset, offset);
    assert.equal(page.totalBytes, expected.length);
    assert.equal(typeof page.chunk, 'string');
    assert.equal(page.chunk.includes('\uFFFD'), false);
    const output = formatBounded(page);
    assert.ok(Buffer.byteLength(output, 'utf8') <= 2048);
    assert.deepEqual(JSON.parse(output), page);
    if (pages === 0) assert.equal(page.nextOffset, bomOffset);
    const consumed = offset + Buffer.byteLength(page.chunk, 'utf8');
    assert.equal(page.nextOffset ?? expected.length, consumed,
      'The continuation must account for every returned UTF-8 byte, including U+FEFF data.');
    body += page.chunk;
    if (page.nextOffset === null) { ended = true; break; }
    assert.ok(Number.isSafeInteger(page.nextOffset) && page.nextOffset > offset);
    offset = page.nextOffset;
  }
  assert.equal(ended, true, 'The bounded fixture must finish within eight pages.');
  assert.deepEqual(Buffer.from(body, 'utf8'), expected);
  assert.deepEqual(JSON.parse(body), value);
  assert.deepEqual(fs.readFileSync(file), expected);
}

test('detail UTF-8 BOM: U+FEFF data at byte 512 survives default pagination', t => {
  checkDetail(t, 512);
});

test('detail UTF-8 BOM: U+FEFF straddling byte 512 survives boundary retreat', t => {
  checkDetail(t, 511);
});
