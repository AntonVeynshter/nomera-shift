import { createHash } from 'node:crypto';
import { fail } from './errors.mjs';

const SCHEMA = 'shift.task-inventory.v1';
const STATES = ['open', 'in_progress', 'waiting', 'blocked', 'awaiting_author', 'completed', 'cancelled'];
const STATE_SET = new Set(STATES);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const identifier = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 200;
const revision = value => typeof value === 'string' && value.length > 0;
const compareIds = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const sourceError = message => fail('INVENTORY_SOURCE_INVALID', message);
const pageError = message => fail('INVENTORY_PAGE_INVALID', message);
const digest = (domain, value) => createHash('sha256').update(domain).update('\0').update(value).digest('hex');

// The input is native-decoded JSON. Reject values JSON would silently discard.
// Canonicalization also makes object property insertion order irrelevant.
function canonical(value, ancestors = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (!Array.isArray(value) && !record(value)) sourceError('Inventory source must contain JSON values only.');
  if (ancestors.has(value)) sourceError('Inventory source must not contain cycles.');
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      const items = [];
      for (let index = 0; index < value.length; index++) {
        if (!Object.hasOwn(value, index)) sourceError('Inventory source must not contain sparse arrays.');
        items.push(canonical(value[index], ancestors));
      }
      return '[' + items.join(',') + ']';
    }
    if (Object.getOwnPropertySymbols(value).length) sourceError('Inventory source must contain JSON keys only.');
    return '{' + Object.keys(value).sort().map(key => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!Object.hasOwn(descriptor, 'value')) sourceError('Inventory source must contain data fields only.');
      return JSON.stringify(key) + ':' + canonical(descriptor.value, ancestors);
    }).join(',') + '}';
  } finally {
    ancestors.delete(value);
  }
}

const copyJSON = value => JSON.parse(canonical(value));

// Validate discovery inputs before callers open a project or invoke its helper.
// Only these explicit fields participate in matching; never search whole cards.
export function normalizeInventoryFilter(options = {}) {
  if (!record(options)) fail('INVENTORY_FILTER_INVALID', 'Task filters must be an object.');
  const filter = {};
  for (const key of ['literal', 'runId']) {
    if (options[key] === undefined) continue;
    const value = options[key];
    if (typeof value !== 'string' || !value.trim() || !value.isWellFormed()
      || Buffer.byteLength(value, 'utf8') > 200 || /[\u0000-\u001f\u007f-\u009f]/u.test(value)) {
      fail('INVENTORY_FILTER_INVALID', 'Task filters require nonblank text of at most 200 UTF-8 bytes without control characters.');
    }
    filter[key] = value;
  }
  if (options.state !== undefined) {
    if (!STATE_SET.has(options.state)) {
      fail('INVENTORY_FILTER_INVALID', 'State filter must name a supported task state.');
    }
    filter.state = options.state;
  }
  if (options.role !== undefined) {
    const value = options.role;
    if (!identifier(value) || value !== value.trim()) {
      fail('INVENTORY_FILTER_INVALID', 'Role filter requires a nonblank ID of at most 200 UTF-16 units without surrounding whitespace.');
    }
    filter.role = value;
  }
  if (options.resource !== undefined) {
    const value = options.resource;
    if (typeof value !== 'string' || value !== value.trim()
      || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(value)) {
      fail('INVENTORY_FILTER_INVALID', 'Resource filter requires a 1-128 character ASCII ID beginning with a letter or digit.');
    }
    filter.resource = value;
  }
  return filter;
}

export function taskRunMatch(task, runId) {
  if (runId === undefined) return null;
  const current = task.run?.runId === runId;
  const history = Array.isArray(task.runHistory) && task.runHistory.some(run => run?.runId === runId);
  return current && history ? 'current-and-history' : current ? 'current' : history ? 'history' : null;
}

/**
 * Project one already-decoded authority snapshot. This function performs no I/O.
 * Authority paths and native revision tokens participate in identity/digests,
 * but only complete task projections are returned to the caller.
 */
