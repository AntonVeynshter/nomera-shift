import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fail } from './errors.mjs';
import { requireExecutionBudget } from './execution-context.mjs';
import { decodeSqlString, SQL_STRING_CODEC_KEY, SQL_STRING_CODEC_VERSION } from './sqlite-strings.mjs';

const FORMAT = 'shift.sqlite-export.v2';
const ROLE_HEADER = 'rolePolicyHeader';
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const digest = value => createHash('sha256').update(value, 'utf8').digest('hex');
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const HISTORY = [
  { field: 'comments', count: 'comments_count', table: 'task_comments',
    id: 'id', idColumn: 'comment_id', at: 'created_at', ms: 'created_ms' },
  { field: 'runHistory', count: 'run_history_count', table: 'task_run_history',
    id: 'runId', idColumn: 'run_id', at: 'archived_at', ms: 'archived_ms' },
];
const COLUMNS = {
  meta: [['key', 'TEXT', 1], ['value', 'TEXT', 0]],
  tasks: [['id', 'TEXT', 1], ['native_revision', 'TEXT', 0], ['json', 'TEXT', 0],
    ['comments_count', 'INTEGER', 0], ['run_history_count', 'INTEGER', 0]],
  resources: [['id', 'TEXT', 1], ['native_revision', 'TEXT', 0], ['json', 'TEXT', 0]],
  receipts: [['request_id', 'TEXT', 1], ['digest', 'TEXT', 0], ['operation', 'TEXT', 0],
    ['at', 'TEXT', 0], ['request_canonical', 'TEXT', 0], ['result_json', 'TEXT', 0]],
  role_policy_roles: [['role_id', 'TEXT', 1], ['json', 'TEXT', 0]],
};

function conflict(field, message) {
  fail('NATIVE_STATE_CONFLICT', message, { field });
}

function retainCleanup(primary, cleanup) {
  try {
    const previous = Array.isArray(primary.cleanupErrors) ? primary.cleanupErrors : [];
    Object.defineProperty(primary, 'cleanupErrors', {
      value: [...previous, cleanup], configurable: true,
    });
  } catch { /* Preserve the exact primary, including primitives and frozen errors. */ }
}

/**
 * Export only original schema3/4 UTF16-u4 authorities. The caller supplies its
 * existing execution context; this helper never creates or extends a deadline.
 * One read-only BEGIN view includes every authoritative row. No runtime writer,
 * projection, migration, checkpoint or schema-changing helper is imported.
 */
