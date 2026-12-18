import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { importUsage } from '../src/usage-ledger.mjs';
import { usageComparison } from '../src/usage-service.mjs';
import { COMPARISON_KEYS } from '../src/usage-report.mjs';
import { createTaskEvidenceView } from '../src/usage-task-evidence.mjs';

const projectId = 'comparison-snapshot-fixture';
const timestamp = '2026-12-06T10:00:00.000Z';
const model = 'comparison-fixture-model';
const nativeRow = (id, input, output = 10) => ({ id, model,
  created_at: Date.parse(timestamp) / 1000,
  usage: { input_tokens: input, output_tokens: output, total_tokens: input + output,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 } } });

// Native-shaped authority assertions are fixtures, not an observed task store.
// Both verification references and the explicit author-acceptance policy must
// survive the production task-evidence helper; no accepted:true shortcut.
function acceptedTask(id) {
  return { id, projectId, state: 'completed', revision: 2,
    acceptance: { requiresAuthorAcceptance: true },
    lastVerified: { at: timestamp, verification: { ref: 'proof-' + id } },
    evidence: 'verification:proof-' + id,
    authorAcceptance: { decision: 'accepted', at: timestamp } };
}
function fixture(t, { input = [100, 100], output = [10, 10] } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-comparison-snapshot-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'data'));
  const common = Object.fromEntries(COMPARISON_KEYS.map(key => [key, 'd'.repeat(64)]));
  Object.assign(common, { provider: 'openai', model, modelVersion: 'fixture-revision-1',
    cacheCondition: 'fixture-uncached' });
  const tasks = ['left', 'right'];
  const profile = { root, privateRoot: path.join(root, '.nomera-shift'), projectId,
    usage: { schemaVersion: 1, allowedRoots: ['data'], maxEvents: 32,
      sources: tasks.map(taskId => ({ id: taskId, adapter: 'openai-api',
        path: 'data/' + taskId + '.jsonl', format: 'jsonl', scopeId: 'fixture-account',
        context: { taskId, sessionId: 'session-' + taskId, attemptId: 'attempt-' + taskId,
          machineId: 'fixture-machine', phase: 'development' } })),
      comparisons: [{ id: 'pair', schemaVersion: 1,
        left: { ...common, taskId: 'left' }, right: { ...common, taskId: 'right' } }] } };
  tasks.forEach((taskId, index) => {
    fs.writeFileSync(path.join(root, 'data', taskId + '.jsonl'),
      JSON.stringify(nativeRow('request-' + taskId + '-1', input[index], output[index])) + '\n');
    assert.equal(importUsage(profile, { sourceId: taskId }).inserted, 1);
  });
  const outcomes = { authority: 'shift-task-store', projectId, complete: true,
    snapshotId: 'fixture-task-snapshot', tasks: tasks.map(acceptedTask) };
  const evidence = createTaskEvidenceView(outcomes, { projectId });
  for (const taskId of tasks) {
    assert.equal(evidence.get(taskId).accepted, true);
    assert.equal(evidence.get(taskId).technical, true);
    assert.equal(evidence.get(taskId).reason, null);
  }
  return { root, profile, outcomes };
}
function append(f, taskId, input) {
  fs.appendFileSync(path.join(f.root, 'data', taskId + '.jsonl'),
    JSON.stringify(nativeRow('request-' + taskId + '-2', input)) + '\n');
  assert.equal(importUsage(f.profile, { sourceId: taskId }).inserted, 1);
}
const inputs = report => [report.comparison.inputTokens.baseline, report.comparison.inputTokens.candidate];
function observeAtFirstReadClose(mutate, read) {
  const original = DatabaseSync.prototype.close;
  let fired = false, duringImport = false, readCloses = 0;
  DatabaseSync.prototype.close = function (...args) {
    const result = original.apply(this, args);
    if (!duringImport) {
      readCloses++;
      if (!fired) {
        fired = true;
        duringImport = true;
        try { mutate(); } finally { duringImport = false; }
      }
    }
    return result;
  };
  try { const report = read(); return { report, fired, readCloses }; }
  finally { DatabaseSync.prototype.close = original; }
}
function unavailable(report) {
  assert.equal(report.conditionsMatch, false);
  assert.equal(report.comparable, false);
  assert.equal(report.verifiedSavings, false);
  assert.deepEqual(inputs(report), ['200', '100']);
  assert.ok(report.reasons.includes('REPORT_OUTCOME_UNVERIFIED'));
  for (const value of Object.values(report.comparison)) {
    assert.equal(value.delta, null);
    assert.equal(value.savingPercent, null);
    assert.equal(value.measuredReductionWithinCapturePercent, null);
    assert.equal(value.conditionalObservedReductionPercent, null);
  }
}

