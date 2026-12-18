import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { readPolicyTasks } from '../src/sqlite-projection.mjs';
import { encodeSqlString } from '../src/sqlite-utf8-strings.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { canonicalJSON } from '../src/store.mjs';

const PROJECT = 'sqlite-role-tasks-fixture';
const ACTOR = { sessionUuid: 'bfb52d76-f515-47b9-b7a4-fbbca59f7b8f', name: 'Metadata fixture', role: null };
const ROLE = 'opaque\u0000role-\u{10000}';
const OTHER_ROLE = 'opaque\u0000role-\ufffd';
const HISTORY = 'ROLE_TASKS_HISTORY_MUST_NOT_BE_FETCHED';
const PRIVATE_ROLE = 'ROLE_TASKS_UNRELATED_METADATA_MUST_NOT_BE_FETCHED';
const code = expected => error => error?.code === expected;

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'shift-role-tasks-')));
  const options = { dbPath: join(root, 'coordination.sqlite'), projectId: PROJECT };
  const writer = createSqliteClient(options);
  const reader = createSqliteClient({ ...options, readOnly: true });
  t.after(() => {
    reader.close();
    writer.close();
    rmSync(root, { recursive: true, force: true });
  });
  writer.call('init');
  return { root, options, writer, reader };
}

// Genuine engine writes maintain the authoritative task, physical history,
// derived metadata, ledger and immutable receipt in their normal transaction.
function putTask(client, id, patch = {}) {
  const snapshot = client.call('snapshot');
  const prior = snapshot.tasks.find(entry => entry.task.id === id);
  const seq = snapshot.ledger.seq + 1;
  const at = new Date(Date.UTC(2026, 11, 10, 12) + seq * 1000).toISOString();
  const task = JSON.parse(JSON.stringify({
    id, projectId: PROJECT, title: 'Metadata fixture', state: 'open', role: ROLE,
    resource: null, priority: 2, dependencies: [], assignment: null, assignmentGeneration: 0,
    acceptance: { criterion: 'Read only selected role metadata.' },
    comments: [], runHistory: [], run: null, blocker: null, nextAction: '',
    createdAt: at, ...(prior?.task ?? {}), ...patch,
    revision: (prior?.task.revision ?? 0) + 1, updatedAt: at,
  }));
  const requestId = randomUUID(), operation = prior ? 'comment' : 'create';
  const request = {
    projectId: PROJECT, operation, targetId: prior ? id : null, actor: ACTOR,
    expectedRevision: prior?.task.revision ?? null,
    assignmentId: prior?.task.assignment?.id ?? null, input: { id, patch },
  };
  const requestCanonical = canonicalJSON(JSON.parse(JSON.stringify(request)));
  const result = { task, eventSeq: seq, requestId };
  client.call('commit', {
    expectedLedger: snapshot.ledger, expectedPolicyRevision: snapshot.rolePolicy.header?.revision ?? null,
    target: { id, expectedNativeRevision: prior?.nativeRevision ?? null, task },
    readGuards: [], resourceChanges: [],
    event: {
      seq, id: randomUUID(), projectId: PROJECT, taskId: id, action: operation, at, actor: ACTOR,
      beforeRevision: prior?.task.revision ?? 0, afterRevision: task.revision,
      details: { requestId },
    },
    receipt: {
      requestId, operation, at, requestCanonical, result,
      digest: createHash('sha256').update(requestCanonical).digest('hex'),
    },
  });
  return task;
}

function history() {
  const body = HISTORY + ':'.repeat(4096);
  return {
    comments: Array.from({ length: 8 }, (_, index) => ({ id: 'comment-' + index, text: body })),
    runHistory: Array.from({ length: 8 }, (_, index) => ({
      runId: 'old-run-' + index, state: 'completed', evidence: { text: body },
    })),
  };
}

