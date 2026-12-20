import { workMarker } from './workers/assignment-view.mjs';
import { dependencyIds } from './dependency-ids.mjs';
import { fail } from './errors.mjs';
import { encodeSqlString, decodeSqlString } from './sqlite-utf8-strings.mjs';
import { hydrateTaskRows, readTaskRecords } from './sqlite-task-records.mjs';

const CHECK_BUDGET = () => {};

const VERSION_KEY = 'taskProjectionVersion';
const VERSION = '3';
const STATES = ['open', 'in_progress', 'waiting', 'blocked', 'awaiting_author', 'completed', 'cancelled'];
const schema = `
  CREATE TABLE task_meta (
    task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
    native_revision TEXT NOT NULL,
    title TEXT NOT NULL,
    state TEXT NOT NULL,
    role TEXT,
    resource TEXT,
    priority INTEGER,
    created_ms INTEGER,
    order_key BLOB NOT NULL,
    metadata_json TEXT NOT NULL
  );
  CREATE INDEX task_meta_order ON task_meta(order_key);
  CREATE INDEX task_meta_state_order ON task_meta(state,order_key);
  CREATE INDEX task_meta_role_order ON task_meta(role,order_key);
  CREATE INDEX task_meta_resource_order ON task_meta(resource,order_key);
  CREATE INDEX task_meta_priority ON task_meta(priority,created_ms,task_id);
  CREATE TABLE task_run_membership (
    run_id TEXT NOT NULL,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    current_member INTEGER NOT NULL,
    history_member INTEGER NOT NULL,
    PRIMARY KEY(run_id,task_id)
  );
  CREATE INDEX task_run_membership_task ON task_run_membership(task_id,run_id);
  CREATE TABLE task_dependencies (
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    dependency_id TEXT NOT NULL,
    PRIMARY KEY(task_id,dependency_id)
  );
  CREATE INDEX task_dependencies_reverse ON task_dependencies(dependency_id,task_id);
`;

function version(db) {
  return db.prepare('SELECT value FROM meta WHERE key=?').get(VERSION_KEY)?.value;
}

/** Read-only admission. An ordinary reader never creates or backfills indexes. */
export function requireProjection(db, { error = fail, checkBudget = CHECK_BUDGET, beforeQuery = checkBudget, readMetadata } = {}) {
  beforeQuery();
  const installed = readMetadata === undefined ? version(db) : readMetadata(VERSION_KEY);
  if (installed === undefined || installed === '2') {
    error('MIGRATION_REQUIRED', 'Explicit initialization is required for the SQLite task projection.',
      { installedVersion: installed ?? null, requiredVersion: VERSION });
  }
  if (installed !== VERSION) {
    error('NATIVE_STATE_CONFLICT', 'Unsupported SQLite task projection version.');
  }
}

/**
 * Caller owns the existing write transaction and its operation budget.
 * Explicit init/import prepares a new UTF-8 destination or rebuilds the v2
 * derived cache from unchanged authoritative rows. It does not convert an old
 * codec authority. Any failure must roll back the backfill and marker together.
 */
export function initializeProjection(db, { error = fail, checkBudget = CHECK_BUDGET, beforeQuery = checkBudget } = {}) {
  beforeQuery();
  const installed = version(db);
  const rebuild = installed === '2';
  if (installed !== undefined && !rebuild) {
    requireProjection(db, { error, checkBudget, beforeQuery });
    return false;
  }
  if (!rebuild) {
    beforeQuery();
    db.exec(schema);
  } else {
    // Rebuild only derived data, including stale/orphan rows. The caller's
    // transaction restores the previous cache if any later step fails.
    for (const table of ['task_run_membership', 'task_dependencies', 'task_meta']) {
      beforeQuery();
      db.exec('DELETE FROM ' + table);
    }
  }
  const columns = 'id,native_revision,json,comments_count,run_history_count';
  const first = db.prepare(`SELECT ${columns} FROM tasks ORDER BY id LIMIT 16`);
  const next = db.prepare(`SELECT ${columns} FROM tasks WHERE id>? ORDER BY id LIMIT 16`);
  let after = null;
  for (;;) {
    beforeQuery();
    const rows = after === null ? first.all() : next.all(after);
    if (rows.length === 0) break;
    for (const entry of hydrateTaskRows(db, rows, { error, checkBudget, beforeQuery })) {
      checkBudget();
      writeTaskProjection(db, entry.task, entry.nativeRevision, { error, checkBudget, beforeQuery });
    }
    after = rows.at(-1).id;
  }
  beforeQuery();
  db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(VERSION_KEY, VERSION);
  return true;
}

