import { requireValue } from './errors.mjs';
import { normalizeUsageTime } from './usage-time.mjs';
import { sanitizeUsageModality } from './usage-normalize.mjs';

// Explicit local tariff scenarios only; no network, credentials or billing API.
const SCALE = 15;
const units = 10n ** BigInt(SCALE);
const decimal = /^(0|[1-9][0-9]*)(?:\.([0-9]{1,15}))?$/;
const ttlMetrics = { __proto__: null, anthropic: { '5m': 'cacheWrite5mTokens', '1h': 'cacheWrite1hTokens' },
  openai: { '30m': 'cacheWrite30mTokens', '12h': 'cacheWrite12hTokens' } };
function amountUnits(value, maxDecimals = SCALE) {
  requireValue(typeof value === 'string' && value.length <= (maxDecimals === 9 ? 128 : 320) && decimal.test(value),
    'USAGE_PRICE_INVALID', 'Money must be a nonnegative decimal string.');
  const [whole, fraction = ''] = value.split('.');
  requireValue(fraction.length <= maxDecimals, 'USAGE_PRICE_INVALID', 'Price precision exceeds the declared scale.');
  return BigInt(whole) * units + BigInt(fraction.padEnd(SCALE, '0'));
}
function formatAmount(value) {
  const whole = value / units, remainder = (value % units).toString().padStart(SCALE, '0').replace(/0+$/, '');
  return String(whole) + (remainder ? '.' + remainder : '');
}
const missing = reason => ({ basis: 'api-equivalent', amount: null, currency: null, reason });
const tokenCount = field => field?.value != null && ['measured', 'estimated'].includes(field.quality) &&
  typeof field.value === 'string' && /^(0|[1-9][0-9]*)$/.test(field.value) && field.value.length <= 128 ? BigInt(field.value) : null;
