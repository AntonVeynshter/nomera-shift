// Operation evidence only. Task, assignment and resource authority belong to the store.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fail, requireValue } from './errors.mjs';
import { noSymlinkPath, checkPathIdentities, ensurePrivateDirectory, readJsonFile } from './paths.mjs';
import { hashConfinedArtifact } from './artifacts.mjs';
import { createExecutionContext, requireExecutionBudget, isExecutionControlError } from './execution-context.mjs';

export const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const RUN_ID = /^run-[a-f0-9]{64}$/;
export const SHA = /^[a-f0-9]{64}$/;
export const ATTRIBUTION = ['projectId', 'taskId', 'runId', 'attemptId', 'resourceId',
  'taskRevision', 'assignmentId', 'initiatingSessionId', 'commandRef', 'commandDigest',
  'shiftVersion', 'receiptRef'];
export const now = () => new Date().toISOString();
export const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
export const digestObject = (value) => hash(JSON.stringify(value));

function captureRuntime(runtime = {}) {
  const operationContext = createExecutionContext(runtime);
  requireExecutionBudget(operationContext);
  return { operationContext };
}

function observe(runtime, invoke) {
  requireExecutionBudget(runtime.operationContext);
  const result = invoke();
  requireExecutionBudget(runtime.operationContext);
  return result;
}

export function checkId(value, field) {
  // Task identities follow M02; other operation identities keep their existing domain.
  const valid = typeof value === 'string' && (field === 'taskId'
    ? value.trim().length > 0 && value.length <= 200
    : ID.test(value));
  requireValue(valid, 'RUN_INPUT_INVALID', 'Invalid ' + field + '.');
}

export function projectRoot(value, runtime = {}) {
  const shared = captureRuntime(runtime);
  requireValue(typeof value === 'string' && path.isAbsolute(value), 'PROJECT_REQUIRED', 'Select an absolute project root.');
  const root = path.resolve(value);
  noSymlinkPath(root, root, {}, shared);
  requireValue(observe(shared, () => fs.statSync(root)).isDirectory(), 'PROJECT_REQUIRED', 'The project root must be an existing directory.');
  // Keep the selected root; no widening of an access profile or alternate path is performed.
  return root;
}

export function relativeRef(value, field = 'reference') {
  requireValue(typeof value === 'string' && Buffer.byteLength(value) <= 512 && value.length > 0 &&
    !/[\\\x00-\x1f\x7f:]/.test(value) && !path.isAbsolute(value) &&
    value.split('/').every((part) => part && part !== '.' && part !== '..'),
  'RUN_REFERENCE_INVALID', 'Use a confined portable project-relative ' + field + '.');
  return value;
}

export function resolveRef(root, ref, { missing = false } = {}, runtime = {}) {
  const shared = captureRuntime(runtime);
  relativeRef(ref);
  const file = path.resolve(root, ...ref.split('/'));
  noSymlinkPath(root, file, { finalMayBeMissing: missing }, shared);
  return file;
}

export function runIdFor(projectId, attemptId) {
  checkId(projectId, 'projectId'); checkId(attemptId, 'attemptId');
  return 'run-' + digestObject(['shift-run-v1', projectId, attemptId]);
}

export function operationDirectory(root, runId, { create = false } = {}, runtime = {}) {
  const shared = captureRuntime(runtime);
  requireValue(typeof runId === 'string' && RUN_ID.test(runId), 'RUN_ID_INVALID', 'Invalid lifecycle run ID.');
  const relative = '.nomera-shift/operations/' + runId;
  if (create) return ensurePrivateDirectory(root, relative, shared);
  const directory = path.resolve(root, ...relative.split('/'));
  noSymlinkPath(root, directory, {}, shared);
  requireValue(observe(shared, () => fs.statSync(directory)).isDirectory(), 'RUN_NOT_FOUND', 'The operation evidence directory is unavailable.');
  return directory;
}

