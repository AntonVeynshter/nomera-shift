import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { withSqliteReadOnlySQL } from './support/sqlite-readonly.mjs';

test('role reads may observe the exact SQLite auto-vacuum mode through prepare', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const read = () => db.prepare('PRAGMA auto_vacuum').get().auto_vacuum;
  const mode = read();
  assert.equal(await withSqliteReadOnlySQL(read), mode);
});

test('the observation cannot set the mode, execute statements or mask a rejected write', async t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const mode = () => db.prepare('PRAGMA auto_vacuum').get().auto_vacuum;
  const original = mode();
  for (const [method, sql] of [
    ['prepare', 'PRAGMA auto_vacuum = INCREMENTAL;'],
    ['prepare', 'PRAGMA auto_vacuum; PRAGMA auto_vacuum = FULL;'],
    ['exec', 'PRAGMA auto_vacuum = INCREMENTAL;'],
    ['exec', 'PRAGMA auto_vacuum'],
  ]) {
    await assert.rejects(withSqliteReadOnlySQL(() => {
      assert.throws(() => db[method](sql), /Read-only MCP attempted mutation SQL/);
    }), /Mutation SQL was attempted/);
    assert.equal(mode(), original);
  }
});
