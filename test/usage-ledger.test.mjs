import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { importUsage, readUsage, usageStatus, validateUsageProfile } from '../src/usage-ledger.mjs';
import { emptyMetrics, metric } from '../src/usage-normalize.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
function setup(t, overrides = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-usage-ledger-')));
  fs.mkdirSync(path.join(root, 'data'));
  const profile = { projectId: 'ledger-test', root, privateRoot: path.join(root, '.nomera-shift'),
    usage: { schemaVersion: 1, allowedRoots: ['data'],
      sources: [{ id: 'one', adapter: 'openai-api', path: 'data/source.json', scopeId: 'test-account', context: {} }], ...overrides } };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, profile, source: path.join(root, 'data', 'source.json'), database: path.join(root, '.nomera-shift', 'usage', 'ledger.sqlite') };
}
function event(id = 'request-1', overrides = {}) {
  return { schemaVersion: 1, id: hash(id), projectId: 'ledger-test',
    provider: 'openai', model: 'test-model', client: 'fixture', agentId: 'agent-1', sessionId: 'session-1', role: 'developer',
    taskId: 'task-1', runId: 'run-1', attemptId: 'attempt-1', machineId: 'machine-1', phase: 'development',
    timestamp: '2026-12-06T10:00:00.000Z', observedAt: '2026-12-06T10:00:01.000Z',
    status: 'final', granularity: 'request', overlapKey: hash('scope-session-1'), revision: null,
    metrics: { ...emptyMetrics(), inputTokens: metric('1000'), outputTokens: metric('200'), modelCalls: metric('1') },
    source: { adapter: 'openai-api', scopeId: 'test-account', requestId: id, version: '1', cumulative: false },
    rawUsage: { input_tokens: '1000', output_tokens: '200' }, ...overrides };
}
function parser(text) {
  const events = JSON.parse(text);
  return { events, diagnostics: [], coverage: { complete: true, reasons: [], observedRecords: events.length, acceptedRecords: events.length },
    consumedBytes: Buffer.byteLength(text), checkpoint: { schemaVersion: 1, ordinal: events.length } };
}
const inject = { parse: parser };
function write(file, value) { fs.writeFileSync(file, JSON.stringify(value)); }

test('queries on absent telemetry never create storage and never claim zero coverage', t => {
  const f = setup(t);
  const result = readUsage(f.profile);
  assert.equal(result.initialized, false);
  assert.equal(result.coverage.complete, false);
  assert.deepEqual(result.records, []);
  assert.equal(result.sources[0].coverage.reasons[0], 'SOURCE_NOT_IMPORTED');
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift')), false);
  assert.equal(usageStatus(f.profile).observedRecords, 0);
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift')), false);
});

test('missing configuration is unavailable while configured unknown source fails safely', t => {
  const f = setup(t);
  const unconfigured = { ...f.profile }; delete unconfigured.usage;
  assert.equal(usageStatus(unconfigured).coverage.complete, false);
  assert.throws(() => importUsage(f.profile, { sourceId: 'other' }), error => error.code === 'USAGE_SOURCE_UNKNOWN');
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift')), false);
});

test('import is atomic, exact and idempotent including overlapping source copies', t => {
  const f = setup(t);
  write(f.source, [event()]);
  assert.equal(importUsage(f.profile, { sourceId: 'one' }, inject).inserted, 1);
  assert.equal(importUsage(f.profile, { sourceId: 'one' }, inject).status, 'unchanged');
  const second = path.join(f.root, 'data', 'copy.json'); fs.copyFileSync(f.source, second);
  f.profile.usage.sources.push({ id: 'copy', adapter: 'openai-api', path: 'data/copy.json', scopeId: 'test-account' });
  assert.equal(importUsage(f.profile, { sourceId: 'copy' }, inject).duplicates, 1);
  const result = readUsage(f.profile);
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].metrics.inputTokens.value, '1000');
  assert.equal(result.conflicts, 0);
});

test('a genuine retry counts as distinct consumption; successor attribution remains intact', t => {
  const f = setup(t);
  write(f.source, [event(), event('retry-2', { agentId: 'successor', sessionId: 'session-2', attemptId: 'attempt-2' })]);
  importUsage(f.profile, { sourceId: 'one' }, inject);
  assert.equal(readUsage(f.profile).records.length, 2);
  assert.equal(readUsage(f.profile, { agentId: 'successor' }).records[0].attemptId, 'attempt-2');
  assert.equal(readUsage(f.profile, { taskId: 'task-1' }).records.length, 2);
});