function syncDirectory(directory, operationContext) {
  // File contents are fsynced. Some Windows filesystems do not expose directory fsync.
  let descriptor, failure, failed = false;
  const check = () => { if (operationContext !== undefined) requireExecutionBudget(operationContext); };
  try {
    check();
    descriptor = fs.openSync(directory, 'r');
    check();
    fs.fsyncSync(descriptor);
    check();
  } catch (error) {
    if (!['EISDIR', 'EPERM', 'EACCES', 'EINVAL', 'ENOTSUP'].includes(error.code)) {
      failed = true; failure = error;
    }
  } finally {
    if (descriptor !== undefined) {
      try { fs.closeSync(descriptor); }
      catch (error) {
        if (failed) appendCleanup(failure, error, 'close-directory', directory);
        else { failed = true; failure = error; }
      }
    }
  }
  if (failed) throw failure;
}

function appendCleanup(primary, error, phase, file) {
  try {
    if (primary instanceof Error) primary.cleanupErrors = [
      ...(primary.cleanupErrors ?? []),
      { phase, file, code: error?.code ?? 'IO_ERROR', message: error?.message ?? String(error) },
    ];
  } catch { /* Required cleanup must not replace the primary failure. */ }
}

// The existing stderr channel is retained in the supervisor log. Keep secondary
// cleanup visible without changing synchronous result or primary-error identity.
// Use the existing descriptor synchronously: Writable.write can emit a later
// unhandled EPIPE after the successful publisher has already returned.
function reportCleanup(error, phase) {
  try {
    const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,64}$/.test(error.code)
      ? error.code : 'IO_ERROR';
    fs.writeSync(2, JSON.stringify({ event: 'lifecycle-cleanup-incomplete', phase, code }) + '\n');
  } catch { /* Diagnostic failure cannot replace a known outcome. */ }
}

export function sealed(record) {
  return { ...record, recordDigest: digestObject(record) };
}

// Fully write and flush before a no-replace hard-link publication. A crash cannot
// make a half-written record look like an absent record that authorizes another start.
export function publishOnce(directory, name, record, runtime = {}) {
  requireValue(/^[a-z][a-z0-9-]*\.json$/.test(name), 'RUN_RECORD_INVALID', 'Invalid operation record name.');
  const context = createExecutionContext(runtime);
  const sharedRuntime = { operationContext: context };
  noSymlinkPath(directory, directory, {}, sharedRuntime);
  const target = path.join(directory, name), temporary = path.join(directory, '.' + name + '.' + randomUUID() + '.tmp');
  noSymlinkPath(directory, target, { finalMayBeMissing: true }, sharedRuntime);
  let descriptor, ownsTemporary = false, published = false, attempted = false, collision = false;
  let failure, failed = false;
  try {
    requireExecutionBudget(context);
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    ownsTemporary = true;
    requireExecutionBudget(context);
    const bytes = JSON.stringify(sealed(record), null, 2) + '\n';
    requireExecutionBudget(context);
    fs.writeFileSync(descriptor, bytes);
    requireExecutionBudget(context);
    fs.fsyncSync(descriptor);
    requireExecutionBudget(context);
    // A close attempt relinquishes ownership even when its result is uncertain.
    const closing = descriptor; descriptor = undefined;
    fs.closeSync(closing);
    requireExecutionBudget(context);
    attempted = true;
    try { fs.linkSync(temporary, target); published = true; }
    catch (error) { if (error.code === 'EEXIST') collision = true; else throw error; }
    requireExecutionBudget(context);
    if (published) syncDirectory(directory, context);
  } catch (error) { failed = true; failure = error; }
  finally {
    // Required cleanup is allowed after expiry; never remove the final target.
    if (descriptor !== undefined) {
      const closing = descriptor; descriptor = undefined;
      try { fs.closeSync(closing); }
      catch (error) {
        if (failed) appendCleanup(failure, error, 'close-temporary', temporary);
        reportCleanup(error, 'close-temporary');
      }
    }
    if (ownsTemporary) {
      try { fs.unlinkSync(temporary); }
      catch (error) {
        if (error.code !== 'ENOENT') {
          if (failed) appendCleanup(failure, error, 'unlink-temporary', temporary);
          reportCleanup(error, 'unlink-temporary');
        }
      }
    }
  }
  if (failed) {
    try {
      if (failure instanceof Error) failure.details = { ...(failure.details ?? {}),
        file: target, published, publicationAttempted: attempted,
        effect: published ? 'published' : attempted && !collision ? 'unknown' : 'absent' };
    } catch { /* Preserve the original error if outcome annotation is unavailable. */ }
    throw failure;
  }
  return published;
}

