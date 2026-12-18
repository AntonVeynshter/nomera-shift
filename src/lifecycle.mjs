import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { requireValue } from './errors.mjs';
import { createExecutionContext, requireExecutionBudget, isExecutionControlError, awaitExecutionPhase } from './execution-context.mjs';
import { readProcessIdentity, identityMatches } from './process-identity.mjs';
import {
  SHA, checkId, projectRoot, relativeRef, runIdFor, operationDirectory,
  digestObject, now, publishOnce, writeReceiptSnapshot, readRecord, loadReservation,
  validateClaim, validatePhase, sameAttribution, readCommand, verifyCommandInputs, verifyCommandResource, requireAbsentOutputs,
  observation, nextReconciliation,
} from './lifecycle-internal.mjs';

function captureRuntime(options = {}) {
  const operationContext = createExecutionContext(options);
  requireExecutionBudget(operationContext);
  return { operationContext };
}

function retainKnownResult(error, result) {
  try {
    if (error instanceof Error && result !== undefined) {
      if (error.result === undefined) error.result = result;
      else if (error.lastConfirmed === undefined && error.result !== result) error.lastConfirmed = result;
    }
  } catch { /* Retaining known facts must never replace the primary error. */ }
}

function retainSecondary(primary, secondary) {
  try {
    if (primary instanceof Error) {
      if (isExecutionControlError(secondary)) {
        primary.contextError = secondary;
        if (secondary.code === 'RUN_DEADLINE_EXCEEDED') primary.deadlineExceeded = true;
      } else primary.recoveryError = secondary;
    }
  } catch { /* Preserve the primary failure if a secondary one cannot be annotated. */ }
}

function canContinueAfterFailure(runtime, primary) {
  try { requireExecutionBudget(runtime.operationContext); return true; }
  catch (error) { retainSecondary(primary, error); return false; }
}

/** Persist operation identity before launch. This does not claim a task/resource. */
export async function reserveRun(options) {
  const runtime = captureRuntime(options);
  const root = projectRoot(options.projectRoot, runtime);
  for (const field of ['projectId', 'taskId', 'attemptId', 'resourceId', 'assignmentId', 'initiatingSessionId']) checkId(options[field], field);
  requireValue(Number.isSafeInteger(options.taskRevision) && options.taskRevision >= 1,
    'RUN_INPUT_INVALID', 'A launch requires the admitted task revision.');
  requireValue(typeof options.shiftVersion === 'string' && options.shiftVersion.length > 0 &&
    Buffer.byteLength(options.shiftVersion) <= 128 && !/[\x00-\x1f\x7f]/.test(options.shiftVersion),
  'RUN_INPUT_INVALID', 'Supply the exact common release identifier at launch.');
  const commandRef = relativeRef(options.commandRef, 'commandRef');
  const { command, commandDigest } = readCommand(root, commandRef, undefined, runtime);
  verifyCommandResource(command, options.resourceId);
  const runId = runIdFor(options.projectId, options.attemptId);
  const request = {};
  for (const field of ['projectId', 'taskId', 'attemptId', 'resourceId', 'taskRevision', 'assignmentId', 'initiatingSessionId', 'shiftVersion']) request[field] = options[field];
  Object.assign(request, { commandRef, commandDigest });
  const requestDigest = digestObject(request);
  const directory = operationDirectory(root, runId, { create: true }, runtime);
  const existing = readRecord(root, directory, 'reservation.json', { optional: true }, runtime);
  if (existing) {
    const { reservation } = loadReservation(root, runId, undefined, runtime);
    requireValue(reservation.requestDigest === requestDigest, 'ATTEMPT_CONFLICT', 'This attempt is already reserved with different launch input.');
    return { ...reservation, replayed: true };
  }
  verifyCommandInputs(root, command, runtime);
  requireAbsentOutputs(root, command.artifacts, runtime);
  const base = '.nomera-shift/operations/' + runId;
  const reservation = {
    schemaVersion: 1, ...request, runId, requestDigest, state: 'reserved',
    createdAt: now(), startedAt: null, finishedAt: null, observedAt: now(), instance: {},
    receiptRef: base + '/reservation.json', snapshotRef: base + '/receipt.json',
    logRef: base + '/stdout.log', stderrRef: base + '/stderr.log',
    detailsRef: base + '/reservation.json', resultRef: command.resultRef,
    expectedArtifacts: [...command.artifacts], outcome: null,
  };
  let created;
  try { created = publishOnce(directory, 'reservation.json', reservation, runtime); }
  catch (error) {
    if (error?.details?.published === true) retainKnownResult(error, { ...reservation, replayed: false });
    throw error;
  }
  let known = created ? { ...reservation, replayed: false } : undefined;
  try {
    const actual = loadReservation(root, runId, undefined, runtime).reservation;
    requireValue(actual.requestDigest === requestDigest, 'ATTEMPT_CONFLICT', 'A concurrent reservation used different launch input.');
    known = { ...actual, replayed: !created };
    if (created) writeReceiptSnapshot(directory, actual, runtime);
    return known;
  } catch (error) { retainKnownResult(error, known); throw error; }
}

