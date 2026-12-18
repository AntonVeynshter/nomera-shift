import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { importUsage, readUsage } from '../src/usage-ledger.mjs';
import { usageSummary } from '../src/usage-service.mjs';
import { estimateEventCost } from '../src/usage-cost.mjs';

const price = { id: 'fixture-price', source: 'fixture:uniform-tariff', provider: 'google', model: 'fixture-model',
  currency: 'USD', effectiveFrom: '2020-01-01T00:00:00Z', mode: 'flat', cacheTreatment: 'uniform-input-rate',
  perMillion: { inputTokens: '1', outputTokens: '2' } };
function setup(t, modality) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-usage-provider-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'data'));
  const input = { responseId: 'fixture-response', modelVersion: 'fixture-model',
    usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10, toolUsePromptTokenCount: 0,
      thoughtsTokenCount: 0, cachedContentTokenCount: 0, totalTokenCount: 110,
      promptTokensDetails: [{ modality, tokenCount: 100 }], candidatesTokensDetails: [{ modality: 'TEXT', tokenCount: 10 }],
      cacheTokensDetails: [], toolUsePromptTokensDetails: [] } };
  fs.writeFileSync(path.join(root, 'data', 'usage.json'), JSON.stringify(input));
  const profile = { projectId: 'provider-test', root, privateRoot: path.join(root, '.nomera-shift'),
    usage: { schemaVersion: 1, allowedRoots: ['data'], prices: [price],
      sources: [{ id: 'one', adapter: 'gemini-api', scopeId: 'fixture', path: 'data/usage.json',
        context: { timestamp: '2026-01-02T03:04:05.000Z', role: 'Café lead' } }] } };
  return { root, profile, database: path.join(root, '.nomera-shift', 'usage', 'ledger.sqlite') };
}

test('known Gemini audio survives normal adapter import and blocks a text-only tariff after persistence', t => {
  const f = setup(t, 'AUDIO');
  assert.equal(importUsage(f.profile, { sourceId: 'one' }).inserted, 1);
  const event = readUsage(f.profile).records[0];
  assert.equal(event.role, 'Café lead');
  assert.equal(event.modality.knownNonText, true);
  assert.equal(event.modality.partitions.prompt.counts.AUDIO, '100');
  assert.equal(event.rawUsage['promptTokensDetails.0.tokenCount'], '100');
  assert.equal(event.metrics.inputTokens.value, '100');
  assert.equal(event.metrics.totalTokens.value, '110');
  assert.equal(estimateEventCost(event, [price]).amount, null);
  assert.equal(estimateEventCost(event, [price]).reason, 'MODALITY_PRICE_REQUIRED');
  const summary = usageSummary(f.profile);
  assert.deepEqual(summary.cost.apiEquivalent, []);
  assert.equal(summary.cost.unpricedRecords, 1);
  assert.equal(importUsage(f.profile, { sourceId: 'one' }).status, 'unchanged');
  assert.equal(readUsage(f.profile).records.length, 1);
});

test('a complete text-only provider breakdown remains a qualified explicit tariff calculation', t => {
  const f = setup(t, 'TEXT');
  importUsage(f.profile, { sourceId: 'one' });
  const event = readUsage(f.profile).records[0];
  assert.equal(event.modality.knownNonText, false);
  assert.equal(event.modality.status, 'complete');
  const cost = estimateEventCost(event, [price]);
  assert.equal(cost.amount, '0.00012');
  assert.equal(cost.basis, 'api-equivalent');
  assert.ok(cost.assumptions.includes('OWNER_SUPPLIED_TARIFF_SCENARIO'));
  assert.equal(usageSummary(f.profile).cost.actual.amount, null);
});

test('legacy Google rows cannot regain missing modality evidence from an unchanged import', t => {
  const f = setup(t, 'AUDIO');
  importUsage(f.profile, { sourceId: 'one' });
  const db = new DatabaseSync(f.database);
  try {
    const row = db.prepare('SELECT id,json FROM records').get();
    const event = JSON.parse(row.json);
    delete event.modality;
    for (const key of Object.keys(event.rawUsage)) if (/TokensDetails\./.test(key)) delete event.rawUsage[key];
    for (const key of ['audioInputTokens', 'audioOutputTokens', 'imageInputTokens', 'imageOutputTokens'])
      event.metrics[key] = { value: null, quality: 'unknown', reason: 'NOT_REPORTED' };
    db.prepare('UPDATE records SET json=? WHERE id=?').run(JSON.stringify(event), row.id);
  } finally { db.close(); }
  assert.equal(importUsage(f.profile, { sourceId: 'one' }).status, 'unchanged');
  const event = readUsage(f.profile).records[0];
  assert.equal(event.modality, undefined);
  const cost = estimateEventCost(event, [price]);
  assert.equal(cost.amount, null);
  assert.equal(cost.reason, 'MODALITY_MAPPING_UNAVAILABLE');
  assert.equal(event.metrics.inputTokens.value, '100');
});
