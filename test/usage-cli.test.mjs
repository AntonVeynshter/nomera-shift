import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runCLI } from '../src/cli.mjs';
import { boundedComparison } from '../src/usage-service.mjs';
import { readUsage } from '../src/usage-ledger.mjs';

const MARKER = 'SYNTHETIC_PRIVATE_RAW_MARKER';
const sha = value => createHash('sha256').update(value).digest('hex');
const actor = '166ec0a8-c083-4694-9a0a-1b114ac431de';
function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-usage-cli-')));
  fs.mkdirSync(path.join(root, '.nomera-shift')); fs.mkdirSync(path.join(root, 'data'));
  const file = path.join(root, '.nomera-shift', 'profile.json');
  const profile = { schemaVersion: 1, projectId: 'usage-cli-fixture', storage: { adapter: 'sqlite', file: 'coordination.sqlite',
    helperPath: path.join(root, 'unavailable-helper'), helperSha256: '0'.repeat(64) },
    artifactRoots: ['unavailable-artifacts'], policy: { allowWaitRelease: false },
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    usage: { schemaVersion: 1, allowedRoots: ['data'], sources: [
      { id: 'sdk', adapter: 'openai-api', path: 'data/sdk.json', scopeId: 'fixture-account', context: {
        agentId: 'agent-one', taskId: 'task-one', sessionId: 'session-one', role: 'developer', phase: 'development', machineId: 'lenovo-fixture' } },
    ] } };
  const save = () => fs.writeFileSync(file, JSON.stringify(profile)); save();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let helperCalls = 0;
  const call = async (args, { id = actor } = {}) => {
    const result = await runCLI(['usage', ...args, '--project', root], { cwd: root,
      env: id === null ? {} : { NOMERA_SHIFT_SESSION_ID: id },
      openStore: () => { helperCalls++; throw new Error('Usage must not initialize the task store.'); } });
    assert.ok(Buffer.byteLength(result.output) <= 2048, 'Usage output exceeds 2048 UTF-8 bytes: ' + Buffer.byteLength(result.output));
    assert.equal(result.output.includes(MARKER), false, 'Raw source or user-supplied marker leaked into stdout');
    assert.equal(result.output.includes(root), false, 'Default usage output leaked an absolute local path');
    return { exitCode: result.exitCode, ...JSON.parse(result.output), output: result.output };
  };
  const request = (id = 'resp-one', input = '9007199254740993', output = '20') => ({ id, model: 'test-model',
    created_at: 1796551200, usage: { input_tokens: input, output_tokens: output }, output: [{ text: MARKER }], api_key: MARKER });
  const write = (value, name = 'sdk') => fs.writeFileSync(path.join(root, 'data', name + '.json'), JSON.stringify(value));
  const snapshot = () => {
    const result = [];
    function walk(dir, relative = '') {
      for (const name of fs.readdirSync(dir).sort()) {
        const filename = path.join(dir, name), ref = path.join(relative, name), stat = fs.lstatSync(filename);
        if (stat.isDirectory()) { result.push([ref, 'directory']); walk(filename, ref); }
        else result.push([ref, sha(fs.readFileSync(filename))]);
      }
    }
    walk(root); return result;
  };
  const helperUntouched = () => { assert.equal(helperCalls, 0); assert.equal(fs.existsSync(path.join(root, '.nomera-shift', 'coordination.sqlite')), false); };
  return { root, file, profile, save, call, request, write, snapshot, helperUntouched };
}

test('usage read commands require no task helper and create no ledger, files, or detail cache', async t => {
  const f = fixture(t), before = f.snapshot();
  const status = await f.call(['status']);
  assert.equal(status.ok, true); assert.equal(status.initialized, false); assert.equal(status.coverage.complete, false);
  const summary = await f.call(['summary']);
  assert.equal(summary.ok, true); assert.equal(summary.metrics.inputTokens.measured, null); assert.equal(summary.cost.actual, null);
  const page = await f.call(['page', '--report', 'status']);
  assert.equal(page.ok, true); assert.equal(page.offset, 0);
  const comparison = await f.call(['compare', 'absent-comparison']);
  assert.equal(comparison.exitCode, 1); assert.equal(comparison.error.code, 'USAGE_COMPARISON_UNKNOWN');
  assert.deepEqual(f.snapshot(), before); f.helperUntouched();
});