/** Derive the original stable run, even if the initiating start reply was lost. */
export async function lookupAttempt(options) {
  const runtime = captureRuntime(options);
  const { projectRoot: selectedRoot, projectId, attemptId, taskId } = options;
  const root = projectRoot(selectedRoot, runtime), runId = runIdFor(projectId, attemptId);
  if (taskId !== undefined) checkId(taskId, 'taskId');
  let reservation;
  try { reservation = loadReservation(root, runId, undefined, runtime).reservation; }
  catch (error) {
    if (isExecutionControlError(error)) throw error;
    // An existing operation directory with incomplete evidence is NOT a missing attempt.
    if (error.code === 'ENOENT') {
      if (!canContinueAfterFailure(runtime, error)) throw error;
      let exists;
      try { exists = fs.existsSync(path.join(root, '.nomera-shift', 'operations', runId)); }
      catch (secondary) { retainSecondary(error, secondary); throw error; }
      if (!canContinueAfterFailure(runtime, error)) throw error;
      if (!exists) return null;
    }
    throw error;
  }
  requireValue(reservation.projectId === projectId && reservation.attemptId === attemptId &&
    (taskId === undefined || reservation.taskId === taskId), 'RUN_IDENTITY_MISMATCH', 'The attempt belongs to a different task.');
  try { return await inspectRun({ projectRoot: root, runId, operationContext: runtime.operationContext }); }
  catch (error) { retainKnownResult(error, reservation); throw error; }
}

/**
 * The store callback must commit the discoverable task/run link and launch grant
 * under its assignment/resource fence before returning. A launch claim is a
 * permanent at-most-once latch, not a lease; this module never removes it.
 */
