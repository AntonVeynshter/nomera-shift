import { createHash } from 'node:crypto';
import { fail } from './errors.mjs';
import { canonicalSqliteIdentity, encodeSqlString, SQL_STRING_CODEC_VERSION } from './sqlite-utf8-strings.mjs';

const SCHEMA = 'shift.task-history.v1';
const FIELDS = {
  comments: { table: 'task_comments', count: 'comments_count' },
  runHistory: { table: 'task_run_history', count: 'run_history_count' },
};
const PAGE_KEYS = new Set(['offset', 'limit', 'snapshotId', 'maxBytes']);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const digest = (domain, value, field, error) => createHash('sha256').update(domain).update('\0')
  .update(canonicalSqliteIdentity(value, { field, error })).digest('hex');

export function normalizeTaskHistoryPage(taskId, kind, page = {}, { error = fail } = {}) {
  const invalid = message => error('HISTORY_PAGE_INVALID', message);
  if (typeof taskId !== 'string' || !taskId.trim() || taskId.length > 200) {
    invalid('taskId must be a nonempty string of at most 200 characters.');
  }
  if (typeof kind !== 'string' || !Object.hasOwn(FIELDS, kind)) invalid('kind must be comments or runHistory.');
  if (!record(page) || Object.keys(page).some(key => !PAGE_KEYS.has(key))) {
    invalid('History page options contain an unsupported field or shape.');
  }
  const offset = page.offset === undefined ? 0 : page.offset;
  const limit = page.limit === undefined ? 25 : page.limit;
  const maxBytes = page.maxBytes === undefined ? 65536 : page.maxBytes;
  if (!Number.isSafeInteger(offset) || offset < 0) invalid('offset must be a nonnegative safe integer.');
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) invalid('limit must be an integer from 1 to 100.');
  if (!Number.isInteger(maxBytes) || maxBytes < 1024 || maxBytes > 1048576) {
    invalid('maxBytes must be an integer from 1024 to 1048576.');
  }
  if (page.snapshotId !== undefined && (typeof page.snapshotId !== 'string'
    || !page.snapshotId.length || Buffer.byteLength(page.snapshotId, 'utf8') > 512)) {
    invalid('snapshotId must be a nonempty string of at most 512 UTF-8 bytes.');
  }
  if (offset > 0 && page.snapshotId === undefined) {
    error('HISTORY_SNAPSHOT_REQUIRED', 'A later history page requires the first page snapshotId.');
  }
  return { offset, limit, maxBytes, ...(page.snapshotId === undefined ? {} : { snapshotId: page.snapshotId }) };
}

/**
 * Caller owns one existing SQLite view and the original operation budget.
 * Inspect bounded ordinal/length metadata first; retrieve only whole bodies
 * admitted by the complete response budget. Legacy non-arrays remain unknown.
 */
