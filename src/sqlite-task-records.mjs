import { createHash } from 'node:crypto';
import { fail } from './errors.mjs';
import { encodeSqlString } from './sqlite-utf8-strings.mjs';
import { legacySqliteText } from './sqlite-strings.mjs';

export const TASK_METADATA_LIMIT_BYTES = 1024 * 1024;
const CHECK_BUDGET = () => {};
const CHUNK_SIZE = 1000;
const ROW_COLUMNS = 'id,native_revision,json,comments_count,run_history_count';
const FIELDS = [
  { field: 'comments', table: 'task_comments', count: 'comments_count',
    idField: 'id', idColumn: 'comment_id', timeField: 'createdAt', timeColumn: 'created_at', msColumn: 'created_ms' },
  { field: 'runHistory', table: 'task_run_history', count: 'run_history_count',
    idField: 'runId', idColumn: 'run_id', timeField: 'archivedAt', timeColumn: 'archived_at', msColumn: 'archived_ms' },
];
const hash = value => createHash('sha256').update(value, 'utf8').digest('hex');
const stringOrNull = value => typeof value === 'string' ? value : null;

const schema = `
  ALTER TABLE tasks ADD COLUMN comments_count INTEGER;
  ALTER TABLE tasks ADD COLUMN run_history_count INTEGER;
  CREATE TABLE task_comments (
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    comment_id TEXT,
    created_at TEXT,
    created_ms INTEGER,
    json TEXT NOT NULL,
    json_bytes INTEGER NOT NULL,
    json_hash TEXT NOT NULL,
    PRIMARY KEY(task_id,ordinal)
  );
  CREATE INDEX task_comments_time ON task_comments(task_id,created_ms,ordinal);
  CREATE INDEX task_comments_id ON task_comments(task_id,comment_id,ordinal);
  CREATE TABLE task_run_history (
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    ordinal INTEGER NOT NULL,
    run_id TEXT,
    archived_at TEXT,
    archived_ms INTEGER,
    json TEXT NOT NULL,
    json_bytes INTEGER NOT NULL,
    json_hash TEXT NOT NULL,
    PRIMARY KEY(task_id,ordinal)
  );
  CREATE INDEX task_run_history_time ON task_run_history(task_id,archived_ms,ordinal);
  CREATE INDEX task_run_history_id ON task_run_history(run_id,task_id,ordinal);
`;

/**
 * Create the history layout on an empty new UTF-8 destination whose base tasks
 * table has only id/native_revision/json. Caller owns the transaction and sets
 * the final schema/codec markers after all import work. No legacy rows move here.
 */
export function createTaskRecordStorage(db, {
  error = fail, checkBudget = CHECK_BUDGET, beforeQuery = checkBudget,
} = {}) {
  beforeQuery();
  if (db.prepare('SELECT 1 AS found FROM tasks LIMIT 1').get() !== undefined) {
    error('NATIVE_STATE_CONFLICT', 'New task-history storage requires an empty destination.', {
      field: 'tasks',
    });
  }
  beforeQuery();
  db.exec(schema);
  checkBudget();
  return true;
}

function prepareChildren(values, definition, checkBudget) {
  const records = [];
  for (let ordinal = 0; ordinal < values.length; ordinal++) {
    checkBudget();
    // Array serialization represents holes/undefined values as null.
    const json = JSON.stringify(values[ordinal]) ?? 'null';
    const value = JSON.parse(json);
    const id = stringOrNull(value?.[definition.idField]);
    const at = stringOrNull(value?.[definition.timeField]);
    const milliseconds = at === null ? NaN : Date.parse(at);
    records.push({
      ordinal, id, at, milliseconds: Number.isFinite(milliseconds) ? milliseconds : null,
      json, bytes: Buffer.byteLength(json, 'utf8'), hash: hash(json),
    });
  }
  return records;
}

/**
 * Pure preparation: safe to use for every imported task before creating a target.
 * Detached arrays retain a null placeholder at their original property position.
 * Nullable counts distinguish those placeholders from actual null, absent or non-array values.
 */
export function prepareTaskRecord(task, { error = fail, checkBudget = CHECK_BUDGET } = {}) {
  checkBudget();
  const core = { ...task };
  const arrays = FIELDS.filter(({ field }) => Object.hasOwn(task, field) && Array.isArray(task[field]));
  for (const { field } of arrays) core[field] = null;
  const coreJSON = JSON.stringify(core);
  const bytes = Buffer.byteLength(coreJSON, 'utf8');
  if (bytes > TASK_METADATA_LIMIT_BYTES) {
    error('INVALID_INPUT', 'Task metadata exceeds the supported size after history separation.', {
      field: 'task.metadata', taskId: task.id, limitBytes: TASK_METADATA_LIMIT_BYTES, bytes,
    });
  }
  const prepared = { id: task.id, coreJSON, metadataBytes: bytes, comments: null, runHistory: null };
  for (const definition of arrays) {
    prepared[definition.field] = prepareChildren(task[definition.field], definition, checkBudget);
  }
  return prepared;
}