export async function startRun(options) {
  const runtime = captureRuntime(options), context = runtime.operationContext;
  const { projectRoot: selectedRoot, runId, receiptRef, authorizeStart } = options;
  const root = projectRoot(selectedRoot, runtime);
  const { directory, reservation } = loadReservation(root, runId, receiptRef, runtime);
  let known = reservation;
  const inspectOriginal = async () => {
    try { return await inspectRun({ projectRoot: root, runId, receiptRef, operationContext: context }); }
    catch (error) { retainKnownResult(error, known); throw error; }
  };
  let prior;
  try { prior = readRecord(root, directory, 'launch-claim.json', { optional: true }, runtime); }
  catch (error) { retainKnownResult(error, reservation); throw error; }
  if (prior) { validateClaim(reservation, prior); return inspectOriginal(); }
  requireValue(['win32', 'linux', 'darwin'].includes(process.platform), 'LIFECYCLE_PLATFORM_UNSUPPORTED', 'This lifecycle implementation has no process identity support for this platform.');
  requireValue(typeof authorizeStart === 'function', 'LAUNCH_AUTHORITY_REQUIRED', 'The authoritative task store must admit and link the operation before launch.');
  let grant;
  try {
    const { command } = readCommand(root, reservation.commandRef, reservation.commandDigest, runtime);
    verifyCommandResource(command, reservation.resourceId);
    verifyCommandInputs(root, command, runtime);
    requireAbsentOutputs(root, command.artifacts, runtime);
    grant = await awaitExecutionPhase(async () => {
      const returned = await authorizeStart(structuredClone(reservation), runtime);
      requireValue(returned?.authorized === true && returned.reservationAttached === true &&
        sameAttribution(reservation, returned), 'LAUNCH_NOT_AUTHORIZED', 'The store did not confirm the original linked launch reservation.');
      checkId(returned.grantId, 'grantId');
      return returned;
    }, context, { allowExpiredResult: true });
  } catch (error) {
    // A control refusal never authorizes diagnostic I/O under a fresh budget.
    if (isExecutionControlError(error) || !canContinueAfterFailure(runtime, error)) throw error;
    // A competing caller may have committed the claim during preflight or admission.
    // Observe only while this same context still permits an observation.
    let concurrent;
    try {
      concurrent = readRecord(root, directory, 'launch-claim.json', { optional: true }, runtime);
      if (concurrent) validateClaim(reservation, concurrent);
    } catch (secondary) { retainSecondary(error, secondary); throw error; }
    if (concurrent) return inspectOriginal();
    throw error;
  }
  const claim = { ...reservation, launchId: randomUUID(), grantId: grant.grantId, claimedAt: now() };
  let claimed;
  try {
    // The validated admission remains known even when no claim may follow it.
    requireExecutionBudget(context);
    claimed = publishOnce(directory, 'launch-claim.json', claim, runtime);
  } catch (error) {
    retainKnownResult(error, error?.details?.published === true
      ? unknown(claim, 'LAUNCH_CLAIM_WITHOUT_CONFIRMED_INSTANCE', reservation) : grant);
    throw error;
  }
  if (!claimed) return inspectOriginal();
  known = unknown(claim, 'LAUNCH_CLAIM_WITHOUT_CONFIRMED_INSTANCE', reservation);
  // No path below this point may release the claim or create another supervisor.
  let outputDescriptor, failure, spawnFailure, failed = false;
  try {
    requireExecutionBudget(context);
    outputDescriptor = fs.openSync(path.join(directory, 'supervisor.log'), 'ax', 0o600);
    requireExecutionBudget(context);
    const worker = fileURLToPath(new URL('./lifecycle-worker.mjs', import.meta.url));
    await awaitExecutionPhase(() => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [worker, '--project', root, '--run-id', runId, '--launch-id', claim.launchId], {
        cwd: root, detached: true, windowsHide: true, shell: false,
        stdio: ['ignore', outputDescriptor, outputDescriptor],
      });
      child.once('error', reject);
      child.once('spawn', () => { child.unref(); resolve(known); });
    }), context, { allowExpiredResult: true });
    requireExecutionBudget(context);
  } catch (error) {
    spawnFailure = error;
    if (isExecutionControlError(error) || !canContinueAfterFailure(runtime, error)) {
      failed = true; failure = error;
    } else {
      try {
        publishOnce(directory, 'launch-error.json',
          { ...claim, state: 'unknown', observedAt: now(), reason: 'SUPERVISOR_SPAWN_UNCONFIRMED' }, runtime);
      } catch (secondary) {
        retainSecondary(error, secondary);
        failed = true; failure = error;
      }
    }
  } finally {
    if (outputDescriptor !== undefined) {
      const closing = outputDescriptor; outputDescriptor = undefined;
      try { fs.closeSync(closing); }
      catch (error) {
        if (failed || spawnFailure) {
          if (!failed) { failed = true; failure = spawnFailure; }
          try {
            if (failure instanceof Error) failure.cleanupErrors = [...(failure.cleanupErrors ?? []),
              { phase: 'close-supervisor-log', file: path.join(directory, 'supervisor.log'),
                code: error?.code ?? 'IO_ERROR', message: error?.message ?? String(error) }];
          } catch { /* Preserve the primary failure and the permanent claim. */ }
        } else { failed = true; failure = error; }
      }
    }
  }
  if (failed) { retainKnownResult(failure, known); throw failure; }
  return inspectOriginal();
}

function unknown(receipt, reason, lastConfirmed, processObservation) {
  return { ...observation(receipt, { state: 'unknown', reason }),
    lastConfirmed: lastConfirmed ? structuredClone(lastConfirmed) : null,
    nextAction: nextReconciliation(),
    ...(processObservation ? { processObservation } : {}) };
}

