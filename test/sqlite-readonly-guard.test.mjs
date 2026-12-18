import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { lockDetails } from '../src/detail-retention-lock.mjs';
import { withSqliteReadOnlySQL } from './support/sqlite-readonly.mjs';

function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-readonly-sql-scope-')));
  fs.mkdirSync(path.join(root, '.nomera-shift'));
  const dbPath = path.join(root, '.nomera-shift', 'authority.sqlite');
  const authority = new DatabaseSync(dbPath, { allowExtension: false });
  authority.exec('CREATE TABLE authority (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
  authority.prepare('INSERT INTO authority VALUES (1, ?)').run('original');
  t.after(() => {
    try { authority.close(); }
    finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
  });
  const detailMetadataPath = path.join(root, '.nomera-shift', 'details-retention.sqlite');
  const context = { remainingMs() { return 60000; } };
  return { root, dbPath, authority, detailMetadataPath, context };
}

test('SQL guard permits the exact detail lock while rejecting swallowed authority exec and prepare mutations', async t => {
  const f = fixture(t), options = { detailMetadataPath: f.detailMetadataPath };
  const before = fs.readFileSync(f.dbPath);
  assert.equal(typeof DatabaseSync.prototype.location, 'function');
  const token = {};
  assert.equal(await withSqliteReadOnlySQL(() => {
    const lock = lockDetails({ root: f.root }, f.context);
    try {
      assert.equal(lock.initialized, false);
      assert.match(lock.advance(), /^[0-9a-f-]{36}$/);
      assert.equal(f.authority.prepare('SELECT value FROM authority WHERE id = 1').get().value, 'original');
      return token;
    } finally { assert.deepEqual(lock.release(), []); }
  }, options), token);
  assert.ok(fs.statSync(f.detailMetadataPath).size > 0, 'The real technical epoch was committed.');

  for (const method of ['exec', 'prepare']) {
    await assert.rejects(withSqliteReadOnlySQL(() => {
      const lock = lockDetails({ root: f.root }, f.context);
      try {
        assert.equal(lock.initialized, true);
        lock.advance();
        // A caller handling the immediate refusal must not hide the attempt.
        assert.throws(() => f.authority[method]("UPDATE authority SET value = 'changed'"),
          /Read-only MCP attempted mutation SQL/);
      } finally { assert.deepEqual(lock.release(), []); }
    }, options), /Mutation SQL was attempted even if the caller handled its refusal/);
    assert.equal(f.authority.prepare('SELECT value FROM authority WHERE id = 1').get().value, 'original');
    assert.deepEqual(fs.readFileSync(f.dbPath), before);
  }
});

test('SQL guard stays strict without opt-in, for a missing exact path and for the same basename in another project', async t => {
  const f = fixture(t);
  const before = fs.readFileSync(f.dbPath);
  const acquireAndClose = root => {
    const lock = lockDetails({ root }, f.context);
    try { return lock.initialized; }
    finally { assert.deepEqual(lock.release(), []); }
  };
  await assert.rejects(withSqliteReadOnlySQL(() => f.authority.exec('DELETE FROM authority')),
    /Read-only MCP attempted mutation SQL/);
  await assert.rejects(withSqliteReadOnlySQL(() => acquireAndClose(f.root)),
    /Read-only MCP attempted mutation SQL/);

  const missingRoot = path.join(f.root, 'missing-project');
  await assert.rejects(withSqliteReadOnlySQL(() => acquireAndClose(f.root), {
    detailMetadataPath: path.join(missingRoot, '.nomera-shift', 'details-retention.sqlite'),
  }), /Read-only MCP attempted mutation SQL/);
  assert.equal(fs.existsSync(missingRoot), false, 'The guard performs no filesystem probe or initialization.');

  const otherRoot = path.join(f.root, 'other-project');
  fs.mkdirSync(path.join(otherRoot, '.nomera-shift'), { recursive: true });
  await assert.rejects(withSqliteReadOnlySQL(() => acquireAndClose(otherRoot), {
    detailMetadataPath: f.detailMetadataPath,
  }), /Read-only MCP attempted mutation SQL/);
  assert.deepEqual(fs.readFileSync(f.dbPath), before);
  assert.equal(f.authority.prepare('SELECT value FROM authority WHERE id = 1').get().value, 'original');
});