test('all records and source checkpoint roll back on invalid event', t => {
  const f = setup(t);
  write(f.source, [event(), event('bad', { projectId: 'other-project' })]);
  assert.throws(() => importUsage(f.profile, { sourceId: 'one' }, inject), error => error.code === 'USAGE_EVENT_INVALID');
  const result = readUsage(f.profile);
  assert.equal(result.records.length, 0);
  assert.equal(result.sources[0].lastImportedAt, null);
  write(f.source, [event()]);
  assert.equal(importUsage(f.profile, { sourceId: 'one' }, inject).inserted, 1);
});

test('conflicting final totals are excluded from accounting and remain explicit', t => {
  const f = setup(t);
  const changed = event(); changed.metrics.inputTokens = metric('1001');
  write(f.source, [event(), changed]);
  assert.equal(importUsage(f.profile, { sourceId: 'one' }, inject).conflicts, 1);
  const result = readUsage(f.profile);
  assert.equal(result.totalRecords, 1);
  assert.equal(result.records.length, 0);
  assert.equal(result.excludedRecords, 1);
  assert.ok(result.coverage.reasons.includes('CONFLICTING_USAGE_RECORDS'));
});

test('a reliable later provider revision replaces the same request without addition', t => {
  const f = setup(t);
  const next = event('request-1', { revision: 2 }); next.metrics.outputTokens = metric('205');
  write(f.source, [event('request-1', { revision: 1 }), next]);
  const result = importUsage(f.profile, { sourceId: 'one' }, inject);
  assert.equal(result.updated, 1);
  assert.equal(readUsage(f.profile).records[0].metrics.outputTokens.value, '205');
  assert.equal(readUsage(f.profile).records.length, 1);
});

test('partial then final usage replaces rather than adds, including timestamps', t => {
  const f = setup(t);
  const partial = event('request-1', { status: 'partial' }); partial.metrics.outputTokens = metric('20');
  write(f.source, [partial, event('request-1', { observedAt: '2026-12-06T10:01:00Z' })]);
  assert.equal(importUsage(f.profile, { sourceId: 'one' }, inject).updated, 1);
  assert.equal(readUsage(f.profile).records[0].metrics.outputTokens.value, '200');
});

test('session totals and component requests never both enter accounting', t => {
  const f = setup(t);
  write(f.source, [event(), event('session-total', { granularity: 'session', source: { adapter: 'openai-api', scopeId: 'test-account', requestId: 'session-total', version: '1', cumulative: true } })]);
  importUsage(f.profile, { sourceId: 'one' }, inject);
  const result = readUsage(f.profile);
  assert.equal(result.excludedRecords, 2);
  assert.equal(result.records.length, 0);
  assert.ok(result.coverage.reasons.includes('OVERLAPPING_USAGE_GRANULARITIES'));
});

test('read filters use half-open time ranges and retain unknown-filter coverage', t => {
  const f = setup(t);
  write(f.source, [event(), event('later', { timestamp: '2026-12-06T11:00:00Z' }), event('unknown-time', { timestamp: null })]);
  importUsage(f.profile, { sourceId: 'one' }, inject);
  const result = readUsage(f.profile, { from: '2026-12-06T10:00:00Z', to: '2026-12-06T11:00:00Z' });
  assert.equal(result.records.length, 1);
  assert.equal(result.unknownFilterRecords, 1);
  assert.equal(result.coverage.complete, false);
  assert.throws(() => readUsage(f.profile, { projectId: 'other-project' }), error => error.code === 'USAGE_PROJECT_MISMATCH');
  const page = readUsage(f.profile, { limit: 1 });
  assert.equal(page.nextOffset, 1);
  assert.ok(page.coverage.reasons.includes('PAGINATED_RESULT'));
});

test('source scope and credential filename refusals precede ledger writes', t => {
  const f = setup(t);
  const outside = path.join(f.root, 'outside.json'); write(outside, [event()]);
  f.profile.usage.sources[0].path = 'outside.json';
  assert.throws(() => importUsage(f.profile, { sourceId: 'one' }, inject), error => error.code === 'USAGE_SOURCE_OUTSIDE_ROOTS');
  f.profile.usage.sources[0].path = 'data/.env';
  assert.throws(() => validateUsageProfile(f.profile), error => error.code === 'USAGE_SOURCE_REFUSED');
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift')), false);
});

