import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeUsage, countString, METRIC_KEYS } from '../src/usage-normalize.mjs';
import { adaptUsageRecords, parseUsageText } from '../src/usage-adapters.mjs';

const timestamp = '2026-12-06T21:40:00.000Z';
const config = adapter => ({
  adapter, scopeId: 'account-a', sourceId: 'fixture', projectId: 'project-a',
  context: { model: 'model-a', sessionId: 'session-a', agentId: 'agent-a', taskId: 'task-a', timestamp },
});
const value = (normalized, key) => normalized.metrics[key].value;
const anthropic = { input_tokens: 400, cache_read_input_tokens: 600, cache_creation_input_tokens: 100, output_tokens: 200 };

test('OpenAI subsets are not added to totals; cache writes and numeric raw fields survive', () => {
  const result = normalizeUsage('openai', {
    input_tokens: 1000, output_tokens: 200, total_tokens: 1200,
    input_tokens_details: { cached_tokens: 600, cache_write_tokens: 100, cache_write_tokens_details: { ttl_12h_tokens: 80, ttl_30m_tokens: 20 } },
    output_tokens_details: { reasoning_tokens: 80 }, secret: 'SECRET_MARKER',
  });
  assert.equal(value(result, 'inputTokens'), '1000');
  assert.equal(value(result, 'outputTokens'), '200');
  assert.equal(value(result, 'reasoningTokens'), '80');
  assert.equal(value(result, 'cacheReadTokens'), '600');
  assert.equal(value(result, 'cacheWriteTokens'), '100');
  assert.equal(value(result, 'cacheWrite12hTokens'), '80');
  assert.equal(value(result, 'uncachedInputTokens'), '300');
  assert.equal(value(result, 'nonCacheReadInputTokens'), '400');
  assert.equal(value(result, 'totalTokens'), '1200');
  assert.ok(!JSON.stringify(result).includes('SECRET_MARKER'));
  assert.deepEqual(result.warnings, []);
});

test('Anthropic disjoint input categories sum once; TTL breakdown and thinking text do not', () => {
  const result = normalizeUsage('anthropic', {
    ...anthropic, cache_creation: { ephemeral_5m_input_tokens: 40, ephemeral_1h_input_tokens: 60 },
    reasoning_tokens: 900, thinking: 'SECRET_REASONING',
  });
  assert.equal(value(result, 'inputTokens'), '1100');
  assert.equal(value(result, 'outputTokens'), '200');
  assert.equal(value(result, 'totalTokens'), '1300');
  assert.equal(value(result, 'reasoningTokens'), null);
  assert.equal(value(result, 'cacheWriteTokens'), '100');
  assert.equal(value(result, 'cacheWrite5mTokens'), '40');
  assert.deepEqual(result.warnings, []);
  assert.ok(!JSON.stringify(result).includes('SECRET_REASONING'));
});

test('unknown is distinct from explicit zero and invalid unsafe values', () => {
  const missing = normalizeUsage('anthropic', { input_tokens: 20, output_tokens: 0 });
  assert.equal(value(missing, 'inputTokens'), null);
  assert.equal(value(missing, 'uncachedInputTokens'), '20');
  assert.equal(value(missing, 'outputTokens'), '0');
  assert.equal(missing.metrics.outputTokens.quality, 'measured');
  assert.equal(missing.metrics.inputTokens.quality, 'unknown');
  const unsafe = normalizeUsage('openai', { input_tokens: Number.MAX_SAFE_INTEGER + 1, output_tokens: -1 });
  assert.equal(value(unsafe, 'inputTokens'), null);
  assert.equal(value(unsafe, 'outputTokens'), null);
  assert.ok(unsafe.warnings.includes('INVALID_COUNT:input_tokens'));
  assert.equal(countString('0001'), null);
  assert.equal(countString('1e3'), null);
});

test('counts larger than the JS integer range remain exact decimal integers', () => {
  const result = normalizeUsage('anthropic', {
    input_tokens: '9007199254740993', cache_read_input_tokens: '9007199254740994',
    cache_creation_input_tokens: '1', output_tokens: '2',
  });
  assert.equal(value(result, 'inputTokens'), '18014398509481988');
  assert.equal(value(result, 'totalTokens'), '18014398509481990');
  assert.deepEqual(normalizeUsage('openai', { input_tokens: 3, output_tokens: 2 }, { quality: 'estimated' }).metrics.inputTokens,
    { value: '3', quality: 'estimated' });
});

test('Gemini counts tool prompt and thoughts exactly once; preserves missing optional counts', () => {
  const result = normalizeUsage('google', {
    promptTokenCount: 1000, cachedContentTokenCount: 600, toolUsePromptTokenCount: 30,
    candidatesTokenCount: 200, thoughtsTokenCount: 80, totalTokenCount: 1310,
  });
  assert.equal(value(result, 'inputTokens'), '1030');
  assert.equal(value(result, 'outputTokens'), '280');
  assert.equal(value(result, 'totalTokens'), '1310');
  assert.deepEqual(result.warnings, []);
  const partial = normalizeUsage('google', { promptTokenCount: 100, candidatesTokenCount: 5, totalTokenCount: 105 });
  assert.equal(value(partial, 'inputTokens'), null);
  assert.equal(value(partial, 'outputTokens'), null);
  assert.equal(value(partial, 'reportedTotalTokens'), '105');
});