// Human-readable cache only. Immutable reservation/phase records are authoritative.
export function writeReceiptSnapshot(directory, receipt, runtime = {}) {
  const shared = captureRuntime(runtime), context = shared.operationContext;
  const target = path.join(directory, 'receipt.json');
  const temporary = path.join(directory, '.receipt.' + randomUUID() + '.tmp');
  let descriptor, ownsTemporary = false, published = false;
  let failure, failed = false;
  try {
    noSymlinkPath(directory, target, { finalMayBeMissing: true }, shared);
    requireExecutionBudget(context);
    descriptor = fs.openSync(temporary, 'wx', 0o600);
    ownsTemporary = true;
    requireExecutionBudget(context);
    const bytes = JSON.stringify(receipt, null, 2) + '\n';
    requireExecutionBudget(context);
    fs.writeFileSync(descriptor, bytes);
    requireExecutionBudget(context);
    fs.fsyncSync(descriptor);
    requireExecutionBudget(context);
    const closing = descriptor; descriptor = undefined;
    fs.closeSync(closing);
    requireExecutionBudget(context);
    fs.renameSync(temporary, target);
    ownsTemporary = false;
    published = true;
    requireExecutionBudget(context);
    syncDirectory(directory, context);
  } catch (error) { failed = true; failure = error; }
  finally {
    if (descriptor !== undefined) {
      const closing = descriptor; descriptor = undefined;
      try { fs.closeSync(closing); }
      catch (error) {
        if (failed) appendCleanup(failure, error, 'close-snapshot', temporary);
        reportCleanup(error, 'close-snapshot');
      }
    }
    if (ownsTemporary) {
      try { fs.unlinkSync(temporary); }
      catch (error) {
        if (error.code !== 'ENOENT') {
          if (failed) appendCleanup(failure, error, 'unlink-snapshot', temporary);
          reportCleanup(error, 'unlink-snapshot');
        }
      }
    }
  }
  if (failed) {
    if (isExecutionControlError(failure)) {
      try {
        if (published && failure instanceof Error) {
          failure.details = { ...(failure.details ?? {}), file: target, published: true, effect: 'published' };
          if (failure.result === undefined) failure.result = receipt;
        }
      } catch { /* Preserve the original failure even if annotation is unavailable. */ }
      throw failure;
    }
    return false;
  }
  return true;
}

export function readRecord(root, directory, name, { optional = false } = {}, runtime = {}) {
  const shared = captureRuntime(runtime);
  let data;
  try { data = readJsonFile(path.join(directory, name), { root, maxBytes: 128 * 1024 }, shared); }
  catch (error) { if (optional && error.code === 'ENOENT') return null; throw error; }
  requireValue(data && typeof data === 'object' && !Array.isArray(data), 'RUN_EVIDENCE_INVALID', 'The operation record is invalid.');
  const { recordDigest, ...record } = data;
  requireValue(SHA.test(recordDigest ?? '') && digestObject(record) === recordDigest,
    'RUN_EVIDENCE_INVALID', 'The operation record digest does not match.');
  return record;
}

export function loadReservation(root, runId, receiptRef, runtime = {}) {
  const shared = captureRuntime(runtime);
  const directory = operationDirectory(root, runId, {}, shared);
  const reservation = readRecord(root, directory, 'reservation.json', {}, shared);
  requireValue(reservation.schemaVersion === 1 && reservation.runId === runId &&
    runIdFor(reservation.projectId, reservation.attemptId) === runId,
  'RUN_IDENTITY_MISMATCH', 'The reservation does not identify this operation.');
  for (const field of ['projectId', 'taskId', 'attemptId', 'resourceId', 'assignmentId', 'initiatingSessionId']) checkId(reservation[field], field);
  requireValue(Number.isSafeInteger(reservation.taskRevision) && reservation.taskRevision >= 1 &&
    typeof reservation.shiftVersion === 'string' && reservation.shiftVersion.length > 0 &&
    SHA.test(reservation.commandDigest ?? '') && SHA.test(reservation.requestDigest ?? '') &&
    typeof reservation.createdAt === 'string' && Number.isFinite(Date.parse(reservation.createdAt)),
  'RUN_EVIDENCE_INVALID', 'The reservation attribution is invalid.');
  const expectedRef = '.nomera-shift/operations/' + runId + '/reservation.json';
  requireValue(reservation.receiptRef === expectedRef && (receiptRef === undefined || receiptRef === expectedRef),
    'RUN_IDENTITY_MISMATCH', 'The receipt reference does not match the reserved operation.');
  relativeRef(reservation.commandRef, 'commandRef');
  return { directory, reservation };
}

