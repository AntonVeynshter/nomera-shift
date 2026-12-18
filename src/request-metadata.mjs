const INVALID_MESSAGE = 'The stored request metadata is invalid or inconsistent.';

function invalid() {
  throw new Error(INVALID_MESSAGE);
}

function ownData(record, key) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) invalid();
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (!descriptor || !Object.hasOwn(descriptor, 'value')) invalid();
  return descriptor.value;
}

function identifier(value) {
  if (typeof value !== 'string' || value.trim().length === 0 || value.length > 200) invalid();
  return value;
}

function positiveInteger(value) {
  if (!Number.isSafeInteger(value) || value < 1) invalid();
  return value;
}

// This projection reads only selected own data fields. The existing store API
// has already acquired the historical receipt or durable commit; this function neither
// queries current task state nor traverses excluded input or task-body fields.
export function projectRequestMetadata(receipt, context = {}) {
  try {
    const projectId = identifier(ownData(context, 'projectId'));
    const requestId = identifier(ownData(context, 'requestId'));
    const durable = !Object.hasOwn(receipt, 'result');
    const result = durable ? receipt : ownData(receipt, 'result');
    if (durable || Object.hasOwn(result, 'target')) {
      // Native short receipts and durable commits carry original coordinates.
      const operation = identifier(ownData(receipt, 'operation'));
      const committedAt = ownData(receipt, 'at');
      const instant = typeof committedAt === 'string' ? Date.parse(committedAt) : NaN;
      const digest = ownData(receipt, 'digest');
      if (ownData(receipt, 'requestId') !== requestId ||
          ownData(result, 'requestId') !== requestId ||
          ownData(result, 'projectId') !== projectId ||
          ownData(result, 'operation') !== operation ||
          ownData(result, 'at') !== committedAt ||
          !Number.isFinite(instant) || new Date(instant).toISOString() !== committedAt ||
          typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) ||
          ownData(result, 'digest') !== digest) invalid();
      if (durable) {
        if (!['event', 'expired_receipt'].includes(ownData(receipt, 'source'))) invalid();
      } else if (ownData(receipt, 'expiresAt') !== ownData(result, 'expiresAt')) invalid();
      const target = ownData(result, 'target');
      const kind = ownData(target, 'kind');
      if (kind === 'role_policy') {
        // A role-policy update targets the project; its revision is the policy revision.
        if (operation !== 'role_policy_update' || ownData(target, 'id') !== projectId) invalid();
        return {
          ok: true, schema: 'shift.request-metadata.v1', committed: true,
          projectId, requestId, operation, committedAt,
          eventSeq: positiveInteger(ownData(result, 'eventSeq')),
          subjectKind: 'role_policy', taskId: null,
          revision: positiveInteger(ownData(result, 'revision')),
        };
      }
      if (kind !== 'task') invalid();
      const taskId = identifier(ownData(target, 'id'));
      const revision = positiveInteger(ownData(result, 'revision'));
      const eventSeq = ownData(result, 'eventSeq');
      if (operation === 'renew') {
        if (eventSeq !== null) invalid();
      } else positiveInteger(eventSeq);
      if (operation === 'create' && revision !== 1) invalid();
      return {
        ok: true, schema: 'shift.request-metadata.v1', committed: true,
        projectId, requestId, operation, committedAt, eventSeq, taskId, revision,
      };
    }
    const request = ownData(receipt, 'request');
    const task = ownData(result, 'task');
    if (ownData(receipt, 'requestId') !== requestId ||
        ownData(result, 'requestId') !== requestId ||
        ownData(request, 'projectId') !== projectId ||
        ownData(task, 'projectId') !== projectId) invalid();

    const operation = identifier(ownData(receipt, 'operation'));
    if (ownData(request, 'operation') !== operation) invalid();
    const committedAt = ownData(receipt, 'at');
    if (typeof committedAt !== 'string') invalid();
    const instant = Date.parse(committedAt);
    if (!Number.isFinite(instant) || new Date(instant).toISOString() !== committedAt) invalid();

    const eventSeq = positiveInteger(ownData(result, 'eventSeq'));
    const taskId = identifier(ownData(task, 'id'));
    const revision = positiveInteger(ownData(task, 'revision'));
    const targetId = ownData(request, 'targetId');
    if (operation === 'create') {
      if (targetId !== null || revision !== 1) invalid();
    } else if (targetId !== taskId) invalid();

    return {
      ok: true, schema: 'shift.request-metadata.v1', committed: true,
      projectId, requestId, operation, committedAt, eventSeq, taskId, revision,
    };
  } catch {
    // No foreign error metadata or rejected value crosses this pure boundary.
    throw new Error(INVALID_MESSAGE);
  }
}