function confirmInstance(entry, phase) {
  requireValue(entry.supervisorIdentity && phase.supervisorIdentity &&
    identityMatches(entry.supervisorIdentity, phase.supervisorIdentity) &&
    phase.instance?.processId === entry.supervisorIdentity.processId &&
    phase.instance?.startFingerprint === entry.supervisorIdentity.startFingerprint &&
    phase.instance?.runnerKind === entry.instance?.runnerKind &&
    phase.instance?.runnerId === entry.instance?.runnerId,
  'RUN_IDENTITY_MISMATCH', 'The phase does not belong to the original supervisor instance.');
}

function terminalReceipt(root, directory, reservation, claim, entry, runtime) {
  const terminal = readRecord(root, directory, 'terminal.json', { optional: true }, runtime);
  if (!terminal) return null;
  validatePhase(reservation, claim, terminal);
  requireValue(entry, 'RUN_EVIDENCE_INVALID', 'Terminal evidence lacks its original runner entry.');
  confirmInstance(entry, terminal);
  requireValue(['succeeded', 'failed'].includes(terminal.state) &&
    typeof terminal.finishedAt === 'string' && Number.isFinite(Date.parse(terminal.finishedAt)) &&
    terminal.outcome && typeof terminal.startedAt === 'string' && Number.isFinite(Date.parse(terminal.startedAt)),
  'RUN_EVIDENCE_INVALID', 'Terminal outcome is incomplete.');
  if (terminal.state === 'succeeded') {
    requireValue(terminal.outcome.exitCode === 0 && terminal.child?.processId > 0 &&
      terminal.outcome.resultRef === reservation.resultRef &&
      Array.isArray(terminal.outcome.artifacts) && terminal.outcome.artifacts.length === reservation.expectedArtifacts.length &&
      reservation.expectedArtifacts.every((ref) => terminal.outcome.artifacts.some((artifact) =>
        artifact.ref === ref && SHA.test(artifact.sha256 ?? '') && Number.isSafeInteger(artifact.bytes) && artifact.bytes >= 0)),
    'RUN_EVIDENCE_INVALID', 'A successful terminal lacks its actual child/outcome/artifact evidence.');
  }
  return observation(terminal);
}

function completionReceipt(root, directory, reservation, claim, entry, runtime) {
  let terminalError;
  try {
    const terminal = terminalReceipt(root, directory, reservation, claim, entry, runtime);
    if (terminal) return terminal;
  } catch (error) {
    if (isExecutionControlError(error)) throw error;
    terminalError = error;
  }
  let exited;
  try {
    exited = readRecord(root, directory, 'payload-exit.json', { optional: true }, runtime);
    if (exited) {
      validatePhase(reservation, claim, exited);
      requireValue(entry, 'RUN_EVIDENCE_INVALID', 'Payload exit evidence lacks its original runner entry.');
      confirmInstance(entry, exited);
      requireValue(exited.state === 'unknown' && exited.child?.processId > 0 &&
        typeof exited.finishedAt === 'string' && Number.isFinite(Date.parse(exited.finishedAt)) &&
        exited.outcome?.resultRef === reservation.resultRef &&
        (exited.outcome.exitCode === null || Number.isInteger(exited.outcome.exitCode)) &&
        (exited.outcome.signal === null || typeof exited.outcome.signal === 'string'),
      'RUN_EVIDENCE_INVALID', 'Actual payload exit evidence is incomplete.');
    }
  } catch (error) {
    if (isExecutionControlError(error)) throw error;
    throw terminalError ?? error;
  }
  if (exited) return unknown(exited,
    terminalError ? 'TERMINAL_EVIDENCE_UNREADABLE' : 'PAYLOAD_EXITED_FINALIZATION_PENDING', exited);
  if (terminalError) throw terminalError;
  return null;
}

