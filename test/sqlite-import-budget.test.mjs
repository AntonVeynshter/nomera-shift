import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createExecutionContext } from '../src/execution-context.mjs';
import { importStore, importStoreFile } from '../src/sqlite-import.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { assertMigratedLegacyFixture, FIRST_EXPIRY_TIME } from './support/sqlite-legacy-growth-assertions.mjs';

const filename = fileURLToPath(new URL('./fixtures/beads-export-v1.json', import.meta.url));
const fixtureBytes = readFileSync(filename);
const data = JSON.parse(fixtureBytes.toString('utf8'));

for (const source of ['document', 'file']) {
  test(`SQLite ${source} import refuses an expired original budget before creating its destination`, t => {
    const root = mkdtempSync(join(tmpdir(), 'shift-import-expired-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const parent = join(root, 'absent-parent');
    const dbPath = join(parent, 'coordination.sqlite');
    let clock = 0;
    let clockReads = 0;
    const operationContext = createExecutionContext({ deadlineMs: 100 }, {
      now() { clockReads++; return clock; },
    });
    clock = 100;
    clockReads = 0;
    const options = { dbPath, projectId: data.projectId, operationContext };

    assert.throws(() => source === 'document'
      ? importStore({ ...options, data })
      : importStoreFile({ ...options, filename }),
    error => error?.code === 'RUN_DEADLINE_EXCEEDED');
    assert.ok(clockReads > 0, 'The original context must actually be observed.');
    assert.equal(existsSync(dbPath), false);
    assert.equal(existsSync(parent), false);
    assert.deepEqual(readdirSync(root), [], 'No destination, database or sidecar may be created.');
  });
}

test('SQLite file import accepts one duration and preserves the actual imported history', t => {
  // The first receipt is exactly 24 hours old; the remaining five are still live.
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(FIRST_EXPIRY_TIME) });
  const original = structuredClone(data);
  const root = mkdtempSync(join(tmpdir(), 'shift-import-duration-'));
  const dbPath = join(root, 'coordination.sqlite');
  let reader;
  t.after(() => {
    reader?.close();
    rmSync(root, { recursive: true, force: true });
  });

  assert.deepEqual(importStoreFile({
    filename, dbPath, projectId: data.projectId, deadlineMs: 5000,
  }), { projectId: data.projectId, imported: true });
  reader = createSqliteClient({ dbPath, projectId: data.projectId, readOnly: true });
  const imported = reader.call('export');
  assertMigratedLegacyFixture(imported, original, FIRST_EXPIRY_TIME);
  assert.deepEqual(data, original, 'The original portable document remains unchanged.');
  assert.deepEqual(readFileSync(filename), fixtureBytes, 'The source file is never rewritten.');
});