// Observe actual rows and parsing; never replace a result with a mock. A small
// outward DTO alone cannot prove that unrelated JSON was not fetched first.
function observeRead(work) {
  const prepare = DatabaseSync.prototype.prepare, exec = DatabaseSync.prototype.exec, parse = JSON.parse;
  const trace = { statements: [], executed: [], fetchedForbidden: false, parsedForbidden: false };
  const forbidden = text => typeof text === 'string'
    && (text.includes(HISTORY) || text.includes(PRIVATE_ROLE));
  function inspect(value) {
    if (typeof value === 'string') trace.fetchedForbidden ||= forbidden(value);
    else if (Array.isArray(value)) value.forEach(inspect);
    else if (value && typeof value === 'object' && !ArrayBuffer.isView(value)) Object.values(value).forEach(inspect);
  }
  DatabaseSync.prototype.exec = function (sql) {
    trace.executed.push(sql);
    return Reflect.apply(exec, this, [sql]);
  };
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    const statement = Reflect.apply(prepare, this, [sql, ...args]);
    return new Proxy(statement, {
      get(target, property) {
        const member = Reflect.get(target, property, target);
        if (property === 'all' || property === 'get') return (...parameters) => {
          const value = Reflect.apply(member, target, parameters);
          trace.statements.push({ sql, method: property, parameters,
            rows: Array.isArray(value) ? value.length : value === undefined ? 0 : 1 });
          inspect(value);
          return value;
        };
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
  };
  JSON.parse = function (text, ...args) {
    trace.parsedForbidden ||= forbidden(text);
    return Reflect.apply(parse, this, [text, ...args]);
  };
  try { return { value: work(), trace }; }
  finally {
    JSON.parse = parse;
    DatabaseSync.prototype.prepare = prepare;
    DatabaseSync.prototype.exec = exec;
  }
}

test('SQLite roleTasks reads one indexed metadata cohort without unrelated roles or task history', t => {
  const f = fixture(t);
  putTask(f.writer, 'a-null\u0000', { state: 'completed', ...history() });
  putTask(f.writer, 'b-missing\u{10000}', { state: 'blocked', assignment: undefined });
  const malformed = {
    id: 'old-assignment', generation: 'unknown', expiresAt: ['not-a-UTC-string'],
    holder: { sessionUuid: ['not-a-UUID'], name: 7 },
  };
  putTask(f.writer, 'c-malformed\u{10ffff}', { state: 'awaiting_author', assignment: malformed });
  const excluded = 'task-\u{10000}', retained = 'task-\ufffd';
  putTask(f.writer, excluded, { ...history() });
  putTask(f.writer, retained, { state: 'cancelled' });
  putTask(f.writer, 'unrelated-role', { role: OTHER_ROLE, title: PRIVATE_ROLE, ...history() });
  const before = f.writer.call('export');

  const observed = observeRead(() => f.reader.call('roleTasks', { roleId: ROLE, excludeTaskId: excluded }));
  assert.deepEqual(Object.keys(observed.value).sort(), ['ledger', 'tasks']);
  assert.deepEqual(observed.value.ledger, before.ledger);
  const ids = ['a-null\u0000', 'b-missing\u{10000}', 'c-malformed\u{10ffff}', retained].sort();
  assert.deepEqual(observed.value.tasks.map(entry => entry.task.id), ids);
  const tasks = new Map(observed.value.tasks.map(entry => [entry.task.id, entry.task]));
  assert.equal(tasks.get(ids[0]).assignment, null);
  assert.equal(Object.hasOwn(tasks.get('b-missing\u{10000}'), 'assignment'), false);
  assert.deepEqual(tasks.get('c-malformed\u{10ffff}').assignment, malformed);
  // This is stored projected metadata, not reconstruction of old primitive or
  // array assignments which the historical projection writer already reduced.
  assert.equal(tasks.get('a-null\u0000').state, 'completed');
  assert.equal(tasks.get('c-malformed\u{10ffff}').state, 'awaiting_author');
  assert.equal(tasks.get(retained).state, 'cancelled', 'The storage port does not decide productive occupancy.');
  for (const entry of observed.value.tasks) {
    assert.equal(entry.nativeRevision, before.tasks.find(item => item.task.id === entry.task.id).nativeRevision);
    assert.equal(entry.task.role, ROLE);
    assert.equal(Object.hasOwn(entry.task, 'comments'), false);
    assert.equal(Object.hasOwn(entry.task, 'runHistory'), false);
    assert.equal(Object.hasOwn(entry.task, 'acceptance'), false);
  }
  assert.equal(observed.trace.fetchedForbidden, false);
  assert.equal(observed.trace.parsedForbidden, false);
  const selected = observed.trace.statements.filter(item => /\bFROM task_meta\b/.test(item.sql));
  assert.equal(selected.length, 1);
  assert.match(selected[0].sql, /INDEXED BY task_meta_role_order WHERE role=\? AND task_id<>\?/);
  assert.deepEqual(selected[0].parameters, [encodeSqlString(ROLE), encodeSqlString(excluded)]);
  assert.equal(selected[0].rows, ids.length);
  assert.equal(observed.trace.statements.some(item => /\b(?:FROM|JOIN)\s+(?:tasks|task_comments|task_run_history|resources|events|receipts)\b/i.test(item.sql)), false);
  assert.equal(observed.trace.executed.filter(sql => sql === 'BEGIN').length, 1);
  assert.equal(observed.trace.executed.filter(sql => sql === 'COMMIT').length, 1);
  assert.equal(observed.trace.executed.some(sql => /\bBEGIN IMMEDIATE\b|^\s*(?:INSERT|UPDATE|DELETE|CREATE|DROP|ALTER|REPLACE)\b/i.test(sql)), false);
  assert.deepEqual(f.reader.call('roleTasks', { roleId: 'absent-role' }), { tasks: [], ledger: before.ledger });
  assert.deepEqual(f.writer.call('export'), before, 'Read metadata without changing authoritative records.');
});

test('SQLite roleTasks and ledger remain in the original read snapshot and budget', t => {
  const f = fixture(t);
  putTask(f.writer, 'before');
  let first, repeated;
  f.reader.readTransaction(() => {
    first = f.reader.call('roleTasks', { roleId: ROLE });
    putTask(f.writer, 'committed-by-peer');
    repeated = f.reader.call('roleTasks', { roleId: ROLE });
  });
  assert.deepEqual(repeated, first, 'A peer commit cannot mix a later ledger with the earlier role cohort.');
  const after = f.reader.call('roleTasks', { roleId: ROLE });
  assert.equal(after.ledger.seq, first.ledger.seq + 1);
  assert.deepEqual(after.tasks.map(entry => entry.task.id), ['before', 'committed-by-peer']);

  let clock = 0;
  const operationContext = createExecutionContext({ deadlineMs: 100 }, { now: () => clock });
  f.reader.readTransaction(() => {
    clock = 100;
    const observed = observeRead(() => assert.throws(
      () => f.reader.call('roleTasks', { roleId: ROLE }, { deadlineMs: 60000 }),
      code('RUN_DEADLINE_EXCEEDED')));
    assert.deepEqual(observed.trace.statements, []);
    assert.deepEqual(observed.trace.executed, []);
  }, { operationContext });
  assert.deepEqual(f.reader.call('roleTasks', { roleId: ROLE }), after);
});

test('SQLite refuses an unpaired role or task name without creating a replacement record', t => {
  const f = fixture(t);
  putTask(f.writer, 'task-\ufffd', { role: OTHER_ROLE });
  const before = f.writer.call('export');
  for (const [id, role] of [['task-\ud800', ROLE], ['task-\udc00', ROLE], ['invalid-role', 'opaque\u0000role-\ud800']]) {
    assert.throws(() => putTask(f.writer, id, { role }), error =>
      error.code === 'INVALID_INPUT' && Boolean(error.details?.field));
  }
  assert.deepEqual(f.writer.call('export'), before);
});

test('SQLite roleTasks refuses conflicting selections and invalid opaque IDs without initialization', t => {
  const f = fixture(t);
  putTask(f.writer, 'selected');
  const before = f.writer.call('export');
  for (const input of [
    {}, null, { roleId: null }, { roleId: '' }, { roleId: [ROLE] },
    { roleId: ROLE, excludeTaskId: null }, { roleId: ROLE, excludeTaskId: '' },
    { roleId: ROLE, excludeTaskId: ['selected'] },
    { roleId: ROLE, taskId: 'selected' }, { roleId: ROLE, fullTaskIds: ['selected'] },
  ]) assert.throws(() => f.reader.call('roleTasks', input), code('INVALID_INPUT'));

  const raw = new DatabaseSync(f.options.dbPath, { readOnly: true, allowExtension: false });
  try {
    for (const selection of [
      { taskId: 'selected', roleId: ROLE },
      { excludeTaskId: 'selected' },
      { roleId: ROLE, fullTaskIds: ['selected'] },
    ]) assert.throws(() => readPolicyTasks(raw, selection), code('INVALID_INPUT'));
    const selected = readPolicyTasks(raw, { taskId: 'selected' });
    assert.equal(selected.length, 1, 'The previous exact-task metadata selection is retained.');
    assert.equal(selected[0].task.id, 'selected');
  } finally { raw.close(); }
  assert.deepEqual(f.writer.call('export'), before);

  const absentPath = join(f.root, 'absent.sqlite');
  const absent = createSqliteClient({ dbPath: absentPath, projectId: PROJECT, readOnly: true });
  try {
    assert.throws(() => absent.call('roleTasks', { roleId: ROLE }), code('NOT_INITIALIZED'));
    for (const suffix of ['', '-wal', '-shm']) assert.equal(existsSync(absentPath + suffix), false);
  } finally { absent.close(); }
});
