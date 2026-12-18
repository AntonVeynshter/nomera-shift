import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { requireValue } from './errors.mjs';
import { createExecutionContext, requireExecutionBudget } from './execution-context.mjs';
import { hashConfinedArtifact, readVerification, validateRecordedVerification, verifyTaskArtifact } from './artifacts.mjs';
import { assertManualCriterion, isManualCriterion, isManualReviewer, assertIndependentReviewer, pinIndependentReviewSubject } from './manual-review-policy.mjs';
import { getDeploymentBinding, verifyDeployment } from './deployment.mjs';
import { ensurePrivateDirectory, readJsonFile, writeImmutableJson } from './paths.mjs';
import { VERSION } from './version.mjs';
import { canonicalJSON } from './store.mjs';

const SHA = /^[a-f0-9]{64}$/;
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  return value;
}
const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
// Manual receipts retain the store's lexical key order, including integer-like
// keys. Keep deployment digests unchanged to preserve their existing records.
const reviewDigest = value => createHash('sha256').update(canonicalJSON(value)).digest('hex');

// Re-read only the relevant project identity/mapping. Unrelated profile changes
// neither repin a task nor change its agreed target. Never resolve a new helper.
function currentMapping(profile, runtime) {
  const current = readJsonFile(path.join(profile.root, '.nomera-shift', 'profile.json'),
    { root: profile.root, maxBytes: 65536 }, runtime);
  requireValue(current?.schemaVersion === 1 && current.projectId === profile.projectId,
    'DEPLOYMENT_BINDING_MISMATCH', 'The selected project identity changed.');
  return { ...profile, deployments: current.deployments };
}

function requireHolder(task, actor) {
  const holder = task?.assignment?.holder?.sessionUuid;
  requireValue(typeof holder === 'string' && typeof actor?.sessionUuid === 'string' &&
    holder.toLowerCase() === actor.sessionUuid.toLowerCase(),
    'NOT_CURRENT_HOLDER', 'Only the current assignment holder can record this verification.');
}

export { storedCriterion as storedDeploymentCriterion };
function storedCriterion(task) {
  const criterion = task?.acceptance?.criterion;
  requireValue(criterion?.type === 'deployment-manifest' &&
    typeof criterion.deploymentId === 'string' &&
    typeof criterion.manifestSha256 === 'string' && SHA.test(criterion.manifestSha256) &&
    typeof criterion.bindingSha256 === 'string' && SHA.test(criterion.bindingSha256) &&
    criterion.expectedBinding && typeof criterion.expectedBinding === 'object' &&
    !Array.isArray(criterion.expectedBinding) &&
    criterion.expectedBinding.manifestSha256 === criterion.manifestSha256 &&
    digest(criterion.expectedBinding) === criterion.bindingSha256,
  'DEPLOYMENT_CRITERION_INVALID', 'The task must retain its agreed deployment manifest and target binding.');
  return criterion;
}

function checkBinding(profile, criterion, runtime) {
  const current = getDeploymentBinding(profile, criterion.deploymentId, runtime);
  requireValue(isDeepStrictEqual(current, criterion.expectedBinding) &&
    digest(current) === criterion.bindingSha256 && current.manifestSha256 === criterion.manifestSha256,
  'DEPLOYMENT_BINDING_MISMATCH', 'The configured target or inventory selection differs from the stored task criterion.');
  return current;
}

export function createDeploymentCriterion(profile, deploymentId, description, options = {}) {
  const runtime = { operationContext: createExecutionContext(options) };
  requireExecutionBudget(runtime.operationContext);
  const expectedBinding = getDeploymentBinding(currentMapping(profile, runtime), deploymentId, runtime);
  const criterion = {
    type: 'deployment-manifest', deploymentId,
    manifestSha256: expectedBinding.manifestSha256,
    bindingSha256: digest(expectedBinding), expectedBinding, description,
  };
  checkBinding(currentMapping(profile, runtime), criterion, runtime);
  return criterion;
}

function observeAgreedDeployment(profile, criterion, runtime) {
  const selected = currentMapping(profile, runtime);
  checkBinding(selected, criterion, runtime);
  const observation = verifyDeployment(selected, criterion.deploymentId, runtime);
  requireValue(observation.ok && observation.installed.matchesManifest,
    'DEPLOYMENT_FILES_MISMATCH', 'The installed files do not match the stored task manifest.', {
      installed: observation.installed,
    });
  // A concurrent profile edit must not redirect a successful observation.
  checkBinding(currentMapping(profile, runtime), criterion, runtime);
  return observation;
}

