import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { encodeSqlString } from '../src/sqlite-strings.mjs';
import {
  ROLE_POLICY_HEADER_KEY, migrateRolePolicyStorage, readRolePolicyRows, writeRolePolicyChanges,
} from '../src/sqlite-role-policy.mjs';

const actor = '11111111-1111-4111-8111-111111111111';
const header = (revision, roleCount, grants = [actor]) => ({
  revision, roleCount, coordinatorSessionUuids: grants, preparationClaimRoleIds: [],
});
const role = (id, capacity = 1) => ({
  id, title: id, criticality: 'normal', scope: 'project', resource: null, capacity,
});
const code = expected => error => error?.code === expected;
function schema3(db) {
  db.exec(
    'CREATE TABLE meta (key TEXT PRIMARY KEY,value TEXT NOT NULL);' +
    'CREATE TABLE events (seq INTEGER PRIMARY KEY,task_id TEXT NOT NULL,' +
      'request_id TEXT NOT NULL UNIQUE,json TEXT NOT NULL);' +
    'CREATE INDEX events_task_seq ON events(task_id,seq);' +
    'CREATE TABLE receipts (request_id TEXT PRIMARY KEY,result_json TEXT NOT NULL);' +
    "INSERT INTO meta VALUES ('schemaVersion','3'),('ledger','17')," +
      "('stringCodecVersion','utf16-u4.v1');",
  );
  const put = db.prepare('INSERT INTO events VALUES (?,?,?,?)');
  put.run(3, encodeSqlString('task-\ud800'), encodeSqlString('request-A'),
    ' {\n "taskId": "task-\\ud800", "text" : "preserve whitespace" \n}');
  put.run(17, encodeSqlString('task-\ud801'), encodeSqlString('request-B'),
    '{"taskId":"task-\\ud801","value":[1,null,"\\ufffd"]}');
}
function fixture(t) {
  const db = new DatabaseSync(':memory:');
  schema3(db);
  t.after(() => db.close());
  return db;
}
function transaction(db, work) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = work(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
function migrate(db) {
  transaction(db, () => {
    assert.equal(migrateRolePolicyStorage(db), true);
    assert.equal(db.prepare("SELECT value FROM meta WHERE key='schemaVersion'").get().value, '3');
    db.prepare("UPDATE meta SET value='4' WHERE key='schemaVersion'").run();
  });
}
function apply(db, next, upsert = [], remove = []) {
  return transaction(db, () => writeRolePolicyChanges(db, { header: next, upsert, remove }));
}
function dump(db) {
  return {
    header: db.prepare('SELECT value FROM meta WHERE key=?').get(ROLE_POLICY_HEADER_KEY) ?? null,
    roles: db.prepare('SELECT role_id,json FROM role_policy_roles ORDER BY role_id').all(),
    events: db.prepare('SELECT * FROM events ORDER BY seq').all(),
    receipts: db.prepare('SELECT * FROM receipts ORDER BY request_id').all(),
  };
}

test('explicit policy layout migration preserves original event bytes and initializes no policy', t => {
  const db = fixture(t);
  const before = db.prepare('SELECT seq,task_id,request_id,json FROM events ORDER BY seq').all();
  migrate(db);
  assert.deepEqual(db.prepare('SELECT seq,task_id,request_id,json FROM events ORDER BY seq').all(), before);
  assert.deepEqual(db.prepare('SELECT subject_kind FROM events ORDER BY seq').all().map(x => x.subject_kind),
    ['task', 'task']);
  assert.equal(db.prepare("SELECT value FROM meta WHERE key='ledger'").get().value, '17');
  assert.equal(db.prepare('SELECT value FROM meta WHERE key=?').get(ROLE_POLICY_HEADER_KEY), undefined);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='events_task_seq'").get().name,
    'events_task_seq');
  assert.equal(migrateRolePolicyStorage(db), false);
  const state = dump(db);
  assert.deepEqual(readRolePolicyRows(db), { header: null, roles: [] });
  assert.deepEqual(readRolePolicyRows(db, []), { header: null, roles: [] });
  assert.deepEqual(dump(db), state);
});

test('owner rollback restores schema3 layout and raw event values after conversion', t => {
  const db = fixture(t);
  const before = db.prepare('SELECT * FROM events ORDER BY seq').all();
  const primary = new Error('original caller failure before schema marker/commit');
  assert.throws(() => transaction(db, () => {
    migrateRolePolicyStorage(db);
    throw primary;
  }), error => error === primary);
  assert.deepEqual(db.prepare('SELECT * FROM events ORDER BY seq').all(), before);
  assert.equal(db.prepare("SELECT value FROM meta WHERE key='schemaVersion'").get().value, '3');
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='role_policy_roles'").get(), undefined);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='events_role_policy_v4'").get(), undefined);
});

