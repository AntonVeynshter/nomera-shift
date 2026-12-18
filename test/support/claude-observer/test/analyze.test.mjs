import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { analyzeJsonl, compactSummary } from '../src/analyze.mjs';
import { analyzeTranscriptFile } from '../observe.mjs';

const SESSION = '11111111-1111-4111-8111-111111111111';
const EXECUTE = 'mcp__measure__execute';
const PAGE = 'mcp__measure__page';
const secretMarker = 'sk-ant-synthetic-secret-DO-NOT-REPORT';
const init = () => ({ type: 'system', subtype: 'init', uuid: 'init-1', session_id: SESSION,
  model: 'claude-test-model', claude_code_version: '2.1.337', tools: [EXECUTE, PAGE], apiKeySource: secretMarker });
const assistant = (id = 'toolu_one', name = EXECUTE, input = { commandId: 'inspect' }) => ({
  type: 'assistant', uuid: 'assistant-1', session_id: SESSION,
  message: { id: 'msg_1', model: 'claude-test-model', usage: { input_tokens: 999, output_tokens: 888 },
    content: [{ type: 'tool_use', id, name, input }] },
});
const result = (content = 'ok', id = 'toolu_one') => ({ type: 'user', uuid: 'user-1', session_id: SESSION,
  message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] },
});
const final = () => ({ type: 'result', subtype: 'success', uuid: 'final-1', session_id: SESSION,
  is_error: false, result: secretMarker, total_cost_usd: 0.125,
  usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 3, cache_creation_input_tokens: 9,
    cache_creation: { ephemeral_5m_input_tokens: 5, ephemeral_1h_input_tokens: 4 } },
});
const jsonl = (events, newline = true) => events.map(event => JSON.stringify(event)).join('\n') + (newline ? '\n' : '');
const trace = (content = 'ok') => [init(), assistant(), result(content), final()];
const codes = report => report.issues.map(issue => issue.code);

test('Unicode cap counts complete decoded result content, separately from serialization and model text', () => {
  const first = 'Ø'.repeat(512); const second = '😀'.repeat(256);
  const events = trace([{ type: 'text', text: first }, { type: 'text', text: second }]);
  events[1].message.content.unshift({ type: 'text', text: '🚀'.repeat(4000) });
  const report = analyzeJsonl(jsonl(events));
  assert.equal(report.status, 'pass');
  assert.equal(report.toolResults[0].textUtf8Bytes, 2048);
  assert(report.toolResults[0].serializedToolResultUtf8Bytes > 2048);
  assert.equal(report.byteMetrics.observedToolTextUtf8Bytes, 2048);
  assert.equal(report.byteMetrics.capStatus, 'pass');
  const oversized = analyzeJsonl(jsonl(trace(first + second + 'x')));
  assert.equal(oversized.status, 'fail');
  assert(codes(oversized).includes('TOOL_TEXT_CAP_EXCEEDED'));
  assert.equal(oversized.byteMetrics.maxToolTextUtf8Bytes, 2049);
});

test('identical IDs preserve occurrence counts and unique calls; conflicting IDs fail', () => {
  const a = assistant(); const r = result('same');
  const report = analyzeJsonl(jsonl([init(), a, structuredClone(a), r, { ...structuredClone(r), isReplay: true }, final()]));
  assert.equal(report.status, 'pass');
  assert.equal(report.counts.modelToolCallUniqueIds, 1);
  assert.equal(report.counts.modelToolUseOccurrences, 2);
  assert.equal(report.counts.toolResultUniqueIds, 1);
  assert.equal(report.counts.toolResultOccurrences, 2);
  assert.equal(report.source.duplicateToolUseOccurrences, 1);
  assert.equal(report.source.duplicateToolResultOccurrences, 1);
  assert.equal(report.byteMetrics.uniqueToolTextUtf8Bytes, 4);
  assert.equal(report.byteMetrics.observedToolTextUtf8Bytes, 8);
  assert.equal(report.counts.backendDispatchCount, null);
  assert(codes(analyzeJsonl(jsonl([init(), a, assistant('toolu_one', EXECUTE, { commandId: 'different' }), r, final()]))).includes('CONFLICTING_TOOL_USE_ID'));
  assert(codes(analyzeJsonl(jsonl([init(), a, r, result('different'), final()]))).includes('CONFLICTING_TOOL_RESULT_ID'));
});

