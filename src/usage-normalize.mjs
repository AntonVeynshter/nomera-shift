// Provider usage normalization. Counts are exact decimal strings; raw content is never retained.
// Additive schema-1 metrics: older stored rows retain explicit unknown values.
export const ADDITIONAL_METRIC_KEYS = Object.freeze(['providerEntries', 'cliCalls', 'cliOutputBytes', 'mcpSdkResultBytes']);
export const METRIC_KEYS = Object.freeze([
  'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens',
  'uncachedInputTokens', 'reasoningTokens', 'modelCalls', 'toolCalls',
  'backendDispatches', 'serviceRequests', 'workloadStarts',
  'toolRequestBytes', 'toolResponseBytes', 'durationMs',
  'totalTokens', 'toolInputTokens', 'promptInputTokens', 'candidateOutputTokens',
  'cacheWrite5mTokens', 'cacheWrite1hTokens', 'audioInputTokens', 'audioOutputTokens',
  'imageInputTokens', 'imageOutputTokens', 'nonCacheReadInputTokens', 'reportedTotalTokens', 'cacheWrite12hTokens', 'cacheWrite30mTokens',
  ...ADDITIONAL_METRIC_KEYS,
]);

export function countString(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? String(value) : null;
  if (typeof value === 'bigint') return value >= 0n && value.toString().length <= 128 ? value.toString() : null;
  return typeof value === 'string' && /^(0|[1-9][0-9]{0,127})$/.test(value) ? value : null;
}

export function metric(value, quality = 'measured', reason = 'NOT_REPORTED') {
  const count = countString(value);
  if (count === null || !['measured', 'estimated'].includes(quality))
    return { value: null, quality: 'unknown', reason: value === null || value === undefined ? reason : 'INVALID_COUNT' };
  return { value: count, quality };
}

export function emptyMetrics(reason = 'NOT_REPORTED') {
  return Object.fromEntries(METRIC_KEYS.map(key => [key, metric(null, 'unknown', reason)]));
}

function lookup(value, key) {
  let current = value;
  for (const component of key.split('.')) {
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, component)) return undefined;
    current = current[component];
  }
  return current;
}


const GOOGLE_MODALITIES = Object.freeze(['TEXT', 'IMAGE', 'VIDEO', 'AUDIO', 'DOCUMENT', 'MODALITY_UNSPECIFIED']);
const MODALITY_PARTITIONS = Object.freeze({
  prompt: ['promptTokensDetails', 'promptInputTokens'],
  cache: ['cacheTokensDetails', 'cacheReadTokens'],
  candidates: ['candidatesTokensDetails', 'candidateOutputTokens'],
  toolUsePrompt: ['toolUsePromptTokensDetails', 'toolInputTokens'],
});
const MODALITY_REASONS = new Set([
  'MODALITY_NOT_REPORTED', 'MODALITY_ARRAY_INVALID', 'MODALITY_ENTRY_INVALID',
  'MODALITY_COUNT_INVALID', 'MODALITY_DUPLICATE', 'MODALITY_METADATA_INVALID',
  'MODALITY_PARTITION_TOTAL_UNKNOWN', 'MODALITY_PARTITION_TOTAL_MISMATCH',
  'MODALITY_PARTITION_TOTAL_OVERFLOW', 'MODALITY_CACHE_TOTAL_EXCEEDS_PROMPT',
  'MODALITY_CACHE_SUBSET_EXCEEDS_PROMPT', 'MODALITY_UNSPECIFIED',
  'THOUGHT_MODALITY_NOT_REPORTED', 'MODALITY_USAGE_TOTAL_MISMATCH',
]);
const objectRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const metricCount = value => ['measured', 'estimated'].includes(value?.quality) ? countString(value.value) : null;
const distinctReasons = values => [...new Set(values)].sort();

