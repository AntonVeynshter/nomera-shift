import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteClient } from '../../src/sqlite-client.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const emptySha = sha(Buffer.alloc(0));

export function snapshotSqliteTree(root) {
  const rows = [];
  function walk(directory, relative = '') {
    for (const name of fs.readdirSync(directory).sort()) {
      const file = path.join(directory, name), entry = relative ? relative + '/' + name : name;
      const stat = fs.lstatSync(file);
      assert.equal(stat.isSymbolicLink(), false);
      if (stat.isDirectory()) {
        rows.push({ path: entry, type: 'directory' });
        walk(file, entry);
      } else {
        assert.equal(stat.isFile(), true);
        const bytes = fs.readFileSync(file);
        rows.push({ path: entry, type: 'file', bytes: bytes.length, sha256: sha(bytes) });
      }
    }
  }
  walk(root);
  return rows;
}

// These small fixtures need one 32 KiB WAL-index region. Read-only SQLite may
// create it or change reader marks. It may also create an empty WAL beside an
// existing authority. Existing WAL bytes, the database and every other path
// remain exact; no suffix-wide exclusion or immutable/WAL-bypassing open is used.
export function assertSqliteReadOnlyTree(before, after, { root, dbPath }) {
  const database = path.relative(root, dbPath).split(path.sep).join('/');
  const old = new Map(before.map(row => [row.path, row]));
  const current = new Map(after.map(row => [row.path, row]));
  const shm = database + '-shm', wal = database + '-wal';
  const cache = row => {
    assert.equal(old.get(database)?.type, 'file', 'Cache creation requires an existing authority.');
    assert.equal(row?.type, 'file', 'The authority WAL index must remain a regular file.');
    assert.equal(row.bytes, 32768, 'Only one 32 KiB WAL-index region is expected in this fixture.');
  };
  for (const [name, row] of old) {
    if (name === shm) {
      cache(row);
      cache(current.get(name));
    } else assert.deepEqual(current.get(name), row, 'Read-only call changed or removed ' + name);
  }
  for (const [name, row] of current) {
    if (old.has(name)) continue;
    if (name === shm) cache(row);
    else if (name === wal) {
      assert.equal(old.get(database)?.type, 'file', 'An empty WAL requires an existing authority.');
      assert.deepEqual(row, { path: wal, type: 'file', bytes: 0, sha256: emptySha },
        'A read-only call may create only an empty, previously absent WAL.');
    } else assert.fail('Read-only call created ' + name);
  }
}

// This observes every logical task/resource/event/receipt and metadata field.
// Capture through an already-open fixture client before closing it when testing
// a genuinely cold reader; this fresh reader itself may create SQLite caches.
export function snapshotSqliteAuthority(dbPath, projectId) {
  if (!fs.existsSync(dbPath)) return null;
  const client = createSqliteClient({ dbPath, projectId, readOnly: true });
  try { return client.call('export'); }
  finally { client.close(); }
}

// Observe only the awaited call. Fixture setup and deliberate owner writes
// occur outside this guard. Session pragmas do not change persisted task data.
// Detail publishers may opt in one exact project metadata file; authority and
// every other database retain the same SQL guard and post-call assertion.
export async function withSqliteReadOnlySQL(operation, { detailMetadataPath } = {}) {
  const prepare = DatabaseSync.prototype.prepare, exec = DatabaseSync.prototype.exec;
  const location = DatabaseSync.prototype.location;
  if (detailMetadataPath !== undefined) {
    assert.equal(typeof detailMetadataPath, 'string');
    assert.equal(path.isAbsolute(detailMetadataPath), true, 'Detail metadata opt-in requires an absolute path.');
    assert.equal(path.basename(detailMetadataPath), 'details-retention.sqlite');
    assert.equal(path.basename(path.dirname(detailMetadataPath)), '.nomera-shift');
    assert.equal(typeof location, 'function', 'The supported Node runtime must expose DatabaseSync.location.');
  }
  const metadataPath = detailMetadataPath === undefined ? undefined : path.normalize(detailMetadataPath);
  const unexpected = [];
  const check = (database, sql, allowed) => {
    if (metadataPath !== undefined) {
      const file = Reflect.apply(location, database, ['main']);
      if (typeof file === 'string' && path.normalize(file) === metadataPath) return;
    }
    if (!allowed) unexpected.push(String(sql));
    assert.equal(allowed, true, 'Read-only MCP attempted mutation SQL.');
  };
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    // M01 reads the persisted mode on open. The assignment form remains a write.
    check(this, sql, sql === 'PRAGMA auto_vacuum' || (typeof sql === 'string' && /^\s*SELECT\b[^;]*;?\s*$/iu.test(sql)));
    return Reflect.apply(prepare, this, [sql, ...args]);
  };
  DatabaseSync.prototype.exec = function (sql, ...args) {
    const text = typeof sql === 'string' ? sql.trim() : '';
    check(this, sql, /^(?:BEGIN|COMMIT|ROLLBACK);?$/iu.test(text) ||
      /^PRAGMA\s+busy_timeout\s*=\s*\d+;?$/iu.test(text) ||
      /^PRAGMA\s+foreign_keys\s*=\s*ON;?$/iu.test(text));
    return Reflect.apply(exec, this, [sql, ...args]);
  };
  try {
    const result = await operation();
    assert.deepEqual(unexpected, [], 'Mutation SQL was attempted even if the caller handled its refusal.');
    return result;
  } finally {
    DatabaseSync.prototype.prepare = prepare;
    DatabaseSync.prototype.exec = exec;
  }
}