export function projectInventory(source, page = {}) {
  if (!record(page) || Object.keys(page).some(key => !['offset', 'limit', 'snapshotId', 'literal', 'runId', 'state', 'role', 'resource'].includes(key))) {
    pageError('Inventory page options must contain only offset, limit, snapshotId, literal, runId, state, role and resource.');
  }
  const filter = normalizeInventoryFilter(page);
  const filtered = Object.keys(filter).length > 0;
  const offset = page.offset === undefined ? 0 : page.offset;
  const limit = page.limit === undefined ? 25 : page.limit;
  if (!Number.isSafeInteger(offset) || offset < 0) pageError('offset must be a nonnegative safe integer.');
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) pageError('limit must be an integer from 1 to 100.');
  if (page.snapshotId !== undefined && (typeof page.snapshotId !== 'string' || !page.snapshotId.length)) {
    pageError('snapshotId must be a nonempty string.');
  }
  if (offset > 0 && page.snapshotId === undefined) {
    fail('INVENTORY_SNAPSHOT_REQUIRED', 'A later page requires the first page snapshotId.');
  }

  if (!record(source) || !identifier(source.projectId)
    || typeof source.authorityPath !== 'string' || !source.authorityPath.trim()
    || source.authorityPath.includes('\0')
    || !(source.tasks instanceof Map) || !(source.resources instanceof Map)) {
    sourceError('Inventory requires one project, authority and decoded task/resource maps.');
  }
  const ledger = copyJSON(source.ledger);
  if (!record(ledger) || !Number.isSafeInteger(ledger.seq) || ledger.seq < 0 || !revision(ledger.nativeRevision)) {
    sourceError('Inventory ledger is invalid.');
  }

  const tasks = [], resources = [];
  const taskIds = new Set(), resourceIds = new Set();
  const countsByState = Object.fromEntries(STATES.map(state => [state, 0]));
  for (const [key, original] of source.tasks) {
    const entry = copyJSON(original), task = entry?.task;
    if (!record(entry) || !record(task) || !identifier(key) || !identifier(task.id)) {
      sourceError('Inventory contains an invalid task identity.');
    }
    if (taskIds.has(task.id)) sourceError('Inventory contains duplicate task identities.');
    if (key !== task.id || task.projectId !== source.projectId
      || !Number.isSafeInteger(task.revision) || task.revision < 1 || !revision(entry.nativeRevision)) {
      sourceError('Inventory task identity, project or revision is invalid.');
    }
    if (!STATE_SET.has(task.state)) sourceError('Inventory contains an unknown task state.');
    taskIds.add(task.id);
    tasks.push(entry);
  }
  for (const [key, original] of source.resources) {
    const entry = copyJSON(original);
    if (!record(entry) || !identifier(key) || !identifier(entry.resourceId)
      || !record(entry.record) || !revision(entry.nativeRevision)) {
      sourceError('Inventory contains an invalid resource identity.');
    }
    if (resourceIds.has(entry.resourceId)) sourceError('Inventory contains duplicate resource identities.');
    if (key !== entry.resourceId || entry.record.resourceId !== entry.resourceId) {
      sourceError('Inventory resource identity is inconsistent.');
    }
    resourceIds.add(entry.resourceId);
    resources.push(entry);
  }
  tasks.sort((a, b) => compareIds(a.task.id, b.task.id));
  resources.sort((a, b) => compareIds(a.resourceId, b.resourceId));

  const authorityId = digest('shift.task-authority.v1', canonical({
    projectId: source.projectId, authorityPath: source.authorityPath,
  }));
  const sourceSnapshotId = digest('shift.task-inventory-source.v1', canonical({
    authorityId, projectId: source.projectId, tasks, resources, ledger,
  }));
  const snapshotId = filtered
    ? digest('shift.task-inventory-filter.v1', canonical({ sourceSnapshotId, filter }))
    : sourceSnapshotId;
  if (page.snapshotId !== undefined && page.snapshotId !== snapshotId) {
    fail('INVENTORY_SNAPSHOT_CHANGED', 'The supplied snapshotId does not match this authority snapshot.');
  }
  const matching = filtered ? tasks.filter(({ task }) =>
    (filter.literal === undefined || task.id.includes(filter.literal)
      || (typeof task.title === 'string' && task.title.includes(filter.literal)))
    && (filter.runId === undefined || taskRunMatch(task, filter.runId) !== null)
    && (filter.state === undefined || task.state === filter.state)
    && (filter.role === undefined || task.role === filter.role)
    && (filter.resource === undefined || task.resource === filter.resource)) : tasks;
  for (const { task } of matching) countsByState[task.state]++;
  if (offset > matching.length) pageError('offset is beyond the inventory.');
  const selected = matching.slice(offset, offset + limit).map(entry => entry.task);
  const next = offset + selected.length;
  return {
    schema: SCHEMA,
    projectId: source.projectId,
    authorityId,
    snapshotId,
    tasks: selected,
    total: matching.length,
    ...(filtered ? { filter, sourceTotal: tasks.length } : {}),
    offset,
    returned: selected.length,
    nextOffset: next < matching.length ? next : null,
    countsByState,
  };
}