export function exportLegacySqlite({ dbPath, projectId, operationContext } = {}) {
  const check = () => requireExecutionBudget(operationContext);
  check();
  if (typeof dbPath !== 'string' || !dbPath.length || dbPath.includes('\0') || !dbPath.isWellFormed()) {
    fail('INVALID_INPUT', 'A legacy SQLite file path is required.', { field: 'dbPath' });
  }
  if (typeof projectId !== 'string' || !projectId.length) {
    fail('INVALID_INPUT', 'The original project identity is required.', { field: 'projectId' });
  }
  let stat;
  try { stat = fs.statSync(dbPath); }
  catch (cause) {
    if (cause.code === 'ENOENT') fail('NOT_INITIALIZED', 'The legacy SQLite file does not exist.', { field: 'dbPath' });
    throw cause;
  }
  if (!stat.isFile()) fail('MIGRATION_REQUIRED', 'Legacy export requires an existing SQLite file.', { field: 'dbPath' });

  let db = null, failed = false, primary, output;
  try {
    check();
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 0, allowExtension: false });
    check();
    db.exec('BEGIN');

    function statement(sql) {
      check();
      const value = db.prepare(sql);
      value.setReadBigInts(true);
      return value;
    }
    function one(sql, parameters = []) {
      const value = statement(sql);
      check();
      const row = value.get(...parameters);
      check();
      return row;
    }
    function each(sql, parameters, visit) {
      const value = statement(sql);
      check();
      const iterator = value.iterate(...parameters);
      let complete = false, rejected = false, original;
      try {
        for (;;) {
          check();
          const next = iterator.next();
          if (next.done) { complete = true; break; }
          check();
          visit(next.value);
        }
      } catch (cause) {
        rejected = true; original = cause;
        throw cause;
      } finally {
        if (!complete) {
          try { iterator.return(); }
          catch (cleanup) {
            if (!rejected) throw cleanup;
            retainCleanup(original, cleanup);
          }
        }
      }
    }
    function text(value, field) {
      if (typeof value !== 'string') conflict(field, 'A stored text value is required.');
      return value;
    }
    function decoded(value, field, nullable = false) {
      if (value === null && nullable) return null;
      if (typeof value !== 'string') conflict(field, 'A stored encoded identity is required.');
      return decodeSqlString(value, { error: (_code, message) => conflict(field, message) });
    }
    function uint(value, field) {
      if (typeof value !== 'bigint' || value < 0n || value > MAX_SAFE) {
        conflict(field, 'A stored nonnegative safe integer is required.');
      }
      return Number(value);
    }
    function json(value, field) {
      check();
      text(value, field);
      let parsed;
      try { parsed = JSON.parse(value); }
      catch { conflict(field, 'Stored JSON cannot be parsed.'); }
      check();
      return parsed;
    }
    const tables = new Map();
    each("SELECT name,type,sql FROM sqlite_schema WHERE type IN ('table','view')", [], row => {
      tables.set(row.name, row);
    });
    function columns(table, expected) {
      const found = tables.get(table);
      if (found?.type !== 'table' || typeof found.sql !== 'string' || !/^\s*CREATE\s+TABLE\b/i.test(found.sql)) {
        conflict(table, 'A required ordinary legacy table is missing or has another kind.');
      }
      const actual = [];
      each('PRAGMA main.table_xinfo(' + table + ')', [], row => actual.push(row));
      if (actual.length !== expected.length || actual.some((row, index) => {
        const [name, type, pk] = expected[index];
        return row.name !== name || row.type.toUpperCase() !== type
          || row.pk !== BigInt(pk) || row.hidden !== 0n;
      })) conflict(table, 'The legacy table columns or primary key differ from the supported layout.');
    }
    columns('meta', COLUMNS.meta);
    const metadata = key => one('SELECT value FROM meta WHERE key=?', [key])?.value;
    const schema = metadata('schemaVersion');
    if (schema === '1' || schema === '2') {
      fail('MIGRATION_REQUIRED', 'This read-only exporter supports lossless legacy schemas 3 and 4 only.', {
        field: 'schemaVersion', schemaVersion: schema,
      });
    }
    if (schema !== '3' && schema !== '4') conflict('schemaVersion', 'Unsupported legacy SQLite schema version.');
    if (metadata(SQL_STRING_CODEC_KEY) !== SQL_STRING_CODEC_VERSION) {
      conflict(SQL_STRING_CODEC_KEY, 'The original UTF16-u4 codec marker is required.');
    }
    if (decoded(metadata('projectId'), 'meta.projectId') !== projectId) {
      fail('PROJECT_MISMATCH', 'The legacy SQLite project identity differs.', { field: 'projectId' });
    }
    if (tables.has('events_role_policy_v4')) conflict('events_role_policy_v4', 'An incomplete legacy layout is present.');
    for (const table of ['tasks', 'resources', 'receipts']) columns(table, COLUMNS[table]);
    columns('events', [
      ['seq', 'INTEGER', 1], ['task_id', 'TEXT', 0], ['request_id', 'TEXT', 0],
      ...(schema === '4' ? [['subject_kind', 'TEXT', 0]] : []), ['json', 'TEXT', 0],
    ]);
    for (const definition of HISTORY) {
      columns(definition.table, [
        ['task_id', 'TEXT', 1], ['ordinal', 'INTEGER', 2], [definition.idColumn, 'TEXT', 0],
        [definition.at, 'TEXT', 0], [definition.ms, 'INTEGER', 0], ['json', 'TEXT', 0],
        ['json_bytes', 'INTEGER', 0], ['json_hash', 'TEXT', 0],
      ]);
    }

    const ledger = json(metadata('ledger'), 'meta.ledger');
    if (!record(ledger) || !Number.isSafeInteger(ledger.seq) || ledger.seq < 0
      || typeof ledger.nativeRevision !== 'string' || !/^-?\d+$/.test(ledger.nativeRevision)) {
      conflict('meta.ledger', 'The original ledger metadata is invalid.');
    }

    const tasks = [], taskRows = new Map();
    each('SELECT id,native_revision,json,comments_count,run_history_count FROM tasks ORDER BY id', [], row => {
      const id = decoded(row.id, 'tasks.id'), task = json(row.json, 'tasks.json');
      if (!record(task) || task.id !== id || task.projectId !== projectId || taskRows.has(row.id)) {
        conflict('tasks.json', 'The original task identity or project differs from its stored row.');
      }
      const entry = { nativeRevision: text(row.native_revision, 'tasks.native_revision'), task };
      const counts = {};
      for (const definition of HISTORY) {
        const count = row[definition.count];
        if (count === null) {
          if (Array.isArray(task[definition.field])) {
            conflict('tasks.' + definition.count, 'An array is not represented by a detached history count.');
          }
          counts[definition.field] = null;
        } else {
          counts[definition.field] = uint(count, 'tasks.' + definition.count);
          if (!Object.hasOwn(task, definition.field) || task[definition.field] !== null) {
            conflict('tasks.' + definition.field, 'A detached history requires its original null placeholder.');
          }
          task[definition.field] = [];
        }
      }
      taskRows.set(row.id, { entry, counts });
      tasks.push(entry);
    });
    for (const definition of HISTORY) {
      each('SELECT task_id,ordinal,' + definition.idColumn + ',json,json_bytes,json_hash FROM '
        + definition.table + ' ORDER BY task_id,ordinal', [], row => {
        const parent = taskRows.get(row.task_id);
        if (!parent || parent.counts[definition.field] === null) {
          conflict(definition.table + '.task_id', 'A history row has no corresponding detached parent array.');
        }
        const values = parent.entry.task[definition.field];
        const ordinal = uint(row.ordinal, definition.table + '.ordinal');
        if (ordinal !== values.length || ordinal >= parent.counts[definition.field]) {
          conflict(definition.table + '.ordinal', 'Stored history ordinals do not match the original count.');
        }
        const raw = text(row.json, definition.table + '.json');
        const bytes = uint(row.json_bytes, definition.table + '.json_bytes');
        if (bytes !== Buffer.byteLength(raw, 'utf8')) {
          conflict(definition.table + '.json_bytes', 'The original history byte length does not match.');
        }
        if (row.json_hash !== digest(raw)) {
          conflict(definition.table + '.json_hash', 'The original history SHA-256 does not match.');
        }
        const value = json(raw, definition.table + '.json');
        const expectedId = typeof value?.[definition.id] === 'string' ? value[definition.id] : null;
        if (decoded(row[definition.idColumn], definition.table + '.' + definition.idColumn, true) !== expectedId) {
          conflict(definition.table + '.' + definition.idColumn, 'A history identity differs from its original JSON.');
        }
        values.push(value);
      });
      for (const { entry, counts } of taskRows.values()) {
        check();
        if (counts[definition.field] !== null && entry.task[definition.field].length !== counts[definition.field]) {
          conflict('tasks.' + definition.count, 'The original history row count is incomplete.');
        }
      }
    }

    const resources = [];
    each('SELECT id,native_revision,json FROM resources ORDER BY id', [], row => {
      resources.push({
        resourceId: decoded(row.id, 'resources.id'),
        nativeRevision: text(row.native_revision, 'resources.native_revision'),
        record: json(row.json, 'resources.json'),
      });
    });

    const headerText = metadata(ROLE_HEADER);
    let header = null;
    const roles = [];
    if (schema === '3') {
      if (headerText !== undefined || tables.has('role_policy_roles')) {
        conflict(ROLE_HEADER, 'Schema3 cannot contain a partially installed role policy.');
      }
    } else {
      columns('role_policy_roles', COLUMNS.role_policy_roles);
      if (headerText !== undefined) {
        header = json(headerText, 'rolePolicy.header');
        if (!record(header) || !Number.isSafeInteger(header.revision) || header.revision < 1
          || !Number.isSafeInteger(header.roleCount) || header.roleCount < 0) {
          conflict('rolePolicy.header', 'The original role-policy header revision or count is invalid.');
        }
        for (const field of ['coordinatorSessionUuids', 'preparationClaimRoleIds']) {
          const values = header[field];
          if (!Array.isArray(values) || values.length > 256 || values.some(value => typeof value !== 'string')
            || new Set(values).size !== values.length) {
            conflict('rolePolicy.header.' + field, 'The original policy settings must be bounded distinct string lists.');
          }
        }
      }
      each('SELECT role_id,json FROM role_policy_roles ORDER BY role_id', [], row => {
        const id = decoded(row.role_id, 'role_policy_roles.role_id');
        const role = json(row.json, 'role_policy_roles.json');
        if (!record(role) || role.id !== id || !id.length || id.length > 200 || id.trim() !== id) {
          conflict('role_policy_roles.role_id', 'An original role row has an inconsistent identity.');
        }
        roles.push(role);
      });
      if (roles.length !== (header?.roleCount ?? 0)) {
        conflict('rolePolicy.header.roleCount', 'The original role count disagrees with its header or unknown policy.');
      }
    }
    const rolePolicy = { projectId, header, roles };

    const events = [], eventRequests = new Set();
    each('SELECT seq,task_id,request_id,' + (schema === '4' ? 'subject_kind,' : '') + 'json FROM events ORDER BY seq', [], row => {
      const seq = uint(row.seq, 'events.seq');
      const requestId = decoded(row.request_id, 'events.request_id');
      const event = json(row.json, 'events.json');
      const kind = schema === '3' ? 'task' : row.subject_kind;
      const jsonKind = record(event) && Object.hasOwn(event, 'subjectKind') ? event.subjectKind : 'task';
      if (!record(event) || event.seq !== seq || event.projectId !== projectId
        || event.details?.requestId !== requestId || eventRequests.has(requestId)
        || (kind !== 'task' && kind !== 'role_policy') || jsonKind !== kind) {
        conflict('events.json', 'An original event disagrees with its journal identity or subject.');
      }
      const taskId = decoded(row.task_id, 'events.task_id', kind === 'role_policy');
      if (kind === 'task' ? event.taskId !== taskId : taskId !== null || event.taskId !== null || header === null) {
        conflict('events.task_id', 'An original event has an inconsistent task or role-policy authority.');
      }
      eventRequests.add(requestId);
      events.push(event);
    });
    const receipts = [];
    each('SELECT request_id,digest,operation,at,request_canonical,result_json FROM receipts ORDER BY request_id', [], row => {
      const canonical = text(row.request_canonical, 'receipts.request_canonical');
      if (digest(canonical) !== row.digest) {
        conflict('receipts.request_canonical', 'The receipt digest does not match its exact original canonical text.');
      }
      const operation = text(row.operation, 'receipts.operation');
      if (operation === 'role_policy_update' && header === null) {
        conflict('rolePolicy.header', 'An original policy receipt requires a known role policy.');
      }
      receipts.push({
        requestId: decoded(row.request_id, 'receipts.request_id'), digest: row.digest,
        operation, at: text(row.at, 'receipts.at'),
        request: json(canonical, 'receipts.request_canonical'), result: json(row.result_json, 'receipts.result_json'),
        requestCanonical: canonical,
      });
    });
    output = { format: FORMAT, projectId, tasks, resources, ledger, rolePolicy, events, receipts };
    check();
  } catch (cause) {
    failed = true; primary = cause;
    throw cause;
  } finally {
    const cleanup = [];
    if (db !== null) {
      try { if (db.isTransaction) db.exec('ROLLBACK'); }
      catch (cause) { cleanup.push(cause); }
      try { db.close(); }
      catch (cause) { cleanup.push(cause); }
    }
    if (cleanup.length) {
      if (failed) for (const cause of cleanup) retainCleanup(primary, cause);
      else throw cleanup.length === 1 ? cleanup[0] : new AggregateError(cleanup, 'Legacy export cleanup failed.');
    }
  }
  check();
  return output;
}
