import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveEfficiency, EFFICIENCY_PHASES } from '../src/usage-efficiency.mjs';

const m = (value, quality = 'measured') => ({ value: value === null ? null : String(value), quality });
const event = (id, overrides = {}) => ({
  id, projectId: 'game', taskId: 'build', attemptId: 'attempt-old',
  sessionId: 'old', agentId: 'agent-old', provider: 'anthropic', model: 'fixture-model',
  phase: 'development', status: 'final', metrics: { inputTokens: m(100), outputTokens: m(10) }, ...overrides,
});
const verified = () => ({
  at: '2026-12-06T11:00:10.000Z', by: { sessionUuid: 'new' }, verification: { ref: 'verify-1' },
});
const task = (overrides = {}) => ({
  id: 'build', projectId: 'game', state: 'completed', acceptance: { requiresAuthorAcceptance: false },
  lastVerified: verified(), evidence: 'verify-1', run: null, runHistory: [], ...overrides,
});
const outcomes = (tasks = [task()], overrides = {}) => ({
  authority: 'shift-task-store', projectId: 'game', complete: true, tasks, ...overrides,
});
const recovery = (overrides = {}) => ({
  schemaVersion: 1, projectId: 'game', taskId: 'build',
  predecessorSessionId: 'old', successorSessionId: 'new',
  successorStartedAt: '2026-12-06T11:00:00.000Z',
  firstVerifiedActionAt: '2026-12-06T11:00:10.000Z', verificationRef: 'verification:verify-1',
  observationSources: { successorStartedAt: 'observer:session-new-start', firstVerifiedActionAt: 'task-store:build:verification-1' },
  ...overrides,
});
const takeover = () => [
  event('before'), event('after', { attemptId: 'attempt-new', sessionId: 'new', agentId: 'agent-new', phase: 'recovery' }),
];
const freeze = value => {
  if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); }
  return value;
};
const recoveryMetric = (receipt, tasks = outcomes(), records = takeover()) =>
  deriveEfficiency(records, { outcomes: tasks, recoveryReceipts: [receipt] }).recovery.items[0].successorToVerifiedActionMs;

test('phase classification uses explicit phase only; aliases work and role is not a phase', () => {
  const values = ['development', 'coordination', 'qa', 'testing', 'recovery', 'context-recovery', null, 'unknown'];
  const result = deriveEfficiency(values.map((phase, index) => event(String(index), { phase, role: 'tester' })));
  assert.deepEqual(result.phases.map(p => p.phase), EFFICIENCY_PHASES);
  assert.deepEqual(result.phases.map(p => p.records), [1, 1, 2, 2, 2]);
  assert.equal(result.phases[4].metrics.inputTokens.measured, '200');
});

test('metrics preserve >2^53 exactly, keep unknown and estimated separate, and never sum token subsets', () => {
  const result = deriveEfficiency([
    event('measured', { metrics: { inputTokens: m('9007199254740993'), outputTokens: m(200),
      reasoningTokens: m(50), cacheReadTokens: m(800), toolRequestBytes: m(0), cacheWrite30mTokens: m(12) } }),
    event('estimated', { metrics: { inputTokens: m(7, 'estimated'), outputTokens: m(null, 'unknown') } }),
    event('missing', { metrics: { inputTokens: { value: '01', quality: 'measured' } } }),
  ]);
  const metrics = result.phases[0].metrics;
  assert.equal(metrics.inputTokens.measured, '9007199254740993');
  assert.equal(metrics.inputTokens.estimated, '7');
  assert.equal(metrics.inputTokens.unknownRecords, 1);
  assert.equal(metrics.outputTokens.measured, '200');
  assert.equal(metrics.reasoningTokens.measured, '50');
  assert.equal(metrics.totalTokens.measured, null);
  assert.equal(metrics.toolRequestBytes.measured, '0');
  assert.equal(metrics.cacheWrite30mTokens.measured, '12');
  assert.equal(result.phases[1].metrics.inputTokens.measured, null);
  assert.equal(deriveEfficiency([]).recovery.totalLatencyMs, null);
});

test('token-system identity accompanies phase sums and mixed or unknown systems are not comparable', () => {
  assert.equal(deriveEfficiency([event('a')]).phases[0].tokensComparable, true);
  assert.equal(deriveEfficiency([event('a'), event('b', { provider: 'openai', model: 'other' })]).phases[0].tokensComparable, false);
  assert.equal(deriveEfficiency([event('a', { model: null })]).phases[0].tokensComparable, false);
});

test('distinct attempts retain both takeover agents; final usage and claimed outcome do not prove terminal success', () => {
  const records = takeover();
  records.push(event('retry', { attemptId: 'attempt-new', sessionId: 'new', agentId: 'agent-new', attemptOutcome: 'succeeded' }));
  records.push(event('abandoned', { taskId: 'other', attemptId: 'attempt-abandoned', attemptOutcome: 'abandoned' }));
  records.push(event('missing-attempt', { attemptId: null }));
  const result = deriveEfficiency(records, { outcomes: outcomes() });
  assert.equal(result.attempts.observed, 3);
  assert.equal(result.attempts.missingIdentityRecords, 1);
  assert.deepEqual(result.attempts.terminalOutcomes, { succeeded: null, failed: null, abandoned: null, unknown: 3 });
  assert.deepEqual(result.attempts.items.find(a => a.attemptId === 'attempt-new').agentIds, ['agent-new']);
  assert.equal(result.attempts.items.find(a => a.attemptId === 'attempt-new').records, 2);
  assert.equal(result.tasks.accepted, 1);
  assert.equal(result.tasks.missing, 1);
});