// Bounded numeric metadata, also used when loading or pricing a stored record.
// Derived flags are recomputed; caller-supplied "complete"/"text only" flags are not trusted.
export function sanitizeUsageModality(value, metrics = {}) {
  if (!objectRecord(value) || value.schemaVersion !== 1 || value.provider !== 'google') return null;
  const partitions = {};
  const rootInvalid = !objectRecord(value.partitions) ||
    Object.keys(value.partitions).some(key => !Object.hasOwn(MODALITY_PARTITIONS, key));
  for (const [name, [, metricKey]] of Object.entries(MODALITY_PARTITIONS)) {
    const source = value.partitions?.[name];
    const counts = {}, reasons = [];
    let invalid = rootInvalid || !objectRecord(source) ||
      !['missing', 'valid', 'unverified', 'invalid'].includes(source?.status) || !objectRecord(source?.counts);
    if (objectRecord(source?.counts)) {
      if (Object.keys(source.counts).some(key => !GOOGLE_MODALITIES.includes(key))) invalid = true;
      for (const name of GOOGLE_MODALITIES) if (Object.hasOwn(source.counts, name)) {
        const count = countString(source.counts[name]);
        if (count === null) invalid = true;
        else counts[name] = count;
      }
    }
    if (!Array.isArray(source?.reasons) || source.reasons.length > MODALITY_REASONS.size ||
        source.reasons.some(reason => !MODALITY_REASONS.has(reason))) invalid = true;
    else reasons.push(...source.reasons);
    if (invalid) reasons.push('MODALITY_METADATA_INVALID');
    invalid ||= source?.status === 'invalid' || reasons.some(reason =>
      /(?:INVALID|MISMATCH|OVERFLOW|EXCEEDS_PROMPT)$/.test(reason) || reason === 'MODALITY_DUPLICATE');
    if (source?.status === 'missing' && Object.keys(counts).length) {
      invalid = true; reasons.push('MODALITY_METADATA_INVALID');
    }
    let status;
    if (invalid) status = 'invalid';
    else if (source.status === 'missing') status = 'missing';
    else {
      const expected = metricCount(metrics[metricKey]);
      const total = Object.values(counts).reduce((sum, count) => sum + BigInt(count), 0n);
      if (countString(total) === null) {
        status = 'invalid'; reasons.push('MODALITY_PARTITION_TOTAL_OVERFLOW');
      } else if (expected === null) {
        status = 'unverified'; reasons.push('MODALITY_PARTITION_TOTAL_UNKNOWN');
      } else if (total !== BigInt(expected)) {
        status = 'invalid'; reasons.push('MODALITY_PARTITION_TOTAL_MISMATCH');
      } else status = 'valid';
    }
    // A positive unspecified component is a known gap, even if its sum is consistent.
    if (BigInt(counts.MODALITY_UNSPECIFIED || '0') > 0n) reasons.push('MODALITY_UNSPECIFIED');
    partitions[name] = { status, counts, reasons: distinctReasons(reasons) };
  }
  const prompt = metricCount(metrics.promptInputTokens), cache = metricCount(metrics.cacheReadTokens);
  const invalidateCache = reason => {
    partitions.cache.status = 'invalid';
    partitions.cache.reasons = distinctReasons([...partitions.cache.reasons, reason]);
  };
  if (prompt !== null && cache !== null && BigInt(cache) > BigInt(prompt))
    invalidateCache('MODALITY_CACHE_TOTAL_EXCEEDS_PROMPT');
  if (partitions.prompt.status === 'valid' && partitions.cache.status === 'valid' &&
      BigInt(partitions.prompt.counts.MODALITY_UNSPECIFIED || '0') === 0n &&
      BigInt(partitions.cache.counts.MODALITY_UNSPECIFIED || '0') === 0n &&
      GOOGLE_MODALITIES.some(name => BigInt(partitions.cache.counts[name] || '0') > BigInt(partitions.prompt.counts[name] || '0')))
    invalidateCache('MODALITY_CACHE_SUBSET_EXCEEDS_PROMPT');
  const reasons = distinctReasons(Object.values(partitions).flatMap(part => part.reasons));
  for (const [totalKey, componentKeys] of [
    ['inputTokens', ['promptInputTokens', 'toolInputTokens']],
    ['outputTokens', ['candidateOutputTokens', 'reasoningTokens']],
    ['totalTokens', ['inputTokens', 'outputTokens']],
    ['reportedTotalTokens', ['inputTokens', 'outputTokens']],
  ]) {
    const total = metricCount(metrics[totalKey]), components = componentKeys.map(key => metricCount(metrics[key]));
    if (total !== null && components.every(count => count !== null) &&
        BigInt(total) !== components.reduce((sum, count) => sum + BigInt(count), 0n))
      reasons.push('MODALITY_USAGE_TOTAL_MISMATCH');
  }
  // The documented candidate array does not classify separate thought tokens.
  if (metricCount(metrics.reasoningTokens) !== '0') reasons.push('THOUGHT_MODALITY_NOT_REPORTED');
  const nonText = Object.values(partitions).some(part =>
    ['IMAGE', 'VIDEO', 'AUDIO', 'DOCUMENT'].some(name => BigInt(part.counts[name] || '0') > 0n));
  const status = Object.values(partitions).some(part => part.status === 'invalid') || reasons.includes('MODALITY_USAGE_TOTAL_MISMATCH') ? 'invalid' :
    Object.values(partitions).every(part => part.status === 'valid') && !reasons.includes('MODALITY_UNSPECIFIED') &&
      metricCount(metrics.reasoningTokens) === '0' ? 'complete' : 'partial';
  return { schemaVersion: 1, provider: 'google', status, knownNonText: nonText ? true : status === 'complete' ? false : null,
    partitions, reasons: distinctReasons(reasons) };
}

