import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteClient } from '../src/sqlite-client.mjs';

const states = [
  ['healthy', undefined, true],
  ['preserved opaque signed revision', '{"seq":0,"nativeRevision":"-19"}', true],
  ['missing ledger', null, false],
  ['incomplete JSON', '{"seq":', false],
  ['null ledger', 'null', false],
  ['missing fields', '{}', false],
  ['negative sequence', '{"seq":-1,"nativeRevision":"1"}', false],
  ['unsafe sequence', '{"seq":9007199254740992,"nativeRevision":"1"}', false],
  ['missing revision', '{"seq":0}', false],
];
const hash = file => createHash('sha256').update(readFileSync(file)).digest('hex');

for (const [label, raw, valid] of states) {
  for (const op of ['snapshot', 'export']) {
    test(`SQLite ${op} refuses unusable control metadata without resetting it: ${label}`, t => {
      const dir = mkdtempSync(join(tmpdir(), 'shift-ledger-integrity-'));
      t.after(() => rmSync(dir, { recursive: true, force: true }));
      const dbPath = join(dir, 'owned-fixture.sqlite');
      const options = { dbPath, projectId: 'ledger-integrity-fixture' };
      const initializer = createSqliteClient(options);
      try { initializer.call('init'); } finally { initializer.close(); }
      if (raw !== undefined) {
        const fixture = new DatabaseSync(dbPath);
        try {
          if (raw === null) fixture.prepare('DELETE FROM meta WHERE key=?').run('ledger');
          else fixture.prepare('UPDATE meta SET value=? WHERE key=?').run(raw, 'ledger');
        } finally { fixture.close(); }
      }
      const before = hash(dbPath);
      const reader = createSqliteClient({ ...options, readOnly: true });
      try {
        if (valid) assert.deepEqual(reader.call(op).ledger,
          { seq: 0, nativeRevision: raw === undefined ? '1' : '-19' });
        else assert.throws(() => reader.call(op),
          err => err.code === 'BACKEND_ERROR' && err.details?.component === 'ledger');
      } finally { reader.close(); }
      assert.equal(hash(dbPath), before);
    });
  }
}