test('inconsistent provider subsets and totals make the adapter coverage incomplete', () => {
  const result = adaptUsageRecords([{
    id: 'response-a', usage: { input_tokens: 100, output_tokens: 5, total_tokens: 999, input_tokens_details: { cached_tokens: 101 } },
  }], config('openai-api'));
  assert.equal(result.coverage.complete, false);
  assert.ok(result.coverage.reasons.includes('REPORTED_TOTAL_MISMATCH'));
  assert.ok(result.coverage.reasons.includes('INCONSISTENT_BREAKDOWN'));
  assert.equal(value(result.events[0], 'uncachedInputTokens'), null);
});

test('API response identity deduplicates copies/stream updates, retry ids stay distinct', () => {
  const rows = [
    { type: 'response.created', sequence_number: 1, response: { id: 'resp-a', usage: null } },
    { type: 'response.completed', sequence_number: 8, response: { id: 'resp-a', usage: { input_tokens: 100, output_tokens: 20 } } },
    { id: 'resp-b', usage: { input_tokens: 100, output_tokens: 20 } },
  ];
  const result = adaptUsageRecords(rows, config('openai-api'));
  assert.equal(result.events[0].id, result.events[1].id);
  assert.notEqual(result.events[1].id, result.events[2].id);
  assert.equal(result.events[0].status, 'partial');
  assert.equal(result.events[1].status, 'final');
  assert.equal(result.events[1].revision, 8);
  assert.equal(value(result.events[1], 'modelCalls'), '1');
  const copy = adaptUsageRecords([rows[1]], { ...config('openai-api'), sourceId: 'copied-file' });
  assert.equal(copy.events[0].id, result.events[1].id);
});

test('missing request ID does not invent an identity; unknown provider is not OpenAI', () => {
  const result = adaptUsageRecords([{ usage: { input_tokens: 1, output_tokens: 2 } }], config('openai-api'));
  assert.equal(result.events.length, 0);
  assert.ok(result.coverage.reasons.includes('REQUEST_ID_MISSING'));
  const unsupported = normalizeUsage('unknown-provider', { input_tokens: 100, output_tokens: 200 });
  assert.equal(value(unsupported, 'inputTokens'), null);
  assert.deepEqual(unsupported.warnings, ['UNSUPPORTED_PROVIDER']);
});

test('Anthropic streamed partials merge numeric usage and stop marks final without a second request', () => {
  const cfg = config('anthropic-api');
  const first = adaptUsageRecords([{
    type: 'message_start', message: { id: 'msg-a', model: 'claude-a', usage: { ...anthropic, output_tokens: 1 }, content: ['SECRET_CONTENT'] },
  }], cfg);
  const next = adaptUsageRecords([
    { type: 'message_delta', usage: { output_tokens: 250 }, delta: { stop_reason: 'end_turn' } },
    { type: 'message_stop' },
  ], { ...cfg, checkpoint: first.checkpoint });
  assert.equal(first.events[0].id, next.events[1].id);
  assert.equal(value(next.events[1], 'inputTokens'), '1100');
  assert.equal(value(next.events[1], 'outputTokens'), '250');
  assert.equal(next.events[1].status, 'final');
  assert.ok(!JSON.stringify(first).includes('SECRET_CONTENT'));
});

test('Claude SDK uses main-loop final result only, never sums assistant and modelUsage', () => {
  const result = adaptUsageRecords([
    { type: 'system', subtype: 'init', session_id: 'session-a', model: 'claude-a' },
    { type: 'assistant', message: { id: 'msg-a', usage: anthropic } },
    { type: 'result', uuid: 'result-a', session_id: 'session-a', usage: anthropic,
      modelUsage: { 'claude-a': { inputTokens: 99999 } }, total_cost_usd: 100,
      result: 'SECRET_RESULT', messages: ['SECRET_PROMPT'] },
  ], config('claude-code'));
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].granularity, 'turn');
  assert.equal(value(result.events[0], 'inputTokens'), '1100');
  assert.equal(value(result.events[0], 'modelCalls'), null);
  assert.ok(result.coverage.reasons.includes('MAIN_LOOP_ONLY'));
  assert.ok(!JSON.stringify(result).includes('SECRET_'));
  assert.equal(result.events[0].reportedCost.amount, '100');
  assert.equal(result.events[0].reportedCost.aggregation, 'snapshot');
  assert.equal(Object.hasOwn(result.events[0].rawUsage, 'total_cost_usd'), false);
});

test('Claude transcript UUID is not request identity and output finality stays unproven', () => {
  const result = adaptUsageRecords([
    { type: 'assistant', uuid: 'row-1', sessionId: 'session-a', message: { id: 'msg-a', usage: anthropic } },
    { type: 'assistant', uuid: 'row-2', sessionId: 'session-a', message: { id: 'msg-a', usage: anthropic } },
  ], config('claude-transcript'));
  assert.equal(result.events[0].id, result.events[1].id);
  assert.equal(result.events[0].status, 'partial');
  assert.ok(result.coverage.reasons.includes('TRANSCRIPT_OUTPUT_FINALITY_UNPROVEN'));
});

