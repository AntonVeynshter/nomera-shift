import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateEventCost, summarizeCost, validatePriceTable } from '../src/usage-cost.mjs';
import { summarizeUsage } from '../src/usage-report.mjs';

const price = (extra = {}) => ({
  id: 'fixture-rate', provider: 'openai', model: 'fixture-model',
  source: 'fixture:rates-not-real', effectiveFrom: '2026-01-01T00:00:00Z',
  currency: 'USD', mode: 'flat', cacheTreatment: 'uniform-input-rate',
  perMillion: { inputTokens: '1', outputTokens: '1' }, ...extra,
});
const event = (timestamp = '2026-12-06T10:00:00Z') => ({
  id: 'fixture-event', projectId: 'test', provider: 'openai', model: 'fixture-model',
  timestamp, status: 'final', granularity: 'request',
  metrics: { inputTokens: { value: '1000', quality: 'measured' },
    outputTokens: { value: '100', quality: 'measured' } },
});
const view = () => ({
  projectId: 'test', initialized: true, records: [event()], sources: [],
  nextOffset: null, coverage: { complete: true, reasons: [] },
});

test('supplied invalid price ends do not become open-ended tariffs', () => {
  for (const effectiveTo of [0, false, '']) {
    const prices = [price({ effectiveTo })];
    assert.throws(() => validatePriceTable(prices), { code: 'USAGE_PRICE_INVALID' });
    assert.throws(() => estimateEventCost(event(), prices), { code: 'USAGE_PRICE_INVALID' });
  }
});

test('invalid price ends retain the pricing error through summary and report callers', () => {
  for (const effectiveTo of [0, false, '']) {
    const prices = [price({ effectiveTo })];
    assert.throws(() => summarizeCost([event()], prices), { code: 'USAGE_PRICE_INVALID' });
    assert.throws(() => summarizeUsage(view(), { prices }), { code: 'USAGE_PRICE_INVALID' });
  }
});

test('omitted, undefined and null price ends preserve open-ended compatibility', () => {
  for (const extra of [{}, { effectiveTo: undefined }, { effectiveTo: null }]) {
    const prices = [price(extra)];
    const cost = estimateEventCost(event(), prices);
    assert.equal(cost.amount, '0.0011');
    assert.equal(cost.effectiveTo, null);
    const report = summarizeUsage(view(), { prices });
    assert.equal(report.cost.apiEquivalent[0].amount, '0.0011');
    assert.equal(report.cost.actual.amount, null);
  }
});

test('an explicit valid price end keeps the exclusive upper boundary', () => {
  const prices = [price({ effectiveTo: '2026-12-06T10:00:00.000Z' })];
  assert.equal(estimateEventCost(event('2026-12-06T09:59:59.999Z'), prices).amount, '0.0011');
  assert.equal(estimateEventCost(event('2026-12-06T10:00:00.000Z'), prices).reason, 'PRICE_UNAVAILABLE');
  assert.equal(estimateEventCost(event('2026-12-06T10:00:00.001Z'), prices).reason, 'PRICE_UNAVAILABLE');
});

test('malformed and nonpositive price windows preserve the domain error', () => {
  for (const effectiveTo of ['not-a-time', '2026-01-01T00:00:00Z', '2025-12-31T23:59:59Z']) {
    assert.throws(() => validatePriceTable([price({ effectiveTo })]), { code: 'USAGE_PRICE_INVALID' });
  }
});