test('unknown and positively empty policies stay distinct without read activation', t => {
  const db = fixture(t);
  migrate(db);
  assert.deepEqual(readRolePolicyRows(db, ['absent']), { header: null, roles: [] });
  apply(db, header(1, 0, []));
  const before = dump(db);
  assert.deepEqual(readRolePolicyRows(db), { header: header(1, 0, []), roles: [] });
  assert.deepEqual(readRolePolicyRows(db, ['absent']), { header: header(1, 0, []), roles: [] });
  assert.deepEqual(dump(db), before);
  assert.equal(before.events.length, 2);
  assert.equal(before.receipts.length, 0);
});

test('lossless role keys survive selected reads, replacement and actual removal', t => {
  const db = fixture(t);
  migrate(db);
  const ids = ['role-\ud800\udc00', 'role-\ud801\udc00', 'role-\ufffd'];
  apply(db, header(1, 3), ids.map(id => role(id)));
  assert.equal(new Set(db.prepare('SELECT role_id FROM role_policy_roles').all().map(x => x.role_id)).size, 3);
  assert.deepEqual(readRolePolicyRows(db, [ids[1], 'absent', ids[0]]), {
    header: header(1, 3), roles: [role(ids[1]), role(ids[0])],
  });
  const result = apply(db, header(2, 2), [role(ids[0], 4)], [ids[1], 'already-absent']);
  assert.deepEqual(result.removed, [ids[1]]);
  assert.deepEqual(readRolePolicyRows(db, [ids[0], ids[1], ids[2]]), {
    header: header(2, 2), roles: [role(ids[0], 4), role(ids[2])],
  });
  assert.equal(readRolePolicyRows(db).roles.length, 2);
});

test('a malformed role key cannot replace the literal replacement character or advance policy', t => {
  const db = fixture(t);
  migrate(db);
  apply(db, header(1, 1), [role('role-\ufffd', 3)]);
  const before = dump(db);
  for (const key of ['role-\ud800', 'role-\ud801', 'role-\udc00']) {
    assert.throws(() => apply(db, header(2, 2), [role(key)]), error =>
      error.code === 'INVALID_INPUT' && error.message.includes('role.id'));
    assert.deepEqual(dump(db), before);
  }
});

test('prepared revision/count/overlap refusals change no policy rows before caller rollback', t => {
  const db = fixture(t);
  migrate(db);
  apply(db, header(1, 1), [role('R')]);
  const before = dump(db);
  for (const changes of [
    { header: header(3, 1), upsert: [role('R', 2)], remove: [] },
    { header: header(2, 9), upsert: [role('S')], remove: [] },
    { header: header(2, 1), upsert: [role('R')], remove: ['R'] },
  ]) {
    db.exec('BEGIN IMMEDIATE');
    try {
      assert.throws(() => writeRolePolicyChanges(db, changes), code('NATIVE_STATE_CONFLICT'));
      assert.deepEqual(dump(db), before);
    } finally { db.exec('ROLLBACK'); }
  }
});

test('policy rows, event and receipt participate in one caller-owned rollback', t => {
  const db = fixture(t);
  migrate(db);
  apply(db, header(1, 1), [role('R', 2)]);
  const before = dump(db);
  const original = new Error('caller failed before final commit');
  assert.throws(() => transaction(db, () => {
    writeRolePolicyChanges(db, { header: header(2, 1), upsert: [role('R', 1)], remove: [] });
    db.prepare('INSERT INTO events(seq,task_id,request_id,subject_kind,json) VALUES (?,?,?,?,?)')
      .run(18, null, encodeSqlString('policy-change'), 'role_policy', '{"kind":"role_policy"}');
    db.prepare('INSERT INTO receipts VALUES (?,?)').run(encodeSqlString('policy-change'), '{"revision":2}');
    throw original;
  }), error => error === original);
  assert.deepEqual(dump(db), before);
  assert.deepEqual(apply(db, header(2, 1), [role('R', 1)]).header, header(2, 1));
});