const codexUsage = (input, output) => ({
  input_tokens: input, cached_input_tokens: 600, output_tokens: output, reasoning_output_tokens: 80,
  total_tokens: input + output,
});
const codexCount = usage => ({
  type: 'event_msg', timestamp, payload: { type: 'token_count', info: {
    total_token_usage: usage, last_token_usage: usage, model_context_window: 200000,
  } },
});
test('Codex cumulative snapshots share session identity; last_token_usage is never added', () => {
  const result = adaptUsageRecords([
    { type: 'session_meta', payload: { id: 'session-a', timestamp } },
    { type: 'turn_context', payload: { model: 'gpt-codex', turn_id: 'turn-a' } },
    codexCount(codexUsage(1000, 200)), codexCount(codexUsage(2000, 400)),
  ], config('codex'));
  assert.equal(result.events.length, 2);
  assert.equal(result.events[0].id, result.events[1].id);
  assert.equal(value(result.events[0], 'inputTokens'), '1000');
  assert.equal(value(result.events[1], 'inputTokens'), '2000');
  assert.equal(value(result.events[1], 'modelCalls'), null);
  assert.equal(result.events[0].source.cumulative, true);
  assert.equal(result.events[0].timestamp, timestamp);
  assert.ok(result.coverage.reasons.includes('SESSION_CUMULATIVE_SCOPE'));
  const next = adaptUsageRecords([codexCount(codexUsage(3000, 600))], { ...config('codex'), checkpoint: result.checkpoint });
  assert.equal(next.events[0].id, result.events[0].id);
  assert.equal(next.events[0].model, 'gpt-codex');
});

test('forked Codex cumulative data and synthetic context estimates do not count as new usage', () => {
  const fork = adaptUsageRecords([
    { type: 'session_meta', payload: { id: 'session-a', timestamp, forked_from_id: 'parent' } },
    codexCount(codexUsage(1000, 200)),
  ], config('codex'));
  assert.equal(fork.events.length, 0);
  assert.ok(fork.coverage.reasons.includes('FORK_BASELINE_UNKNOWN'));
  const synthetic = codexCount(codexUsage(1000, 200));
  synthetic.payload.synthetic = true;
  const result = adaptUsageRecords([synthetic], config('codex'));
  assert.equal(result.events.length, 0);
  assert.ok(result.coverage.reasons.includes('SYNTHETIC_USAGE_NOT_PROVIDER_MEASURED'));
});

test('Codex request mode accepts stable response ids and does not infer a call from context counters', () => {
  const result = adaptUsageRecords([
    codexCount(codexUsage(1000, 200)),
    { type: 'event_msg', timestamp, payload: { type: 'token_usage', response_id: 'resp-a', usage: codexUsage(1000, 200) } },
  ], { ...config('codex'), mode: 'request' });
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].granularity, 'request');
  assert.equal(value(result.events[0], 'modelCalls'), '1');
  assert.equal(value(result.events[0], 'reasoningTokens'), '80');
});

test('JSONL cursor retains incomplete UTF8 tail and handles a complete final record without newline', () => {
  const line = JSON.stringify({ type: 'result', uuid: 'turn-a', usage: anthropic, message: 'door' });
  const result = parseUsageText(line + '\n{"type":', config('claude-code'));
  assert.equal(result.events.length, 1);
  assert.equal(result.consumedBytes, Buffer.byteLength(line + '\n'));
  assert.equal(result.incompleteTail, true);
  const complete = parseUsageText(line, config('claude-code'));
  assert.equal(complete.consumedBytes, Buffer.byteLength(line));
  assert.equal(complete.events.length, 1);
  const pending = parseUsageText(line, { ...config('claude-code'), requireNewline: true });
  assert.equal(pending.consumedBytes, 0);
  assert.equal(pending.events.length, 0);
});

test('usage Buffer input rejects malformed UTF-8 before producing records', () => {
  const prefix = JSON.stringify({ type: 'result', uuid: 'buffer-prefix', usage: anthropic }) + '\r\n';
  const before = Buffer.from('{"type":"result","uuid":"buffer-invalid","usage":' +
    JSON.stringify(anthropic) + ',"message":"');
  for (const invalid of [Buffer.from([0xff]), Buffer.from([0xed, 0xa0, 0x80])]) {
    const row = Buffer.concat([before, invalid, Buffer.from('"}')]);
    for (const format of ['json', 'jsonl']) {
      const input = format === 'json' ? row : Buffer.concat([Buffer.from(prefix), row, Buffer.from('\n')]);
      assert.throws(() => parseUsageText(input, { ...config('claude-code'), format }),
        { code: 'USAGE_SOURCE_ENCODING' });
    }
  }
});

test('usage Buffer input preserves valid Unicode and incomplete JSONL byte continuation', () => {
  const line = JSON.stringify({
    type: 'result', uuid: 'buffer-unicode', usage: anthropic, message: 'door 🌍 �',
  }) + '\r\n';
  const text = line + '{"type":';
  const expected = parseUsageText(text, config('claude-code'));
  const actual = parseUsageText(Buffer.from(text), config('claude-code'));
  assert.deepEqual(actual, expected);
  assert.equal(actual.events.length, 1);
  assert.equal(value(actual.events[0], 'inputTokens'), '1100');
  assert.equal(actual.consumedBytes, Buffer.byteLength(line, 'utf8'));
  assert.equal(actual.incompleteTail, true);
});

test('usage Buffer decoding preserves BOM bytes, byte caps and unsupported-type refusal', () => {
  const text = '\uFEFF' + JSON.stringify({
    type: 'result', uuid: 'buffer-bom', usage: anthropic,
  }) + '\r\n';
  const input = Buffer.from(text);
  const options = { ...config('claude-code'), maxBytes: input.length };
  const actual = parseUsageText(input, options);
  assert.deepEqual(actual, parseUsageText(text, options));
  assert.equal(actual.events.length, 1);
  assert.equal(actual.consumedBytes, input.length);
  const limited = parseUsageText(input, { ...options, maxBytes: input.length - 1 });
  assert.equal(limited.events.length, 0);
  assert.equal(limited.consumedBytes, 0);
  assert.ok(limited.coverage.reasons.includes('SOURCE_BYTE_LIMIT'));
  assert.throws(() => parseUsageText(42, options), TypeError);
});