// This optional cache belongs to one connection and only seven fixed writer SQL strings.
function writeStatement(db, sql, writeStatements) {
  if (writeStatements === undefined) return db.prepare(sql);
  let statement = writeStatements.get(sql);
  if (statement === undefined) {
    statement = db.prepare(sql);
    writeStatements.set(sql, statement);
  }
  return statement;
}

function syncChildren(db, taskId, records, definition, checkBudget, beforeQuery, sqlString, writeStatements) {
  beforeQuery();
  const previous = new Map(writeStatement(db,
    `SELECT ordinal,json_bytes,json_hash FROM ${definition.table} WHERE task_id=?`,
    writeStatements,
  ).all(taskId).map(row => [row.ordinal, row]));
  let put = null;
  for (const record of records) {
    checkBudget();
    const old = previous.get(record.ordinal);
    if (!old || old.json_bytes !== record.bytes || old.json_hash !== record.hash) {
      beforeQuery();
      if (put === null) {
        put = writeStatement(db, `
          INSERT INTO ${definition.table}(
            task_id,ordinal,${definition.idColumn},${definition.timeColumn},${definition.msColumn},json,json_bytes,json_hash
          ) VALUES (?,?,?,?,?,?,?,?)
          ON CONFLICT(task_id,ordinal) DO UPDATE SET
            ${definition.idColumn}=excluded.${definition.idColumn},
            ${definition.timeColumn}=excluded.${definition.timeColumn},
            ${definition.msColumn}=excluded.${definition.msColumn},
            json=excluded.json,json_bytes=excluded.json_bytes,json_hash=excluded.json_hash
        `, writeStatements);
        beforeQuery();
      }
      put.run(taskId, record.ordinal,
        sqlString(record.id, `task.${definition.field}[${record.ordinal}].${definition.idField}`),
        record.at, record.milliseconds,
        record.json, record.bytes, record.hash);
    }
    previous.delete(record.ordinal);
  }
  let remove = null;
  for (const ordinal of previous.keys()) {
    beforeQuery();
    if (remove === null) {
      remove = writeStatement(db, `DELETE FROM ${definition.table} WHERE task_id=? AND ordinal=?`, writeStatements);
      beforeQuery();
    }
    remove.run(taskId, ordinal);
  }
}

/**
 * Caller owns the existing write transaction, revision/lease/capacity checks,
 * projection update, event and receipt. This helper neither commits nor closes.
 */
export function writeTaskRecord(db, prepared, nativeRevision, {
  error = fail, checkBudget = CHECK_BUDGET, beforeQuery = checkBudget, encodeKeys = true, writeStatements,
} = {}) {
  try {
    // Only the schema1 physical split writes legacy keys before codec conversion.
    const sqlString = encodeKeys
      ? (value, field) => encodeSqlString(value, { field, error })
      : legacySqliteText;
    const taskId = sqlString(prepared.id, 'task.id');
    beforeQuery();
    writeStatement(db, `
    INSERT INTO tasks(
      id,native_revision,json,comments_count,run_history_count
    ) VALUES (?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      native_revision=excluded.native_revision,json=excluded.json,
      comments_count=excluded.comments_count,run_history_count=excluded.run_history_count
  `, writeStatements).run(taskId, nativeRevision, prepared.coreJSON,
      prepared.comments?.length ?? null, prepared.runHistory?.length ?? null);
    for (const definition of FIELDS) {
      syncChildren(db, taskId, prepared[definition.field] ?? [], definition, checkBudget, beforeQuery, sqlString, writeStatements);
    }
  } catch (cause) {
    writeStatements?.clear();
    throw cause;
  }
}

/**
 * Explicit init/import only, already inside BEGIN IMMEDIATE. Reread the version
 * after acquiring that lock: an earlier open-time observation is not sufficient.
 * Engine sets the final schema version after split, codec and projection work succeed.
 * Any thrown error must roll back this DDL and every changed row together.
 */
