import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importStore, importStoreFile } from '../src/sqlite-import.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import {
  assertMigratedLegacyFixture, LIVE_IMPORT_TIME, ALL_EXPIRED_TIME,
} from './support/sqlite-legacy-growth-assertions.mjs';

const filename = fileURLToPath(new URL('./fixtures/beads-export-v1.json', import.meta.url));
const fixtureBytes = readFileSync(filename);
const data = JSON.parse(fixtureBytes.toString('utf8'));
const projectId = data.projectId;

function destination(t) {
  const root = mkdtempSync(join(tmpdir(), 'shift-import-close-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return join(root, 'coordination.sqlite');
}

function failClose(t, action) {
  const originalClose = DatabaseSync.prototype.close;
  const cleanupError = Object.assign(new Error('The imported database closed with an error.'), {
    code: 'EIO', details: { phase: 'close' },
  });
  const close = t.mock.method(DatabaseSync.prototype, 'close', function () {
    originalClose.call(this);
    throw cleanupError;
  });
  let caught;
  try { action(); }
  catch (error) { caught = error; }
  finally { close.mock.restore(); }
  assert.ok(caught, 'The close failure must remain visible.');
  assert.equal(close.mock.callCount(), 1);
  return { caught, cleanupError };
}

function assertImportedHistory(dbPath, original, nowUtc) {
  const client = createSqliteClient({ dbPath, projectId, readOnly: true });
  try {
    assertMigratedLegacyFixture(client.call('export'), original, nowUtc);
    assert.deepEqual(data, original, 'Import must not rewrite the caller document.');
    assert.deepEqual(readFileSync(filename), fixtureBytes, 'Import must retain the original source bytes.');
  } finally { client.close(); }
}

for (const source of ['document', 'file']) {
  for (const alreadyImported of [false, true]) {
    test(`SQLite ${source} import keeps its confirmed result after close failure (existing=${alreadyImported})`, t => {
      t.mock.timers.enable({ apis: ['Date'], now: Date.parse(LIVE_IMPORT_TIME) });
      const original = structuredClone(data);
      const dbPath = destination(t);
      if (alreadyImported) {
        assert.deepEqual(importStore({ dbPath, projectId, data }), { projectId, imported: true });
      }
      const { caught, cleanupError } = failClose(t, () => source === 'document'
        ? importStore({ dbPath, projectId, data })
        : importStoreFile({ dbPath, projectId, filename }));
      assert.equal(caught, cleanupError, 'Keep the actual close error and its code.');
      assert.equal(caught.code, 'EIO');
      assert.deepEqual(caught.result, { projectId, imported: !alreadyImported });
      assert.deepEqual(caught.details, {
        phase: 'close', operation: 'import', effect: 'committed', committed: true,
        projectId, imported: !alreadyImported,
      });
      assertImportedHistory(dbPath, original, LIVE_IMPORT_TIME);
      assert.deepEqual(importStore({ dbPath, projectId, data }), { projectId, imported: false });
      assertImportedHistory(dbPath, original, LIVE_IMPORT_TIME);
    });
  }
}

test('SQLite import keeps the primary refusal when its own client also fails to close', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(ALL_EXPIRED_TIME) });
  const original = structuredClone(data);
  const dbPath = destination(t);
  importStore({ dbPath, projectId, data });
  const changed = structuredClone(data);
  changed.tasks[0].task.nextAction = 'Different content for the retained import.';
  const changedBefore = structuredClone(changed);
  const { caught, cleanupError } = failClose(t, () => importStore({
    dbPath, projectId, data: changed,
  }));
  assert.notEqual(caught, cleanupError);
  assert.equal(caught.code, 'IMPORT_CONFLICT');
  assert.equal(caught.cleanupError, cleanupError);
  assert.equal(Object.hasOwn(caught, 'result'), false, 'A refused import has no successful result.');
  assertImportedHistory(dbPath, original, ALL_EXPIRED_TIME);
  assert.deepEqual(changed, changedBefore, 'A refused import must also preserve its input.');
});
