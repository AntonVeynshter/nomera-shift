import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { importUsage, readUsage } from '../src/usage-ledger.mjs';
import { ADDITIONAL_METRIC_KEYS, emptyMetrics, metric } from '../src/usage-normalize.mjs';

const fixture = JSON.parse(fs.readFileSync(new URL('./fixtures/usage-f81-schema1.json', import.meta.url), 'utf8'));
const hash = value => createHash('sha256').update(value).digest('hex');
function setup(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-usage-schema-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'data'));
  const source = path.join(root, fixture.source.path);
  fs.writeFileSync(source, fixture.input.map(row => JSON.stringify(row)).join('\n') + '\n');
  const profile = { projectId: 'ledger-test', root, privateRoot: path.join(root, '.nomera-shift'),
    usage: { schemaVersion: 1, allowedRoots: ['data'], sources: [structuredClone(fixture.source)] } };
  assert.equal(importUsage(profile, { sourceId: 'one' }).inserted, 2);
  const database = path.join(root, '.nomera-shift', 'usage', 'ledger.sqlite');
  const db = new DatabaseSync(database);
  try {
    for (const row of fixture.rows) {
      assert.equal(Object.keys(row.event.metrics).length, 28);
      assert.equal(db.prepare('UPDATE records SET json=?,fingerprint=? WHERE id=?')
        .run(JSON.stringify(row.event), row.fingerprint, row.id).changes, 1);
    }
  } finally { db.close(); }
  return { root, profile, source, database };
}

test('published schema-1 counters gain only explicit unknown dimensions during read without database writes', t => {
  const f = setup(t), before = hash(fs.readFileSync(f.database));
  const result = readUsage(f.profile);
  assert.equal(result.records.length, 2);
  for (const row of result.records) for (const key of ADDITIONAL_METRIC_KEYS) {
    assert.deepEqual(row.metrics[key], { value: null, quality: 'unknown', reason: 'METRIC_NOT_IN_SOURCE_SCHEMA' });
  }
  assert.equal(result.records.find(row => row.status === 'final').metrics.outputTokens.value, '3');
  assert.equal(hash(fs.readFileSync(f.database)), before);
  const db = new DatabaseSync(f.database, { readOnly: true });
  try {
    const stored = JSON.parse(db.prepare('SELECT json FROM records LIMIT 1').get().json);
    assert.equal(Object.keys(stored.metrics).length, 28);
  } finally { db.close(); }
});

test('same data from a second source stays duplicate across the published fingerprint schema boundary', t => {
  const f = setup(t);
  const copy = { ...structuredClone(fixture.source), id: 'copy', path: 'data/copy.json' };
  fs.copyFileSync(f.source, path.join(f.root, copy.path));
  f.profile.usage.sources.push(copy);
  const receipt = importUsage(f.profile, { sourceId: copy.id });
  assert.equal(receipt.duplicates, 2);
  assert.equal(receipt.inserted, 0);
  assert.equal(receipt.conflicts, 0);
  assert.equal(readUsage(f.profile).records.length, 2);
});

test('an unfinished legacy observation can advance with additive dimensions still unknown', t => {
  const f = setup(t), next = structuredClone(fixture.input[1]);
  next.response.usage.output_tokens = 2;
  next.response.usage.total_tokens = 12;
  fs.appendFileSync(f.source, JSON.stringify(next) + '\n');
  const receipt = importUsage(f.profile, { sourceId: 'one' });
  assert.equal(receipt.updated, 1);
  assert.equal(receipt.conflicts, 0);
  const value = readUsage(f.profile).records.find(row => row.source.requestId === 'legacy-partial');
  assert.equal(value.metrics.outputTokens.value, '2');
  assert.equal(value.status, 'partial');
  for (const key of ADDITIONAL_METRIC_KEYS) assert.equal(value.metrics[key].value, null);
});

test('a newly asserted measured zero is not silently equated with an absent historical dimension', t => {
  const f = setup(t), old = fixture.rows.find(row => row.event.status === 'final').event;
  const changed = { ...structuredClone(old), metrics: { ...emptyMetrics(), ...old.metrics, providerEntries: metric('0') } };
  const declared = { ...structuredClone(fixture.source), id: 'extra', path: 'data/extra.json', format: 'json' };
  fs.writeFileSync(path.join(f.root, declared.path), '{}');
  f.profile.usage.sources.push(declared);
  const receipt = importUsage(f.profile, { sourceId: declared.id }, { parse: () => ({
    events: [changed], diagnostics: [], coverage: { complete: true, reasons: [], observedRecords: 1, acceptedRecords: 1 },
  }) });
  assert.equal(receipt.conflicts, 1);
  const result = readUsage(f.profile);
  assert.equal(result.excludedRecords, 1);
  assert.equal(result.records.some(row => row.id === old.id), false);
});
