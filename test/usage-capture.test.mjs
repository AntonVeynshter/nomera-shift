import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { usageObservationDigest, verifyUsageCapture } from '../src/usage-capture.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
function fixture(side = 'baseline') {
  const taskId = side === 'baseline' ? 'task-baseline' : 'task-shift';
  const totals = { inputTokens: { measured: '300', estimated: null, measuredRecords: 3, estimatedRecords: 0, unknownRecords: 0 },
    outputTokens: { measured: '30', estimated: null, measuredRecords: 3, estimatedRecords: 0, unknownRecords: 0 } };
  const observation = { projectId: 'capture-project', taskIds: [taskId], attemptIds: ['attempt-1', 'attempt-2'],
    recordIdsDigest: hash('record-1,record-2,record-3'), recordValuesDigest: hash('canonical-record-values'), totalsDigest: usageObservationDigest({ totals }),
    minTimestamp: '2026-12-06T10:00:00.000Z', maxTimestamp: '2026-12-06T10:02:00.000Z',
    records: 3, partialRecords: 0, unknownTimeRecords: 0, unassignedAttemptRecords: 0, aggregateRecords: 0,
    sourceSnapshots: [{ id: 'api', sha256: hash('api-bytes'), observedBytes: 1200 },
      { id: 'gateway', sha256: hash('gateway-bytes'), observedBytes: 4500 }] };
  observation.digest = usageObservationDigest(observation);
  const report = { projectId: 'capture-project', records: 3, filters: { taskId }, totals,
    coverage: { complete: true, conflicts: 0, excludedRecords: 0, unknownTimeRecords: 0 }, observation };
  const outcome = { authority: 'shift-task-store', accepted: true, taskId, snapshotId: 'task-snapshot-1',
    verificationRef: 'verification:d7e8eeed-451d-414a-9349-26ce69af49aa' };
  const receipt = { schemaVersion: 1, id: 'capture-1', projectId: 'capture-project', taskId, variant: side,
    reportObservationDigest: observation.digest, sourceSnapshots: structuredClone(observation.sourceSnapshots), attemptIds: [...observation.attemptIds],
    openedAt: '2026-12-06T09:59:00Z', closedAt: '2026-12-06T10:03:00Z',
    observer: { name: 'Shift local observer', version: '1.0', scope: 'declared task attempts' },
    outcome: { taskId, snapshotId: outcome.snapshotId, verificationRef: outcome.verificationRef },
    scopeDeclaration: 'all-recorded-attempts-in-closed-scope', scopeEvidenceRef: 'evidence:scope-1' };
  const verify = () => verifyUsageCapture(report, receipt, { side, outcome });
  const rehash = () => { observation.digest = usageObservationDigest(observation); };
  return { report, receipt, observation, outcome, side, verify, rehash };
}
function refused(result, reason) {
  assert.equal(result.valid, false);
  assert.ok(result.reasonCodes.includes(reason), 'Expected ' + reason + ' in ' + result.reasonCodes.join(','));
  assert.deepEqual(result.reasonCodes, [...result.reasonCodes].sort());
}

test('closed captures bind sources, attempts, exact scope and accepted task proof without claiming external completeness', () => {
  for (const side of ['baseline', 'shift']) {
    const f = fixture(side), result = f.verify();
    assert.equal(result.valid, true); assert.deepEqual(result.reasonCodes, []);
    assert.equal(result.basis, 'internally-consistent-bound-capture');
    assert.ok(result.assumptions.includes('EXTERNAL_COMPLETENESS_DECLARED_NOT_PROVEN'));
    assert.ok(result.assumptions.includes('WORKLOAD_EQUALITY_DECLARED_NOT_PROVEN'));
    assert.ok(result.assumptions.includes('OBSERVER_AND_EVIDENCE_NOT_INDEPENDENTLY_AUTHENTICATED'));
  }
});

