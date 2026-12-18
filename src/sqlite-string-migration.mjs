import { randomUUID } from 'node:crypto';
import { fail } from './errors.mjs';
import {
  encodeSqlString, legacySqliteText, SQL_STRING_CODEC_KEY, SQL_STRING_CODEC_VERSION,
} from './sqlite-strings.mjs';

const NOOP = () => {};
const REQUIRED = ['meta', 'tasks', 'resources', 'events', 'receipts', 'task_comments', 'task_run_history'];
const KEY_COLUMNS = [
  ['tasks', ['id']],
  ['resources', ['id']],
  ['receipts', ['request_id']],
  ['events', ['task_id', 'request_id']],
  ['task_comments', ['task_id', 'comment_id']],
  ['task_run_history', ['task_id', 'run_id']],
];
const DERIVED_KEYS = [
  ['task_meta', ['task_id', 'role', 'resource', 'title']],
  ['task_run_membership', ['task_id', 'run_id']],
  ['task_dependencies', ['task_id', 'dependency_id']],
];

function options(error, checkBudget, beforeQuery) {
  return { error, checkBudget, beforeQuery, statements: new Map() };
}

function statement(db, sql, o) {
  let prepared = o.statements.get(sql);
  if (!prepared) {
    prepared = db.prepare(sql);
    o.statements.set(sql, prepared);
  }
  return prepared;
}

function one(db, sql, args, o) {
  o.beforeQuery();
  return statement(db, sql, o).get(...args);
}

function many(db, sql, args, o) {
  o.beforeQuery();
  return statement(db, sql, o).all(...args);
}

function write(db, sql, args, o) {
  o.beforeQuery();
  return statement(db, sql, o).run(...args);
}

// Rowid remains unchanged by all key updates. Text casts avoid lossy JS numbers
// for a historical rowid outside Number's exact integer range.
function eachRow(db, table, columns, visit, o, limit = 16) {
  const projection = 'CAST(rowid AS TEXT) AS migration_rowid,' + columns;
  let after = null;
  for (;;) {
    const rows = after === null
      ? many(db, `SELECT ${projection} FROM ${table} ORDER BY rowid LIMIT ${limit}`, [], o)
      : many(db, `SELECT ${projection} FROM ${table} WHERE rowid>CAST(? AS INTEGER) ORDER BY rowid LIMIT ${limit}`, [after], o);
    if (rows.length === 0) return;
    for (const row of rows) {
      o.checkBudget();
      visit(row);
    }
    after = rows.at(-1).migration_rowid;
  }
}

function json(text, field, o) {
  if (typeof text !== 'string') {
    o.error('MIGRATION_REQUIRED', 'A preserved JSON identity source is missing.', { field });
  }
  try { return JSON.parse(text); }
  catch (cause) {
    if (cause instanceof SyntaxError) {
      o.error('MIGRATION_REQUIRED', 'A preserved JSON identity source cannot be read.', { field });
    }
    throw cause;
  }
}

function original(value, field, o) {
  if (typeof value !== 'string') {
    o.error('MIGRATION_REQUIRED', 'An original string identity is unavailable.', { field });
  }
  return value;
}

function sameLegacy(value, stored, field, o) {
  original(value, field, o);
  if (typeof stored !== 'string' || legacySqliteText(value) !== stored) {
    o.error('NATIVE_STATE_CONFLICT', 'An original identity does not match its historical SQLite key.', { field });
  }
  return value;
}

function sameProject(value, projectId, field, o) {
  original(value, field, o);
  if (value !== projectId) {
    o.error('NATIVE_STATE_CONFLICT', 'Preserved project identities disagree.', { field });
  }
  return 1;
}

function codecState(db, projectId, o) {
  original(projectId, 'projectId', o);
  const marker = one(db, 'SELECT value FROM meta WHERE key=?', [SQL_STRING_CODEC_KEY], o)?.value;
  if (marker !== undefined && marker !== SQL_STRING_CODEC_VERSION) {
    o.error('NATIVE_STATE_CONFLICT', 'Unsupported SQLite string codec version.');
  }
  const storedProject = one(db, "SELECT value FROM meta WHERE key='projectId'", [], o)?.value;
  if (marker === SQL_STRING_CODEC_VERSION) {
    if (storedProject !== encodeSqlString(projectId)) {
      o.error('PROJECT_MISMATCH', 'SQLite database identity differs.');
    }
    return { converted: true, storedProject };
  }
  return { converted: false, storedProject };
}