function pick(value, fields) {
  return Object.fromEntries(fields.filter(field => Object.hasOwn(value, field))
    .map(field => [field, value[field]]));
}

/** The policy view deliberately contains no task detail or historical bodies. */
function metadata(task) {
  const value = pick(task, [
    'id', 'projectId', 'revision', 'title', 'state', 'role', 'resource',
    'priority', 'createdAt', 'updatedAt', 'assignmentGeneration',
    'dependencies', 'blocker', 'nextAction',
  ]);
  const lastWork = workMarker(task);
  if (lastWork && task.assignment) value.lastHolderWork = lastWork;
  value.assignment = task.assignment == null ? task.assignment : {
    ...pick(task.assignment, ['id', 'generation', 'renewalNumber', 'claimedAt', 'renewedAt', 'expiresAt', 'preparation']),
    holder: task.assignment.holder == null ? task.assignment.holder
      : pick(task.assignment.holder, ['sessionUuid', 'name', 'role']),
  };
  value.run = task.run == null ? task.run : pick(task.run, ['runId', 'state']);
  return value;
}

function updateRuns(db, task, { error, checkBudget, beforeQuery }) {
  const taskId = encodeSqlString(task.id, { field: 'task.id', error });
  const desired = new Map();
  if (typeof task.run?.runId === 'string') {
    desired.set(task.run.runId, { current: 1, history: 0 });
  }
  for (const run of Array.isArray(task.runHistory) ? task.runHistory : []) {
    checkBudget();
    if (typeof run?.runId !== 'string') continue;
    const membership = desired.get(run.runId) ?? { current: 0, history: 0 };
    membership.history = 1;
    desired.set(run.runId, membership);
  }
  beforeQuery();
  const previous = new Map(db.prepare(
    'SELECT run_id,current_member,history_member FROM task_run_membership WHERE task_id=?',
  ).all(taskId).map(row => [decodeSqlString(row.run_id, { field: 'task_run_membership.run_id', error }), row]));
  let write = null;
  for (const [runId, membership] of desired) {
    checkBudget();
    const prior = previous.get(runId);
    if (!prior || prior.current_member !== membership.current || prior.history_member !== membership.history) {
      beforeQuery();
      if (write === null) {
        write = db.prepare(`
          INSERT INTO task_run_membership(run_id,task_id,current_member,history_member) VALUES (?,?,?,?)
          ON CONFLICT(run_id,task_id) DO UPDATE SET
            current_member=excluded.current_member, history_member=excluded.history_member
        `);
        beforeQuery();
      }
      write.run(encodeSqlString(runId, { field: 'task_run_membership.run_id', error }),
        taskId, membership.current, membership.history);
    }
    previous.delete(runId);
  }
  let remove = null;
  for (const runId of previous.keys()) {
    beforeQuery();
    if (remove === null) {
      remove = db.prepare('DELETE FROM task_run_membership WHERE task_id=? AND run_id=?');
      beforeQuery();
    }
    remove.run(taskId, encodeSqlString(runId, { field: 'task_run_membership.run_id', error }));
  }
}

function updateDependencies(db, task, { error, checkBudget, beforeQuery }) {
  checkBudget();
  const taskId = encodeSqlString(task.id, { field: 'task.id', error });
  // Preserve the raw card for diagnosis. Index only real task IDs, never
  // characters of a legacy string or coerced non-string values.
  const desired = new Set(dependencyIds(task.dependencies) ?? []);
  beforeQuery();
  const previous = new Set(db.prepare('SELECT dependency_id FROM task_dependencies WHERE task_id=?')
    .all(taskId).map(row => decodeSqlString(row.dependency_id, { field: 'task_dependencies.dependency_id', error })));
  let add = null;
  for (const dependencyId of desired) {
    checkBudget();
    if (!previous.delete(dependencyId)) {
      beforeQuery();
      if (add === null) {
        add = db.prepare('INSERT INTO task_dependencies(task_id,dependency_id) VALUES (?,?)');
        beforeQuery();
      }
      add.run(taskId, encodeSqlString(dependencyId, { field: 'task.dependencies', error }));
    }
  }
  let remove = null;
  for (const dependencyId of previous) {
    beforeQuery();
    if (remove === null) {
      remove = db.prepare('DELETE FROM task_dependencies WHERE task_id=? AND dependency_id=?');
      beforeQuery();
    }
    remove.run(taskId, encodeSqlString(dependencyId, { field: 'task.dependencies', error }));
  }
}