test('authoritative task classifications separate accepted, awaiting, rejected, unverified and missing', () => {
  const ids = ['accepted', 'awaiting', 'rejected', 'failed', 'missing'];
  const records = ids.map(id => event(id, { taskId: id }));
  const authority = outcomes([
    task({ id: 'accepted' }),
    task({ id: 'awaiting', state: 'awaiting_author', acceptance: { requiresAuthorAcceptance: true } }),
    task({ id: 'rejected', state: 'open', acceptance: { requiresAuthorAcceptance: true }, authorAcceptance: { decision: 'rejected' } }),
    task({ id: 'failed', state: 'blocked', lastVerified: null, evidence: null }),
  ]);
  const result = deriveEfficiency(records, { outcomes: authority });
  for (const category of ['accepted', 'awaitingAuthor', 'verifiedUnaccepted', 'unverified', 'missing'])
    assert.equal(result.tasks[category], 1, category);
  assert.equal(result.attempts.observed, 5);
  assert.equal(result.attempts.terminalOutcomes.failed, null);
  const unknown = deriveEfficiency(records, { outcomes: { ...authority, authority: 'untrusted' } });
  assert.equal(unknown.tasks.missing, 5);
  assert.equal(unknown.tasks.authority, null);
  const policyMissing = deriveEfficiency([event('x')], { outcomes: outcomes([task({ acceptance: undefined })]) });
  assert.equal(policyMissing.tasks.accepted, 0);
  assert.equal(policyMissing.tasks.verifiedUnaccepted, 1);
});

test('project scoping and conflicting task rows cannot accept another project task with the same id', () => {
  const result = deriveEfficiency([event('game'), event('other', { projectId: 'different' })], { outcomes: outcomes() });
  assert.equal(result.tasks.accepted, 1);
  assert.equal(result.tasks.missing, 1);
  assert.equal(deriveEfficiency([event('unknown', { projectId: null })], { outcomes: outcomes() }).tasks.accepted, 1);
  assert.equal(deriveEfficiency([event('x')], { outcomes: outcomes([task(), task()]) }).tasks.missing, 1);
  assert.equal(deriveEfficiency([event('x')], { outcomes: outcomes([task({ projectId: 'different' })]) }).tasks.missing, 1);
});

test('verified run counts require actual observed run identity plus authoritative matching inspection', () => {
  const run = { runId: 'run-1', projectId: 'game', taskId: 'build', state: 'completed',
    receiptRef: 'run-receipt-1', inspection: { runId: 'run-1', state: 'completed', recordedAt: '2026-12-06T11:00:09.000Z' } };
  const withoutRun = deriveEfficiency([event('x', { runId: 'run-1' })], { outcomes: outcomes() });
  assert.equal(withoutRun.runs.verifiedCompleted, 0);
  assert.equal(withoutRun.runs.unknown, 1);
  const withRun = deriveEfficiency([event('x', { runId: 'run-1' })], { outcomes: outcomes([task({ run, lastConfirmed: { action: 'technical_acceptance', runId: 'run-1', evidence: 'verify-1', factualAt: verified().at } })]) });
  assert.equal(withRun.runs.verifiedCompleted, 1);
  assert.equal(withRun.runs.completed, 1);
  const oldVerification = deriveEfficiency([event('x', { runId: 'run-1' })], {
    outcomes: outcomes([task({ run, lastConfirmed: { action: 'technical_acceptance', runId: 'older-run', evidence: 'verify-1', factualAt: verified().at } })]) });
  assert.equal(oldVerification.runs.verifiedCompleted, 0);
  const failed = { ...run, state: 'failed', inspection: { ...run.inspection, state: 'failed' } };
  const failure = deriveEfficiency([event('x', { runId: 'run-1' })], {
    outcomes: outcomes([task({ state: 'blocked', run: failed, lastVerified: null, evidence: null })]) });
  assert.equal(failure.runs.failed, 1);
  assert.equal(failure.runs.verifiedCompleted, 0);
  assert.equal(failure.attempts.terminalOutcomes.failed, null);
});

test('recovery measures successor-to-authoritative-verification time with explicit evidence and agents', () => {
  const result = deriveEfficiency(takeover(), { outcomes: outcomes(), recoveryReceipts: [recovery()] });
  assert.equal(result.recovery.measured, 1);
  assert.equal(result.recovery.totalLatencyMs, '10000');
  const item = result.recovery.items[0];
  assert.equal(item.successorToVerifiedActionMs.quality, 'measured');
  assert.equal(item.firstVerifiedActionProven, false);
  assert.deepEqual(item.predecessorAgentIds, ['agent-old']);
  assert.deepEqual(item.successorAgentIds, ['agent-new']);
  assert.equal(item.disappearanceAt, null);
  assert.equal(item.downtimeMs, null);
  assert.equal(recoveryMetric(recovery({ successorStartedAt: '2026-12-06T12:00:00+01:00' })).value, '10000');
});