test('usage import needs UUID plus one configured source and cannot discover arbitrary paths', async t => {
  const f = fixture(t); f.write(f.request()); const before = f.snapshot();
  for (const id of [null, 'not-a-uuid']) {
    const denied = await f.call(['import', '--source', 'sdk'], { id });
    assert.equal(denied.error.code, 'AGENT_ID_REQUIRED');
  }
  const missing = await f.call(['import']); assert.equal(missing.error.code, 'ARGUMENT_MISSING');
  const unknown = await f.call(['import', '--source', '../outside.json']); assert.equal(unknown.error.code, 'USAGE_SOURCE_UNKNOWN');
  const pathAttempt = await f.call(['import', '--path', 'data/sdk.json']); assert.equal(pathAttempt.error.code, 'OPTION_UNKNOWN');
  assert.deepEqual(f.snapshot(), before);
  const imported = await f.call(['import', '--source', 'sdk']);
  assert.equal(imported.ok, true); assert.equal(imported.inserted, 1); assert.equal(imported.collectedBy, actor);
  f.helperUntouched();
});

test('real CLI import is idempotent and adds decimal counters above 2^53 exactly', async t => {
  const f = fixture(t); f.write([f.request(), f.request('resp-two', '9007199254740997', '30')]);
  assert.equal((await f.call(['import', '--source', 'sdk'])).inserted, 2);
  const replay = await f.call(['import', '--source', 'sdk']);
  assert.equal(replay.status, 'unchanged'); assert.equal(replay.inserted, 0);
  const summary = await f.call(['summary']);
  assert.equal(summary.records, 2); assert.equal(summary.metrics.inputTokens.measured, '18014398509481990');
  assert.equal(summary.metrics.outputTokens.measured, '50'); assert.equal(summary.metrics.inputTokens.estimated, null);
  assert.equal(summary.metrics.modelCalls.measured, '2'); assert.equal(summary.cost.actual, null);
  const before = f.snapshot(); await f.call(['status']); await f.call(['summary']); await f.call(['page']);
  assert.deepEqual(f.snapshot(), before); f.helperUntouched();
});

test('task and agent filters retain distinct successor attribution through CLI', async t => {
  const f = fixture(t); f.write(f.request('resp-first', '100', '10'));
  f.profile.usage.sources.push({ id: 'followup', adapter: 'openai-api', path: 'data/followup.json', scopeId: 'fixture-account', context: {
    agentId: 'agent-two', taskId: 'task-two', sessionId: 'session-two', role: 'qa', phase: 'recovery', machineId: 'lab-fixture' } });
  f.write(f.request('resp-successor', '200', '30'), 'followup'); f.save();
  await f.call(['import', '--source', 'sdk']); await f.call(['import', '--source', 'followup']);
  const task = await f.call(['summary', '--task', 'task-two', '--group-by', 'agentId']);
  assert.equal(task.records, 1); assert.equal(task.metrics.inputTokens.measured, '200'); assert.equal(task.groups, 1);
  const agent = await f.call(['summary', '--agent-filter', 'agent-one']);
  assert.equal(agent.records, 1); assert.equal(agent.metrics.inputTokens.measured, '100');
  const phase = await f.call(['summary', '--phase', 'recovery', '--machine', 'lab-fixture']);
  assert.equal(phase.records, 1); assert.equal(phase.metrics.outputTokens.measured, '30');
  const none = await f.call(['summary', '--task', 'task-absent']);
  assert.equal(none.records, 0); assert.equal(none.metrics.inputTokens.measured, null); f.helperUntouched();
});

test('export writes bounded JSON and CSV beneath private exports with no source bodies', async t => {
  const f = fixture(t); f.write(f.request()); await f.call(['import', '--source', 'sdk']);
  for (const format of ['json', 'csv']) {
    const denied = await f.call(['export', '--format', format], { id: null }); assert.equal(denied.error.code, 'AGENT_ID_REQUIRED');
    const result = await f.call(['export', '--format', format]);
    assert.equal(result.ok, true); assert.match(result.export, /^\.nomera-shift\/usage\/exports\/[0-9a-f-]{36}\.(json|csv)$/);
    const target = path.resolve(f.root, result.export), content = fs.readFileSync(target, 'utf8');
    assert.equal(path.dirname(target), path.join(f.root, '.nomera-shift', 'usage', 'exports'));
    assert.equal(Buffer.byteLength(content), result.bytes); assert.equal(sha(content), result.sha256);
    assert.equal(content.includes(MARKER), false); assert.equal(content.includes(f.root), false);
    if (format === 'json') {
      const report = JSON.parse(content); assert.equal(report.totals.inputTokens.measured, '9007199254740993'); assert.equal(report.cost.actual.amount, null);
    } else { assert.ok(content.startsWith('"kind","projectId","groupBy","group","metric"')); assert.ok(content.includes('"inputTokens","provider-native-tokens","9007199254740993"')); }
  }
  const before = f.snapshot();
  const escape = await f.call(['export', '--format', 'json', '--path', '../outside.json']); assert.equal(escape.error.code, 'OPTION_UNKNOWN');
  assert.deepEqual(f.snapshot(), before); f.helperUntouched();
});