function projectNeedsEvidence(storedProject, projectId, o) {
  // Literal U+FFFD can also represent a lost UTF-16 unit; raw equality is not proof.
  if (storedProject === projectId && !storedProject.includes('\ufffd')) return false;
  if (storedProject !== legacySqliteText(projectId)) {
    o.error('PROJECT_MISMATCH', 'SQLite database identity differs.');
  }
  return true;
}

function projectEvidence(db, projectId, o) {
  let found = 0;
  eachRow(db, 'tasks', 'json', row => {
    const task = json(row.json, 'tasks.json', o);
    found += sameProject(task?.projectId, projectId, 'tasks.json.projectId', o);
  }, o);
  eachRow(db, 'events', 'json', row => {
    const event = json(row.json, 'events.json', o);
    found += sameProject(event?.projectId, projectId, 'events.json.projectId', o);
  }, o);
  eachRow(db, 'receipts', 'request_canonical,result_json', row => {
    const request = json(row.request_canonical, 'receipts.request_canonical', o);
    const result = json(row.result_json, 'receipts.result_json', o);
    found += sameProject(request?.projectId, projectId, 'receipts.request.projectId', o);
    found += sameProject(result?.task?.projectId, projectId, 'receipts.result.task.projectId', o);
  }, o);
  return found;
}

/**
 * Read-only explicit-open gate, before journal-mode changes. A lossy old project
 * value needs matching preserved original JSON evidence. Empty old authorities
 * cannot establish which original UTF-16 project identity was lost.
 */
export function assertLegacyProjectIdentity(db, {
  projectId, error = fail, checkBudget = NOOP, beforeQuery = checkBudget,
} = {}) {
  const o = options(error, checkBudget, beforeQuery);
  const state = codecState(db, projectId, o);
  if (state.converted || !projectNeedsEvidence(state.storedProject, projectId, o)) return true;
  if (projectEvidence(db, projectId, o) === 0) {
    error('MIGRATION_REQUIRED', 'The original project identity cannot be recovered from this empty authority.');
  }
  return true;
}

function validateOriginals(db, projectId, o) {
  let evidence = 0;
  eachRow(db, 'tasks', 'id,json', row => {
    const task = json(row.json, 'tasks.json', o);
    sameLegacy(task?.id, row.id, 'tasks.id', o);
    evidence += sameProject(task?.projectId, projectId, 'tasks.json.projectId', o);
  }, o);
  eachRow(db, 'resources', 'id,json', row => {
    const resource = json(row.json, 'resources.json', o);
    sameLegacy(resource?.resourceId, row.id, 'resources.id', o);
  }, o);
  eachRow(db, 'events', 'task_id,request_id,json', row => {
    const event = json(row.json, 'events.json', o);
    const taskId = sameLegacy(event?.taskId, row.task_id, 'events.task_id', o);
    const requestId = sameLegacy(event?.details?.requestId, row.request_id, 'events.request_id', o);
    evidence += sameProject(event?.projectId, projectId, 'events.json.projectId', o);
    const parent = one(db, 'SELECT json FROM tasks WHERE id=?', [row.task_id], o);
    const task = json(parent?.json, 'events.task original', o);
    if (task?.id !== taskId) {
      o.error('NATIVE_STATE_CONFLICT', 'An event refers to a different original task behind the same legacy key.');
    }
    const receiptRow = one(db, 'SELECT result_json FROM receipts WHERE request_id=?', [row.request_id], o);
    const result = json(receiptRow?.result_json, 'events.receipt original', o);
    if (result?.requestId !== requestId || result?.task?.id !== taskId) {
      o.error('NATIVE_STATE_CONFLICT', 'An event and its preserved receipt disagree on original identities.');
    }
  }, o);
  eachRow(db, 'receipts', 'request_id,request_canonical,result_json', row => {
    const result = json(row.result_json, 'receipts.result_json', o);
    const request = json(row.request_canonical, 'receipts.request_canonical', o);
    const requestId = sameLegacy(result?.requestId, row.request_id, 'receipts.request_id', o);
    evidence += sameProject(request?.projectId, projectId, 'receipts.request.projectId', o);
    evidence += sameProject(result?.task?.projectId, projectId, 'receipts.result.task.projectId', o);
    const eventRow = one(db, 'SELECT task_id,json FROM events WHERE request_id=?', [row.request_id], o);
    const event = json(eventRow?.json, 'receipts.event original', o);
    if (event?.details?.requestId !== requestId || event?.taskId !== result?.task?.id) {
      o.error('NATIVE_STATE_CONFLICT', 'A receipt and its preserved event disagree on original identities.');
    }
  }, o);
  for (const [table, column, field] of [
    ['task_comments', 'comment_id', 'id'],
    ['task_run_history', 'run_id', 'runId'],
  ]) {
    eachRow(db, table, `task_id,${column},json`, row => {
      const parent = one(db, 'SELECT id FROM tasks WHERE id=?', [row.task_id], o);
      if (!parent) o.error('MIGRATION_REQUIRED', 'A history row has no preserved parent task.', { table });
      const value = json(row.json, table + '.json', o);
      const id = typeof value?.[field] === 'string' ? value[field] : null;
      const expected = id === null ? null : legacySqliteText(id);
      if (row[column] !== expected) {
        o.error('NATIVE_STATE_CONFLICT', 'A history identity index disagrees with its preserved JSON.', { table, field });
      }
    }, o);
  }
  return evidence;
}