test('final usage is authoritative once; message replays, old finals and cache buckets are not added', () => {
  const old = final(); const latest = final(); latest.uuid = 'final-2';
  latest.usage.input_tokens = 30; latest.usage.output_tokens = 0; latest.total_cost_usd = 0;
  latest.modelUsage = { 'claude-test-model': { inputTokens: 2000, outputTokens: 3000, costUSD: 99 } };
  const a = assistant();
  const report = analyzeJsonl(jsonl([init(), a, structuredClone(a), result(), old, latest, { ...structuredClone(old), isReplay: true }]));
  assert.equal(report.status, 'pass');
  assert.equal(report.usage.sourceResultUuid, 'final-2');
  assert.equal(report.usage.inputTokens, 30);
  assert.equal(report.usage.outputTokens, 0);
  assert.equal(report.usage.cacheCreationInputTokens, 9);
  assert.deepEqual(report.usage.cacheCreationBreakdown, { ephemeral5mInputTokens: 5, ephemeral1hInputTokens: 4 });
  assert.equal(report.usage.reportedCostEstimateUsd, 0);
  assert.equal(report.usage.tokenTotalsSummed, false);
  assert.equal(report.counts.assistantUsageRecords, 2);
  assert.equal(report.counts.assistantUsageUniqueMessageIds, 1);
  assert.equal(report.source.duplicateFinalResultOccurrences, 1);
  const withoutAggregate = final(); delete withoutAggregate.usage.cache_creation_input_tokens;
  assert.equal(analyzeJsonl(jsonl([init(), assistant(), result(), withoutAggregate])).usage.cacheCreationInputTokens, null);
  const conflict = structuredClone(old); conflict.usage.input_tokens += 1;
  const conflicting = analyzeJsonl(jsonl([init(), assistant(), result(), old, conflict]));
  assert.equal(conflicting.status, 'fail');
  assert.equal(conflicting.usage.availability, 'unavailable');
});

test('missing usage, init or final is unavailable/incomplete, never a zero-filled successful run', () => {
  const missingUsage = final(); delete missingUsage.usage; delete missingUsage.total_cost_usd;
  const report = analyzeJsonl(jsonl([init(), assistant(), result(), missingUsage]));
  assert.equal(report.status, 'incomplete');
  assert.equal(report.usage.availability, 'unavailable');
  assert.equal(report.usage.inputTokens, null); assert.equal(report.usage.outputTokens, null);
  assert.equal(report.usage.cacheCreationInputTokens, null); assert.equal(report.usage.reportedCostEstimateUsd, null);
  assert.equal(analyzeJsonl(jsonl(trace().slice(1))).status, 'incomplete');
  assert.equal(analyzeJsonl(jsonl(trace().slice(0, -1))).status, 'incomplete');
  const empty = analyzeJsonl(''); assert.equal(empty.status, 'incomplete'); assert.equal(empty.byteMetrics.capStatus, 'unavailable');
  const brokenInit = init(); delete brokenInit.model; delete brokenInit.session_id;
  const absent = analyzeJsonl(jsonl([brokenInit, assistant(), result(), final()]));
  assert.equal(absent.status, 'incomplete'); assert.equal(absent.init.model, null); assert.equal(absent.init.sessionId, null);
  const withoutOutcome = final(); delete withoutOutcome.is_error;
  assert.equal(analyzeJsonl(jsonl([init(), assistant(), result(), withoutOutcome])).clientOutcome.reportedSuccess, null);
});

test('unknown content and both tool inventories fail explicitly without retaining raw secrets', () => {
  const events = trace([{ type: 'text', text: 'safe' }, { type: 'image', source: { data: secretMarker } }]);
  events[1].message.content[0].input.token = secretMarker;
  const report = analyzeJsonl(jsonl(events));
  assert.equal(report.status, 'fail');
  assert.equal(report.toolResults[0].textUtf8Bytes, null);
  assert.equal(report.byteMetrics.observedToolTextUtf8Bytes, null);
  assert.equal(report.byteMetrics.capStatus, 'unavailable');
  assert(!JSON.stringify(report).includes(secretMarker));
  const advertised = init(); advertised.tools.push('Bash');
  assert(codes(analyzeJsonl(jsonl([advertised, assistant(), result(), final()]))).includes('UNEXPECTED_ADVERTISED_TOOL'));
  assert(codes(analyzeJsonl(jsonl([init(), assistant('toolu_one', 'Bash'), result(), final()]))).includes('UNEXPECTED_INVOKED_TOOL'));
  const controlInit = init(); controlInit.tools.push('EndConversation');
  const control = jsonl([controlInit, assistant('toolu_end', 'EndConversation', {}), final()]);
  assert.equal(analyzeJsonl(control).status, 'fail');
  const permitted = analyzeJsonl(control, { allowEndConversation: true });
  assert.equal(permitted.status, 'pass'); assert.equal(permitted.counts.declaredNonIoUniqueIds, 1);
  assert.equal(permitted.counts.measureIoUniqueIds, 0); assert.equal(permitted.byteMetrics.capStatus, 'unavailable');
});

test('invalid UTF-8/JSON, truncated tails, inconsistent sessions and error finals never pass', () => {
  const complete = jsonl(trace(), false);
  const noNewline = analyzeJsonl(complete); assert.equal(noNewline.status, 'pass'); assert.equal(noNewline.source.finalNewlineMissing, true);
  const invalid = analyzeJsonl(complete + '\n{"secret":"' + secretMarker);
  assert.equal(invalid.status, 'fail'); assert(codes(invalid).includes('INVALID_JSONL_RECORD'));
  assert(!JSON.stringify(invalid).includes(secretMarker));
  assert(codes(analyzeJsonl(Buffer.concat([Buffer.from(complete), Buffer.from([255])]))).includes('INVALID_UTF8'));
  const aborted = trace(); aborted[3].is_error = true; aborted[3].subtype = 'error_during_execution';
  assert.equal(analyzeJsonl(jsonl(aborted)).status, 'fail');
  const mismatch = trace(); mismatch[3].session_id = '22222222-2222-4222-8222-222222222222';
  assert(codes(analyzeJsonl(jsonl(mismatch))).includes('SESSION_ID_MISMATCH'));
  assert.equal(analyzeJsonl(jsonl([init(), assistant(), final()])).status, 'incomplete');
  assert.equal(analyzeJsonl(jsonl([init(), result(), final()])).status, 'incomplete');
});

