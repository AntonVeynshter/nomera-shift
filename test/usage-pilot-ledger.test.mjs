import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { importUsage, readUsage } from '../src/usage-ledger.mjs';
import { usageSummary } from '../src/usage-service.mjs';
import { PILOT_SDK_FRAME_MEASUREMENT, summarizePilotWindow } from '../src/usage-pilot-receipts.mjs';

const marker = 'PRIVATE_FIXTURE_CONTENT_MUST_NOT_BE_STORED';
const hash = text => createHash('sha256').update(text).digest('hex');
const pins = { version: '0.1.0-pilot.6', source: { revision: 'a'.repeat(40), tree: 'b'.repeat(40) } };
function sdk() {
  return { schemaVersion: 1, status: 'passed', cleanClose: true, era: 'modern', ...structuredClone(pins),
    atUtc: '2026-12-06T10:00:00.000Z', inputSha256: 'c'.repeat(64), calls: 2, cliCount: 2,
    connections: 1, cataloguePages: 1, toolNames: ['shift_source_read'],
    frameMeasurement: PILOT_SDK_FRAME_MEASUREMENT, roleList: { content: marker },
    measurements: {
      toolResults: [
        { session: 'fixture', name: 'shift_source_read', neutral: 50, result: 100, frame: 140 },
        { session: 'fixture', name: 'shift_source_read', neutral: 60, result: 110, frame: 150 },
      ],
      cliResults: [
        { label: 'first', bytes: '9007199254740993', exitCode: 0 },
        { label: 'second', bytes: 7, exitCode: 1 },
      ],
      maximumNeutralResultBytes: 60, maximumActualSdkResultBytes: 110,
      maximumCliBytes: '9007199254740993', maximumActualCatalogueBytes: 120,
      maximumDecodedIncomingFrameBytes: 150, maximumDecodedOutgoingFrameBytes: 80,
    },
  };
}
function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-pilot-ledger-')));
  fs.mkdirSync(path.join(root, 'sources'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }));
  const profile = { projectId: 'pilot-ledger-fixture', root, privateRoot: path.join(root, '.nomera-shift'),
    usage: { schemaVersion: 1, allowedRoots: ['sources'], sources: [] } };
  function add(id, record, { mode = 'session' } = {}) {
    const text = JSON.stringify(record), file = path.join(root, 'sources', id + '.json');
    fs.writeFileSync(file, text, { flag: 'wx' });
    profile.usage.sources.push({ id, adapter: 'shift-pilot-receipt', path: file, scopeId: 'fixture-observation',
      format: 'json', mode, context: { machineId: 'fixture-host', role: 'Lighting artist', phase: 'testing' } });
    return { id, sha256: hash(text), bytes: String(Buffer.byteLength(text)) };
  }
  return { root, profile, add };
}
function invocations() {
  return [
    { marker: 'initial-refused', startedAt: '2026-12-06T10:01:00.000Z', endedAt: '2026-12-06T10:01:00.112Z',
      durationMs: 111, status: 1, signal: null, error: marker, stdoutBytes: 0, stderrBytes: 226, result: null },
    { marker: 'corrected', startedAt: '2026-12-06T10:02:00.000Z', endedAt: '2026-12-06T10:02:01.000Z',
      durationMs: 998, status: 0, signal: null, error: null, stdoutBytes: 42, stderrBytes: 0,
      result: { status: 'passed', payloadStarts: 1, runId: 'native-fixture-run' } },
  ];
}