/**
 * Call after the authoritative task row is written, within that SAME transaction.
 * Imported/native revision strings and authoritative task JSON are not rewritten.
 */
export function writeTaskProjection(db, task, nativeRevision, { error = fail, checkBudget = CHECK_BUDGET, beforeQuery = checkBudget } = {}) {
  checkBudget();
  const taskId = encodeSqlString(task.id, { field: 'task.id', error });
  // Valid UTF-8 bytes preserve Unicode code-point order, matching SQLite BINARY.
  // Validate first so native UTF-8 conversion cannot replace an unpaired surrogate.
  const orderKey = Buffer.from(taskId, 'utf8');
  const createdMs = Date.parse(task.createdAt);
  beforeQuery();
  db.prepare(`
    INSERT INTO task_meta(
      task_id,native_revision,title,state,role,resource,priority,created_ms,order_key,metadata_json
    ) VALUES (?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(task_id) DO UPDATE SET
      native_revision=excluded.native_revision, title=excluded.title, state=excluded.state,
      role=excluded.role, resource=excluded.resource, priority=excluded.priority,
      created_ms=excluded.created_ms, order_key=excluded.order_key, metadata_json=excluded.metadata_json
  `).run(taskId, nativeRevision, encodeSqlString(task.title ?? '', { field: 'task.title', error }), task.state,
    encodeSqlString(task.role ?? null, { field: 'task.role', error }),
    encodeSqlString(task.resource ?? null, { field: 'task.resource', error }),
    task.priority ?? null, Number.isFinite(createdMs) ? createdMs : null,
    orderKey, JSON.stringify(metadata(task)));
  updateRuns(db, task, { error, checkBudget, beforeQuery });
  updateDependencies(db, task, { error, checkBudget, beforeQuery });
}

function inventoryWhere(filter, error) {
  const clauses = [], parameters = [];
  for (const field of ['state', 'role', 'resource']) {
    if (filter[field] !== undefined) {
      clauses.push(`p.${field}=?`);
      parameters.push(field === 'state' ? filter[field]
        : encodeSqlString(filter[field], { field: `filter.${field}`, error }));
    }
  }
  if (filter.literal !== undefined) {
    clauses.push('(instr(p.task_id,?)>0 OR instr(p.title,?)>0)');
    const literal = encodeSqlString(filter.literal, { field: 'filter.literal', error });
    parameters.push(literal, literal);
  }
  if (filter.runId !== undefined) {
    clauses.push(`EXISTS (
      SELECT 1 FROM task_run_membership r WHERE r.run_id=? AND r.task_id=p.task_id
    )`);
    parameters.push(encodeSqlString(filter.runId, { field: 'filter.runId', error }));
  }
  return { sql: clauses.length ? 'WHERE ' + clauses.join(' AND ') : '', parameters };
}

/**
 * Filter/page admission belongs to inventory.mjs. Caller supplies its normalized
 * values and owns one read transaction, including ledger/cursor observation.
 * Full readers hydrate only selected records. Compact lists use the existing
 * metadata and run-membership projection without historical bodies.
 */