test('invalid input, foreign session and schema metadata cannot expose private payloads', () => {
  const result = parseUsageText('{"secret":"SECRET_BROKEN"\n' +
    JSON.stringify({ type: 'result', uuid: 'result-a', session_id: 'foreign', usage: anthropic }) + '\n', config('claude-code'));
  assert.equal(result.events.length, 0);
  assert.ok(result.coverage.reasons.includes('JSONL_RECORD_INVALID'));
  assert.ok(result.coverage.reasons.includes('SESSION_SCOPE_MISMATCH'));
  assert.ok(!JSON.stringify(result).includes('SECRET_BROKEN'));
  const bounded = parseUsageText('x'.repeat(100), { ...config('claude-code'), maxBytes: 40 });
  assert.equal(bounded.consumedBytes, 0);
  assert.ok(bounded.coverage.reasons.includes('SOURCE_BYTE_LIMIT'));
  assert.equal(Object.keys(normalizeUsage('openai', {}).metrics).length, METRIC_KEYS.length);
});

test('record budget never advances cursor beyond parsed records', () => {
  const rows = ['a', 'b', 'c'].map(uuid => JSON.stringify({ type: 'result', uuid, usage: anthropic }) + '\n');
  const first = parseUsageText(rows.join(''), { ...config('claude-code'), maxRecords: 2 });
  assert.equal(first.events.length, 2);
  assert.equal(first.consumedBytes, Buffer.byteLength(rows[0] + rows[1]));
  assert.ok(first.coverage.reasons.includes('RECORD_LIMIT_REACHED'));
  const next = parseUsageText(rows[2], { ...config('claude-code'), checkpoint: first.checkpoint, maxRecords: 2 });
  assert.equal(next.events.length, 1);
  assert.notEqual(next.events[0].id, first.events[1].id);
  const api = parseUsageText(JSON.stringify([{id:'a', usage:{}}, {id:'b', usage:{}}]), { ...config('openai-api'), maxRecords: 1 });
  assert.equal(api.events.length, 0);
  assert.equal(api.consumedBytes, 0);
});

test('Claude crash/budget zero counters remain unknown and cannot supersede final measured usage', () => {
  const result = adaptUsageRecords([{
    type: 'result', uuid: 'crash-a', session_id: 'session-a', is_error: true,
    subtype: 'error_during_execution',
    usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
  }], config('claude-code'));
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].status, 'partial');
  assert.equal(value(result.events[0], 'inputTokens'), null);
  assert.equal(result.events[0].rawUsage.input_tokens, '0');
  assert.ok(result.coverage.reasons.includes('CLAUDE_ERROR_USAGE_INCOMPLETE'));
});

test('synthetic Codex context-window total without flags is not counted as provider zero usage', () => {
  const row = codexCount({ input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, total_tokens: 200000 });
  const result = adaptUsageRecords([row], config('codex'));
  assert.equal(result.events.length, 0);
  assert.ok(result.coverage.reasons.includes('SYNTHETIC_CONTEXT_WINDOW_SNAPSHOT'));
});

test('mixed-model cumulative session is not assigned to its last model', () => {
  const result = adaptUsageRecords([
    { type: 'session_meta', payload: { id: 'session-a', timestamp } },
    { type: 'turn_context', payload: { model: 'gpt-a' } },
    codexCount(codexUsage(1000, 200)),
    { type: 'turn_context', payload: { model: 'gpt-b' } },
    codexCount(codexUsage(2000, 400)),
  ], config('codex'));
  assert.equal(result.events[1].model, null);
  assert.equal(result.checkpoint.mixedModels, true);
  assert.ok(result.coverage.reasons.includes('AGGREGATE_MODEL_UNKNOWN'));
});

test('new OpenAI cache-write absence does not mean zero ordinary-input cost', () => {
  const result = normalizeUsage('openai', { input_tokens: 1000, input_tokens_details: { cached_tokens: 600 }, output_tokens: 200 });
  assert.equal(value(result, 'uncachedInputTokens'), null);
  assert.equal(value(result, 'nonCacheReadInputTokens'), '400');
});

test('hostile event metadata types do not throw or leak payloads', () => {
  const result = adaptUsageRecords([{ type: 5, id: 'response-a', usage: { input_tokens: 1, output_tokens: 2 } }], config('openai-api'));
  assert.equal(result.events.length, 1);
  const claude = adaptUsageRecords([{ type: 'result', uuid: 'result-a', subtype: 5, usage: anthropic }], config('claude-code'));
  assert.equal(claude.events.length, 1);
});

