import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUsage } from '../src/usage-normalize.mjs';
import { estimateEventCost, summarizeCost } from '../src/usage-cost.mjs';
import { summarizeUsage, briefUsage, usageSummaryCsv } from '../src/usage-report.mjs';

const counts = { promptTokenCount: 100, candidatesTokenCount: 10, toolUsePromptTokenCount: 0,
  thoughtsTokenCount: 0, cachedContentTokenCount: 0, totalTokenCount: 110 };
const textUsage = { ...counts, promptTokensDetails: [{ modality: 'TEXT', tokenCount: 100 }],
  cacheTokensDetails: [], candidatesTokensDetails: [{ modality: 'TEXT', tokenCount: 10 }], toolUsePromptTokensDetails: [] };
const tariff = (model = 'synthetic-gemini', currency = 'USD', extra = {}) => ({
  id: model + '-' + currency, provider: 'google', model,
  source: 'fixture:conditional-tariff-not-billing', effectiveFrom: '2026-01-01T00:00:00Z',
  currency, mode: 'flat', cacheTreatment: 'uniform-input-rate',
  perMillion: { inputTokens: '1', outputTokens: '2' }, ...extra });
function event(id, raw = counts, extra = {}) {
  const normalized = normalizeUsage('google', raw);
  return { id, provider: 'google', model: 'synthetic-gemini', timestamp: '2026-12-06T00:00:00Z',
    status: 'final', metrics: normalized.metrics, modality: normalized.modality, ...extra };
}
const view = records => ({ projectId: 'qualification-fixture', initialized: true,
  coverage: { complete: true, reasons: [] }, sources: [], records });
const conditions = ['MODALITY_BREAKDOWN_INCOMPLETE', 'OWNER_SUPPLIED_TARIFF_SCENARIO', 'SERVED_TIER_UNKNOWN'];
function decodeCsv(text) {
  const rows = []; let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\r' && text[i + 1] === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; i++; }
    else cell += c;
  }
  assert.equal(quoted, false);
  assert.deepEqual(row, []);
  assert.equal(cell, '');
  const header = rows.shift();
  for (const cells of rows) assert.equal(cells.length, header.length);
  return { header, rows: rows.map(cells => Object.fromEntries(header.map((name, i) => [name, cells[i]]))) };
}

test('existing conditional modality cost retains qualifications through full report, brief and CSV', () => {
  assert.deepEqual(normalizeUsage('google', counts).warnings, []);
  const record = event('partial'), prices = [tariff()], leaf = estimateEventCost(record, prices);
  assert.equal(leaf.amount, '0.00012');
  assert.deepEqual([...leaf.assumptions].sort(), conditions);
  const report = summarizeUsage(view([record]), { prices });
  const before = JSON.stringify(report);
  assert.equal(report.cost.apiEquivalent[0].amount, '0.00012');
  assert.deepEqual(report.cost.apiEquivalent[0].assumptions, conditions);
  assert.equal(report.cost.actual.amount, null);
  assert.equal(report.coverage.complete, true);
  const brief = briefUsage(report);
  assert.equal(brief.cost.apiEquivalent[0].amount, '0.00012');
  assert.deepEqual(brief.cost.apiEquivalent[0].assumptions, conditions);
  const csv = decodeCsv(usageSummaryCsv(report));
  assert.deepEqual(csv.header, ['kind','projectId','groupBy','group','metric','unit','measured','estimated',
    'unknownRecords','records','coverageComplete','coverageReasons','scope','groupKind','omittedGroups']);
  const cost = csv.rows.find(row => row.kind === 'cost' && row.metric === 'apiEquivalent');
  assert.equal(cost.unit, 'USD'); assert.equal(cost.estimated, '0.00012'); assert.equal(cost.measured, '');
  assert.equal(cost.groupKind, 'aggregate'); assert.equal(cost.group, 'all'); assert.equal(cost.groupBy, '');
  assert.equal(cost.omittedGroups, '0'); assert.equal(cost.coverageComplete, 'true');
  assert.ok(cost.scope.startsWith(report.scope));
  for (const condition of conditions) assert.ok(cost.scope.includes(condition), condition);
  for (const row of csv.rows.filter(row => row.metric !== 'apiEquivalent')) assert.equal(row.scope, report.scope);
  assert.equal(JSON.stringify(report), before);
});