test('snapshot pages are stable, reconstruct a complete report, and refuse changed reports', async t => {
  const f = fixture(t); f.write(f.request()); await f.call(['import', '--source', 'sdk']);
  const before = f.snapshot();
  let first = await f.call(['page']); assert.equal(first.ok, true); assert.ok(first.nextOffset > 0);
  const repeated = await f.call(['page']); assert.equal(repeated.output, first.output);
  let assembled = first.chunk, next = first.nextOffset, pages = 1;
  while (next !== null) {
    assert.ok(pages++ < 100, 'Paging did not terminate within the bounded fixture size');
    const page = await f.call(['page', '--offset', String(next), '--snapshot', first.snapshot]);
    assert.equal(page.ok, true); assert.equal(page.snapshot, first.snapshot); assert.equal(page.offset, next);
    assembled += page.chunk; next = page.nextOffset;
  }
  assert.equal(Buffer.byteLength(assembled), first.totalBytes); assert.equal(sha(assembled), first.snapshot);
  const report = JSON.parse(assembled); assert.equal(report.records, 1); assert.equal(report.totals.inputTokens.measured, '9007199254740993');
  assert.deepEqual(f.snapshot(), before);
  f.write([f.request(), f.request('resp-later', '4', '2')]); await f.call(['import', '--source', 'sdk']);
  const stale = await f.call(['page', '--offset', String(first.nextOffset), '--snapshot', first.snapshot]);
  assert.equal(stale.error.code, 'USAGE_SNAPSHOT_MISMATCH'); f.helperUntouched();
});

test('large exact counters and many sources still produce bounded summary, status, and pages', async t => {
  const f = fixture(t); const huge = '9'.repeat(128);
  f.write({ ...f.request('resp-large', huge, huge), usage: { input_tokens: huge, output_tokens: huge,
    input_tokens_details: { cached_tokens: huge }, output_tokens_details: { reasoning_tokens: huge } } });
  for (let i = 1; i < 128; i++) f.profile.usage.sources.push({ id: 'not-imported-' + String(i).padStart(3, '0') + '-'.repeat(64),
    adapter: 'openai-api', path: 'data/absent-' + i + '.json', scopeId: 'fixture-account' });
  f.save(); await f.call(['import', '--source', 'sdk']);
  const summary = await f.call(['summary']); assert.equal(summary.ok, true); assert.equal(summary.metrics.inputTokens.measured, huge);
  assert.equal(summary.metrics.outputTokens.measured, huge);
  const status = await f.call(['status']); assert.equal(status.ok, true); assert.ok(status.omittedSources > 0); assert.equal(status.coverage.complete, false);
  const page = await f.call(['page']); assert.equal(page.ok, true); assert.ok(page.totalBytes > 2048);
  f.helperUntouched();
});

test('unknown options, invalid offsets, arbitrary report paths, and formats fail within budget', async t => {
  const f = fixture(t), before = f.snapshot();
  const cases = [
    [['status', '--unknown-' + MARKER + 'x'.repeat(5000), 'yes'], 'OPTION_UNKNOWN'],
    [['summary', '--unknown', 'yes'], 'OPTION_UNKNOWN'],
    [['page', '--offset', '-1'], 'USAGE_PAGE_INVALID'],
    [['page', '--offset', '1.5'], 'USAGE_PAGE_INVALID'],
    [['page', '--offset', '9007199254740992'], 'USAGE_PAGE_INVALID'],
    [['page', '--offset', 'NaN'], 'USAGE_PAGE_INVALID'],
    [['page', '--offset', '1'], 'USAGE_SNAPSHOT_MISMATCH'],
    [['page', '--snapshot', 'wrong'], 'USAGE_SNAPSHOT_MISMATCH'],
    [['page', '--report', '../private'], 'USAGE_REPORT_INVALID'],
    [['page', '--report', 'compare', '--comparison', '../private'], 'USAGE_COMPARISON_INVALID'],
    [['page', '--format', 'xml'], 'USAGE_REPORT_INVALID'],
    [['summary', '--quality', 'invented'], 'USAGE_FILTER_INVALID'],
    [['summary', '--group-by', '../private'], 'USAGE_FILTER_INVALID'],
    [['summary', '--from', '2026-12-06'], 'USAGE_FILTER_INVALID'],
    [['summary', '--outcomes', 'maybe'], 'ARGUMENT_INVALID'],
  ];
  for (const [args, code] of cases) { const result = await f.call(args); assert.equal(result.exitCode, 1, args.join(' ')); assert.equal(result.error.code, code); }
  assert.deepEqual(f.snapshot(), before); f.helperUntouched();
});

