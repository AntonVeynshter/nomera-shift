const INVALID_MESSAGE = 'The stored event metadata is invalid or inconsistent.';

function invalid() {
  throw new Error(INVALID_MESSAGE);
}

function ownData(record, key, allowArray = false) {
  if (record === null || typeof record !== 'object' ||
      (!allowArray && Array.isArray(record))) invalid();
  const descriptor = Object.getOwnPropertyDescriptor(record, key);
  if (!descriptor || !Object.hasOwn(descriptor, 'value')) invalid();
  return descriptor.value;
}

function nonblank(value, maximum = Infinity) {
  if (typeof value !== 'string' || value.trim().length === 0 ||
      value.length > maximum) invalid();
  return value;
}

function integer(value, minimum) {
  if (!Number.isSafeInteger(value) || value < minimum) invalid();
  return value;
}

function timestamp(value) {
  if (typeof value !== 'string') invalid();
  const instant = Date.parse(value);
  if (!Number.isFinite(instant) || new Date(instant).toISOString() !== value) invalid();
  return value;
}

// The store has already acquired and copied complete event objects. Validate
// every acquired item before the caller selects a whole output prefix. Only
// selected own data properties are read here; hidden lookahead data is absent.
export function projectHistoryMetadata(page, context = {}) {
  try {
    const projectId = nonblank(ownData(context, 'projectId'), 200);
    const afterSeq = integer(ownData(context, 'afterSeq'), 0);
    const filter = ownData(context, 'taskId');
    const taskId = filter === null ? null : nonblank(filter, 200);
    const limit = integer(ownData(context, 'limit'), 1);
    if (limit > 1000) invalid();

    const rawItems = ownData(page, 'items');
    if (!Array.isArray(rawItems)) invalid();
    const length = integer(ownData(rawItems, 'length', true), 0);
    if (length > limit) invalid();
    const hasMore = ownData(page, 'hasMore');
    if (typeof hasMore !== 'boolean' || (hasMore && length !== limit)) invalid();

    const items = [];
    let lastSeq = afterSeq;
    for (let index = 0; index < length; index++) {
      const event = ownData(rawItems, String(index), true);
      const seq = integer(ownData(event, 'seq'), 1);
      if (seq <= lastSeq || ownData(event, 'projectId') !== projectId) invalid();
      // Event actions may differ from request operations and have no copied
      // operation enum or invented length cap. Output fitting preserves them.
      const action = nonblank(ownData(event, 'action'));
      // A role-policy update is a project event without a task; its revisions
      // are policy revisions and the first one has no previous revision.
      const rawTaskId = ownData(event, 'taskId');
      const policy = rawTaskId === null;
      if (policy && (taskId !== null || action !== 'role_policy_update')) invalid();
      const eventTaskId = policy ? null : nonblank(rawTaskId, 200);
      if (taskId !== null && eventTaskId !== taskId) invalid();
      const at = timestamp(ownData(event, 'at'));
      const requestId = nonblank(ownData(ownData(event, 'details'), 'requestId'), 200);
      const rawBefore = ownData(event, 'beforeRevision');
      const beforeRevision = policy && rawBefore === null ? null : integer(rawBefore, 0);
      const afterRevision = integer(ownData(event, 'afterRevision'), 1);
      if (beforeRevision === null ? afterRevision !== 1 : afterRevision !== beforeRevision + 1) invalid();
      items.push({
        seq, taskId: eventTaskId, ...(policy ? { subjectKind: 'role_policy' } : {}),
        action, at, requestId, beforeRevision, afterRevision,
      });
      lastSeq = seq;
    }
    if (ownData(page, 'nextSeq') !== lastSeq) invalid();
    return {
      ok: true, schema: 'shift.history-metadata.v1',
      projectId, taskId, afterSeq, items, nextSeq: lastSeq, hasMore,
    };
  } catch {
    // Foreign error metadata and rejected values never cross this boundary.
    throw new Error(INVALID_MESSAGE);
  }
}
