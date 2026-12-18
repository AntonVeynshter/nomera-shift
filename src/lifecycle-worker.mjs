// Private detached supervisor entry point. Call startRun through the store gate;
// this executable cannot allocate a new attempt or repair an old launch claim.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { requireValue } from './errors.mjs';
import { readProcessIdentity } from './process-identity.mjs';
import { windowsPowerShellEnvironment } from './windows-powershell-environment.mjs';
import { createExecutionContext, remainingExecutionMs, requireExecutionBudget, isExecutionControlError } from './execution-context.mjs';
import {
  projectRoot, loadReservation, readRecord, validateClaim, publishOnce,
  writeReceiptSnapshot, readCommand, verifyCommandInputs, verifyCommandResource, requireAbsentOutputs, hashArtifact, hash, now,
} from './lifecycle-internal.mjs';

async function main(argv) {
  requireValue(argv.length === 6 && argv[0] === '--project' && argv[2] === '--run-id' && argv[4] === '--launch-id',
    'WORKER_ARGUMENTS_INVALID', 'Invalid supervisor arguments.');
  const root = projectRoot(argv[1]), runId = argv[3], launchId = argv[5];
  const { directory, reservation } = loadReservation(root, runId);
  const claim = validateClaim(reservation, readRecord(root, directory, 'launch-claim.json'));
  requireValue(claim.launchId === launchId, 'RUN_IDENTITY_MISMATCH', 'The supervisor launch does not match the committed claim.');
  // Even accidental duplicate execution of this supervisor cannot launch payload twice.
  if (!publishOnce(directory, 'runner-latch.json', { ...claim, enteredAt: now() })) return;
  let self;
  if (process.platform !== 'win32') {
    self = await readProcessIdentity(process.pid);
  } else {
    // This is the still-executing supervisor itself, before any payload exists.
    // A transient probe may be retried once within the original self budget.
    const selfContext = createExecutionContext();
    for (let probe = 0; probe < 2; probe++) {
      self = await readProcessIdentity(process.pid, { operationContext: selfContext });
      // Nominal control errors propagate to main.catch; even a late complete
      // observation must never authorize a payload after the budget expires.
      if (self.status !== 'unknown' || self.reason !== 'PROBE_TIMEOUT_OR_INTERRUPTED' ||
          remainingExecutionMs(selfContext) === 0) break;
    }
  }
  if (self.status !== 'running') {
    publishOnce(directory, 'runner-error.json', { ...claim, observedAt: now(), reason: 'SUPERVISOR_IDENTITY_UNAVAILABLE',
      identityObservation: self.status, identityReason: self.reason ?? null });
    process.exitCode = 2;
    return;
  }
  const base = '.nomera-shift/operations/' + runId;
  const entry = {
    ...reservation, launchId, state: 'starting', startedAt: now(), observedAt: now(),
    instance: {
      runnerKind: 'local-detached-supervisor',
      runnerId: 'host-' + hash(self.identity.machine).slice(0, 16) + ':' + launchId,
      processId: process.pid, startFingerprint: self.identity.startFingerprint,
    },
    supervisorIdentity: self.identity,
    detailsRef: base + '/runner-entry.json',
    child: null,
  };
  requireValue(publishOnce(directory, 'runner-entry.json', entry), 'RUN_EVIDENCE_INVALID', 'The runner entry already exists.');
  writeReceiptSnapshot(directory, entry);
  let stdoutDescriptor, stderrDescriptor, childEvidence = null;
  let completed = null;
  let inputEvidence = null;
  let payloadExit = null, finalizationRuntime = null, exitRecordingError = null;
  const phaseRuntime = () => {
    if (exitRecordingError) throw exitRecordingError;
    if (finalizationRuntime) requireExecutionBudget(finalizationRuntime.operationContext);
    return finalizationRuntime ?? {};
  };
  try {
    const { command, cwd } = readCommand(root, reservation.commandRef, reservation.commandDigest);
    verifyCommandResource(command, reservation.resourceId);
    const inputs = verifyCommandInputs(root, command);
    if (inputs.length) {
      inputEvidence = { ref: base + '/input-verification.json', checkedAt: now(), files: inputs.length };
      requireValue(publishOnce(directory, 'input-verification.json', { ...entry, ...inputEvidence, inputs }),
        'RUN_EVIDENCE_INVALID', 'Input verification evidence already exists.');
    }
    requireAbsentOutputs(root, command.artifacts);
    stdoutDescriptor = fs.openSync(path.join(directory, 'stdout.log'), 'ax', 0o600);
    stderrDescriptor = fs.openSync(path.join(directory, 'stderr.log'), 'ax', 0o600);
    const payload = spawn(command.executable, command.args, {
      cwd, shell: false, windowsHide: true,
      stdio: ['ignore', stdoutDescriptor, stderrDescriptor],
      env: windowsPowerShellEnvironment(command.executable, {
        ...process.env, NOMERA_SHIFT_RUN_ID: runId, NOMERA_SHIFT_ATTEMPT_ID: reservation.attemptId, NOMERA_SHIFT_LAUNCH_ID: launchId,
      }),
    });
    // Listeners are installed synchronously, including for immediate exit/error.
    let payloadStopped = false;
    const recordExit = (exitCode, signal) => {
      payloadStopped = true;
      if (payloadExit) return;
      // Preserve the actual first exit before any later observation or output
      // work. Payload lifetime and the initiating request do not spend this budget.
      completed = { exitCode, signal, finishedAt: now(), error: null };
      payloadExit = {
        ...entry, state: 'unknown', child: childEvidence,
        ...(inputEvidence ? { inputEvidence } : {}),
        finishedAt: completed.finishedAt, observedAt: completed.finishedAt,
        detailsRef: base + '/payload-exit.json',
        outcome: { exitCode, signal, resultRef: reservation.resultRef,
          artifacts: [], verificationRef: null },
        reason: 'PAYLOAD_EXITED_FINALIZATION_PENDING',
      };
      try {
        finalizationRuntime = { operationContext: createExecutionContext() };
        requireValue(publishOnce(directory, 'payload-exit.json', payloadExit, phaseRuntime()),
          'RUN_EVIDENCE_INVALID', 'The payload exit record already exists.');
      } catch (error) {
        // An event callback cannot escape the owning async operation. Keep its
        // original failure and never renew the budget or overwrite this record.
        exitRecordingError = error;
      }
    };
    payload.once('exit', recordExit);
    const completion = new Promise((resolve) => {
      payload.once('error', () => {
        payloadStopped = true;
        resolve({ exitCode: null, signal: null, finishedAt: now(), error: 'PAYLOAD_SPAWN_FAILED' });
      });
      payload.once('close', (exitCode, signal) => {
        payloadStopped = true;
        // A close carrying an actual outcome can be the first exit observation;
        // it must never move a deadline already captured by the exit event.
        if (!payloadExit && (Number.isInteger(exitCode) || typeof signal === 'string')) recordExit(exitCode, signal);
        resolve(completed ?? { exitCode, signal, finishedAt: null, error: 'PAYLOAD_EXIT_UNCONFIRMED' });
      });
    });
    const started = await new Promise((resolve) => {
      payload.once('spawn', () => resolve({ processId: payload.pid, spawnedAt: now() }));
      payload.once('error', () => resolve(null));
    });
    if (started) {
      // Record that spawn happened before any asynchronous identity/evidence
      // work can fail. Such a failure must not manufacture a pre-start terminal.
      childEvidence = { ...started, identity: null, identityObservation: 'unknown', identityReason: 'PROBE_PENDING' };
      let identity;
      if (process.platform !== 'win32') {
        identity = await readProcessIdentity(started.processId);
      } else {
        // The original ChildProcess retains the Windows process handle until
        // exitCode/signalCode is set. Never re-observe a PID after that ownership
        // ends, or backfill an already published record from a later process.
        const identityContext = createExecutionContext();
        const ownsPayload = () => !payloadStopped && payload.exitCode === null && payload.signalCode === null;
        identity = { status: 'unknown', reason: 'PAYLOAD_EXITED_BEFORE_IDENTITY' };
        // One transient probe may be retried before publication. A second
        // refusal remains unknown; neither the query cap nor budget is reset.
        for (let probe = 0; probe < 2 && ownsPayload(); probe++) {
          let expired = false;
          try {
            identity = await readProcessIdentity(started.processId, { operationContext: identityContext });
          } catch (error) {
            if (!isExecutionControlError(error) || error.code !== 'RUN_DEADLINE_EXCEEDED') throw error;
            // Keep the normalized observation, but never start another probe
            // under a fresh budget after the original capture has expired.
            identity = error.result ?? { status: 'unknown', reason: 'PROBE_DEADLINE_EXCEEDED' };
            expired = true;
          }
          if (!ownsPayload()) {
            identity = { status: 'unknown', reason: 'PAYLOAD_EXITED_DURING_IDENTITY' };
            break;
          }
          if (expired || identity.status !== 'unknown' || identity.reason !== 'PROBE_TIMEOUT_OR_INTERRUPTED' ||
              remainingExecutionMs(identityContext) === 0) break;
        }
      }
      childEvidence = { ...started, identity: identity.status === 'running' ? identity.identity : null,
        identityObservation: identity.status, identityReason: identity.reason ?? null };
      const running = { ...entry, state: 'running', observedAt: now(), child: childEvidence,
        ...(inputEvidence ? { inputEvidence } : {}),
        detailsRef: base + '/running.json' };
      requireValue(publishOnce(directory, 'running.json', running, phaseRuntime()),
        'RUN_EVIDENCE_INVALID', 'The payload record already exists.');
      writeReceiptSnapshot(directory, running, phaseRuntime());
    }
    const completionResult = await completion;
    // Preserve an earlier ChildProcess error as the primary operation failure.
    // The independently observed physical exit stays in its immutable record.
    completed = completionResult.error ? completionResult : (completed ?? completionResult);
    phaseRuntime();
    const artifacts = [];
    let artifactError = null;
    if (completed.exitCode === 0 && childEvidence) {
      requireValue(payloadExit, 'RUN_EVIDENCE_INVALID', 'Output verification requires the actual payload exit.');
      try {
        for (const ref of reservation.expectedArtifacts) {
          artifacts.push(await hashArtifact(root, ref, phaseRuntime()));
          phaseRuntime();
        }
      } catch (error) {
        if (isExecutionControlError(error)) throw error;
        artifactError = typeof error.code === 'string' ? error.code : 'ARTIFACT_MEASUREMENT_FAILED';
      }
    }
    const succeeded = completed.exitCode === 0 && !completed.error && childEvidence && !artifactError &&
      artifacts.length === reservation.expectedArtifacts.length;
    const terminal = {
      ...entry, state: succeeded ? 'succeeded' : 'failed', child: childEvidence,
      ...(inputEvidence ? { inputEvidence } : {}),
      finishedAt: payloadExit?.finishedAt ?? completed.finishedAt, observedAt: now(), detailsRef: base + '/terminal.json',
      ...(payloadExit ? { exitRef: payloadExit.detailsRef } : {}),
      outcome: { exitCode: completed.exitCode, signal: completed.signal, resultRef: reservation.resultRef,
        artifacts, verificationRef: null },
      reason: completed.error ?? artifactError,
      acceptance: 'Process outcome and artifact hashes only; the task criterion still requires independent verification.',
    };
    requireValue(publishOnce(directory, 'terminal.json', terminal, phaseRuntime()),
      'RUN_EVIDENCE_INVALID', 'The terminal record already exists.');
    writeReceiptSnapshot(directory, terminal, phaseRuntime());
  } catch (error) {
    // Never kill or relaunch the payload after an evidence/write failure. If it
    // may be running, absence of trustworthy terminal evidence remains unknown.
    if (payloadExit) {
      // The immutable exit is already available to inspection. An incomplete
      // finalization is unknown, never a fabricated failed terminal. In
      // particular, expiry cannot start another publication or retry one whose
      // original outcome may already be committed.
      process.exitCode = 2;
    } else if (childEvidence && !completed) {
      publishOnce(directory, 'runner-error.json', { ...entry, child: childEvidence, observedAt: now(),
        reason: 'SUPERVISOR_EVIDENCE_FAILURE_AFTER_PAYLOAD_START' });
      process.exitCode = 2;
    } else {
      const terminal = {
        ...entry, state: 'failed', child: childEvidence, finishedAt: completed?.finishedAt ?? now(),
        ...(inputEvidence ? { inputEvidence } : {}),
        observedAt: now(), detailsRef: base + '/terminal.json',
        outcome: { exitCode: completed?.exitCode ?? null, signal: completed?.signal ?? null,
          resultRef: reservation.resultRef, artifacts: [], verificationRef: null },
        reason: typeof error.code === 'string' ? error.code : 'SUPERVISOR_PRESTART_OR_CAPTURE_FAILURE',
      };
      if (publishOnce(directory, 'terminal.json', terminal)) writeReceiptSnapshot(directory, terminal);
      process.exitCode = 2;
    }
  } finally {
    for (const [descriptor, stream] of [[stdoutDescriptor, 'STDOUT'], [stderrDescriptor, 'STDERR']]) {
      if (descriptor === undefined) continue;
      try { fs.closeSync(descriptor); }
      catch {
        // A late close failure must not skip the other owned descriptor or
        // replace terminal/primary-error facts. Never retry a possibly reused fd.
        try { fs.writeSync(2, 'NOMERA_SHIFT_SUPERVISOR_' + stream + '_CLEANUP_INCOMPLETE\n'); }
        catch { /* Diagnostic failure cannot replace the original outcome. */ }
      }
    }
  }
}

main(process.argv.slice(2)).catch(() => {
  // No raw command, environment or stack trace enters diagnostics.
  try { fs.writeSync(2, 'NOMERA_SHIFT_SUPERVISOR_UNCONFIRMED\n'); }
  catch { /* Diagnostic failure cannot replace the primary supervisor refusal. */ }
  process.exitCode = 2;
});