test('bounded source and event cap failures do not advance checkpoints', t => {
  const f = setup(t, { maxSourceBytes: 16 });
  write(f.source, [event()]);
  assert.throws(() => importUsage(f.profile, { sourceId: 'one' }, inject), error => error.code === 'USAGE_SOURCE_TOO_LARGE');
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift')), false);
  f.profile.usage.maxSourceBytes = 65536; f.profile.usage.maxEvents = 1;
  write(f.source, [event(), event('extra')]);
  assert.throws(() => importUsage(f.profile, { sourceId: 'one' }, inject), error => error.code === 'USAGE_PARSE_INVALID');
  assert.equal(readUsage(f.profile).records.length, 0);
});

test('raw body and synthetic secret fields are dropped, token integer strings stay exact', t => {
  const f = setup(t);
  const value = event(); value.prompt = 'SYNTHETIC_SECRET_MARKER'; value.source.secret = 'SYNTHETIC_SECRET_MARKER';
  value.rawUsage.secret = 'SYNTHETIC_SECRET_MARKER'; value.metrics.inputTokens = metric('90071992547409931234567890');
  write(f.source, [value]); importUsage(f.profile, { sourceId: 'one' }, inject);
  const result = readUsage(f.profile);
  assert.equal(result.records[0].metrics.inputTokens.value, '90071992547409931234567890');
  assert.equal(JSON.stringify(result).includes('SYNTHETIC_SECRET_MARKER'), false);
  assert.equal(fs.readFileSync(f.database).includes(Buffer.from('SYNTHETIC_SECRET_MARKER')), false);
});

test('read-only database inspection changes no directory entries or database bytes', t => {
  const f = setup(t);
  write(f.source, [event()]); importUsage(f.profile, { sourceId: 'one' }, inject);
  const before = fs.readFileSync(f.database); const entries = fs.readdirSync(path.dirname(f.database));
  readUsage(f.profile); usageStatus(f.profile);
  assert.deepEqual(fs.readFileSync(f.database), before);
  assert.deepEqual(fs.readdirSync(path.dirname(f.database)), entries);
});

test('database refuses a different project identity', t => {
  const f = setup(t);
  write(f.source, [event()]); importUsage(f.profile, { sourceId: 'one' }, inject);
  assert.throws(() => readUsage({ ...f.profile, projectId: 'different' }), error => error.code === 'USAGE_STORAGE_IDENTITY');
  const before = fs.readFileSync(f.database);
  assert.throws(() => importUsage({ ...f.profile, projectId: 'different' }, { sourceId: 'one' }, inject), error => error.code === 'USAGE_STORAGE_IDENTITY');
  assert.deepEqual(fs.readFileSync(f.database), before);
});