export function migrateTaskRecords(db, {
  error = fail, checkBudget = CHECK_BUDGET, beforeQuery = checkBudget,
} = {}) {
  beforeQuery();
  const version = db.prepare("SELECT value FROM meta WHERE key='schemaVersion'").get()?.value;
  if (version === '2' || version === '3' || version === '4') return false;
  if (version !== '1') error('NATIVE_STATE_CONFLICT', 'Unsupported task storage version for explicit migration.');
  beforeQuery();
  db.exec(schema);
  const first = db.prepare('SELECT id,native_revision,json FROM tasks ORDER BY id LIMIT 16');
  const next = db.prepare('SELECT id,native_revision,json FROM tasks WHERE id>? ORDER BY id LIMIT 16');
  let after = null;
  for (;;) {
    beforeQuery();
    // Materialize a small batch before updating its rows; do not mutate under
    // an active iterator over the same table.
    const rows = after === null ? first.all() : next.all(after);
    if (rows.length === 0) break;
    for (const row of rows) {
      const task = JSON.parse(row.json);
      if (legacySqliteText(task.id) !== row.id) {
        error('NATIVE_STATE_CONFLICT', 'Stored task identity differs from its legacy row.', { taskId: task.id });
      }
      const prepared = prepareTaskRecord(task, { error, checkBudget });
      writeTaskRecord(db, prepared, row.native_revision, { checkBudget, beforeQuery, encodeKeys: false });
      after = row.id;
    }
  }
  return true;
}

function layout(row, task, definition, error) {
  const count = row[definition.count];
  if (count === null) return false;
  if (!Number.isSafeInteger(count) || count < 0
    || !Object.hasOwn(task, definition.field) || task[definition.field] !== null) {
    error('NATIVE_STATE_CONFLICT', 'Stored task history layout is inconsistent.', {
      taskId: task.id, field: definition.field,
    });
  }
  return true;
}

/**
 * Hydrate only the supplied rows, in their supplied order, inside the caller's
 * one read/write view. Whole JSON values and original property order survive.
 * Counts/ordinals detect incomplete child rows instead of fabricating an array.
 */
export function hydrateTaskRows(db, rows, {
  error = fail, checkBudget = CHECK_BUDGET, beforeQuery = checkBudget,
} = {}) {
  const entries = rows.map(row => {
    checkBudget();
    return { row, nativeRevision: row.native_revision, task: JSON.parse(row.json) };
  });
  for (const definition of FIELDS) {
    const detached = new Map();
    for (const entry of entries) {
      if (layout(entry.row, entry.task, definition, error)) {
        entry.task[definition.field] = [];
        // Parent and child rows share the same physical key, including during migration.
        detached.set(entry.row.id, entry);
      }
    }
    const ids = [...detached.keys()];
    for (let offset = 0; offset < ids.length; offset += CHUNK_SIZE) {
      beforeQuery();
      const chunk = ids.slice(offset, offset + CHUNK_SIZE);
      const parameters = chunk.map(() => '?').join(',');
      const children = db.prepare(`
        SELECT task_id,ordinal,json FROM ${definition.table}
        WHERE task_id IN (${parameters}) ORDER BY task_id,ordinal
      `).all(...chunk);
      for (const child of children) {
        checkBudget();
        const entry = detached.get(child.task_id);
        const values = entry.task[definition.field];
        if (child.ordinal !== values.length) {
          error('NATIVE_STATE_CONFLICT', 'Stored history ordinals are incomplete.', {
            taskId: entry.task.id, field: definition.field,
          });
        }
        values.push(JSON.parse(child.json));
      }
    }
    for (const entry of detached.values()) {
      if (entry.task[definition.field].length !== entry.row[definition.count]) {
        error('NATIVE_STATE_CONFLICT', 'Stored history count does not match the task.', {
          taskId: entry.task.id, field: definition.field,
        });
      }
    }
  }
  return entries.map(({ nativeRevision, task }) => ({ nativeRevision, task }));
}

/** Indexed complete records, requested order, duplicate IDs collapsed, missing IDs omitted. */
export function readTaskRecords(db, taskIds, {
  error = fail, checkBudget = CHECK_BUDGET, beforeQuery = checkBudget,
} = {}) {
  const ids = [...new Set(taskIds)], found = new Map();
  for (let offset = 0; offset < ids.length; offset += CHUNK_SIZE) {
    beforeQuery();
    const chunk = ids.slice(offset, offset + CHUNK_SIZE);
    const parameters = chunk.map(() => '?').join(',');
    const rows = db.prepare(`SELECT ${ROW_COLUMNS} FROM tasks WHERE id IN (${parameters})`)
      .all(...chunk.map((id, index) => encodeSqlString(id, {
        field: `taskIds[${offset + index}]`, error,
      })));
    for (const entry of hydrateTaskRows(db, rows, { error, checkBudget, beforeQuery })) found.set(entry.task.id, entry);
  }
  return ids.filter(id => found.has(id)).map(id => found.get(id));
}

/** Explicit complete snapshot/export; unlike policy/page reads this intentionally loads all history. */
export function readAllTaskRecords(db, {
  error = fail, checkBudget = CHECK_BUDGET, beforeQuery = checkBudget,
} = {}) {
  beforeQuery();
  const rows = db.prepare(`SELECT ${ROW_COLUMNS} FROM tasks ORDER BY id`).all();
  return hydrateTaskRows(db, rows, { error, checkBudget, beforeQuery });
}