test('digest is independent of object key order and excludes only the top-level digest', () => {
  const f = fixture();
  const reversed = Object.fromEntries(Object.entries(f.observation).reverse());
  reversed.sourceSnapshots = reversed.sourceSnapshots.map(source => Object.fromEntries(Object.entries(source).reverse()));
  assert.equal(usageObservationDigest(reversed), f.observation.digest);
  reversed.digest = 'x'; assert.equal(usageObservationDigest(reversed), f.observation.digest);
  const nested = { ...f.observation, nested: { digest: 'first' } };
  const first = usageObservationDigest(nested); nested.nested.digest = 'second';
  assert.notEqual(usageObservationDigest(nested), first);
});

test('changed source content, append length and record identities invalidate a previous binding', () => {
  for (const mutate of [
    f => { f.observation.sourceSnapshots[0].sha256 = hash('changed-content'); },
    f => { f.observation.sourceSnapshots[0].observedBytes += 1; },
    f => { f.observation.recordIdsDigest = hash('changed-record-ids'); },
  ]) {
    const f = fixture(); mutate(f); f.rehash(); refused(f.verify(), 'OBSERVATION_BINDING_MISMATCH');
  }
  const f = fixture(); f.observation.sourceSnapshots[0].sha256 = hash('changed-content');
  f.receipt.sourceSnapshots[0].sha256 = f.observation.sourceSnapshots[0].sha256;
  refused(f.verify(), 'OBSERVATION_DIGEST_INVALID');
});

test('every attempt must be bound exactly and sorted without duplicate identities', () => {
  const added = fixture(); added.observation.attemptIds.push('attempt-3'); added.rehash();
  refused(added.verify(), 'ATTEMPT_IDS_MISMATCH');
  const missing = fixture(); missing.receipt.attemptIds.pop(); refused(missing.verify(), 'ATTEMPT_IDS_MISMATCH');
  for (const ids of [[], ['attempt-1', 'attempt-1'], ['attempt-2', 'attempt-1'], ['attempt-1', null]]) {
    const f = fixture(); f.receipt.attemptIds = ids; refused(f.verify(), 'ATTEMPT_IDS_INVALID');
  }
});

test('source snapshots reject duplicate IDs, conflicting hashes, missing hashes and invalid lengths', () => {
  const values = [
    [{ id: 'api', sha256: hash('a'), observedBytes: 1 }, { id: 'api', sha256: hash('b'), observedBytes: 2 }],
    [{ id: 'gateway', sha256: hash('a'), observedBytes: 1 }, { id: 'api', sha256: hash('b'), observedBytes: 2 }],
    [{ id: 'api', sha256: null, observedBytes: 1 }],
    [{ id: 'api', sha256: hash('a'), observedBytes: -1 }],
    [{ id: 'api', sha256: hash('a'), observedBytes: '1' }], [],
  ];
  for (const value of values) { const f = fixture(); f.receipt.sourceSnapshots = value; refused(f.verify(), 'SOURCE_SNAPSHOTS_INVALID'); }
});

test('explicit timezone windows include every recorded timestamp and reject calendar rollovers', () => {
  const valid = fixture(); valid.receipt.openedAt = '2026-12-06T10:59:00+01:00'; valid.receipt.closedAt = '2026-12-06T11:03:00+01:00';
  assert.equal(valid.verify().valid, true);
  for (const value of ['2026-12-06T09:59:00', '2026-02-30T09:59:00Z', '2026-12-06T24:00:00Z',
    '2026-12-06T09:59:60Z', '2026-12-06T09:59:00.000001Z', '2026-12-06T09:59:00+24:00']) {
    const f = fixture(); f.receipt.openedAt = value; refused(f.verify(), 'TIME_RANGE_INVALID');
  }
  const late = fixture(); late.receipt.openedAt = '2026-12-06T10:00:00.001Z'; refused(late.verify(), 'RECORD_TIME_OUTSIDE_CAPTURE');
  const early = fixture(); early.receipt.closedAt = '2026-12-06T10:01:59.999Z'; refused(early.verify(), 'RECORD_TIME_OUTSIDE_CAPTURE');
  const reversed = fixture(); reversed.receipt.closedAt = '2026-12-06T09:58:00Z'; refused(reversed.verify(), 'TIME_RANGE_INVALID');
  const observation = fixture(); observation.observation.minTimestamp = '2026-12-06T10:03:00Z'; observation.rehash();
  refused(observation.verify(), 'TIME_RANGE_INVALID');
});

