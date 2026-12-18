import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { exportLegacySqlite } from '../src/sqlite-legacy-export.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { encodeSqlString, SQL_STRING_CODEC_VERSION } from '../src/sqlite-strings.mjs';

const output = process.env.SEVER_LEGACY_EXPORT_TEST_OUTPUT;
const fixtureRoot = output ? path.join(output, 'fixtures')
  : fs.mkdtempSync(path.join(os.tmpdir(), 'shift-legacy-export-suite-'));
if (output) fs.mkdirSync(fixtureRoot);
const proofs = [], cleanup = [];
const hash = value => createHash('sha256').update(value).digest('hex');
const budget = () => createExecutionContext({ deadlineMs: 5000 });
const PROJECT = 'legacy-❄-\u{10000}';
const TASK = 't-\u{10000}';
const AT = '2026-12-12T01:00:00.000Z';

function pins(dbPath) {
  return ['', '-wal'].map(suffix => {
    const file = dbPath + suffix;
    const bytes = fs.readFileSync(file);
    return { component: suffix || 'database', bytes: bytes.length, sha256: hash(bytes) };
  });
}

function unchanged(fixture, label, invoke) {
  const before = pins(fixture.dbPath);
  assert.ok(before[1].bytes > 32, 'Exercise actual committed WAL content.');
  let value;
  try { value = invoke(); }
  finally {
    const after = pins(fixture.dbPath);
    proofs.push({ label, fixture: path.basename(fixture.directory), before, after,
      unchanged: JSON.stringify(before) === JSON.stringify(after) });
    assert.deepEqual(after, before, 'Read-only export leaves main DB and WAL byte-identical.');
  }
  return value;
}

function refused(code, field) {
  return error => {
    assert.equal(error.code, code);
    if (field !== undefined) assert.equal(error.details?.field, field);
    return true;
  };
}