function googleModality(raw, metrics, rawUsage) {
  const partitions = {};
  for (const [name, [field]] of Object.entries(MODALITY_PARTITIONS)) {
    const value = raw[field], counts = {}, reasons = [], seen = new Set();
    let status = 'valid';
    if (value === undefined) { status = 'missing'; reasons.push('MODALITY_NOT_REPORTED'); }
    else if (!Array.isArray(value) || value.length > GOOGLE_MODALITIES.length) {
      status = 'invalid'; reasons.push('MODALITY_ARRAY_INVALID');
    } else for (let index = 0; index < value.length; index++) {
      const entry = value[index];
      if (!objectRecord(entry) || !GOOGLE_MODALITIES.includes(entry.modality)) {
        status = 'invalid'; reasons.push('MODALITY_ENTRY_INVALID'); continue;
      }
      const count = countString(entry.tokenCount);
      if (count !== null) rawUsage[field + '.' + index + '.tokenCount'] = count;
      else { status = 'invalid'; reasons.push('MODALITY_COUNT_INVALID'); }
      if (seen.has(entry.modality)) { status = 'invalid'; reasons.push('MODALITY_DUPLICATE'); }
      else if (count !== null) counts[entry.modality] = count;
      seen.add(entry.modality);
    }
    partitions[name] = { status, counts, reasons: distinctReasons(reasons) };
  }
  return sanitizeUsageModality({ schemaVersion: 1, provider: 'google', partitions }, metrics);
}

function assignGoogleModalityMetrics(modality, metrics, quality) {
  const parts = modality.partitions;
  for (const [label, prefix] of [['AUDIO', 'audio'], ['IMAGE', 'image']]) {
    const inputKnown = modality.status !== 'invalid' && parts.prompt.status === 'valid' && parts.toolUsePrompt.status === 'valid' &&
      ![parts.prompt, parts.toolUsePrompt].some(part => BigInt(part.counts.MODALITY_UNSPECIFIED || '0') > 0n);
    const outputKnown = modality.status !== 'invalid' && parts.candidates.status === 'valid' &&
      metricCount(metrics.reasoningTokens) === '0' && BigInt(parts.candidates.counts.MODALITY_UNSPECIFIED || '0') === 0n;
    metrics[prefix + 'InputTokens'] = inputKnown
      ? metric(BigInt(parts.prompt.counts[label] || '0') + BigInt(parts.toolUsePrompt.counts[label] || '0'), quality)
      : metric(null, 'unknown', 'MODALITY_BREAKDOWN_INCOMPLETE');
    metrics[prefix + 'OutputTokens'] = outputKnown ? metric(parts.candidates.counts[label] || '0', quality)
      : metric(null, 'unknown', 'MODALITY_BREAKDOWN_INCOMPLETE');
  }
}

