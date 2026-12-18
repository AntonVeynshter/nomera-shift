import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { instrumentLoadAdmissionTelemetry, observeLoadAdmissionTelemetry, retainLoadAdmissionTelemetry,
  sumLoadAdmissionTelemetry } from './support/sqlite-load-scenario.mjs';

test('Load telemetry observes overwritten reports and distinct grants, not repeated snapshots', () => {
  const fixture = [
    'const CELL = { ROUTE: 0 };',
    "const routeName = value => ({ 1: 'G', 2: 'D', 3: 'G+D' })[value] ?? 'none';",
    'function exercise(messages, routes) {',
    '  let lastDiagnostic = null;',
    '  for (const message of messages) {',
    "        if (message?.type === 'diagnostic') lastDiagnostic = message;",
    '  }',
    '  for (const route of routes) {',
    '    const request = { view: new Int32Array(new SharedArrayBuffer(4)) };',
    '    Atomics.store(request.view, CELL.ROUTE, route);',
    '    request.callerGranted = true;',
    '  }',
    '  return lastDiagnostic;',
    '}',
  ].join('\n');
  const observed = instrumentLoadAdmissionTelemetry(fixture);
  const api = new Function(observed.source.replace('export function ', 'function ') +
    '\nreturn { exercise, snapshot: __readLoadGTelemetryV1 };')();
  assert.equal(api.snapshot().channelUnresponsiveReports, 0);
  assert.equal(api.snapshot().fallbackStarts, 0);
  const last = api.exercise([
    { type: 'diagnostic', phase: 'channel-unresponsive' },
    { type: 'diagnostic', phase: 'ticket-settlement' },
    { type: 'diagnostic', phase: 'fallback-started' },
    { type: 'diagnostic', phase: 'fallback-started' },
    { type: 'diagnostic', phase: 'fallback-started' },
    { type: 'ignored', phase: 'channel-unresponsive' },
    { type: 'diagnostic', phase: 'locally-settled' },
  ], [1, 2, 2, 3]);
  assert.equal(last.phase, 'locally-settled');
  const first = api.snapshot();
  assert.equal(first.channelUnresponsiveReports, 1, 'Later diagnostics must not erase the earlier report count.');
  assert.equal(first.fallbackStarts, 3, 'A started fallback can cancel before a D grant.');
  assert.deepEqual(first.grants, { G: 1, D: 2, 'G+D': 1, unknown: 0 });
  assert.deepEqual(api.snapshot(), first, 'Reading a snapshot cannot add observations.');
  const latest = retainLoadAdmissionTelemetry(first, api.snapshot(), process.pid);
  assert.deepEqual(sumLoadAdmissionTelemetry([latest]), {
    channelUnresponsiveReports: 1, fallbackStarts: 3, grants: { G: 1, D: 2, 'G+D': 1, unknown: 0 },
  });
  assert.throws(() => sumLoadAdmissionTelemetry([first, latest]), /repeated snapshots/);
  latest.grants.D = 999;
  assert.equal(api.snapshot().grants.D, 2, 'IPC snapshots cannot mutate the producer counter.');
  assert.throws(() => retainLoadAdmissionTelemetry(first, { ...first, channelUnresponsiveReports: 0 }, process.pid),
    /backwards/);
  assert.throws(() => retainLoadAdmissionTelemetry(first, { ...first, producer: process.pid + 1 }, process.pid),
    /producer changed/);
  assert.throws(() => retainLoadAdmissionTelemetry(first, undefined, process.pid), /Missing/);
  assert.throws(() => retainLoadAdmissionTelemetry(first, { ...first, fallbackStarts: 2 }, process.pid), /backwards/);
  const { fallbackStarts, ...missingFallback } = first;
  assert.throws(() => retainLoadAdmissionTelemetry(null, missingFallback, process.pid), /Invalid/);
});

