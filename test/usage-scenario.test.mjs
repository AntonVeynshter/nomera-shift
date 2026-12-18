import test from 'node:test';
import assert from 'node:assert/strict';
import { projectScenarioUsage, SCENARIO_EVIDENCE_SCHEMA } from '../src/usage-scenario.mjs';

const INV1 = '10000000-0000-4000-8000-000000000001';
const INV2 = '10000000-0000-4000-8000-000000000002';
const config = { projectId: 'fixture-project', scopeId: 'explicit-scenario-source', sourceId: 'fixture' };
const ref = file => ({ file, pointer: '' });
const invocation = (id = INV1, overrides = {}) => ({
  kind: 'invocation', invocationId: id, recordedState: 'result-recorded',
  costState: 'complete-controller-interval', costVerification: 'event-segment-correlated',
  recordedOutcome: 'passed', ref: ref('invocations/' + id + '.result.json'),
  intent: ref('invocations/' + id + '.intent.json'), result: ref('invocations/' + id + '.result.json'),
  recordedAdapterCalls: { inspect: 2, snapshot: 3, input: 1, capture: 1, focus: 1 },
  recordedControllerModelCalls: 0, controllerDurationMs: 100,
  controllerDurationBasis: 'recorded-utc-host-window', cumulativeElapsedNotSummed: true,
  ...overrides,
});
const accounting = overrides => ({
  kind: 'accounting', ref: ref('events.jsonl'), reservations: { inputs: 1 },
  cost: { scope: 'scenario-controller', basis: 'event-correlated-recorded-controller-adapter-calls',
    durationBasis: 'recorded-utc-host-window', providerInternals: 'outside-this-counter',
    recordedTotalsComplete: true, unknownInvocations: 0,
    totalAdapterCalls: { inspect: 2, snapshot: 3, input: 1, capture: 1, focus: 1 },
    totalModelCalls: 0, totalControllerDurationMs: 100,
    finalizedAdapterCalls: { inspect: 2, snapshot: 3, input: 1, capture: 1, focus: 1 },
    finalizedControllerModelCalls: 0, finalizedControllerDurationMs: 100 },
  runElapsed: { recordedMs: 9000, basis: 'cumulative-run-age', additiveAcrossInvocations: false },
  ...overrides,
});
const page = (items = [accounting(), invocation()], overrides = {}) => ({
  ok: true, kind: 'scenario-evidence', schema: SCENARIO_EVIDENCE_SCHEMA,
  runId: 'scenario-run-a', scenarioId: 'scenario-a', sourceDigest: 'a'.repeat(64),
  history: { validation: 'reducer-validated', view: 'immutable-success', schemaVersion: 2, controlState: 'no-unresolved-receipts' },
  nativeAcceptance: 'not_claimed', frameCorrelation: 'unknown', visualReview: 'not_reviewed',
  offset: 0, nextOffset: null, exhausted: true, totalItems: items.length, items,
  refs: { manifest: ref('run.json'), scenario: ref('scenario.json'), events: ref('events.jsonl'), result: ref('result.json') },
  ...overrides,
});
const value = (event, key) => event.metrics[key].value;