export function readSqliteTaskHistoryPage(db, {
  taskId, kind, page: input = {}, projectId, authorityPath,
}, { error = fail, checkBudget = () => {}, beforeQuery = checkBudget } = {}) {
  const page = normalizeTaskHistoryPage(taskId, kind, input, { error });
  const sqlTaskId = encodeSqlString(taskId, { field: 'taskId', error });
  const definition = FIELDS[kind];
  const conflict = message => error('NATIVE_STATE_CONFLICT', message, { taskId, kind });
  beforeQuery();
  const task = db.prepare(
    'SELECT id,native_revision,comments_count,run_history_count,'
    + 'json_extract(json,\'$.revision\') AS task_revision,json_type(json,?) AS field_type '
    + 'FROM tasks WHERE id=?',
  ).get('$.' + kind, sqlTaskId);
  if (!task) error('TASK_NOT_FOUND', 'Task not found.', { taskId });
  if (!Number.isSafeInteger(task.task_revision) || task.task_revision < 1
    || typeof task.native_revision !== 'string' || !/^-?\d+$/.test(task.native_revision)) {
    conflict('Stored task revision is invalid.');
  }
  const authorityId = digest('shift.task-authority.v1', { projectId, authorityPath }, 'history.authority', error);
  const snapshotId = digest('shift.sqlite-task-history.v1', {
    authorityId, projectId, taskId, kind, nativeRevision: task.native_revision,
    order: 'ordinal.v1', storageSchema: '5', stringCodecVersion: SQL_STRING_CODEC_VERSION,
  }, 'history.snapshot', error);
  if (page.snapshotId !== undefined && page.snapshotId !== snapshotId) {
    error('HISTORY_SNAPSHOT_CHANGED', 'The supplied snapshotId does not match this task history.');
  }
  const total = task[definition.count];
  if (total === null) {
    if (task.field_type === 'array') conflict('Stored history was not separated into child records.');
    const fieldState = task.field_type === null ? 'absent'
      : task.field_type === 'null' ? 'null' : 'non-array';
    error('HISTORY_FIELD_UNAVAILABLE', 'The stored history field is not an array.', { taskId, kind, fieldState });
  }
  if (!Number.isSafeInteger(total) || total < 0 || task.field_type !== 'null') {
    conflict('Stored task history layout is inconsistent.');
  }
  if (page.offset > total) error('HISTORY_PAGE_INVALID', 'offset is beyond the task history.');
  const base = {
    schema: SCHEMA, projectId, authorityId, taskId, taskRevision: task.task_revision, kind, snapshotId,
  };
  const envelope = (returned, items = []) => ({
    ...base, items, total, offset: page.offset, returned,
    nextOffset: page.offset + returned < total ? page.offset + returned : null,
  });
  const emptyBytes = Buffer.byteLength(JSON.stringify(envelope(0)), 'utf8');
  if (emptyBytes > page.maxBytes) {
    error('HISTORY_PAGE_BUDGET_EXCEEDED', 'History page metadata exceeds the selected budget.', {
      requiredBytes: emptyBytes, maxBytes: page.maxBytes,
    });
  }
  const expected = Math.min(page.limit, total - page.offset);
  if (!expected) return envelope(0);
  beforeQuery();
  const lengths = db.prepare(
    'SELECT ordinal,json_bytes FROM ' + definition.table
    + ' WHERE task_id=? AND ordinal>=? ORDER BY ordinal LIMIT ?',
  ).all(sqlTaskId, page.offset, expected);
  if (lengths.length !== expected) conflict('Stored history counts and rows disagree.');
  let returned = 0, bodyBytes = 0;
  for (const row of lengths) {
    checkBudget();
    if (row.ordinal !== page.offset + returned || !Number.isSafeInteger(row.json_bytes) || row.json_bytes < 1) {
      conflict('Stored history ordinals or lengths are invalid.');
    }
    const nextCount = returned + 1;
    const requiredBytes = Buffer.byteLength(JSON.stringify(envelope(nextCount)), 'utf8')
      + bodyBytes + row.json_bytes + nextCount - 1;
    if (requiredBytes > page.maxBytes) {
      if (!returned) {
        error('HISTORY_RECORD_TOO_LARGE', 'The next complete history record exceeds the selected page budget.', {
          taskId, kind, ordinal: row.ordinal, requiredBytes, maxBytes: page.maxBytes,
        });
      }
      break;
    }
    bodyBytes += row.json_bytes;
    returned = nextCount;
  }
  beforeQuery();
  const rows = db.prepare(
    'SELECT ordinal,json,json_bytes FROM ' + definition.table
    + ' WHERE task_id=? AND ordinal>=? AND ordinal<? ORDER BY ordinal',
  ).all(sqlTaskId, page.offset, page.offset + returned);
  if (rows.length !== returned) conflict('Selected history rows are incomplete.');
  const items = rows.map((row, index) => {
    checkBudget();
    if (row.ordinal !== page.offset + index || row.json_bytes !== Buffer.byteLength(row.json, 'utf8')) {
      conflict('Selected history bytes do not match their stored metadata.');
    }
    try { return JSON.parse(row.json); }
    catch { return conflict('Selected history contains invalid JSON.'); }
  });
  const result = envelope(returned, items);
  if (Buffer.byteLength(JSON.stringify(result), 'utf8') > page.maxBytes) {
    conflict('Selected history serialization exceeds its admitted size.');
  }
  return result;
}