function fixture(t, { schema = 4, policy = 'known', projectId = PROJECT } = {}) {
  const directory = fs.mkdtempSync(path.join(fixtureRoot, 'case-'));
  const dbPath = path.join(directory, 'source.sqlite');
  let db;
  t.after(() => {
    if (db?.isOpen) db.close();
    const allowed = new Set(['source.sqlite', 'source.sqlite-wal', 'source.sqlite-shm']);
    const names = fs.readdirSync(directory);
    assert.ok(names.every(name => allowed.has(name)), 'Remove only this fixture SQLite file and companions.');
    for (const name of names) {
      const file = path.join(directory, name);
      assert.ok(fs.lstatSync(file).isFile(), 'Never traverse a foreign path or link.');
      fs.unlinkSync(file);
    }
    fs.rmdirSync(directory);
    cleanup.push({ fixture: path.basename(directory), writerClosed: true, ownFilesRemoved: names });
  });
  db = new DatabaseSync(dbPath);
  assert.equal(db.prepare('PRAGMA journal_mode=WAL').get().journal_mode, 'wal');
  db.exec('PRAGMA foreign_keys=OFF');
  db.exec('BEGIN');
  db.exec([
    'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
    'CREATE TABLE tasks (id TEXT PRIMARY KEY, native_revision TEXT NOT NULL, json TEXT NOT NULL, comments_count INTEGER, run_history_count INTEGER)',
    'CREATE TABLE resources (id TEXT PRIMARY KEY, native_revision TEXT NOT NULL, json TEXT NOT NULL)',
    'CREATE TABLE events (seq INTEGER PRIMARY KEY, task_id TEXT'
      + (schema === 4 ? '' : ' NOT NULL') + ', request_id TEXT NOT NULL UNIQUE, '
      + (schema === 4 ? "subject_kind TEXT NOT NULL DEFAULT 'task', " : '')
      + 'json TEXT NOT NULL)',
    'CREATE TABLE receipts (request_id TEXT PRIMARY KEY, digest TEXT NOT NULL, operation TEXT NOT NULL, at TEXT NOT NULL, request_canonical TEXT NOT NULL, result_json TEXT NOT NULL)',
    'CREATE TABLE task_comments (task_id TEXT NOT NULL REFERENCES tasks(id), ordinal INTEGER NOT NULL, comment_id TEXT, created_at TEXT, created_ms INTEGER, json TEXT NOT NULL, json_bytes INTEGER NOT NULL, json_hash TEXT NOT NULL, PRIMARY KEY(task_id,ordinal))',
    'CREATE TABLE task_run_history (task_id TEXT NOT NULL REFERENCES tasks(id), ordinal INTEGER NOT NULL, run_id TEXT, archived_at TEXT, archived_ms INTEGER, json TEXT NOT NULL, json_bytes INTEGER NOT NULL, json_hash TEXT NOT NULL, PRIMARY KEY(task_id,ordinal))',
    ...(schema === 4 ? ['CREATE TABLE role_policy_roles (role_id TEXT PRIMARY KEY NOT NULL, json TEXT NOT NULL)'] : []),
  ].join(';'));
  const ledger = { seq: 2, nativeRevision: '0009', opaqueExtension: { retainedNull: null, values: [1, 'x'] } };
  const header = schema === 3 || policy === 'unknown' ? null : {
    revision: 3, roleCount: policy === 'empty' ? 0 : 2,
    coordinatorSessionUuids: ['coordinator-original'], preparationClaimRoleIds: [],
    opaqueExtension: { retainedNull: null },
  };
  const roles = header?.roleCount ? [
    { id: 'role-\u{10000}', title: 'Supplementary', unknown: null },
    { id: 'role-\ue000', title: 'BMP', unknown: { retained: true } },
  ] : [];
  const originalTasks = [
    { id: 'a', projectId, revision: 1, comments: null, assignment: null, unknown: null },
    { id: 't-\ud800', projectId, revision: 2, runHistory: null, unknown: { text: '\udfff' } },
    { id: TASK, projectId, revision: 7, title: '❄',
      comments: [
        { id: 'comment-\ud800', createdAt: AT, text: '❄\u{1f600}\udfff', unknown: null },
        null,
      ],
      assignment: null,
      runHistory: [{ runId: 'run-\ue000', archivedAt: AT, unknown: { nullValue: null } }],
      currentTechnicalReview: { opaqueLegacy: true, source: { exact: null } },
      extraAfterHistory: [null, { preserved: '\ufffd' }],
    },
    { id: 't-\ue000', projectId, revision: 3, comments: null, runHistory: { unknown: true }, assignment: 7 },
    { id: 'u0061', projectId, revision: 4, comments: [], runHistory: 'unknown original shape', unknown: null },
  ];
  const tasks = originalTasks.map((task, index) => ({ nativeRevision: index === 2 ? '-0007' : String(index + 1), task }));
  const putTask = db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?)');
  for (const entry of tasks) {
    const core = { ...entry.task }, counts = [];
    for (const [field] of [['comments'], ['runHistory']]) {
      const array = Object.hasOwn(core, field) && Array.isArray(core[field]);
      counts.push(array ? core[field].length : null);
      if (array) core[field] = null;
    }
    putTask.run(encodeSqlString(entry.task.id), entry.nativeRevision, JSON.stringify(core), ...counts);
    for (const [field, table, idKey, timeKey] of [
      ['comments', 'task_comments', 'id', 'createdAt'],
      ['runHistory', 'task_run_history', 'runId', 'archivedAt'],
    ]) {
      if (!Array.isArray(entry.task[field])) continue;
      const put = db.prepare('INSERT INTO ' + table + ' VALUES (?,?,?,?,?,?,?,?)');
      entry.task[field].forEach((value, ordinal) => {
        const raw = JSON.stringify(value, null, ordinal === 0 ? 2 : undefined);
        const id = typeof value?.[idKey] === 'string' ? value[idKey] : null;
        const at = typeof value?.[timeKey] === 'string' ? value[timeKey] : null;
        put.run(encodeSqlString(entry.task.id), ordinal, encodeSqlString(id), at,
          at === null ? null : Date.parse(at), raw, Buffer.byteLength(raw, 'utf8'), hash(raw));
      });
    }
  }
  const resources = [
    { resourceId: 'resource-a', nativeRevision: '00003', record: null },
    { resourceId: 'resource-\ue000', nativeRevision: '-9', record: { resourceId: 'resource-\ue000', lease: null, opaque: [null] } },
  ];
  for (const value of resources) db.prepare('INSERT INTO resources VALUES (?,?,?)')
    .run(encodeSqlString(value.resourceId), value.nativeRevision, JSON.stringify(value.record));
  const hasPolicy = header !== null;
  const events = [
    { seq: 1, projectId, taskId: TASK, action: 'create', details: {
      requestId: 'request-a', technicalReview: { originalLegacy: true, opaque: null },
    }, unknown: null },
    hasPolicy
      ? { seq: 2, projectId, subjectKind: 'role_policy', taskId: null, action: 'role_policy_update',
        details: { requestId: 'request-b' }, unknown: { nullValue: null } }
      : { seq: 2, projectId, taskId: 'a', action: 'comment', details: { requestId: 'request-b' }, unknown: null },
  ];
  for (const value of events) {
    const parameters = [value.seq, encodeSqlString(value.taskId), encodeSqlString(value.details.requestId)];
    if (schema === 4) parameters.push(value.subjectKind ?? 'task');
    parameters.push(JSON.stringify(value));
    db.prepare('INSERT INTO events VALUES (' + parameters.map(() => '?').join(',') + ')').run(...parameters);
  }
  const receipts = events.map((event, index) => {
    const operation = event.action;
    const request = { z: 1, projectId, operation, opaque: { exact: null }, text: '❄' };
    const canonical = ' \n' + JSON.stringify(request, null, 2) + '\n ';
    return { requestId: event.details.requestId, digest: hash(canonical), operation, at: AT,
      request, result: index === 0 ? { task: originalTasks[2], opaque: null } : null,
      requestCanonical: canonical };
  });
  for (const value of receipts) db.prepare('INSERT INTO receipts VALUES (?,?,?,?,?,?)')
    .run(encodeSqlString(value.requestId), value.digest, value.operation, value.at,
      value.requestCanonical, JSON.stringify(value.result));
  const putMeta = db.prepare('INSERT INTO meta VALUES (?,?)');
  for (const [key, value] of [
    ['schemaVersion', String(schema)], ['stringCodecVersion', SQL_STRING_CODEC_VERSION],
    ['projectId', encodeSqlString(projectId)], ['ledger', JSON.stringify(ledger)], ['taskProjectionVersion', '1'],
  ]) putMeta.run(key, value);
  if (header !== null) putMeta.run('rolePolicyHeader', JSON.stringify(header));
  for (const role of roles) db.prepare('INSERT INTO role_policy_roles VALUES (?,?)')
    .run(encodeSqlString(role.id), JSON.stringify(role));
  db.exec('COMMIT');
  return { directory, dbPath, db, projectId,
    expected: { format: 'shift.sqlite-export.v2', projectId, tasks, resources, ledger,
      rolePolicy: { projectId, header, roles }, events, receipts } };
}

