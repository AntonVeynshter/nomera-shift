// Proposed read-only driver boundary. The independent runner owns all launches.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ensurePrivateDirectory, writeImmutableJson } from './paths.mjs';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { fail, requireValue, ShiftError } from './errors.mjs';
import { createExecutionContext, requireExecutionBudget } from './execution-context.mjs';

const STATES = new Set(['reserved', 'starting', 'running', 'succeeded', 'failed', 'unknown']);
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const LAUNCH_ATTRIBUTION = ['taskRevision', 'assignmentId', 'initiatingSessionId', 'commandRef', 'commandDigest', 'shiftVersion'];

function checkId(value, field) {
  // Task identities follow M02; other operation identities keep their existing domain.
  const valid = typeof value === 'string' && (field === 'taskId'
    ? value.trim().length > 0 && value.length <= 200
    : ID.test(value));
  requireValue(valid, 'RUNNER_RESPONSE_INVALID', 'The driver returned an invalid ' + field + '.');
}

function checkLaunchAttribution(receipt) {
  requireValue(Number.isSafeInteger(receipt.taskRevision) && receipt.taskRevision >= 1,
    'RUNNER_RESPONSE_INVALID', 'The driver must return the original launch taskRevision.');
  for (const field of ['assignmentId', 'initiatingSessionId']) checkId(receipt[field], field);
  const ref = receipt.commandRef;
  requireValue(typeof ref === 'string' && ref.length > 0 && Buffer.byteLength(ref) <= 512 &&
    !/[\\\x00-\x1f\x7f:]/.test(ref) && !path.isAbsolute(ref) &&
    ref.split('/').every((part) => part && part !== '.' && part !== '..'),
  'RUNNER_RESPONSE_INVALID', 'The driver must return a project-relative commandRef.');
  requireValue(typeof receipt.commandDigest === 'string' && /^[a-f0-9]{64}$/.test(receipt.commandDigest),
    'RUNNER_RESPONSE_INVALID', 'The driver must return the original command SHA-256.');
  requireValue(typeof receipt.shiftVersion === 'string' && receipt.shiftVersion.length > 0 &&
    Buffer.byteLength(receipt.shiftVersion) <= 128 && !/[\x00-\x1f\x7f]/.test(receipt.shiftVersion),
  'RUNNER_RESPONSE_INVALID', 'The driver must return the original launch shiftVersion.');
}

