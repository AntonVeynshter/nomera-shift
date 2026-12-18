import { fail } from './errors.mjs';

const invalid = () => fail('TASK_TEXT_INVALID',
  'The task authority did not provide valid stored task text.');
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

/**
 * Return only stored task text, bound to one task revision. Unrelated fields
 * are not inspected. Text is not an assignment or permission to act or open
 * referenced objects. Proxy reflection and engine resources are not sandboxed.
 */
export function projectTaskText(task, expected = {}) {
  try {
    const projectId = dataField(task, 'projectId');
    const taskId = dataField(task, 'id');
    if (!identifier(projectId) || !identifier(taskId)
      || projectId !== dataField(expected, 'projectId')
      || taskId !== dataField(expected, 'taskId')) invalid();
    const revision = dataField(task, 'revision');
    if (!Number.isSafeInteger(revision) || revision <= 0) invalid();
    const title = dataField(task, 'title');
    if (typeof title !== 'string' || title.trim().length === 0 || title.length > 10000) invalid();
    const nextAction = dataField(task, 'nextAction');
    if (typeof nextAction !== 'string') invalid();
    return { schema: 'shift.task-text.v1', projectId, taskId, revision, title, nextAction };
  } catch {
    // Never inspect or emit thrown metadata from selected authority descriptors.
    invalid();
  }
}