test('symlinked source directory and database journal are rejected', t => {
  const f = setup(t);
  const outside = path.join(f.root, 'other'); fs.mkdirSync(outside); write(path.join(outside, 'source.json'), [event()]);
  const linked = path.join(f.root, 'link');
  try { fs.symlinkSync(outside, linked, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (error) { if (['EPERM','EACCES'].includes(error.code)) { t.skip('OS does not permit link fixture'); return; } throw error; }
  f.profile.usage.allowedRoots = ['link']; f.profile.usage.sources[0].path = 'link/source.json';
  assert.throws(() => importUsage(f.profile, { sourceId: 'one' }, inject), error => error.code === 'SYMLINK_PATH_REFUSED');
  f.profile.usage.allowedRoots = ['data']; f.profile.usage.sources[0].path = 'data/source.json';
  write(f.source, [event()]); importUsage(f.profile, { sourceId: 'one' }, inject);
  fs.symlinkSync(outside, f.database + '-journal', process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => readUsage(f.profile), error => error.code === 'SYMLINK_PATH_REFUSED');
  fs.unlinkSync(f.database + '-journal');
  fs.renameSync(f.database, f.database + '.original');
  try { fs.symlinkSync(f.database + '.original', f.database, 'file'); }
  catch (error) { if (['EPERM','EACCES'].includes(error.code)) { t.diagnostic('File symlink requires elevated Windows privilege; directory junction refusal verified'); return; } throw error; }
  assert.throws(() => readUsage(f.profile), error => error.code === 'SYMLINK_PATH_REFUSED');
});

test('JSONL import resumes from confirmed byte checkpoint after an incomplete record', t => {
  const f = setup(t);
  f.profile.usage.sources[0].format = 'jsonl';
  const lines = [event(), event('request-2')].map(JSON.stringify);
  fs.writeFileSync(f.source, lines[0] + '\n' + lines[1].slice(0,20));
  const inputs = [];
  const parseLines = (text, config) => {
    inputs.push(text);
    const records = text.split('\n'); let consumedBytes = 0; const events = [];
    for (const line of records) {
      if (!line) { consumedBytes += 1; continue; }
      try { events.push(JSON.parse(line)); consumedBytes += Buffer.byteLength(line) + (text.endsWith(line) ? 0 : 1); }
      catch { break; }
    }
    const partial = consumedBytes < Buffer.byteLength(text);
    return { events, consumedBytes: Math.min(consumedBytes, Buffer.byteLength(text)), checkpoint: { schemaVersion: 1, ordinal: (config.checkpoint?.ordinal || 0) + events.length },
      coverage: { complete: !partial, reasons: partial ? ['PARTIAL_JSON'] : [], observedRecords: events.length, acceptedRecords: events.length }, diagnostics: [] };
  };
  const first = importUsage(f.profile, { sourceId: 'one' }, { parse: parseLines });
  assert.equal(first.inserted, 1); assert.equal(first.coverage.complete, false);
  fs.appendFileSync(f.source, lines[1].slice(20) + '\n');
  const second = importUsage(f.profile, { sourceId: 'one' }, { parse: parseLines });
  assert.equal(second.inserted, 1);
  assert.equal(inputs[1].startsWith(lines[1]), true);
  assert.equal(readUsage(f.profile).records.length, 2);
});

test('rotation preserves confirmed records and marks missing historical coverage', t => {
  const f = setup(t);
  write(f.source, [event()]); importUsage(f.profile, { sourceId: 'one' }, inject);
  fs.renameSync(f.source, f.source + '.rotated'); write(f.source, [event('request-2')]);
  importUsage(f.profile, { sourceId: 'one' }, inject);
  const result = readUsage(f.profile);
  assert.equal(result.records.length, 2);
  assert.ok(result.coverage.reasons.includes('SOURCE_ROTATED_OR_REWRITTEN'));
});

test('real OpenAI adapter normalizes cache/reasoning subsets without raw content', t => {
  const f = setup(t);
  write(f.source, { id: 'resp-real-shape', model: 'test-model', created_at: 1796551200, usage: {
    input_tokens: 1000, input_tokens_details: { cached_tokens: 600 }, output_tokens: 200, output_tokens_details: { reasoning_tokens: 80 } },
    output: [{ text: 'SYNTHETIC_SECRET_MARKER' }] });
  const result = importUsage(f.profile, { sourceId: 'one' });
  assert.equal(result.inserted, 1);
  const record = readUsage(f.profile).records[0];
  assert.equal(record.metrics.inputTokens.value, '1000');
  assert.equal(record.metrics.outputTokens.value, '200');
  assert.equal(record.metrics.cacheReadTokens.value, '600');
  assert.equal(record.metrics.reasoningTokens.value, '80');
  assert.equal(record.rawUsage['input_tokens_details.cached_tokens'], '600');
  assert.equal(typeof record.source.schema, 'string');
  assert.equal(JSON.stringify(record).includes('SYNTHETIC_SECRET_MARKER'), false);
});


test('usage pricing and comparison configuration stays bounded', t => {
  const f = setup(t, { prices: [], comparisons: [] });
  assert.equal(validateUsageProfile(f.profile).sources.length, 1);
  f.profile.usage.comparisons = new Array(1001).fill({});
  assert.throws(() => validateUsageProfile(f.profile), error => error.code === 'USAGE_PROFILE_INVALID');
  assert.equal(fs.existsSync(path.join(f.root, '.nomera-shift')), false);
});

test('configuration drift and removed sources cannot report complete coverage', t => {
  const f = setup(t); write(f.source, [event()]); importUsage(f.profile, { sourceId: 'one' }, inject);
  assert.equal(readUsage(f.profile).coverage.complete, true);
  f.profile.usage.sources[0].scopeId = 'changed-account';
  assert.ok(readUsage(f.profile).coverage.reasons.includes('SOURCE_CONFIG_CHANGED'));
  f.profile.usage.sources = [];
  const result = readUsage(f.profile);
  assert.ok(result.coverage.reasons.includes('SOURCE_NO_LONGER_CONFIGURED'));
  assert.equal(result.records.length, 1);
});

test('read refuses WAL mode without creating SQLite sidecars', t => {
  const f = setup(t); write(f.source, [event()]); importUsage(f.profile, { sourceId: 'one' }, inject);
  const db = new DatabaseSync(f.database); db.exec('PRAGMA journal_mode = WAL'); db.close();
  const before = fs.readFileSync(f.database); const entries = fs.readdirSync(path.dirname(f.database));
  assert.throws(() => readUsage(f.profile), error => ['USAGE_STORAGE_BUSY', 'USAGE_STORAGE_REFUSED'].includes(error.code));
  assert.deepEqual(fs.readFileSync(f.database), before);
  assert.deepEqual(fs.readdirSync(path.dirname(f.database)), entries);
});

test('real Anthropic stream checkpoints reconcile partial snapshots into one final request', t => {
  const f = setup(t); Object.assign(f.profile.usage.sources[0], { adapter: 'anthropic-api', format: 'jsonl', streaming: true });
  const first = { timestamp: '2026-12-06T10:00:00Z', type: 'message_start', message: { id: 'msg-stream', model: 'test-model', usage: { input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, service_tier: 'standard' } } };
  fs.writeFileSync(f.source, JSON.stringify(first) + '\n');
  assert.equal(importUsage(f.profile, { sourceId: 'one' }).inserted, 1);
  const delta = { timestamp: '2026-12-06T10:00:01Z', type: 'message_delta', usage: { output_tokens: 30 } };
  fs.appendFileSync(f.source, JSON.stringify(delta) + '\n');
  assert.equal(importUsage(f.profile, { sourceId: 'one' }).updated, 1);
  fs.appendFileSync(f.source, JSON.stringify({ timestamp: '2026-12-06T10:00:02Z', type: 'message_stop' }) + '\n');
  const result = importUsage(f.profile, { sourceId: 'one' });
  assert.equal(result.updated, 1); assert.equal(result.conflicts, 0);
  const records = readUsage(f.profile).records;
  assert.equal(records.length, 1); assert.equal(records[0].status, 'final');
  assert.equal(records[0].metrics.inputTokens.value, '100');
  assert.equal(records[0].metrics.outputTokens.value, '30');
  assert.equal(records[0].serviceTier, 'standard');
  assert.equal(records[0].source.serviceTierSource, 'provider');
  assert.equal(readUsage(f.profile).coverage.complete, true);
});

test('real Codex cumulative snapshots replace on proven append and preserve incomplete session scope', t => {
  const f = setup(t); Object.assign(f.profile.usage.sources[0], { adapter: 'codex', format: 'jsonl' });
  const meta = { type: 'session_meta', payload: { id: 'session-codex', timestamp: '2026-12-06T10:00:00Z', model: 'test-model' } };
  const count = (input, output) => ({ timestamp: '2026-12-06T10:01:00Z', type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: { input_tokens: input, output_tokens: output, cached_input_tokens: 0, reasoning_output_tokens: 0, total_tokens: input + output },
    last_token_usage: { input_tokens: input, output_tokens: output } } } });
  fs.writeFileSync(f.source, [meta, count(100, 10)].map(JSON.stringify).join('\n') + '\n');
  assert.equal(importUsage(f.profile, { sourceId: 'one' }).inserted, 1);
  fs.appendFileSync(f.source, JSON.stringify(count(300, 30)) + '\n');
  assert.equal(importUsage(f.profile, { sourceId: 'one' }).updated, 1);
  const result = readUsage(f.profile);
  assert.equal(result.records.length, 1);
  assert.equal(result.records[0].metrics.inputTokens.value, '300');
  assert.equal(result.records[0].metrics.modelCalls.value, null);
  assert.equal(result.coverage.complete, false);
  assert.ok(result.coverage.reasons.includes('SESSION_CUMULATIVE_SCOPE'));
});