export function readInventoryPage(db, { filter = {}, offset = 0, limit = 25, metadataOnly = false, all = false } = {}, { error = fail, checkBudget = CHECK_BUDGET, beforeQuery = checkBudget, readMetadata } = {}) {
  checkBudget();
  requireProjection(db, { error, checkBudget, beforeQuery, readMetadata });
  const where = inventoryWhere(filter, error);
  const countsByState = Object.fromEntries(STATES.map(state => [state, 0]));
  beforeQuery();
  const counts = db.prepare(`SELECT p.state,COUNT(*) AS count FROM task_meta p ${where.sql} GROUP BY p.state`)
    .all(...where.parameters);
  let total = 0;
  for (const row of counts) {
    if (!Object.hasOwn(countsByState, row.state)) {
      error('INVENTORY_SOURCE_INVALID', 'Inventory contains an unknown task state.');
    }
    countsByState[row.state] = row.count;
    total += row.count;
  }
  let sourceTotal = total;
  if (where.sql) {
    beforeQuery();
    sourceTotal = db.prepare('SELECT COUNT(*) AS count FROM task_meta').get().count;
  }
  if (metadataOnly === true) {
    const selectedRun = filter.runId === undefined ? null : encodeSqlString(filter.runId, { field: 'filter.runId', error });
    const runColumns = selectedRun === null ? '' : ', r.current_member, r.history_member';
    const runJoin = selectedRun === null ? ''
      : 'JOIN task_run_membership r ON r.task_id=p.task_id AND r.run_id=?';
    beforeQuery();
    const rows = db.prepare(`
      SELECT p.metadata_json${runColumns} FROM task_meta p ${runJoin} ${where.sql}
      ORDER BY p.order_key LIMIT ? OFFSET ?
    `).iterate(...(selectedRun === null ? [] : [selectedRun]), ...where.parameters, all ? total : limit, offset);
    const tasks = [];
    const runMatches = selectedRun === null ? undefined : Object.create(null);
    for (const row of rows) {
      checkBudget();
      const task = JSON.parse(row.metadata_json);
      // A full compact scan only retains fields needed for validation and output.
      if (all) {
        const { id, projectId, state, revision } = task;
        tasks.push({ id, projectId, state, revision });
      } else tasks.push(task);
      if (runMatches) runMatches[task.id] = row.current_member && row.history_member ? 'current-and-history'
        : row.current_member ? 'current' : row.history_member ? 'history' : null;
    }
    return { tasks, total, sourceTotal, countsByState,
      ...(runMatches === undefined ? {} : { runMatches: { ...runMatches } }) };
  }
  beforeQuery();
  const selected = db.prepare(`
    SELECT t.id,t.native_revision,t.json,t.comments_count,t.run_history_count FROM (
      SELECT p.task_id,p.order_key FROM task_meta p ${where.sql}
      ORDER BY p.order_key LIMIT ? OFFSET ?
    ) page JOIN tasks t ON t.id=page.task_id
    ORDER BY page.order_key
  `).all(...where.parameters, limit, offset);
  return {
    tasks: hydrateTaskRows(db, selected, { error, checkBudget, beforeQuery }).map(entry => entry.task),
    total, sourceTotal, countsByState,
  };
}

/**
 * Compact policy view: existing all-role/task selections may hydrate explicit
 * detail IDs. A selected role or resource reads only its indexed metadata
 * cohort, without detail reads. Only a role permits task exclusion. The caller owns the
 * transaction, ledger observation and original operation budget.
 *
 * Projected assignment JSON is returned without normalization. Historical
 * projection writes may already have reduced a primitive/array assignment to
 * an object; this reader neither recovers raw task JSON nor infers occupancy.
 */
// This private cache contains raw selector evidence, not task DTOs. SQL supplies
// cohort order; successful selections still use the original row materializer.
function fullViewRoleRows(db, view, roleId, excludeTaskId, { checkBudget, beforeQuery }) {
  if (view.unusable) return undefined;
  if (!view.rowsByRole) {
    beforeQuery();
    if (db.prepare('SELECT encoding FROM pragma_encoding()').get().encoding !== 'UTF-8') {
      view.unusable = true;
      return undefined;
    }
    beforeQuery();
    const rows = db.prepare(`
      SELECT task_id,native_revision,metadata_json,
        typeof(role) AS role_type, CAST(role AS BLOB) AS role_key,
        typeof(task_id) AS task_type, CAST(task_id AS BLOB) AS task_key
      FROM task_meta INDEXED BY task_meta_role_order ORDER BY role,order_key
    `).all();
    const grouped = new Map();
    for (const row of rows) {
      checkBudget();
      // A normal role-less task cannot equal a valid string role selector.
      if (row.role_type === 'null') continue;
      if (row.role_type !== 'text' || row.task_type !== 'text'
        || !(row.role_key instanceof Uint8Array) || !(row.task_key instanceof Uint8Array)) {
        // Retain the existing native comparison for unrepresented storage types.
        view.unusable = true;
        return undefined;
      }
      const key = Buffer.from(row.role_key).toString('hex');
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push({ row, taskKey: Buffer.from(row.task_key).toString('hex') });
    }
    view.rowsByRole = grouped;
  }
  const key = Buffer.from(roleId, 'utf8').toString('hex');
  const excluded = excludeTaskId === undefined ? undefined : Buffer.from(excludeTaskId, 'utf8').toString('hex');
  const selected = [];
  for (const item of view.rowsByRole.get(key) ?? []) {
    checkBudget();
    if (excluded === undefined || item.taskKey !== excluded) selected.push(item.row);
  }
  return selected;
}

