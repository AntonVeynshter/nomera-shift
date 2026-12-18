import { createHash } from 'node:crypto';
import { fail } from './errors.mjs';
import { normalizeInventoryFilter } from './inventory.mjs';
import { canonicalSqliteIdentity, SQL_STRING_CODEC_VERSION } from './sqlite-utf8-strings.mjs';

const SCHEMA = 'shift.task-inventory.v1';
const BASE_PAGE_KEYS = new Set(['offset', 'limit', 'snapshotId', 'literal', 'runId', 'state', 'role', 'resource']);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const pageError = message => fail('INVENTORY_PAGE_INVALID', message);
const sourceError = message => fail('INVENTORY_SOURCE_INVALID', message);
const digest = (domain, value, field) => createHash('sha256').update(domain).update('\0')
  .update(canonicalSqliteIdentity(value, { field })).digest('hex');

/** Keep domain filter normalization in M02; admit paging before opening storage. */
export function normalizeSqliteInventoryPage(page = {}) {
  if (!record(page)) pageError('Inventory page options must be an object.');
  if (Object.keys(page).some(key => !BASE_PAGE_KEYS.has(key))) {
    pageError('Inventory page options contain an unsupported field.');
  }
  const filter = normalizeInventoryFilter(page);
  const offset = page.offset === undefined ? 0 : page.offset;
  const limit = page.limit === undefined ? 25 : page.limit;
  if (!Number.isSafeInteger(offset) || offset < 0) pageError('offset must be a nonnegative safe integer.');
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) pageError('limit must be an integer from 1 to 100.');
  if (page.snapshotId !== undefined && (typeof page.snapshotId !== 'string' || !page.snapshotId.length
    || Buffer.byteLength(page.snapshotId, 'utf8') > 512)) {
    pageError('snapshotId must be a nonempty string of at most 512 UTF-8 bytes.');
  }
  if (offset > 0 && page.snapshotId === undefined) {
    fail('INVENTORY_SNAPSHOT_REQUIRED', 'A later page requires the first page snapshotId.');
  }
  return { offset, limit, filter, ...(page.snapshotId === undefined ? {} : { snapshotId: page.snapshotId }) };
}

/** An opaque token binds the authoritative ledger, query and Unicode code-point order. */
export function sqliteInventoryIdentity({ projectId, authorityPath, ledger }, filter = {}) {
  if (typeof projectId !== 'string' || !projectId.trim() || projectId.length > 200
    || typeof authorityPath !== 'string' || !authorityPath.trim() || authorityPath.includes('\0')
    || !record(ledger) || !Number.isSafeInteger(ledger.seq) || ledger.seq < 0
    || typeof ledger.nativeRevision !== 'string' || !ledger.nativeRevision.length) {
    sourceError('Inventory authority or ledger is invalid.');
  }
  // Preserve the existing authority identity. Snapshot construction changes its
  // domain because the durable ledger now replaces full historical-body hashing.
  const authorityId = digest('shift.task-authority.v1', { projectId, authorityPath }, 'inventory.authority');
  const snapshotId = digest('shift.sqlite-task-inventory.v1', {
    authorityId, projectId, ledger, filter, order: 'unicode-code-points.v1', projection: '3',
    storageSchema: '5', stringCodecVersion: SQL_STRING_CODEC_VERSION,
  }, 'inventory.snapshot');
  return { authorityId, snapshotId };
}

/** Preserve inventory error identity when refusing a cursor inside the read transaction. */
export function assertSqliteInventorySnapshot(authority, page) {
  const identity = sqliteInventoryIdentity(authority, page.filter);
  if (page.snapshotId !== undefined && page.snapshotId !== identity.snapshotId) {
    fail('INVENTORY_SNAPSHOT_CHANGED', 'The supplied snapshotId does not match this authority snapshot.');
  }
  return identity;
}

/** Format selected complete records or the explicitly requested list metadata. */
export function projectSqliteInventory(data, authority, page, states) {
  const { authorityId, snapshotId } = assertSqliteInventorySnapshot({ ...authority, ledger: data.ledger }, page);
  if (!Array.isArray(data.tasks) || (page.all ? data.tasks.length !== data.total : data.tasks.length > page.limit)
    || !Number.isSafeInteger(data.total) || data.total < 0
    || !Number.isSafeInteger(data.sourceTotal) || data.sourceTotal < data.total
    || !record(data.countsByState)) sourceError('The inventory query returned an invalid page.');
  if (page.offset > data.total) pageError('offset is beyond the inventory.');
  const stateSet = new Set(states);
  for (const [state, count] of Object.entries(data.countsByState)) {
    if (!Number.isSafeInteger(count) || count < 0 || (!stateSet.has(state) && count !== 0)) {
      sourceError('Inventory contains an unknown state or invalid count.');
    }
  }
  const countsByState = Object.fromEntries(states.map(state => [state, data.countsByState[state] ?? 0]));
  if (Object.values(countsByState).reduce((sum, value) => sum + value, 0) !== data.total) {
    sourceError('Inventory state counts do not match its selected scope.');
  }
  for (const task of data.tasks) {
    if (!record(task) || typeof task.id !== 'string' || !task.id.trim() || task.id.length > 200
      || task.projectId !== authority.projectId || !Number.isSafeInteger(task.revision) || task.revision < 1
      || !stateSet.has(task.state)) sourceError('Inventory contains an invalid selected task.');
  }
  const next = page.offset + data.tasks.length;
  return {
    schema: SCHEMA, projectId: authority.projectId, authorityId, snapshotId,
    tasks: data.tasks, total: data.total,
    ...(data.runMatches === undefined ? {} : { runMatches: data.runMatches }),
    ...(Object.keys(page.filter).length ? { filter: page.filter, sourceTotal: data.sourceTotal } : {}),
    offset: page.offset, returned: data.tasks.length,
    nextOffset: next < data.total ? next : null, countsByState,
  };
}
