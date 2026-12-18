import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { adaptUsageRecords, parseUsageText } from '../src/usage-adapters.mjs';
import { emptyMetrics, metric, METRIC_KEYS } from '../src/usage-normalize.mjs';
import { importUsage, readUsage, usageStatus } from '../src/usage-ledger.mjs';
import { summarizeUsage, briefUsage, usageSummaryCsv } from '../src/usage-report.mjs';

const projectId = 'claude-partial-fixture';
const timestamp = '2026-12-06T10:00:00.000Z';
const context = { model: 'fixture-model', timestamp, taskId: 'fixture-task', sessionId: 'fixture-session' };
const config = adapter => ({ adapter, projectId, scopeId: 'fixture-account', context });
const usage = { input_tokens: 3, cache_read_input_tokens: 7, cache_creation_input_tokens: 11,
  output_tokens: 13, cache_creation: { ephemeral_5m_input_tokens: 11, ephemeral_1h_input_tokens: 0 } };
const failure = (overrides = {}) => ({ type: 'result', uuid: 'fixture-turn', session_id: 'fixture-session',
  subtype: 'error_max_turns', is_error: true, usage, total_cost_usd: 0.25, ...overrides });
const parseFailure = overrides => adaptUsageRecords([failure(overrides)], config('claude-code'));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