test('limited estimates preserve tokenizer provenance without inventing calls or billing', t => {
  const f = setup(t); f.profile.usage.sources[0].adapter = 'estimated-usage';
  const estimate = { schemaVersion: 1, id: 'visible-1', provider: 'openai', model: 'test-model', timestamp: '2026-12-06T10:00:00Z',
    inputTokens: '123', outputTokens: '45', estimator: { name: 'local-tokenizer', version: '1', model: 'test-model',
      contentScope: 'visible-messages', contentSha256: hash('synthetic-content'), rawPrompt: 'SYNTHETIC_SECRET_MARKER' } };
  write(f.source, estimate); assert.equal(importUsage(f.profile, { sourceId: 'one' }).inserted, 1);
  const result = readUsage(f.profile); const record = result.records[0];
  assert.equal(record.metrics.inputTokens.quality, 'estimated'); assert.equal(record.metrics.modelCalls.value, null);
  assert.equal(record.source.estimator.contentSha256, hash('synthetic-content'));
  assert.equal(record.reportedCost, undefined); assert.equal(result.coverage.complete, false);
  assert.equal(JSON.stringify(record).includes('SYNTHETIC_SECRET_MARKER'), false);
});

test('Claude reported USD stays an explicitly scoped client snapshot, not per-turn actual cost', t => {
  const f = setup(t); Object.assign(f.profile.usage.sources[0], { adapter: 'claude-code', format: 'jsonl' });
  const result = (uuid, amount) => ({ type: 'result', uuid, session_id: 'session-cost', timestamp: '2026-12-06T10:00:00Z',
    subtype: 'success', usage: { input_tokens: 100, output_tokens: 20 }, modelUsage: { 'test-model': {} }, total_cost_usd: amount });
  fs.writeFileSync(f.source, [result('turn-one', '0.123456789'), result('turn-two', '0.2')].map(JSON.stringify).join('\n') + '\n');
  assert.equal(importUsage(f.profile, { sourceId: 'one' }).inserted, 2);
  const records = readUsage(f.profile).records;
  assert.equal(records[0].reportedCost.basis, 'client-estimate');
  assert.equal(records[0].reportedCost.aggregation, 'snapshot');
  assert.equal(records[0].reportedCost.scopeId, records[1].reportedCost.scopeId);
  assert.deepEqual(new Set(records.map(record => record.reportedCost.amount)), new Set(['0.123456789', '0.2']));
});