export function sameAttribution(reservation, value) {
  return value && ATTRIBUTION.every((field) => value[field] === reservation[field]);
}

export function validatePhase(reservation, claim, phase) {
  requireValue(sameAttribution(reservation, phase) && phase.requestDigest === reservation.requestDigest &&
    phase.launchId === claim.launchId && phase.createdAt === reservation.createdAt,
  'RUN_IDENTITY_MISMATCH', 'Operation phase attribution changed.');
  return phase;
}

export function validateClaim(reservation, claim) {
  requireValue(claim && sameAttribution(reservation, claim) && claim.requestDigest === reservation.requestDigest &&
    typeof claim.launchId === 'string' && /^[a-f0-9-]{36}$/.test(claim.launchId) &&
    typeof claim.claimedAt === 'string' && Number.isFinite(Date.parse(claim.claimedAt)),
  'RUN_EVIDENCE_INVALID', 'The launch claim is invalid.');
  return claim;
}

export function readCommand(root, commandRef, expectedDigest, runtime = {}) {
  const shared = captureRuntime(runtime), context = shared.operationContext;
  const file = resolveRef(root, commandRef, {}, shared), identities = noSymlinkPath(root, file, {}, shared);
  const named = observe(shared, () => fs.lstatSync(file, { bigint: true }));
  requireValue(named.isFile() && named.size <= 65536n,
    'COMMAND_INVALID', 'The command specification must be a bounded regular file.');
  const sameIdentity = (left, right) => ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => left[key] === right[key]);
  requireExecutionBudget(context);
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  let bytes, failure, failed = false;
  try {
    requireExecutionBudget(context);
    const before = observe(shared, () => fs.fstatSync(descriptor, { bigint: true }));
    requireValue(before.isFile() && sameIdentity(before, named),
      'COMMAND_CHANGED', 'The command specification changed before reading.');
    // Bound the allocation and total read even if a writer grows the file after
    // lstat. O_NONBLOCK also refuses a replacement FIFO without waiting for it.
    const buffer = Buffer.allocUnsafe(Number(before.size) + 1);
    let used = 0;
    while (used < buffer.length) {
      const count = observe(shared, () => fs.readSync(descriptor, buffer, used, buffer.length - used, null));
      if (!count) break;
      used += count;
    }
    bytes = buffer.subarray(0, used);
    requireValue(BigInt(bytes.length) === before.size &&
      sameIdentity(before, observe(shared, () => fs.fstatSync(descriptor, { bigint: true }))) &&
      sameIdentity(before, observe(shared, () => fs.lstatSync(file, { bigint: true }))),
    'COMMAND_CHANGED', 'The command specification changed while reading.');
    checkPathIdentities(identities, shared);
  } catch (error) { failed = true; failure = error; }
  finally {
    try { fs.closeSync(descriptor); }
    catch (error) {
      if (failed) appendCleanup(failure, error, 'close-command', file);
      else { failed = true; failure = error; }
    }
  }
  if (failed) throw failure;
  requireExecutionBudget(context);
  const commandDigest = hash(bytes);
  if (expectedDigest !== undefined) requireValue(commandDigest === expectedDigest, 'COMMAND_CHANGED', 'The approved command specification changed.');
  let text, command;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { fail('COMMAND_INVALID', 'The command specification is not valid UTF-8.'); }
  try { command = JSON.parse(text); }
  catch { fail('COMMAND_INVALID', 'The command specification is not valid JSON.'); }
  requireValue(command?.schemaVersion === 1 && Object.keys(command).every((key) =>
    ['schemaVersion', 'executable', 'args', 'cwd', 'artifacts', 'resultRef', 'inputs', 'resourceId'].includes(key)),
  'COMMAND_INVALID', 'The command specification has unsupported fields.');
  requireValue(typeof command.executable === 'string' && path.isAbsolute(command.executable) &&
    !command.executable.includes('\0') && observe(shared, () => fs.statSync(command.executable)).isFile(),
  'COMMAND_INVALID', 'The command requires an existing absolute executable.');
  requireValue(Array.isArray(command.args) && command.args.length <= 128 && command.args.every((value) =>
    typeof value === 'string' && !value.includes('\0')) && Buffer.byteLength(JSON.stringify(command.args)) <= 32768,
  'COMMAND_INVALID', 'The command argument array is invalid.');
  const cwd = command.cwd === '.' ? root : resolveRef(root, relativeRef(command.cwd, 'cwd'), {}, shared);
  requireValue(observe(shared, () => fs.statSync(cwd)).isDirectory(), 'COMMAND_INVALID', 'The command working directory is unavailable.');
  requireValue(Array.isArray(command.artifacts) && command.artifacts.length > 0 && command.artifacts.length <= 16 &&
    new Set(command.artifacts).size === command.artifacts.length,
  'COMMAND_INVALID', 'Declare the exact expected artifact references.');
  for (const ref of command.artifacts) {
    relativeRef(ref, 'artifact');
    requireValue(!ref.toLowerCase().startsWith('.nomera-shift/'), 'COMMAND_INVALID', 'Outputs cannot overwrite Shift state.');
    resolveRef(root, ref, { missing: true }, shared);
  }
  requireValue(command.artifacts.includes(command.resultRef), 'COMMAND_INVALID', 'resultRef must be one of the declared artifacts.');
  if (command.resourceId !== undefined) requireValue(typeof command.resourceId === 'string' && ID.test(command.resourceId),
    'COMMAND_RESOURCE_INVALID', 'A command resource must be a short stable project resource ID.');
  validateCommandInputs(command, commandRef);
  return { command, commandDigest, cwd };
}