/** Observe only. Never starts commands, changes task ownership, or repairs a latch. */
export async function inspectRun(options) {
  const runtime = captureRuntime(options), context = runtime.operationContext;
  const { projectRoot: selectedRoot, runId, receiptRef } = options;
  const root = projectRoot(selectedRoot, runtime);
  const { directory, reservation } = loadReservation(root, runId, receiptRef, runtime);
  let claim;
  try { claim = readRecord(root, directory, 'launch-claim.json', { optional: true }, runtime); }
  catch (error) { retainKnownResult(error, reservation); throw error; }
  if (!claim) return observation(reservation);
  validateClaim(reservation, claim);
  const refuseControl = (error, lastConfirmed) => {
    if (isExecutionControlError(error)) {
      retainKnownResult(error, lastConfirmed);
      throw error;
    }
  };
  let entry, running;
  try {
    entry = readRecord(root, directory, 'runner-entry.json', { optional: true }, runtime);
    if (entry) { validatePhase(reservation, claim, entry); confirmInstance(entry, entry); }
  } catch (error) { refuseControl(error, reservation); return unknown(reservation, 'RUNNER_ENTRY_UNREADABLE', null); }
  // A terminal is independently bound to the immutable reservation/claim/entry.
  // A damaged older running phase cannot regress that established outcome.
  let terminalUnreadable = false;
  try {
    const terminal = completionReceipt(root, directory, reservation, claim, entry, runtime);
    if (terminal) return terminal; // A valid terminal never regresses because the PID has exited.
  } catch (error) { refuseControl(error, entry ?? reservation); terminalUnreadable = true; }
  try {
    running = readRecord(root, directory, 'running.json', { optional: true }, runtime);
    if (running) { validatePhase(reservation, claim, running); requireValue(entry, 'RUN_EVIDENCE_INVALID', 'Running evidence lacks runner entry.'); confirmInstance(entry, running); }
  } catch (error) {
    refuseControl(error, entry ?? reservation);
    return unknown(entry ?? reservation,
      terminalUnreadable ? 'TERMINAL_AND_PAYLOAD_EVIDENCE_UNREADABLE' : 'PAYLOAD_EVIDENCE_UNREADABLE', entry);
  }
  const last = running ?? entry;
  if (terminalUnreadable) return unknown(last ?? reservation, 'TERMINAL_EVIDENCE_UNREADABLE', last);
  if (!entry) return unknown(reservation, 'LAUNCH_CLAIM_WITHOUT_CONFIRMED_INSTANCE', null);
  if (running?.child?.identity) {
    // Both targets are bound by the already-validated running record. Observe
    // them under the original caller budget, and drain both probes even if one
    // rejects. No payload is started and no PID-only result authorizes running.
    const probes = await Promise.allSettled([
      awaitExecutionPhase(() => readProcessIdentity(entry.instance.processId, runtime),
        context, { allowExpiredResult: true }),
      awaitExecutionPhase(() => readProcessIdentity(running.child.processId, runtime),
        context, { allowExpiredResult: true }),
    ]);
    for (const probe of probes) {
      if (probe.status === 'rejected') {
        retainKnownResult(probe.reason, running);
        throw probe.reason;
      }
    }
    const current = probes[0].value, payload = probes[1].value;
    // A valid terminal remains authoritative after either observation.
    try { const terminal = completionReceipt(root, directory, reservation, claim, entry, runtime); if (terminal) return terminal; }
    catch (error) { refuseControl(error, running); return unknown(running, 'TERMINAL_EVIDENCE_UNREADABLE', running); }
    const supervisorMatches = current.status === 'running'
      ? identityMatches(entry.supervisorIdentity, current.identity) : null;
    if (current.status !== 'running' || !supervisorMatches) {
      return unknown(running, current.status === 'absent' ? 'SUPERVISOR_ABSENT_NO_TERMINAL' : 'SUPERVISOR_IDENTITY_UNCONFIRMED', running,
        { target: 'supervisor', status: current.status, reason: current.reason ?? null,
          identityMatches: supervisorMatches });
    }
    if (payload.status !== 'running' || !identityMatches(running.child.identity, payload.identity)) {
      return unknown(running, 'PAYLOAD_IDENTITY_UNCONFIRMED_AWAIT_TERMINAL', running);
    }
    return observation(running);
  }
  let current;
  try {
    current = await awaitExecutionPhase(() => readProcessIdentity(entry.instance.processId, runtime),
      context, { allowExpiredResult: true });
  } catch (error) { retainKnownResult(error, last ?? reservation); throw error; }
  const supervisorMatches = current.status === 'running'
    ? identityMatches(entry.supervisorIdentity, current.identity) : null;
  if (current.status !== 'running' || !supervisorMatches) {
    // The terminal can have arrived while the process query was executing.
    try { const terminal = completionReceipt(root, directory, reservation, claim, entry, runtime); if (terminal) return terminal; }
    catch (error) { refuseControl(error, last); return unknown(last, 'TERMINAL_EVIDENCE_UNREADABLE', last); }
    return unknown(last, current.status === 'absent' ? 'SUPERVISOR_ABSENT_NO_TERMINAL' : 'SUPERVISOR_IDENTITY_UNCONFIRMED', last,
      { target: 'supervisor', status: current.status, reason: current.reason ?? null,
        identityMatches: supervisorMatches });
  }
  if (!running) {
    // A phase may have been published while the supervisor identity was awaited.
    // Re-read only within the original context, with terminal evidence first.
    try { const terminal = completionReceipt(root, directory, reservation, claim, entry, runtime); if (terminal) return terminal; }
    catch (error) { refuseControl(error, entry); return unknown(entry, 'TERMINAL_EVIDENCE_UNREADABLE', entry); }
    try {
      running = readRecord(root, directory, 'running.json', { optional: true }, runtime);
      if (running) { validatePhase(reservation, claim, running); confirmInstance(entry, running); }
    } catch (error) {
      refuseControl(error, entry);
      return unknown(entry, 'PAYLOAD_EVIDENCE_UNREADABLE', entry);
    }
    if (!running) return observation(entry, { state: 'starting', reason: 'PAYLOAD_START_NOT_YET_CONFIRMED' });
  }
  let payload = null;
  if (running.child?.identity) {
    try {
      payload = await awaitExecutionPhase(() => readProcessIdentity(running.child.processId, runtime),
        context, { allowExpiredResult: true });
    } catch (error) { retainKnownResult(error, running); throw error; }
  }
  try { const terminal = completionReceipt(root, directory, reservation, claim, entry, runtime); if (terminal) return terminal; }
  catch (error) { refuseControl(error, running); return unknown(running, 'TERMINAL_EVIDENCE_UNREADABLE', running); }
  if (!payload || payload.status !== 'running' || !identityMatches(running.child.identity, payload.identity)) {
    return unknown(running, 'PAYLOAD_IDENTITY_UNCONFIRMED_AWAIT_TERMINAL', running);
  }
  return observation(running);
}

