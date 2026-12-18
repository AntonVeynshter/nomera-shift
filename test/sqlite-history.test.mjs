import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { encodeSqlString } from '../src/sqlite-utf8-strings.mjs';
import { buildShortReceipt } from '../src/sqlite-short-receipt.mjs';
import { exportLegacySqlite } from '../src/sqlite-legacy-export.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { canonicalJSON, openStore, readTaskHistoryPage, readTaskInventory } from '../src/store.mjs';
import { runCLI } from '../src/cli.mjs';
import { initializeProject } from '../src/profile-composition.mjs';

const legacy = JSON.parse(fs.readFileSync(new URL('./fixtures/beads-export-v1.json', import.meta.url), 'utf8'));
const PROJECT = legacy.projectId;
const ARRAY_TASK = 'fixture-legacy-task-a';
const OTHER_TASK = 'fixture-legacy-task-b';
const ABSENT = Symbol('absent fixture property');
const hash = text => createHash('sha256').update(text, 'utf8').digest('hex');
const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
const clone = value => structuredClone(value);
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;

// Literal historical schema 1, independent of current production DDL.
// No projection/history tables or production initializer seed this source.
const V1_SCHEMA = [
  'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
  'CREATE TABLE tasks (id TEXT PRIMARY KEY, native_revision TEXT NOT NULL, json TEXT NOT NULL);',
  'CREATE TABLE resources (id TEXT PRIMARY KEY, native_revision TEXT NOT NULL, json TEXT NOT NULL);',
  'CREATE TABLE events (seq INTEGER PRIMARY KEY, task_id TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE, json TEXT NOT NULL);',
  'CREATE INDEX events_task_seq ON events(task_id, seq);',
  'CREATE TABLE receipts (request_id TEXT PRIMARY KEY, digest TEXT NOT NULL, operation TEXT NOT NULL,',
  '  at TEXT NOT NULL, request_canonical TEXT NOT NULL, result_json TEXT NOT NULL);',
].join('\n');

function historyOrder(task, comments, runHistory) {
  const { id, comments: ignoredComments, runHistory: ignoredRuns, ...rest } = clone(task);
  const value = { id };
  if (comments !== ABSENT) value.comments = clone(comments);
  value.beforeHistory = { text: 'Keep this property position.' };
  Object.assign(value, rest);
  if (runHistory !== ABSENT) value.runHistory = clone(runHistory);
  value.afterHistory = { exact: ['extension', '\u03a9', null] };
  return value;
}

function portableFixture() {
  const data = clone(legacy);
  const selected = data.tasks.find(entry => entry.task.id === ARRAY_TASK);
  const actor = clone(selected.task.assignment.holder);
  const comment = {
    id: 'repeated-comment-id', kind: 'question', text: '\u03a9'.repeat(560),
    createdAt: '2026-12-10T00:01:00.000Z', actor, readBy: [],
    resolution: null, custom: { keep: 'comment extension' },
  };
  const run = {
    runId: 'repeated-run-id', state: 'completed', archivedAt: '2026-12-10T00:02:00.000Z',
    verification: { exact: '\u03a9'.repeat(560), accepted: true },
    outcome: { code: 0, extension: ['retained', null] },
  };
  selected.task = historyOrder(selected.task,
    [comment, { ...clone(comment), text: 'Second ordinal with the same optional ID.' }, clone(comment)],
    [run, { ...clone(run), archivedAt: '2026-12-10T00:03:00.000Z' }, clone(run)]);
  selected.nativeRevision = '-19'; // Native tokens are opaque signed decimal strings.
  const other = data.tasks.find(entry => entry.task.id === OTHER_TASK);
  other.task = historyOrder(other.task,
    [{ id: 'other-comment', text: 'UNSELECTED_HISTORY:' + 'x'.repeat(4096) }],
    [{ runId: 'other-run', evidence: 'UNSELECTED_HISTORY:' + 'y'.repeat(4096) }]);

  const knownQuestion = { ...clone(comment), id: 'known-question', text: 'Retained question',
    resolved: false, readBy: [clone(legacy.receipts[0].request.actor)] };
  const knownNote = { ...clone(comment), id: 'known-note', kind: 'note', text: 'Retained note' };
  const missingReadBy = { ...clone(knownQuestion), id: 'missing-reader-history' };
  delete missingReadBy.readBy;
  const variants = [
    ['absent', ABSENT, ABSENT], ['null', null, null],
    ['non-array', { old: 'comment object' }, { old: 'run object' }], ['empty', [], []],
    ['null-item', [null], []],
    ['question-null-item', [{ ...clone(comment), resolved: false }, null], []],
    ['primitive-item', [7], []],
    ['readby-absent', [clone(missingReadBy)], []],
    ['readby-null', [{ ...clone(knownQuestion), readBy: null }], []],
    ['readby-mixed-absent', [clone(knownQuestion), clone(missingReadBy)], []],
    ['readby-mixed-null-field', [clone(knownQuestion), { ...clone(missingReadBy), readBy: null }], []],
    ['readby-non-array', [{ ...clone(comment), readBy: { legacyReader: actor } }], []],
    ['readby-null-item', [{ ...clone(comment), readBy: [null] }], []],
    ['readby-mixed-null', [{ ...clone(comment), readBy: [clone(actor), null] }], []],
    ['readby-missing-identity', [{ ...clone(knownQuestion), readBy: [{}] }], []],
    ['readby-invalid-identity', [{ ...clone(knownQuestion), readBy: [{ sessionUuid: 'legacy-reader' }] }], []],
    ['readby-mixed-opaque', [{ ...clone(knownQuestion), readBy: [clone(actor), { retained: 'unknown reader' }] }], []],
    ['missing-kind-item', [{ id: 'opaque', text: 'No retained discriminator' }], []],
    ['unsupported-kind-item', [{ id: 'opaque', kind: 'legacy-question', text: 'Opaque kind' }], []],
    ['mixed-known-opaque', [clone(knownQuestion), { id: 'opaque', text: 'Unknown kind' }], []],
    ['note-kind', [clone(knownNote)], []],
    ['question-kind', [clone(knownQuestion)], []],
    ['mixed-known-kinds', [clone(knownNote), clone(knownQuestion),
      { ...clone(knownQuestion), id: 'second-question', text: 'Second retained question', readBy: [] },
      { ...clone(missingReadBy), id: 'resolved-question', resolved: true },
      { ...clone(missingReadBy), id: 'resolved-null-readby', resolved: true, readBy: null }], []],
  ];
  for (const [name, comments, runs] of variants) {
    const id = 'history-layout-' + name;
    const task = historyOrder({
      ...clone(other.task), id, revision: 1, state: 'open', title: 'Legacy ' + name,
      role: null, resource: null, dependencies: [], assignment: null, assignmentGeneration: 0,
      run: null, lastConfirmed: null, lastVerified: null, authorAcceptance: null,
    }, comments, runs);
    const requestId = 'history-create-' + name, at = task.updatedAt;
    const request = { projectId: PROJECT, operation: 'create', targetId: null, actor,
      expectedRevision: null, assignmentId: null, input: { id, title: task.title } };
    const requestCanonical = canonicalJSON(request);
    const seq = data.ledger.seq + 1;
    const event = { seq, id: 'history-event-' + name, projectId: PROJECT, taskId: id,
      action: 'create', at, actor, beforeRevision: 0, afterRevision: 1,
      details: { requestId, stateBefore: null, stateAfter: 'open', assignmentBefore: null, assignmentAfter: null } };
    data.tasks.push({ nativeRevision: '9007199254740993123', task });
    data.events.push(event);
    data.receipts.push({ requestId, digest: hash(requestCanonical), operation: 'create', at,
      request, requestCanonical, result: { task: clone(task), eventSeq: seq, requestId } });
    data.ledger = { seq, nativeRevision: (BigInt(data.ledger.nativeRevision) + 1n).toString() };
  }
  return data;
}