function choosePrefix(db, tables, o) {
  for (let attempt = 0; attempt < 16; attempt++) {
    o.checkBudget();
    const prefix = '__shift_u4_stage_' + randomUUID().replaceAll('-', '') + '_';
    let used = false;
    for (const [table, columns] of [...KEY_COLUMNS, ...DERIVED_KEYS]) {
      if (!tables.has(table)) continue;
      const where = columns.map(column => column + ' GLOB ?').join(' OR ');
      if (one(db, `SELECT 1 FROM ${table} WHERE ${where} LIMIT 1`, columns.map(() => prefix + '*'), o)) {
        used = true;
        break;
      }
    }
    if (!used && !one(db, "SELECT 1 FROM meta WHERE key='projectId' AND value GLOB ?", [prefix + '*'], o)) {
      return prefix;
    }
  }
  o.error('MIGRATION_REQUIRED', 'A disjoint temporary key namespace could not be selected.');
}

function stageDomainKeys(db, prefix, o) {
  eachRow(db, 'tasks', 'id,json', row => {
    const task = json(row.json, 'tasks.json', o);
    const next = prefix + encodeSqlString(task.id);
    write(db, 'UPDATE tasks SET id=? WHERE rowid=CAST(? AS INTEGER)', [next, row.migration_rowid], o);
    write(db, 'UPDATE task_comments SET task_id=? WHERE task_id=?', [next, row.id], o);
    write(db, 'UPDATE task_run_history SET task_id=? WHERE task_id=?', [next, row.id], o);
  }, o);
  eachRow(db, 'resources', 'json', row => {
    const value = json(row.json, 'resources.json', o);
    write(db, 'UPDATE resources SET id=? WHERE rowid=CAST(? AS INTEGER)',
      [prefix + encodeSqlString(value.resourceId), row.migration_rowid], o);
  }, o);
  eachRow(db, 'receipts', 'result_json', row => {
    const value = json(row.result_json, 'receipts.result_json', o);
    write(db, 'UPDATE receipts SET request_id=? WHERE rowid=CAST(? AS INTEGER)',
      [prefix + encodeSqlString(value.requestId), row.migration_rowid], o);
  }, o);
  eachRow(db, 'events', 'json', row => {
    const value = json(row.json, 'events.json', o);
    write(db, 'UPDATE events SET task_id=?,request_id=? WHERE rowid=CAST(? AS INTEGER)',
      [prefix + encodeSqlString(value.taskId), prefix + encodeSqlString(value.details.requestId), row.migration_rowid], o);
  }, o);
  for (const [table, column, field] of [
    ['task_comments', 'comment_id', 'id'],
    ['task_run_history', 'run_id', 'runId'],
  ]) {
    eachRow(db, table, 'json', row => {
      const value = json(row.json, table + '.json', o);
      const id = typeof value?.[field] === 'string' ? prefix + encodeSqlString(value[field]) : null;
      write(db, `UPDATE ${table} SET ${column}=? WHERE rowid=CAST(? AS INTEGER)`, [id, row.migration_rowid], o);
    }, o);
  }
}