test('policy subjects use no task and keep request uniqueness and task-filtered history', t => {
  const db = fixture(t);
  migrate(db);
  db.prepare('INSERT INTO events(seq,task_id,request_id,subject_kind,json) VALUES (?,?,?,?,?)')
    .run(18, null, encodeSqlString('policy-event'), 'role_policy', '{"kind":"role_policy"}');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM events').get().count, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM events WHERE task_id=?')
    .get(encodeSqlString('task-\ud800')).count, 1);
  assert.throws(() => db.prepare('INSERT INTO events(seq,task_id,request_id,subject_kind,json) VALUES (?,?,?,?,?)')
    .run(19, null, encodeSqlString('bad-task'), 'task', '{}'));
  assert.throws(() => db.prepare('INSERT INTO events(seq,task_id,request_id,subject_kind,json) VALUES (?,?,?,?,?)')
    .run(19, encodeSqlString('not-a-policy-task'), encodeSqlString('bad-policy'), 'role_policy', '{}'));
  assert.throws(() => db.prepare('INSERT INTO events(seq,task_id,request_id,subject_kind,json) VALUES (?,?,?,?,?)')
    .run(19, null, encodeSqlString('policy-event'), 'role_policy', '{}'));
});

test('orphan rows cannot become an unknown or empty free catalogue', t => {
  const db = fixture(t);
  migrate(db);
  db.prepare('INSERT INTO role_policy_roles VALUES (?,?)').run(encodeSqlString('R'), JSON.stringify(role('R')));
  assert.throws(() => readRolePolicyRows(db, []), code('NATIVE_STATE_CONFLICT'));
  db.prepare('INSERT INTO meta VALUES (?,?)').run(ROLE_POLICY_HEADER_KEY, JSON.stringify(header(1, 0)));
  assert.throws(() => readRolePolicyRows(db, []), code('NATIVE_STATE_CONFLICT'));
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM role_policy_roles').get().count, 1);
});

test('complete catalogue reads refuse a header/count mismatch without repairing it', t => {
  const db = fixture(t);
  migrate(db);
  apply(db, header(1, 1), [role('R')]);
  db.prepare('UPDATE meta SET value=? WHERE key=?').run(JSON.stringify(header(1, 2)), ROLE_POLICY_HEADER_KEY);
  const before = dump(db);
  assert.throws(() => readRolePolicyRows(db), code('NATIVE_STATE_CONFLICT'));
  assert.deepEqual(dump(db), before);
});

test('the caller budget and its primary error are preserved before SQL work', t => {
  const db = fixture(t);
  migrate(db);
  const before = dump(db);
  const deadline = Object.assign(new Error('original deadline'), { code: 'RUN_DEADLINE_EXCEEDED' });
  const options = { checkBudget() { throw deadline; } };
  assert.throws(() => readRolePolicyRows(db, [], options), error => error === deadline);
  assert.throws(() => writeRolePolicyChanges(db, { header: header(1, 0), upsert: [], remove: [] }, options),
    error => error === deadline);
  assert.deepEqual(dump(db), before);
});

test('unexpected source version and pre-existing policy metadata refuse before conversion', t => {
  const db = fixture(t);
  const before = db.prepare('SELECT * FROM events ORDER BY seq').all();
  db.prepare("UPDATE meta SET value='2' WHERE key='schemaVersion'").run();
  assert.throws(() => migrateRolePolicyStorage(db), code('NATIVE_STATE_CONFLICT'));
  db.prepare("UPDATE meta SET value='3' WHERE key='schemaVersion'").run();
  db.prepare('INSERT INTO meta VALUES (?,?)').run(ROLE_POLICY_HEADER_KEY, JSON.stringify(header(1, 0)));
  assert.throws(() => migrateRolePolicyStorage(db), code('NATIVE_STATE_CONFLICT'));
  assert.deepEqual(db.prepare('SELECT * FROM events ORDER BY seq').all(), before);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='role_policy_roles'").get(), undefined);
});

test('committed policy and historical event bytes survive a real file close/reopen', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-policy-leaf-'));
  const file = path.join(directory, 'authority.sqlite');
  let db = new DatabaseSync(file);
  t.after(() => { db?.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  schema3(db);
  const oldEvents = db.prepare('SELECT seq,task_id,request_id,json FROM events ORDER BY seq').all();
  migrate(db);
  apply(db, header(1, 1), [role('R-\ud800\udc00', 3)]);
  db.close();
  db = new DatabaseSync(file);
  assert.deepEqual(readRolePolicyRows(db), { header: header(1, 1), roles: [role('R-\ud800\udc00', 3)] });
  assert.deepEqual(db.prepare('SELECT seq,task_id,request_id,json FROM events ORDER BY seq').all(), oldEvents);
});
