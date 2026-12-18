import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store.mjs';
import {
  createTaskRecordStorage, prepareTaskRecord, readTaskRecords, writeTaskRecord,
} from '../src/sqlite-task-records.mjs';

const AT = '2026-12-13T00:00:00.000Z';
const ACTOR = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'Statement fixture' };

function record(id, text) {
  return {
    id, title: text, retained: { text, enabled: true },
    comments: [0, 1].map(i => ({ id: id + '-comment-' + i, text: text + i, createdAt: AT })),
    runHistory: [0, 1].map(i => ({ runId: id + '-run-' + i, archivedAt: AT, detail: text + i })),
  };
}

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec('PRAGMA foreign_keys = ON; CREATE TABLE tasks (id TEXT PRIMARY KEY,native_revision TEXT NOT NULL,json TEXT NOT NULL)');
  createTaskRecordStorage(db);
  const writeStatements = new Map(), prepared = [];
  const originalPrepare = db.prepare;
  let afterParentWrite = () => {};
  db.prepare = function (sql, ...args) {
    const statement = Reflect.apply(originalPrepare, this, [sql, ...args]);
    const normalized = sql.trim().replace(/\s+/g, ' ');
    if (/^INSERT INTO (tasks|task_comments|task_run_history)\b/.test(normalized)
        || /^SELECT ordinal,json_bytes,json_hash FROM task_(comments|run_history)\b/.test(normalized)
        || /^DELETE FROM task_(comments|run_history)\b/.test(normalized)) prepared.push(normalized);
    if (/^INSERT INTO tasks\b/.test(normalized)) {
      const originalRun = statement.run;
      statement.run = function (...params) {
        const result = Reflect.apply(originalRun, this, params);
        afterParentWrite();
        return result;
      };
    }
    return statement;
  };
  return {
    db, writeStatements, prepared,
    afterParentWrite(callback) { afterParentWrite = callback; },
    write(value, revision, options = {}) {
      const intent = prepareTaskRecord(value);
      db.exec('BEGIN IMMEDIATE');
      try {
        writeTaskRecord(db, intent, String(revision), { ...options, writeStatements });
        db.exec('COMMIT');
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK');
        throw error;
      }
    },
    read(id) { return readTaskRecords(db, [id])[0]; },
  };
}

test('retained task writer statements bind each task and read current history before update or removal', t => {
  const f = fixture(t);
  const first = record('first-\u{10000}', 'first');
  const other = record('other-\u03a9', 'other');
  f.write(first, 1);
  const afterFirst = f.prepared.length;
  f.write(other, 1);
  assert.equal(f.prepared.length, afterFirst, 'Another task reuses compilation, never the previous bindings.');
  assert.deepEqual(f.read(first.id), { nativeRevision: '1', task: first });
  assert.deepEqual(f.read(other.id), { nativeRevision: '1', task: other });

  const changed = record(first.id, 'changed');
  changed.comments.length = 1;
  changed.runHistory.length = 1;
  f.write(changed, 2);
  assert.deepEqual(f.read(first.id), { nativeRevision: '2', task: changed });
  assert.deepEqual(f.read(other.id), { nativeRevision: '1', task: other });
  assert.equal(new Set(f.prepared).size, 7, 'Only the seven fixed writer statements are retained.');
  const allPrepared = f.prepared.length;

  const cleared = { ...changed, comments: [], runHistory: [] };
  f.write(cleared, 3);
  assert.deepEqual(f.read(first.id), { nativeRevision: '3', task: cleared });
  f.write(first, 4);
  assert.deepEqual(f.read(first.id), { nativeRevision: '4', task: first });
  assert.deepEqual(f.read(other.id), { nativeRevision: '1', task: other });
  assert.equal(f.prepared.length, allPrepared, 'Fresh history reads and writes use the retained native statements.');
});

test('a cached writer still observes budget expiry after its real parent write and rolls back every effect', t => {
  const f = fixture(t), original = record('budget', 'original');
  f.write(original, 1);
  const sentinel = Object.freeze({ code: 'fixture-budget-expired' });
  let expired = false;
  f.afterParentWrite(() => { expired = true; });
  let caught;
  try {
    f.write(record(original.id, 'must roll back'), 2, {
      beforeQuery() { if (expired) throw sentinel; },
    });
  } catch (error) { caught = error; }
  assert.equal(caught, sentinel, 'Preserve the original thrown value.');
  assert.equal(expired, true, 'The cached parent statement really executed before expiry.');
  assert.equal(f.db.isTransaction, false);
  assert.deepEqual(f.read(original.id), { nativeRevision: '1', task: original });
  assert.equal(f.writeStatements.size, 0, 'The failed invocation releases retained writer statements.');

  f.afterParentWrite(() => {});
  const retried = record(original.id, 'fresh retry');
  f.write(retried, 2);
  assert.deepEqual(f.read(original.id), { nativeRevision: '2', task: retried });
});

test('a native failure in a retained child statement leaves no partial data or stale bindings on the next write', t => {
  const f = fixture(t), original = record('native-error', 'original');
  f.write(original, 1);
  f.db.exec("CREATE TRIGGER reject_child BEFORE UPDATE ON task_comments WHEN NEW.comment_id='blocked' BEGIN SELECT RAISE(ABORT, 'fixture rejects child'); END");
  const rejected = record(original.id, 'rejected');
  rejected.comments[0].id = 'blocked';
  assert.throws(() => f.write(rejected, 2),
    error => error.code === 'ERR_SQLITE_ERROR' && /fixture rejects child/.test(error.message));
  assert.equal(f.db.isTransaction, false);
  assert.deepEqual(f.read(original.id), { nativeRevision: '1', task: original });
  assert.equal(f.writeStatements.size, 0);

  const next = record(original.id, 'accepted');
  f.write(next, 2);
  assert.deepEqual(f.read(original.id), { nativeRevision: '2', task: next });
});

test('Store writer statements stay with their own connection across two authorities and a close/reopen', t => {
  const root = mkdtempSync(join(tmpdir(), 'shift-task-statements-'));
  const stores = [];
  t.after(() => {
    const errors = [];
    for (const store of stores.reverse()) {
      try { store.close(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Owned Store connections did not close.');
    rmSync(root, { recursive: true, force: true });
  });
  const options = name => ({
    dbPath: join(root, name + '.sqlite'), projectId: 'statement-connections', now: () => Date.parse(AT),
  });
  const open = (name, initialize = true) => {
    const store = openStore({ ...options(name), initialize });
    stores.push(store);
    return store;
  };
  const create = (store, id, title, requestId) => {
    const result = store.createTask({ id, title, acceptance: 'Keep independent authoritative values.' },
      { actor: ACTOR, requestId });
    assert.equal(result.target.id, id);
    assert.equal(store.getTask(id).title, title);
  };
  const left = open('left'), right = open('right');
  create(left, 'same', 'left value', 'left-first');
  create(left, 'left-second', 'prime reuse', 'left-second');
  create(right, 'same', 'right value', 'right-first');
  assert.equal(left.getTask('same').title, 'left value');
  assert.equal(right.getTask('same').title, 'right value');
  left.close();
  const reopened = open('left', false);
  create(reopened, 'after-reopen', 'new native connection', 'left-reopened');
  assert.equal(reopened.getTask('same').title, 'left value');
  assert.equal(right.getTask('same').title, 'right value');
});
