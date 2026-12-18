import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { canonicalJSON, readTaskInventory, readTaskHistoryPage } from '../src/store.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { exportLegacySqlite } from '../src/sqlite-legacy-export.mjs';

const PROJECT = 'raw-schema2-project';
const TASK = 'raw-task-\ud800', RESOURCE = 'raw-resource-\ud801', REQUEST = 'raw-request-\ud802';
const ROLE = 'raw-role-\ud803', RUN = 'archived-run-\ud804', COMMENT = 'raw-comment-\ud805';
const AT = '2026-12-10T12:00:00.000Z';
const ACTOR = { sessionUuid: 'c2f856ef-017a-4cd4-a603-d6b2c3a3b937', name: 'Raw schema fixture', role: null };
const clone = value => structuredClone(value);
const hash = value => createHash('sha256').update(value, 'utf8').digest('hex');

// Literal old schema 2. No current initializer, record codec or marker removal
// creates this source; real SQLite bindings reproduce the former UTF-8 loss.
const RAW_V2_SCHEMA = [
  'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
  'CREATE TABLE tasks (id TEXT PRIMARY KEY, native_revision TEXT NOT NULL, json TEXT NOT NULL, comments_count INTEGER, run_history_count INTEGER);',
  'CREATE TABLE resources (id TEXT PRIMARY KEY, native_revision TEXT NOT NULL, json TEXT NOT NULL);',
  'CREATE TABLE events (seq INTEGER PRIMARY KEY, task_id TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE, json TEXT NOT NULL);',
  'CREATE INDEX events_task_seq ON events(task_id,seq);',
  'CREATE TABLE receipts (request_id TEXT PRIMARY KEY, digest TEXT NOT NULL, operation TEXT NOT NULL, at TEXT NOT NULL, request_canonical TEXT NOT NULL, result_json TEXT NOT NULL);',
  'CREATE TABLE task_comments (task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, ordinal INTEGER NOT NULL, comment_id TEXT, created_at TEXT, created_ms INTEGER, json TEXT NOT NULL, json_bytes INTEGER NOT NULL, json_hash TEXT NOT NULL, PRIMARY KEY(task_id,ordinal));',
  'CREATE INDEX task_comments_time ON task_comments(task_id,created_ms,ordinal);',
  'CREATE INDEX task_comments_id ON task_comments(task_id,comment_id,ordinal);',
  'CREATE TABLE task_run_history (task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, ordinal INTEGER NOT NULL, run_id TEXT, archived_at TEXT, archived_ms INTEGER, json TEXT NOT NULL, json_bytes INTEGER NOT NULL, json_hash TEXT NOT NULL, PRIMARY KEY(task_id,ordinal));',
  'CREATE INDEX task_run_history_time ON task_run_history(task_id,archived_ms,ordinal);',
  'CREATE INDEX task_run_history_id ON task_run_history(run_id,task_id,ordinal);',
  'CREATE TABLE task_meta (task_id TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE, native_revision TEXT NOT NULL, title TEXT NOT NULL, state TEXT NOT NULL, role TEXT, resource TEXT, priority INTEGER, created_ms INTEGER, order_key BLOB NOT NULL, metadata_json TEXT NOT NULL);',
  'CREATE INDEX task_meta_order ON task_meta(order_key);',
  'CREATE INDEX task_meta_state_order ON task_meta(state,order_key);',
  'CREATE INDEX task_meta_role_order ON task_meta(role,order_key);',
  'CREATE INDEX task_meta_resource_order ON task_meta(resource,order_key);',
  'CREATE INDEX task_meta_priority ON task_meta(priority,created_ms,task_id);',
  'CREATE TABLE task_run_membership (run_id TEXT NOT NULL, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, current_member INTEGER NOT NULL, history_member INTEGER NOT NULL, PRIMARY KEY(run_id,task_id));',
  'CREATE INDEX task_run_membership_task ON task_run_membership(task_id,run_id);',
  'CREATE TABLE task_dependencies (task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, dependency_id TEXT NOT NULL, PRIMARY KEY(task_id,dependency_id));',
  'CREATE INDEX task_dependencies_reverse ON task_dependencies(dependency_id,task_id);',
].join('\n');

