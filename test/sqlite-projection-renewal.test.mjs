import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import {
  initializeProjection, readInventoryPage, readPolicyTasks, writeTaskProjection,
} from '../src/sqlite-projection.mjs';
import { createTaskRecordStorage, prepareTaskRecord, writeTaskRecord } from '../src/sqlite-task-records.mjs';

const PROJECT = 'renewal-projection';
const ROLE = 'shared-role';
const AT = '2026-12-12T02:00:00.000Z';
const PRIVATE = 'PRIVATE_RENEWAL_PROGRESS_EVIDENCE_HISTORY';
const OWNER = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'Owner', role: ROLE };
const FOREIGN = { sessionUuid: '22222222-2222-4222-8222-222222222222', name: 'Other holder', role: ROLE };
const copy = value => structuredClone(value);

function task(id, { counter, includeCounter = true, holder = FOREIGN } = {}) {
  return {
    id, projectId: PROJECT, title: 'Public title ' + id, state: 'in_progress', revision: 7,
    role: ROLE, resource: null, priority: 2, createdAt: AT, updatedAt: AT,
    assignmentGeneration: 3, dependencies: [], blocker: null, nextAction: 'Public next action',
    assignment: {
      id: 'assignment-' + id, generation: 3, ...(includeCounter ? { renewalNumber: counter } : {}),
      claimedAt: AT, renewedAt: AT, expiresAt: '2026-12-13T02:00:00.000Z', preparation: true,
      holder: { ...holder, privateHolder: PRIVATE },
      progress: PRIVATE, evidence: { note: PRIVATE }, privateLease: PRIVATE,
    },
    run: { runId: 'run-' + id, state: 'running', progress: PRIVATE, evidence: PRIVATE, receiptRef: PRIVATE },
    comments: [{ id: 'comment-' + id, kind: 'note', text: PRIVATE, createdAt: AT }],
    runHistory: [{ runId: 'old-run-' + id, archivedAt: AT, evidence: PRIVATE }],
    currentTechnicalReview: { opaque: PRIVATE }, source: PRIVATE,
    acceptance: { criterion: PRIVATE, requiresAuthorAcceptance: false },
    evidence: PRIVATE, progress: PRIVATE, privateExtension: { original: PRIVATE },
  };
}
function fixture(t, { initialize = true } = {}) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('CREATE TABLE meta (key TEXT PRIMARY KEY,value TEXT NOT NULL);' +
    'CREATE TABLE tasks (id TEXT PRIMARY KEY,native_revision TEXT NOT NULL,json TEXT NOT NULL);');
  createTaskRecordStorage(db);
  if (initialize) initializeProjection(db);
  function write(value, nativeRevision, { project = true } = {}) {
    db.exec('BEGIN');
    try {
      writeTaskRecord(db, prepareTaskRecord(value), nativeRevision);
      if (project) writeTaskProjection(db, value, nativeRevision);
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  return { db, write };
}
function originalRows(db) {
  return ['tasks', 'task_comments', 'task_run_history'].map(table => ({
    table, rows: db.prepare('SELECT * FROM ' + table + ' ORDER BY 1,2').all(),
  }));
}

// Real SQLite statements/results remain unchanged. Reject any attempted read of
// authoritative task/history bodies before it can hide behind compact output.
function metadataReader(db) {
  const statements = [];
  return {
    statements,
    db: {
      prepare(sql) {
        assert.equal(/\b(?:tasks|task_comments|task_run_history)\b/i.test(sql), false,
          'Metadata cannot fetch original task/history bodies: ' + sql);
        statements.push(sql);
        return db.prepare(sql);
      },
    },
  };
}
function publicTask(value) {
  const assignment = value.assignment;
  return {
    id: value.id, projectId: PROJECT, revision: value.revision, title: value.title, state: value.state,
    role: ROLE, resource: null, priority: 2, createdAt: AT, updatedAt: AT,
    assignmentGeneration: 3, dependencies: [], blocker: null, nextAction: 'Public next action',
    assignment: {
      id: assignment.id, generation: 3,
      ...(Object.hasOwn(assignment, 'renewalNumber') ? { renewalNumber: assignment.renewalNumber } : {}),
      claimedAt: assignment.claimedAt, renewedAt: assignment.renewedAt,
      expiresAt: assignment.expiresAt, preparation: true,
      holder: { sessionUuid: assignment.holder.sessionUuid, name: assignment.holder.name, role: ROLE },
    },
    run: { runId: value.run.runId, state: 'running' },
  };
}
function assertPublic(got, expected) {
  assert.deepEqual(got, expected.map(publicTask));
  assert.equal(JSON.stringify(got).includes(PRIVATE), false);
  for (let index = 0; index < expected.length; index++) {
    const present = Object.hasOwn(expected[index].assignment, 'renewalNumber');
    assert.equal(Object.hasOwn(got[index].assignment, 'renewalNumber'), present);
    if (present) assert.equal(got[index].assignment.renewalNumber, expected[index].assignment.renewalNumber);
    for (const field of ['comments', 'runHistory', 'progress', 'evidence', 'currentTechnicalReview', 'acceptance']) {
      assert.equal(Object.hasOwn(got[index], field), false);
    }
    for (const field of ['progress', 'evidence', 'privateLease']) {
      assert.equal(Object.hasOwn(got[index].assignment, field), false);
    }
  }
}
function cases() {
  return [
    task('a-zero', { counter: 0, holder: OWNER }),
    task('b-nineteen', { counter: 19 }),
    task('c-max-safe', { counter: Number.MAX_SAFE_INTEGER }),
    task('d-legacy-unknown', { includeCounter: false }),
  ];
}

test('new projection writes retain zero, 19, MAX_SAFE and absent counters in inventory and policy metadata', t => {
  const f = fixture(t), values = cases(), untouched = copy(values);
  values.forEach((value, index) => f.write(value, String(index + 10)));
  const before = originalRows(f.db), guarded = metadataReader(f.db);
  const inventory = readInventoryPage(guarded.db, { metadataOnly: true, limit: 100 });
  assertPublic(inventory.tasks, values);
  assert.equal(inventory.total, 4);
  const policy = readPolicyTasks(guarded.db);
  assertPublic(policy.map(entry => entry.task), values);
  assert.deepEqual(policy.map(entry => entry.nativeRevision), ['10', '11', '12', '13']);
  const selected = readPolicyTasks(guarded.db, { taskId: 'b-nineteen' });
  assertPublic(selected.map(entry => entry.task), [values[1]]);
  assert.ok(guarded.statements.length > 0, 'The checks read real projected SQLite rows.');
  assert.deepEqual(originalRows(f.db), before, 'Metadata reads do not normalize or rewrite authority.');
  assert.deepEqual(values, untouched, 'Projection must not mutate its input tasks.');
});

test('selected foreign-role metadata retains renewal fences without any progress/evidence or detail reads', t => {
  const f = fixture(t), values = cases();
  for (const [index, value] of values.entries()) f.write(value, String(index + 20));
  const guarded = metadataReader(f.db);
  const foreign = readPolicyTasks(guarded.db, { roleId: ROLE, excludeTaskId: 'a-zero' });
  assertPublic(foreign.map(entry => entry.task), values.slice(1));
  assert.deepEqual(foreign.map(entry => entry.nativeRevision), ['21', '22', '23']);
  assert.equal(foreign[0].task.assignment.holder.sessionUuid, FOREIGN.sessionUuid);
  assert.ok(guarded.statements.some(sql => sql.includes('INDEXED BY task_meta_role_order')));
  const runList = readInventoryPage(guarded.db, {
    metadataOnly: true, filter: { role: ROLE, runId: 'run-b-nineteen' }, limit: 100,
  });
  assertPublic(runList.tasks, [values[1]]);
  assert.deepEqual(runList.runMatches, { 'b-nineteen': 'current' });
});

test('explicit new projection backfill retains counters and their absence without changing original rows', t => {
  const f = fixture(t, { initialize: false }), values = cases();
  values.forEach((value, index) => f.write(value, String(index + 30), { project: false }));
  const before = originalRows(f.db);
  f.db.exec('BEGIN');
  try {
    assert.equal(initializeProjection(f.db), true);
    f.db.exec('COMMIT');
  } catch (error) {
    if (f.db.isTransaction) f.db.exec('ROLLBACK');
    throw error;
  }
  assert.deepEqual(originalRows(f.db), before);
  assert.equal(f.db.prepare("SELECT value FROM meta WHERE key='taskProjectionVersion'").get().value, '3');
  const guarded = metadataReader(f.db);
  assertPublic(readPolicyTasks(guarded.db).map(entry => entry.task), values);
  assertPublic(readInventoryPage(guarded.db, { metadataOnly: true, limit: 100 }).tasks, values);
});

test('same-domain-revision projection updates replace the renewal counter and never infer a missing value', t => {
  const f = fixture(t), value = task('same-domain-revision', { counter: 0 }), initial = copy(value);
  f.write(value, '100');
  const guarded = metadataReader(f.db);
  assertPublic(readPolicyTasks(guarded.db).map(entry => entry.task), [initial]);
  value.assignment.renewalNumber = 19;
  value.assignment.renewedAt = '2026-12-12T03:00:00.000Z';
  f.write(value, '101');
  const after = readPolicyTasks(guarded.db, { roleId: ROLE });
  assertPublic(after.map(entry => entry.task), [value]);
  assert.equal(after[0].task.revision, 7);
  assert.equal(after[0].nativeRevision, '101');
  delete value.assignment.renewalNumber;
  f.write(value, '102');
  const legacyUnknown = readInventoryPage(guarded.db, { metadataOnly: true });
  assertPublic(legacyUnknown.tasks, [value]);
  assert.equal(Object.hasOwn(legacyUnknown.tasks[0].assignment, 'renewalNumber'), false);
});

test('projection does not turn unknown renewal data or null/absent assignments into counter zero', t => {
  const f = fixture(t);
  // Projection is lossless coordination selection, not domain admission. An
  // explicit old unknown is not made valid and is never silently changed to 0.
  const unknownCounter = task('a-explicit-null', { counter: null });
  const nullAssignment = task('b-null-assignment', { counter: 0 }); nullAssignment.assignment = null;
  const absentAssignment = task('c-absent-assignment', { counter: 0 }); delete absentAssignment.assignment;
  for (const [index, value] of [unknownCounter, nullAssignment, absentAssignment].entries()) f.write(value, String(index + 40));
  const guarded = metadataReader(f.db);
  const rows = readPolicyTasks(guarded.db, { roleId: ROLE }).map(entry => entry.task);
  assert.equal(Object.hasOwn(rows[0].assignment, 'renewalNumber'), true);
  assert.equal(rows[0].assignment.renewalNumber, null);
  assert.equal(rows[1].assignment, null);
  assert.equal(Object.hasOwn(rows[2], 'assignment'), false);
  assert.equal(JSON.stringify(rows).includes(PRIVATE), false);
});

function oldCache(f, values) {
  values.forEach((value, index) => f.write(value, String(index + 50)));
  // v2 used the same tables/indexes; its assignment whitelist omitted this field.
  const update = f.db.prepare('UPDATE task_meta SET metadata_json=? WHERE task_id=?');
  for (const row of f.db.prepare('SELECT task_id,metadata_json FROM task_meta').all()) {
    const projected = JSON.parse(row.metadata_json);
    if (projected.assignment !== null && typeof projected.assignment === 'object') {
      delete projected.assignment.renewalNumber;
    }
    update.run(JSON.stringify(projected), row.task_id);
  }
  // Deliberately stale derived rows have no authoritative parent. Old caches
  // may have been built with FK enforcement off; rebuilding must remove them.
  const orphan = task('z-orphan-cache', { includeCounter: false });
  const foreignKeys = f.db.prepare('PRAGMA foreign_keys').get().foreign_keys;
  f.db.exec('PRAGMA foreign_keys=OFF');
  try {
  f.db.prepare('INSERT INTO task_meta SELECT ?,native_revision,title,state,role,resource,priority,' +
    'created_ms,?,? FROM task_meta WHERE task_id=?')
    .run(orphan.id, Buffer.from(orphan.id, 'utf8'), JSON.stringify(publicTask(orphan)), values[0].id);
  f.db.prepare('INSERT INTO task_run_membership VALUES (?,?,?,?)')
    .run('orphan-run', orphan.id, 1, 1);
  f.db.prepare('INSERT INTO task_dependencies VALUES (?,?)')
    .run(orphan.id, 'orphan-dependency');
  } finally {
    f.db.exec('PRAGMA foreign_keys=' + (foreignKeys ? 'ON' : 'OFF'));
  }
  f.db.prepare("UPDATE meta SET value='2' WHERE key='taskProjectionVersion'").run();
}
function projectionRows(db) {
  return {
    version: db.prepare("SELECT value FROM meta WHERE key='taskProjectionVersion'").get().value,
    tables: ['task_meta', 'task_run_membership', 'task_dependencies'].map(table => ({
      table, rows: db.prepare('SELECT * FROM ' + table + ' ORDER BY 1,2').all(),
    })),
  };
}

test('stale v2 cache refuses reads until explicit transaction backfills v3 without changing authority', t => {
  const f = fixture(t), values = cases();
  oldCache(f, values);
  const before = originalRows(f.db), stale = projectionRows(f.db);
  for (const table of ['task_meta', 'task_run_membership', 'task_dependencies']) {
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM ' + table + ' WHERE task_id=?').get('z-orphan-cache').n, 1);
  }
  const guarded = metadataReader(f.db);
  assert.throws(() => readInventoryPage(guarded.db, { metadataOnly: true }), error =>
    error.code === 'MIGRATION_REQUIRED' && error.details.installedVersion === '2' && error.details.requiredVersion === '3');
  assert.throws(() => readPolicyTasks(guarded.db, { roleId: ROLE }), { code: 'MIGRATION_REQUIRED' });
  assert.deepEqual(projectionRows(f.db), stale, 'An ordinary reader cannot repair the derived cache.');
  f.db.exec('BEGIN');
  try {
    assert.equal(initializeProjection(f.db), true);
    f.db.exec('COMMIT');
  } catch (error) {
    if (f.db.isTransaction) f.db.exec('ROLLBACK');
    throw error;
  }
  assert.equal(projectionRows(f.db).version, '3');
  for (const table of ['task_meta', 'task_run_membership', 'task_dependencies']) {
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM ' + table + ' WHERE task_id=?').get('z-orphan-cache').n, 0);
  }
  assertPublic(readPolicyTasks(guarded.db).map(entry => entry.task), values);
  assertPublic(readInventoryPage(guarded.db, { metadataOnly: true }).tasks, values);
  assert.deepEqual(originalRows(f.db), before);
  const rebuilt = projectionRows(f.db);
  assert.equal(initializeProjection(f.db), false);
  assert.deepEqual(projectionRows(f.db), rebuilt, 'Current explicit init is idempotent.');
});

test('interrupted v2 backfill rolls back partial metadata and version under the caller transaction', t => {
  const f = fixture(t), values = cases();
  oldCache(f, values);
  const before = originalRows(f.db), stale = projectionRows(f.db), stop = new Error('original-budget-stop');
  let partialWriteObserved = false, emptyCacheObserved = false;
  f.db.exec('BEGIN');
  try {
    assert.throws(() => initializeProjection(f.db, { checkBudget() {
      const row = f.db.prepare('SELECT metadata_json FROM task_meta WHERE task_id=?').get(values[0].id);
      if (row === undefined) emptyCacheObserved = true;
      if (row !== undefined && Object.hasOwn(JSON.parse(row.metadata_json).assignment, 'renewalNumber')) {
        partialWriteObserved = true;
        throw stop;
      }
    } }), error => error === stop);
  } finally {
    f.db.exec('ROLLBACK');
  }
  assert.equal(emptyCacheObserved, true, 'The explicit rebuild clears stale derived rows before repopulating.');
  assert.equal(partialWriteObserved, true, 'Cancellation follows a real derived-row write.');
  assert.deepEqual(originalRows(f.db), before);
  assert.deepEqual(projectionRows(f.db), stale, 'No partial cache or premature version marker survives rollback.');
  assert.throws(() => readPolicyTasks(f.db), { code: 'MIGRATION_REQUIRED' });
});