test('conditions are deduplicated by currency without changing exact amounts, count quality or unpriced reasons', () => {
  const usd = event('usd'), estimated = event('usd-estimated');
  estimated.metrics.inputTokens = { ...estimated.metrics.inputTokens, quality: 'estimated' };
  const eur = event('eur', textUsage, { model: 'euro-model', serviceTier: 'standard' });
  const unpriced = event('unpriced', counts, { model: 'no-tariff' });
  const prices = [tariff(), tariff('euro-model', 'EUR', { serviceTier: 'standard',
    perMillion: { inputTokens: '3', outputTokens: '6' } })];
  const records = [usd, eur, estimated, unpriced], result = summarizeCost(records, prices);
  assert.deepEqual(result.apiEquivalent.map(row => [row.currency, row.amount]), [['EUR','0.00036'],['USD','0.00024']]);
  assert.deepEqual(result.apiEquivalent[0].assumptions, ['OWNER_SUPPLIED_TARIFF_SCENARIO']);
  assert.deepEqual(result.apiEquivalent[1].assumptions, conditions);
  assert.equal(result.apiEquivalent[0].records, 1); assert.equal(result.apiEquivalent[0].estimatedCountRecords, 0);
  assert.equal(result.apiEquivalent[1].records, 2); assert.equal(result.apiEquivalent[1].estimatedCountRecords, 1);
  assert.deepEqual(result.apiEquivalent[1].priceIds, ['synthetic-gemini-USD']);
  assert.equal(result.unpricedRecords, 1); assert.deepEqual(result.reasons, { PRICE_UNAVAILABLE: 1 });
  assert.equal(result.actual.amount, null);
  assert.deepEqual(summarizeCost([...records].reverse(), prices), result);
});

test('a priced zero retains the assumptions that qualify its calculation', () => {
  const record = event('zero', Object.fromEntries(Object.keys(counts).map(key => [key, 0])));
  const leaf = estimateEventCost(record, [tariff()]), result = summarizeCost([record], [tariff()]);
  assert.equal(leaf.amount, '0'); assert.equal(result.apiEquivalent[0].amount, '0');
  assert.equal(result.apiEquivalent[0].records, 1);
  assert.deepEqual(result.apiEquivalent[0].assumptions, [...leaf.assumptions].sort());
  assert.ok(result.apiEquivalent[0].assumptions.includes('OWNER_SUPPLIED_TARIFF_SCENARIO'));
  assert.equal(result.unpricedRecords, 0);
});

test('legacy summaries without tariff conditions keep unknown distinct from an explicitly empty list', () => {
  const report = summarizeUsage(view([event('legacy')]), { prices: [tariff()] });
  delete report.cost.apiEquivalent[0].assumptions;
  assert.equal(briefUsage(report).cost.apiEquivalent[0].assumptions, null);
  let row = decodeCsv(usageSummaryCsv(report)).rows.find(row => row.metric === 'apiEquivalent');
  assert.match(row.scope, /Tariff assumptions: \(unknown\)/);
  report.cost.apiEquivalent[0].assumptions = [];
  assert.deepEqual(briefUsage(report).cost.apiEquivalent[0].assumptions, []);
  row = decodeCsv(usageSummaryCsv(report)).rows.find(row => row.metric === 'apiEquivalent');
  assert.match(row.scope, /Tariff assumptions: \(none declared\)/);
});

test('three displayed conditional currencies retain qualifications within the existing brief budget', () => {
  const currencies = ['EUR', 'GBP', 'USD'];
  const records = currencies.map(currency => event(currency, counts, { model: currency + '-model' }));
  const prices = currencies.map(currency => tariff(currency + '-model', currency));
  const brief = briefUsage(summarizeUsage(view(records), { prices }));
  assert.equal(brief.cost.apiEquivalent.length, 3);
  for (const row of brief.cost.apiEquivalent) assert.deepEqual(row.assumptions, conditions);
  assert.ok(Buffer.byteLength(JSON.stringify(brief)) < 2048);
});