test('visible-content estimates require exact estimator provenance and remain separate from model calls', () => {
  const row = {
    schemaVersion: 1, id: 'estimate-a', provider: 'openai', model: 'gpt-a', timestamp,
    inputTokens: '123', outputTokens: 0,
    estimator: { name: 'known-tokenizer', version: '1.2.3', model: 'gpt-a', contentScope: 'visible-messages', contentSha256: 'a'.repeat(64), secret: 'SECRET_ESTIMATOR' },
    text: 'SECRET_VISIBLE_TEXT',
  };
  const result = parseUsageText(JSON.stringify(row), config('estimated-usage'));
  assert.equal(result.events.length, 1);
  assert.equal(value(result.events[0], 'inputTokens'), '123');
  assert.equal(result.events[0].metrics.inputTokens.quality, 'estimated');
  assert.equal(value(result.events[0], 'outputTokens'), '0');
  assert.equal(value(result.events[0], 'modelCalls'), null);
  assert.equal(value(result.events[0], 'reasoningTokens'), null);
  assert.equal(result.events[0].source.estimator.contentScope, 'visible-messages');
  assert.ok(result.coverage.reasons.includes('VISIBLE_CONTENT_ESTIMATE'));
  assert.ok(!JSON.stringify(result).includes('SECRET_'));
  const unsupported = structuredClone(row);
  delete unsupported.estimator.version;
  const rejected = adaptUsageRecords([unsupported], config('estimated-usage'));
  assert.equal(rejected.events.length, 0);
  assert.ok(rejected.coverage.reasons.includes('ESTIMATOR_PROVENANCE_REQUIRED'));
});

test('estimated tokenizer cannot be silently assigned to another model', () => {
  const result = adaptUsageRecords([{
    schemaVersion: 1, id: 'estimate-a', provider: 'openai', model: 'model-a', inputTokens: 100,
    estimator: { name: 'tokenizer', version: '1', model: 'model-b', contentScope: 'visible-input', contentSha256: 'b'.repeat(64) },
  }], config('estimated-usage'));
  assert.equal(result.events.length, 0);
  assert.ok(result.coverage.reasons.includes('ESTIMATOR_PROVENANCE_REQUIRED'));
});

test('Claude client cost is a session snapshot, never a per-turn charge', () => {
  const result = adaptUsageRecords([
    { type: 'result', uuid: 'turn-a', session_id: 'session-a', usage: anthropic, total_cost_usd: 0.25 },
    { type: 'result', uuid: 'turn-b', session_id: 'session-a', usage: anthropic, total_cost_usd: 0.5 },
  ], config('claude-code'));
  assert.equal(result.events[0].reportedCost.amount, '0.25');
  assert.equal(result.events[1].reportedCost.amount, '0.5');
  assert.equal(result.events[0].reportedCost.scopeId, result.events[1].reportedCost.scopeId);
  assert.equal(result.events[0].reportedCost.basis, 'client-estimate');
  assert.equal(result.events[0].reportedCost.aggregation, 'snapshot');
});

test('served service tier has explicit provenance and never falls back from an invalid provider field', () => {
  const openai = { input_tokens: 100, output_tokens: 10 };
  const served = adaptUsageRecords([{ id: 'resp-tier', usage: openai, service_tier: 'priority' }], {
    ...config('openai-api'), context: { ...config('openai-api').context, serviceTier: 'default' },
  }).events[0];
  assert.equal(served.serviceTier, 'priority');
  assert.equal(served.source.serviceTierSource, 'provider');
  const configured = adaptUsageRecords([{ id: 'resp-tier', usage: openai }], {
    ...config('openai-api'), context: { ...config('openai-api').context, serviceTier: 'default' },
  }).events[0];
  assert.equal(configured.serviceTier, 'default');
  assert.equal(configured.source.serviceTierSource, 'source-context');
  const unknown = adaptUsageRecords([{ id: 'resp-tier', usage: openai }], config('openai-api')).events[0];
  assert.equal(unknown.serviceTier, null);
  const hostile = adaptUsageRecords([{ id: 'resp-tier', usage: openai, service_tier: { secret: 'SECRET_TIER' } }], {
    ...config('openai-api'), context: { ...config('openai-api').context, serviceTier: 'default' },
  });
  assert.equal(hostile.events[0].serviceTier, null);
  assert.ok(hostile.coverage.reasons.includes('SERVICE_TIER_INVALID'));
  assert.ok(!JSON.stringify(hostile).includes('SECRET_TIER'));
});

test('native Anthropic stream retains served tier; aggregate Claude result does not imply uniform tier', () => {
  const started = adaptUsageRecords([{ type: 'message_start', message: { id: 'msg-tier', model: 'claude-a', usage: { ...anthropic, service_tier: 'priority' } } }], config('anthropic-api'));
  const stopped = adaptUsageRecords([{ type: 'message_stop' }], { ...config('anthropic-api'), checkpoint: started.checkpoint });
  assert.equal(stopped.events[0].serviceTier, 'priority');
  assert.equal(stopped.events[0].source.serviceTierSource, 'provider');
  const aggregate = adaptUsageRecords([{ type: 'result', uuid: 'result-tier', session_id: 'session-a', usage: { ...anthropic, service_tier: 'priority' } }], config('claude-code'));
  assert.equal(aggregate.events[0].serviceTier, null);
  const gemini = adaptUsageRecords([{ responseId: 'resp-tier', usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, serviceTier: 'flex' } }], config('gemini-api'));
  assert.equal(gemini.events[0].serviceTier, 'flex');
});

