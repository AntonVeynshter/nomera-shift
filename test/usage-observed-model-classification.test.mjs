import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeUsage, compareUsageReports, COMPARISON_KEYS } from '../src/usage-report.mjs';

const metric = value => ({ value: String(value), quality: 'measured' });
const task = id => ({
  id, state: 'completed', revision: 2, acceptance: { requiresAuthorAcceptance: false },
  lastVerified: { verification: { ref: 'proof-' + id }, at: '2026-12-06T11:00:00Z' },
  evidence: 'verification:proof-' + id,
});
const outcome = taskId => ({
  authority: 'shift-task-store', projectId: 'test', accepted: true, taskId,
  snapshotId: 'snapshot', verificationRef: task(taskId).evidence,
});
const row = (taskId, input, identity = {}) => ({
  id: taskId, projectId: 'test', provider: 'openai', model: 'fixture-model', taskId,
  timestamp: '2026-12-06T10:00:00Z', granularity: 'request',
  metrics: { inputTokens: metric(input), outputTokens: metric(100), modelCalls: metric(1) },
  ...identity,
});
function report(taskId, records) {
  return summarizeUsage({
    projectId: 'test', initialized: true, records, sources: [], nextOffset: null,
    coverage: { complete: true, reasons: [] },
  }, {
    filters: { taskId },
    outcomes: { authority: 'shift-task-store', projectId: 'test', complete: true,
      snapshotId: 'snapshot', tasks: [task(taskId)] },
  });
}
function compare(left, right, identity = {}) {
  const common = { ...Object.fromEntries(COMPARISON_KEYS.map(key => [key, 'same'])),
    provider: 'openai', model: 'fixture-model', ...identity };
  return compareUsageReports(left, right, {
    schemaVersion: 1, left: { ...common, taskId: 'a' }, right: { ...common, taskId: 'b' },
  }, { leftOutcome: outcome('a'), rightOutcome: outcome('b') });
}
function requireUnknownComparison(result) {
  assert.equal(result.conditionsMatch, false);
  assert.equal(result.comparable, false);
  assert.ok(result.reasons.includes('OBSERVED_MODEL_MISMATCH'));
  assert.equal(result.comparison.inputTokens.delta, null);
  assert.equal(result.comparison.inputTokens.conditionalObservedReductionPercent, null);
}

test('known model labels containing unknown retain accepted-task ratios', () => {
  const known = report('a', [row('a', 1000, { model: 'fixture-unknown-suffix' })]);
  assert.deepEqual(known.perAcceptedTask.inputTokens,
    { numerator: '1000', denominator: '1', unit: 'inputTokens/accepted-task' });
  assert.equal(known.perAcceptedTaskReasons.includes('MIXED_OR_UNKNOWN_TOKEN_SYSTEMS'), false);
});

test('missing observed model cannot match a declared unknown display label', () => {
  for (const model of [null, undefined]) {
    const left = report('a', [row('a', 1000, { model })]);
    const right = report('b', [row('b', 500, { model })]);
    requireUnknownComparison(compare(left, right, { model: 'unknown' }));
  }
});

test('missing observed provider cannot match a declared unknown display label', () => {
  const left = report('a', [row('a', 1000, { provider: null })]);
  const right = report('b', [row('b', 500, { provider: null })]);
  requireUnknownComparison(compare(left, right, { provider: 'unknown' }));
});

test('a known label cannot conceal another event with missing model attribution', () => {
  const left = report('a', [
    row('a', 500, { model: null }),
    row('a', 500, { id: 'a-second', model: 'unknown' }),
  ]);
  const right = report('b', [row('b', 500, { model: 'unknown' })]);
  assert.equal(left.perAcceptedTask.inputTokens, null);
  requireUnknownComparison(compare(left, right, { model: 'unknown' }));
});