function finishDomainKeys(db, prefix, o) {
  for (const [table, columns] of KEY_COLUMNS) {
    eachRow(db, table, columns.join(','), row => {
      const keys = columns.map(column => {
        const value = row[column];
        if (value === null && (column === 'comment_id' || column === 'run_id')) return null;
        if (typeof value !== 'string' || !value.startsWith(prefix)) {
          o.error('NATIVE_STATE_CONFLICT', 'A migration key escaped its staged namespace.', { table, column });
        }
        return value.slice(prefix.length);
      });
      write(db, `UPDATE ${table} SET ${columns.map(column => column + '=?').join(',')} WHERE rowid=CAST(? AS INTEGER)`,
        [...keys, row.migration_rowid], o);
    }, o, 64);
  }
}

/**
 * Explicit init only, under the caller's already acquired BEGIN IMMEDIATE.
 * Schema1 physical splitting must precede this helper in raw-key mode.
 * Original JSON/canonical/result/event bytes, revisions and ledger never change.
 * Caller rebuilds projection and writes stringCodecVersion LAST; this helper
 * never commits, closes, creates a context or installs that final marker.
 */
export function migrateSqliteStrings(db, {
  projectId, newAuthority = false, error = fail, checkBudget = NOOP, beforeQuery = checkBudget,
} = {}) {
  const o = options(error, checkBudget, beforeQuery);
  const state = codecState(db, projectId, o);
  if (state.converted) return false;
  const tables = new Set(many(db, "SELECT name FROM sqlite_schema WHERE type='table'", [], o).map(row => row.name));
  if (REQUIRED.some(table => !tables.has(table))) {
    error('NATIVE_STATE_CONFLICT', 'The physical task-history schema is incomplete.');
  }
  let needsEvidence = false;
  if (newAuthority) {
    if (state.storedProject !== legacySqliteText(projectId)) {
      error('PROJECT_MISMATCH', 'The newly created authority has a different project identity.');
    }
    for (const [table] of KEY_COLUMNS) {
      if (one(db, `SELECT 1 FROM ${table} LIMIT 1`, [], o)) {
        error('NATIVE_STATE_CONFLICT', 'A new authority unexpectedly contains domain rows.');
      }
    }
  } else {
    needsEvidence = projectNeedsEvidence(state.storedProject, projectId, o);
  }
  const evidence = validateOriginals(db, projectId, o);
  if (needsEvidence && evidence === 0) {
    error('MIGRATION_REQUIRED', 'The original project identity cannot be recovered from this empty authority.');
  }
  const prefix = choosePrefix(db, tables, o);
  o.beforeQuery();
  db.exec('PRAGMA defer_foreign_keys = ON;');
  // Only derived rows are discarded. All authoritative rows keep their rowid.
  o.beforeQuery();
  db.exec('DROP TABLE IF EXISTS task_dependencies; DROP TABLE IF EXISTS task_run_membership; DROP TABLE IF EXISTS task_meta;');
  write(db, "DELETE FROM meta WHERE key='taskProjectionVersion'", [], o);
  stageDomainKeys(db, prefix, o);
  finishDomainKeys(db, prefix, o);
  write(db, "UPDATE meta SET value=? WHERE key='projectId'", [encodeSqlString(projectId)], o);
  const foreignKeyFailure = one(db, 'PRAGMA foreign_key_check', [], o);
  if (foreignKeyFailure) {
    error('NATIVE_STATE_CONFLICT', 'Foreign-key ownership is inconsistent after string conversion.');
  }
  return true;
}