test('complete controller interval contributes provider entries once without agent tokens, starts or additive duration', () => {
  const result = projectScenarioUsage(page(), config);
  assert.equal(result.events.length, 1);
  const event = result.events[0];
  assert.equal(value(event, 'providerEntries'), '8');
  assert.equal(event.metrics.providerEntries.quality, 'measured');
  for (const key of ['inputTokens', 'outputTokens', 'modelCalls', 'backendDispatches', 'workloadStarts', 'durationMs'])
    assert.equal(value(event, key), null, key);
  assert.equal(event.rawUsage.controllerModelCalls, '0');
  assert.equal(event.rawUsage.controllerDurationMs, '100');
  assert.equal(Object.hasOwn(event.rawUsage, 'elapsedMs'), false);
  assert.equal(event.source.scenario.runId, 'scenario-run-a');
  assert.equal(event.source.scenario.invocationId, INV1);
  assert.equal(event.source.scenario.recordedOutcome, 'passed');
  assert.equal(event.source.scenario.nativeAcceptance, 'not_claimed');
  assert.equal(event.runId, null);
  assert.equal(event.taskId, null);
  assert.equal(event.sessionId, null);
  assert.equal(event.agentId, null);
  assert.equal(event.model, null);
  assert.equal(event.timestamp, null);
  assert.equal(event.phase, 'unclassified');
  assert.equal(event.status, 'final');
  assert.equal(Object.hasOwn(event, 'accepted'), false);
  assert.equal(Object.hasOwn(event, 'reportedCost'), false);
  assert.equal(result.controllerCoverage.complete, true);
  assert.equal(result.coverage.complete, false);
  assert.equal(result.intervalCoverage.complete, false);
  assert.equal(result.intervalCoverage.additiveDurationInvocations, 0);
});

test('Shift task/run and LLM session require explicit binding, while source identities stay separate', () => {
  const binding = { taskId: 'shift-task', runId: 'shift-run', attemptId: 'shift-attempt',
    agentId: 'actor-bound', sessionId: 'llm-session-bound', machineId: 'machine-bound', role: 'Café-Statistics',
    phase: 'testing', timestamp: '2026-12-06T10:00:00+02:00' };
  const event = projectScenarioUsage(page(undefined, { agentId: 'not-bound', sessionId: 'requested-game-session' }),
    { ...config, binding }).events[0];
  for (const key of ['taskId', 'runId', 'attemptId', 'agentId', 'sessionId', 'machineId', 'role', 'phase'])
    assert.equal(event[key], binding[key]);
  assert.equal(event.timestamp, '2026-12-06T08:00:00.000Z');
  assert.equal(event.source.scenario.runId, 'scenario-run-a');
  const invalid = projectScenarioUsage(page(), { ...config, binding: { timestamp: '2026-12-06T10:00:00', agentId: 'SECRET BAD ID' } });
  assert.equal(invalid.events[0].timestamp, null);
  assert.equal(invalid.events[0].agentId, null);
  assert.ok(invalid.coverage.reasons.includes('TIMESTAMP_INVALID'));
  assert.ok(!JSON.stringify(invalid).includes('SECRET'));
  const invalidRole = projectScenarioUsage(page(), { ...config, binding: { role: ' invalid' } });
  assert.equal(invalidRole.events[0].role, null);
  assert.ok(invalidRole.coverage.reasons.includes('ROLE_INVALID'));
});

test('copied pages and duplicate final references do not add controller consumption', () => {
  const p = page();
  const result = projectScenarioUsage([p, structuredClone(p)], config);
  assert.equal(result.events.length, 1);
  assert.equal(value(result.events[0], 'providerEntries'), '8');
  assert.equal(result.controllerCoverage.complete, true);
  const copy = projectScenarioUsage(p, { ...config, sourceId: 'copied-file' });
  assert.equal(result.events[0].id, copy.events[0].id);
  const details = page([accounting(), invocation(), { kind: 'attempt-result', durationMs: 100, recordedOutcome: 'passed',
    ref: { file: 'events.jsonl', sequence: 10, pointer: '' } }]);
  assert.equal(projectScenarioUsage(details, config).events.length, 1);
});