function normalizeRunReceipt(profile, task, receipt, { runId, receiptRef }) {
  requireValue(receipt && receipt.schemaVersion === 1, 'RUNNER_RESPONSE_INVALID', 'The driver response must have schemaVersion 1.');
  for (const field of ['projectId', 'taskId', 'runId', 'attemptId', 'resourceId']) checkId(receipt[field], field);
  checkLaunchAttribution(receipt);
  requireValue(receipt.projectId === profile.projectId && receipt.taskId === task.id && receipt.runId === runId,
    'RUN_IDENTITY_MISMATCH', 'The inspected operation belongs to a different project, task or run.');
  if (task.resource != null) requireValue(receipt.resourceId === task.resource,
    'RUN_IDENTITY_MISMATCH', 'The inspected operation belongs to a different task resource.');
  if (task.run?.attemptId) requireValue(receipt.attemptId === task.run.attemptId, 'RUN_IDENTITY_MISMATCH', 'The operation attempt changed.');
  if (task.run?.resourceId) requireValue(receipt.resourceId === task.run.resourceId, 'RUN_IDENTITY_MISMATCH', 'The operation resource changed.');
  if (receiptRef) requireValue(receipt.receiptRef === receiptRef, 'RUN_IDENTITY_MISMATCH', 'The driver returned a different receipt reference.');
  // These are historical launch pins, never the current task revision or holder.
  // Transfers and unknown observations must not rewrite the original attribution.
  for (const knownLaunch of [task.run, task.run?.inspection]) {
    for (const field of LAUNCH_ATTRIBUTION) {
      if (knownLaunch?.[field] != null) requireValue(receipt[field] === knownLaunch[field],
        'RUN_IDENTITY_MISMATCH', 'The original launch attribution changed for the already linked run.');
    }
  }
  requireValue(STATES.has(receipt.state), 'RUNNER_RESPONSE_INVALID', 'The driver returned an unknown state.');
  for (const field of ['createdAt', 'observedAt']) requireValue(typeof receipt[field] === 'string' && Number.isFinite(Date.parse(receipt[field])),
    'RUNNER_RESPONSE_INVALID', 'The driver must return a valid ' + field + '.');
  requireValue(receipt.instance && typeof receipt.instance === 'object', 'RUNNER_RESPONSE_INVALID', 'The receipt must identify its execution instance.');
  if (['running', 'succeeded', 'failed'].includes(receipt.state)) {
    requireValue(typeof receipt.instance.runnerKind === 'string' && typeof receipt.instance.runnerId === 'string' &&
      typeof receipt.instance.startFingerprint === 'string' && receipt.instance.startFingerprint.length > 0,
    'RUNNER_RESPONSE_INVALID', 'A PID alone does not identify a run; an instance fingerprint is required.');
    requireValue(typeof receipt.startedAt === 'string' && Number.isFinite(Date.parse(receipt.startedAt)),
      'RUNNER_RESPONSE_INVALID', 'A started operation must have startedAt.');
    for (const knownInstance of [task.run?.instance, task.run?.inspection?.instance]) {
      for (const field of ['runnerKind', 'runnerId', 'processId', 'startFingerprint']) {
        if (knownInstance?.[field] != null) requireValue(receipt.instance[field] === knownInstance[field],
          'RUN_IDENTITY_MISMATCH', 'The execution instance changed for the already linked run.');
      }
    }
  }
  if (['succeeded', 'failed'].includes(receipt.state)) requireValue(typeof receipt.finishedAt === 'string' && Number.isFinite(Date.parse(receipt.finishedAt)),
    'RUNNER_RESPONSE_INVALID', 'A terminal operation must have finishedAt.');
  if (receipt.state === 'succeeded') requireValue(receipt.outcome?.exitCode === 0,
    'RUNNER_RESPONSE_INVALID', 'A successful operation must have exitCode 0.');
  requireValue(typeof receipt.receiptRef === 'string' && receipt.receiptRef.length > 0,
    'RUNNER_RESPONSE_INVALID', 'The driver must return a durable receipt reference.');
  const state = receipt.state === 'succeeded' ? 'completed' : ['running', 'failed'].includes(receipt.state) ? receipt.state : 'unknown';
  // Whitelist the contract fields; arbitrary driver fields and diagnostic data
  // do not become task state or output merely because a module returned them.
  const normalized = {};
  for (const field of ['schemaVersion', 'projectId', 'taskId', 'runId', 'attemptId', 'resourceId', ...LAUNCH_ATTRIBUTION, 'createdAt', 'startedAt', 'finishedAt', 'observedAt', 'receiptRef', 'logRef']) {
    if (receipt[field] !== undefined) normalized[field] = structuredClone(receipt[field]);
  }
  normalized.instance = {};
  for (const field of ['runnerKind', 'runnerId', 'processId', 'startFingerprint']) if (receipt.instance[field] !== undefined) normalized.instance[field] = receipt.instance[field];
  if (receipt.outcome) {
    normalized.outcome = {};
    for (const field of ['exitCode', 'signal', 'resultRef', 'verificationRef']) if (receipt.outcome[field] !== undefined) normalized.outcome[field] = receipt.outcome[field];
    if (Array.isArray(receipt.outcome.artifacts)) normalized.outcome.artifacts = receipt.outcome.artifacts.map((artifact) => {
      const item = {};
      for (const field of ['ref', 'sha256', 'bytes']) if (artifact[field] !== undefined) item[field] = artifact[field];
      return item;
    });
  }
  return {
    ...normalized,
    state,
    runnerState: receipt.state,
    blocker: state === 'unknown' ? 'Reconcile the existing operation with its trusted runner; do not start a replacement.' : null,
  };
}

// Retain the selected normalized observation explicitly. Raw lifecycle inspection
// remains file-pure, and legacy callers opt in only at their actual boundary.
function publishRunObservation(profile, normalized, {
  operationContext, onRecovery = () => {}, onPublication = () => {},
} = {}) {
  let known = normalized, publication;
  try {
    requireValue(typeof onRecovery === 'function' && typeof onPublication === 'function',
      'RUN_CONTEXT_INVALID', 'Observation callbacks must be functions.');
    const context = createExecutionContext({ operationContext });
    const runtime = { operationContext: context };
    requireExecutionBudget(context);
    const directory = ensurePrivateDirectory(profile.root, path.join('.nomera-shift', 'details'), runtime);
    publication = writeImmutableJson(directory, normalized, { id: randomUUID() }, runtime);
    // A normal writer return proves publication, even when it carries a late
    // warning or cleanup errors. Pin the reference before the next budget check.
    known = { ...normalized, observationRef: 'details:' + publication.id };
    requireExecutionBudget(context);
    onPublication(publication, known);
    return known;
  } catch (error) {
    try { onRecovery(known, { publication: publication ?? null }); }
    catch { /* Recovery observation must never replace the primary failure. */ }
    throw error;
  }
}