test('missing clocks, clock sources, invalid dates and negative intervals remain unknown', () => {
  const cases = [
    [{ successorStartedAt: null }, 'RECOVERY_CLOCK_INVALID_OR_MISSING'],
    [{ firstVerifiedActionAt: null }, 'RECOVERY_CLOCK_INVALID_OR_MISSING'],
    [{ successorStartedAt: '2026-02-30T11:00:00Z' }, 'RECOVERY_CLOCK_INVALID_OR_MISSING'],
    [{ successorStartedAt: '2026-12-06T11:00:00.000001Z' }, 'RECOVERY_CLOCK_INVALID_OR_MISSING'],
    [{ successorStartedAt: '2026-12-06T11:00:00' }, 'RECOVERY_CLOCK_INVALID_OR_MISSING'],
    [{ observationSources: {} }, 'RECOVERY_CLOCK_SOURCE_MISSING'],
    [{ successorStartedAt: '2026-12-06T11:00:11.000Z' }, 'RECOVERY_NEGATIVE_INTERVAL'],
  ];
  for (const [patch, reason] of cases) assert.deepEqual(recoveryMetric(recovery(patch)), { value: null, quality: 'unknown', reason });
});

test('recovery cannot borrow task/project/session verification or replace the authoritative endpoint clock', () => {
  const cases = [
    [{ projectId: 'different' }, 'RECOVERY_TASK_OUTSIDE_OBSERVATION'],
    [{ taskId: 'different' }, 'RECOVERY_TASK_OUTSIDE_OBSERVATION'],
    [{ predecessorSessionId: 'new' }, 'RECOVERY_SESSIONS_NOT_DISTINCT'],
    [{ successorSessionId: 'absent' }, 'RECOVERY_SESSION_NOT_OBSERVED'],
    [{ verificationRef: 'other-ref' }, 'RECOVERY_VERIFICATION_REF_MISMATCH'],
    [{ firstVerifiedActionAt: '2026-12-06T11:00:09.000Z' }, 'RECOVERY_VERIFICATION_TIME_MISMATCH'],
  ];
  for (const [patch, reason] of cases) assert.equal(recoveryMetric(recovery(patch)).reason, reason);
  const wrongVerifier = task({ lastVerified: { ...verified(), by: { sessionUuid: 'old' } } });
  assert.equal(recoveryMetric(recovery(), outcomes([wrongVerifier])).reason, 'RECOVERY_VERIFIER_SESSION_MISMATCH');
  const wrongEvidence = task({ evidence: 'unrelated' });
  assert.equal(recoveryMetric(recovery(), outcomes([wrongEvidence])).reason, 'RECOVERY_TASK_VERIFICATION_NOT_OBSERVED');
  assert.equal(recoveryMetric(recovery(), null).reason, 'RECOVERY_TASK_VERIFICATION_NOT_OBSERVED');
});

test('duplicate recovery receipts count once and conflicting starts never double count or select a convenient clock', () => {
  const first = recovery();
  const duplicated = deriveEfficiency(takeover(), { outcomes: outcomes(), recoveryReceipts: [first, structuredClone(first)] });
  assert.equal(duplicated.recovery.measured, 1);
  assert.equal(duplicated.recovery.duplicateReceipts, 1);
  assert.equal(duplicated.recovery.totalLatencyMs, '10000');
  const conflicting = deriveEfficiency(takeover(), { outcomes: outcomes(),
    recoveryReceipts: [first, recovery({ successorStartedAt: '2026-12-06T10:59:00Z' })] });
  assert.equal(conflicting.recovery.measured, 0);
  assert.equal(conflicting.recovery.totalLatencyMs, null);
  assert.equal(conflicting.recovery.items[0].successorToVerifiedActionMs.reason, 'RECOVERY_RECEIPT_CONFLICT');
});

test('reducer does not mutate supplied records/outcomes/receipts and rejects unreconciled duplicate event ids', () => {
  const records = freeze(takeover()), options = freeze({ outcomes: outcomes(), recoveryReceipts: [recovery()] });
  const before = JSON.stringify({ records, options });
  const first = deriveEfficiency(records, options), second = deriveEfficiency([...records].reverse(), options);
  assert.deepEqual(first, second);
  assert.equal(JSON.stringify({ records, options }), before);
  assert.throws(() => deriveEfficiency([event('duplicate'), event('duplicate')]), { code: 'USAGE_EFFICIENCY_UNRECONCILED' });
  assert.throws(() => deriveEfficiency(null), { code: 'USAGE_EFFICIENCY_INPUT' });
  assert.throws(() => deriveEfficiency([event(null)]), { code: 'USAGE_EFFICIENCY_INPUT' });
});