test('contiguous evidence pages combine one snapshot without counting run accounting totals', () => {
  const second = invocation(INV2, { recordedOutcome: 'failed',
    recordedAdapterCalls: { inspect: 1, snapshot: 0, input: 0, capture: 0, focus: 0 } });
  const totals = accounting();
  totals.cost.totalAdapterCalls = { inspect: 3, snapshot: 3, input: 1, capture: 1, focus: 1 };
  totals.cost.finalizedAdapterCalls = { ...totals.cost.totalAdapterCalls };
  totals.cost.totalControllerDurationMs = totals.cost.finalizedControllerDurationMs = 200;
  const a = page([totals, { kind: 'step', stepId: 'step-one' }], { totalItems: 4, exhausted: false, nextOffset: 2 });
  const b = page([invocation(), second], { offset: 2, totalItems: 4 });
  const result = projectScenarioUsage([a, b], config);
  assert.equal(result.events.length, 2);
  assert.equal(result.events.reduce((sum, event) => sum + BigInt(value(event, 'providerEntries')), 0n), 9n);
  assert.equal(result.events.find(event => event.source.scenario.invocationId === INV2).source.scenario.recordedOutcome, 'failed');
  assert.equal(result.controllerCoverage.complete, true);
  assert.ok(result.events.every(event => event.status === 'final'));
  assert.ok(result.events.every(event => value(event, 'durationMs') === null));
});

test('a missing page or step-only view never claims complete controller coverage or zero usage', () => {
  const tail = page([invocation()], { offset: 2, totalItems: 3 });
  const partial = projectScenarioUsage(tail, config);
  assert.equal(partial.events.length, 1);
  assert.equal(value(partial.events[0], 'providerEntries'), '8');
  assert.equal(partial.controllerCoverage.complete, false);
  assert.ok(partial.coverage.reasons.includes('SCENARIO_PAGE_GAP'));
  const step = projectScenarioUsage(page([{ kind: 'step', stepId: 's', recordedState: 'unstarted' }]), config);
  assert.equal(step.events.length, 0);
  assert.equal(step.controllerCoverage.complete, false);
  assert.ok(step.coverage.reasons.includes('SCENARIO_NO_INVOCATION_MEASUREMENTS'));
});

test('a reference-only invocation remains unknown until its real existing details are supplied', () => {
  const compact = { kind: 'invocation', invocationId: INV1, detailsOmitted: true, ref: ref('invocations/' + INV1 + '.result.json') };
  const result = projectScenarioUsage(page([accounting(), compact]), config);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].status, 'partial');
  assert.equal(value(result.events[0], 'providerEntries'), null);
  assert.deepEqual(result.events[0].rawUsage, {});
  assert.ok(result.coverage.reasons.includes('SCENARIO_INVOCATION_DETAILS_OMITTED'));
  assert.equal(result.controllerCoverage.complete, false);
});

test('sourceDigest and changing run-wide status are snapshot metadata, not new invocation identity', () => {
  const before = page();
  const after = page(undefined, { sourceDigest: 'b'.repeat(64),
    history: { validation: 'reducer-validated', view: 'observational-prefix', schemaVersion: 2 }, recordedOutcome: 'blocked' });
  const result = projectScenarioUsage([before, after], config);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].source.scenario.recordedOutcome, 'passed');
  assert.equal(Object.hasOwn(result.events[0].source.scenario, 'sourceDigest'), false);
  assert.equal(Object.hasOwn(result.events[0].source.scenario, 'history'), false);
  assert.equal(result.snapshots.length, 2);
  assert.ok(result.coverage.reasons.includes('SCENARIO_MIXED_SNAPSHOTS'));
  assert.ok(!result.coverage.reasons.includes('SCENARIO_INVOCATION_CONFLICT'));
});

test('conflicting immutable invocation contributions are quarantined even when total entry counts match', () => {
  const changed = page([accounting(), invocation(INV1, {
    recordedAdapterCalls: { inspect: 3, snapshot: 2, input: 1, capture: 1, focus: 1 },
  })], { sourceDigest: 'b'.repeat(64) });
  const result = projectScenarioUsage([page(), changed], config);
  assert.equal(result.events.length, 0);
  assert.equal(result.controllerCoverage.conflicts, 1);
  assert.ok(result.coverage.reasons.includes('SCENARIO_INVOCATION_CONFLICT'));
  const sameDigest = projectScenarioUsage([page(), { ...changed, sourceDigest: 'a'.repeat(64) }], config);
  assert.equal(sameDigest.events.length, 0);
  assert.ok(sameDigest.coverage.reasons.includes('SCENARIO_PAGE_CONFLICT'));
});