test('partial, unknown-clock and unassigned-attempt records cannot form a closed capture', () => {
  for (const [field, reason] of [['partialRecords', 'PARTIAL_RECORDS_PRESENT'], ['unknownTimeRecords', 'UNKNOWN_TIME_RECORDS_PRESENT'],
    ['unassignedAttemptRecords', 'UNASSIGNED_ATTEMPT_RECORDS_PRESENT']]) {
    const f = fixture(); f.observation[field] = 1; f.rehash(); f.receipt.reportObservationDigest = f.observation.digest;
    refused(f.verify(), reason);
  }
  const empty = fixture(); empty.observation.records = 0; empty.report.records = 0; empty.rehash(); refused(empty.verify(), 'EMPTY_OR_INVALID_CAPTURE');
  const mismatch = fixture(); mismatch.report.records++; refused(mismatch.verify(), 'REPORT_COUNT_MISMATCH');
});

test('conflicts, excluded records and incomplete import coverage remain disqualifying', () => {
  const incomplete = fixture(); incomplete.report.coverage.complete = false; refused(incomplete.verify(), 'COVERAGE_INCOMPLETE');
  for (const field of ['conflicts', 'excludedRecords']) {
    const f = fixture(); f.report.coverage[field] = 1; refused(f.verify(), 'CONFLICTING_OR_EXCLUDED_RECORDS');
  }
});

test('variant, project, task and unfiltered full-task scope must match independently', () => {
  const f = fixture(); refused(verifyUsageCapture(f.report, f.receipt, { outcome: f.outcome }), 'SIDE_REQUIRED');
  refused(verifyUsageCapture(f.report, f.receipt, { side: 'shift', outcome: f.outcome }), 'VARIANT_MISMATCH');
  const project = fixture(); project.report.projectId = 'other-project'; refused(project.verify(), 'PROJECT_MISMATCH');
  const task = fixture(); task.receipt.taskId = 'other-task'; refused(task.verify(), 'TASK_SCOPE_MISMATCH');
  const timeFilter = fixture(); timeFilter.report.filters.from = '2026-12-06T09:59:00Z'; refused(timeFilter.verify(), 'TASK_SCOPE_MISMATCH');
  const agentFilter = fixture(); agentFilter.report.filters.agentId = 'one-agent'; refused(agentFilter.verify(), 'TASK_SCOPE_MISMATCH');
  const multi = fixture(); multi.observation.taskIds.push('task-extra'); multi.rehash(); refused(multi.verify(), 'TASK_SCOPE_MISMATCH');
});

test('accepted authoritative outcome must match exact task snapshot and verification reference', () => {
  for (const patch of [{ accepted: false }, { accepted: 'true' }, { authority: 'self-reported' }, { verificationRef: undefined, evidence: null }]) {
    const f = fixture(); Object.assign(f.outcome, patch); refused(f.verify(), 'AUTHORITATIVE_ACCEPTED_OUTCOME_REQUIRED');
  }
  for (const patch of [{ taskId: 'other-task' }, { snapshotId: 'snapshot-later' }, { verificationRef: 'verification:other' }]) {
    const f = fixture(); Object.assign(f.outcome, patch); refused(f.verify(), 'OUTCOME_BINDING_MISMATCH');
  }
  const alias = fixture(); alias.outcome.evidence = alias.outcome.verificationRef; delete alias.outcome.verificationRef;
  assert.equal(alias.verify().valid, true);
  const explicit = fixture(); explicit.outcome.evidence = explicit.outcome.verificationRef; explicit.outcome.verificationRef = null;
  refused(explicit.verify(), 'AUTHORITATIVE_ACCEPTED_OUTCOME_REQUIRED');
});