// The store calls this after replay, admission and expected-revision checks.
// This pins evidence bytes; the admitted reviewer's judgment is a separate input.
export function inspectTaskReviewEvidence(profile, { task, actor, input, reviewerSeat }) {
  requireValue(isManualCriterion(task?.acceptance?.criterion),
    'UNSUPPORTED_CRITERION', 'Technical review requires a stored manual or textual criterion.');
  requireValue(isManualReviewer(profile, actor?.sessionUuid, reviewerSeat),
    'NOT_AUTHORIZED', 'The project profile did not admit this technical reviewer.');
  assertManualCriterion(task.acceptance.criterion);
  const policy = assertIndependentReviewer(task.acceptance.criterion, actor?.sessionUuid);
  let subject;
  if (policy) {
    const observed = hashConfinedArtifact(profile, policy.subject.ref);
    requireValue(observed.sha256 === policy.subject.sha256,
      'ARTIFACT_HASH_MISMATCH', 'The current subject differs from the agreed review target.');
    subject = pinIndependentReviewSubject(task.acceptance.criterion,
      { ...observed, revision: policy.subject.revision });
  }
  return { ...hashConfinedArtifact(profile, input?.artifactRef), ...(subject ? { subject } : {}) };
}

export function verifyTaskCriterion(profile, task, actor, { now = () => new Date(), operationContext } = {}) {
  const runtime = { operationContext: createExecutionContext({ operationContext }) };
  requireExecutionBudget(runtime.operationContext);
  if (task?.acceptance?.criterion?.type !== 'deployment-manifest') {
    return verifyTaskArtifact(profile, task, actor, { now, ...runtime });
  }
  requireHolder(task, actor);
  const criterion = storedCriterion(task);
  const deployment = observeAgreedDeployment(profile, criterion, runtime);
  requireExecutionBudget(runtime.operationContext);
  const id = randomUUID();
  const record = {
    schemaVersion: 1, id, ref: 'verification:' + id,
    projectId: profile.projectId, taskId: task.id, taskRevision: task.revision,
    assignmentId: task.assignment.id, assignmentGeneration: task.assignment.generation,
    actorSessionId: actor.sessionUuid, criterionSha256: digest(criterion),
    kind: 'technical-deployment-manifest', manifestSha256: criterion.manifestSha256,
    bindingSha256: criterion.bindingSha256, expectedBinding: criterion.expectedBinding,
    deployment, verifiedAt: now().toISOString(), shiftVersion: VERSION,
  };
  const directory = ensurePrivateDirectory(profile.root, path.join('.nomera-shift', 'verifications'), runtime);
  writeImmutableJson(directory, record, { id }, runtime);
  return record;
}