test('a complete recorded failure supersedes an unverified partial view without becoming task acceptance', () => {
  const incomplete = invocation(INV1, { costState: 'unknown', costVerification: 'unverifiable-or-interrupted',
    controllerDurationMs: null, recordedOutcome: 'unknown' });
  const partial = projectScenarioUsage(page([accounting(), incomplete]), config);
  assert.equal(value(partial.events[0], 'providerEntries'), null);
  assert.equal(partial.events[0].rawUsage['providerCalls.inspect'], '2');
  const finished = page([accounting(), invocation(INV1, { recordedOutcome: 'failed' })], { sourceDigest: 'b'.repeat(64) });
  const result = projectScenarioUsage([page([accounting(), incomplete]), finished], config);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].status, 'final');
  assert.equal(value(result.events[0], 'providerEntries'), '8');
  assert.equal(result.events[0].source.scenario.recordedOutcome, 'failed');
  assert.equal(result.events[0].source.scenario.nativeAcceptance, 'not_claimed');
});

test('counts retain explicit zeros and exact large sums; unsafe/missing components remain unknown', () => {
  const zero = invocation(INV1, { recordedAdapterCalls: { inspect: 0, snapshot: 0, input: 0, capture: 0 } });
  const z = projectScenarioUsage(page([accounting(), zero]), config).events[0];
  assert.equal(value(z, 'providerEntries'), '0');
  assert.equal(value(z, 'modelCalls'), null);
  const large = invocation(INV1, { recordedAdapterCalls: { inspect: Number.MAX_SAFE_INTEGER, snapshot: Number.MAX_SAFE_INTEGER, input: 0, capture: 0 } });
  assert.equal(value(projectScenarioUsage(page([accounting(), large]), config).events[0], 'providerEntries'), '18014398509481982');
  for (const calls of [
    { inspect: 1, snapshot: 0, input: 0 },
    { inspect: Number.MAX_SAFE_INTEGER + 1, snapshot: 0, input: 0, capture: 0 },
    { inspect: -1, snapshot: 0, input: 0, capture: 0 },
    { inspect: 1, snapshot: 0, input: 0, capture: 0, unknownBackend: 10 },
  ]) {
    const result = projectScenarioUsage(page([accounting(), invocation(INV1, { recordedAdapterCalls: calls })]), config);
    assert.equal(value(result.events[0], 'providerEntries'), null);
    assert.equal(result.events[0].status, 'partial');
  }
});

test('controller durations and untrusted extra interval/native fields cannot create additive time or native starts', () => {
  const intervals = [INV1, INV2].map(id => invocation(id, { controllerDurationMs: 1000,
    startedAt: '2026-12-06T10:00:00Z', finishedAt: '2026-12-06T10:00:01Z',
    nativeStarted: true, nativeAcceptance: 'accepted' }));
  const result = projectScenarioUsage(page([accounting(), ...intervals]), config);
  assert.equal(result.events.length, 2);
  for (const event of result.events) {
    assert.equal(value(event, 'durationMs'), null);
    assert.equal(value(event, 'workloadStarts'), null);
    assert.equal(event.rawUsage.controllerDurationMs, '1000');
    assert.equal(event.source.scenario.nativeAcceptance, 'not_claimed');
  }
  assert.equal(result.intervalCoverage.recordedDurationInvocations, 2);
  assert.equal(result.intervalCoverage.additiveDurationInvocations, 0);
});

