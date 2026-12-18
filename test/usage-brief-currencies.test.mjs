import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUsage } from '../src/usage-normalize.mjs';
import { summarizeUsage, briefUsage, usageSummaryCsv } from '../src/usage-report.mjs';
import { boundedUsageBrief } from '../src/usage-service.mjs';

const currencyOrder = ['USD', 'EUR', 'GBP', 'JPY', 'CAD', 'CHF', 'AUD', 'NZD'];
const counts = { promptTokenCount: 100, candidatesTokenCount: 10, toolUsePromptTokenCount: 0,
  thoughtsTokenCount: 0, cachedContentTokenCount: 0, totalTokenCount: 110 };

function reportFor(currencies, { zeroCurrency } = {}) {
  const records = currencies.map(currency => {
    const raw = currency === zeroCurrency
      ? Object.fromEntries(Object.keys(counts).map(key => [key, 0])) : counts;
    const normalized = normalizeUsage('google', raw);
    return { id: 'brief-' + currency, provider: 'google', model: 'brief-' + currency,
      timestamp: '2026-12-06T00:00:00Z', status: 'final',
      metrics: normalized.metrics, modality: normalized.modality };
  });
  const prices = currencies.map(currency => ({ id: 'brief-' + currency,
    provider: 'google', model: 'brief-' + currency,
    source: 'fixture:conditional-tariff-not-billing', effectiveFrom: '2026-01-01T00:00:00Z',
    currency, mode: 'flat', cacheTreatment: 'uniform-input-rate',
    perMillion: { inputTokens: '1', outputTokens: '2' } }));
  return summarizeUsage({ projectId: 'brief-currencies', initialized: true,
    coverage: { complete: true, reasons: [] }, sources: [], records }, { prices });
}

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

function expectedVisible(report) {
  return report.cost.apiEquivalent.slice(0, 3).map(({ currency, amount, assumptions }) =>
    ({ currency, amount, assumptions }));
}

for (const bucketCount of [0, 1, 3, 4, 8]) {
  test('brief discloses omitted currencies for ' + bucketCount + ' complete buckets', () => {
    const report = reportFor(currencyOrder.slice(0, bucketCount));
    const before = JSON.stringify(report), csvBefore = usageSummaryCsv(report);
    const csv = decodeCsv(csvBefore);
    assert.equal(report.coverage.complete, true);
    assert.equal(report.cost.apiEquivalent.length, bucketCount);
    assert.equal(report.cost.actual.amount, null);
    const brief = briefUsage(report);
    assert.equal(brief.cost.omittedCurrencies, Math.max(0, bucketCount - 3));
    assert.deepEqual(brief.cost.apiEquivalent, expectedVisible(report));
    assert.equal(brief.cost.actual, null);
    for (const bucket of report.cost.apiEquivalent) {
      assert.equal(bucket.amount, '0.00012');
      assert.ok(bucket.assumptions.includes('OWNER_SUPPLIED_TARIFF_SCENARIO'));
      assert.ok(csv.rows.some(row => row.kind === 'cost' && row.metric === 'apiEquivalent'
        && row.unit === bucket.currency && row.estimated === bucket.amount && row.measured === ''));
    }
    assert.equal(JSON.stringify(report), before);
    assert.equal(usageSummaryCsv(report), csvBefore);
  });
}

test('zero-priced retained and omitted currencies remain real buckets', () => {
  for (const zeroCurrency of ['CAD', 'USD']) {
    const report = reportFor(['USD', 'EUR', 'GBP', 'CAD'], { zeroCurrency });
    const zero = report.cost.apiEquivalent.find(bucket => bucket.currency === zeroCurrency);
    assert.equal(zero.amount, '0');
    assert.equal(zero.records, 1);
    const brief = briefUsage(report);
    assert.equal(brief.cost.omittedCurrencies, 1);
    assert.deepEqual(brief.cost.apiEquivalent, expectedVisible(report));
    if (zeroCurrency === 'CAD') {
      assert.equal(brief.cost.apiEquivalent[0].amount, '0');
    } else {
      assert.equal(brief.cost.apiEquivalent.some(bucket => bucket.currency === 'USD'), false);
    }
  }
});

test('omission disclosure preserves unknown versus empty tariff qualifications', () => {
  const report = reportFor(currencyOrder.slice(0, 4));
  delete report.cost.apiEquivalent[0].assumptions;
  report.cost.apiEquivalent[1].assumptions = [];
  const brief = briefUsage(report);
  assert.equal(brief.cost.omittedCurrencies, 1);
  assert.equal(brief.cost.apiEquivalent[0].assumptions, null);
  assert.deepEqual(brief.cost.apiEquivalent[1].assumptions, []);
  assert.deepEqual(brief.cost.apiEquivalent[2].assumptions, report.cost.apiEquivalent[2].assumptions);
  assert.equal(brief.cost.actual, null);
});

for (const maxBytes of [2048, 1280, 1050, 850]) {
  test('bounded brief preserves disclosure or explicit whole-cost fallback at ' + maxBytes + ' bytes', () => {
    const report = reportFor(currencyOrder.slice(0, 4));
    const before = JSON.stringify(report);
    const brief = boundedUsageBrief(report, { maxBytes });
    assert.ok(Buffer.byteLength(JSON.stringify(brief) + '\n') <= maxBytes);
    assert.equal(brief.cost.actual, null);
    if (Array.isArray(brief.cost.apiEquivalent)) {
      assert.deepEqual(brief.cost.apiEquivalent, expectedVisible(report));
      assert.equal(brief.cost.omittedCurrencies, 1);
      assert.equal(Object.hasOwn(brief.cost, 'detailsRequired'), false);
    } else {
      assert.equal(brief.cost.detailsRequired, true);
      assert.equal(Object.hasOwn(brief.cost, 'apiEquivalent'), false);
      assert.equal(Object.hasOwn(brief.cost, 'omittedCurrencies'), false);
    }
    if (maxBytes === 2048) assert.equal(brief.cost.apiEquivalent.length, 3);
    if (maxBytes === 850) assert.equal(brief.cost.detailsRequired, true);
    assert.equal(JSON.stringify(report), before);
  });
}
