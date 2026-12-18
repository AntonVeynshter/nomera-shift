import fs from 'node:fs';
import { createExecutionContext, requireExecutionBudget } from './execution-context.mjs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { requireValue } from './errors.mjs';
import { checkPathIdentities, ensurePrivateDirectory, isWithin, noSymlinkPath, readJsonFile, writeImmutableJson } from './paths.mjs';
import { VERSION } from './version.mjs';

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  return value;
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

function fileIdentity(stat) {
  return { dev: String(stat.dev), ino: String(stat.ino), size: String(stat.size), mtimeNs: String(stat.mtimeNs), ctimeNs: String(stat.ctimeNs) };
}

export { getCriterion as storedArtifactCriterion };
function getCriterion(task) {
  const criterion = task?.acceptance?.criterion;
  requireValue(criterion && typeof criterion === 'object' && criterion.type === 'sha256',
    'UNSUPPORTED_CRITERION', 'This verifier requires a stored sha256 task criterion. A textual criterion is not automatically accepted.');
  requireValue(typeof criterion.artifact === 'string' && criterion.artifact.length > 0,
    'ARTIFACT_CRITERION_INVALID', 'The task criterion must name an artifact.');
  requireValue(typeof criterion.expectedSha256 === 'string' && /^[a-fA-F0-9]{64}$/.test(criterion.expectedSha256),
    'ARTIFACT_CRITERION_INVALID', 'The expected SHA-256 must come from the task criterion.');
  return criterion;
}

// Select the existing lexical scope without inspecting a possibly future output.
export function selectArtifactScope(profile, artifactRef) {
  requireValue(typeof artifactRef === 'string' && artifactRef.length > 0 && !artifactRef.includes('\0'),
    'ARTIFACT_PATH_INVALID', 'The artifact reference must be a local path.');
  const lexicalPath = path.resolve(profile.root, artifactRef);
  const roots = profile.resolvedArtifactRoots.filter((root) => isWithin(root.declared, lexicalPath));
  requireValue(roots.length > 0, 'ARTIFACT_OUTSIDE_ROOTS', 'The artifact is outside the configured roots.');
  const root = roots.sort((a, b) => b.declared.length - a.declared.length)[0];
  return { lexicalPath, root };
}