const auditRow = (event, fields, monotonic) => ({ event, ...fields, utc: timestamp, monotonic_ns: String(monotonic) });
const auditFixture = () => [
  auditRow('session.start', { session: 'session-a', profile_sha256: 'a'.repeat(64) }, 1),
  auditRow('protocol.call', { control_call: 1, method: 'initialize' }, 2),
  auditRow('tool.call', { call: 1, name: 'execute', arguments_sha256: 'b'.repeat(64) }, 3),
  auditRow('backend.dispatch', { call: 1, backend_dispatch: 1 }, 4),
  auditRow('backend.result', { call: 1, backend_dispatch: 1, observed_stdout_bytes: 4096, observed_stderr_bytes: 0, captured_bytes: 4096 }, 5),
  auditRow('tool.result', { call: 1, delivered_serialized_bytes: 120, delivered_text_bytes: 80, delivered_sha256: 'c'.repeat(64), backend_dispatches_total: 1 }, 6),
  auditRow('tool.call', { call: 2, name: 'page' }, 7),
  auditRow('tool.result', { call: 2, delivered_serialized_bytes: 70, delivered_text_bytes: 30, delivered_sha256: 'd'.repeat(64), backend_dispatches_total: 1 }, 8),
  auditRow('session.close', { model_tool_calls: 2, backend_dispatches: 1, service_requests: 1 }, 9),
];

test('Shift audit reuses exact gateway counters without turning pages or launches into model calls', () => {
  const result = adaptUsageRecords(auditFixture(), config('shift-audit'));
  const sum = key => result.events.reduce((total, event) => total + BigInt(value(event, key) ?? '0'), 0n);
  assert.equal(result.events.length, 7);
  assert.equal(sum('toolCalls'), 2n);
  assert.equal(sum('backendDispatches'), 1n);
  assert.equal(sum('serviceRequests'), 1n);
  assert.equal(sum('toolResponseBytes'), 190n);
  assert.ok(result.events.every(event => ['inputTokens', 'outputTokens', 'modelCalls', 'workloadStarts', 'toolRequestBytes'].every(key => value(event, key) === null)));
  assert.ok(result.events.every(event => event.provider === 'shift' && event.model === null && event.serviceTier === null));
  assert.equal(result.checkpoint.audit.closed, true);
  assert.ok(!result.coverage.reasons.includes('AUDIT_CLOSE_COUNTERS_MISMATCH'));
  assert.ok(!result.coverage.reasons.includes('AUDIT_SESSION_NOT_CLOSED'));
  assert.ok(result.coverage.reasons.includes('TOKEN_USAGE_NOT_CAPTURED'));
  assert.equal(result.coverage.complete, false);
});

test('Shift audit namespaces identities by session and semantic event while ignoring copied source paths', () => {
  const a = adaptUsageRecords(auditFixture(), config('shift-audit'));
  const b = adaptUsageRecords(auditFixture(), { ...config('shift-audit'), sourceId: 'copied-file' });
  assert.deepEqual(a.events.map(event => event.id), b.events.map(event => event.id));
  assert.equal(new Set(a.events.map(event => event.id)).size, a.events.length);
  const call = a.events.find(event => event.source.scope === 'neutral-gateway-tool-call');
  const response = a.events.find(event => event.source.scope === 'neutral-gateway-tool-result');
  assert.equal(call.rawUsage.call, response.rawUsage.call);
  assert.notEqual(call.id, response.id);
  assert.equal(value(response, 'toolCalls'), null);
  const backend = a.events.find(event => event.source.scope === 'neutral-gateway-backend-result');
  assert.equal(backend.rawUsage.observed_stdout_bytes, '4096');
  assert.equal(value(backend, 'toolResponseBytes'), null);
  assert.equal(value(backend, 'backendDispatches'), null);
});

test('Shift audit incremental JSONL checkpoint preserves counters and never consumes unparsed records', () => {
  const rows = auditFixture(), text = rows.map(row => JSON.stringify(row) + '\n').join('');
  const first = parseUsageText(text, { ...config('shift-audit'), maxRecords: 4 });
  assert.equal(first.checkpoint.audit.toolCalls, '1');
  assert.equal(first.checkpoint.audit.backendDispatches, '1');
  assert.ok(first.consumedBytes < Buffer.byteLength(text));
  const tail = Buffer.from(text).subarray(first.consumedBytes).toString('utf8');
  const rest = parseUsageText(tail, { ...config('shift-audit'), checkpoint: first.checkpoint });
  assert.equal(rest.checkpoint.audit.toolCalls, '2');
  assert.equal(rest.checkpoint.audit.toolResults, '2');
  assert.equal(rest.checkpoint.audit.serviceRequests, '1');
  assert.equal(rest.checkpoint.audit.closed, true);
  assert.ok(!rest.coverage.reasons.includes('AUDIT_CLOSE_COUNTERS_MISMATCH'));
  assert.ok(!rest.coverage.reasons.includes('AUDIT_SEQUENCE_INVALID'));
  assert.equal(rest.consumedBytes, Buffer.byteLength(tail));
});

test('Shift audit missing fields and inconsistent byte evidence remain unknown rather than zero', () => {
  const rows = [
    auditRow('session.start', { session: 'session-a' }, 2),
    auditRow('tool.call', { call: 1, name: 'execute' }, 1),
    auditRow('tool.result', { call: 1, delivered_serialized_bytes: 3, delivered_text_bytes: 4, delivered_sha256: 'a'.repeat(64) }, 3),
    auditRow('session.close', { model_tool_calls: 1, backend_dispatches: 1 }, 4),
  ];
  const result = adaptUsageRecords(rows, config('shift-audit'));
  const response = result.events.find(event => event.source.scope === 'neutral-gateway-tool-result');
  assert.equal(value(response, 'toolResponseBytes'), null);
  assert.ok(result.coverage.reasons.includes('AUDIT_DELIVERED_METRIC_INVALID'));
  assert.ok(result.coverage.reasons.includes('AUDIT_MONOTONIC_ORDER_INVALID'));
  assert.ok(result.coverage.reasons.includes('AUDIT_CLOSE_COUNTERS_MISMATCH'));
  const noSession = adaptUsageRecords([auditRow('tool.call', { call: 1 }, 1)], {
    ...config('shift-audit'), context: {},
  });
  assert.equal(noSession.events.length, 0);
  assert.ok(noSession.coverage.reasons.includes('SESSION_ID_MISSING'));
});