function read(f, operationContext = budget()) {
  return exportLegacySqlite({ dbPath: f.dbPath, projectId: f.projectId, operationContext });
}

test('schema4 exports all original records, raw canonical requests and unknown/null fields without modifying DB/WAL', t => {
  const f = fixture(t);
  const value = unchanged(f, 'schema4 full export', () => read(f));
  assert.deepEqual(value, f.expected);
  assert.deepEqual(Object.keys(value.tasks[2].task), Object.keys(f.expected.tasks[2].task));
  assert.equal(value.tasks[1].task.id, 't-\ud800', 'Retain original UTF-16 units for the separate target importer to assess.');
  assert.equal(value.tasks[2].nativeRevision, '-0007');
  assert.equal(value.ledger.nativeRevision, '0009');
  assert.equal(value.receipts[0].requestCanonical, f.expected.receipts[0].requestCanonical);
  assert.equal(hash(value.receipts[0].requestCanonical), value.receipts[0].digest);
  assert.deepEqual(value.events[0].details.technicalReview, f.expected.events[0].details.technicalReview);
  assert.deepEqual(value.tasks[2].task.currentTechnicalReview, f.expected.tasks[2].task.currentTechnicalReview);
});

test('schema3 exports a true unknown role policy without creating a schema4 layout', t => {
  const f = fixture(t, { schema: 3 });
  const value = unchanged(f, 'schema3 unknown policy', () => read(f));
  assert.deepEqual(value, f.expected);
  assert.equal(f.db.prepare("SELECT name FROM sqlite_schema WHERE name='role_policy_roles'").get(), undefined);
  assert.deepEqual(value.rolePolicy, { projectId: PROJECT, header: null, roles: [] });
});

test('schema4 unknown and explicitly empty policies remain distinct', async t => {
  for (const policy of ['unknown', 'empty']) await t.test(policy, st => {
    const f = fixture(st, { policy });
    const value = unchanged(f, 'schema4 policy ' + policy, () => read(f));
    assert.deepEqual(value, f.expected);
    assert.equal(value.rolePolicy.header === null, policy === 'unknown');
  });
});

test('schema1 and schema2 are refused explicitly without implicit migration', async t => {
  for (const version of ['1', '2']) await t.test('schema' + version, st => {
    const f = fixture(st, { schema: 3 });
    f.db.prepare("UPDATE meta SET value=? WHERE key='schemaVersion'").run(version);
    unchanged(f, 'unsupported schema' + version, () =>
      assert.throws(() => read(f), refused('MIGRATION_REQUIRED', 'schemaVersion')));
    assert.equal(f.db.prepare("SELECT value FROM meta WHERE key='schemaVersion'").get().value, version);
  });
});

