import { fail } from './errors.mjs';
import { normalizeProjectOwnerState } from './project-owner.mjs';
import { encodeSqlString, decodeSqlString } from './sqlite-utf8-strings.mjs';

export const ROLE_POLICY_HEADER_KEY = 'rolePolicyHeader';
export const ROLE_POLICY_SELECTION_LIMIT = 1000;
const CHECK_BUDGET = () => {};
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const roleId = value => typeof value === 'string' && value.length > 0 &&
  value.length <= 200 && value.trim() === value;

function requireCondition(value, error, message, details = {}) {
  if (!value) error('NATIVE_STATE_CONFLICT', message, details);
}

function normalizedOwnerState(value, db, { error, checkBudget, beforeQuery, readMetadata }) {
  // Bind structural normalization to the current native project, never to an
  // actor string or an unverified owner claim. This confers no authority.
  beforeQuery();
  const encodedProject = typeof readMetadata === 'function'
    ? readMetadata('projectId')
    : db.prepare("SELECT value FROM meta WHERE key='projectId'").get()?.value;
  checkBudget();
  const projectId = decodeSqlString(encodedProject, { field: 'meta.projectId', error });
  let normalized;
  try { normalized = normalizeProjectOwnerState(value, { projectId }); }
  catch (cause) {
    error('NATIVE_STATE_CONFLICT', 'The role-policy owner state is invalid.', {
      field: 'rolePolicyHeader.projectOwner',
      causeCode: typeof cause?.code === 'string' ? cause.code : null,
    });
  }
  checkBudget();
  return normalized;
}

function headerValue(value, db, options) {
  const { error } = options;
  requireCondition(record(value) && Number.isSafeInteger(value.revision) && value.revision > 0 &&
    Number.isSafeInteger(value.roleCount) && value.roleCount >= 0, error,
  'A stored role-policy header requires a positive revision and nonnegative role count.');
  for (const field of ['coordinatorSessionUuids', 'preparationClaimRoleIds']) {
    requireCondition(Array.isArray(value[field]) && value[field].length <= 256 &&
      value[field].every(item => typeof item === 'string') &&
      new Set(value[field]).size === value[field].length, error,
    'Stored role-policy settings must be bounded lists of distinct strings.', { field });
  }
  const header = {
    revision: value.revision, roleCount: value.roleCount,
    coordinatorSessionUuids: [...value.coordinatorSessionUuids],
    preparationClaimRoleIds: [...value.preparationClaimRoleIds],
  };
  // Legacy four-field headers remain byte-shape compatible with their history.
  // Explicit null is structural absence, not permission to clear an owner.
  if (Object.hasOwn(value, 'projectOwner')) {
    header.projectOwner = normalizedOwnerState(value.projectOwner, db, options);
  }
  return header;
}

function parseJSON(text, error, message) {
  try { return JSON.parse(text); }
  catch { error('NATIVE_STATE_CONFLICT', message); }
}

function readHeader(db, options) {
  const { error, checkBudget, beforeQuery } = options;
  beforeQuery();
  const row = db.prepare('SELECT value FROM meta WHERE key=?').get(ROLE_POLICY_HEADER_KEY);
  checkBudget();
  return row === undefined ? null : headerValue(
    parseJSON(row.value, error, 'The stored role-policy header is not valid JSON.'), db, options);
}

function requireEmptyUnknownOrCatalogue(db, header, { error, beforeQuery }) {
  if (header !== null && header.roleCount !== 0) return;
  beforeQuery();
  requireCondition(db.prepare('SELECT 1 AS found FROM role_policy_roles LIMIT 1').get() === undefined,
    error, 'An unknown or explicitly empty role policy cannot have retained role rows.');
}

function selectedIds(value, error) {
  requireCondition(Array.isArray(value) && value.length <= ROLE_POLICY_SELECTION_LIMIT &&
    value.every(roleId) && new Set(value).size === value.length, error,
  'Selected role IDs must be distinct valid IDs, at most 1000 per request.');
  return value;
}

