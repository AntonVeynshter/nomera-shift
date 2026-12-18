import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { importUsage, readUsage } from '../src/usage-ledger.mjs';

function entry(revision, output = 100) {
  return { type: 'response.completed', ...(revision === null ? {} : { sequence_number: revision }),
    response: { id: 'one-request', model: 'fixture-model', created_at: 1767323045,
      usage: { input_tokens: 10, output_tokens: output, total_tokens: 10 + output,
        input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } };
}
function setup(t, records) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-usage-revision-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'data'));
  const source = path.join(root, 'data', 'source.jsonl');
  fs.writeFileSync(source, records.map(row => JSON.stringify(row)).join('\n') + '\n');
  const profile = { projectId: 'revision-test', root, privateRoot: path.join(root, '.nomera-shift'),
    usage: { schemaVersion: 1, allowedRoots: ['data'],
      sources: [{ id: 'one', adapter: 'openai-api', path: 'data/source.jsonl', format: 'jsonl', scopeId: 'fixture',
        context: { sessionId: 'fixture-session', phase: 'testing' } }] } };
  return { root, profile, source };
}
function current(profile) {
  const result = readUsage(profile);
  assert.equal(result.records.length, 1);
  assert.equal(result.conflicts, 0);
  assert.equal(result.records[0].metrics.modelCalls.value, '1');
  return result.records[0];
}

test('same-value higher revision retains ordering before a stale lower correction in one import', t => {
  const f = setup(t, [entry(1), entry(3), entry(2, 90)]);
  importUsage(f.profile, { sourceId: 'one' });
  assert.equal(current(f.profile).revision, '3');
  assert.equal(current(f.profile).metrics.outputTokens.value, '100');
});

test('same-value higher revision from a copied source retains the original event attribution', t => {
  const f = setup(t, [entry(1)]);
  importUsage(f.profile, { sourceId: 'one' });
  fs.writeFileSync(path.join(f.root, 'data', 'copy.jsonl'), JSON.stringify(entry(3)) + '\n');
  f.profile.usage.sources.push({ ...f.profile.usage.sources[0], id: 'copy', path: 'data/copy.jsonl' });
  const copied = importUsage(f.profile, { sourceId: 'copy' });
  assert.equal(copied.duplicates, 1);
  assert.equal(current(f.profile).source.sourceId, 'one');
  fs.appendFileSync(f.source, JSON.stringify(entry(2, 90)) + '\n');
  importUsage(f.profile, { sourceId: 'one' });
  assert.equal(current(f.profile).revision, '3');
  assert.equal(current(f.profile).metrics.outputTokens.value, '100');
});

test('a same-value observation can establish a previously unknown revision without losing its ordering', t => {
  const f = setup(t, [entry(null), entry(3), entry(2, 90)]);
  importUsage(f.profile, { sourceId: 'one' });
  assert.equal(current(f.profile).revision, '3');
  assert.equal(current(f.profile).metrics.outputTokens.value, '100');
});

test('an older same-value duplicate cannot lower the watermark, while a genuine later correction remains applicable', t => {
  const f = setup(t, [entry(3), entry(1), entry(2, 90), entry(4, 95)]);
  importUsage(f.profile, { sourceId: 'one' });
  assert.equal(current(f.profile).revision, '4');
  assert.equal(current(f.profile).metrics.outputTokens.value, '95');
});
