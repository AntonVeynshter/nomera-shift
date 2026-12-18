import test from 'node:test';
import assert from 'node:assert/strict';
import { validatePriceTable, estimateEventCost, summarizeCost } from '../src/usage-cost.mjs';
import { summarizeUsage } from '../src/usage-report.mjs';

const measured = value => ({ value: String(value), quality: 'measured' });
const event = (provider = 'anthropic', extra = {}) => ({
  id: 'ttl-event', provider, model: 'fixture-model', status: 'final',
  timestamp: '2026-12-01T00:00:00Z',
  metrics: {
    inputTokens: measured(1100), uncachedInputTokens: measured(400),
    cacheReadTokens: measured(600), cacheWriteTokens: measured(100), outputTokens: measured(200),
    ...extra,
  },
});
const price = (provider = 'anthropic', extra = {}) => ({
  id: 'ttl-price', provider, model: 'fixture-model', source: 'fixture:not-real-rates',
  effectiveFrom: '2026-01-01T00:00:00Z', currency: 'USD',
  mode: 'split-cache-ttl',
  perMillion: { uncachedInputTokens: '3', cacheReadTokens: '0.3', outputTokens: '15' },
  ...extra,
});
function rejectsPrice(row) {
  assert.throws(() => validatePriceTable([row]), { code: 'USAGE_PRICE_INVALID' });
  assert.throws(() => estimateEventCost(event(row.provider), [row]), { code: 'USAGE_PRICE_INVALID' });
  assert.throws(() => summarizeCost([], [row]), { code: 'USAGE_PRICE_INVALID' });
  assert.throws(() => summarizeUsage({
    projectId: 'ttl-fixture', initialized: true, records: [],
    coverage: { complete: true, reasons: [] },
  }, { prices: [row] }), { code: 'USAGE_PRICE_INVALID' });
}

test('unsupported provider names cannot supply an inherited TTL tariff schema', () => {
  for (const provider of ['constructor', 'toString', '__proto__', 'hasOwnProperty', 'valueOf', 'fixture-provider'])
    rejectsPrice(JSON.parse(JSON.stringify(price(provider))));
});

test('a supplied cache-write TTL must be a string, without array or object coercion', () => {
  for (const cacheWriteTtl of [['5m'], ['1h'], [], {}, null, 0, false])
    rejectsPrice(JSON.parse(JSON.stringify(price('anthropic', {
      mode: 'split-cache', cacheWriteTtl,
      perMillion: { uncachedInputTokens: '3', cacheReadTokens: '0.3', cacheWriteTokens: '3.75', outputTokens: '15' },
    }))));
});

test('both supported disjoint TTL schemas keep their exact amounts and partition checks', () => {
  for (const [provider, short, long] of [
    ['anthropic', 'cacheWrite5mTokens', 'cacheWrite1hTokens'],
    ['openai', 'cacheWrite30mTokens', 'cacheWrite12hTokens'],
  ]) {
    const row = price(provider);
    row.perMillion[short] = '3.75';
    row.perMillion[long] = '6';
    const value = estimateEventCost(event(provider, { [short]: measured(40), [long]: measured(60) }), [row]);
    assert.equal(value.amount, '0.00489');
    assert.equal(value.countQuality, 'measured');
    assert.equal(value.basis, 'api-equivalent');
    assert.equal(estimateEventCost(event(provider, { [short]: measured(40), [long]: measured(50) }), [row]).reason,
      'CACHE_TTL_PARTITION_UNVERIFIED');
  }
});

test('supported scalar TTL choices keep ordinary split-cache pricing', () => {
  for (const [provider, ttl, field, other] of [
    ['anthropic', '5m', 'cacheWrite5mTokens', 'cacheWrite1hTokens'],
    ['anthropic', '1h', 'cacheWrite1hTokens', 'cacheWrite5mTokens'],
    ['openai', '30m', 'cacheWrite30mTokens', 'cacheWrite12hTokens'],
    ['openai', '12h', 'cacheWrite12hTokens', 'cacheWrite30mTokens'],
  ]) {
    const row = price(provider, { mode: 'split-cache', cacheWriteTtl: ttl,
      perMillion: { uncachedInputTokens: '3', cacheReadTokens: '0.3', cacheWriteTokens: '3.75', outputTokens: '15' } });
    assert.equal(estimateEventCost(event(provider, { [field]: measured(100), [other]: measured(0) }), [row]).amount,
      '0.004755');
  }
});

test('providers without a TTL schema retain flat and generic split-cache tariffs', () => {
  for (const provider of ['fixture-provider', 'constructor', 'toString']) {
    const flat = price(provider, { mode: 'flat', cacheTreatment: 'uniform-input-rate',
      perMillion: { inputTokens: '1', outputTokens: '2' } });
    assert.equal(estimateEventCost(event(provider), [flat]).amount, '0.0015');
    const split = price(provider, { mode: 'split-cache',
      perMillion: { uncachedInputTokens: '3', cacheReadTokens: '0.3', cacheWriteTokens: '3.75', outputTokens: '15' } });
    assert.equal(estimateEventCost(event(provider), [split]).amount, '0.004755');
  }
});