test('project, codec and core schema are validated before exporting', async t => {
  await t.test('project', st => {
    const f = fixture(st);
    unchanged(f, 'wrong project', () => assert.throws(() => exportLegacySqlite({
      dbPath: f.dbPath, projectId: 'another-project', operationContext: budget(),
    }), refused('PROJECT_MISMATCH', 'projectId')));
  });
  await t.test('codec', st => {
    const f = fixture(st);
    f.db.prepare("UPDATE meta SET value='utf8.v1' WHERE key='stringCodecVersion'").run();
    unchanged(f, 'wrong codec', () => assert.throws(() => read(f), refused('NATIVE_STATE_CONFLICT', 'stringCodecVersion')));
  });
  await t.test('missing history table', st => {
    const f = fixture(st);
    f.db.exec('DROP TABLE task_run_history');
    unchanged(f, 'missing original table', () =>
      assert.throws(() => read(f), refused('NATIVE_STATE_CONFLICT', 'task_run_history')));
  });
});

test('detached history corruption is refused, never shortened or silently repaired', async t => {
  const cases = [
    ['byte length', 'UPDATE task_comments SET json_bytes=json_bytes+1 WHERE ordinal=0', 'task_comments.json_bytes'],
    ['hash', "UPDATE task_comments SET json_hash='wrong' WHERE ordinal=0", 'task_comments.json_hash'],
    ['ordinal gap', 'DELETE FROM task_comments WHERE ordinal=0', 'task_comments.ordinal'],
    ['missing last row', 'DELETE FROM task_comments WHERE ordinal=1', 'tasks.comments_count'],
    ['unsafe count', 'UPDATE tasks SET comments_count=9223372036854775807 WHERE comments_count IS NOT NULL', 'tasks.comments_count'],
    ['orphan', null, 'task_comments.task_id'],
    ['non-array parent', null, 'task_comments.task_id'],
    ['child ID', "UPDATE task_comments SET comment_id='u0078' WHERE ordinal=0", 'task_comments.comment_id'],
  ];
  for (const [name, sql, field] of cases) await t.test(name, st => {
    const f = fixture(st);
    if (sql) f.db.exec(sql);
    else {
      const target = name === 'orphan' ? 'missing-parent' : 'a';
      f.db.prepare('INSERT INTO task_comments SELECT ?,ordinal,comment_id,created_at,created_ms,json,json_bytes,json_hash '
        + 'FROM task_comments WHERE ordinal=0').run(encodeSqlString(target));
    }
    unchanged(f, 'history ' + name, () => assert.throws(() => read(f), refused('NATIVE_STATE_CONFLICT', field)));
  });
});

test('role-policy partial layouts, invalid counts and mismatched identities are refused', async t => {
  await t.test('schema3 partial header', st => {
    const f = fixture(st, { schema: 3 });
    f.db.prepare("INSERT INTO meta VALUES ('rolePolicyHeader','null')").run();
    unchanged(f, 'schema3 partial policy', () =>
      assert.throws(() => read(f), refused('NATIVE_STATE_CONFLICT', 'rolePolicyHeader')));
  });
  await t.test('wrong count', st => {
    const f = fixture(st);
    f.db.prepare("UPDATE meta SET value=? WHERE key='rolePolicyHeader'")
      .run(JSON.stringify({ ...f.expected.rolePolicy.header, roleCount: 99 }));
    unchanged(f, 'role count mismatch', () =>
      assert.throws(() => read(f), refused('NATIVE_STATE_CONFLICT', 'rolePolicy.header.roleCount')));
  });
  await t.test('wrong role identity', st => {
    const f = fixture(st);
    f.db.prepare('UPDATE role_policy_roles SET json=? WHERE role_id=?')
      .run(JSON.stringify({ id: 'different-role' }), encodeSqlString('role-\ue000'));
    unchanged(f, 'role identity mismatch', () =>
      assert.throws(() => read(f), refused('NATIVE_STATE_CONFLICT', 'role_policy_roles.role_id')));
  });
});

test('a journal row cannot silently change the task identity carried by portable event JSON', t => {
  const f = fixture(t);
  f.db.prepare('UPDATE events SET task_id=? WHERE seq=1').run(encodeSqlString('a'));
  unchanged(f, 'event identity mismatch', () =>
    assert.throws(() => read(f), refused('NATIVE_STATE_CONFLICT', 'events.task_id')));
});