test('comparison service budgets the actual returned envelope', () => {
  const result = { schemaVersion: 1, id: 'comparison', projectId: 'fixture', comparable: false, reasons: [], comparison: null, padding: '' };
  result.padding = 'x'.repeat(2048 - Buffer.byteLength(JSON.stringify(result) + '\n'));
  const bounded = boundedComparison(result);
  assert.ok(Buffer.byteLength(JSON.stringify(bounded) + '\n') <= 2048);
  assert.equal(bounded.ok, true); assert.equal(bounded.comparable, false);
});


test('incremental neutral gateway import preserves audit checkpoints and measures tool bytes without tokens', async t => {
  const f = fixture(t); f.profile.usage.sources[0].adapter = 'shift-audit'; f.save();
  const row = (event, fields, monotonic) => ({ event, ...fields, utc: '2026-12-06T10:00:00Z', monotonic_ns: String(monotonic) });
  const first = [
    row('session.start', { session: 'session-one', profile_sha256: 'a'.repeat(64) }, 1),
    row('protocol.call', { control_call: 1, method: 'initialize' }, 2),
    row('tool.call', { call: 1, name: 'execute', arguments: MARKER }, 3),
    row('backend.dispatch', { call: 1, backend_dispatch: 1 }, 4),
  ];
  const last = [
    row('backend.result', { call: 1, backend_dispatch: 1, observed_stdout_bytes: 4096, observed_stderr_bytes: 0, captured_bytes: 4096 }, 5),
    row('tool.result', { call: 1, delivered_serialized_bytes: 120, delivered_text_bytes: 80, delivered_sha256: 'b'.repeat(64), backend_dispatches_total: 1, response: MARKER }, 6),
    row('tool.call', { call: 2, name: 'page' }, 7),
    row('tool.result', { call: 2, delivered_serialized_bytes: 70, delivered_text_bytes: 30, delivered_sha256: 'c'.repeat(64), backend_dispatches_total: 1 }, 8),
    row('session.close', { model_tool_calls: 2, backend_dispatches: 1, service_requests: 1 }, 9),
  ];
  const file = path.join(f.root, 'data', 'sdk.json');
  fs.writeFileSync(file, first.map(JSON.stringify).join('\n') + '\n');
  const began = await f.call(['import', '--source', 'sdk']);
  assert.equal(began.inserted, 3); assert.ok(began.coverage.reasons.includes('AUDIT_SESSION_NOT_CLOSED'));
  fs.appendFileSync(file, last.map(JSON.stringify).join('\n') + '\n');
  const closed = await f.call(['import', '--source', 'sdk']);
  assert.equal(closed.inserted, 4); assert.equal(closed.conflicts, 0);
  assert.equal(closed.coverage.reasons.includes('AUDIT_SESSION_NOT_CLOSED'), false);
  assert.equal(closed.coverage.reasons.includes('AUDIT_CLOSE_COUNTERS_MISMATCH'), false);
  const evidence = readUsage({ ...f.profile, root: f.root, privateRoot: path.join(f.root, '.nomera-shift') }).records;
  assert.equal(evidence.find(record => record.source.scope === 'neutral-gateway-backend-result').rawUsage.observed_stdout_bytes, '4096');
  assert.deepEqual(new Set(evidence.filter(record => record.source.scope === 'neutral-gateway-tool-result').map(record => record.rawUsage.delivered_serialized_bytes)), new Set(['120', '70']));
  assert.equal(JSON.stringify(evidence).includes(MARKER), false);
  const summary = await f.call(['summary']);
  assert.equal(summary.records, 7); assert.equal(summary.metrics.toolCalls.measured, '2');
  assert.equal(summary.metrics.toolResponseBytes.measured, '190');
  assert.equal(summary.metrics.inputTokens.measured, null); assert.equal(summary.metrics.modelCalls.measured, null);
  assert.equal(summary.coverage.complete, false);
  const repeat = await f.call(['import', '--source', 'sdk']); assert.equal(repeat.status, 'unchanged');
  f.helperUntouched();
});