export function hashConfinedArtifact(profile, artifactRef, runtime = {}) {
  const context = createExecutionContext(runtime), shared = { operationContext: context };
  requireExecutionBudget(context);
  const observe = (invoke) => {
    requireExecutionBudget(context);
    const value = invoke();
    requireExecutionBudget(context);
    return value;
  };
  const { lexicalPath, root } = selectArtifactScope(profile, artifactRef);
  const identities = noSymlinkPath(root.declared, lexicalPath, {}, shared);
  const realPath = observe(() => fs.realpathSync.native(lexicalPath));
  requireValue(isWithin(root.real, realPath), 'ARTIFACT_OUTSIDE_ROOTS', 'The artifact resolves outside the configured roots.');
  const named = observe(() => fs.lstatSync(lexicalPath, { bigint: true }));
  requireValue(named.isFile(), 'ARTIFACT_NOT_FILE', 'The artifact must be a regular file.');
  // Nonblocking open also closes a regular-file-to-FIFO replacement race on POSIX.
  requireExecutionBudget(context);
  const descriptor = fs.openSync(lexicalPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  let result, failure, failed = false;
  try {
    requireExecutionBudget(context);
    const before = observe(() => fs.fstatSync(descriptor, { bigint: true }));
    requireValue(before.isFile(), 'ARTIFACT_NOT_FILE', 'The artifact must be a regular file.');
    const beforeIdentity = JSON.stringify(fileIdentity(before));
    const pathStat = observe(() => fs.lstatSync(lexicalPath, { bigint: true }));
    requireValue(!pathStat.isSymbolicLink() && beforeIdentity === JSON.stringify(fileIdentity(named)) &&
      beforeIdentity === JSON.stringify(fileIdentity(pathStat)),
    'ARTIFACT_CHANGED', 'The opened artifact does not match the checked path.');
    requireValue(observe(() => fs.realpathSync.native(lexicalPath)) === realPath, 'ARTIFACT_CHANGED', 'The artifact path changed before reading.');
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    const readLimit = before.size + 1n, chunkLimit = BigInt(buffer.length);
    let bytes = 0n;
    // Keep the existing fixed-size buffer, but stop at the original size plus
    // one even when a concurrent writer prevents EOF. Count without rounding.
    while (bytes < readLimit) {
      const remaining = readLimit - bytes;
      const count = observe(() => fs.readSync(descriptor, buffer, 0, Number(remaining < chunkLimit ? remaining : chunkLimit), null));
      if (count === 0) break;
      hash.update(buffer.subarray(0, count));
      bytes += BigInt(count);
    }
    const after = observe(() => fs.fstatSync(descriptor, { bigint: true }));
    requireValue(beforeIdentity === JSON.stringify(fileIdentity(after)) && bytes === before.size,
      'ARTIFACT_CHANGED', 'The artifact changed while its checksum was calculated.');
    checkPathIdentities(identities, shared);
    const pathAfter = observe(() => fs.lstatSync(lexicalPath, { bigint: true }));
    requireValue(!pathAfter.isSymbolicLink() && beforeIdentity === JSON.stringify(fileIdentity(pathAfter)) &&
      observe(() => fs.realpathSync.native(lexicalPath)) === realPath,
    'ARTIFACT_CHANGED', 'The artifact path changed during verification.');
    result = { ref: artifactRef, realPath, sha256: hash.digest('hex'), bytes: Number(bytes), identity: fileIdentity(after) };
  } catch (error) { failed = true; failure = error; }
  finally {
    try { fs.closeSync(descriptor); }
    catch (error) {
      if (failed) {
        try {
          if (failure instanceof Error) failure.cleanupErrors = [...(failure.cleanupErrors ?? []),
            { phase: 'close-artifact', file: lexicalPath, code: error?.code ?? 'IO_ERROR', message: error?.message ?? String(error) }];
        } catch { /* Keep the original failure when cleanup cannot be annotated. */ }
      } else { failed = true; failure = error; }
    }
  }
  if (failed) {
    try { if (result !== undefined && failure instanceof Error && failure.result === undefined) failure.result = result; }
    catch { /* Preserve the original failure. */ }
    throw failure;
  }
  try { requireExecutionBudget(context); }
  catch (error) {
    try { if (error instanceof Error && error.result === undefined) error.result = result; }
    catch { /* Preserve the original control error. */ }
    throw error;
  }
  return result;
}

function requireCurrentHolder(task, actor) {
  const holder = task?.assignment?.holder?.sessionUuid;
  requireValue(typeof holder === 'string' && typeof actor?.sessionUuid === 'string' &&
    holder.toLowerCase() === actor.sessionUuid.toLowerCase(),
    'NOT_CURRENT_HOLDER', 'Only the current assignment holder can record this verification.');
}

export function verifyTaskArtifact(profile, task, actor, { now = () => new Date(), operationContext } = {}) {
  const runtime = { operationContext: createExecutionContext({ operationContext }) };
  requireExecutionBudget(runtime.operationContext);
  requireCurrentHolder(task, actor);
  const criterion = getCriterion(task);
  const artifact = hashConfinedArtifact(profile, criterion.artifact, runtime);
  requireValue(artifact.sha256 === criterion.expectedSha256.toLowerCase(), 'ARTIFACT_HASH_MISMATCH', 'The artifact checksum does not match the stored task criterion.', {
    expectedSha256: criterion.expectedSha256.toLowerCase(), actualSha256: artifact.sha256,
  });
  const id = randomUUID();
  const record = {
    schemaVersion: 1,
    id,
    ref: 'verification:' + id,
    projectId: profile.projectId,
    taskId: task.id,
    taskRevision: task.revision,
    assignmentId: task.assignment.id,
    assignmentGeneration: task.assignment.generation,
    actorSessionId: actor.sessionUuid,
    criterionSha256: digest(criterion),
    expectedSha256: criterion.expectedSha256.toLowerCase(),
    artifact,
    verifiedAt: now().toISOString(),
    shiftVersion: VERSION,
    kind: 'technical-sha256',
  };
  const directory = ensurePrivateDirectory(profile.root, path.join('.nomera-shift', 'verifications'), runtime);
  writeImmutableJson(directory, record, { id }, runtime);
  return record;
}

export function readVerification(profile, reference, options = {}) {
  const runtime = { operationContext: createExecutionContext(options) };
  requireExecutionBudget(runtime.operationContext);
  requireValue(typeof reference === 'string' && /^verification:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reference),
    'VERIFICATION_REF_REQUIRED', 'Use the verification:<UUID> reference returned by task verify.');
  const id = reference.slice('verification:'.length);
  const file = path.join(profile.privateRoot, 'verifications', id + '.json');
  const record = readJsonFile(file, { root: profile.root, maxBytes: 65536 }, runtime);
  requireValue(record?.schemaVersion === 1 && record.id === id && record.ref === reference,
    'VERIFICATION_RECORD_INVALID', 'The verification record identity does not match its reference.');
  return record;
}

export function validateRecordedVerification(profile, { task, actor, verification }, options = {}) {
  const runtime = { operationContext: createExecutionContext(options) };
  requireExecutionBudget(runtime.operationContext);
  requireCurrentHolder(task, actor);
  requireValue(verification && typeof verification.ref === 'string', 'VERIFICATION_REF_REQUIRED', 'A recorded verification reference is required.');
  const record = readVerification(profile, verification.ref, runtime);
  const criterion = getCriterion(task);
  requireValue(record.projectId === profile.projectId && record.taskId === task.id && record.taskRevision === task.revision &&
    record.assignmentId === task.assignment.id && record.assignmentGeneration === task.assignment.generation &&
    record.actorSessionId === actor.sessionUuid && record.criterionSha256 === digest(criterion),
  'VERIFICATION_STALE', 'The recorded verification belongs to a different task revision, criterion or assignment. Run task verify again.');
  const current = hashConfinedArtifact(profile, criterion.artifact, runtime);
  requireValue(current.sha256 === criterion.expectedSha256.toLowerCase() && current.sha256 === record.artifact?.sha256 &&
    current.bytes === record.artifact?.bytes && current.realPath === record.artifact?.realPath,
  'ARTIFACT_HASH_MISMATCH', 'The current artifact no longer matches the recorded verification and task criterion.');
  return true;
}