test('a changed canonical request cannot be exported with its old digest', t => {
  const f = fixture(t);
  f.db.prepare('UPDATE receipts SET request_canonical=request_canonical||? WHERE request_id=?')
    .run(' ', encodeSqlString('request-a'));
  unchanged(f, 'receipt canonical mismatch', () =>
    assert.throws(() => read(f), refused('NATIVE_STATE_CONFLICT', 'receipts.request_canonical')));
});

test('the caller context is mandatory, validated and never replaced by a fresh deadline', t => {
  const f = fixture(t);
  unchanged(f, 'missing context', () => assert.throws(() => exportLegacySqlite({
    dbPath: f.dbPath, projectId: f.projectId,
  }), refused('RUN_CONTEXT_INVALID')));
  unchanged(f, 'invalid context', () => assert.throws(() => read(f, { remainingMs: () => NaN }),
    refused('RUN_CONTEXT_INVALID')));
  unchanged(f, 'expired context', () => assert.throws(() => read(f, { remainingMs: () => 0 }),
    refused('RUN_DEADLINE_EXCEEDED')));
});

test('budget failure during the view preserves the original refusal and releases the connection', t => {
  const f = fixture(t);
  let calls = 0;
  unchanged(f, 'mid-view budget expiration', () => assert.throws(() => read(f, {
    remainingMs() { return ++calls < 40 ? 5000 : 0; },
  }), refused('RUN_DEADLINE_EXCEEDED')));
  assert.ok(calls >= 40);
  const sentinel = Symbol('original context refusal');
  calls = 0;
  unchanged(f, 'mid-view exact thrown value', () => assert.throws(() => read(f, {
    remainingMs() { if (++calls === 40) throw sentinel; return 5000; },
  }), error => error === sentinel));
  // A subsequent ordinary read succeeds; final fixture removal also catches leaked file handles.
  assert.deepEqual(unchanged(f, 'read after refused view', () => read(f)), f.expected);
});

test('one BEGIN view preserves the original snapshot across a controlled fixture writer commit', t => {
  const f = fixture(t);
  const before = pins(f.dbPath);
  const context = budget();
  let checks = 0, committed = false;
  const value = read(f, {
    remainingMs() {
      const remaining = context.remainingMs();
      // The original schema read has started; inject one owned WAL writer commit
      // during continued export work, without any timer or background load.
      if (++checks === 10) {
        f.db.exec('BEGIN IMMEDIATE');
        f.db.prepare('UPDATE tasks SET native_revision=? WHERE id=?').run('9001', encodeSqlString(TASK));
        f.db.prepare("UPDATE meta SET value=? WHERE key='ledger'")
          .run(JSON.stringify({ ...f.expected.ledger, nativeRevision: '9002' }));
        f.db.exec('COMMIT');
        committed = true;
      }
      return remaining;
    },
  });
  assert.equal(committed, true);
  assert.deepEqual(value, f.expected, 'Later tables must remain in the original read view.');
  assert.equal(f.db.prepare('SELECT native_revision FROM tasks WHERE id=?').get(encodeSqlString(TASK)).native_revision, '9001');
  const after = pins(f.dbPath);
  assert.notEqual(after[1].sha256, before[1].sha256, 'Only this deliberate fixture writer changed the WAL.');
  proofs.push({ label: 'controlled own writer during snapshot', fixture: path.basename(f.directory),
    before, after, intentionalFixtureWriterCommit: true, snapshotPreserved: true });
});

test('a missing source is never created', () => {
  const dbPath = path.join(fixtureRoot, 'not-created.sqlite');
  assert.equal(fs.existsSync(dbPath), false);
  assert.throws(() => exportLegacySqlite({ dbPath, projectId: PROJECT, operationContext: budget() }),
    refused('NOT_INITIALIZED', 'dbPath'));
  assert.equal(fs.existsSync(dbPath), false);
});

after(() => {
  assert.deepEqual(fs.readdirSync(fixtureRoot), [], 'Every owned fixture is closed and removed.');
  fs.rmdirSync(fixtureRoot);
  if (output) fs.writeFileSync(path.join(output, 'fixture-proofs.json'),
    JSON.stringify({ node: process.version, at: new Date().toISOString(), proofs, cleanup,
      allStaticExportsPreservedDatabaseAndWal: proofs.filter(row => !row.intentionalFixtureWriterCommit).every(row => row.unchanged),
      ownFixtureFilesRemoved: true }, null, 2) + '\n', { flag: 'wx' });
});
