import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { importUsage, readUsage, validateUsageProfile } from '../src/usage-ledger.mjs';
import { usageSummary, boundedUsageBrief } from '../src/usage-service.mjs';
import { usageSummaryCsv } from '../src/usage-report.mjs';
import { runCLI } from '../src/cli.mjs';

const INVOCATION = '10000000-0000-4000-8000-000000000001';
const MARKER = 'SYNTHETIC_SCENARIO_RAW_BODY_MUST_NOT_BE_PERSISTED';
const actor = '166ec0a8-c083-4694-9a0a-1b114ac431de';
const sha = value => createHash('sha256').update(value).digest('hex');
const ref = file => ({ file, pointer: '' });
function sourcePage() {
  const calls = { inspect: 2, snapshot: 3, input: 1, capture: 1, focus: 1 };
  return {
    ok: true, kind: 'scenario-evidence', schema: 'shift.scenario-evidence-index.v1',
    runId: 'foreign-scenario-run', scenarioId: 'foreign-scenario-definition', sourceDigest: 'a'.repeat(64),
    history: { validation: 'reducer-validated', view: 'immutable-success', schemaVersion: 2 },
    nativeAcceptance: 'not_claimed', frameCorrelation: 'unknown', visualReview: 'not_reviewed',
    offset: 0, nextOffset: null, exhausted: true, totalItems: 2,
    // These are deliberately unbound foreign payload fields, not canonical attribution.
    agentId: 'foreign-source-actor', sessionId: 'requested-game-session', taskId: 'foreign-task',
    rawText: MARKER,
    items: [
      { kind: 'accounting', ref: ref('events.jsonl'),
        cost: { scope: 'scenario-controller', basis: 'event-correlated-recorded-controller-adapter-calls',
          durationBasis: 'recorded-utc-host-window', providerInternals: 'outside-this-counter',
          recordedTotalsComplete: true, unknownInvocations: 0, totalAdapterCalls: { ...calls },
          totalModelCalls: 0, totalControllerDurationMs: 100, finalizedAdapterCalls: { ...calls },
          finalizedControllerModelCalls: 0, finalizedControllerDurationMs: 100 },
        runElapsed: { recordedMs: 9000, basis: 'cumulative-run-age', additiveAcrossInvocations: false } },
      { kind: 'invocation', invocationId: INVOCATION, recordedState: 'result-recorded',
        costState: 'complete-controller-interval', costVerification: 'event-segment-correlated', recordedOutcome: 'passed',
        recordedAdapterCalls: { ...calls }, recordedControllerModelCalls: 0, controllerDurationMs: 100,
        controllerDurationBasis: 'recorded-utc-host-window', cumulativeElapsedNotSummed: true,
        intent: ref('invocations/' + INVOCATION + '.intent.json'),
        result: ref('invocations/' + INVOCATION + '.result.json'),
        ref: ref('invocations/' + INVOCATION + '.result.json'), content: MARKER },
    ],
    refs: { manifest: ref('run.json'), scenario: ref('scenario.json'), events: ref('events.jsonl'), result: ref('result.json') },
  };
}
function fixture(t, { page = sourcePage(), context = {} } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-scenario-ledger-')));
  fs.mkdirSync(path.join(root, '.nomera-shift')); fs.mkdirSync(path.join(root, 'data'));
  const config = { schemaVersion: 1, projectId: 'scenario-ledger-fixture',
    storage: { adapter: 'sqlite', file: 'coordination.sqlite', helperPath: path.join(root, 'missing-helper'), helperSha256: '0'.repeat(64) },
    artifactRoots: ['absent-artifacts'], policy: { allowWaitRelease: false },
    acceptance: { technicalAcceptance: 'current-holder', authorSessionIds: [] },
    usage: { schemaVersion: 1, allowedRoots: ['data'], sources: [{
      id: 'scenario', adapter: 'shift-scenario-evidence', path: 'data/scenario.json',
      scopeId: 'explicit-scenario-namespace', context,
    }] } };
  const save = () => fs.writeFileSync(path.join(root, '.nomera-shift', 'profile.json'), JSON.stringify(config));
  const file = path.join(root, 'data', 'scenario.json');
  fs.writeFileSync(file, JSON.stringify(page)); save();
  const profile = { ...config, root, privateRoot: path.join(root, '.nomera-shift') };
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  let helperCalls = 0;
  const cli = async args => {
    const result = await runCLI(['usage', ...args, '--project', root], {
      cwd: root, env: { NOMERA_SHIFT_SESSION_ID: actor },
      openStore: () => { helperCalls++; throw new Error('Scenario usage must not open the task helper.'); },
    });
    assert.ok(Buffer.byteLength(result.output) <= 2048);
    assert.ok(!result.output.includes(MARKER));
    return { exitCode: result.exitCode, ...JSON.parse(result.output) };
  };
  return { root, config, profile, file, save, cli, helperCalls: () => helperCalls };
}