test('completed stream in one batch resolves only its partial-usage warning', t => {
  const f = setup(t); Object.assign(f.profile.usage.sources[0], { adapter: 'anthropic-api', format: 'jsonl', streaming: true });
  const timestamp = '2026-12-06T10:00:00Z';
  const records = [
    { timestamp, type: 'message_start', message: { id: 'msg-single-batch', model: 'test-model', usage: {
      input_tokens: 100, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
    { timestamp, type: 'message_delta', usage: { output_tokens: 20 } },
    { timestamp, type: 'message_stop' },
  ];
  fs.writeFileSync(f.source, records.map(JSON.stringify).join('\n') + '\n');
  const result = importUsage(f.profile, { sourceId: 'one' });
  assert.equal(result.coverage.complete, true);
  assert.equal(result.inserted, 1); assert.equal(result.updated, 2);
  assert.equal(readUsage(f.profile).records[0].metrics.outputTokens.value, '20');
});

test('consumed malformed JSONL coverage survives later valid append', t => {
  const f = setup(t); f.profile.usage.sources[0].format = 'jsonl';
  const request = id => ({ id, model: 'test-model', created: 1796551200, usage: { input_tokens: 100, output_tokens: 20 } });
  fs.writeFileSync(f.source, '{not-json}\n' + JSON.stringify(request('resp-valid-one')) + '\n');
  const first = importUsage(f.profile, { sourceId: 'one' });
  assert.ok(first.coverage.reasons.includes('JSONL_RECORD_INVALID'));
  fs.appendFileSync(f.source, JSON.stringify(request('resp-valid-two')) + '\n');
  const second = importUsage(f.profile, { sourceId: 'one' });
  assert.equal(second.coverage.complete, false);
  assert.ok(second.coverage.reasons.includes('JSONL_RECORD_INVALID'));
  assert.equal(readUsage(f.profile).records.length, 2);
});
