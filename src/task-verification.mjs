import { requireValue } from './errors.mjs';
import { requireExecutionBudget } from './execution-context.mjs';
import { verifyTaskCriterion } from './verification.mjs';

const identifier = { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' };
export const TASK_VERIFICATION_TOOL = Object.freeze({
  name: 'shift_tasks_verify',
  description: 'Verify the current holder task against its stored SHA or deployment criterion and publish its real verification reference. This does not finish the task or record a Store request; repeating the call performs another verification.',
  inputSchema: { type: 'object', additionalProperties: false,
    required: ['taskId', 'requestId'], properties: {
      taskId: identifier, requestId: identifier,
      expectedRevision: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
      assignmentId: identifier,
    } },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
});

export function normalizeTaskVerificationInput(input) {
  const invalid = () => requireValue(false, 'MCP_INPUT_INVALID', 'The verification arguments do not match the closed input schema.');
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      !Object.keys(input).every(key => ['taskId', 'requestId', 'expectedRevision', 'assignmentId'].includes(key))) invalid();
  const value = {};
  for (const key of ['taskId', 'requestId', 'assignmentId']) {
    if (key === 'assignmentId' && !Object.hasOwn(input, key)) continue;
    if (!Object.hasOwn(input, key) || typeof input[key] !== 'string' ||
        input[key].trim().length === 0 || input[key].length > 200) invalid();
    value[key] = input[key];
  }
  if (Object.hasOwn(input, 'expectedRevision')) {
    if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) invalid();
    value.expectedRevision = input.expectedRevision;
  }
  return value;
}

// One caller-level fence check and response shape; M04 owns the actual evidence.
// No request lookup, receipt, replay decision, task mutation or completion occurs here.
export function verifyTaskForCaller(profile, task, actor, input, { operationContext } = {}) {
  if (input.expectedRevision !== undefined) requireValue(input.expectedRevision === task.revision,
    'REVISION_CONFLICT', 'The task changed since the requested verification revision.');
  if (input.assignmentId !== undefined) requireValue(input.assignmentId === task.assignment?.id,
    'STALE_ASSIGNMENT', 'The assignment changed before verification.');
  requireExecutionBudget(operationContext);
  const verification = verifyTaskCriterion(profile, task, actor, { operationContext });
  return { ok: true, kind: 'verification', requestId: input.requestId, requestRecorded: false,
    taskId: task.id, revision: task.revision, assignmentId: task.assignment.id, verificationRef: verification.ref,
    ...(verification.kind === 'technical-deployment-manifest'
      ? { verificationKind: verification.kind, deploymentId: verification.deployment.deploymentId,
        manifestSha256: verification.manifestSha256, bindingSha256: verification.bindingSha256,
        files: verification.deployment.files, bytes: verification.deployment.bytes,
        coverage: verification.deployment.coverage, extraFilesChecked: false, runtimeObserved: false, atomicSnapshot: false }
      : { sha256: verification.artifact.sha256, bytes: verification.artifact.bytes }),
    next: 'Run task finish with this verification reference while the task revision and assignment remain unchanged.' };
}

export function taskVerificationFacts(value) {
  return { requestId: value.requestId, requestRecorded: false, taskId: value.taskId,
    revision: value.revision, assignmentId: value.assignmentId, verificationRef: value.verificationRef };
}
