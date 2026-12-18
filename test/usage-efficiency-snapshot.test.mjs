import test from 'node:test';
import assert from 'node:assert/strict';
import { deriveEfficiency } from '../src/usage-efficiency.mjs';
import { createTaskEvidenceView, indexTaskEvidence } from '../src/usage-task-evidence.mjs';

const at = '2026-12-12T00:00:10.000Z';
const freeze = value => {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
};
function fixture(snapshotId, complete = true) {
  const outcomes = {
    authority: 'shift-task-store', projectId: 'p', complete,
    ...(snapshotId === undefined ? {} : { snapshotId }),
    tasks: [{
      id: 't', projectId: 'p', state: 'completed',
      acceptance: { requiresAuthorAcceptance: false },
      evidence: 'verification:v1',
      lastVerified: { at, by: { sessionUuid: 'new' }, verification: { ref: 'v1' } },
      lastConfirmed: { action: 'technical_acceptance', runId: 'run1',
        evidence: 'verification:v1', factualAt: at },
      run: { runId: 'run1', projectId: 'p', taskId: 't', state: 'completed',
        inspection: { runId: 'run1', state: 'completed', recordedAt: at, receiptRef: 'receipt:run1' } },
    }],
  };
  const records = [
    { id: 'u1', projectId: 'p', taskId: 't', attemptId: 'before',
      sessionId: 'old', agentId: 'old-agent', phase: 'development',
      metrics: { inputTokens: { value: '2', quality: 'measured' } } },
    { id: 'u2', projectId: 'p', taskId: 't', attemptId: 'after', runId: 'run1',
      sessionId: 'new', agentId: 'new-agent', phase: 'context-recovery',
      metrics: { inputTokens: { value: '3', quality: 'measured' } } },
  ];
  const recoveryReceipts = [{
    schemaVersion: 1, projectId: 'p', taskId: 't',
    predecessorSessionId: 'old', successorSessionId: 'new',
    successorStartedAt: '2026-12-12T00:00:00.000Z',
    firstVerifiedActionAt: at, verificationRef: 'verification:v1',
    observationSources: { successorStartedAt: 'observer:new-start',
      firstVerifiedActionAt: 'task-store:t:v1' },
  }];
  return freeze({ records, outcomes, recoveryReceipts });
}
const derive = f => deriveEfficiency(f.records, {
  outcomes: f.outcomes, recoveryReceipts: f.recoveryReceipts,
});
const badIds = [
  ['false', false], ['true', true], ['zero', 0], ['number', 1],
  ['object', { private: 'INVALID_ID_PAYLOAD' }], ['array', ['INVALID_ID_PAYLOAD']],
  ['empty', ''], ['control', 'snapshot\n'], ['overlong', 'x'.repeat(257)],
];
for (const [name, snapshotId] of badIds) for (const complete of [true, false]) {
  test('invalid snapshot ID ' + name + ' cannot authenticate efficiency, complete=' + complete, () => {
    const f = fixture(snapshotId, complete), before = JSON.stringify(f);
    const checked = createTaskEvidenceView(f.outcomes).get('t');
    assert.equal(checked.accepted, null);
    if (complete) assert.equal(checked.reason, 'TASK_SNAPSHOT_ID_INVALID');
    const result = derive(f);
    assert.equal(result.tasks.accepted, 0);
    assert.equal(result.tasks.missing, 1);
    assert.equal(result.tasks.reason, 'TASK_SNAPSHOT_ID_INVALID');
    assert.equal(result.tasks.items[0].reason, 'TASK_SNAPSHOT_ID_INVALID');
    assert.ok(result.attempts.items.every(item => item.taskOutcome === 'missing'));
    assert.deepEqual({ completed: result.runs.completed, verified: result.runs.verifiedCompleted,
      unknown: result.runs.unknown }, { completed: 0, verified: 0, unknown: 1 });
    assert.equal(result.recovery.measured, 0);
    assert.equal(result.recovery.unknown, 1);
    assert.equal(result.recovery.totalLatencyMs, null);
    assert.equal(result.recovery.items[0].successorToVerifiedActionMs.quality, 'unknown');
    assert.equal(result.phases.find(p => p.phase === 'development').metrics.inputTokens.measured, '2');
    assert.equal(result.phases.find(p => p.phase === 'context-recovery').metrics.inputTokens.measured, '3');
    assert.equal(JSON.stringify(result).includes('INVALID_ID_PAYLOAD'), false);
    assert.equal(JSON.stringify(f), before);
  });
}
for (const [name, snapshotId] of [['omitted', undefined], ['null', null],
  ['valid', 'snapshot-fixture'], ['max-length', 'x'.repeat(256)]]) {
  test('valid or historical snapshot ID ' + name + ' retains outcome, run and recovery evidence', () => {
    const f = fixture(snapshotId), result = derive(f);
    assert.equal(createTaskEvidenceView(f.outcomes).get('t').accepted, true);
    assert.equal(result.tasks.accepted, 1);
    assert.equal(result.tasks.snapshotComplete, true);
    assert.equal(result.tasks.reason, undefined);
    assert.equal(result.runs.completed, 1);
    assert.equal(result.runs.verifiedCompleted, 1);
    assert.equal(result.recovery.measured, 1);
    assert.equal(result.recovery.totalLatencyMs, '10000');
  });
}
test('an incomplete valid snapshot keeps the deliberate known-subset efficiency classification', () => {
  const f = fixture('valid-partial', false), result = derive(f);
  assert.equal(createTaskEvidenceView(f.outcomes).get('t').accepted, null);
  assert.equal(result.tasks.accepted, 1);
  assert.equal(result.tasks.snapshotComplete, false);
  assert.equal(result.tasks.reason, undefined);
  assert.equal(result.runs.verifiedCompleted, 1);
  assert.equal(result.recovery.measured, 1);
});
test('the shared index refuses a malformed present ID before exposing task bodies', () => {
  assert.equal(indexTaskEvidence(fixture(false).outcomes).size, 0);
  assert.equal(indexTaskEvidence(fixture('valid').outcomes).size, 1);
});
