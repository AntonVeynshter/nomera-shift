import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readJsonFile } from '../src/paths.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-json-read-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, file: path.join(root, 'fixture.json') };
}

test('bounded JSON reads preserve exact-limit Unicode and distinguish encoding from JSON errors', t => {
  const { root, file } = fixture(t);
  // The value spans a 64 KiB boundary; preserve complete UTF-8 decoding.
  const value = { value: 'a'.repeat(65525) + '😀 — Café ◆◆◆◆ ＵＳ' };
  const bytes = Buffer.from(JSON.stringify(value), 'utf8');
  fs.writeFileSync(file, bytes);
  assert.deepEqual(readJsonFile(file, { root, maxBytes: bytes.length }), value);

  // Invalid encoding is distinct from malformed, correctly encoded JSON.
  fs.writeFileSync(file, Buffer.from('7b2278223a22ff227d', 'hex'));
  assert.throws(() => readJsonFile(file, { root, maxBytes: 9 }), { code: 'JSON_INVALID_UTF8' });
  fs.writeFileSync(file, '{"broken":');
  assert.throws(() => readJsonFile(file, { root }), { code: 'JSON_INVALID' });
});

test('an initially oversized JSON file is refused before body reads', t => {
  const { root, file } = fixture(t);
  const bytes = Buffer.from(JSON.stringify({ value: 'over the limit' }));
  fs.writeFileSync(file, bytes);
  let reads = 0;
  const readSync = fs.readSync;
  t.mock.method(fs, 'readSync', (...args) => { reads++; return readSync(...args); });
  assert.throws(() => readJsonFile(file, { root, maxBytes: bytes.length - 1 }), { code: 'JSON_FILE_INVALID' });
  assert.equal(reads, 0);
});

test('growth after the checked descriptor size is refused within observed size plus one', t => {
  const { root, file } = fixture(t);
  const maxBytes = 64;
  fs.writeFileSync(file, '{}');
  const observedSize = fs.statSync(file).size;
  const expanded = JSON.stringify({ value: 'x'.repeat(4096) });
  const fstatSync = fs.fstatSync, readSync = fs.readSync;
  let grown = false, targetDescriptor, consumed = 0;

  t.mock.method(fs, 'fstatSync', (descriptor, ...args) => {
    const checked = fstatSync(descriptor, ...args);
    if (!grown) {
      targetDescriptor = descriptor;
      grown = true;
      // Deterministic writer race: return the old, under-limit stat after growth.
      // writeFileSync keeps the named file's identity; no symlink swap is needed.
      fs.writeFileSync(file, expanded);
    }
    return checked;
  });
  t.mock.method(fs, 'readSync', (...args) => {
    const count = readSync(...args);
    if (args[0] === targetDescriptor) consumed += count;
    return count;
  });

  // An admitted file changing during the read has a specific stability error.
  assert.throws(() => readJsonFile(file, { root, maxBytes }), { code: 'JSON_FILE_CHANGED' });
  assert.equal(grown, true);
  assert.ok(consumed > 0 && consumed <= observedSize + 1 && consumed <= maxBytes + 1,
    'body reads must remain within the observed size and configured cap after the stale size check');
  assert.equal(fs.readFileSync(file, 'utf8'), expanded, 'refusal must preserve the fixture bytes');
});