// A schema name in this function denotes the numeric mapping, not a promise that
// every version of a named client emits it. Adapters keep their own provenance.
export function normalizeUsage(provider, usage, { quality = 'measured', schema } = {}) {
  const metrics = emptyMetrics();
  const rawUsage = {};
  const warnings = [];
  const raw = usage && typeof usage === 'object' && !Array.isArray(usage) ? usage : {};
  const read = key => {
    const value = lookup(raw, key);
    const parsed = countString(value);
    if (parsed !== null) rawUsage[key] = parsed;
    else if (value !== undefined && value !== null) warnings.push('INVALID_COUNT:' + key);
    return metric(value, quality);
  };
  const sum = (...values) => values.every(value => value.value !== null)
    ? metric(values.reduce((acc, value) => acc + BigInt(value.value), 0n), quality)
    : metric(null, 'unknown', 'MISSING_COMPONENT');
  const difference = (total, ...parts) => {
    if (total.value === null || parts.some(part => part.value === null)) return metric(null, 'unknown', 'MISSING_COMPONENT');
    const value = BigInt(total.value) - parts.reduce((acc, part) => acc + BigInt(part.value), 0n);
    if (value < 0n) {
      warnings.push('INCONSISTENT_BREAKDOWN');
      return metric(null, 'unknown', 'INCONSISTENT_BREAKDOWN');
    }
    return metric(value, quality);
  };
  let mapping;
  let reportedTotal;
  let modality;
  if (provider === 'openai') {
    const codex = schema === 'codex';
    const chat = schema === 'chat-completions' ||
      (schema === undefined && Object.hasOwn(raw, 'prompt_tokens') && !Object.hasOwn(raw, 'input_tokens'));
    mapping = codex ? 'openai/codex-token-usage-v1' : chat ? 'openai/chat-completions-v1' : 'openai/responses-v1';
    metrics.inputTokens = read(chat ? 'prompt_tokens' : 'input_tokens');
    metrics.outputTokens = read(chat ? 'completion_tokens' : 'output_tokens');
    metrics.cacheReadTokens = read(codex ? 'cached_input_tokens' : chat ? 'prompt_tokens_details.cached_tokens' : 'input_tokens_details.cached_tokens');
    if (!codex && !chat) {
      metrics.cacheWriteTokens = read('input_tokens_details.cache_write_tokens');
      metrics.cacheWrite12hTokens = read('input_tokens_details.cache_write_tokens_details.ttl_12h_tokens');
      metrics.cacheWrite30mTokens = read('input_tokens_details.cache_write_tokens_details.ttl_30m_tokens');
    }
    metrics.reasoningTokens = read(codex ? 'reasoning_output_tokens' : chat ? 'completion_tokens_details.reasoning_tokens' : 'output_tokens_details.reasoning_tokens');
    metrics.audioInputTokens = read(chat ? 'prompt_tokens_details.audio_tokens' : 'input_tokens_details.audio_tokens');
    metrics.audioOutputTokens = read(chat ? 'completion_tokens_details.audio_tokens' : 'output_tokens_details.audio_tokens');
    metrics.imageInputTokens = read(chat ? 'prompt_tokens_details.image_tokens' : 'input_tokens_details.image_tokens');
    metrics.imageOutputTokens = read(chat ? 'completion_tokens_details.image_tokens' : 'output_tokens_details.image_tokens');
    metrics.nonCacheReadInputTokens = difference(metrics.inputTokens, metrics.cacheReadTokens);
    metrics.uncachedInputTokens = difference(metrics.inputTokens, metrics.cacheReadTokens, metrics.cacheWriteTokens);
    const ttl = sum(metrics.cacheWrite12hTokens, metrics.cacheWrite30mTokens);
    if (ttl.value !== null && metrics.cacheWriteTokens.value !== null && ttl.value !== metrics.cacheWriteTokens.value)
      warnings.push('CACHE_TTL_TOTAL_MISMATCH');
    reportedTotal = read('total_tokens');
  } else if (provider === 'anthropic') {
    mapping = 'anthropic/messages-v1';
    metrics.uncachedInputTokens = read('input_tokens');
    metrics.cacheReadTokens = read('cache_read_input_tokens');
    metrics.cacheWriteTokens = read('cache_creation_input_tokens');
    metrics.cacheWrite5mTokens = read('cache_creation.ephemeral_5m_input_tokens');
    metrics.cacheWrite1hTokens = read('cache_creation.ephemeral_1h_input_tokens');
    metrics.inputTokens = sum(metrics.uncachedInputTokens, metrics.cacheReadTokens, metrics.cacheWriteTokens);
    metrics.outputTokens = read('output_tokens');
    // Extended thinking is included in output billing; no separate count is
    // inferred from a thinking block or its text length.
    // This native schema does not expose a documented separate reasoning count.
    const ttl = sum(metrics.cacheWrite5mTokens, metrics.cacheWrite1hTokens);
    if (ttl.value !== null && metrics.cacheWriteTokens.value !== null && ttl.value !== metrics.cacheWriteTokens.value)
      warnings.push('CACHE_TTL_TOTAL_MISMATCH');
  } else if (provider === 'google') {
    mapping = 'google/generate-content-v1';
    metrics.promptInputTokens = read('promptTokenCount');
    metrics.toolInputTokens = read('toolUsePromptTokenCount');
    metrics.cacheReadTokens = read('cachedContentTokenCount');
    metrics.reasoningTokens = read('thoughtsTokenCount');
    metrics.candidateOutputTokens = read('candidatesTokenCount');
    metrics.inputTokens = sum(metrics.promptInputTokens, metrics.toolInputTokens);
    metrics.outputTokens = sum(metrics.candidateOutputTokens, metrics.reasoningTokens);
    metrics.uncachedInputTokens = difference(metrics.inputTokens, metrics.cacheReadTokens);
    reportedTotal = read('totalTokenCount');
  } else {
    mapping = 'unsupported';
    warnings.push('UNSUPPORTED_PROVIDER');
  }
  metrics.totalTokens = sum(metrics.inputTokens, metrics.outputTokens);
  if (reportedTotal) metrics.reportedTotalTokens = reportedTotal;
  if (reportedTotal?.value !== null && reportedTotal?.value !== undefined &&
      metrics.totalTokens.value !== null && reportedTotal.value !== metrics.totalTokens.value)
    warnings.push('REPORTED_TOTAL_MISMATCH');
  if (provider === 'google') {
    modality = googleModality(raw, metrics, rawUsage);
    assignGoogleModalityMetrics(modality, metrics, quality);
    if (modality.status === 'invalid') warnings.push('MODALITY_BREAKDOWN_INVALID',
      ...modality.reasons.filter(reason => !['MODALITY_NOT_REPORTED', 'THOUGHT_MODALITY_NOT_REPORTED'].includes(reason)));
    else if (modality.reasons.includes('MODALITY_UNSPECIFIED')) warnings.push('MODALITY_UNSPECIFIED');
  }
  for (const [partKey, totalKey] of [
    ['cacheReadTokens', 'inputTokens'], ['cacheWriteTokens', 'inputTokens'], ['reasoningTokens', 'outputTokens'],
    ['audioInputTokens', 'inputTokens'], ['audioOutputTokens', 'outputTokens'],
    ['imageInputTokens', 'inputTokens'], ['imageOutputTokens', 'outputTokens'],
  ]) {
    if (metrics[partKey].value !== null && metrics[totalKey].value !== null &&
        BigInt(metrics[partKey].value) > BigInt(metrics[totalKey].value))
      warnings.push('SUBSET_EXCEEDS_TOTAL:' + partKey);
  }
  return { metrics, rawUsage, warnings: [...new Set(warnings)], schema: mapping, ...(modality ? { modality } : {}) };
}
