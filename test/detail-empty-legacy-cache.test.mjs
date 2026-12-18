import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { detailWriter, readDetailPage } from '../src/format.mjs';
import { cleanupDetails, DETAIL_LIFETIME_MS, MAX_DETAIL_BYTES } from '../src/detail-retention.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'shift-empty-legacy-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const privateRoot = path.join(root, '.nomera-shift'), directory = path.join(privateRoot, 'details');
  const legacy = path.join(privateRoot, 'details-index'), index = path.join(legacy, 'sha256-v1');
  fs.mkdirSync(directory, { recursive: true });
  return { root, privateRoot, directory, legacy, index, projectId: 'empty-legacy-test' };
}
function sparse(file, bytes) {
  const descriptor = fs.openSync(file, 'wx');
  try { fs.ftruncateSync(descriptor, bytes); } finally { fs.closeSync(descriptor); }
}
function oldPayloadStats(t, files) {
  const original = fs.lstatSync;
  let calls = 0;
  t.mock.method(fs, 'lstatSync', function (file, ...args) {
    if (files.has(file)) calls++;
    return original.call(fs, file, ...args);
  });
  return () => calls;
}

for (const shape of ['root', 'sha256-v1']) test(
  'empty legacy ' + shape + ' permits warm publication without revisiting retained payloads', t => {
    const p = fixture(t);
    fs.mkdirSync(shape === 'root' ? p.legacy : p.index, { recursive: true });
    const retained = new Set();
    for (let i = 0; i < 64; i++) {
      const file = path.join(p.directory, randomUUID() + '.json');
      fs.writeFileSync(file, JSON.stringify({ sequence: i }) + '\n');
      retained.add(file);
    }
    const write = detailWriter(p), first = write({ first: true });
    const count = oldPayloadStats(t, retained);
    const second = write({ second: true }), third = write({ third: true });
    assert.equal(count(), 0, 'Warm publication must not rescan all retained payloads after legacy cleanup.');
    assert.deepEqual(JSON.parse(readDetailPage(p, first).chunk), { first: true });
    assert.deepEqual(JSON.parse(readDetailPage(p, second).chunk), { second: true });
    assert.deepEqual(JSON.parse(readDetailPage(p, third).chunk), { third: true });
    assert.equal(fs.readdirSync(p.directory).length, 67);
  });

test('a legacy index appearing after warm publication still enters quota eviction', t => {
  const p = fixture(t);
  fs.mkdirSync(p.index, { recursive: true });
  const write = detailWriter(p), first = write({ first: true });
  const index = path.join(p.index, 'detail-' + 'a'.repeat(64) + '.json');
  sparse(index, MAX_DETAIL_BYTES);
  const old = new Date(Date.now() - 5000);
  fs.utimesSync(index, old, old);
  const second = write({ second: true });
  assert.equal(fs.existsSync(index), false, 'A newly introduced legacy index must be included in quota accounting.');
  assert.deepEqual(JSON.parse(readDetailPage(p, first).chunk), { first: true });
  assert.deepEqual(JSON.parse(readDetailPage(p, second).chunk), { second: true });
});

for (const shape of ['root-file', 'root-entry', 'index-entry', 'unknown-directory']) test(
  'unexpected legacy ' + shape + ' invalidates warm quota accounting and is preserved', t => {
    const p = fixture(t);
    fs.mkdirSync(p.index, { recursive: true });
    const write = detailWriter(p);
    write({ prime: true });
    let obstruction;
    if (shape === 'root-file') {
      fs.rmdirSync(p.index); fs.rmdirSync(p.legacy); obstruction = p.legacy;
    } else if (shape === 'root-entry') obstruction = path.join(p.legacy, 'foreign.bin');
    else if (shape === 'index-entry') obstruction = path.join(p.index, 'foreign.bin');
    else {
      const nested = path.join(p.index, 'unrelated');
      fs.mkdirSync(nested);
      obstruction = path.join(nested, 'foreign.bin');
    }
    sparse(obstruction, MAX_DETAIL_BYTES);
    assert.throws(() => write({ after: true }), { code: 'DETAIL_QUOTA_EXCEEDED' });
    assert.equal(fs.lstatSync(obstruction).size, MAX_DETAIL_BYTES);
    assert.equal(fs.readdirSync(p.directory).length, 0, 'No over-quota result may be published.');
  });

test('shared cleanup of the last legacy index restores warm publication', t => {
  const p = fixture(t);
  fs.mkdirSync(p.index, { recursive: true });
  const index = path.join(p.index, 'detail-' + 'b'.repeat(64) + '.json');
  fs.writeFileSync(index, '{}\n');
  const old = new Date(Date.now() - DETAIL_LIFETIME_MS - 1000);
  fs.utimesSync(index, old, old);
  const write = detailWriter(p), first = write({ retained: true });
  assert.equal(cleanupDetails(p).removed, 1);
  assert.deepEqual(fs.readdirSync(p.index), []);
  write({ primeAfterCleanup: true });
  const retained = new Set([path.join(p.directory, first.slice(8) + '.json')]);
  const count = oldPayloadStats(t, retained);
  write({ warmAfterCleanup: true });
  assert.equal(count(), 0, 'The surviving empty index directories must not force another inventory.');
  assert.deepEqual(JSON.parse(readDetailPage(p, first).chunk), { retained: true });
});

// The ledger never reads the legacy root on the warm path; a replacement of
// that root changes its identity and forces one full inventory.
test('a replaced legacy root invalidates the durable ledger and is counted', t => {
  const p = fixture(t);
  fs.mkdirSync(p.index, { recursive: true });
  const write = detailWriter(p), first = write({ retained: true });
  fs.renameSync(p.legacy, p.legacy + '-replaced');
  fs.mkdirSync(p.index, { recursive: true });
  fs.writeFileSync(path.join(p.legacy, 'foreign.json'), '{}\n');
  const original = fs.readdirSync;
  let listed = 0;
  t.mock.method(fs, 'readdirSync', function (directory, ...args) {
    if (directory === p.legacy) listed++;
    return original.call(fs, directory, ...args);
  });
  const second = write({ afterReplacement: true });
  assert.equal(listed, 1, 'The replaced legacy root must be inventoried once.');
  listed = 0;
  write({ warmAgain: true });
  assert.equal(listed, 0);
  t.mock.restoreAll();
  assert.equal(fs.readFileSync(path.join(p.legacy, 'foreign.json'), 'utf8'), '{}\n');
  assert.deepEqual(JSON.parse(readDetailPage(p, first).chunk), { retained: true });
  assert.deepEqual(JSON.parse(readDetailPage(p, second).chunk), { afterReplacement: true });
});