// Reconciliation is observation in this first release. No unlock/replace API exists.
export const reconcileRun = inspectRun;

/** Bounded presentation; full launch attribution and artifacts stay behind detailsRef. */
export function formatRunBrief(receipt) {
  const common = {};
  for (const field of ['schemaVersion', 'projectId', 'taskId', 'runId', 'attemptId', 'state', 'observedAt', 'receiptRef', 'detailsRef']) {
    if (receipt[field] !== undefined) common[field] = receipt[field];
  }
  const full = { ...common, shiftVersion: receipt.shiftVersion, resourceId: receipt.resourceId,
    instance: receipt.instance, outcome: receipt.outcome ? { exitCode: receipt.outcome.exitCode, resultRef: receipt.outcome.resultRef } : null,
    ...(receipt.reason ? { reason: receipt.reason } : {}),
    ...(['unknown', 'starting'].includes(receipt.state) ? { nextAction: nextReconciliation() } : {}),
    coverage: 'Summary; use detailsRef for full attribution, identity and artifact hashes.' };
  let output = JSON.stringify(full);
  if (Buffer.byteLength(output) > 2048) output = JSON.stringify({ ...common,
    coverage: 'Identity, launch attribution and artifacts are in detailsRef.',
    ...(['unknown', 'starting'].includes(receipt.state) ? { nextAction: 'Reconcile the same run; never restart.' } : {}) });
  requireValue(Buffer.byteLength(output) <= 2048, 'RUN_SUMMARY_TOO_LARGE', 'The complete identity references do not fit the output limit.');
  return output;
}