test('service comparison projects both variants from one materialized ledger state', t => {
  const f = fixture(t);
  const observed = observeAtFirstReadClose(() => {
    append(f, 'left', 100);
    append(f, 'right', 50);
  }, () => usageComparison(f.profile, 'pair', { outcomes: f.outcomes }));
  const later = usageComparison(f.profile, 'pair', { outcomes: f.outcomes });
  console.log('COMPARISON_SNAPSHOT_CONTROL ' + JSON.stringify({ through: 'usageComparison',
    readCloses: observed.readCloses, input: inputs(observed.report), later: inputs(later),
    conditionsMatch: observed.report.conditionsMatch, concurrencyClaim: false }));
  assert.equal(observed.fired, true);
  assert.equal(observed.report.conditionsMatch, true);
  assert.equal(observed.report.verifiedSavings, false);
  assert.deepEqual(inputs(later), ['200', '150']);
  assert.deepEqual(inputs(observed.report), ['100', '100']);
  assert.equal(observed.readCloses, 1);
});

test('static accepted pair retains conditional reduction without claiming captured savings', t => {
  const f = fixture(t, { input: [200, 100], output: [20, 10] });
  const report = usageComparison(f.profile, 'pair', { outcomes: f.outcomes });
  assert.equal(report.conditionsMatch, true);
  assert.equal(report.comparable, false);
  assert.equal(report.verifiedSavings, false);
  assert.deepEqual(report.reasons, ['CLOSED_CAPTURE_NOT_BOUND']);
  assert.deepEqual(inputs(report), ['200', '100']);
  assert.equal(report.comparison.inputTokens.delta, '-100');
  assert.deepEqual(report.comparison.inputTokens.conditionalObservedReductionPercent,
    { numerator: '10000', denominator: '200' });
  assert.deepEqual(report.comparison.outputTokens.conditionalObservedReductionPercent,
    { numerator: '1000', denominator: '20' });
  assert.equal(report.comparison.inputTokens.measuredReductionWithinCapturePercent, null);
  assert.equal(report.comparison.inputTokens.savingPercent, null);
  assert.equal(report.variants.baseline.coverage.complete, true);
  assert.equal(report.variants.shift.coverage.complete, true);
});

test('incomplete task snapshot keeps totals visible and comparison unavailable', t => {
  const f = fixture(t, { input: [200, 100] });
  const outcomes = { ...f.outcomes, complete: false };
  const evidence = createTaskEvidenceView(outcomes, { projectId });
  assert.equal(evidence.get('left').reason, 'TASK_SNAPSHOT_INCOMPLETE');
  assert.equal(evidence.get('left').accepted, null);
  unavailable(usageComparison(f.profile, 'pair', { outcomes }));
});

test('ambiguous accepted task rows keep totals visible and comparison unavailable', t => {
  const f = fixture(t, { input: [200, 100] });
  const outcomes = { ...f.outcomes, tasks: [...f.outcomes.tasks, { ...f.outcomes.tasks[1] }] };
  const evidence = createTaskEvidenceView(outcomes, { projectId });
  assert.equal(evidence.get('right').accepted, null);
  assert.equal(evidence.get('right').category, 'missing');
  unavailable(usageComparison(f.profile, 'pair', { outcomes }));
});