function parseCsv(text) {
  const rows = []; let row = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (quoted && text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = !quoted;
    } else if (!quoted && (ch === ',' || ch === '\n')) {
      row.push(cell); cell = '';
      if (ch === '\n') { rows.push(row); row = []; }
    } else if (ch !== '\r' || quoted) cell += ch;
  }
  assert.equal(quoted, false, 'CSV must close quoted fields');
  if (cell.length || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function setup(t, adapter = 'claude-code') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-claude-partial-')));
  fs.mkdirSync(path.join(root, 'data'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'data', adapter === 'claude-code' ? 'source.jsonl' : 'source.json');
  const profile = { root, privateRoot: path.join(root, '.nomera-shift'), projectId,
    usage: { schemaVersion: 1, allowedRoots: ['data'],
      sources: [{ id: 'fixture-source', adapter, path: path.relative(root, source), scopeId: 'fixture-account', context }] } };
  return { root, source, profile, database: path.join(root, '.nomera-shift', 'usage', 'ledger.sqlite') };
}
const writeLines = (file, records) => fs.writeFileSync(file, records.map(record => JSON.stringify(record)).join('\n') + '\n');
const appendLines = (file, records) => fs.appendFileSync(file, records.map(record => JSON.stringify(record)).join('\n') + '\n');
const importOne = (f, options) => importUsage(f.profile, { sourceId: 'fixture-source' }, options);
function savedSource(f) {
  const db = new DatabaseSync(f.database, { readOnly: true });
  try { return JSON.parse(db.prepare('SELECT json FROM sources WHERE id=?').get('fixture-source').json); }
  finally { db.close(); }
}
function setStoredVersion(f, version, absent = false) {
  const db = new DatabaseSync(f.database);
  try {
    const source = JSON.parse(db.prepare('SELECT json FROM sources WHERE id=?').get('fixture-source').json);
    if (absent) delete source.adapterVersion;
    else source.adapterVersion = version;
    db.prepare('UPDATE sources SET json=? WHERE id=?').run(JSON.stringify(source), 'fixture-source');
  } finally { db.close(); }
}
function storageState(f) {
  return { sha256: hash(fs.readFileSync(f.database)),
    members: fs.readdirSync(path.dirname(f.database)).sort(), source: savedSource(f) };
}
function legacyFixture(t, version = '1', absent = false) {
  const f = setup(t);
  writeLines(f.source, [failure()]);
  // This numeric-only parser fixture models the old published policy. The real
  // ledger writes its normal fingerprints; only its saved version field is aged.
  importOne(f, { parse(text, cfg) {
    const parsed = parseUsageText(text, cfg);
    parsed.events = parsed.events.map(event => ({ ...event,
      source: { ...event.source, version: '1' },
      metrics: { ...emptyMetrics('CLAUDE_ERROR_USAGE_INCOMPLETE'),
        modelCalls: metric(null, 'unknown', 'AGGREGATE_CALL_COUNT_UNKNOWN') } }));
    parsed.coverage.complete = false;
    parsed.coverage.reasons = [...new Set([...parsed.coverage.reasons, 'TOKEN_COVERAGE_INCOMPLETE'])];
    return parsed;
  } });
  setStoredVersion(f, version, absent);
  return f;
}

test('positive failed terminal usage remains an exact measured partial main-loop subtotal', () => {
  const parsed = parseFailure({ result: 'SECRET_RESULT', errors: ['SECRET_ERROR'], num_turns: 17 });
  const event = parsed.events[0];
  assert.equal(event.metrics.inputTokens.value, '21');
  assert.equal(event.metrics.outputTokens.value, '13');
  assert.equal(event.metrics.totalTokens.value, '34');
  assert.equal(event.metrics.cacheWrite1hTokens.value, '0');
  assert.equal(event.metrics.cacheWrite1hTokens.quality, 'measured');
  assert.equal(event.metrics.inputTokens.quality, 'measured');
  assert.equal(event.granularity, 'turn');
  assert.equal(event.status, 'partial');
  assert.equal(event.source.version, '2');
  assert.equal(event.source.cumulative, false);
  assert.equal(event.metrics.modelCalls.value, null);
  assert.equal(event.metrics.toolCalls.value, null);
  assert.equal(event.metrics.reasoningTokens.value, null);
  assert.equal(event.reportedCost, undefined);
  assert.equal(parsed.coverage.complete, false);
  for (const code of ['PARTIAL_USAGE', 'CLAUDE_ERROR_USAGE_INCOMPLETE', 'CLIENT_COST_SCOPE_OR_VALUE_UNAVAILABLE'])
    assert.ok(parsed.coverage.reasons.includes(code), code);
  assert.ok(!JSON.stringify(parsed).includes('SECRET_'));
});

test('isolated positive cache and TTL evidence never supplies unknown parent totals', () => {
  const cases = [
    [{ cache_read_input_tokens: 4 }, 'cacheReadTokens'],
    [{ cache_creation_input_tokens: 4 }, 'cacheWriteTokens'],
    [{ cache_creation: { ephemeral_5m_input_tokens: 4 } }, 'cacheWrite5mTokens'],
    [{ cache_creation: { ephemeral_1h_input_tokens: 4 } }, 'cacheWrite1hTokens'],
  ];
  for (const [native, key] of cases) {
    const parsed = parseFailure({ usage: native });
    assert.equal(parsed.events[0].metrics[key].value, '4', key);
    assert.equal(parsed.events[0].metrics[key].quality, 'measured', key);
    assert.equal(parsed.events[0].metrics.inputTokens.value, null, key);
    assert.equal(parsed.events[0].metrics.outputTokens.value, null, key);
    assert.equal(parsed.events[0].metrics.totalTokens.value, null, key);
    assert.ok(parsed.coverage.reasons.includes('CLAUDE_ERROR_USAGE_INCOMPLETE'));
  }
});

test('all-zero missing and invalid-only failure placeholders remain unknown', () => {
  for (const subtype of ['error_max_turns', 'error_during_execution', 'error_max_budget_usd']) {
    for (const native of [null, {}, { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      { input_tokens: -1, output_tokens: 0.5, cache_read_input_tokens: Number.MAX_SAFE_INTEGER + 1, cache_creation_input_tokens: '01' }]) {
      const parsed = parseFailure({ subtype, usage: native,
        modelUsage: { 'fixture-model': { inputTokens: 999 } }, total_cost_usd: 1, num_turns: 9 });
      for (const key of METRIC_KEYS) assert.equal(parsed.events[0].metrics[key].value, null, subtype + ':' + key);
      assert.equal(parsed.events[0].status, 'partial');
      assert.equal(parsed.events[0].reportedCost, undefined);
      assert.ok(parsed.coverage.reasons.includes('CLAUDE_ERROR_USAGE_INCOMPLETE'));
    }
  }
  const missing = failure(); delete missing.usage;
  const noUsage = adaptUsageRecords([missing], config('claude-code'));
  assert.equal(noUsage.events.length, 0);
  assert.ok(noUsage.coverage.reasons.includes('RESULT_USAGE_MISSING'));
});

test('valid positive siblings preserve large exact counts while malformed siblings stay unknown', () => {
  const parsed = parseFailure({ usage: { input_tokens: '9007199254740993', output_tokens: 0,
    cache_read_input_tokens: -1, reasoning_tokens: 393 } });
  const event = parsed.events[0];
  assert.equal(event.metrics.uncachedInputTokens.value, '9007199254740993');
  assert.equal(event.metrics.uncachedInputTokens.quality, 'measured');
  assert.equal(event.metrics.outputTokens.value, '0');
  assert.equal(event.metrics.cacheReadTokens.value, null);
  assert.equal(event.metrics.cacheReadTokens.quality, 'unknown');
  assert.equal(event.metrics.inputTokens.value, null);
  assert.equal(event.metrics.reasoningTokens.value, null);
  assert.equal(event.rawUsage.reasoning_tokens, undefined);
  assert.ok(parsed.coverage.reasons.includes('INVALID_COUNT:cache_read_input_tokens'));
});

test('successful Claude and native Anthropic API or transcript sources keep their existing scope', () => {
  const success = parseFailure({ subtype: 'success', is_error: false }).events[0];
  assert.equal(success.status, 'final');
  assert.equal(success.source.version, '2');
  assert.equal(success.metrics.inputTokens.value, '21');
  assert.equal(success.metrics.modelCalls.value, null);
  assert.equal(success.reportedCost.basis, 'client-estimate');
  assert.equal(success.reportedCost.aggregation, 'snapshot');
  const api = adaptUsageRecords([{ id: 'fixture-message', model: 'fixture-model', usage }], config('anthropic-api')).events[0];
  assert.equal(api.source.version, '1');
  assert.equal(api.status, 'final');
  assert.equal(api.metrics.modelCalls.value, '1');
  const transcript = adaptUsageRecords([{ type: 'assistant', sessionId: 'fixture-session',
    message: { id: 'fixture-message', model: 'fixture-model', usage } }], config('claude-transcript')).events[0];
  assert.equal(transcript.source.version, '1');
  assert.equal(transcript.status, 'partial');
});

test('summary brief and CSV expose known partial subtotals without prices or accepted-work ratios', t => {
  const f = setup(t);
  writeLines(f.source, [failure()]);
  importOne(f);
  const view = readUsage(f.profile);
  const prices = [{ id: 'fixture-price', provider: 'anthropic', model: 'fixture-model', source: 'fixture:not-a-real-tariff',
    effectiveFrom: '2026-01-01T00:00:00Z', currency: 'USD', mode: 'flat', cacheTreatment: 'uniform-input-rate',
    perMillion: { inputTokens: '1', outputTokens: '2' } }];
  const summary = summarizeUsage(view, { prices });
  assert.equal(summary.totals.inputTokens.measured, '21');
  assert.equal(summary.totals.inputTokens.unknownRecords, 0);
  assert.equal(summary.coverage.complete, false);
  assert.ok(summary.coverage.reasons.includes('PARTIAL_USAGE_RECORDS'));
  assert.equal(summary.outcomes.acceptedTasks, null);
  assert.equal(summary.perAcceptedTask.inputTokens, null);
  assert.equal(summary.cost.actual.amount, null);
  assert.deepEqual(summary.cost.apiEquivalent, []);
  assert.deepEqual(summary.cost.clientReported, []);
  assert.equal(summary.cost.reasons.PARTIAL_USAGE, 1);
  const outcomes = { authority: 'shift-task-store', projectId, complete: true, tasks: [{ id: 'fixture-task',
    state: 'completed', revision: 1, evidence: 'verification:fixture',
    lastVerified: { verification: 'fixture', at: timestamp } }] };
  assert.equal(summarizeUsage(view, { prices, outcomes }).perAcceptedTask.inputTokens, null);
  const brief = briefUsage(summary);
  assert.equal(brief.metrics.inputTokens.measured, '21');
  assert.equal(brief.coverage.complete, false);
  assert.equal(brief.acceptedTasks, null);
  assert.equal(brief.cost.actual, null);
  assert.ok(Buffer.byteLength(JSON.stringify(brief)) <= 2048);
  const rows = parseCsv(usageSummaryCsv(summary));
  const input = rows.find(row => row[0] === 'usage' && row[4] === 'inputTokens');
  const calls = rows.find(row => row[0] === 'usage' && row[4] === 'modelCalls');
  assert.equal(input[6], '21');
  assert.equal(input[10], 'false');
  assert.ok(input[11].includes('PARTIAL_USAGE_RECORDS'));
  assert.equal(calls[6], '');
  assert.equal(calls[8], '1');
});

test('replay and final supersession replace partial usage once and persist string adapter version', t => {
  const f = setup(t);
  writeLines(f.source, [failure()]);
  assert.equal(importOne(f).inserted, 1);
  assert.equal(savedSource(f).adapterVersion, '2');
  assert.equal(importOne(f, { parse() { assert.fail('unchanged current source must not reparse'); } }).status, 'unchanged');
  appendLines(f.source, [failure(), failure({ subtype: 'success', is_error: false, usage: { ...usage, output_tokens: 17 } })]);
  const update = importOne(f);
  assert.equal(update.duplicates, 1);
  assert.equal(update.updated, 1);
  assert.equal(update.conflicts, 0);
  const view = readUsage(f.profile);
  assert.equal(view.records.length, 1);
  assert.equal(view.records[0].status, 'final');
  assert.equal(view.records[0].metrics.outputTokens.value, '17');
  assert.equal(summarizeUsage(view).totals.inputTokens.measured, '21');
});

test('a later failed partial cannot downgrade a previously observed final result', t => {
  const f = setup(t);
  writeLines(f.source, [failure({ subtype: 'success', is_error: false }), failure({ usage: { ...usage, output_tokens: 23 } })]);
  const result = importOne(f);
  assert.equal(result.duplicates, 1);
  assert.equal(result.updated, 0);
  assert.equal(result.conflicts, 0);
  const event = readUsage(f.profile).records[0];
  assert.equal(event.status, 'final');
  assert.equal(event.metrics.outputTokens.value, '13');
});

test('legacy absent or version1 source refuses unchanged import before any database mutation', t => {
  for (const absent of [true, false]) {
    const f = legacyFixture(t, '1', absent);
    const before = storageState(f);
    let parses = 0;
    assert.throws(() => importOne(f, { parse() { parses++; throw Error('should not parse'); } }),
      { code: 'USAGE_ADAPTER_REIMPORT_REQUIRED' });
    assert.equal(parses, 0);
    assert.deepEqual(storageState(f), before);
  }
});

test('legacy appended source refuses without advancing; an explicit new profile can reimport', t => {
  const f = legacyFixture(t, '1', true);
  const before = storageState(f);
  appendLines(f.source, [failure({ uuid: 'fixture-second-turn' })]);
  let parses = 0;
  assert.throws(() => importOne(f, { parse() { parses++; throw Error('should not parse'); } }),
    { code: 'USAGE_ADAPTER_REIMPORT_REQUIRED' });
  assert.equal(parses, 0);
  assert.deepEqual(storageState(f), before);
  const fresh = setup(t);
  fs.copyFileSync(f.source, fresh.source);
  assert.equal(importOne(fresh).inserted, 2);
  const summary = summarizeUsage(readUsage(fresh.profile));
  assert.equal(summary.totals.inputTokens.measured, '42');
  assert.equal(summary.coverage.complete, false);
  assert.deepEqual(storageState(f), before);
});

test('readonly legacy views retain original values with a version warning and no sidecars', t => {
  const f = legacyFixture(t, '1', true);
  const before = storageState(f);
  const view = readUsage(f.profile);
  assert.equal(view.records[0].metrics.inputTokens.value, null);
  assert.equal(view.records[0].source.version, '1');
  assert.equal(view.coverage.complete, false);
  assert.ok(view.coverage.reasons.includes('SOURCE_ADAPTER_VERSION_CHANGED'));
  assert.ok(view.sources[0].coverage.reasons.includes('SOURCE_ADAPTER_VERSION_CHANGED'));
  assert.ok(usageStatus(f.profile).coverage.reasons.includes('SOURCE_ADAPTER_VERSION_CHANGED'));
  assert.deepEqual(storageState(f), before);
});

test('malformed stored versions never silently default to legacy and remain untouched', t => {
  const f = legacyFixture(t);
  for (const version of [null, 2, '', '02', 'x', {}, [], true]) {
    setStoredVersion(f, version);
    const before = storageState(f);
    assert.throws(() => readUsage(f.profile), { code: 'USAGE_ADAPTER_VERSION_INVALID' });
    let parses = 0;
    assert.throws(() => importOne(f, { parse() { parses++; throw Error('should not parse'); } }),
      { code: 'USAGE_ADAPTER_VERSION_INVALID' });
    assert.equal(parses, 0);
    assert.deepEqual(storageState(f), before);
  }
  setStoredVersion(f, '3');
  const before = storageState(f);
  assert.throws(() => importOne(f), { code: 'USAGE_ADAPTER_REIMPORT_REQUIRED' });
  assert.ok(readUsage(f.profile).coverage.reasons.includes('SOURCE_ADAPTER_VERSION_CHANGED'));
  assert.deepEqual(storageState(f), before);
});

test('unrelated legacy native adapter remains version1 and keeps its unchanged-source fast path', t => {
  const f = setup(t, 'anthropic-api');
  fs.writeFileSync(f.source, JSON.stringify({ id: 'fixture-message', model: 'fixture-model', usage }));
  importOne(f);
  assert.equal(savedSource(f).adapterVersion, '1');
  assert.equal(readUsage(f.profile).records[0].source.version, '1');
  setStoredVersion(f, undefined, true);
  assert.equal(importOne(f, { parse() { assert.fail('unchanged native source must not reparse'); } }).status, 'unchanged');
  assert.ok(!readUsage(f.profile).coverage.reasons.includes('SOURCE_ADAPTER_VERSION_CHANGED'));
});

function physicalStorage(f) {
  const directory = path.dirname(f.database);
  return fs.readdirSync(directory).sort().map(name => {
    const bytes = fs.readFileSync(path.join(directory, name));
    return { name, bytes: bytes.length, sha256: hash(bytes) };
  });
}

test('Claude imports preserve synthetic sentinel sidecars before opening a write database', t => {
  for (const legacy of [true, false]) {
    const f = legacy ? legacyFixture(t, '1', true) : setup(t);
    if (!legacy) { writeLines(f.source, [failure()]); importOne(f); }
    for (const suffix of ['-journal', '-wal', '-shm']) {
      const sidecar = f.database + suffix;
      // A sentinel tests the pre-open refusal boundary, not actual SQLite
      // crash recovery or a concurrent writer.
      fs.writeFileSync(sidecar, 'SYNTHETIC_SENTINEL_NOT_A_REAL_SQLITE_JOURNAL', { flag: 'wx' });
      const before = physicalStorage(f);
      let parses = 0;
      assert.throws(() => importOne(f, { parse() { parses++; assert.fail('busy storage must not parse'); } }),
        { code: 'USAGE_STORAGE_BUSY' });
      assert.equal(parses, 0);
      assert.deepEqual(physicalStorage(f), before);
      fs.unlinkSync(sidecar);
    }
  }
});

test('Claude imports refuse a synthetic WAL-mode header without creating recovery sidecars', t => {
  for (const legacy of [true, false]) {
    const f = legacy ? legacyFixture(t, '1', true) : setup(t);
    if (!legacy) { writeLines(f.source, [failure()]); importOne(f); }
    const original = fs.readFileSync(f.database);
    const walHeader = Buffer.from(original);
    // Header-only fixture: no real WAL transaction, recovery or race is run.
    walHeader[18] = 2; walHeader[19] = 2;
    fs.writeFileSync(f.database, walHeader);
    const before = physicalStorage(f);
    let parses = 0;
    assert.throws(() => importOne(f, { parse() { parses++; assert.fail('WAL storage must not parse'); } }),
      { code: 'USAGE_STORAGE_REFUSED' });
    assert.equal(parses, 0);
    assert.deepEqual(physicalStorage(f), before);
    fs.writeFileSync(f.database, original);
  }
});