/** Explicitly normalize once and retain one immutable observation, without inspect. */
export function captureRunObservation(profile, task, receipt, {
  runId = task.run?.runId, receiptRef = task.run?.receiptRef,
  operationContext, onRecovery = () => {}, onPublication = () => {},
} = {}) {
  const normalized = normalizeRunReceipt(profile, task, receipt, { runId, receiptRef });
  return publishRunObservation(profile, normalized, { operationContext, onRecovery, onPublication });
}

// Use only at our built-in lifecycle boundary, never for external-driver errors.
// A fallback is a receipt already returned to this caller, not error metadata.
export function selectLocalRunRecovery(error, profile, task, { runId, receiptRef, fallback } = {}) {
  const candidates = [];
  let localError = false;
  try { localError = error instanceof Error; } catch {}
  if (localError) {
    for (const field of ['result', 'lastConfirmed']) {
      try { candidates.push(error[field]); } catch {}
    }
  }
  candidates.push(fallback);
  for (const candidate of candidates) {
    try {
      if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)
          || Object.hasOwn(candidate, 'authorized') || Object.hasOwn(candidate, 'reservationAttached')) continue;
      normalizeRunReceipt(profile, task, candidate, { runId, receiptRef });
      return candidate;
    } catch { /* Unrelated or incomplete metadata cannot replace the primary failure. */ }
  }
  return null;
}

export async function inspectRun(profile, task, { runId = task.run?.runId, receiptRef = task.run?.receiptRef,
  importDriver = (url) => import(url), operationContext, retainObservation = false,
  onRecovery = () => {}, onPublication = () => {} } = {}) {
  const context = createExecutionContext({ operationContext });
  requireExecutionBudget(context);
  const builtin = profile.runner?.adapter === 'local';
  requireValue(builtin || (typeof profile.runner?.module === 'string' && profile.runner.module.length > 0),
    'RUNNER_NOT_CONFIGURED', 'Configure profile.runner.module with a trusted local inspectRun driver. No operation was started.');
  checkId(runId, 'runId');
  const configured = builtin ? null : profile.runner.module;
  let modulePath;
  if (!builtin) {
  requireValue(!/^[a-z][a-z0-9+.-]*:\/\//i.test(configured), 'RUNNER_MODULE_INVALID', 'The runner must be an explicit local module path.');
  requireExecutionBudget(context);
  modulePath = fs.realpathSync.native(path.resolve(profile.root, configured));
  requireExecutionBudget(context);
  const moduleStat = fs.statSync(modulePath);
  requireExecutionBudget(context);
  requireValue(moduleStat.isFile(), 'RUNNER_MODULE_INVALID', 'The configured runner module is not a file.');
  }
  let driver;
  let receipt;
  let normalized;
  try {
    requireExecutionBudget(context);
    driver = builtin ? await import('./lifecycle.mjs') : await importDriver(pathToFileURL(modulePath).href);
    requireExecutionBudget(context);
    requireValue(typeof driver.inspectRun === 'function', 'RUNNER_MODULE_INVALID', 'The driver must export inspectRun.');
    try {
      receipt = await driver.inspectRun({ projectRoot: profile.root, runId, receiptRef,
        ...(builtin ? { operationContext: context } : {}) });
    } catch (error) {
      if (builtin) {
        const known = selectLocalRunRecovery(error, profile, task, { runId, receiptRef });
        if (known) {
          try { onRecovery(normalizeRunReceipt(profile, task, known, { runId, receiptRef })); }
          catch { /* Retention must never replace the original lifecycle failure. */ }
        }
      }
      throw error;
    }
    // Pure validation retains the complete receipt already returned by the driver.
    normalized = normalizeRunReceipt(profile, task, receipt, { runId, receiptRef });
  } catch (error) {
    // Foreign failures can throw even during prototype inspection. Preserve
    // only framework errors; never inspect an external error's metadata.
    let frameworkError = false;
    try { frameworkError = error instanceof ShiftError; } catch {}
    if (frameworkError) throw error;
    fail('RUNNER_INSPECTION_FAILED', 'The trusted driver failed to inspect the existing run. Its raw error was withheld.');
  }
  // Local preservation is outside the foreign-driver exception boundary.
  return retainObservation
    ? publishRunObservation(profile, normalized, { operationContext: context, onRecovery, onPublication })
    : normalized;
}

export function inspectedResultValidator(trustedInspection) {
  return ({ task, inspection }) => Boolean(trustedInspection && task?.run?.runId === trustedInspection.runId &&
    isDeepStrictEqual(inspection, trustedInspection));
}