const date = value => normalizeUsageTime(value)!==null;
export function validatePriceTable(prices = []) {
  requireValue(Array.isArray(prices) && prices.length <= 256, 'USAGE_PRICE_INVALID', 'Prices must be a bounded explicit array.');
  const ids = new Set();
  for (const price of prices) {
    requireValue(price && typeof price === 'object' && !Array.isArray(price), 'USAGE_PRICE_INVALID', 'Invalid price row.');
    for (const key of ['id', 'provider', 'model', 'source', 'effectiveFrom', 'currency'])
      requireValue(typeof price[key] === 'string' && price[key].length > 0 && price[key].length <= 512 && !/[\u0000-\u001f]/.test(price[key]),
        'USAGE_PRICE_INVALID', 'Each price needs identity, source, effective time and currency.');
    requireValue(!ids.has(price.id), 'USAGE_PRICE_INVALID', 'Price identifiers must be unique.');
    ids.add(price.id);
    requireValue(/^[A-Z]{3}$/.test(price.currency) && date(price.effectiveFrom) &&
      (price.effectiveTo == null || (date(price.effectiveTo) && Date.parse(price.effectiveTo) > Date.parse(price.effectiveFrom))),
    'USAGE_PRICE_INVALID', 'Price currency or validity window is invalid.');
    requireValue(price.serviceTier === undefined || (typeof price.serviceTier === 'string' && price.serviceTier.length <= 128),
      'USAGE_PRICE_INVALID', 'Invalid declared service tier.');
    requireValue(['flat', 'split-cache', 'split-cache-ttl'].includes(price.mode), 'USAGE_PRICE_INVALID', 'Declare the pricing mode.');
    if (price.mode === 'flat') requireValue(price.cacheTreatment === 'uniform-input-rate',
      'USAGE_PRICE_INVALID', 'Flat pricing requires an explicit uniform input tariff scenario.');
    const ttl = ttlMetrics[price.provider];
    if (price.cacheWriteTtl !== undefined) requireValue(typeof price.cacheWriteTtl === 'string' && ttl && Object.hasOwn(ttl, price.cacheWriteTtl),
      'USAGE_PRICE_INVALID', 'Unsupported cache write TTL.');
    if (price.mode === 'split-cache-ttl') requireValue(ttl, 'USAGE_PRICE_INVALID', 'No supported TTL schema for this provider.');
    const keys = price.mode === 'flat' ? ['inputTokens', 'outputTokens'] :
      ['uncachedInputTokens', 'cacheReadTokens', 'outputTokens', ...(price.mode === 'split-cache' ? ['cacheWriteTokens'] : Object.values(ttl))];
    requireValue(price.perMillion && !Array.isArray(price.perMillion) && Object.keys(price.perMillion).every(k => keys.includes(k)) &&
      keys.every(k => Object.hasOwn(price.perMillion, k)), 'USAGE_PRICE_INVALID', 'Price components must be complete and disjoint.');
    for (const key of keys) amountUnits(price.perMillion[key], 9);
  }
  return prices;
}
function calculate(event, prices) {
  if (!event.timestamp || !date(event.timestamp)) return missing('EVENT_TIME_UNKNOWN');
  if (event.status === 'partial' && !event.source?.estimator) return missing('PARTIAL_USAGE');
  const at = Date.parse(event.timestamp);
  const candidates = prices.filter(p => p.provider === event.provider && p.model === event.model &&
    at >= Date.parse(p.effectiveFrom) && (!p.effectiveTo || at < Date.parse(p.effectiveTo)) &&
    (p.serviceTier === undefined || p.serviceTier === event.serviceTier));
  if (candidates.length !== 1) return missing(candidates.length ? 'AMBIGUOUS_PRICE' : 'PRICE_UNAVAILABLE');
  const price = candidates[0], metric = event.metrics || {};
  if (event.serviceTier && price.serviceTier === undefined) return missing('PRICE_TIER_UNVERIFIED');
  const modality = event.provider === 'google' ? sanitizeUsageModality(event.modality, metric) : null;
  if (event.provider === 'google') {
    // Older rows discarded Google's modality arrays. Their absence cannot establish text usage.
    if (!modality) return missing('MODALITY_MAPPING_UNAVAILABLE');
    if (modality.status === 'invalid') return missing('MODALITY_BREAKDOWN_INVALID');
    if (modality.knownNonText === true) return missing('MODALITY_PRICE_REQUIRED');
    if (modality.reasons.includes('MODALITY_UNSPECIFIED')) return missing('MODALITY_BREAKDOWN_UNVERIFIED');
  }
  if (['audioInputTokens', 'audioOutputTokens', 'imageInputTokens', 'imageOutputTokens'].some(k => (tokenCount(metric[k]) || 0n) > 0n))
    return missing('MODALITY_PRICE_REQUIRED');
  const components = Object.keys(price.perMillion), counts = {};
  const write = tokenCount(metric.cacheWriteTokens), ttl = ttlMetrics[event.provider];
  for (const key of components) counts[key] = tokenCount(metric[key]);
  if (price.mode !== 'flat') {
    const input = tokenCount(metric.inputTokens), uncached = tokenCount(metric.uncachedInputTokens), read = tokenCount(metric.cacheReadTokens);
    if ([input, uncached, read, write].includes(null)) return missing('TOKEN_COMPONENT_UNKNOWN');
    if (input !== uncached + read + write) return missing('INPUT_PARTITION_UNVERIFIED');
    if (price.mode === 'split-cache-ttl') {
      // A measured zero write total proves every disjoint write component zero.
      if (write === 0n) {
        if (Object.values(ttl).some(key => (counts[key] || 0n) > 0n)) return missing('CACHE_TTL_PARTITION_UNVERIFIED');
        for (const key of Object.values(ttl)) if (counts[key] === null) counts[key] = 0n;
      }
      if (Object.values(ttl).some(key => counts[key] === null)) return missing('CACHE_TTL_UNKNOWN');
      if (Object.values(ttl).reduce((sum, key) => sum + counts[key], 0n) !== write) return missing('CACHE_TTL_PARTITION_UNVERIFIED');
    } else if (write > 0n && ttl) {
      const expected = ttl[price.cacheWriteTtl];
      if (!expected || tokenCount(metric[expected]) !== write) return missing('CACHE_TTL_RATE_REQUIRED');
      if (Object.values(ttl).some(key => key !== expected && (tokenCount(metric[key]) || 0n) > 0n))
        return missing('MIXED_CACHE_TTL_RATES_REQUIRED');
    }
  }
  if (components.some(k => counts[k] === null)) return missing('TOKEN_COMPONENT_UNKNOWN');
  let total = 0n;
  for (const key of components) total += counts[key] * amountUnits(price.perMillion[key], 9) / 1000000n;
  return { basis: 'api-equivalent', amount: formatAmount(total), currency: price.currency,
    priceId: price.id, priceSource: price.source, effectiveFrom: price.effectiveFrom,
    effectiveTo: price.effectiveTo || null, serviceTier: price.serviceTier || null,
    tariffMode: price.mode, cacheTreatment: price.cacheTreatment || null,
    assumptions: ['OWNER_SUPPLIED_TARIFF_SCENARIO', ...(!event.serviceTier ? ['SERVED_TIER_UNKNOWN'] : []),
      ...((modality?.status === 'partial' || ['audioInputTokens','audioOutputTokens','imageInputTokens','imageOutputTokens'].some(k=>tokenCount(metric[k])===null)) ? ['MODALITY_BREAKDOWN_INCOMPLETE'] : [])],
    countQuality: (components.some(k => metric[k]?.quality === 'estimated') || (price.mode!=='flat' && ['inputTokens','cacheWriteTokens'].some(k=>metric[k]?.quality==='estimated'))) ? 'estimated' : 'measured',
    precision: 'exact decimal; supplied rate precision <=9 places per million; amount scale <=15',
  };
}
export function estimateEventCost(event, prices = []) { validatePriceTable(prices); return calculate(event, prices); }
export function summarizeCost(records, prices = [], billing = null) {
  validatePriceTable(prices);
  const currencies = new Map(), missingReasons = new Map(), snapshots = new Map();
  for (const record of records) {
    const item = calculate(record, prices);
    if (item.amount === null) missingReasons.set(item.reason, (missingReasons.get(item.reason) || 0) + 1);
    else {
      const current = currencies.get(item.currency) || { amount: 0n, records: 0, estimatedCountRecords: 0,
        priceIds: new Set(), assumptions: new Set() };
      current.amount += amountUnits(item.amount); current.records++;
      if (item.countQuality === 'estimated') current.estimatedCountRecords++;
      current.priceIds.add(item.priceId);
      for (const assumption of item.assumptions) current.assumptions.add(assumption);
      currencies.set(item.currency, current);
    }
    const reported = record.reportedCost;
    if (reported?.basis === 'client-estimate' && reported.aggregation === 'snapshot') {
      const key = [reported.scopeId, reported.currency, reported.amount].join(':');
      if (!snapshots.has(key)) snapshots.set(key, { ...reported, observedAt: record.timestamp });
    }
  }
  let actual = { amount: null, currency: null, reason: 'BILLING_EVIDENCE_NOT_CONNECTED' };
  if (billing?.authority === 'verified-billing-receipt' && billing.evidenceRef &&
      /^[A-Z]{3}$/.test(billing.currency || '') && billing.attribution === 'exact-record-set' && Array.isArray(billing.eventIds) &&
      JSON.stringify([...billing.eventIds].sort()) === JSON.stringify(records.map(r => r.id).sort())) {
    actual = { amount: formatAmount(amountUnits(billing.amount)), currency: billing.currency, evidenceRef: billing.evidenceRef };
  }
  const clientReported = [...snapshots.values()].sort((a,b) => a.scopeId.localeCompare(b.scopeId) || String(a.observedAt).localeCompare(String(b.observedAt)));
  return { actual, apiEquivalent: [...currencies].sort(([a],[b]) => a.localeCompare(b)).map(([currency, value]) => ({
    currency, amount: formatAmount(value.amount), records: value.records,
    estimatedCountRecords: value.estimatedCountRecords, priceIds: [...value.priceIds].sort(),
    assumptions: [...value.assumptions].sort(),
  })), unpricedRecords: [...missingReasons.values()].reduce((a,b) => a+b, 0), reasons: Object.fromEntries([...missingReasons].sort()),
    clientReported: clientReported.slice(0,100), omittedClientSnapshots: Math.max(0,clientReported.length-100),
    clientReportedScope: 'Non-additive client cost snapshots; not charges, usage deltas or subscription spend.',
    subscriptionAllocation: null, subscriptionReason: 'Subscription spend and limits require separate billing evidence; token tariffs do not establish paid charge.' };
}
