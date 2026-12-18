import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { importStore } from '../src/sqlite-import.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import {
  assertMigratedLegacyFixture, LIVE_IMPORT_TIME, ALL_EXPIRED_TIME,
} from './support/sqlite-legacy-growth-assertions.mjs';

const filename = new URL('./fixtures/beads-export-v1.json', import.meta.url);
const fixtureBytes = readFileSync(filename);
const fixture = JSON.parse(fixtureBytes.toString('utf8'));

for (const [age, nowUtc] of [['live', LIVE_IMPORT_TIME], ['expired', ALL_EXPIRED_TIME]]) {
  test(`portable v1 history survives real SQLite import/export and public v3 reimport (${age} receipts)`, t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.parse(nowUtc) });
    const directory = mkdtempSync(join(tmpdir(), 'shift-export-roundtrip-'));
    const dbPath = join(directory, 'coordination.sqlite');
    const copyPath = join(directory, 'copy.sqlite');
    let sqlite, copy;
    t.after(() => {
      copy?.close();
      sqlite?.close();
      rmSync(directory, { recursive: true, force: true });
    });
    // The historical document is input data, not a dependency on its retired producer.
    const exported = structuredClone(fixture);
    const original = structuredClone(exported);

    assert.deepEqual(importStore({ dbPath, projectId: fixture.projectId, data: exported, deadlineMs: 5000 }),
      { projectId: fixture.projectId, imported: true });
    sqlite = createSqliteClient({ dbPath, projectId: fixture.projectId, readOnly: true });
    const stored = sqlite.call('export');
    assertMigratedLegacyFixture(stored, original, nowUtc);
    assert.deepEqual(exported, original, 'Legacy migration leaves its input document intact.');

    // Keep this ownerless portable-v3 input explicit as current SQLite export is v5.
    const v3 = { ...structuredClone(stored), format: 'shift.sqlite-export.v3' };
    const v3Before = structuredClone(v3);
    assert.deepEqual(importStore({ dbPath: copyPath, projectId: fixture.projectId, data: v3, deadlineMs: 5000 }),
      { projectId: fixture.projectId, imported: true });
    copy = createSqliteClient({ dbPath: copyPath, projectId: fixture.projectId, readOnly: true });
    const copied = copy.call('export');
    assertMigratedLegacyFixture(copied, original, nowUtc);
    assert.deepEqual(copied, stored, 'v3 preserves the migrated counter, history and permanent evidence exactly.');
    assert.deepEqual(importStore({ dbPath: copyPath, projectId: fixture.projectId, data: v3, deadlineMs: 5000 }),
      { projectId: fixture.projectId, imported: false });
    assert.deepEqual(copy.call('export'), copied, 'Idempotent v3 reimport does not change persisted data.');
    assert.deepEqual(v3, v3Before, 'Public v3 import leaves its input document intact.');
    assert.deepEqual(fixture, original);
    assert.deepEqual(readFileSync(filename), fixtureBytes, 'The historical source remains byte-identical.');
  });
}