test('Load telemetry refuses missing or ambiguous real-source observation boundaries', () => {
  const source = readFileSync(new URL('../src/sqlite-g/admission.mjs', import.meta.url), 'utf8');
  const observed = instrumentLoadAdmissionTelemetry(source);
  assert.match(observed.proof.sourceSha256, /^[0-9a-f]{64}$/);
  assert.notEqual(observed.proof.sourceSha256, observed.proof.instrumentedSha256);
  assert.throws(() => instrumentLoadAdmissionTelemetry(observed.source), /already installed/);
  assert.throws(() => instrumentLoadAdmissionTelemetry(source.replace("message?.type === 'diagnostic'", 'false')),
    /sole diagnostic/);
  assert.throws(() => instrumentLoadAdmissionTelemetry(source + '\n    request.callerGranted = true;'),
    /sole successful caller grant/);
});

test('Load telemetry refuses a missing or ambiguous fallback producer before installing an observer', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'shift-load-producer-'));
  const workerPath = path.join(root, 'worker.mjs');
  const admissionURL = pathToFileURL(path.join(root, 'admission.mjs')).href;
  try {
    writeFileSync(workerPath, '// The older producer has no fallback entry report.\n');
    assert.throws(() => observeLoadAdmissionTelemetry(admissionURL), /actual fallback-started producer/);
    writeFileSync(workerPath, "report(request, 'fallback-started');\nreport(request, 'fallback-started');\n");
    assert.throws(() => observeLoadAdmissionTelemetry(admissionURL), /actual fallback-started producer/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const clock of [false, true]) {
  test('Load telemetry installs with the real Store observer' + (clock ? ' and grant clock' : ''), t => {
    const helperURL = new URL('./support/sqlite-load-scenario.mjs', import.meta.url).href;
    const counterURL = new URL('./support/sqlite-cas-replan-counter.mjs', import.meta.url).href;
    const storeURL = new URL('../src/store.mjs', import.meta.url).href;
    const admissionURL = new URL('../src/sqlite-g/admission.mjs', import.meta.url).href;
    const code = [
      "import assert from 'node:assert/strict';",
      'const { observeLoadAdmissionClock, observeLoadAdmissionTelemetry } = await import(' + JSON.stringify(helperURL) + ');',
      'const { loadStoreWithCasReplanCounter } = await import(' + JSON.stringify(counterURL) + ');',
      'const clock = observeLoadAdmissionClock(' + JSON.stringify(admissionURL) + ', { enabled: ' + clock + ' });',
      'const telemetry = observeLoadAdmissionTelemetry(' + JSON.stringify(admissionURL) + ');',
      'try {',
      '  const counter = await loadStoreWithCasReplanCounter(' + JSON.stringify(storeURL) + ', { observeAdmission: true });',
      '  const clockProof = clock.finish();',
      '  const proof = await telemetry.finish();',
      "  assert.equal(typeof counter.storeModule.openStore, 'function');",
      '  assert.equal(counter.readReplans(), 0);',
      '  assert.deepEqual(telemetry.snapshot(), { version: 1, producer: process.pid, channelUnresponsiveReports: 0, fallbackStarts: 0,',
      "    grants: { G: 0, D: 0, 'G+D': 0, unknown: 0 } });",
      '  if (clockProof) assert.equal(clockProof.instrumentedSha256, proof.sourceSha256);',
      "  assert.match(proof.workerSha256, /^[0-9a-f]{64}$/);",
      '  console.log(JSON.stringify({ proof, clockProof, snapshot: telemetry.snapshot(), openedStores: 0 }));',
      '} finally { clock.cancel(); telemetry.cancel(); }',
    ].join('\n');
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.signal, null);
    const original = JSON.parse(result.stdout.trim());
    assert.equal(original.openedStores, 0);
    t.diagnostic(JSON.stringify({ childStatus: result.status, signal: result.signal, clock,
      sourceSha256: original.proof.sourceSha256, instrumentedSha256: original.proof.instrumentedSha256 }));
  });
}