function fixture(t, { historical = true } = {}) {
  const directory = fs.realpathSync.native(fs.mkdtempSync(
    path.join(fs.realpathSync.native(os.tmpdir()), 'shift-sqlite-history-')));
  const sourcePath = path.join(directory, 'original.sqlite');
  // Keep the retained fixture receipts live independent of the host clock.
  const options = { dbPath: path.join(directory, 'coordination.sqlite'), projectId: PROJECT,
    now: () => Date.parse('2026-12-10T15:26:00.000Z') };
  const clients = [];
  const open = more => {
    const client = createSqliteClient({ ...options, ...more });
    clients.push(client);
    return client;
  };
  t.after(() => {
    const failures = [];
    for (const client of clients) {
      try { client.close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'History fixture connections did not close.');
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const data = portableFixture();
  if (historical) {
    const db = new DatabaseSync(sourcePath);
    try {
      db.exec(V1_SCHEMA);
      const meta = db.prepare('INSERT INTO meta(key,value) VALUES (?,?)');
      meta.run('projectId', PROJECT);
      meta.run('schemaVersion', '1');
      // Formatting/order and opaque metadata are preserved, not reconstructed.
      meta.run('ledger', JSON.stringify({ nativeRevision: data.ledger.nativeRevision, seq: data.ledger.seq }, null, 2));
      meta.run('importDigest', hash(JSON.stringify(data)));
      meta.run('legacyExtension', '{ "unchanged": true }\n');
      const task = db.prepare('INSERT INTO tasks(id,native_revision,json) VALUES (?,?,?)');
      for (const entry of data.tasks) task.run(entry.task.id, entry.nativeRevision, JSON.stringify(entry.task));
      const resource = db.prepare('INSERT INTO resources(id,native_revision,json) VALUES (?,?,?)');
      for (const entry of data.resources) resource.run(entry.resourceId, entry.nativeRevision, JSON.stringify(entry.record));
      const event = db.prepare('INSERT INTO events(seq,task_id,request_id,json) VALUES (?,?,?,?)');
      for (const entry of data.events) event.run(entry.seq, entry.taskId, entry.details.requestId, JSON.stringify(entry));
      const receipt = db.prepare('INSERT INTO receipts(request_id,digest,operation,at,request_canonical,result_json) VALUES (?,?,?,?,?,?)');
      for (const entry of data.receipts) receipt.run(entry.requestId, entry.digest, entry.operation, entry.at,
        entry.requestCanonical, JSON.stringify(entry.result, null, 2) + '\n');
    } finally { db.close(); }
  }
  return { directory, sourcePath, options, data, open };
}

function inspect(dbPath, operation) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return operation(db); }
  finally { db.close(); }
}

function logicalState(dbPath) {
  return inspect(dbPath, db => {
    const schema = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name")
      .all().map(row => ({ ...row }));
    const tables = {};
    for (const { name } of schema.filter(row => row.type === 'table')) {
      tables[name] = db.prepare('SELECT * FROM "' + name.replaceAll('"', '""') + '"')
        .all().map(row => ({ ...row })).sort((a, b) => compare(JSON.stringify(a), JSON.stringify(b)));
    }
    return { schema, tables };
  });
}

// This source retains its original v1 import document. A schema-1 file itself
// cannot be exported by the schema-3/4 reader, nor upgraded in place.
function importHistory(f, client) {
  const marker = inspect(f.sourcePath, db => db.prepare("SELECT value FROM meta WHERE key='importDigest'").get());
  assert.equal(marker.value, hash(JSON.stringify(f.data)));
  assert.deepEqual(client.call('import', { data: f.data }), { projectId: PROJECT, imported: true });
}

function expectedTask(task) {
  const current = clone(task);
  if (current.assignment) current.assignment.renewalNumber = 0;
  return current;
}

function currentPortable(data) {
  assert.equal(data.format, 'shift.sqlite-export.v1');
  const requestEvents = [], receipts = [];
  for (const event of data.events) {
    const { requestId } = event.details;
    const { digest, operation, at, request, result: { task, eventSeq } } =
      data.receipts.find(entry => entry.requestId === requestId);
    const actorId = request.actor.sessionUuid;
    assert.equal(eventSeq, event.seq);
    requestEvents.push({ requestId, digest, operation, actorId, at, eventSeq });
    const result = { state: task.state };
    if (operation === 'claim') Object.assign(result, {
      assignmentId: task.assignment.id, assignmentGeneration: task.assignment.generation, expiresAt: task.assignment.expiresAt,
    });
    if (operation === 'comment') result.commentId = event.details.commentId;
    if (operation === 'wait' || operation === 'resume') result.runId = task.run.runId;
    receipts.push({ requestId, digest, operation, actorId, projectId: PROJECT, target: { kind: 'task', id: task.id },
      at, expiresAt: new Date(Date.parse(at) + 86400000).toISOString(), revision: task.revision, eventSeq, result });
  }
  return { ...data, format: 'shift.sqlite-export.v5',
    tasks: data.tasks.map(entry => ({ ...entry, task: expectedTask(entry.task) })),
    rolePolicy: { projectId: data.projectId, header: null, roles: [] }, requestEvents, receipts };
}

function sortedPortable(data) {
  return { ...data,
    tasks: [...data.tasks].sort((a, b) => compare(a.task.id, b.task.id)),
    resources: [...data.resources].sort((a, b) => compare(a.resourceId, b.resourceId)),
    receipts: [...data.receipts].sort((a, b) => compare(a.requestId, b.requestId)),
  };
}

function assertSchema7(f, client) {
  const state = logicalState(f.options.dbPath);
  assert.equal(state.tables.meta.find(row => row.key === 'schemaVersion').value, '7');
  assert.ok(state.tables.task_comments && state.tables.task_run_history);
  const expectedData = currentPortable(f.data);
  assert.deepEqual(sortedPortable(client.call('export')), sortedPortable(expectedData));
  assert.ok(state.tables.events.every(row => row.subject_kind === 'task'));
  assert.equal(state.tables.meta.find(row => row.key === 'importDigest').value, hash(JSON.stringify(f.data)));
  for (const row of state.tables.receipts) {
    assert.ok(Buffer.byteLength(row.json, 'utf8') <= 2048);
    assert.equal(row.expires_ms, Date.parse(JSON.parse(row.json).expiresAt));
  }
  for (const entry of expectedData.tasks) {
    const actual = client.call('getTask', { taskId: entry.task.id }).task;
    assert.deepEqual(actual, entry.task);
    assert.deepEqual(Object.keys(actual), Object.keys(entry.task));
    assert.equal(JSON.stringify(actual), JSON.stringify(entry.task), 'Hydration keeps the original property order.');
    const core = state.tables.tasks.find(row => row.id === encodeSqlString(entry.task.id));
    const stored = JSON.parse(core.json);
    for (const [field, count] of [['comments', 'comments_count'], ['runHistory', 'run_history_count']]) {
      assert.equal(Object.hasOwn(stored, field), Object.hasOwn(entry.task, field));
      if (Array.isArray(entry.task[field])) {
        assert.equal(core[count], entry.task[field].length);
        assert.equal(stored[field], null, 'Only actual arrays are physically separated.');
      } else {
        assert.equal(core[count], null);
        assert.deepEqual(stored[field], entry.task[field]);
      }
    }
  }
  const comments = state.tables.task_comments.filter(row => row.task_id === encodeSqlString(ARRAY_TASK)).sort((a, b) => a.ordinal - b.ordinal);
  const runs = state.tables.task_run_history.filter(row => row.task_id === encodeSqlString(ARRAY_TASK)).sort((a, b) => a.ordinal - b.ordinal);
  const expected = f.data.tasks.find(entry => entry.task.id === ARRAY_TASK).task;
  assert.deepEqual(comments.map(row => row.ordinal), [0, 1, 2]);
  assert.deepEqual(runs.map(row => row.ordinal), [0, 1, 2]);
  assert.deepEqual(comments.map(row => JSON.parse(row.json)), expected.comments);
  assert.deepEqual(runs.map(row => JSON.parse(row.json)), expected.runHistory);
  return state;
}

// One disclosed fault after a genuine child-row write. No fake SQLite results,
// application hook or retry is used; the engine must issue its real ROLLBACK.
function failAfterFirstChildWrite(operation, beforeArm = () => {}) {
  const prepare = DatabaseSync.prototype.prepare, exec = DatabaseSync.prototype.exec;
  const trace = { childWrites: 0, injected: 0, rollbacks: 0, commits: 0 };
  let armed = false;
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    const statement = Reflect.apply(prepare, this, [sql, ...args]);
    if (!/\bINSERT\s+INTO\s+task_comments\b/i.test(sql)) return statement;
    return new Proxy(statement, {
      get(target, property) {
        const member = Reflect.get(target, property, target);
        if (property === 'run') return (...parameters) => {
          const result = Reflect.apply(member, target, parameters);
          if (armed) {
            trace.childWrites++;
            if (trace.injected++ === 0) throw Object.assign(new Error('Controlled failure after a real child-row write.'),
              { code: 'FIXTURE_CHILD_WRITE' });
          }
          return result;
        };
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
  };
  DatabaseSync.prototype.exec = function (sql) {
    const result = Reflect.apply(exec, this, [sql]);
    if (armed && sql.trim() === 'ROLLBACK') trace.rollbacks++;
    if (armed && sql.trim() === 'COMMIT') trace.commits++;
    return result;
  };
  let value, error;
  try {
    beforeArm();
    armed = true;
    value = operation();
  } catch (cause) { error = cause; }
  finally {
    armed = false;
    DatabaseSync.prototype.prepare = prepare;
    DatabaseSync.prototype.exec = exec;
  }
  return { value, error, trace };
}

test('SQLite refuses in-place schema 1 changes and imports the retained v1 document into schema 5', t => {
  const f = fixture(t), before = logicalState(f.sourcePath);
  const source = { ...f.options, dbPath: f.sourcePath };
  assert.deepEqual(Object.keys(before.tables).sort(), ['events', 'meta', 'receipts', 'resources', 'tasks']);
  const reader = f.open({ ...source, readOnly: true });
  try { assert.throws(() => reader.call('snapshot'), { code: 'MIGRATION_REQUIRED' }); }
  finally { reader.close(); }
  let unexpected;
  try {
    assert.throws(() => { unexpected = openStore(source); }, { code: 'MIGRATION_REQUIRED' });
  } finally { unexpected?.close(); }
  assert.throws(() => f.open(source).call('init'), { code: 'MIGRATION_REQUIRED' });
  assert.throws(() => exportLegacySqlite({ ...source, operationContext: createExecutionContext() }),
    { code: 'MIGRATION_REQUIRED', details: { field: 'schemaVersion', schemaVersion: '1' } });
  assert.deepEqual(logicalState(f.sourcePath), before, 'Schema 1 and its full original receipts remain untouched.');
  assert.equal(fs.existsSync(f.options.dbPath), false);

  const client = f.open();
  importHistory(f, client);
  assert.deepEqual(client.call('init'), { projectId: PROJECT, initialized: false });
  const imported = assertSchema7(f, client);
  // The first getTask can run one due cleanup, not a second import.
  const migrated = logicalState(f.options.dbPath);
  const marker = migrated.tables.meta.find(row => row.key === 'receiptMaintenance');
  assert.equal(JSON.parse(marker.value).pending, false);
  const original = clone(migrated);
  original.tables.meta = original.tables.meta.filter(row => row.key !== 'receiptMaintenance');
  assert.deepEqual(original, imported);
  assert.deepEqual(client.call('init'), { projectId: PROJECT, initialized: false });
  assert.deepEqual(client.call('import', { data: f.data }), { projectId: PROJECT, imported: false });
  assert.deepEqual(logicalState(f.options.dbPath), migrated, 'Repeated explicit init/import is a logical no-op.');
  const changed = clone(f.data);
  changed.tasks.find(entry => entry.task.id === ARRAY_TASK).task.comments[0].text = 'Different source';
  assert.throws(() => client.call('import', { data: changed }), { code: 'IMPORT_CONFLICT' });
  assert.deepEqual(logicalState(f.options.dbPath), migrated, 'A different historical document cannot replace this one.');

  const historical = f.data.receipts.find(receipt => receipt.operation === 'comment');
  const request = historical.request;
  const store = openStore(f.options);
  try {
    const replay = store.commentTask(request.targetId, request.input, {
      requestId: historical.requestId, actor: request.actor,
      expectedRevision: request.expectedRevision, assignmentId: request.assignmentId,
    }, { includeOutcome: true });
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.result, currentPortable(f.data).receipts.find(row => row.requestId === historical.requestId));
    assert.notEqual(replay.result.revision, client.call('getTask', { taskId: request.targetId }).task.revision);
  } finally { store.close(); }
  assert.deepEqual(logicalState(f.options.dbPath), migrated);
  assert.deepEqual(logicalState(f.sourcePath), before);

  const freshPath = path.join(f.directory, 'fresh.sqlite');
  const fresh = f.open({ dbPath: freshPath });
  assert.deepEqual(fresh.call('init'), { projectId: PROJECT, initialized: true });
  assert.deepEqual(fresh.call('init'), { projectId: PROJECT, initialized: false });
  assert.equal(logicalState(freshPath).tables.meta.find(row => row.key === 'schemaVersion').value, '7');
});


for (const fieldState of [
  'absent', 'null', 'non-array', 'empty',
  'null-item', 'question-null-item', 'primitive-item',
  'readby-absent', 'readby-null', 'readby-mixed-absent', 'readby-mixed-null-field',
  'readby-non-array', 'readby-null-item', 'readby-mixed-null',
  'readby-missing-identity', 'readby-invalid-identity', 'readby-mixed-opaque',
  'missing-kind-item', 'unsupported-kind-item', 'mixed-known-opaque',
  'note-kind', 'question-kind', 'mixed-known-kinds',
]) {
  test('CLI task show preserves ' + fieldState + ' migrated question coverage and stored history', async t => {
    const f = fixture(t);
    const profile = initializeProject(f.directory, { id: PROJECT });
    f.options.dbPath = profile.dbPath;
    const client = f.open();
    importHistory(f, client);
    const taskId = 'history-layout-' + fieldState;
    const original = f.data.tasks.find(entry => entry.task.id === taskId).task;
    const before = logicalState(f.options.dbPath), profileBytes = fs.readFileSync(profile.profileFile);
    const actor = legacy.receipts[0].request.actor;
    const result = await runCLI(['task', 'show', taskId, '--project', profile.root], {
      cwd: profile.root, env: { NOMERA_SHIFT_SESSION_ID: actor.sessionUuid, NOMERA_SHIFT_AGENT: actor.name },
    });
    assert.deepEqual(logicalState(f.options.dbPath), before, 'An ordinary show cannot rewrite migrated data.');
    assert.deepEqual(fs.readFileSync(profile.profileFile), profileBytes);
    assert.equal(JSON.stringify(client.call('getTask', { taskId }).task), JSON.stringify(original),
      'Hydration preserves the original absent, null, object or array field and property order.');
    assert.equal(result.exitCode, 0, result.output);
    assert.ok(Buffer.byteLength(result.output, 'utf8') <= 2048);
    const shown = JSON.parse(result.output);
    assert.equal(shown.ok, true, result.output);
    assert.equal(shown.task.id, taskId);
    const knownItems = [{ id: 'known-question', text: 'Retained question', read: true }];
    const expectedKnown = {
      empty: { count: 0, readCount: 0, items: [], omitted: 0, coverage: 'complete' },
      'note-kind': { count: 0, readCount: 0, items: [], omitted: 0, coverage: 'complete' },
      'question-kind': { count: 1, readCount: 1, items: knownItems, omitted: 0, coverage: 'complete' },
      'mixed-known-kinds': { count: 2, readCount: 1, items: [...knownItems,
        { id: 'second-question', text: 'Second retained question', read: false }], omitted: 0, coverage: 'complete' },
    };
    assert.deepEqual(shown.task.unresolvedQuestions, expectedKnown[fieldState]
      ?? { count: null, readCount: null, items: null, omitted: null, coverage: 'unknown' });
  });
}

test('SQLite import failure rolls back every destination row and leaves the source untouched', t => {
  const f = fixture(t), before = logicalState(f.sourcePath), client = f.open();
  const outcome = failAfterFirstChildWrite(() => importHistory(f, client));
  assert.equal(outcome.error?.code, 'FIXTURE_CHILD_WRITE');
  assert.equal(outcome.trace.childWrites, 1);
  assert.equal(outcome.trace.injected, 1);
  assert.equal(outcome.trace.rollbacks, 1);
  assert.equal(outcome.trace.commits, 0);
  assert.deepEqual(logicalState(f.options.dbPath), { schema: [], tables: {} },
    'DDL, core placeholders, child rows, version/index markers and durable ledger all roll back.');
  assert.deepEqual(logicalState(f.sourcePath), before);
  importHistory(f, client);
  assertSchema7(f, client);
  assert.deepEqual(logicalState(f.sourcePath), before);
});

test('SQLite concurrent explicit imports recheck the original marker under the writer lock', t => {
  const f = fixture(t), primary = f.open(), peer = f.open();
  const before = logicalState(f.sourcePath);
  const exec = DatabaseSync.prototype.exec;
  let injected = false, primaryConnection, peerResult, migrationDDL = 0, primaryBegins = 0;
  DatabaseSync.prototype.exec = function (sql) {
    if (sql.trim() === 'BEGIN IMMEDIATE' && !injected) {
      injected = true;
      primaryConnection = this;
      assert.equal(logicalState(f.options.dbPath).schema.length, 0);
      peerResult = peer.call('import', { data: f.data }); // Real second connection wins, no synthetic metadata.
    }
    if (/CREATE\s+TABLE\s+task_comments\b/i.test(sql)) migrationDDL++;
    const result = Reflect.apply(exec, this, [sql]);
    if (sql.trim() === 'BEGIN IMMEDIATE' && this === primaryConnection) primaryBegins++;
    return result;
  };
  let primaryResult;
  try { primaryResult = primary.call('import', { data: f.data }); }
  finally { DatabaseSync.prototype.exec = exec; }
  assert.equal(injected, true);
  assert.deepEqual(peerResult, { projectId: PROJECT, imported: true });
  assert.deepEqual(primaryResult, { projectId: PROJECT, imported: false });
  assert.equal(primaryBegins, 1);
  assert.equal(migrationDDL, 1, 'Only the winner splits the history into child rows.');
  assertSchema7(f, primary);
  assert.deepEqual(logicalState(f.sourcePath), before);
});

// Observe the real child-row boundary. Metadata may describe at most limit
// ordinals; JSON bodies must be fetched only after the complete DTO budget fits.
function observePage(operation) {
  const prepare = DatabaseSync.prototype.prepare;
  const trace = { metadata: [], bodies: [] };
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    const statement = Reflect.apply(prepare, this, [sql, ...args]);
    if (!/\bFROM\s+task_(comments|run_history)\b/i.test(sql)) return statement;
    return new Proxy(statement, {
      get(target, property) {
        const member = Reflect.get(target, property, target);
        if (property === 'all') return (...parameters) => {
          const rows = Reflect.apply(member, target, parameters);
          const entry = { sql, parameters, rows: rows.map(row => ({ ...row })) };
          (rows.some(row => Object.hasOwn(row, 'json')) ? trace.bodies : trace.metadata).push(entry);
          return rows;
        };
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
  };
  let value, error;
  try { value = operation(); } catch (cause) { error = cause; }
  finally { DatabaseSync.prototype.prepare = prepare; }
  return { value, error, trace };
}

test('SQLite history pages bound complete ordinal records and distinguish unavailable legacy fields', t => {
  const f = fixture(t), client = f.open();
  importHistory(f, client);
  const selected = f.data.tasks.find(entry => entry.task.id === ARRAY_TASK).task;
  for (const kind of ['comments', 'runHistory']) {
    const whole = readTaskHistoryPage(f.options, ARRAY_TASK, kind);
    assert.equal(whole.schema, 'shift.task-history.v1');
    assert.equal(whole.projectId, PROJECT);
    assert.equal(whole.taskId, ARRAY_TASK);
    assert.equal(whole.taskRevision, selected.revision);
    assert.equal(whole.kind, kind);
    assert.equal(whole.offset, 0);
    assert.equal(whole.total, 3);
    assert.equal(whole.returned, 3);
    assert.equal(whole.nextOffset, null);
    assert.deepEqual(whole.items, selected[kind]);
    assert.ok(Buffer.byteLength(whole.snapshotId, 'utf8') <= 512);
    const oneEnvelope = { ...whole, items: selected[kind].slice(0, 1), returned: 1, nextOffset: 1 };
    const oneBudget = bytes(oneEnvelope);
    assert.ok(oneBudget > 1024 && oneBudget < 65536);
    const limited = observePage(() => readTaskHistoryPage(f.options, ARRAY_TASK, kind,
      { limit: 3, maxBytes: oneBudget }));
    assert.equal(limited.error, undefined);
    assert.deepEqual(limited.value, oneEnvelope);
    assert.equal(bytes(limited.value), oneBudget);
    assert.equal(limited.trace.metadata.length, 1);
    assert.equal(limited.trace.metadata[0].rows.length, 3);
    assert.equal(limited.trace.bodies.length, 1);
    assert.deepEqual(limited.trace.bodies[0].rows.map(row => row.json), [JSON.stringify(selected[kind][0])]);
    assert.equal(limited.trace.bodies[0].parameters[0], encodeSqlString(ARRAY_TASK));

    const tooSmall = observePage(() => readTaskHistoryPage(f.options, ARRAY_TASK, kind,
      { limit: 3, maxBytes: 1024 }));
    assert.equal(tooSmall.error?.code, 'HISTORY_RECORD_TOO_LARGE');
    assert.equal(tooSmall.error.details.ordinal, 0);
    assert.equal(tooSmall.error.details.requiredBytes, oneBudget);
    assert.equal(tooSmall.error.details.maxBytes, 1024);
    assert.equal(tooSmall.trace.bodies.length, 0, 'An inadmissible first record is refused without fetching its body.');
    const rest = readTaskHistoryPage(f.options, ARRAY_TASK, kind,
      { offset: 1, limit: 2, maxBytes: 65536, snapshotId: whole.snapshotId });
    assert.equal(rest.snapshotId, whole.snapshotId, 'A different limit/budget does not change history identity.');
    assert.deepEqual(rest.items, selected[kind].slice(1));
    assert.equal(rest.nextOffset, null);
    assert.equal(rest.returned, 2);
    assert.equal(rest.total, 3);
    const empty = readTaskHistoryPage(f.options, 'history-layout-empty', kind);
    assert.equal(empty.total, 0);
    assert.equal(empty.returned, 0);
    assert.equal(empty.nextOffset, null);
    assert.deepEqual(empty.items, []);
    for (const state of ['absent', 'null', 'non-array']) {
      assert.throws(() => readTaskHistoryPage(f.options, 'history-layout-' + state, kind), error => {
        assert.equal(error.code, 'HISTORY_FIELD_UNAVAILABLE');
        assert.equal(error.details.fieldState, state);
        return true;
      });
    }
  }
  assert.throws(() => readTaskHistoryPage(f.options, 'missing-task', 'comments'), { code: 'TASK_NOT_FOUND' });
  assert.throws(() => readTaskHistoryPage(f.options, ARRAY_TASK, 'comments', { offset: 1 }),
    { code: 'HISTORY_SNAPSHOT_REQUIRED' });
  const missing = { ...f.options, dbPath: path.join(f.directory, 'unopened', 'missing.sqlite') };
  const token = '\u03a9'.repeat(257); // 514 UTF-8 bytes, despite only 257 UTF-16 code units.
  assert.throws(() => readTaskHistoryPage(missing, ARRAY_TASK, 'comments', { offset: 1, snapshotId: token }),
    { code: 'HISTORY_PAGE_INVALID' });
  assert.throws(() => readTaskInventory(missing, { offset: 1, snapshotId: token }),
    { code: 'INVENTORY_PAGE_INVALID' });
  assert.equal(fs.existsSync(path.dirname(missing.dbPath)), false);
});

function change(client, taskId, patch, requestId) {
  const snapshot = client.call('snapshot'), prior = snapshot.tasks.find(entry => entry.task.id === taskId);
  const task = { ...clone(prior.task), ...clone(patch), revision: prior.task.revision + 1,
    updatedAt: '2026-12-10T15:26:00.000Z' };
  const actor = legacy.receipts[0].request.actor;
  const request = { projectId: PROJECT, operation: 'comment', targetId: taskId, actor,
    expectedRevision: prior.task.revision, assignmentId: prior.task.assignment?.id ?? null,
    input: { fixtureChange: requestId } };
  const requestCanonical = canonicalJSON(request), seq = snapshot.ledger.seq + 1;
  const result = buildShortReceipt({ requestId, digest: hash(requestCanonical), operation: 'comment',
    actorId: actor.sessionUuid, projectId: PROJECT, target: { kind: 'task', id: taskId },
    at: task.updatedAt, revision: task.revision, eventSeq: seq, result: { state: task.state } });
  return {
    expectedLedger: clone(snapshot.ledger),
    target: { id: taskId, expectedNativeRevision: prior.nativeRevision, task },
    readGuards: [], resourceChanges: [],
    event: { seq, id: 'event-' + requestId, projectId: PROJECT, taskId, action: 'comment',
      at: task.updatedAt, actor, beforeRevision: prior.task.revision, afterRevision: task.revision,
      details: { requestId, stateBefore: prior.task.state, stateAfter: task.state,
        assignmentBefore: prior.task.assignment?.id ?? null, assignmentAfter: task.assignment?.id ?? null } },
    receipt: { requestId, digest: hash(requestCanonical), operation: 'comment', at: task.updatedAt, requestCanonical, result },
  };
}

test('SQLite history updates remain atomic and only relevant mutations invalidate their cursor', t => {
  const f = fixture(t), client = f.open();
  let page, comments, runHistory, input, before;
  // Observe statements before import warms this connection, but arm only the target write.
  const failed = failAfterFirstChildWrite(() => client.call('commit', input), () => {
    importHistory(f, client);
    const original = client.call('getTask', { taskId: ARRAY_TASK }).task;
    page = readTaskHistoryPage(f.options, ARRAY_TASK, 'comments', { limit: 1 });
    const other = change(client, OTHER_TASK, { nextAction: 'An unrelated actual mutation.' }, 'history-unrelated');
    client.call('commit', other);
    const continuation = readTaskHistoryPage(f.options, ARRAY_TASK, 'comments',
      { offset: 1, snapshotId: page.snapshotId });
    assert.equal(continuation.snapshotId, page.snapshotId);
    assert.deepEqual(continuation.items, original.comments.slice(1));
    assert.throws(() => readTaskHistoryPage(f.options, ARRAY_TASK, 'runHistory', { snapshotId: page.snapshotId }),
      { code: 'HISTORY_SNAPSHOT_CHANGED' });
    assert.throws(() => readTaskHistoryPage(f.options, OTHER_TASK, 'comments', { snapshotId: page.snapshotId }),
      { code: 'HISTORY_SNAPSHOT_CHANGED' });

    comments = clone(original.comments);
    runHistory = clone(original.runHistory);
    comments[0].readBy = [clone(legacy.receipts[0].request.actor)];
    comments[0].resolution = { resolved: true, text: 'Resolved without dropping the original question.' };
    runHistory.splice(1, 1);
    runHistory.push({ runId: 'new-archived-run', state: 'completed',
      archivedAt: '2026-12-10T12:00:00.000Z', verification: { retained: true } });
    input = change(client, ARRAY_TASK, { comments, runHistory }, 'history-update');
    before = logicalState(f.options.dbPath);
  });
  assert.equal(failed.error?.code, 'FIXTURE_CHILD_WRITE');
  assert.equal(failed.trace.injected, 1, 'The armed cached statement must inject exactly once after its real child write.');
  assert.equal(failed.trace.childWrites, 1);
  assert.equal(failed.trace.rollbacks, 1);
  assert.equal(failed.trace.commits, 0);
  assert.deepEqual(logicalState(f.options.dbPath), before,
    'A failed child update cannot leave core/history/projection/event/receipt changes.');

  const committed = client.call('commit', input);
  assert.equal(committed.replayed, false);
  assert.deepEqual(committed.result, input.receipt.result);
  assert.deepEqual(client.call('getTask', { taskId: ARRAY_TASK }).task, input.target.task);
  assert.equal(client.call('snapshot').tasks.find(entry => entry.task.id === ARRAY_TASK).nativeRevision, '-18');
  const after = logicalState(f.options.dbPath);
  for (const row of before.tables.receipts) {
    assert.deepEqual(after.tables.receipts.find(item => item.request_id === row.request_id), row,
      'Compacted historical receipts remain byte-for-byte unchanged.');
  }
  assert.equal(after.tables.events.length, before.tables.events.length + 1);
  assert.equal(after.tables.receipts.length, before.tables.receipts.length + 1);
  const replay = client.call('commit', input);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, committed.result);
  assert.deepEqual(logicalState(f.options.dbPath), after);

  assert.throws(() => readTaskHistoryPage(f.options, ARRAY_TASK, 'comments',
    { offset: 999, snapshotId: page.snapshotId }), { code: 'HISTORY_SNAPSHOT_CHANGED' },
  'Changed history is diagnosed before an out-of-range offset.');
  const current = readTaskHistoryPage(f.options, ARRAY_TASK, 'comments');
  assert.notEqual(current.snapshotId, page.snapshotId);
  assert.equal(current.taskRevision, input.target.task.revision);
  assert.deepEqual(current.items, comments);
  assert.deepEqual(readTaskHistoryPage(f.options, ARRAY_TASK, 'runHistory').items, runHistory);
});

test('SQLite metadata limits exclude detached history and preserve receipt-first replay', t => {
  const limit = 1024 * 1024;
  const f = fixture(t, { historical: false }), client = f.open();
  const selected = f.data.tasks.find(entry => entry.task.id === ARRAY_TASK);
  selected.task.comments = [{
    id: 'large-detached-comment', kind: 'note',
    text: 'Detached history is not core metadata. ' + 'h'.repeat(limit + 512),
    extension: { exact: true },
  }];
  assert.ok(Buffer.byteLength(JSON.stringify(selected.task.comments), 'utf8') > limit);
  assert.deepEqual(client.call('import', { data: f.data }), { projectId: PROJECT, imported: true });
  assert.deepEqual(client.call('getTask', { taskId: ARRAY_TASK }).task, expectedTask(selected.task));
  assert.deepEqual(sortedPortable(client.call('export')), sortedPortable(currentPortable(f.data)));
  const physical = logicalState(f.options.dbPath);
  const core = physical.tables.tasks.find(row => row.id === encodeSqlString(ARRAY_TASK));
  assert.ok(Buffer.byteLength(core.json, 'utf8') < limit);
  assert.equal(JSON.parse(core.json).comments, null);
  assert.equal(core.comments_count, 1);
  assert.ok(physical.tables.task_comments.filter(row => row.task_id === encodeSqlString(ARRAY_TASK))
    .reduce((sum, row) => sum + Buffer.byteLength(row.json, 'utf8'), 0) > limit);

  const capError = error => {
    assert.equal(error.code, 'INVALID_INPUT');
    assert.equal(error.details.field, 'task.metadata');
    assert.equal(error.details.limitBytes, limit);
    assert.ok(error.details.bytes > limit);
    return true;
  };
  const badData = clone(f.data);
  badData.tasks.find(entry => entry.task.id === ARRAY_TASK).task.largeCoreExtension = 'm'.repeat(limit);
  const rejectedPath = path.join(f.directory, 'not-created', 'coordination.sqlite');
  const rejected = f.open({ dbPath: rejectedPath });
  assert.throws(() => rejected.call('import', { data: badData }), capError);
  assert.equal(fs.existsSync(path.dirname(rejectedPath)), false,
    'Core validation precedes the fresh target and its parent directory.');

  const tooLarge = change(client, ARRAY_TASK, { largeCoreExtension: 'c'.repeat(limit) }, 'reject-large-core');
  const beforeRefusal = logicalState(f.options.dbPath);
  assert.throws(() => client.call('commit', tooLarge), capError);
  assert.deepEqual(logicalState(f.options.dbPath), beforeRefusal,
    'Rejected core metadata adds no task/history/event/receipt effect.');

  const accepted = change(client, ARRAY_TASK, { nextAction: 'Small metadata with complete detached history.' },
    'large-history-receipt');
  const known = client.call('commit', accepted);
  assert.equal(known.replayed, false);
  assert.deepEqual(known.result, accepted.receipt.result);
  assert.equal(Object.hasOwn(known.result, 'task'), false);
  assert.ok(bytes(known.result) <= 2048);
  assert.deepEqual(client.call('getTask', { taskId: ARRAY_TASK }).task.comments, selected.task.comments);
  const beforeReplay = logicalState(f.options.dbPath);
  const stale = {
    ...accepted,
    target: { ...accepted.target, task: { ...clone(accepted.target.task), unusedOversizedCore: 's'.repeat(limit) } },
  };
  assert.ok(Buffer.byteLength(JSON.stringify(stale.target.task), 'utf8') > limit);
  assert.equal(stale.receipt.requestCanonical, accepted.receipt.requestCanonical);
  const replay = client.call('commit', stale);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, known.result, 'A prior same-intent receipt precedes unused proposed-target validation.');
  assert.deepEqual(logicalState(f.options.dbPath), beforeReplay);

  const differentRequest = { ...JSON.parse(accepted.receipt.requestCanonical), input: { fixtureChange: 'different intent' } };
  const differentCanonical = canonicalJSON(differentRequest);
  const inconsistent = { ...stale, receipt: { ...stale.receipt,
    requestCanonical: differentCanonical, digest: hash(differentCanonical) } };
  assert.throws(() => client.call('commit', inconsistent), { code: 'INVALID_INPUT' });
  const conflict = { ...inconsistent, receipt: { ...inconsistent.receipt,
    result: { ...inconsistent.receipt.result, digest: hash(differentCanonical) } } };
  assert.throws(() => client.call('commit', conflict), { code: 'REQUEST_ID_CONFLICT' });
  assert.deepEqual(logicalState(f.options.dbPath), beforeReplay);
  assert.equal(beforeReplay.tables.events.length, beforeRefusal.tables.events.length + 1);
  assert.equal(beforeReplay.tables.receipts.length, beforeRefusal.tables.receipts.length + 1);
});
