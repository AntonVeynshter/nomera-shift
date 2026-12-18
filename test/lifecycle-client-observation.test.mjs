import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const client = fileURLToPath(new URL('./lifecycle-client.mjs', import.meta.url));

function rejectedClient(state, mode, message) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-client-observation-'));
  try {
    const observation = {
      runId: 'diagnostic-run', attemptId: 'diagnostic-attempt', state,
      reason: state === 'unknown' ? 'SUPERVISOR_IDENTITY_UNVERIFIED' : 'PAYLOAD_FAILED',
      instance: { processId: 101, startFingerprint: 'supervisor-fingerprint' },
      supervisorIdentity: { processId: 101, startFingerprint: 'supervisor-fingerprint' },
      child: { processId: 102, identityObservation: 'unknown', identityReason: 'PROBE_UNAVAILABLE' },
      ...(state === 'unknown' ? { processObservation: {
        target: 'supervisor', status: 'unknown',
        reason: 'PROBE_TIMEOUT_OR_INTERRUPTED', identityMatches: null,
      } } : {}),
    };
    const initial = state === 'unknown' ? {
      ...observation, reason: 'INITIAL_OBSERVATION',
      processObservation: { target: 'supervisor', status: 'running', reason: null, identityMatches: false },
    } : observation;
    const moduleFile = path.join(root, 'lifecycle-fixture.mjs');
    fs.writeFileSync(moduleFile,
      'export async function startRun() { return ' + JSON.stringify(initial) + '; }\n' +
      'export async function inspectRun() { return ' + JSON.stringify(observation) + '; }\n');
    const inputFile = path.join(root, 'input.json');
    fs.writeFileSync(inputFile, JSON.stringify({ projectRoot: root }));
    // This injected fixture launches no supervisor or payload. The uncertain
    // case uses the client's real wait deadline, without changing its clock.
    const result = spawnSync(process.execPath, [client, moduleFile, inputFile, 'probe', mode], {
      encoding: 'utf8', windowsHide: true, timeout: 30000,
    });
    assert.equal(result.status, 3, result.stderr);
    assert.equal(result.signal, null);
    assert.equal(result.stdout, '', 'A failure must not publish a start acknowledgement');
    assert.deepEqual(JSON.parse(result.stderr), { code: 'TEST_CLIENT_FAILED', message });
    assert.equal(fs.existsSync(path.join(root, 'client-probe-receipt.json')), false);
    const events = fs.readFileSync(path.join(root, 'client-probe.jsonl'), 'utf8')
      .trim().split('\n').map(JSON.parse);
    assert.equal(events.some(event => event.event === 'start-confirmed' || event.event === 'client-end'), false);
    const observed = events.filter(event => event.event === 'start-observed');
    assert.equal(observed.length, 1, 'Retain one final observation before the early rejection');
    const { event, processId, at, ...saved } = observed[0];
    assert.deepEqual(saved, observation, 'Keep the final inspection, not the initial start observation');
    assert.equal(processId, result.pid);
    assert.equal(Number.isFinite(Date.parse(at)), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('client journal preserves the final unknown observation before withholding the start ACK',
  { timeout: 60000 }, () => rejectedClient('unknown', 'drop', 'NO_LIVE_OPERATION_AT_CLIENT_END'));

test('client journal preserves a failed observation before rejecting a reply',
  () => rejectedClient('failed', 'reply', 'NO_CONFIRMED_OPERATION'));
