import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { importUsage, readUsage } from '../src/usage-ledger.mjs';

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const hash = value => createHash('sha256').update(value).digest('hex');
const row = id => JSON.stringify({ id, model: 'test-model', created: 1796551200,
  output: [{ text: 'Ø\u{1f642}' }], usage: { input_tokens: 100, output_tokens: 20 } });
function setup(t, format = 'jsonl') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-usage-bom-')));
  fs.mkdirSync(path.join(root, 'data'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = { projectId: 'bom-fixture', root, privateRoot: path.join(root, '.nomera-shift'),
    usage: { schemaVersion: 1, allowedRoots: ['data'], sources: [
      { id: 'one', adapter: 'openai-api', format, path: 'data/source.json', scopeId: 'test-account' },
    ] } };
  return { profile, source: path.join(root, 'data', 'source.json'),
    database: path.join(root, '.nomera-shift', 'usage', 'ledger.sqlite') };
}
const run = f => importUsage(f.profile, { sourceId: 'one' });
// Only the private synthetic fixture is changed to reproduce saved legacy state.
function legacy(f, edit = () => {}) {
  const db = new DatabaseSync(f.database);
  try {
    const saved = JSON.parse(db.prepare('SELECT json FROM sources WHERE id=?').get('one').json);
    delete saved.byteCheckpointVersion;
    edit(saved);
    db.prepare('UPDATE sources SET json=? WHERE id=?').run(JSON.stringify(saved), 'one');
  } finally { db.close(); }
}

for (const format of ['json', 'jsonl']) test('BOM ' + format + ' uses original byte offset and repeats unchanged', t => {
  const f = setup(t, format);
  const data = Buffer.concat([BOM, Buffer.from(row('one') + (format === 'jsonl' ? '\n' : ''))]);
  fs.writeFileSync(f.source, data);
  const first = run(f);
  assert.equal(first.inserted, 1);
  assert.equal(first.parsedBytes, data.length);
  assert.equal(first.checkpoint.offset, data.length);
  assert.equal(first.coverage.complete, true);
  const again = run(f);
  assert.equal(again.status, 'unchanged');
  assert.equal(again.parsedBytes, 0);
  assert.equal(again.coverage.complete, true);
  assert.equal(readUsage(f.profile).records.length, 1);
  assert.deepEqual(fs.readFileSync(f.source), data);
});

test('BOM JSONL resumes the incomplete Unicode record at its original byte boundary', t => {
  const f = setup(t);
  const firstLine = Buffer.concat([BOM, Buffer.from(row('one') + '\n')]);
  const secondLine = Buffer.from(row('two') + '\n');
  fs.writeFileSync(f.source, Buffer.concat([firstLine, secondLine.subarray(0, 12)]));
  const first = run(f);
  assert.equal(first.inserted, 1);
  assert.equal(first.checkpoint.offset, firstLine.length);
  assert.ok(first.coverage.reasons.includes('INCOMPLETE_TAIL'));
  fs.appendFileSync(f.source, secondLine.subarray(12));
  const second = run(f);
  assert.equal(second.inserted, 1);
  assert.equal(second.duplicates, 0);
  assert.equal(second.parsedBytes, secondLine.length);
  assert.equal(second.checkpoint.offset, firstLine.length + secondLine.length);
  assert.equal(second.coverage.complete, true);
  assert.equal(readUsage(f.profile).records.length, 2);
  assert.equal(run(f).status, 'unchanged');
});

for (const oldZero of [false, true]) test('BOM with an incomplete first record resumes safely; legacy zero=' + oldZero, t => {
  const f = setup(t);
  const data = Buffer.concat([BOM, Buffer.from(row('one') + '\n')]);
  fs.writeFileSync(f.source, data.subarray(0, 15));
  const first = run(f);
  assert.equal(first.inserted, 0);
  assert.equal(first.parsedBytes, BOM.length);
  assert.equal(first.checkpoint.offset, BOM.length);
  if (oldZero) legacy(f, saved => {
    saved.offset = 0;
    saved.prefixSha256 = hash(Buffer.alloc(0));
  });
  fs.appendFileSync(f.source, data.subarray(15));
  const second = run(f);
  assert.equal(second.inserted, 1);
  assert.equal(second.checkpoint.offset, data.length);
  assert.equal(second.coverage.complete, true);
});

test('a BOM newly appended after a legacy non-BOM checkpoint counts only in the new suffix', t => {
  const f = setup(t);
  const firstLine = Buffer.from(row('one') + '\n');
  fs.writeFileSync(f.source, firstLine);
  run(f);
  legacy(f);
  const suffix = Buffer.concat([BOM, Buffer.from(row('two') + '\n')]);
  fs.appendFileSync(f.source, suffix);
  const second = run(f);
  assert.equal(second.inserted, 1);
  assert.equal(second.duplicates, 0);
  assert.equal(second.parsedBytes, suffix.length);
  assert.equal(second.checkpoint.offset, firstLine.length + suffix.length);
  assert.equal(second.coverage.complete, true);
  assert.equal(run(f).status, 'unchanged');
});

for (const leading of [true, false]) test('ambiguous legacy BOM position refuses without changing the ledger; leading=' + leading, t => {
  const f = setup(t);
  const data = leading ? Buffer.concat([BOM, Buffer.from(row('one') + '\n')])
    : Buffer.concat([Buffer.from(row('one') + '\n'), BOM, Buffer.from(row('two') + '\n')]);
  fs.writeFileSync(f.source, data);
  run(f);
  legacy(f, saved => {
    saved.offset = data.length - BOM.length;
    saved.prefixSha256 = hash(data.subarray(0, saved.offset));
    saved.coverage = { ...saved.coverage, complete: false, reasons: ['SOURCE_PARTIAL_RECORD'] };
  });
  const before = fs.readFileSync(f.database);
  assert.throws(() => run(f), error => error.code === 'USAGE_CHECKPOINT_RECONCILIATION_REQUIRED');
  assert.deepEqual(fs.readFileSync(f.database), before);
  assert.deepEqual(fs.readFileSync(f.source), data);
});

test('a legacy incomplete non-BOM source continues without resetting earlier records', t => {
  const f = setup(t);
  const firstLine = Buffer.from(row('one') + '\n'), secondLine = Buffer.from(row('two') + '\n');
  fs.writeFileSync(f.source, Buffer.concat([firstLine, secondLine.subarray(0, 12)]));
  run(f);
  legacy(f);
  fs.appendFileSync(f.source, secondLine.subarray(12));
  const second = run(f);
  assert.equal(second.inserted, 1);
  assert.equal(second.duplicates, 0);
  assert.equal(second.checkpoint.offset, firstLine.length + secondLine.length);
  assert.equal(second.coverage.complete, true);
  assert.equal(readUsage(f.profile).records.length, 2);
});

test('a verified full legacy BOM position can continue without erasing historical diagnostics', t => {
  const f = setup(t);
  fs.writeFileSync(f.source, Buffer.concat([BOM, Buffer.from(row('one') + '\n')]));
  run(f);
  legacy(f, saved => {
    saved.persistentReasons = ['JSONL_RECORD_INVALID'];
    saved.coverage = { ...saved.coverage, complete: false, reasons: ['JSONL_RECORD_INVALID'] };
  });
  fs.appendFileSync(f.source, row('two') + '\n');
  const second = run(f);
  assert.equal(second.inserted, 1);
  assert.equal(second.duplicates, 0);
  assert.equal(second.checkpoint.offset, fs.statSync(f.source).size);
  assert.equal(second.coverage.complete, false);
  assert.ok(second.coverage.reasons.includes('JSONL_RECORD_INVALID'));
  assert.equal(readUsage(f.profile).records.length, 2);
});

test('malformed UTF-8 after a BOM rolls back without advancing the prior checkpoint', t => {
  const f = setup(t);
  fs.writeFileSync(f.source, row('one') + '\n');
  run(f);
  const before = fs.readFileSync(f.database);
  fs.appendFileSync(f.source, Buffer.concat([BOM, Buffer.from([0xc3, 0x28])]));
  assert.throws(() => run(f), error => error.code === 'USAGE_SOURCE_ENCODING');
  assert.deepEqual(fs.readFileSync(f.database), before);
});

test('parser byte claims cannot spend the stripped BOM bytes', t => {
  const f = setup(t, 'json');
  fs.writeFileSync(f.source, Buffer.concat([BOM, Buffer.from(row('one'))]));
  assert.throws(() => importUsage(f.profile, { sourceId: 'one' }, {
    parse: text => ({ events: [], consumedBytes: Buffer.byteLength(text) + 1,
      coverage: { complete: true, reasons: [] }, diagnostics: [] }),
  }), error => error.code === 'USAGE_CHECKPOINT_INVALID');
  const state = readUsage(f.profile);
  assert.equal(state.records.length, 0);
  assert.equal(state.sources[0].lastImportedAt, null);
});
