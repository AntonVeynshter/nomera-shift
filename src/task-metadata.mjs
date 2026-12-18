import { fail } from './errors.mjs';

const TASK_STATES = new Set(['open', 'in_progress', 'waiting', 'blocked', 'awaiting_author', 'completed', 'cancelled']);
const RUN_STATES = new Set(['uninspected', 'running', 'completed', 'failed', 'unknown']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RESOURCE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const identifier = (value, max = 200) => typeof value === 'string'
  && value.trim().length > 0 && value.length <= max;
const positiveInteger = value => Number.isSafeInteger(value) && value > 0;
const invalid = () => fail('TASK_METADATA_INVALID', 'The task authority did not provide valid stored task metadata.');

function dataField(object, key) {
  if (!record(object)) invalid();
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (!descriptor || !Object.hasOwn(descriptor, 'value')) invalid();
  return descriptor.value;
}

function textField(object, key, max = 200) {
  const value = dataField(object, key);
  if (!identifier(value, max)) invalid();
  return value;
}

// Older persisted cards can omit these fields. Preserve absence rather than
// deriving a fence from assignment presence, absence or its retained generation.
function coordinationMetadata(task) {
  const result = {};
  for (const key of ['assignmentGeneration', 'role', 'resource']) {
    const descriptor = Object.getOwnPropertyDescriptor(task, key);
    if (!descriptor) continue;
    if (!Object.hasOwn(descriptor, 'value')) invalid();
    const value = descriptor.value;
    if (key === 'assignmentGeneration') {
      if (!Number.isSafeInteger(value) || value < 0) invalid();
    } else if (value !== null) {
      if (key === 'role' ? !identifier(value)
        : typeof value !== 'string' || !RESOURCE_ID.test(value)) invalid();
    }
    result[key] = value;
  }
  return result;
}

// Legacy assignments can lack this coordinate. Never derive it from the assignment generation.
export function renewalObservation(assignment) {
  const renewalNumber = Object.getOwnPropertyDescriptor(assignment, 'renewalNumber');
  if (renewalNumber && (!Object.hasOwn(renewalNumber, 'value')
    || !Number.isSafeInteger(renewalNumber.value) || renewalNumber.value < 0)) invalid();
  return renewalNumber ? { renewalNumber: renewalNumber.value } : {};
}

function assignmentMetadata(value) {
  if (value === null) return null;
  const id = textField(value, 'id');
  const generation = dataField(value, 'generation');
  if (!positiveInteger(generation)) invalid();
  const holder = dataField(value, 'holder');
  const sessionUuid = dataField(holder, 'sessionUuid');
  if (typeof sessionUuid !== 'string' || !UUID.test(sessionUuid)) invalid();
  const name = textField(holder, 'name');
  const preparation = Object.getOwnPropertyDescriptor(value, 'preparation');
  if (preparation && (!Object.hasOwn(preparation, 'value') || typeof preparation.value !== 'boolean')) invalid();
  const renewal = renewalObservation(value);
  const expiresAt = Object.getOwnPropertyDescriptor(value, 'expiresAt');
  if (expiresAt && (!Object.hasOwn(expiresAt, 'value')
    || (expiresAt.value !== null && typeof expiresAt.value !== 'string'))) invalid();
  return { id, generation, holder: { sessionUuid, name },
    ...renewal,
    ...(expiresAt ? { expiresAt: expiresAt.value } : {}),
    ...(preparation?.value === true ? { preparation: true } : {}) };
}

function runMetadata(value) {
  if (value === null) return null;
  // Launch-attached run IDs permit 1000 JS code units; wait-attached IDs permit 200.
  const runId = textField(value, 'runId', 1000);
  const state = dataField(value, 'state');
  if (!RUN_STATES.has(state)) invalid();
  return { runId, state };
}

/**
 * Project selected stored coordination fields without visiting private task data.
 * Explicit null is distinct from missing data. This does not inspect a live run,
 * authorize an action, or provide a shared snapshot token for several requests.
 */
export function projectTaskMetadata(task, expected = {}) {
  try {
    const projectId = textField(task, 'projectId');
    const id = textField(task, 'id');
    if (projectId !== textField(expected, 'projectId') || id !== textField(expected, 'taskId')) invalid();
    const revision = dataField(task, 'revision');
    const state = dataField(task, 'state');
    if (!positiveInteger(revision) || !TASK_STATES.has(state)) invalid();
    const assignment = assignmentMetadata(dataField(task, 'assignment'));
    const run = runMetadata(dataField(task, 'run'));
    return { ok: true, schema: 'shift.task-metadata.v1', projectId, id, revision, state,
      ...coordinationMetadata(task), assignment, run };
  } catch {
    // Faulting selected descriptors are invalid data; never expose their errors.
    invalid();
  }
}