test('observer, scope declaration and evidence reference remain explicit required declarations', () => {
  const observer = fixture(); delete observer.receipt.observer.version; refused(observer.verify(), 'OBSERVER_PROVENANCE_INVALID');
  const scope = fixture(); scope.receipt.scopeDeclaration = 'all-possible-model-calls'; refused(scope.verify(), 'SCOPE_DECLARATION_REQUIRED');
  const evidence = fixture(); delete evidence.receipt.scopeEvidenceRef; refused(evidence.verify(), 'SCOPE_EVIDENCE_REQUIRED');
  const unknown = fixture(); unknown.receipt.rawPrompt = 'SYNTHETIC_SECRET_MARKER'; refused(unknown.verify(), 'RECEIPT_SCHEMA_INVALID');
  assert.equal(JSON.stringify(unknown.verify()).includes('SYNTHETIC_SECRET_MARKER'), false);
});

test('missing, oversized, cyclic and accessor-bearing metadata fail without executing input code', () => {
  refused(verifyUsageCapture(null, null), 'REPORT_REQUIRED');
  const f = fixture(); refused(verifyUsageCapture(f.report, null), 'RECEIPT_REQUIRED');
  const missing = fixture(); delete missing.report.observation; refused(missing.verify(), 'OBSERVATION_REQUIRED');
  const oversized = fixture(); oversized.receipt.scopeEvidenceRef = 'x'.repeat(1024 * 1024 + 1); refused(oversized.verify(), 'CAPTURE_DATA_BOUNDS_INVALID');
  const cyclic = fixture(); cyclic.receipt.observer.cycle = cyclic.receipt; refused(cyclic.verify(), 'CAPTURE_DATA_BOUNDS_INVALID');
  let accessed = 0; const getter = fixture();
  Object.defineProperty(getter.receipt.observer, 'name', { enumerable: true, get() { accessed++; return 'not-allowed'; } });
  refused(getter.verify(), 'CAPTURE_DATA_BOUNDS_INVALID'); assert.equal(accessed, 0);
});


test('closed capture rejects changed report totals even when source snapshots and record IDs remain unchanged', () => {
  const changed = fixture(); changed.report.totals.inputTokens.measured = '1';
  refused(changed.verify(), 'TOTALS_BINDING_MISMATCH');
  const relabeled = fixture(); relabeled.report.totals.inputTokens.estimated = '300'; relabeled.report.totals.inputTokens.measured = null;
  refused(relabeled.verify(), 'TOTALS_BINDING_MISMATCH');
  const missing = fixture(); delete missing.observation.totalsDigest; refused(missing.verify(), 'TOTALS_DIGEST_INVALID');
  const rehashed = fixture(); rehashed.report.totals.inputTokens.measured = '999';
  rehashed.observation.totalsDigest = usageObservationDigest({ totals: rehashed.report.totals });
  refused(rehashed.verify(), 'OBSERVATION_DIGEST_INVALID');
  const records = fixture(); records.observation.recordValuesDigest = hash('changed-numeric-record-values'); records.rehash();
  refused(records.verify(), 'OBSERVATION_BINDING_MISMATCH');
  const absentValues = fixture(); delete absentValues.observation.recordValuesDigest; refused(absentValues.verify(), 'RECORD_VALUES_DIGEST_INVALID');
});


test('v1 refuses final turn or session aggregates whose timestamp does not bound all underlying usage', () => {
  const f = fixture(); f.observation.aggregateRecords = 1; f.report.coverage.aggregateRecords = 1;
  f.rehash(); f.receipt.reportObservationDigest = f.observation.digest;
  refused(f.verify(), 'AGGREGATE_RECORDS_UNSUPPORTED');
  const missing = fixture(); delete missing.observation.aggregateRecords;
  refused(missing.verify(), 'AGGREGATE_RECORDS_UNSUPPORTED');
  const inconsistent = fixture(); inconsistent.report.coverage.aggregateRecords = 1;
  refused(inconsistent.verify(), 'REPORT_COUNT_MISMATCH');
});
