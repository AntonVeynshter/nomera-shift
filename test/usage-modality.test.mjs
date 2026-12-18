import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUsage, sanitizeUsageModality, METRIC_KEYS } from '../src/usage-normalize.mjs';
import { estimateEventCost, summarizeCost } from '../src/usage-cost.mjs';

const tariff = { id: 'synthetic-uniform-input', provider: 'google', model: 'synthetic-gemini',
  source: 'fixture:synthetic-rates-not-provider-billing', effectiveFrom: '2026-01-01T00:00:00Z',
  currency: 'USD', mode: 'flat', cacheTreatment: 'uniform-input-rate', perMillion: { inputTokens: '1', outputTokens: '2' } };
const counts = { promptTokenCount: 100, candidatesTokenCount: 10, toolUsePromptTokenCount: 0,
  thoughtsTokenCount: 0, cachedContentTokenCount: 0, totalTokenCount: 110 };
const part = (modality, tokenCount) => [{ modality, tokenCount }];
const textUsage = (more = {}) => ({ ...counts, promptTokensDetails: part('TEXT', 100),
  cacheTokensDetails: [], candidatesTokensDetails: part('TEXT', 10), toolUsePromptTokensDetails: [], ...more });
const normalize = (raw = textUsage(), options) => normalizeUsage('google', raw, options);
const event = normalized => ({ id: 'fixture', provider: 'google', model: 'synthetic-gemini',
  timestamp: '2026-12-06T00:00:00Z', status: 'final', metrics: normalized.metrics, modality: normalized.modality });
const cost = normalized => estimateEventCost(event(normalized), [tariff]);

test('reported Gemini AUDIO survives incomplete arrays and blocks the old text tariff', () => {
  const result = normalize({ ...counts, promptTokensDetails: part('AUDIO', 100) });
  assert.equal(result.modality.partitions.prompt.counts.AUDIO, '100');
  assert.equal(result.rawUsage['promptTokensDetails.0.tokenCount'], '100');
  assert.equal(result.modality.knownNonText, true);
  assert.equal(result.metrics.audioInputTokens.value, null); // Tool partition is still unknown.
  assert.equal(cost(result).reason, 'MODALITY_PRICE_REQUIRED');
  assert.equal(cost(result).amount, null);
});

test('complete modality partitions produce exact input/output subsets; cache is never added', () => {
  const result = normalize(textUsage({ promptTokensDetails: part('AUDIO', 100),
    cachedContentTokenCount: 60, cacheTokensDetails: part('AUDIO', 60), candidatesTokensDetails: part('IMAGE', 10) }));
  assert.equal(result.metrics.audioInputTokens.value, '100');
  assert.equal(result.metrics.imageOutputTokens.value, '10');
  assert.equal(result.metrics.inputTokens.value, '100');
  assert.equal(result.metrics.cacheReadTokens.value, '60');
  assert.equal(result.metrics.uncachedInputTokens.value, '40');
  assert.equal(result.metrics.totalTokens.value, '110');
  assert.equal(result.modality.partitions.cache.counts.AUDIO, '60');
  assert.equal(cost(result).reason, 'MODALITY_PRICE_REQUIRED');
});

test('VIDEO and DOCUMENT and each reported non-text direction require dedicated pricing', () => {
  for (const modality of ['AUDIO', 'IMAGE', 'VIDEO', 'DOCUMENT']) {
    for (const direction of ['prompt', 'candidates', 'tool']) {
      const input = textUsage(direction === 'prompt' ? { promptTokensDetails: part(modality, 100) } :
        direction === 'candidates' ? { candidatesTokensDetails: part(modality, 10) } :
          { toolUsePromptTokenCount: 7, toolUsePromptTokensDetails: part(modality, 7), totalTokenCount: 117 });
      const result = normalize(input);
      assert.equal(result.modality.status, 'complete');
      assert.equal(cost(result).reason, 'MODALITY_PRICE_REQUIRED', modality + ':' + direction);
    }
  }
});

test('missing arrays stay unknown while a newly mapped conditional scenario states the gap', () => {
  const result = normalize(counts);
  assert.equal(result.modality.status, 'partial');
  assert.equal(result.modality.knownNonText, null);
  for (const partition of Object.values(result.modality.partitions)) {
    assert.equal(partition.status, 'missing'); assert.deepEqual(partition.counts, {});
  }
  for (const name of ['audioInputTokens', 'audioOutputTokens', 'imageInputTokens', 'imageOutputTokens'])
    assert.equal(result.metrics[name].value, null);
  assert.equal(cost(result).amount, '0.00012');
  assert.ok(cost(result).assumptions.includes('MODALITY_BREAKDOWN_INCOMPLETE'));
  assert.ok(cost(result).assumptions.includes('OWNER_SUPPLIED_TARIFF_SCENARIO'));
  assert.deepEqual(result.warnings, []);
});