function document(projectId = PROJECT, empty = false) {
  const data = { format: 'shift.sqlite-export.v1', projectId,
    ledger: { seq: 0, nativeRevision: '9007199254740993999' },
    tasks: [], resources: [], events: [], receipts: [] };
  if (empty) return data;
  for (const [index, id] of [TASK, 'a', 'u0061'].entries()) {
    const task = {
      id, comments: index ? [] : [
        { id: COMMENT, createdAt: AT, text: 'Original \ud806 text', readBy: [], resolution: null },
        { text: 'No optional identity must remain SQL NULL.' },
      ],
      projectId, revision: 1, title: index ? 'Literal identity ' + id : 'Raw \ud807 title',
      state: 'open', role: index ? null : ROLE, resource: index ? null : RESOURCE,
      priority: 1, createdAt: AT, updatedAt: AT, dependencies: index ? [] : ['u0061'],
      blocker: null, nextAction: 'Preserve every original code unit.',
      assignment: null, assignmentGeneration: 0,
      run: index ? null : { runId: 'current-run-\ud808', state: 'running' },
      runHistory: index ? [] : [{ runId: RUN, archivedAt: AT, state: 'completed',
        verification: { retained: 'historical \ud809 evidence' } }, { extension: 'No optional run ID.' }],
      extension: { exact: ['\ufffd', '\ud800', '\ud801', 'u0061', null] },
    };
    const requestId = index ? 'raw-request-' + index : REQUEST;
    const request = { projectId, operation: 'create', targetId: null, actor: ACTOR,
      expectedRevision: null, assignmentId: null, input: { id, title: task.title } };
    const requestCanonical = canonicalJSON(request), seq = index + 1;
    const event = { seq, id: 'raw-event-' + seq, projectId, taskId: id, action: 'create',
      at: AT, actor: ACTOR, beforeRevision: 0, afterRevision: 1,
      details: { requestId, stateBefore: null, stateAfter: 'open', assignmentBefore: null, assignmentAfter: null } };
    data.tasks.push({ nativeRevision: index ? String(index) : '-19', task });
    data.events.push(event);
    data.receipts.push({ requestId, digest: hash(requestCanonical), operation: 'create', at: AT,
      request, requestCanonical, result: { task: clone(task), eventSeq: seq, requestId } });
  }
  data.resources.push({ resourceId: RESOURCE, nativeRevision: '-7',
    record: { resourceId: RESOURCE, taskId: TASK, assignmentId: null, extension: 'Original resource \ud80a' } });
  data.ledger.seq = data.events.length;
  return data;
}

function orderKey(value) {
  const bytes = Buffer.alloc(value.length * 2);
  for (let index = 0; index < value.length; index++) bytes.writeUInt16BE(value.charCodeAt(index), index * 2);
  return bytes;
}

