import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { summarizeUsage, compareUsageReports, COMPARISON_KEYS } from '../src/usage-report.mjs';
import { deriveEfficiency } from '../src/usage-efficiency.mjs';
import { usageComparison } from '../src/usage-service.mjs';
import { importUsage } from '../src/usage-ledger.mjs';

const projectId = 'evidence-fixture';
const at = '2026-12-06T10:00:00.000Z';
const metric = value => ({ value: String(value), quality: 'measured' });
const event = (taskId = 'left', input = 100) => ({ id: 'event-' + taskId, projectId, taskId,
  provider: 'openai', model: 'fixture-model', phase: 'development', agentId: 'fixture-agent',
  sessionId: 'session-' + taskId, attemptId: 'attempt-' + taskId, timestamp: at,
  status: 'final', granularity: 'request',
  metrics: { inputTokens: metric(input), outputTokens: metric(20), modelCalls: metric(1) } });
const view = records => ({ projectId, initialized: true, records,
  coverage: { complete: true, reasons: [] }, sources: [], nextOffset: null });
const task = (id = 'left', patch = {}) => ({ id, projectId, state: 'completed', revision: 2,
  acceptance: { requiresAuthorAcceptance: false },
  lastVerified: { verification: { ref: 'proof-' + id }, at },
  evidence: 'verification:proof-' + id, ...patch });
const authority = (tasks = [task()], patch = {}) => ({ authority: 'shift-task-store',
  projectId, complete: true, snapshotId: 'snapshot-fixture', tasks, ...patch });
const summary = (tasks = [task()], options = {}) => summarizeUsage(view([event()]),
  { outcomes: authority(tasks), ...options });
const external = (id = 'left', patch = {}) => ({ authority: 'shift-task-store', projectId,
  taskId: id, accepted: true, evidence: 'verification:proof-' + id,
  verificationRef: 'verification:proof-' + id, snapshotId: 'snapshot-fixture', ...patch });
function comparison(tasks = [task('left'), task('right')], outcomePatch = {}) {
  const outcomes = authority(tasks, outcomePatch);
  const left = summarizeUsage(view([event('left', 100)]), { outcomes, filters: { taskId: 'left' } });
  const right = summarizeUsage(view([event('right', 80)]), { outcomes, filters: { taskId: 'right' } });
  const common = Object.fromEntries(COMPARISON_KEYS.map(key => [key, 'same']));
  common.provider = 'openai'; common.model = 'fixture-model';
  const contract = { schemaVersion: 1, left: { ...common, taskId: 'left' }, right: { ...common, taskId: 'right' } };
  return { left, right, contract, options: { leftOutcome: external('left'), rightOutcome: external('right') } };
}
const compare = f => compareUsageReports(f.left, f.right, f.contract, f.options);
function unavailable(report) {
  assert.equal(report.outcomes.acceptedTasks, null);
  assert.equal(report.perAcceptedTask.inputTokens, null);
  assert.ok(typeof report.outcomes.reason === 'string' && report.outcomes.reason.length);
}
function noReduction(result) {
  assert.equal(result.conditionsMatch, false);
  assert.equal(result.comparable, false);
  assert.equal(result.verifiedSavings, false);
  for (const metric of Object.values(result.comparison)) {
    assert.equal(metric.delta, null);
    assert.equal(metric.conditionalObservedReductionPercent, null);
    assert.equal(metric.measuredReductionWithinCapturePercent, null);
  }
}

test('mismatched native verification and task evidence never supply an accepted denominator', () => {
  const row = task('left', { evidence: 'verification:other-proof' });
  const report = summary([row]);
  unavailable(report);
  assert.equal(report.totals.inputTokens.measured, '100');
  assert.equal(report.efficiency.tasks.unverified, 1);
  assert.equal(report.efficiency.tasks.accepted, 0);
});

test('truthy malformed or missing native verification never borrows task.evidence', () => {
  for (const verification of ['proof-left', [], {}, { ref: '' }, { ref: 1, evidence: 'proof-left' },
    { ref: '', evidence: 'proof-left' }, { ref: 'proof-left\n' }, { ref: 'x'.repeat(1025) }]) {
    const row = task('left', { lastVerified: { at, verification } });
    unavailable(summary([row]));
    assert.equal(deriveEfficiency([event()], { outcomes: authority([row]) }).tasks.unverified, 1);
  }
  unavailable(summary([task('left', { lastVerified: null })]));
});