test('public Scenario profile import retains typed numeric and foreign provenance without inventing canonical attribution', t => {
  const f = fixture(t);
  const validated = validateUsageProfile(f.profile, { required: true });
  assert.equal(validated.sources[0].adapter, 'shift-scenario-evidence');
  assert.equal(validated.sources[0].format, 'json');
  assert.equal(importUsage(f.profile, { sourceId: 'scenario' }).inserted, 1);
  const view = readUsage(f.profile), event = view.records[0];
  assert.equal(view.records.length, 1);
  assert.equal(event.metrics.providerEntries.value, '8');
  assert.equal(event.metrics.providerEntries.quality, 'measured');
  for (const key of ['inputTokens', 'outputTokens', 'modelCalls', 'backendDispatches', 'workloadStarts', 'durationMs'])
    assert.equal(event.metrics[key].value, null, key);
  for (const key of ['taskId', 'runId', 'sessionId', 'agentId', 'machineId', 'role', 'timestamp'])
    assert.equal(event[key], null, key);
  assert.deepEqual(event.source.scenario, {
    runId: 'foreign-scenario-run', scenarioId: 'foreign-scenario-definition', invocationId: INVOCATION,
    recordedOutcome: 'passed', intervalVerification: 'event-segment-correlated', nativeAcceptance: 'not_claimed',
  });
  assert.equal(event.source.scope, 'scenario-controller-invocation');
  assert.equal(event.source.schema, 'shift.scenario-evidence-index.v1');
  assert.equal(event.rawUsage['providerCalls.inspect'], '2');
  assert.equal(event.rawUsage['providerCalls.snapshot'], '3');
  assert.equal(event.rawUsage['providerCalls.input'], '1');
  assert.equal(event.rawUsage['providerCalls.capture'], '1');
  assert.equal(event.rawUsage['providerCalls.focus'], '1');
  assert.equal(event.rawUsage.controllerModelCalls, '0');
  assert.equal(event.rawUsage.controllerDurationMs, '100');
  assert.equal(Object.hasOwn(event.rawUsage, 'elapsedMs'), false);
  assert.ok(!JSON.stringify(event).includes(MARKER));
  assert.equal(fs.readFileSync(path.join(f.root, '.nomera-shift', 'usage', 'ledger.sqlite')).includes(Buffer.from(MARKER)), false);
  const byForeignRun = readUsage(f.profile, { runId: 'foreign-scenario-run' });
  assert.equal(byForeignRun.records.length, 0);
  assert.equal(byForeignRun.unknownFilterRecords, 1);
  const summary = usageSummary(f.profile), brief = boundedUsageBrief(summary);
  assert.equal(summary.records, 1);
  assert.equal(summary.totals.providerEntries.measured, '8');
  assert.equal(summary.totals.inputTokens.measured, null);
  assert.equal(summary.outcomes.acceptedTasks, null);
  assert.equal(summary.cost.actual.amount, null);
  assert.equal(summary.coverage.complete, false);
  assert.equal(brief.metrics.providerEntries.measured, '8');
  assert.equal(brief.metrics.inputTokens.measured, null);
  assert.equal(brief.acceptedTasks, null);
  assert.ok(Buffer.byteLength(JSON.stringify(brief) + '\n') <= 2048);
  assert.equal(JSON.parse(JSON.stringify(summary)).totals.providerEntries.measured, '8');
  assert.ok(usageSummaryCsv(summary).includes('"providerEntries","count","8"'));
});

test('public source context binds Shift identities explicitly while preserving separate Scenario identities', t => {
  const context = { taskId: 'shift-task', runId: 'shift-run', attemptId: 'shift-attempt', agentId: 'shift-agent',
    sessionId: 'llm-session', machineId: 'machine-fixture', role: 'Café-Statistics',
    timestamp: '2026-12-06T10:00:00+02:00', phase: 'testing' };
  const f = fixture(t, { context });
  assert.equal(importUsage(f.profile, { sourceId: 'scenario' }).inserted, 1);
  const result = readUsage(f.profile, { role: context.role, taskId: context.taskId, runId: context.runId, sessionId: context.sessionId });
  assert.equal(result.records.length, 1);
  const event = result.records[0];
  for (const key of ['taskId', 'runId', 'attemptId', 'agentId', 'sessionId', 'machineId', 'role', 'phase'])
    assert.equal(event[key], context[key]);
  assert.equal(event.timestamp, '2026-12-06T08:00:00.000Z');
  assert.equal(event.source.scenario.runId, 'foreign-scenario-run');
  assert.equal(event.source.scenario.nativeAcceptance, 'not_claimed');
  assert.equal(usageSummary(f.profile, { filters: { role: context.role }, groupBy: 'role' }).groups[0].key, context.role);
});