function fixture(t, { projectId = PROJECT, empty = false, corrupt, missingCodecAtVersion3 = false } = {}) {
  const directory = fs.realpathSync.native(fs.mkdtempSync(
    path.join(fs.realpathSync.native(os.tmpdir()), 'shift-sqlite-raw-strings-')));
  const options = { dbPath: path.join(directory, 'coordination.sqlite'), projectId };
  const clients = [];
  t.after(() => {
    const failures = [];
    for (const client of clients) {
      try { client.close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) throw new AggregateError(failures, 'Owned raw-schema connections did not close.');
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const data = document(projectId, empty);
  corrupt?.(data);
  const db = new DatabaseSync(options.dbPath);
  try {
    db.exec('PRAGMA foreign_keys=ON;');
    db.exec(RAW_V2_SCHEMA);
    const meta = db.prepare('INSERT INTO meta(key,value) VALUES (?,?)');
    meta.run('projectId', projectId);
    meta.run('schemaVersion', '2');
    meta.run('ledger', JSON.stringify({ nativeRevision: data.ledger.nativeRevision, seq: data.ledger.seq }, null, 2));
    meta.run('taskProjectionVersion', '1');
    meta.run('importDigest', hash(JSON.stringify(data)));
    meta.run('opaqueExtension', '{ "keep": "original metadata" }\n');
    const taskStatement = db.prepare('INSERT INTO tasks(id,native_revision,json,comments_count,run_history_count) VALUES (?,?,?,?,?)');
    const metadata = db.prepare('INSERT INTO task_meta(task_id,native_revision,title,state,role,resource,priority,created_ms,order_key,metadata_json) VALUES (?,?,?,?,?,?,?,?,?,?)');
    const membership = db.prepare('INSERT INTO task_run_membership(run_id,task_id,current_member,history_member) VALUES (?,?,?,?)');
    const dependency = db.prepare('INSERT INTO task_dependencies(task_id,dependency_id) VALUES (?,?)');
    for (const { task, nativeRevision } of data.tasks) {
      const core = { ...task, comments: null, runHistory: null };
      taskStatement.run(task.id, nativeRevision, JSON.stringify(core, null, 2) + '\n',
        task.comments.length, task.runHistory.length);
      for (const [field, table, idField, idColumn, timeField, timeColumn, msColumn] of [
        ['comments', 'task_comments', 'id', 'comment_id', 'createdAt', 'created_at', 'created_ms'],
        ['runHistory', 'task_run_history', 'runId', 'run_id', 'archivedAt', 'archived_at', 'archived_ms'],
      ]) {
        const put = db.prepare('INSERT INTO ' + table + '(task_id,ordinal,' + idColumn + ',' + timeColumn + ',' + msColumn + ',json,json_bytes,json_hash) VALUES (?,?,?,?,?,?,?,?)');
        for (const [ordinal, item] of task[field].entries()) {
          const json = JSON.stringify(item, null, 2) + '\n';
          const at = typeof item[timeField] === 'string' ? item[timeField] : null;
          put.run(task.id, ordinal, typeof item[idField] === 'string' ? item[idField] : null,
            at, at === null ? null : Date.parse(at), json, Buffer.byteLength(json, 'utf8'), hash(json));
        }
      }
      const header = { id: task.id, projectId, revision: task.revision, title: task.title,
        state: task.state, role: task.role, resource: task.resource, assignment: task.assignment,
        run: task.run, dependencies: task.dependencies };
      metadata.run(task.id, nativeRevision, task.title, task.state, task.role, task.resource,
        task.priority, Date.parse(task.createdAt), orderKey(task.id), JSON.stringify(header));
      if (task.run) membership.run(task.run.runId, task.id, 1, 0);
      for (const run of task.runHistory) if (typeof run.runId === 'string') membership.run(run.runId, task.id, 0, 1);
      for (const id of task.dependencies) dependency.run(task.id, id);
    }
    const resource = db.prepare('INSERT INTO resources(id,native_revision,json) VALUES (?,?,?)');
    for (const entry of data.resources) resource.run(entry.resourceId, entry.nativeRevision, JSON.stringify(entry.record, null, 2) + '\n');
    const event = db.prepare('INSERT INTO events(seq,task_id,request_id,json) VALUES (?,?,?,?)');
    for (const entry of data.events) event.run(entry.seq, entry.taskId, entry.details.requestId, JSON.stringify(entry, null, 2) + '\n');
    const receipt = db.prepare('INSERT INTO receipts(request_id,digest,operation,at,request_canonical,result_json) VALUES (?,?,?,?,?,?)');
    for (const entry of data.receipts) receipt.run(entry.requestId, entry.digest, entry.operation, entry.at,
      entry.requestCanonical, JSON.stringify(entry.result, null, 2) + '\n');
    // Deliberate inconsistent-version control, not a conversion or a current initializer.
    if (missingCodecAtVersion3) db.prepare("UPDATE meta SET value='3' WHERE key='schemaVersion'").run();
  } finally { db.close(); }
  return { directory, options, data, open(more = {}) {
    const client = createSqliteClient({ ...options, ...more });
    clients.push(client);
    return client;
  } };
}

function inspect(dbPath, work) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return work(db); } finally { db.close(); }
}

function logicalState(dbPath) {
  return inspect(dbPath, db => {
    const schema = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY type,name")
      .all().map(row => ({ ...row }));
    const tables = {};
    for (const { name } of schema.filter(row => row.type === 'table')) {
      tables[name] = db.prepare('SELECT rowid AS original_rowid,* FROM "' + name.replaceAll('"', '""') + '" ORDER BY rowid')
        .all().map(row => ({ ...row }));
    }
    return { schema, tables };
  });
}

// This independent portable source has never passed through a lossy SQLite
// binding. Do not repair document() or infer its invalid keys from U+FFFD.
const VALID_TASK = 'unicode-task-\u{1f6aa}';
const VALID_RUN = 'archived-run-\u{1f4cb}';
const VALID_COMMENT = 'unicode-comment-\u{1f4ac}';
const VALID_ORDER = ['a', 'u0061', VALID_TASK, '\ue000-boundary', '\u{10000}-boundary'];
const LIVE_NOW = Date.parse(AT) + 24 * 60 * 60 * 1000 - 1;
const EXPIRES = '2026-12-11T12:00:00.000Z';

function validDocument(projectId = PROJECT, format = 'shift.sqlite-export.v1') {
  const data = { format, projectId, ledger: { seq: 5, nativeRevision: '9007199254740993999' },
    tasks: [], resources: [], events: [], receipts: [] };
  if (format === 'shift.sqlite-export.v2') data.rolePolicy = { projectId, header: null, roles: [] };
  for (const [index, id] of [VALID_TASK, 'a', 'u0061', '\ue000-boundary', '\u{10000}-boundary'].entries()) {
    const task = {
      id, comments: index ? [] : [
        { id: VALID_COMMENT, createdAt: AT, text: 'Literal \ufffd; astral \u{1f4ac}; e\u0301 and \u00e9.',
          readBy: [], resolution: null },
        { text: 'An absent optional identity remains SQL NULL.' },
      ],
      projectId, revision: 1, title: 'Original Unicode ' + id, state: 'open',
      role: index ? null : 'unicode-role', resource: index ? null : 'unicode-resource',
      priority: 1, createdAt: AT, updatedAt: AT, dependencies: index ? [] : ['u0061'],
      blocker: null, nextAction: 'Preserve original scalar values without normalization.',
      assignment: null, assignmentGeneration: 0,
      run: index ? null : { runId: 'current-run-\u{1f3c3}', state: 'running' },
      runHistory: index ? [] : [
        { runId: VALID_RUN, archivedAt: AT, state: 'completed',
          verification: { retained: 'Historical \ufffd \u{10000} e\u0301 evidence.' } },
        { extension: 'An absent optional run ID remains SQL NULL.' },
      ],
      extension: { exact: ['\ufffd', '\ue000', '\u{10000}', 'e\u0301', '\u00e9', 'u0061', null] },
    };
    const requestId = 'unicode-request-' + index, seq = index + 1;
    const request = { projectId, operation: 'create', targetId: null, actor: ACTOR,
      expectedRevision: null, assignmentId: null, input: { id, title: task.title } };
    const requestCanonical = canonicalJSON(request);
    data.tasks.push({ nativeRevision: index ? String(index) : '-19', task });
    data.events.push({ seq, id: 'unicode-event-' + seq, projectId, taskId: id, action: 'create',
      at: AT, actor: ACTOR, beforeRevision: 0, afterRevision: 1,
      details: { requestId, stateBefore: null, stateAfter: 'open', assignmentBefore: null, assignmentAfter: null } });
    data.receipts.push({ requestId, digest: hash(requestCanonical), operation: 'create', at: AT,
      request, requestCanonical, result: { task: clone(task), eventSeq: seq, requestId } });
  }
  data.resources.push({ resourceId: 'unicode-resource', nativeRevision: '-7',
    record: { resourceId: 'unicode-resource', taskId: VALID_TASK, assignmentId: null,
      extension: { exact: ['\ufffd', '\u{1f6aa}', 'e\u0301', '\u00e9'] } } });
  return data;
}

// Literal public v5 oracle, independent of the importer and receipt builders.
// Original request bytes/digests are inputs, never regenerated after conversion.
function expectedExport(data, { live = true } = {}) {
  const receipts = data.receipts.map(receipt => ({
    requestId: receipt.requestId, digest: receipt.digest, operation: 'create',
    actorId: ACTOR.sessionUuid, projectId: data.projectId,
    target: { kind: 'task', id: receipt.result.task.id }, at: AT, expiresAt: EXPIRES,
    revision: 1, eventSeq: receipt.result.eventSeq, result: { state: 'open' },
  }));
  return {
    format: 'shift.sqlite-export.v5', projectId: data.projectId,
    tasks: [1, 2, 0, 3, 4].map(index => clone(data.tasks[index])),
    resources: clone(data.resources), ledger: clone(data.ledger),
    rolePolicy: { projectId: data.projectId, header: null, roles: [] },
    events: clone(data.events),
    requestEvents: data.receipts.map(receipt => ({
      requestId: receipt.requestId, digest: receipt.digest, operation: 'create',
      actorId: ACTOR.sessionUuid, at: AT, eventSeq: receipt.result.eventSeq,
    })),
    receipts: live ? receipts : [],
  };
}

function destination(f, more = {}) {
  const options = { dbPath: path.join(f.directory, 'new-destination', 'coordination.sqlite'),
    projectId: f.options.projectId, now: () => LIVE_NOW, ...more };
  return { options, client: f.open(options) };
}

function savedSource(f) {
  return { logical: logicalState(f.options.dbPath), bytes: fs.readFileSync(f.options.dbPath),
    journal: inspect(f.options.dbPath, db => db.prepare('PRAGMA journal_mode').get().journal_mode) };
}
function assertSourceUnchanged(f, before) {
  assert.deepEqual(logicalState(f.options.dbPath), before.logical);
  assert.equal(inspect(f.options.dbPath, db => db.prepare('PRAGMA journal_mode').get().journal_mode), before.journal);
  assert.deepEqual(fs.readFileSync(f.options.dbPath), before.bytes,
    'Every original raw key, JSON payload, canonical request, revision and journal setting remains untouched.');
}
function fieldRefusal(code, field) {
  return error => {
    assert.equal(error.code, code);
    assert.equal(error.details?.field, field);
    return true;
  };
}

test('SQLite schema-2 reads/init/export refuse in-place conversion and retain the literal lossy source', t => {
  const f = fixture(t), before = savedSource(f);
  assert.equal(before.logical.tables.meta.some(row => row.key === 'stringCodecVersion'), false);
  assert.equal(before.logical.tables.meta.find(row => row.key === 'schemaVersion').value, '2');
  assert.ok(before.logical.tables.tasks.some(row => row.id === 'raw-task-\ufffd'));
  assert.equal(JSON.parse(before.logical.tables.tasks[0].json).id, TASK,
    'Original JSON retains the invalid code unit even though the physical key has already lost it.');
  for (const id of ['a', 'u0061']) assert.ok(before.logical.tables.tasks.some(row => row.id === id));
  assert.throws(() => f.open({ readOnly: true }).call('snapshot'), { code: 'MIGRATION_REQUIRED' });
  assert.throws(() => f.open().call('init'), { code: 'MIGRATION_REQUIRED' });
  assert.throws(() => exportLegacySqlite({ ...f.options, operationContext: createExecutionContext() }),
    fieldRefusal('MIGRATION_REQUIRED', 'schemaVersion'),
    'The actual read-only exporter supports schemas 3/4, not recovery of already-lossy schema 2.');
  assertSourceUnchanged(f, before);
});

test('SQLite explicit import rejects invalid original string fields before creating its destination', async t => {
  const cases = [
    { name: 'original portable v1', source: () => document(),
      field: 'data["tasks"][0]["task"]["id"]' },
    { name: 'original portable v2', source: () => ({ ...document(), format: 'shift.sqlite-export.v2',
      rolePolicy: { projectId: PROJECT, header: null, roles: [] } }),
      field: 'data["tasks"][0]["task"]["id"]' },
    { name: 'unknown history value', source() {
      const data = validDocument(); data.tasks[0].task.runHistory[0].verification.retained = 'bad-\ud800';
      return data;
    }, field: 'data["tasks"][0]["task"]["runHistory"][0]["verification"]["retained"]' },
    { name: 'unknown stored key', source() {
      const data = validDocument(); data.tasks[0].task.extension['bad-\ud800'] = true;
      return data;
    }, field: 'data["tasks"][0]["task"]["extension"]["bad-\\ud800"]' },
  ];
  for (const control of cases) await t.test(control.name, t => {
    const f = fixture(t), before = savedSource(f), data = control.source(), original = JSON.stringify(data);
    const { client, options } = destination(f);
    assert.throws(() => client.call('import', { data }), fieldRefusal('LEGACY_EXPORT_INVALID', control.field));
    assert.equal(fs.existsSync(path.dirname(options.dbPath)), false,
      'Field refusal precedes the target parent, database, WAL and initialization.');
    assert.equal(JSON.stringify(data), original, 'No normalization, aliasing or partial input mutation.');
    assertSourceUnchanged(f, before);
  });
});

test('SQLite explicit v1/v2 import preserves valid Unicode in a separate UTF-8 destination', async t => {
  for (const control of [
    { name: 'portable v1', format: 'shift.sqlite-export.v1', projectId: PROJECT },
    { name: 'portable v2', format: 'shift.sqlite-export.v2', projectId: PROJECT },
    { name: 'literal U+FFFD project', format: 'shift.sqlite-export.v2', projectId: 'literal-project-\ufffd' },
  ]) await t.test(control.name, t => {
    const f = fixture(t, { projectId: control.projectId, empty: true }), before = savedSource(f);
    const data = validDocument(control.projectId, control.format), expected = expectedExport(data);
    const sourceFile = path.join(f.directory, 'original-portable.json');
    const sourceBytes = Buffer.from(JSON.stringify(data, null, 2) + '\n', 'utf8');
    fs.writeFileSync(sourceFile, sourceBytes, { flag: 'wx' });
    const { client, options } = destination(f);
    assert.deepEqual(client.call('import', { data }), { projectId: data.projectId, imported: true });
    const imported = logicalState(options.dbPath);
    assert.deepEqual(client.call('import', { data }), { projectId: data.projectId, imported: false });
    assert.deepEqual(client.call('init'), { projectId: data.projectId, initialized: false });
    assert.deepEqual(logicalState(options.dbPath), imported,
      'Repeated import/init is an exact logical no-op, checked before ordinary maintenance-triggering reads.');
    const meta = key => imported.tables.meta.find(row => row.key === key)?.value;
    assert.equal(meta('schemaVersion'), '7');
    assert.equal(meta('stringCodecVersion'), 'utf8.v1');
    assert.equal(meta('projectId'), data.projectId);
    assert.equal(meta('importDigest'), hash(JSON.stringify(data)));
    assert.deepEqual(imported.tables.tasks.map(row => row.id).sort(),
      [VALID_TASK, 'a', 'u0061', '\ue000-boundary', '\u{10000}-boundary'].sort());
    assert.equal(imported.tables.task_comments.find(row => row.task_id === VALID_TASK && row.ordinal === 1).comment_id, null);
    assert.equal(imported.tables.task_run_history.find(row => row.task_id === VALID_TASK && row.ordinal === 1).run_id, null);
    for (const row of imported.tables.receipts) {
      assert.ok(Buffer.byteLength(row.json, 'utf8') <= 2048);
      assert.deepEqual(Object.keys(row).sort(), ['digest', 'expires_ms', 'json', 'original_rowid', 'request_id']);
    }
    client.close();
    const reader = f.open({ ...options, readOnly: true });
    assert.deepEqual(reader.call('export'), expected,
      'Original IDs, tasks/resources, arbitrary history, revisions and event JSON remain exact; only receipts compact.');
    for (const entry of data.tasks) {
      const actual = reader.call('getTask', { taskId: entry.task.id }).task;
      assert.equal(JSON.stringify(actual), JSON.stringify(entry.task));
      assert.deepEqual(Object.keys(actual), Object.keys(entry.task));
    }
    for (const kind of ['comments', 'runHistory']) {
      assert.deepEqual(reader.call('taskHistory', { taskId: VALID_TASK, kind }).items, data.tasks[0].task[kind]);
      assert.deepEqual(readTaskHistoryPage(options, VALID_TASK, kind).items, data.tasks[0].task[kind],
        'The public history adapter preserves the same full original Unicode items.');
    }
    assert.deepEqual(reader.call('inventory', { filter: { runId: VALID_RUN }, offset: 0, limit: 25 })
      .tasks.map(task => task.id), [VALID_TASK]);
    assert.deepEqual(reader.call('inventory', { filter: {}, offset: 0, limit: 25 }).tasks.map(task => task.id), VALID_ORDER,
      'Scalar order places U+E000 before U+10000 while keeping a and the literal u0061 distinct.');
    assert.deepEqual(readTaskInventory(options).tasks.map(task => task.id), VALID_ORDER,
      'The public inventory adapter preserves literal keys and the same scalar order.');
    const first = expected.receipts[0];
    assert.deepEqual(reader.call('getRequest', { requestId: first.requestId, expectedDigest: first.digest }).receipt, {
      requestId: first.requestId, digest: first.digest, operation: 'create', at: AT, expiresAt: EXPIRES, result: first,
    });
    assertSourceUnchanged(f, before);
    assert.deepEqual(fs.readFileSync(sourceFile), sourceBytes);
    assert.deepEqual(data, JSON.parse(sourceBytes.toString('utf8')), 'The portable input is unchanged.');
  });
});

test('SQLite valid-string import refuses missing or contradictory original evidence without guessing', async t => {
  const cases = [
    { name: 'event aliases an unavailable task', code: 'LEGACY_EXPORT_INVALID', field: 'events',
      corrupt(data) { data.events[0].taskId = 'unproved-task-alias'; } },
    { name: 'resource original identity is absent', code: 'LEGACY_EXPORT_INVALID', field: 'resources',
      corrupt(data) { delete data.resources[0].record.resourceId; } },
    { name: 'original request names another project', code: 'LEGACY_EXPORT_INVALID',
      field: 'receipts[unicode-request-0].request', corrupt(data) {
        const receipt = data.receipts[0];
        receipt.request.projectId = 'another-preserved-project';
        receipt.requestCanonical = canonicalJSON(receipt.request);
        receipt.digest = hash(receipt.requestCanonical);
      } },
    { name: 'original canonical bytes do not match the digest', code: 'MIGRATION_EVIDENCE_MISSING',
      corrupt(data) { data.receipts[0].digest = '0'.repeat(64); } },
    { name: 'permanent event has no original receipt', code: 'MIGRATION_EVIDENCE_MISSING',
      corrupt(data) { data.receipts.shift(); } },
  ];
  for (const control of cases) await t.test(control.name, t => {
    const f = fixture(t, { empty: true }), before = savedSource(f), data = validDocument();
    control.corrupt(data);
    const original = JSON.stringify(data), { client, options } = destination(f);
    assert.throws(() => client.call('import', { data }), error => {
      assert.equal(error.code, control.code);
      if (control.field) assert.equal(error.details?.field, control.field);
      else { assert.equal(error.details?.requestId, 'unicode-request-0'); assert.equal(error.details?.seq, 1); }
      return true;
    });
    assert.equal(fs.existsSync(path.dirname(options.dbPath)), false);
    assert.equal(JSON.stringify(data), original);
    assertSourceUnchanged(f, before);
  });
});

test('SQLite explicit new-destination import rolls back a real task INSERT and retains the original', t => {
  const f = fixture(t), before = savedSource(f), data = validDocument(), original = JSON.stringify(data);
  const { client, options } = destination(f);
  const prepare = DatabaseSync.prototype.prepare, exec = DatabaseSync.prototype.exec;
  const trace = { changed: 0, injected: 0, rollbacks: 0, commits: 0 };
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    const statement = Reflect.apply(prepare, this, [sql, ...args]);
    if (!/^\s*INSERT INTO tasks\s*\(/.test(sql)) return statement;
    return new Proxy(statement, {
      get(target, property) {
        const member = Reflect.get(target, property, target);
        if (property === 'run') return (...parameters) => {
          const result = Reflect.apply(member, target, parameters);
          trace.changed += Number(result.changes);
          if (trace.injected++ === 0) throw Object.assign(new Error('Controlled fault after a genuine destination task INSERT.'),
            { code: 'FIXTURE_STRING_KEY_WRITE' });
          return result;
        };
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
  };
  DatabaseSync.prototype.exec = function (sql, ...args) {
    const result = Reflect.apply(exec, this, [sql, ...args]);
    if (sql.trim() === 'ROLLBACK') trace.rollbacks++;
    if (sql.trim() === 'COMMIT') trace.commits++;
    return result;
  };
  try { assert.throws(() => client.call('import', { data }), { code: 'FIXTURE_STRING_KEY_WRITE' }); }
  finally { DatabaseSync.prototype.prepare = prepare; DatabaseSync.prototype.exec = exec; }
  assert.deepEqual(trace, { changed: 1, injected: 1, rollbacks: 1, commits: 0 });
  client.close();
  assert.deepEqual(logicalState(options.dbPath), { schema: [], tables: {} },
    'The real rollback removes all destination DDL, rows, history/projections and version/import markers.');
  assert.equal(JSON.stringify(data), original);
  assertSourceUnchanged(f, before);
  const recovered = f.open(options);
  assert.deepEqual(recovered.call('import', { data }), { projectId: PROJECT, imported: true });
  assert.deepEqual(recovered.call('export'), expectedExport(data));
  assertSourceUnchanged(f, before);
});

test('SQLite lossy project aliases cannot be adopted by a literal replacement-character caller', async t => {
  const originalProject = 'ambiguous-project-\ud800', literalProject = 'ambiguous-project-\ufffd';
  for (const empty of [true, false]) await t.test(empty ? 'empty source' : 'preserved foreign originals', t => {
    const f = fixture(t, { projectId: originalProject, empty }), before = savedSource(f);
    assert.equal(before.logical.tables.meta.find(row => row.key === 'projectId').value, literalProject);
    if (!empty) {
      assert.equal(JSON.parse(before.logical.tables.tasks[0].json).projectId, originalProject);
      assert.equal(JSON.parse(before.logical.tables.receipts[0].request_canonical).projectId, originalProject);
    }
    assert.notEqual(before.journal, 'wal');
    assert.throws(() => f.open().call('init'), fieldRefusal('INVALID_INPUT', 'projectId'),
      'The malformed caller identity is rejected by the constructor itself.');
    assert.throws(() => f.open({ projectId: literalProject }).call('init'), { code: 'MIGRATION_REQUIRED' });
    assertSourceUnchanged(f, before);
    const newPath = path.join(f.directory, 'invalid-project-destination', 'coordination.sqlite');
    assert.throws(() => f.open({ dbPath: newPath }), fieldRefusal('INVALID_INPUT', 'projectId'));
    assert.equal(fs.existsSync(path.dirname(newPath)), false);
  });
});

test('SQLite missing legacy codec is not healed by open/init or by the supported read-only exporter', t => {
  const f = fixture(t, { missingCodecAtVersion3: true }), before = savedSource(f);
  assert.throws(() => f.open({ readOnly: true }).call('snapshot'), { code: 'MIGRATION_REQUIRED' });
  assert.throws(() => f.open().call('init'), { code: 'MIGRATION_REQUIRED' });
  assert.throws(() => exportLegacySqlite({ ...f.options, operationContext: createExecutionContext() }),
    fieldRefusal('NATIVE_STATE_CONFLICT', 'stringCodecVersion'));
  assertSourceUnchanged(f, before);
});

test('SQLite import at the exact 24-hour boundary drops only receipts and keeps permanent original fingerprints', t => {
  const f = fixture(t, { empty: true }), before = savedSource(f), data = validDocument(PROJECT, 'shift.sqlite-export.v2');
  const original = JSON.stringify(data), { client, options } = destination(f, { now: () => Date.parse(EXPIRES) });
  assert.deepEqual(client.call('import', { data }), { projectId: PROJECT, imported: true });
  assert.deepEqual(client.call('export'), expectedExport(data, { live: false }));
  client.close();
  const reader = f.open({ ...options, readOnly: true }), receipt = data.receipts[0];
  assert.deepEqual(reader.call('getRequest', { requestId: receipt.requestId, expectedDigest: receipt.digest }), {
    receipt: null, committed: {
      requestId: receipt.requestId, digest: receipt.digest, operation: 'create', actorId: ACTOR.sessionUuid,
      projectId: PROJECT, target: { kind: 'task', id: VALID_TASK }, at: AT, revision: 1, eventSeq: 1, source: 'event',
    }, journalChecked: true,
  });
  assert.deepEqual(reader.call('taskHistory', { taskId: VALID_TASK, kind: 'runHistory' }).items, data.tasks[0].task.runHistory);
  assert.equal(JSON.stringify(data), original);
  assertSourceUnchanged(f, before);
});