test('native aliases and one optional prefix match without trimming or case folding', () => {
  for (const verification of [{ ref: 'proof-left' }, { evidence: 'proof-left' }, { id: 'proof-left' },
    { ref: 'verification:proof-left' }, { ref: null, evidence: 'proof-left' }]) {
    const report = summary([task('left', { lastVerified: { at, verification } })]);
    assert.equal(report.outcomes.acceptedTasks, 1);
    assert.equal(report.efficiency.tasks.accepted, 1);
    assert.equal(report.outcomes.evidence[0].evidence, 'verification:proof-left');
    assert.deepEqual(report.perAcceptedTask.inputTokens, { numerator: '100', denominator: '1', unit: 'inputTokens/accepted-task' });
  }
  for (const ref of ['Proof-left', ' proof-left', 'proof-left '])
    unavailable(summary([task('left', { lastVerified: { at, verification: { ref } } })]));
});

test('missing policy stays unknown while explicit pending and accepted author decisions remain distinct', () => {
  for (const acceptance of [undefined, null, {}, { requiresAuthorAcceptance: 'false' }])
    unavailable(summary([task('left', { acceptance })]));
  const pending = summary([task('left', { acceptance: { requiresAuthorAcceptance: true } })]);
  assert.equal(pending.outcomes.acceptedTasks, 0);
  assert.equal(pending.perAcceptedTask.inputTokens, null);
  const awaiting = summary([task('left', { state: 'awaiting_author', acceptance: { requiresAuthorAcceptance: true } })]);
  assert.equal(awaiting.outcomes.acceptedTasks, 0);
  assert.equal(awaiting.efficiency.tasks.awaitingAuthor, 1);
  const accepted = summary([task('left', { acceptance: { requiresAuthorAcceptance: true },
    authorAcceptance: { decision: 'accepted', at } })]);
  assert.equal(accepted.outcomes.acceptedTasks, 1);
});

test('an ambiguous selected task cannot hide behind another accepted task; unrelated ambiguity does not erase selection', () => {
  const records = [event('left', 100), event('right', 80)];
  const outcomes = authority([task('left'), task('right', { evidence: 'verification:wrong' })]);
  unavailable(summarizeUsage(view(records), { outcomes }));
  const selected = summarizeUsage(view(records), { outcomes, filters: { taskId: 'left' } });
  assert.equal(selected.outcomes.acceptedTasks, 1);
  assert.equal(selected.perAcceptedTask.inputTokens.numerator, '100');
  const unrelatedDuplicate = summary([task(), task('unrelated'), task('unrelated')]);
  assert.equal(unrelatedDuplicate.outcomes.acceptedTasks, 1);
});

test('duplicate selected rows and wrong or malformed present project cannot authenticate a task', () => {
  unavailable(summary([task(), task()]));
  unavailable(summary([]));
  for (const value of ['different-project', null, {}, 0, ''])
    unavailable(summary([task('left', { projectId: value })]));
  const omittedProject = task(); delete omittedProject.projectId;
  assert.equal(summary([omittedProject]).outcomes.acceptedTasks, 1);
  assert.equal(summary([task(), task('left', { projectId: 'different-project' })]).outcomes.acceptedTasks, 1);
  unavailable(summarizeUsage(view([event()]), { outcomes: authority([task()], { projectId: 'different-project' }) }));
});

test('only complete true enables a denominator while efficiency retains known subset classification', () => {
  for (const complete of [undefined, false, null, 'true']) {
    const outcomes = authority([task()], { complete });
    const report = summarizeUsage(view([event()]), { outcomes });
    unavailable(report);
    assert.equal(report.efficiency.tasks.accepted, 1);
    assert.equal(report.efficiency.tasks.snapshotComplete, false);
  }
});

test('a valid authoritative pair preserves conditional comparison and raw public proof spelling', () => {
  const f = comparison(), result = compare(f);
  assert.equal(result.conditionsMatch, true);
  assert.equal(result.verifiedSavings, false);
  assert.deepEqual(result.comparison.inputTokens.conditionalObservedReductionPercent,
    { numerator: '2000', denominator: '100' });
  assert.equal(f.left.outcomes.evidence[0].evidence, 'verification:proof-left');
  assert.equal(f.options.leftOutcome.verificationRef, 'verification:proof-left');
});

test('direct comparison cannot use accepted true to override invalid report evidence', () => {
  const f = comparison([task('left'), task('right', { evidence: 'verification:wrong' })]);
  f.options.rightOutcome = external('right', { evidence: 'verification:wrong', verificationRef: 'verification:wrong' });
  noReduction(compare(f));
});