function decodeRow(row, { error, checkBudget }) {
  checkBudget();
  const id = decodeSqlString(row.role_id, { field: 'role_policy_roles.role_id', error });
  const role = parseJSON(row.json, error, 'A stored role definition is not valid JSON.');
  requireCondition(record(role) && roleId(id) && role.id === id, error,
    'A stored role definition must match its lossless indexed identity.', { roleId: id });
  return role;
}

/**
 * Create role rows only on a new destination. The caller already created the
 * final events layout and owns the transaction, import and schema/codec markers.
 * No legacy event table is rebuilt and no role-policy header is activated here.
 */
export function createRolePolicyStorage(db, {
  error = fail, checkBudget = CHECK_BUDGET, beforeQuery = checkBudget,
} = {}) {
  beforeQuery();
  requireCondition(db.prepare('SELECT value FROM meta WHERE key=?').get(ROLE_POLICY_HEADER_KEY) === undefined,
    error, 'New role-policy storage requires an unset destination header.', {
      field: ROLE_POLICY_HEADER_KEY,
    });
  beforeQuery();
  db.exec('CREATE TABLE role_policy_roles (role_id TEXT PRIMARY KEY NOT NULL COLLATE BINARY, json TEXT NOT NULL)');
  checkBudget();
  return true;
}

/**
 * Explicit schema3 -> schema4 layout preparation inside the caller's acquired
 * transaction. The caller sets schemaVersion=4 LAST, after all other work.
 * This helper creates no policy header and never commits, rolls back or closes.
 * Prior event JSON, sequence, task/request keys and the task index are preserved.
 */
export function migrateRolePolicyStorage(db, {
  error = fail, checkBudget = CHECK_BUDGET, beforeQuery = checkBudget,
} = {}) {
  beforeQuery();
  const version = db.prepare("SELECT value FROM meta WHERE key='schemaVersion'").get()?.value;
  if (version === '4') return false;
  requireCondition(version === '3', error, 'Role-policy layout conversion requires schema3.');
  beforeQuery();
  requireCondition(db.prepare('SELECT value FROM meta WHERE key=?').get(ROLE_POLICY_HEADER_KEY) === undefined,
    error, 'Schema3 must not silently activate an existing role-policy header.');
  beforeQuery();
  requireCondition(db.prepare(
    "SELECT name FROM sqlite_master WHERE name IN ('role_policy_roles','events_role_policy_v4')",
  ).all().length === 0, error, 'Role-policy layout conversion found an incomplete existing layout.');
  const statements = [
    'CREATE TABLE role_policy_roles (role_id TEXT PRIMARY KEY NOT NULL, json TEXT NOT NULL)',
    'CREATE TABLE events_role_policy_v4 (' +
      'seq INTEGER PRIMARY KEY, task_id TEXT, request_id TEXT NOT NULL UNIQUE, ' +
      "subject_kind TEXT NOT NULL DEFAULT 'task' CHECK(subject_kind IN ('task','role_policy')), " +
      'json TEXT NOT NULL, ' +
      "CHECK((subject_kind='task' AND task_id IS NOT NULL) OR " +
      "(subject_kind='role_policy' AND task_id IS NULL)))",
    'INSERT INTO events_role_policy_v4(seq,task_id,request_id,subject_kind,json) ' +
      "SELECT seq,task_id,request_id,'task',json FROM events",
    'DROP TABLE events',
    'ALTER TABLE events_role_policy_v4 RENAME TO events',
    'CREATE INDEX events_task_seq ON events(task_id,seq)',
  ];
  for (const statement of statements) {
    beforeQuery();
    db.exec(statement);
  }
  checkBudget();
  return true;
}

/**
 * Return {header, roles} in the existing caller view. Omitted roleIds selects the
 * complete catalogue; [] reads the header only. Requested absent IDs are omitted
 * from roles and remain bound to the returned policy revision. No initialization,
 * policy activation, whole-task read, connection or transaction is introduced.
 */