test('unchanged sources, copied receipts and newer snapshots retain one immutable invocation contribution', t => {
  const f = fixture(t);
  assert.equal(importUsage(f.profile, { sourceId: 'scenario' }).inserted, 1);
  assert.equal(importUsage(f.profile, { sourceId: 'scenario' }).status, 'unchanged');
  fs.copyFileSync(f.file, path.join(f.root, 'data', 'copy.json'));
  f.config.usage.sources.push({ ...f.config.usage.sources[0], id: 'copy', path: 'data/copy.json' });
  f.save();
  assert.equal(importUsage(f.profile, { sourceId: 'copy' }).duplicates, 1);
  const newer = sourcePage(); newer.sourceDigest = 'b'.repeat(64); newer.history.view = 'observational-prefix';
  fs.writeFileSync(f.file, JSON.stringify(newer));
  assert.equal(importUsage(f.profile, { sourceId: 'scenario' }).duplicates, 1);
  const result = readUsage(f.profile);
  assert.equal(result.records.length, 1);
  assert.equal(result.conflicts, 0);
  assert.equal(usageSummary(f.profile).totals.providerEntries.measured, '8');
});

test('accounting mismatch and a missing page remain explicitly incomplete through ledger and summary', t => {
  const mismatch = sourcePage(); mismatch.items[0].cost.totalAdapterCalls.inspect = 3;
  const gap = sourcePage(); gap.items = [gap.items[1]]; gap.offset = 1;
  for (const [page, code] of [[mismatch, 'SCENARIO_ACCOUNTING_TOTAL_MISMATCH'], [gap, 'SCENARIO_PAGE_GAP']]) {
    const f = fixture(t, { page });
    assert.equal(importUsage(f.profile, { sourceId: 'scenario' }).inserted, 1);
    const view = readUsage(f.profile);
    assert.equal(view.records[0].metrics.providerEntries.value, '8');
    assert.equal(view.coverage.complete, false);
    assert.ok(view.coverage.reasons.includes(code));
    assert.ok(view.sources[0].coverage.reasons.includes(code));
    const summary = usageSummary(f.profile);
    assert.equal(summary.totals.providerEntries.measured, '8');
    assert.equal(summary.coverage.complete, false);
    assert.ok(summary.coverage.reasons.includes(code));
    assert.equal(boundedUsageBrief(summary).coverage.complete, false);
  }
});

test('reference-only invocation imports as partial with unknown outcome and unknown entry count', t => {
  const page = sourcePage();
  page.items[1] = { kind: 'invocation', invocationId: INVOCATION, detailsOmitted: true,
    ref: ref('invocations/' + INVOCATION + '.result.json') };
  const f = fixture(t, { page });
  assert.equal(importUsage(f.profile, { sourceId: 'scenario' }).inserted, 1);
  const view = readUsage(f.profile), event = view.records[0];
  assert.equal(event.status, 'partial');
  assert.equal(event.metrics.providerEntries.value, null);
  assert.equal(event.source.scenario.recordedOutcome, null);
  assert.equal(event.source.scenario.intervalVerification, 'unverifiable-or-interrupted');
  assert.ok(view.coverage.reasons.includes('SCENARIO_INVOCATION_DETAILS_OMITTED'));
  assert.equal(usageSummary(f.profile).totals.providerEntries.measured, null);
});

test('CLI import, bounded brief and JSON/CSV exports expose Scenario entries without raw bodies or false native/model totals', async t => {
  const f = fixture(t);
  const imported = await f.cli(['import', '--source', 'scenario']);
  assert.equal(imported.exitCode, 0);
  assert.equal(imported.inserted, 1);
  const summary = await f.cli(['summary']);
  assert.equal(summary.exitCode, 0);
  assert.equal(summary.metrics.providerEntries.measured, '8');
  assert.equal(summary.metrics.inputTokens.measured, null);
  assert.equal(summary.acceptedTasks, null);
  for (const format of ['json', 'csv']) {
    const result = await f.cli(['export', '--format', format]);
    assert.equal(result.exitCode, 0);
    const target = path.resolve(f.root, result.export), content = fs.readFileSync(target, 'utf8');
    assert.equal(path.dirname(target), path.join(f.root, '.nomera-shift', 'usage', 'exports'));
    assert.equal(Buffer.byteLength(content), result.bytes);
    assert.equal(sha(content), result.sha256);
    assert.ok(!content.includes(MARKER));
    if (format === 'json') {
      const report = JSON.parse(content);
      assert.equal(report.totals.providerEntries.measured, '8');
      assert.equal(report.totals.modelCalls.measured, null);
      assert.equal(report.totals.workloadStarts.measured, null);
      assert.equal(report.totals.durationMs.measured, null);
      assert.equal(report.cost.actual.amount, null);
      assert.equal(report.outcomes.acceptedTasks, null);
    } else assert.ok(content.includes('"providerEntries","count","8"'));
  }
  assert.equal(f.helperCalls(), 0);
});