test('legacy Google rows cannot hide the earlier lost-modality mapping', () => {
  const legacy = event(normalize()); delete legacy.modality;
  const result = estimateEventCost(legacy, [tariff]);
  assert.equal(result.amount, null);
  assert.equal(result.reason, 'MODALITY_MAPPING_UNAVAILABLE');
  assert.equal(estimateEventCost({ ...legacy, modality: { schemaVersion: 99, provider: 'google' } }, [tariff]).amount, null);
});

test('only full validated text partitions prove zero absent modalities', () => {
  const result = normalize();
  assert.equal(result.modality.status, 'complete');
  assert.equal(result.modality.knownNonText, false);
  assert.deepEqual(result.modality.partitions.prompt.counts, { TEXT: '100' });
  assert.equal(result.metrics.audioInputTokens.value, '0');
  assert.equal(result.metrics.imageOutputTokens.value, '0');
  assert.equal(cost(result).amount, '0.00012');
  assert.ok(!cost(result).assumptions.includes('MODALITY_BREAKDOWN_INCOMPLETE'));
  const emptyPositive = normalize(textUsage({ promptTokensDetails: [] }));
  assert.equal(emptyPositive.modality.status, 'invalid');
  assert.equal(cost(emptyPositive).amount, null);
});

test('malformed, unsupported and unsafe modality entries stay bounded, private and unpriced', () => {
  const invalid = [null, {}, 'SECRET_PAYLOAD', [null], part('SECRET_MODALITY', 100), part('AUDIO', -1),
    part('TEXT', 1.5), part('TEXT', Number.MAX_SAFE_INTEGER + 1), part('TEXT', '00100'),
    Array.from({ length: 7 }, () => ({ modality: 'TEXT', tokenCount: 1 }))];
  for (const promptTokensDetails of invalid) {
    const result = normalize(textUsage({ promptTokensDetails }));
    assert.equal(result.modality.status, 'invalid');
    assert.equal(cost(result).reason, 'MODALITY_BREAKDOWN_INVALID');
    assert.ok(!JSON.stringify(result).includes('SECRET'));
    assert.ok(result.warnings.includes('MODALITY_BREAKDOWN_INVALID'));
  }
});

test('duplicate modalities are refused even when their sum matches the reported partition', () => {
  const result = normalize(textUsage({ promptTokensDetails: [
    { modality: 'TEXT', tokenCount: 50 }, { modality: 'TEXT', tokenCount: 50 },
  ] }));
  assert.equal(result.modality.status, 'invalid');
  assert.ok(result.modality.partitions.prompt.reasons.includes('MODALITY_DUPLICATE'));
  assert.equal(result.rawUsage['promptTokensDetails.0.tokenCount'], '50');
  assert.equal(result.rawUsage['promptTokensDetails.1.tokenCount'], '50');
  assert.equal(cost(result).amount, null);
});

test('partition and reported aggregate contradictions cannot receive flat pricing', () => {
  for (const more of [{ promptTokensDetails: part('TEXT', 99) }, { totalTokenCount: 999 }]) {
    const result = normalize(textUsage(more));
    assert.equal(result.modality.status, 'invalid');
    assert.equal(cost(result).reason, 'MODALITY_BREAKDOWN_INVALID');
  }
  const forged = event(normalize());
  forged.metrics = { ...forged.metrics, inputTokens: { value: '999', quality: 'measured' } };
  assert.equal(estimateEventCost(forged, [tariff]).amount, null);
});

test('cache validates against prompt scope, including each modality, rather than total tool input', () => {
  const excessive = normalize(textUsage({ cachedContentTokenCount: 120, cacheTokensDetails: part('TEXT', 120),
    toolUsePromptTokenCount: 100, toolUsePromptTokensDetails: part('TEXT', 100), totalTokenCount: 210 }));
  assert.ok(excessive.modality.reasons.includes('MODALITY_CACHE_TOTAL_EXCEEDS_PROMPT'));
  assert.equal(cost(excessive).amount, null);
  const mismatch = normalize(textUsage({ cachedContentTokenCount: 20, cacheTokensDetails: part('AUDIO', 20) }));
  assert.ok(mismatch.modality.reasons.includes('MODALITY_CACHE_SUBSET_EXCEEDS_PROMPT'));
  assert.equal(cost(mismatch).amount, null);
});

test('unspecified modality is a declared gap and never proves text-only usage', () => {
  const result = normalize(textUsage({ promptTokensDetails: part('MODALITY_UNSPECIFIED', 100) }));
  assert.equal(result.modality.status, 'partial');
  assert.equal(result.modality.knownNonText, null);
  assert.equal(result.metrics.audioInputTokens.value, null);
  assert.equal(cost(result).reason, 'MODALITY_BREAKDOWN_UNVERIFIED');
  const zero = normalize(textUsage({ promptTokensDetails: [
    { modality: 'TEXT', tokenCount: 100 }, { modality: 'MODALITY_UNSPECIFIED', tokenCount: 0 },
  ] }));
  assert.equal(zero.modality.status, 'complete');
  assert.equal(cost(zero).amount, '0.00012');
});