test('known matching labels containing unknown retain conditional comparison', () => {
  const identity = { model: 'fixture-unknown-suffix' };
  const result = compare(report('a', [row('a', 1000, identity)]),
    report('b', [row('b', 500, identity)]), identity);
  assert.equal(result.conditionsMatch, true);
  assert.equal(result.verifiedSavings, false);
  assert.deepEqual(result.comparison.inputTokens.conditionalObservedReductionPercent,
    { numerator: '50000', denominator: '1000' });
});

test('different known observed models remain noncomparable', () => {
  const left = report('a', [row('a', 1000)]);
  const right = report('b', [row('b', 500, { model: 'different-model' })]);
  requireUnknownComparison(compare(left, right));
});

test('provider/model separators cannot alias a different declared identity', () => {
  const pairs = [
    [
      { provider: 'openai', model: 'namespace:fixture-model' },
      { provider: 'openai:namespace', model: 'fixture-model' },
    ],
    [
      { provider: 'openai\\', model: 'namespace:fixture-model' },
      { provider: 'openai:namespace\\', model: 'fixture-model' },
    ],
  ];
  for (const pair of pairs) for (const [index, identity] of pair.entries()) {
    const left = report('a', [row('a', 1000, identity)]);
    const right = report('b', [row('b', 500, identity)]);
    const correct = compare(left, right, identity);
    assert.equal(correct.conditionsMatch, true);
    assert.deepEqual(correct.comparison.inputTokens.conditionalObservedReductionPercent,
      { numerator: '50000', denominator: '1000' });
    requireUnknownComparison(compare(left, right, pair[1 - index]));
  }
});

test('different colon identities within one task remain mixed token systems', () => {
  const identity = { provider: 'openai', model: 'namespace:fixture-model' };
  const left = report('a', [
    row('a', 500, identity),
    row('a', 500, { id: 'a-second', provider: 'openai:namespace', model: 'fixture-model' }),
  ]);
  assert.equal(left.tokenSystems.length, 2);
  assert.equal(left.perAcceptedTask.inputTokens, null);
  assert.ok(left.perAcceptedTaskReasons.includes('MIXED_OR_UNKNOWN_TOKEN_SYSTEMS'));
  requireUnknownComparison(compare(left, report('b', [row('b', 500, identity)]), identity));
});

test('colon identities observed in different variants remain noncomparable', () => {
  const identity = { provider: 'openai', model: 'namespace:fixture-model' };
  const left = report('a', [row('a', 1000, identity)]);
  const right = report('b', [row('b', 500,
    { provider: 'openai:namespace', model: 'fixture-model' })]);
  requireUnknownComparison(compare(left, right, identity));
});

test('known unknown names and literal missing markers retain valid comparisons', () => {
  for (const identity of [
    { provider: 'unknown', model: 'unknown' },
    { provider: '?', model: '?' },
    { provider: '\\?', model: '\\?' },
  ]) {
    const left = report('a', [row('a', 1000, identity)]);
    const right = report('b', [row('b', 500, identity)]);
    assert.deepEqual(left.perAcceptedTask.inputTokens,
      { numerator: '1000', denominator: '1', unit: 'inputTokens/accepted-task' });
    assert.equal(compare(left, right, identity).conditionsMatch, true);
  }
});

test('missing identity components remain distinct from literal display values', () => {
  for (const field of ['provider', 'model']) for (const value of ['unknown', '?', '\\?']) {
    const identity = { [field]: value };
    const left = report('a', [
      row('a', 500, { [field]: null }),
      row('a', 500, { id: 'a-second', ...identity }),
    ]);
    assert.equal(left.tokenSystems.length, 2);
    assert.equal(left.perAcceptedTask.inputTokens, null);
    requireUnknownComparison(compare(left, report('b', [row('b', 500, identity)]), identity));
  }
});

test('ordinary token system labels and exact counters stay unchanged', () => {
  const known = report('a', [row('a', '9007199254740993')]);
  assert.deepEqual(known.tokenSystems, ['openai:fixture-model']);
  assert.equal(known.totals.inputTokens.measured, '9007199254740993');
  assert.deepEqual(known.perAcceptedTask.inputTokens,
    { numerator: '9007199254740993', denominator: '1', unit: 'inputTokens/accepted-task' });
});