function validateCommandInputs(command, commandRef) {
  if (command.inputs === undefined) return [];
  requireValue(Array.isArray(command.inputs) && command.inputs.length > 0 && command.inputs.length <= 128,
    'COMMAND_INPUT_INVALID', 'Declare between one and 128 pinned input files, or omit inputs.');
  const canonical = value => value.normalize('NFC').toLowerCase();
  const names = new Set(), outputs = new Set(command.artifacts.map(canonical));
  for (const input of command.inputs) {
    requireValue(input && typeof input === 'object' && !Array.isArray(input) &&
      Object.keys(input).every(key => ['ref', 'sha256', 'bytes'].includes(key)) &&
      typeof input.sha256 === 'string' && SHA.test(input.sha256) &&
      Number.isSafeInteger(input.bytes) && input.bytes >= 0,
    'COMMAND_INPUT_INVALID', 'Each input needs a project-relative ref, SHA-256 and exact byte count.');
    relativeRef(input.ref, 'input');
    const key = canonical(input.ref);
    requireValue(!names.has(key) && !outputs.has(key) && key !== canonical(commandRef),
      'COMMAND_INPUT_INVALID', 'Inputs must be distinct from each other, the command and its outputs.');
    names.add(key);
  }
  return command.inputs;
}

/** A project command can bind the single task-store resource for its target. */
export function verifyCommandResource(command, resourceId) {
  requireValue(command.resourceId === undefined || command.resourceId === resourceId,
    'COMMAND_RESOURCE_MISMATCH', 'The approved command requires a different task resource. Use the existing target resource; do not create an alternate writer slot.');
}

/** Check already approved input pins; never derives or updates expected hashes. */
export function verifyCommandInputs(root, command, runtime = {}) {
  const shared = captureRuntime(runtime);
  if (command.inputs === undefined) return [];
  const confined = { root, resolvedArtifactRoots: [{ declared: root, real: observe(shared, () => fs.realpathSync.native(root)) }] };
  const observations = command.inputs.map(input => {
    const file = resolveRef(root, input.ref, {}, shared);
    const named = observe(shared, () => fs.lstatSync(file));
    requireValue(named.isFile(), 'COMMAND_INPUT_NOT_FILE', 'A pinned input must be a regular file.');
    requireValue(named.size === input.bytes, 'COMMAND_INPUT_MISMATCH',
      'A pinned input has changed size; preserve the attempt and inspect its approved input.');
    const actual = hashConfinedArtifact(confined, input.ref, shared);
    requireValue(actual.sha256 === input.sha256 && actual.bytes === input.bytes, 'COMMAND_INPUT_MISMATCH',
      'A pinned input no longer matches the approved command.');
    return actual;
  });
  // An early input must still have the same identity after later inputs were
  // hashed. This is a bounded preflight observation, not a filesystem lock.
  for (const actual of observations) {
    const file = resolveRef(root, actual.ref, {}, shared);
    const stat = observe(shared, () => fs.lstatSync(file, { bigint: true }));
    requireValue(stat.isFile() && ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => String(stat[key]) === actual.identity[key]) &&
      observe(shared, () => fs.realpathSync.native(file)) === actual.realPath,
    'COMMAND_INPUT_CHANGED', 'An input changed during preflight verification.');
  }
  return observations.map(({ ref, sha256, bytes }) => ({ ref, sha256, bytes }));
}