test('candidate modalities do not classify thought tokens or add reasoning a second time', () => {
  const result = normalize(textUsage({ thoughtsTokenCount: 20, totalTokenCount: 130 }));
  assert.equal(result.metrics.outputTokens.value, '30');
  assert.equal(result.metrics.totalTokens.value, '130');
  assert.equal(result.metrics.audioOutputTokens.value, null);
  assert.equal(result.modality.status, 'partial');
  assert.ok(result.modality.reasons.includes('THOUGHT_MODALITY_NOT_REPORTED'));
  assert.equal(cost(result).amount, '0.00016');
  assert.ok(cost(result).assumptions.includes('MODALITY_BREAKDOWN_INCOMPLETE'));
});

test('sanitizer rechecks numeric evidence, ignores fabricated derived flags and strips content', () => {
  const result = normalize(textUsage({ promptTokensDetails: part('AUDIO', 100) }));
  result.modality.status = 'complete'; result.modality.knownNonText = false;
  result.modality.secret = 'SECRET_METADATA';
  const safe = sanitizeUsageModality(result.modality, result.metrics);
  assert.equal(safe.knownNonText, true);
  assert.ok(!JSON.stringify(safe).includes('SECRET'));
  assert.equal(cost(result).reason, 'MODALITY_PRICE_REQUIRED');
  const broken = structuredClone(normalize().modality);
  broken.partitions.prompt.counts.SECRET_TYPE = '1';
  const invalid = sanitizeUsageModality(broken, normalize().metrics);
  assert.equal(invalid.status, 'invalid');
  assert.ok(!JSON.stringify(invalid).includes('SECRET'));
  assert.equal(sanitizeUsageModality(null), null);
  assert.equal(sanitizeUsageModality({ schemaVersion: 1, provider: 'anthropic' }), null);
});

test('sanitization is stable for complete, missing, duplicate and inconsistent metadata', () => {
  for (const raw of [textUsage(), counts, textUsage({ promptTokensDetails: part('TEXT', 99) }),
    textUsage({ promptTokensDetails: [{ modality: 'TEXT', tokenCount: 50 }, { modality: 'TEXT', tokenCount: 50 }] })]) {
    const result = normalize(raw);
    assert.deepEqual(sanitizeUsageModality(result.modality, result.metrics), result.modality);
  }
});

test('modality decimal counts remain exact beyond Number range and preserve estimated quality', () => {
  const huge = '9007199254740993';
  const result = normalize(textUsage({ promptTokenCount: huge, promptTokensDetails: part('TEXT', huge),
    candidatesTokenCount: 0, candidatesTokensDetails: [], totalTokenCount: huge }), { quality: 'estimated' });
  assert.equal(result.modality.partitions.prompt.counts.TEXT, huge);
  assert.equal(cost(result).amount, '9007199254.740993');
  assert.equal(cost(result).countQuality, 'estimated');
  assert.equal(result.metrics.audioInputTokens.quality, 'estimated');
});

test('unknown partition totals and missing tool arrays cannot be converted to zero', () => {
  const raw = textUsage(); delete raw.toolUsePromptTokenCount; delete raw.toolUsePromptTokensDetails;
  const result = normalize(raw);
  assert.equal(result.metrics.audioInputTokens.value, null);
  const missingTotal = textUsage(); delete missingTotal.promptTokenCount;
  const unverified = normalize(missingTotal);
  assert.equal(unverified.modality.partitions.prompt.status, 'unverified');
  assert.equal(unverified.metrics.audioInputTokens.value, null);
  assert.equal(cost(unverified).amount, null);
});

test('unpriced modality rows remain explicit and actual billing remains separate', () => {
  const legacy = event(normalize()); delete legacy.modality;
  const audio = event(normalize(textUsage({ promptTokensDetails: part('AUDIO', 100) })));
  const report = summarizeCost([legacy, audio], [tariff]);
  assert.equal(report.unpricedRecords, 2);
  assert.deepEqual(report.reasons, { MODALITY_MAPPING_UNAVAILABLE: 1, MODALITY_PRICE_REQUIRED: 1 });
  assert.equal(report.actual.amount, null);
  assert.deepEqual(report.apiEquivalent, []);
});

test('unrelated provider mapping and the four additive measurement fields survive', () => {
  for (const key of ['providerEntries', 'cliCalls', 'cliOutputBytes', 'mcpSdkResultBytes']) assert.ok(METRIC_KEYS.includes(key));
  const result = normalizeUsage('openai', { input_tokens: 100, output_tokens: 10 });
  assert.equal(result.metrics.inputTokens.value, '100');
  assert.ok(!Object.hasOwn(result, 'modality'));
});