test('Shift audit retains numeric UTF8 measurements only and never copies request or backend content', () => {
  const text = 'Hello, world 🌍';
  const serialized = JSON.stringify({ content: [{ type: 'text', text }], isError: false });
  const result = adaptUsageRecords([
    auditRow('session.start', { session: 'session-a' }, 1),
    auditRow('tool.call', { call: 1, name: 'SECRET_TOOL', request: 'SECRET_REQUEST' }, 2),
    auditRow('tool.result', { call: 1, delivered_serialized_bytes: Buffer.byteLength(serialized), delivered_text_bytes: Buffer.byteLength(text), delivered_sha256: 'a'.repeat(64), response: serialized, secret: 'SECRET_RESPONSE' }, 3),
    auditRow('session.close', { model_tool_calls: 1, backend_dispatches: 0, service_requests: 0 }, 4),
  ], config('shift-audit'));
  const response = result.events.find(event => event.source.scope === 'neutral-gateway-tool-result');
  assert.equal(value(response, 'toolResponseBytes'), String(Buffer.byteLength(serialized)));
  assert.notEqual(Buffer.byteLength(serialized), serialized.length);
  assert.equal(value(response, 'outputTokens'), null);
  assert.ok(!JSON.stringify(result).includes('SECRET_'));
  assert.ok(!JSON.stringify(result).includes(text));
});

const sdkReceipt = overrides => ({
  schemaVersion: 1, atUtc: timestamp, inputSha256: 'a'.repeat(64),
  cleanClose: true, status: 'passed', connections: 1, cataloguePages: 1,
  calls: 18, cliCount: 17,
  maximumNeutralResultBytes: 1792, maximumActualSdkResultBytes: 1915,
  maximumDecodedIncomingFrameBytes: 1950, maximumDecodedOutgoingFrameBytes: 530,
  frameMeasurement: 'Official transport onmessage/send objects, UTF-8 JSON.stringify plus newline. JSON-RPC overhead measured separately.',
  ...overrides,
});

test('SDK qualification receipt counts observed tools/call service requests and never sums maxima or CLI calls', () => {
  const result = parseUsageText(JSON.stringify(sdkReceipt({
    sdkClient: { file: 'SECRET_PATH' }, toolNames: ['SECRET_TOOL'], content: 'SECRET_PAYLOAD',
  })), { ...config('shift-sdk-receipt'), context: {} });
  assert.equal(result.events.length, 1);
  const event = result.events[0];
  assert.equal(value(event, 'serviceRequests'), '18');
  assert.equal(event.source.scope, 'sdk-qualification-tools-call');
  assert.equal(event.source.schema, 'shift/sdk-qualification-receipt-v1');
  assert.equal(event.status, 'final');
  assert.equal(event.granularity, 'session');
  assert.equal(event.sessionId, null);
  assert.equal(event.model, null);
  assert.ok(['inputTokens', 'outputTokens', 'modelCalls', 'toolCalls', 'backendDispatches',
    'workloadStarts', 'toolRequestBytes', 'toolResponseBytes'].every(key => value(event, key) === null));
  assert.equal(event.rawUsage.calls, '18');
  assert.equal(event.rawUsage.cliCount, '17');
  assert.equal(event.rawUsage.maximumDecodedIncomingFrameBytes, '1950');
  assert.equal(event.rawUsage.maximumDecodedOutgoingFrameBytes, '530');
  assert.equal(result.coverage.complete, false);
  assert.ok(result.coverage.reasons.includes('AGGREGATE_BYTE_TOTALS_UNAVAILABLE'));
  assert.ok(result.coverage.reasons.includes('MODEL_TOOL_CALLS_NOT_OBSERVED'));
  assert.ok(!JSON.stringify(result).includes('SECRET_'));
});

test('SDK receipt identity follows input provenance, receipt timestamp and scope rather than file copies', () => {
  const a = adaptUsageRecords([sdkReceipt()], config('shift-sdk-receipt')).events[0];
  const b = adaptUsageRecords([sdkReceipt()], { ...config('shift-sdk-receipt'), sourceId: 'copy' }).events[0];
  assert.equal(a.id, b.id);
  assert.equal(a.sessionId, 'session-a');
  const next = adaptUsageRecords([sdkReceipt({ atUtc: '2026-12-06T21:40:01.000Z' })], config('shift-sdk-receipt')).events[0];
  assert.notEqual(a.id, next.id);
  const otherInput = adaptUsageRecords([sdkReceipt({ inputSha256: 'b'.repeat(64) })], config('shift-sdk-receipt')).events[0];
  assert.notEqual(a.id, otherInput.id);
});