test('pilot parser -> SQLite -> report preserves exact values, typed provenance and unknown attribution', t => {
  const f = fixture(t), sdkSource = f.add('sdk', sdk());
  const wrapper = f.add('wrapper', {
    schemaVersion: 1, status: 'passed', phase: 'packaged', ...structuredClone(pins),
    atUtc: '2026-12-06T10:00:01.000Z', inputSha256: 'd'.repeat(64),
    observation: { session: { path: marker, sha256: sdkSource.sha256, bytes: Number(sdkSource.bytes) } },
    fixtureConstruction: { authorities: 1, taskCreates: 3, taskClaims: 1, roleJoins: 0,
      renewals: 0, reassignments: 0, taskStarts: 0 },
  });
  const calls = invocations().map((record, index) => f.add('invocation-' + index, record));
  assert.equal(readUsage(f.profile).initialized, false);
  assert.equal(fs.existsSync(f.profile.privateRoot), false);
  for (const source of [sdkSource, wrapper, ...calls]) importUsage(f.profile, { sourceId: source.id });
  const view = readUsage(f.profile);
  assert.equal(view.records.length, 5);
  assert.equal(view.conflicts, 0);
  assert.equal(view.coverage.complete, false);
  assert.ok(view.coverage.reasons.includes('TOKEN_COVERAGE_INCOMPLETE'));
  assert.ok(view.coverage.reasons.includes('MODEL_UNAVAILABLE'));
  assert.ok(view.sources.every(item => item.coverage.complete === true));
  assert.equal(JSON.stringify(view).includes(marker), false);
  for (const event of view.records) {
    const source = [sdkSource, wrapper, ...calls].find(item => item.sha256 === event.source.receipt.sha256);
    assert.ok(source);
    assert.equal(event.source.receipt.bytes, source.bytes);
    assert.equal(event.role, 'Lighting artist');
    assert.equal(event.agentId, null);
    assert.equal(event.sessionId, null);
    assert.equal(event.taskId, null);
    assert.equal(event.runId, null);
    assert.equal(event.attemptId, null);
    assert.equal(event.metrics.modelCalls.value, null);
    assert.equal(event.metrics.inputTokens.value, null);
  }
  const setup = view.records.find(event => event.source.receipt.component === 'fixture-setup');
  assert.equal(setup.rawUsage.taskCreates, '3');
  assert.equal(setup.rawUsage.taskClaims, '1');
  assert.equal(setup.source.receipt.siblingSdkSha256, sdkSource.sha256);
  const failed = view.records.find(event => event.rawUsage.qualifierExitCode === '1');
  assert.equal(failed.rawUsage.qualifierDurationMs, '111');
  assert.equal(failed.rawUsage.qualifierStdoutBytes, '0');
  assert.equal(failed.metrics.durationMs.value, null);
  const summary = usageSummary(f.profile);
  assert.equal(summary.records, 5);
  assert.equal(summary.totals.serviceRequests.measured, '2');
  assert.equal(summary.totals.mcpSdkResultBytes.measured, '210');
  assert.equal(summary.totals.cliCalls.measured, '2');
  assert.equal(summary.totals.cliOutputBytes.measured, '9007199254741000');
  assert.equal(summary.totals.modelCalls.measured, null);
  assert.equal(summary.totals.workloadStarts.measured, null);
  const window = summarizePilotWindow(view.records, { requiredReceiptSha256s: [sdkSource, wrapper, ...calls].map(item => item.sha256) });
  assert.equal(window.valid, true);
  assert.deepEqual(window.failedReceiptSha256s, [calls[0].sha256]);
});

test('second import and copied SDK source do not add another observation', t => {
  const f = fixture(t), source = f.add('sdk', sdk());
  const first = importUsage(f.profile, { sourceId: source.id });
  assert.equal(first.inserted, 2);
  const before = readUsage(f.profile).records.map(event => event.id).sort();
  assert.equal(importUsage(f.profile, { sourceId: source.id }).status, 'unchanged');
  const copy = f.add('copy', sdk());
  const again = importUsage(f.profile, { sourceId: copy.id });
  assert.equal(again.duplicates, 2);
  const view = readUsage(f.profile);
  assert.deepEqual(view.records.map(event => event.id).sort(), before);
  assert.equal(view.conflicts, 0);
  assert.equal(usageSummary(f.profile).totals.serviceRequests.measured, '2');
});

test('aggregate and per-call imports share family overlap guards instead of being summed', t => {
  const f = fixture(t), aggregate = f.add('aggregate', sdk());
  importUsage(f.profile, { sourceId: aggregate.id });
  assert.equal(usageSummary(f.profile).totals.serviceRequests.measured, '2');
  const perCall = f.add('per-call', sdk(), { mode: 'request' });
  importUsage(f.profile, { sourceId: perCall.id });
  const report = usageSummary(f.profile);
  assert.equal(report.coverage.complete, false);
  assert.equal(report.totals.serviceRequests.measured, null);
  assert.equal(report.totals.mcpSdkResultBytes.measured, null);
  assert.equal(report.totals.cliCalls.measured, null);
  assert.equal(report.totals.cliOutputBytes.measured, null);
});

test('conflicting same observation excludes only the conflicting component', t => {
  const f = fixture(t), source = f.add('sdk', sdk());
  importUsage(f.profile, { sourceId: source.id });
  const changed = sdk();
  changed.measurements.toolResults[1].result = 111;
  changed.measurements.maximumActualSdkResultBytes = 111;
  const second = f.add('changed', changed);
  importUsage(f.profile, { sourceId: second.id });
  assert.ok(readUsage(f.profile).conflicts >= 1);
  const report = usageSummary(f.profile);
  assert.equal(report.totals.serviceRequests.measured, null);
  assert.equal(report.totals.mcpSdkResultBytes.measured, null);
  assert.equal(report.totals.cliCalls.measured, '2');
  assert.equal(report.totals.cliOutputBytes.measured, '9007199254741000');
});