test('timing is an observed tool occurrence, with missing flags and no semantic or backend inference', () => {
  const events = trace().map((event, index) => ({ receivedAt: '2026-01-01T00:00:00.000Z', elapsedMs: index * 250, event }));
  const report = analyzeJsonl(jsonl(events), { sourceCommandCount: 7 });
  assert.equal(report.timing.firstTool.elapsedMs, 250);
  assert.equal(report.timing.firstToolTimestampMissing, false);
  assert.equal(report.timing.firstCorrectAction, null);
  assert.equal(report.counts.sourceCommandCount, 7); assert.equal(report.counts.backendDispatchCount, null);
  const plain = analyzeJsonl(jsonl(trace()));
  assert.equal(plain.timing.firstTool.elapsedMs, null); assert.equal(plain.timing.firstToolTimestampMissing, true);
  assert.equal(plain.counts.sourceCommandCount, null);
  assert.equal(compactSummary(plain).firstCorrectAction, null);
  const timed = trace(); timed[1].timestamp = '2026-01-01T00:00:00.123Z';
  assert.equal(analyzeJsonl(jsonl(timed)).timing.firstTool.timestampSource, 'event.timestamp');
});

test('file API is read-only for input, writes only explicit new report, keeps CLI output bounded and refuses overwrite', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-observer-test-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const inputPath = path.join(directory, 'input.jsonl'); const reportPath = path.join(directory, 'report.json');
  const original = jsonl(trace('payload ' + secretMarker)); fs.writeFileSync(inputPath, original);
  const written = analyzeTranscriptFile({ inputPath, reportPath });
  assert.equal(written.exitCode, 0); assert.equal(written.summary.report.created, true);
  assert.equal(fs.readFileSync(inputPath, 'utf8'), original);
  assert(!fs.readFileSync(reportPath, 'utf8').includes(secretMarker));
  const priorReport = fs.readFileSync(reportPath);
  assert.throws(() => analyzeTranscriptFile({ inputPath, reportPath }), error => error.code === 'REPORT_ALREADY_EXISTS');
  assert.deepEqual(fs.readFileSync(reportPath), priorReport);
  const entry = fileURLToPath(new URL('../observe.mjs', import.meta.url));
  const cli = spawnSync(process.execPath, [entry, '--input', inputPath, '--report', path.join(directory, 'second.json'), '--source-command-count', '2'], { encoding: 'utf8' });
  assert.equal(cli.status, 0); assert.equal(cli.stderr, '');
  assert(Buffer.byteLength(cli.stdout + cli.stderr, 'utf8') <= 2048);
  assert(!cli.stdout.includes(secretMarker)); assert.equal(JSON.parse(cli.stdout).sourceCommandCount, 2);
  const duplicate = spawnSync(process.execPath, [entry, '--input', inputPath, '--report', reportPath], { encoding: 'utf8' });
  assert.equal(duplicate.status, 3); assert.equal(JSON.parse(duplicate.stdout).error.code, 'REPORT_ALREADY_EXISTS');
});

test('unfinished live tails and partial/full tool name conflicts cannot hide behind an earlier final', () => {
  const later = { type: 'assistant', uuid: 'assistant-later', session_id: SESSION,
    message: { id: 'msg_later', content: [{ type: 'text', text: 'A new unfinished turn.' }] } };
  const unfinished = analyzeJsonl(jsonl([...trace(), later]));
  assert.equal(unfinished.status, 'incomplete');
  assert(codes(unfinished).includes('LIVE_EVENTS_AFTER_FINAL_RESULT'));
  assert.equal(unfinished.finalResults.unfinishedSemanticTailCount, 1);
  const replay = { ...structuredClone(later), isReplay: true };
  assert.equal(analyzeJsonl(jsonl([...trace(), replay])).status, 'pass');
  assert.equal(analyzeJsonl(jsonl([...trace(), { type: 'system', subtype: 'status', status: null }])).status, 'pass');
  const partial = { type: 'stream_event', uuid: 'partial-1', session_id: SESSION,
    event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_one', name: PAGE, input: {} } } };
  const conflict = analyzeJsonl(jsonl([init(), partial, assistant(), result(), final()]));
  assert.equal(conflict.status, 'fail'); assert(codes(conflict).includes('PARTIAL_FULL_TOOL_NAME_MISMATCH'));
  partial.event.content_block.name = EXECUTE;
  assert.equal(analyzeJsonl(jsonl([init(), partial, assistant(), result(), final()])).status, 'pass');
  assert.equal(analyzeJsonl(jsonl([init(), partial, final()])).status, 'incomplete');
});