function validateManualReview(profile, { task, actor, verification, reviewRecord, reviewedTask, reviewerSeat }, runtime) {
  requireHolder(task, actor);
  // Only the store-resolved receipt is authoritative. Never use a record from
  // verification input or the current task's mutable review projection.
  const record = reviewRecord;
  requireValue(record && typeof record === 'object' && !Array.isArray(record) &&
    record.schemaVersion === 1 && typeof record.requestId === 'string' && record.requestId.length > 0 &&
    record.ref === 'review:' + record.requestId && verification?.ref === record.ref,
  'VERIFICATION_RECORD_INVALID', 'A store-resolved technical review receipt is required.');
  requireValue(record.decision === 'accepted',
    'EVIDENCE_UNVERIFIED', 'A rejected technical review cannot establish the task criterion.');
  requireValue(isManualReviewer(profile, record.reviewer?.sessionUuid, reviewerSeat),
    'NOT_AUTHORIZED', 'The loaded project policy does not admit the recorded technical reviewer.');
  assertManualCriterion(task.acceptance.criterion);
  assertIndependentReviewer(task.acceptance.criterion, record.reviewer?.sessionUuid);
  const subject = pinIndependentReviewSubject(task.acceptance.criterion, record.subject);
  // Store supplies reviewedTask from the resolved technical-review receipt.
  // Preserve today's task and bind the exact historical revision to that original.
  // Without this private context, standalone validation keeps exact revision matching.
  const originalTask = reviewedTask === undefined ? task : reviewedTask;
  const assignment = task?.assignment;
  requireValue(assignment && typeof assignment.id === 'string' && assignment.id.length > 0 &&
    Number.isSafeInteger(assignment.generation) && assignment.generation >= 1 &&
    typeof assignment.holder?.sessionUuid === 'string' &&
    record.projectId === profile.projectId && record.taskId === task.id &&
    Number.isSafeInteger(record.reviewedRevision) && record.reviewedRevision >= 1 &&
    record.committedRevision === record.reviewedRevision + 1 &&
    record.committedRevision === originalTask?.revision &&
    Number.isSafeInteger(task.revision) && task.revision >= record.committedRevision &&
    (reviewedTask === undefined || (
      reviewedTask.projectId === record.projectId && reviewedTask.id === record.taskId &&
      isDeepStrictEqual(reviewedTask.currentTechnicalReview, record) &&
      isDeepStrictEqual(task.currentTechnicalReview, record))) &&
    record.criterionSha256 === reviewDigest(task.acceptance.criterion) &&
    record.assignmentId === assignment.id && record.assignmentGeneration === assignment.generation &&
    record.holderSessionUuid === assignment.holder.sessionUuid &&
    record.runId === (task.run?.runId ?? null) && record.runSha256 === reviewDigest(task.run ?? null),
  'VERIFICATION_STALE', 'The technical review belongs to a different task revision, criterion, assignment or run.');
  const artifact = record.artifact;
  requireValue(artifact && typeof artifact === 'object' && !Array.isArray(artifact) &&
    typeof artifact.ref === 'string' && artifact.ref.length > 0 &&
    typeof artifact.realPath === 'string' && artifact.realPath.length > 0 &&
    typeof artifact.sha256 === 'string' && SHA.test(artifact.sha256) &&
    Number.isSafeInteger(artifact.bytes) && artifact.bytes >= 0,
  'VERIFICATION_RECORD_INVALID', 'The technical review has no valid confined artifact pins.');
  // This is a fresh file observation under the loaded project policy, not an
  // atomic transaction spanning profile files, evidence files and coordination storage.
  if (subject) {
    const currentSubject = hashConfinedArtifact(profile, subject.ref, runtime);
    requireValue(currentSubject.realPath === subject.realPath &&
      currentSubject.sha256 === subject.sha256 && currentSubject.bytes === subject.bytes,
    'ARTIFACT_HASH_MISMATCH', 'The current subject no longer matches the independent technical review.');
  }
  const current = hashConfinedArtifact(profile, artifact.ref, runtime);
  requireValue(current.ref === artifact.ref && current.realPath === artifact.realPath &&
    current.sha256 === artifact.sha256 && current.bytes === artifact.bytes,
  'ARTIFACT_HASH_MISMATCH', 'The current artifact no longer matches the technical review.');
  return true;
}

export function validateTaskVerification(profile, { task, actor, verification, reviewRecord, reviewedTask, reviewerSeat }, options = {}) {
  const runtime = { operationContext: createExecutionContext(options) };
  requireExecutionBudget(runtime.operationContext);
  if (isManualCriterion(task?.acceptance?.criterion)) {
    return validateManualReview(profile, { task, actor, verification, reviewRecord, reviewedTask, reviewerSeat }, runtime);
  }
  if (task?.acceptance?.criterion?.type !== 'deployment-manifest') {
    return validateRecordedVerification(profile, { task, actor, verification }, runtime);
  }
  requireHolder(task, actor);
  requireValue(verification && typeof verification.ref === 'string',
    'VERIFICATION_REF_REQUIRED', 'A recorded verification reference is required.');
  const criterion = storedCriterion(task);
  const record = readVerification(profile, verification.ref, runtime);
  requireValue(record.kind === 'technical-deployment-manifest' &&
    record.projectId === profile.projectId && record.taskId === task.id &&
    record.taskRevision === task.revision && record.assignmentId === task.assignment.id &&
    record.assignmentGeneration === task.assignment.generation &&
    record.actorSessionId === actor.sessionUuid && record.criterionSha256 === digest(criterion) &&
    record.manifestSha256 === criterion.manifestSha256 &&
    record.bindingSha256 === criterion.bindingSha256 &&
    isDeepStrictEqual(record.expectedBinding, criterion.expectedBinding),
  'VERIFICATION_STALE', 'The recorded verification belongs to a different task revision, criterion or assignment. Run task verify again.');
  const current = observeAgreedDeployment(profile, criterion, runtime);
  requireValue(record.deployment?.ok === true &&
    record.deployment.manifestSha256 === current.manifestSha256 &&
    record.deployment.files === current.files && record.deployment.bytes === current.bytes &&
    record.deployment.installed?.matchesManifest === true,
  'VERIFICATION_RECORD_INVALID', 'The recorded inventory observation does not match the agreed manifest.');
  return true;
}
