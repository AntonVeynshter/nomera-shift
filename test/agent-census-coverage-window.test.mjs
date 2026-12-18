import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAgentCensus } from '../src/agent-census.mjs';

const AS_OF = '2026-12-11T18:00:00.000Z';
const at = (minutes, millis = 0) => new Date(Date.parse(AS_OF) - minutes * 60_000 + millis).toISOString();
const observation = (source, extra = {}) => ({
  machineId: 'build', source, from: at(60), to: AS_OF, status: 'complete',
  evidenceRef: 'coverage:' + source, ...extra,
});
function reportFor(git) {
  return buildAgentCensus({
    schema: 'shift.agent-evidence.v1', projectId: 'coverage-window-test', machines: ['build'],
    coverage: [...git, observation('files'), observation('desktop-commander')],
  }, { asOf: AS_OF, timezone: 'Europe/Berlin' });
}
const gitSource = report => report.coverage.sources.find(row => row.source === 'git');

test('separate historical and future gaps affect only the inclusive reporting hour', () => {
  for (const [label, from, to, expected] of [
    ['one millisecond before', at(120), at(60, -1), 'complete'],
    ['exact lower endpoint', at(120), at(60), 'partial'],
    ['one millisecond after', at(0, 1), at(-60), 'complete'],
    ['exact upper endpoint', AS_OF, at(-60), 'partial'],
  ]) for (const status of ['partial', 'unavailable']) {
    const old = observation('git', { from, to, status, reason: label, evidenceRef: 'historical:' + label });
    const report = reportFor([observation('git'), old]);
    const source = gitSource(report);
    assert.equal(source.status, expected, label + ': ' + status);
    assert.equal(report.coverage.complete, expected === 'complete', label + ': ' + status);
    assert.deepEqual(source.gaps, []);
    assert.deepEqual(source.coveredIntervals, [{ from: at(60), to: AS_OF, bounds: 'inclusive' }]);
    assert.equal(source.observations.length, 2);
    assert.deepEqual(source.observations[1], {
      from, to, status, reason: label, evidenceRef: old.evidenceRef, counts: null, retention: null,
      countsScope: 'producer-reported source records; observations may overlap, not agent counts',
    });
    assert.ok(source.reasons.includes(label));
    assert.ok(source.evidenceRefs.includes(old.evidenceRef));
  }
});

test('unknown and malformed observation intervals remain uncertain beside complete coverage', () => {
  for (const extra of [
    { from: null }, { to: null }, { from: 'unknown' }, { to: '2026-12-11T18:00:00' },
    { from: at(30), to: at(60) },
  ]) {
    const report = reportFor([observation('git'), observation('git', { ...extra, evidenceRef: 'uncertain:git' })]);
    const source = gitSource(report);
    assert.equal(report.coverage.complete, false);
    assert.equal(source.status, 'partial');
    assert.equal(source.observations[1].reason, 'COVERAGE_INTERVAL_INVALID');
    assert.equal(source.observations[1].from, null);
    assert.equal(source.observations[1].to, null);
    assert.ok(source.evidenceRefs.includes('uncertain:git'));
  }
});

test('absent current proof stays partial or unavailable even when historical evidence exists', () => {
  for (const [rows, expected] of [
    [[observation('git', { status: 'partial', reason: 'OUTPUT_TRUNCATED' })], 'partial'],
    [[observation('git', { status: 'unavailable', reason: 'OFFLINE' })], 'unavailable'],
    [[observation('git', { evidenceRef: null })], 'partial'],
    [[], 'unavailable'],
    [[observation('git', { from: at(120), to: at(60, -1) })], 'unavailable'],
    [[observation('git', { from: at(0, 1), to: at(-60) })], 'unavailable'],
    [[observation('git', { from: null })], 'unavailable'],
  ]) {
    const report = reportFor(rows), source = gitSource(report);
    assert.equal(report.coverage.complete, false);
    assert.equal(source.status, expected);
    assert.deepEqual(source.coveredIntervals, []);
    assert.equal(source.gaps.length, 1);
    assert.equal(source.gaps[0].from, at(60));
    assert.equal(source.gaps[0].to, AS_OF);
  }
});

function retainedObservation(gap, extra = {}) {
  return observation('git', {
    from: at(120), to: at(-60), retainedFrom: at(60), retainedTo: AS_OF,
    missingIntervals: [gap], ...extra,
  });
}

test('historical retention gaps do not downgrade a fully retained current interval', () => {
  for (const [label, from, to, expected] of [
    ['one millisecond before', at(120), at(60, -1), 'complete'],
    ['exact lower endpoint', at(120), at(60), 'partial'],
    ['one millisecond after', at(0, 1), at(-60), 'complete'],
    ['exact upper endpoint', AS_OF, at(-60), 'partial'],
  ]) {
    const gap = { from, to, reason: label };
    const report = reportFor([retainedObservation(gap)]), source = gitSource(report);
    assert.equal(source.status, expected, label);
    assert.equal(report.coverage.complete, expected === 'complete', label);
    assert.equal(source.observations[0].status, 'partial');
    assert.equal(source.observations[0].reason, 'RETENTION_GAPS_REPORTED');
    assert.deepEqual(source.observations[0].retention.missingIntervals, [{ ...gap, bounds: 'inclusive' }]);
    assert.equal(source.observations[0].retention.completeHistoryProven, false);
    assert.ok(source.reasons.includes('RETENTION_GAPS_REPORTED'));
    assert.ok(source.evidenceRefs.includes('coverage:git'));
  }
});

test('ignoring old retention gaps cannot invent a retained span or remove other uncertainty', () => {
  const gap = { from: at(120), to: at(60, -1), reason: 'HISTORY_EXPIRED' };
  for (const extra of [
    { retainedFrom: at(30) }, { retainedTo: at(30) },
    { retainedFrom: null, retainedTo: null }, { retainedFrom: 'unknown' },
    { counts: { omittedEvents: 1 } }, { counts: { unknownTime: 1 } },
    { evidenceRef: null }, { status: 'partial', reason: 'OUTPUT_TRUNCATED' },
  ]) {
    const report = reportFor([retainedObservation(gap, extra)]), source = gitSource(report);
    assert.equal(report.coverage.complete, false);
    assert.equal(source.status, 'partial');
    assert.deepEqual(source.coveredIntervals, []);
    assert.deepEqual(source.observations[0].retention.missingIntervals, [{ ...gap, bounds: 'inclusive' }]);
  }
  const report = reportFor([retainedObservation(gap, { status: 'unavailable', reason: 'OFFLINE' })]);
  assert.equal(gitSource(report).status, 'unavailable');
  assert.equal(report.coverage.complete, false);
});