export function readPolicyTasks(db, { fullTaskIds = [], taskId, roleId, resourceId, excludeTaskId } = {}, { error = fail, checkBudget = CHECK_BUDGET, beforeQuery = checkBudget, roleTaskView, readMetadata } = {}) {
  checkBudget();
  if (resourceId !== undefined) {
    if (typeof resourceId !== 'string' || resourceId.length === 0
      || taskId !== undefined || roleId !== undefined || excludeTaskId !== undefined
      || !Array.isArray(fullTaskIds) || fullTaskIds.length !== 0) {
      error('INVALID_INPUT', 'Resource metadata reads require only a nonempty resource ID.');
    }
  }
  if (roleId !== undefined && taskId !== undefined) {
    error('INVALID_INPUT', 'Select a task or a role, not both.');
  }
  if (excludeTaskId !== undefined && roleId === undefined) {
    error('INVALID_INPUT', 'A task exclusion requires a selected role.');
  }
  if (roleId !== undefined) {
    if (typeof roleId !== 'string' || roleId.length === 0
      || (excludeTaskId !== undefined && (typeof excludeTaskId !== 'string' || excludeTaskId.length === 0))) {
      error('INVALID_INPUT', 'Role and excluded task IDs must be nonempty strings.');
    }
    if (!Array.isArray(fullTaskIds) || fullTaskIds.length !== 0) {
      error('INVALID_INPUT', 'A selected-role metadata read cannot hydrate task details.');
    }
  }
  requireProjection(db, { error, checkBudget, beforeQuery, readMetadata });
  beforeQuery();
  const sql = 'SELECT task_id,native_revision,metadata_json FROM task_meta';
  let rows;
  if (resourceId !== undefined) {
    rows = db.prepare(sql + ' INDEXED BY task_meta_resource_order WHERE resource=? ORDER BY order_key')
      .all(encodeSqlString(resourceId, { field: 'resourceId', error }));
  } else if (roleId !== undefined) {
    const exclude = excludeTaskId === undefined ? '' : ' AND task_id<>?';
    const parameters = [encodeSqlString(roleId, { field: 'roleId', error })];
    if (excludeTaskId !== undefined) parameters.push(encodeSqlString(excludeTaskId, { field: 'excludeTaskId', error }));
    rows = roleTaskView === undefined ? undefined
      : fullViewRoleRows(db, roleTaskView, parameters[0], parameters[1], { checkBudget, beforeQuery });
    if (rows === undefined) rows = db.prepare(sql + ' INDEXED BY task_meta_role_order WHERE role=?'
      + exclude + ' ORDER BY order_key').all(...parameters);
  } else {
    rows = taskId === undefined
      ? db.prepare(sql + ' ORDER BY task_id').all()
      : db.prepare(sql + ' WHERE task_id=?').all(encodeSqlString(taskId, { field: 'taskId', error }));
  }
  const entries = new Map(rows.map(row => {
    checkBudget();
    return [decodeSqlString(row.task_id, { field: 'task_meta.task_id', error }),
      { nativeRevision: row.native_revision, task: JSON.parse(row.metadata_json) }];
  }));
  for (const entry of readTaskRecords(db, fullTaskIds, { error, checkBudget, beforeQuery })) {
    entries.set(entry.task.id, entry);
  }
  return [...entries.values()];
}
