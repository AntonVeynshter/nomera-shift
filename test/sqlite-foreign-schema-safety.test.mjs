import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteClient } from '../src/sqlite-client.mjs';

const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');
for (const shape of ['table', 'standalone view']) {
  for (const [label, op, readOnly] of [
    ['read-only snapshot', 'snapshot', true], ['ordinary snapshot', 'snapshot', false], ['explicit init', 'init', false],
  ]) {
    test(`SQLite ${label} preserves an unrelated ${shape} and refuses to adopt the file`, t => {
      const dir = mkdtempSync(join(tmpdir(), 'shift-owned-schema-guard-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const dbPath = join(dir, 'unrelated-fixture.sqlite');
      const original = new DatabaseSync(dbPath);
      try {
        original.exec(shape === 'table'
          ? 'CREATE TABLE local_inventory (label TEXT)'
          : "CREATE VIEW local_report AS SELECT 'fixture' AS label");
      } finally { original.close(); }
      const before = hash(dbPath);
      const client = createSqliteClient({ dbPath, projectId: 'private-test', readOnly });
      let error;
      try { client.call(op); } catch (caught) { error = caught; } finally { client.close(); }
      assert.equal(hash(dbPath), before, 'unrelated original file changed');
      assert.equal(error?.code, 'UNRELATED_DIRECTORY');
    });
  }
}

// Only the sqlite_ prefix is reserved here. The sqliteX name remains valid.
for (const [label, op, readOnly] of [
  ['read-only snapshot', 'snapshot', true], ['ordinary snapshot', 'snapshot', false], ['explicit init', 'init', false],
]) {
  test(`SQLite ${label} treats sqliteXreport as a non-internal unrelated view`, t => {
    const dir = mkdtempSync(join(tmpdir(), 'shift-reserved-prefix-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dbPath = join(dir, 'unrelated-fixture.sqlite');
    const original = new DatabaseSync(dbPath);
    try {
      original.exec("CREATE VIEW sqliteXreport AS SELECT 'fixture' AS label");
    } finally { original.close(); }
    const before = hash(dbPath);
    const client = createSqliteClient({ dbPath, projectId: 'private-test', readOnly });
    let error;
    try { client.call(op); } catch (caught) { error = caught; } finally { client.close(); }
    assert.equal(hash(dbPath), before, 'unrelated original file changed');
    assert.equal(error?.code, 'UNRELATED_DIRECTORY');
  });
}