export function readRolePolicyRows(db, roleIds, {
  error = fail, checkBudget = CHECK_BUDGET, beforeQuery = checkBudget, readMetadata,
} = {}) {
  const options = { error, checkBudget, beforeQuery, readMetadata };
  if (roleIds !== undefined) selectedIds(roleIds, error);
  const header = readHeader(db, options);
  requireEmptyUnknownOrCatalogue(db, header, options);
  const roles = [];
  if (roleIds === undefined) {
    beforeQuery();
    const rows = db.prepare('SELECT role_id,json FROM role_policy_roles ORDER BY role_id').iterate();
    for (const row of rows) roles.push(decodeRow(row, options));
    requireCondition(roles.length === (header?.roleCount ?? 0), error,
      'The complete role catalogue does not match its stored header count.');
  } else if (roleIds.length) {
    const read = db.prepare('SELECT role_id,json FROM role_policy_roles WHERE role_id=?');
    for (const id of roleIds) {
      beforeQuery();
      const row = read.get(encodeSqlString(id, { field: 'roleIds', error }));
      if (row !== undefined) roles.push(decodeRow(row, options));
    }
    requireCondition(roles.length <= (header?.roleCount ?? 0), error,
      'Selected role rows exceed the stored catalogue count.');
  }
  checkBudget();
  return { header, roles };
}

/**
 * Apply a domain-validated {header,upsert,remove} delta inside the caller's current
 * writer transaction. The engine owns expectedPolicyRevision, grants, occupancy,
 * ledger/read guards, event and receipt. This leaf independently checks the next
 * revision and count against actual affected rows before its first write.
 * It never changes tasks/leases, sets a schema marker, commits or rolls back.
 */
export function writeRolePolicyChanges(db, changes, {
  error = fail, checkBudget = CHECK_BUDGET, beforeQuery = checkBudget, readMetadata,
} = {}) {
  const options = { error, checkBudget, beforeQuery, readMetadata };
  checkBudget();
  requireCondition(record(changes) && Array.isArray(changes.upsert) && Array.isArray(changes.remove),
    error, 'A prepared role-policy change requires header, upsert and remove.');
  const next = headerValue(changes.header, db, options);
  const ids = changes.upsert.map(role => {
    requireCondition(record(role) && roleId(role.id), error, 'An upsert requires a valid role identity.');
    return role.id;
  });
  selectedIds([...ids, ...changes.remove], error);
  const prepared = changes.upsert.map(role => {
    checkBudget();
    let json;
    try { json = JSON.stringify(role); }
    catch { error('INVALID_INPUT', 'Role-policy rows must be JSON values.'); }
    return { key: encodeSqlString(role.id, { field: 'role.id', error }), json };
  });
  const previous = readHeader(db, options);
  requireEmptyUnknownOrCatalogue(db, previous, options);
  requireCondition(previous?.projectOwner == null || Object.hasOwn(changes.header, 'projectOwner'),
    error, 'A prepared policy change must retain the configured owner field.', {
      field: 'rolePolicyHeader.projectOwner',
    });
  requireCondition(next.revision === (previous?.revision ?? 0) + 1, error,
    'The prepared role-policy revision is not the next current revision.');
  const affected = readRolePolicyRows(db, [...ids, ...changes.remove], options);
  const existing = new Set(affected.roles.map(role => role.id));
  const added = ids.filter(id => !existing.has(id)).length;
  const removed = changes.remove.filter(id => existing.has(id));
  const expectedCount = (previous?.roleCount ?? 0) + added - removed.length;
  requireCondition(Number.isSafeInteger(expectedCount) && next.roleCount === expectedCount, error,
    'The prepared role-policy count does not match the indexed row changes.');
  const put = db.prepare('INSERT INTO role_policy_roles(role_id,json) VALUES (?,?) ' +
    'ON CONFLICT(role_id) DO UPDATE SET json=excluded.json');
  for (const role of prepared) {
    beforeQuery();
    put.run(role.key, role.json);
  }
  const remove = db.prepare('DELETE FROM role_policy_roles WHERE role_id=?');
  for (const id of removed) {
    beforeQuery();
    remove.run(encodeSqlString(id, { field: 'role.id', error }));
  }
  beforeQuery();
  db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ' +
    'ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(ROLE_POLICY_HEADER_KEY, JSON.stringify(next));
  checkBudget();
  return { header: next, changed: changes.upsert, removed };
}
