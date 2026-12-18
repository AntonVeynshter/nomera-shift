import { fail } from './errors.mjs';

const invalid = () => fail('TASK_ACCEPTANCE_INVALID',
  'The task authority did not provide valid stored task acceptance.');
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const identifier = value => typeof value === 'string'
  && value.trim().length > 0 && value.length <= 200;

function dataField(object, key) {
  if (!record(object)) invalid();
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (!descriptor || !Object.hasOwn(descriptor, 'value')) invalid();
  return descriptor.value;
}

function put(object, key, value) {
  Object.defineProperty(object, key, { value, enumerable: true, writable: true, configurable: true });
}

// Copy only JSON data. Descriptor snapshots avoid ordinary getters and toJSON;
// reflective Proxy traps and engine resource limits are not a sandbox boundary.
function copyJSON(value) {
  const holder = Object.create(null);
  const ancestors = new Set();
  const stack = [{ value, parent: holder, key: 'value' }];
  while (stack.length) {
    const frame = stack.pop();
    if (frame.exit) {
      ancestors.delete(frame.value);
      continue;
    }
    const input = frame.value;
    if (input === null || typeof input === 'string' || typeof input === 'boolean'
      || (typeof input === 'number' && Number.isFinite(input))) {
      put(frame.parent, frame.key, input);
      continue;
    }
    if (typeof input !== 'object' || ancestors.has(input)) invalid();
    const array = Array.isArray(input);
    const prototype = Object.getPrototypeOf(input);
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null)
      invalid();
    const descriptors = Object.getOwnPropertyDescriptors(input);
    const keys = Reflect.ownKeys(descriptors);
    if (keys.some(key => typeof key !== 'string')) invalid();
    let children;
    if (array) {
      const length = descriptors.length;
      if (!length || !Object.hasOwn(length, 'value') || length.enumerable
        || !Number.isSafeInteger(length.value) || length.value < 0
        || keys.length !== length.value + 1) invalid();
      children = [];
      for (let index = 0; index < length.value; index++) {
        const key = String(index);
        const descriptor = descriptors[key];
        if (!Object.hasOwn(descriptors, key) || !Object.hasOwn(descriptor, 'value')
          || !descriptor.enumerable) invalid();
        children.push({ key, value: descriptor.value });
      }
    } else {
      children = keys.map(key => {
        const descriptor = descriptors[key];
        if (!Object.hasOwn(descriptor, 'value') || !descriptor.enumerable) invalid();
        return { key, value: descriptor.value };
      });
    }
    const output = array ? [] : Object.create(null);
    put(frame.parent, frame.key, output);
    ancestors.add(input);
    stack.push({ exit: true, value: input });
    // Reverse stack insertion visits and creates output properties in source order.
    for (let index = children.length - 1; index >= 0; index--)
      stack.push({ ...children[index], parent: output });
  }
  return holder.value;
}

/**
 * Return the complete stored acceptance envelope bound to one task revision.
 * Unrelated task fields are not inspected. This is content, not verification,
 * permission to open an artifact, a live snapshot lease, or an action authority.
 */
export function projectTaskAcceptance(task, expected = {}) {
  try {
    const projectId = dataField(task, 'projectId');
    const taskId = dataField(task, 'id');
    if (!identifier(projectId) || !identifier(taskId)
      || projectId !== dataField(expected, 'projectId')
      || taskId !== dataField(expected, 'taskId')) invalid();
    const revision = dataField(task, 'revision');
    if (!Number.isSafeInteger(revision) || revision <= 0) invalid();
    const acceptance = copyJSON(dataField(task, 'acceptance'));
    if (!record(acceptance)) invalid();
    const criterion = dataField(acceptance, 'criterion');
    if (typeof criterion === 'string'
      ? criterion.trim().length === 0 || criterion.length > 100000
      : !record(criterion) || Object.keys(criterion).length === 0) invalid();
    if (typeof dataField(acceptance, 'requiresAuthorAcceptance') !== 'boolean') invalid();
    return { schema: 'shift.task-acceptance.v1', projectId, taskId, revision, acceptance };
  } catch {
    // Never inspect or emit thrown metadata from selected authority descriptors.
    invalid();
  }
}