test('SDK receipt close uncertainty stays partial and failure counters do not prove requests were sent', () => {
  const closeUnconfirmed = adaptUsageRecords([sdkReceipt({ cleanClose: false })], config('shift-sdk-receipt'));
  assert.equal(closeUnconfirmed.events[0].status, 'partial');
  assert.equal(value(closeUnconfirmed.events[0], 'serviceRequests'), '18');
  const failed = adaptUsageRecords([sdkReceipt({ status: 'failed-or-unconfirmed', cleanClose: false })], config('shift-sdk-receipt'));
  assert.equal(failed.events[0].status, 'partial');
  assert.equal(value(failed.events[0], 'serviceRequests'), null);
  assert.equal(failed.events[0].rawUsage.calls, '18');
  assert.ok(failed.coverage.reasons.includes('SDK_RECEIPT_CALL_COMPLETION_UNPROVEN'));
});

test('SDK receipt refuses unknown measurement contracts and invalid or missing numeric evidence', () => {
  for (const override of [
    { frameMeasurement: 'JSON characters' }, { schemaVersion: 2 }, { inputSha256: 'bad' },
    { atUtc: '2026-12-06T21:40:00' }, { cleanClose: undefined },
  ]) {
    const result = adaptUsageRecords([sdkReceipt(override)], config('shift-sdk-receipt'));
    assert.equal(result.events.length, 0);
    assert.ok(result.coverage.reasons.includes('SDK_RECEIPT_SCHEMA_UNSUPPORTED'));
  }
  for (const override of [
    { calls: null }, { calls: Number.MAX_SAFE_INTEGER + 1 },
    { maximumActualSdkResultBytes: -1 }, { cliCount: undefined },
  ]) {
    const result = adaptUsageRecords([sdkReceipt(override)], config('shift-sdk-receipt'));
    assert.equal(result.events.length, 0);
    assert.ok(result.coverage.reasons.includes('SDK_RECEIPT_COUNTER_INVALID'));
  }
  const inconsistent = adaptUsageRecords([sdkReceipt({ maximumActualSdkResultBytes: 2000 })], config('shift-sdk-receipt'));
  assert.equal(inconsistent.events.length, 0);
  assert.ok(inconsistent.coverage.reasons.includes('SDK_RECEIPT_COUNTER_INCONSISTENT'));
});

test('provider string timestamps require an explicit zone, real calendar day and supported precision', () => {
  for (const invalid of [
    '2026-12-06T10:00:00', '2026-02-30T10:00:00Z', '2025-02-29T10:00:00Z',
    '2026-12-06T10:00:00.1234Z', '2026-12-06T24:00:00Z', '2026-12-06T10:00:00+24:00',
    '+010000-01-01T00:00:00.000Z',
  ]) {
    const result = adaptUsageRecords([{ id: 'time-check', timestamp: invalid, usage: { input_tokens: 1, output_tokens: 1 } }], config('openai-api'));
    assert.equal(result.events[0].timestamp, null, invalid);
    assert.equal(result.events[0].observedAt, null, invalid);
    assert.ok(result.coverage.reasons.includes('TIMESTAMP_INVALID'), invalid);
    assert.ok(result.coverage.reasons.includes('TIMESTAMP_UNAVAILABLE'), invalid);
  }
  const zoned = adaptUsageRecords([{ id: 'time-check', timestamp: '2024-02-29T10:00:00.12+02:30', usage: { input_tokens: 1, output_tokens: 1 } }], config('openai-api'));
  assert.equal(zoned.events[0].timestamp, '2024-02-29T07:30:00.120Z');
  assert.ok(!zoned.coverage.reasons.includes('TIMESTAMP_INVALID'));
});

test('provider epoch seconds remain exact in the supported date range and invalid ranges never throw', () => {
  const request = created_at => ({ id: 'epoch-check', created_at, usage: { input_tokens: 1, output_tokens: 1 } });
  const valid = adaptUsageRecords([request(0)], config('openai-api'));
  assert.equal(valid.events[0].timestamp, '1970-01-01T00:00:00.000Z');
  for (const created_at of [Number.MAX_SAFE_INTEGER, 253402300800, -62167219201, 0.1, '0', Infinity]) {
    const result = adaptUsageRecords([request(created_at)], config('openai-api'));
    assert.equal(result.events[0].timestamp, null);
    assert.ok(result.coverage.reasons.includes('TIMESTAMP_INVALID'));
  }
});

test('ambiguous configured and cumulative session timestamps remain unknown on every machine', () => {
  const context = { ...config('openai-api').context, timestamp: '2026-12-06T10:00:00' };
  const api = adaptUsageRecords([{ id: 'time-context', usage: { input_tokens: 1, output_tokens: 1 } }], { ...config('openai-api'), context });
  assert.equal(api.events[0].timestamp, null);
  const codex = adaptUsageRecords([
    { type: 'session_meta', payload: { id: 'session-a', timestamp: '2026-02-30T10:00:00Z' } },
    { type: 'event_msg', timestamp, payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 2, output_tokens: 1 } } } },
  ], config('codex'));
  assert.equal(codex.events[0].timestamp, null);
  assert.equal(codex.events[0].observedAt, timestamp);
  assert.ok(codex.coverage.reasons.includes('TIMESTAMP_INVALID'));
});

test('canonical phase names and aliases survive import without guessing from a role',()=>{
 for(const phase of ['development','qa','testing','coordination','recovery','context-recovery','unclassified']){
  const cfg=config('openai-api');cfg.context.phase=phase;
  const result=adaptUsageRecords([{id:'phase-'+phase,model:'model-a',usage:{input_tokens:1,output_tokens:1}}],cfg);
  assert.equal(result.events[0].phase,phase);
 }
});