export function requireAbsentOutputs(root, artifacts, runtime = {}) {
  const shared = captureRuntime(runtime);
  for (const ref of artifacts) {
    const file = resolveRef(root, ref, { missing: true }, shared);
    requireValue(!observe(shared, () => fs.existsSync(file)), 'RESULT_PREEXISTS', 'A declared output already exists; preserve it and reconcile.');
  }
}

export async function hashArtifact(root, ref, runtime = {}) {
  const shared = captureRuntime(runtime), context = shared.operationContext;
  const file = resolveRef(root, ref, {}, shared), identities = noSymlinkPath(root, file, {}, shared);
  const named = observe(shared, () => fs.lstatSync(file, { bigint: true }));
  requireValue(named.isFile() && named.size <= BigInt(Number.MAX_SAFE_INTEGER),
    'ARTIFACT_INVALID', 'The artifact is not a measurable regular file.');
  const sameIdentity = (left, right) => ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => left[key] === right[key]);
  let descriptor, result, failure, failed = false;
  try {
    requireExecutionBudget(context);
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    requireExecutionBudget(context);
    const before = observe(shared, () => fs.fstatSync(descriptor, { bigint: true }));
    requireValue(before.isFile() && sameIdentity(before, named),
      'ARTIFACT_CHANGED', 'The artifact changed before reading.');
    const digest = createHash('sha256');
    // One extra byte detects growth without letting a growing output extend
    // verification. The descriptor has one owner throughout asynchronous reads.
    const limit = Number(before.size) + 1, buffer = Buffer.allocUnsafe(Math.min(65536, limit));
    let bytes = 0;
    while (bytes < limit) {
      requireExecutionBudget(context);
      const count = await new Promise((resolve, reject) => {
        fs.read(descriptor, buffer, 0, Math.min(buffer.length, limit - bytes), bytes,
          (error, bytesRead) => error ? reject(error) : resolve(bytesRead));
      });
      requireExecutionBudget(context);
      if (count === 0) break;
      digest.update(buffer.subarray(0, count));
      bytes += count;
    }
    requireValue(BigInt(bytes) === before.size &&
      sameIdentity(before, observe(shared, () => fs.fstatSync(descriptor, { bigint: true }))) &&
      sameIdentity(before, observe(shared, () => fs.lstatSync(file, { bigint: true }))),
    'ARTIFACT_CHANGED', 'The artifact changed while being measured.');
    checkPathIdentities(identities, shared);
    result = { ref, sha256: digest.digest('hex'), bytes };
  } catch (error) { failed = true; failure = error; }
  finally {
    if (descriptor !== undefined) {
      const closing = descriptor; descriptor = undefined;
      try { fs.closeSync(closing); }
      catch (error) {
        if (failed) appendCleanup(failure, error, 'close-artifact', file);
        else { failed = true; failure = error; }
      }
    }
  }
  if (failed) throw failure;
  requireExecutionBudget(context);
  return result;
}

export function nextReconciliation() {
  return 'Inspect this same run again; reconcile its immutable phase records and verified process identity. Do not launch a replacement.';
}

export function observation(receipt, { state = receipt.state, reason, detailsRef = receipt.detailsRef } = {}) {
  return { ...receipt, state, observedAt: now(), detailsRef,
    ...(reason ? { reason } : {}),
    ...(state === 'unknown' || state === 'starting' ? { nextAction: nextReconciliation() } : {}) };
}