test('source identities, receipt references and page contracts fail closed without leaking private fields', () => {
  const hostile = page([accounting(), invocation(INV1, { result: ref('SECRET_PRIVATE_PATH'), recordedOutcome: 'SECRET_CONTENT',
    content: 'SECRET_PROMPT', stderr: 'SECRET_STDERR', cost_usd: 100 })], { api_key: 'SECRET_KEY' });
  const result = projectScenarioUsage(hostile, config);
  assert.equal(value(result.events[0], 'providerEntries'), null);
  assert.equal(result.events[0].source.scenario.recordedOutcome, null);
  assert.ok(!JSON.stringify(result).includes('SECRET'));
  assert.ok(Object.values(result.events[0].rawUsage).every(value => typeof value === 'string' && /^\d+$/.test(value)));
  for (const invalid of [page(undefined, { schema: 'future' }), page(undefined, { nativeAcceptance: 'accepted' }),
    page(undefined, { nextOffset: 8 }), page(undefined, { sourceDigest: 'bad' })]) {
    const bad = projectScenarioUsage(invalid, config);
    assert.equal(bad.events.length, 0);
    assert.ok(bad.coverage.reasons.includes('SCENARIO_PAGE_INVALID'));
  }
  const wrongRun = page([accounting(), invocation(INV2)], { scenarioId: 'other-scenario', sourceDigest: 'b'.repeat(64) });
  const crossed = projectScenarioUsage([page(), wrongRun], config);
  assert.equal(crossed.events.length, 0);
  assert.ok(crossed.coverage.reasons.includes('SCENARIO_RUN_IDENTITY_CONFLICT'));
});

test('bounded pure projection does not throw on invalid shapes, cyclic data or oversized pages', () => {
  for (const invalid of [null, undefined, 'text', 1, {}, []]) assert.doesNotThrow(() => projectScenarioUsage(invalid, config));
  assert.doesNotThrow(() => projectScenarioUsage(page(), null));
  const cyclic = page(); cyclic.self = cyclic;
  assert.ok(projectScenarioUsage(cyclic, config).coverage.reasons.includes('SCENARIO_PAGE_INVALID'));
  const huge = page(undefined, { content: 'x'.repeat(65536) });
  assert.ok(projectScenarioUsage(huge, config).coverage.reasons.includes('SCENARIO_PAGE_BYTE_LIMIT'));
  assert.ok(projectScenarioUsage(Array(1001).fill(page()), config).coverage.reasons.includes('SCENARIO_PAGE_LIMIT'));
});

test('complete snapshot accounting disagreement limits coverage without changing proven invocation contributions', () => {
  for (const calls of [
    { inspect: 3, snapshot: 3, input: 1, capture: 1, focus: 1 },
    { inspect: 3, snapshot: 2, input: 1, capture: 1, focus: 1 },
  ]) {
    const totals = accounting(); totals.cost.totalAdapterCalls = calls;
    const result = projectScenarioUsage(page([totals, invocation()]), config);
    assert.equal(result.events.length, 1);
    assert.equal(value(result.events[0], 'providerEntries'), '8');
    assert.equal(result.events[0].status, 'final');
    assert.equal(result.controllerCoverage.complete, false);
    assert.equal(result.snapshots[0].accountingAdapterCallsMatch, false);
    assert.ok(result.coverage.reasons.includes('SCENARIO_ACCOUNTING_TOTAL_MISMATCH'));
  }
  const exact = projectScenarioUsage(page(), config);
  assert.equal(exact.snapshots[0].accountingAdapterCallsMatch, true);
});

