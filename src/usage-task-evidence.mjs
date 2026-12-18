// Pure task-evidence checks shared by usage reporting and efficiency. References
// identify an authoritative snapshot's assertion; this module opens no evidence.
const object = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const string = (value, max = 256) => typeof value === 'string' && value.length > 0 &&
  value.length <= max && !/[\u0000-\u001f]/.test(value) ? value : null;
const keyOf = (...values) => JSON.stringify(values);

export function normalizeTaskSnapshotId(value) {
  return string(value);
}

export function normalizeVerificationRef(value) {
  const valid = string(value, 1024);
  return valid?.startsWith('verification:') ? string(valid.slice(13), 1024) : valid;
}
export function verificationRef(lastVerified) {
  const body = lastVerified?.verification;
  if (!object(body)) return null;
  // An invalid present ref must not borrow a different evidence/id alias.
  return normalizeVerificationRef(body.ref ?? body.evidence ?? body.id);
}
export function taskVerificationRef(task) {
  const selected = verificationRef(task?.lastVerified);
  return selected && selected === normalizeVerificationRef(task?.evidence) ? selected : null;
}
export function taskCategory(task) {
  if (!task) return { category: 'missing', reason: 'AUTHORITATIVE_TASK_NOT_OBSERVED' };
  if (!taskVerificationRef(task)) return { category: 'unverified', reason: 'TASK_VERIFICATION_NOT_OBSERVED' };
  if (task.state === 'awaiting_author') return { category: 'awaitingAuthor', reason: null };
  if (task.state === 'completed' && typeof task.acceptance?.requiresAuthorAcceptance === 'boolean' &&
      (!task.acceptance.requiresAuthorAcceptance || task.authorAcceptance?.decision === 'accepted'))
    return { category: 'accepted', reason: null };
  return { category: 'verifiedUnaccepted', reason: typeof task.acceptance?.requiresAuthorAcceptance !== 'boolean'
    ? 'AUTHOR_ACCEPTANCE_POLICY_UNKNOWN' : 'TASK_NOT_ACCEPTED' };
}
export function indexTaskEvidence(outcomes) {
  const result = new Map();
  if (outcomes?.authority !== 'shift-task-store') return result;
  // Historical snapshots may omit an ID; an invalid present ID authenticates no rows.
  if (outcomes.snapshotId != null && !normalizeTaskSnapshotId(outcomes.snapshotId)) return result;
  if (!Array.isArray(outcomes.tasks) || outcomes.tasks.length > 100000)
    throw Object.assign(new Error('An authoritative outcome snapshot must contain a bounded tasks array.'),
      { code: 'USAGE_EFFICIENCY_INPUT' });
  const snapshotProject = string(outcomes.projectId);
  for (const task of outcomes.tasks) {
    if (!object(task)) continue;
    const taskId = string(task.id);
    if (!taskId) continue;
    // Omitted row projects may inherit the snapshot scope. A present malformed
    // project cannot authenticate a row, or leave a convenient accepted sibling.
    const projectId = task.projectId === undefined ? snapshotProject : string(task.projectId);
    if (!projectId) {
      if (task.projectId !== undefined && snapshotProject) result.set(keyOf(snapshotProject, taskId), null);
      continue;
    }
    if (outcomes.projectId && projectId !== outcomes.projectId) continue;
    const key = keyOf(projectId, taskId);
    // Duplicate rows remain ambiguous even when their contents appear identical.
    result.set(key, result.has(key) ? null : task);
  }
  return result;
}

/** Build once per report, then project selected tasks without exposing bodies. */
export function createTaskEvidenceView(outcomes, { projectId = outcomes?.projectId } = {}) {
  const authority = outcomes?.authority === 'shift-task-store' ? 'shift-task-store' : null;
  const selectedProject = string(projectId), observedProject = string(outcomes?.projectId);
  const snapshotComplete = outcomes?.complete === true;
  const snapshotId = normalizeTaskSnapshotId(outcomes?.snapshotId);
  const reason = !authority ? 'TASK_STORE_NOT_OBSERVED' :
    !selectedProject || selectedProject !== observedProject ? 'TASK_PROJECT_MISMATCH' :
    !snapshotComplete ? 'TASK_SNAPSHOT_INCOMPLETE' :
    outcomes.snapshotId != null && !snapshotId ? 'TASK_SNAPSHOT_ID_INVALID' : null;
  const index = reason ? new Map() : indexTaskEvidence(outcomes);
  const metadata = { authority, projectId: observedProject, snapshotComplete, snapshotId, reason };
  return { ...metadata, get(taskId) {
    const id = string(taskId);
    const task = !reason && id ? index.get(keyOf(selectedProject, id)) : null;
    const classification = taskCategory(task);
    const unknown = reason || ['missing', 'unverified'].includes(classification.category) ||
      classification.reason === 'AUTHOR_ACCEPTANCE_POLICY_UNKNOWN';
    const matched = taskVerificationRef(task);
    // Capture receipts historically bind the original task.evidence spelling.
    // Normalize only for comparison, never rewrite the outward reference.
    const evidence = matched ? task.evidence : null;
    return { ...metadata, taskId: id, category: classification.category,
      reason: reason || classification.reason, accepted: unknown ? null : classification.category === 'accepted',
      technical: reason || !matched ? null : ['completed', 'awaiting_author'].includes(task.state),
      evidence, verificationRef: evidence,
      revision: Number.isSafeInteger(task?.revision) && task.revision >= 0 ? task.revision : null,
      acceptedAt: string(task?.authorAcceptance?.at, 128) || string(task?.lastVerified?.at, 128) };
  } };
}
export function checkedTaskOutcome(outcomes, taskId, options = {}) {
  const result = createTaskEvidenceView(outcomes, options).get(taskId);
  return result.reason === 'TASK_STORE_NOT_OBSERVED' || result.category === 'missing' ? null : result;
}