test('direct comparison binds report evidence to external task project reference and snapshot', () => {
  const changes = [
    f => { f.options.rightOutcome = { authority: 'shift-task-store', accepted: true, taskId: 'right' }; },
    f => { f.options.rightOutcome.projectId = 'different-project'; },
    f => { f.options.rightOutcome.verificationRef = 'verification:wrong'; },
    f => { f.options.rightOutcome.evidence = 'verification:wrong'; },
    f => { f.options.rightOutcome.snapshotId = 'different-snapshot'; },
    f => { f.right.outcomes.evidence = []; },
    f => { f.right.outcomes.evidence.push({ ...f.right.outcomes.evidence[0] }); },
    f => { f.right.outcomes.acceptedTasks = null; },
    f => { f.right.outcomes.reason = 'TASK_VERIFICATION_NOT_OBSERVED'; },
  ];
  for (const change of changes) { const f = comparison(); change(f); noReduction(compare(f)); }
});

test('pure reporting does not mutate caller records or authoritative task evidence', () => {
  const records = [event()], outcomes = authority();
  const before = JSON.stringify({ records, outcomes });
  summarizeUsage(view(records), { outcomes });
  assert.equal(JSON.stringify({ records, outcomes }), before);
});

function ledgerFixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-task-evidence-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'data'));
  const common = Object.fromEntries(COMPARISON_KEYS.map(key => [key, 'same']));
  common.provider = 'openai'; common.model = 'fixture-model';
  const profile = { root, privateRoot: path.join(root, '.nomera-shift'), projectId, usage: {
    schemaVersion: 1, allowedRoots: ['data'], sources: ['left', 'right'].map(taskId => ({
      id: taskId, adapter: 'openai-api', path: 'data/' + taskId + '.json', scopeId: 'fixture-account',
      context: { taskId, model: 'fixture-model', timestamp: at } })),
    comparisons: [{ id: 'pair', schemaVersion: 1, left: { ...common, taskId: 'left' }, right: { ...common, taskId: 'right' } }]
  } };
  for (const taskId of ['left', 'right']) {
    fs.writeFileSync(path.join(root, 'data', taskId + '.json'), JSON.stringify({ id: 'request-' + taskId,
      model: 'fixture-model', timestamp: at, usage: { input_tokens: taskId === 'left' ? 100 : 80, output_tokens: 20 } }));
    importUsage(profile, { sourceId: taskId });
  }
  return profile;
}
test('service comparison rejects mismatched or ambiguous actual supplied snapshots while valid pair stays usable', t => {
  const profile = ledgerFixture(t);
  assert.equal(usageComparison(profile, 'pair', { outcomes: authority([task('left'), task('right')]) }).conditionsMatch, true);
  for (const tasks of [
    [task('left'), task('right', { evidence: 'verification:wrong' })],
    [task('left'), task('right'), task('right')],
    [task('left'), task('right', { projectId: 'different-project' })],
    [task('left'), task('right', { acceptance: undefined })],
  ]) noReduction(usageComparison(profile, 'pair', { outcomes: authority(tasks) }));
});


for (const order of ['malformed-first', 'malformed-last']) {
  test('mixed project rows remain ambiguous in ' + order + ' order', () => {
    for (const projectId of [null, '', 42]) {
      const valid = task('left'), malformed = task('left', { projectId });
      const rows = order === 'malformed-first' ? [malformed, valid] : [valid, malformed];
      const report = summary(rows);
      unavailable(report);
      assert.equal(report.efficiency.tasks.missing, 1);
      assert.equal(report.efficiency.tasks.accepted, 0);
      assert.equal(deriveEfficiency([event()], { outcomes: authority(rows) }).tasks.missing, 1);
      noReduction(compare(comparison([...rows, task('right')])));
    }
  });
}

test('mixed project rows keep valid foreign and unrelated invalid controls scoped', () => {
  for (const order of ['foreign-first', 'foreign-last']) {
    const valid = task('left'), foreign = task('left', { projectId: 'other-project' });
    const rows = order === 'foreign-first' ? [foreign, valid] : [valid, foreign];
    rows.push(task('unrelated', { projectId: null }));
    const report = summary(rows);
    assert.equal(report.outcomes.acceptedTasks, 1);
    assert.equal(report.perAcceptedTask.inputTokens.denominator, '1');
    assert.equal(report.efficiency.tasks.accepted, 1);
    assert.equal(report.efficiency.tasks.missing, 0);
    assert.equal(compare(comparison([...rows, task('right')])).conditionsMatch, true);
  }
});