test('legacy and v5 focus dimensions must match explicitly; an omitted focus count is not zero', () => {
  const legacyInvocation = invocation(); delete legacyInvocation.recordedAdapterCalls.focus;
  const legacyAccounting = accounting();
  delete legacyAccounting.cost.totalAdapterCalls.focus;
  delete legacyAccounting.cost.finalizedAdapterCalls.focus;
  const legacy = projectScenarioUsage(page([legacyAccounting, legacyInvocation]), config);
  assert.equal(value(legacy.events[0], 'providerEntries'), '7');
  assert.equal(legacy.controllerCoverage.complete, true);
  assert.equal(legacy.snapshots[0].accountingAdapterCallsMatch, true);

  const v5Accounting = accounting(); v5Accounting.cost.totalAdapterCalls.focus = 0;
  const v5Invocation = invocation(); v5Invocation.recordedAdapterCalls.focus = 0;
  const v5 = projectScenarioUsage(page([v5Accounting, v5Invocation]), config);
  assert.equal(value(v5.events[0], 'providerEntries'), '7');
  assert.equal(v5.events[0].rawUsage['providerCalls.focus'], '0');
  assert.equal(v5.controllerCoverage.complete, true);
  for (const [totals, row] of [[v5Accounting, legacyInvocation], [legacyAccounting, v5Invocation]]) {
    const result = projectScenarioUsage(page([totals, row]), config);
    assert.equal(value(result.events[0], 'providerEntries'), '7');
    assert.equal(result.controllerCoverage.complete, false);
    assert.equal(result.snapshots[0].accountingAdapterCallsMatch, false);
    assert.ok(result.coverage.reasons.includes('SCENARIO_ACCOUNTING_FOCUS_DOMAIN_MISMATCH'));
  }
});

test('missing snapshot pages do not create an apparent accounting mismatch from an incomplete invocation subset', () => {
  const totals = accounting();
  totals.cost.totalAdapterCalls = { inspect: 3, snapshot: 3, input: 1, capture: 1, focus: 1 };
  const head = page([totals, invocation()], { totalItems: 3, exhausted: false, nextOffset: 2 });
  const result = projectScenarioUsage(head, config);
  assert.equal(result.events.length, 1);
  assert.equal(result.controllerCoverage.complete, false);
  assert.equal(result.snapshots[0].accountingAdapterCallsMatch, null);
  assert.ok(result.coverage.reasons.includes('SCENARIO_PAGE_GAP'));
  assert.ok(!result.coverage.reasons.includes('SCENARIO_ACCOUNTING_TOTAL_MISMATCH'));
  const second = invocation(INV2, { recordedAdapterCalls: { inspect: 1, snapshot: 0, input: 0, capture: 0, focus: 0 } });
  const closed = projectScenarioUsage([head, page([second], { offset: 2, totalItems: 3 })], config);
  assert.equal(closed.snapshots[0].accountingAdapterCallsMatch, true);
  assert.equal(closed.controllerCoverage.complete, true);
  assert.equal(closed.events.reduce((sum, event) => sum + BigInt(value(event, 'providerEntries')), 0n), 9n);
});

test('unavailable, unsafe and unsupported accounting totals cannot certify controller coverage', () => {
  for (const calls of [
    null,
    { inspect: 2, snapshot: 3, input: 1, focus: 1 },
    { inspect: Number.MAX_SAFE_INTEGER + 1, snapshot: 3, input: 1, capture: 1, focus: 1 },
    { inspect: 2, snapshot: 3, input: 1, capture: 1, focus: 1, futureMethod: 0 },
  ]) {
    const totals = accounting(); totals.cost.totalAdapterCalls = calls;
    const result = projectScenarioUsage(page([totals, invocation()]), config);
    assert.equal(value(result.events[0], 'providerEntries'), '8');
    assert.equal(result.controllerCoverage.complete, false);
    assert.equal(result.snapshots[0].accountingAdapterCallsMatch, false);
    assert.ok(result.coverage.reasons.includes('SCENARIO_ACCOUNTING_TOTALS_INVALID'));
  }
});

test('repeated invocation rows cannot certify a complete source snapshot or double its entries', () => {
  const result = projectScenarioUsage(page([accounting(), invocation(), invocation()]), config);
  assert.equal(result.events.length, 1);
  assert.equal(value(result.events[0], 'providerEntries'), '8');
  assert.equal(result.controllerCoverage.complete, false);
  assert.equal(result.snapshots[0].accountingAdapterCallsMatch, false);
  assert.ok(result.coverage.reasons.includes('SCENARIO_DUPLICATE_INVOCATION_ROW'));
});
