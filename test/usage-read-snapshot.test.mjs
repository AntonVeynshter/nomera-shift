import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { importUsage, readUsage } from '../src/usage-ledger.mjs';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const tables = ['sources', 'records', 'sightings', 'conflicts'];
const row = (id, input = 10) => ({ id, model: 'snapshot-fixture', created_at: 1796551200,
  usage: { input_tokens: input, output_tokens: 2, total_tokens: input + 2,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
    output_tokens_details: { reasoning_tokens: 0 } } });

function fixture(t, conflict = false) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-usage-snapshot-')));
  let closeWriter = () => {};
  t.after(() => { closeWriter(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); });
  fs.mkdirSync(path.join(root, 'data'));
  const input = path.join(root, 'data', 'usage.jsonl');
  fs.writeFileSync(input, JSON.stringify(row('first')) + '\n');
  const profile = { projectId: 'read-snapshot-fixture', root, privateRoot: path.join(root, '.nomera-shift'),
    usage: { schemaVersion: 1, allowedRoots: ['data'], sources: [
      { id: 'api', adapter: 'openai-api', path: 'data/usage.jsonl', format: 'jsonl', scopeId: 'fixture' },
    ] } };
  importUsage(profile, { sourceId: 'api' });
  const database = path.join(root, '.nomera-shift', 'usage', 'ledger.sqlite');
  const oldBytes = fs.readFileSync(database), oldView = readUsage(profile);
  fs.appendFileSync(input, [row('second', 20), ...(conflict ? [row('first', 999)] : [])]
    .map(item => JSON.stringify(item)).join('\n') + '\n');
  importUsage(profile, { sourceId: 'api' });
  const nextView = readUsage(profile);
  const inspector = new DatabaseSync(database, { readOnly: true });
  const nextRows = Object.fromEntries(tables.map(name => [name, inspector.prepare('SELECT * FROM ' + name).all()]));
  inspector.close();
  // Restore an exact earlier committed fixture after every handle has closed.
  // The concurrent writer below installs the later state produced by real importUsage.
  fs.writeFileSync(database, oldBytes);
  const writer = new DatabaseSync(database);
  writer.exec('PRAGMA busy_timeout=0');
  const inserts = new Map();
  for (const name of tables) {
    const columns = writer.prepare('PRAGMA table_info(' + name + ')').all().map(column => column.name);
    assert.ok(columns.every(name => /^[a-z_]+$/.test(name)));
    inserts.set(name, { columns, statement: writer.prepare('INSERT INTO ' + name + '(' + columns.join(',') +
      ') VALUES (' + columns.map(() => '?').join(',') + ')') });
  }
  let writerClosed = false;
  const close = () => { if (!writerClosed) { writer.close(); writerClosed = true; } };
  closeWriter = close;
  const commitNext = () => {
    let transaction = false;
    try {
      writer.exec('BEGIN IMMEDIATE'); transaction = true;
      for (const name of [...tables].reverse()) writer.exec('DELETE FROM ' + name);
      for (const name of tables) {
        const { columns, statement } = inserts.get(name);
        for (const item of nextRows[name]) statement.run(...columns.map(name => item[name]));
      }
      writer.exec('COMMIT'); transaction = false;
      return { committed: true, code: null, sqliteCode: null };
    } catch (error) {
      if (transaction) writer.exec('ROLLBACK');
      return { committed: false, code: error.code ?? null, sqliteCode: error.errcode ?? null };
    }
  };
  return { root, profile, database, writer, oldBytes, oldView, nextView, commitNext, close };
}

function interleaveAfter(fixture, sql, method, action) {
  const prepare = DatabaseSync.prototype.prepare;
  let injected = 0;
  DatabaseSync.prototype.prepare = function (query, ...args) {
    const statement = prepare.call(this, query, ...args);
    if (this === fixture.writer || query !== sql) return statement;
    return { [method](...values) {
      const result = statement[method](...values);
      if (injected++ === 0) action();
      return result;
    } };
  };
  try { return { view: readUsage(fixture.profile), injected: () => injected }; }
  finally { DatabaseSync.prototype.prepare = prepare; }
}

const observation = view => ({
  ids: view.records.map(record => record.id),
  totalRecords: view.totalRecords, conflicts: view.conflicts,
  checkpoints: view.sources.map(source => source.checkpoint),
  sourceCoverage: view.sources.map(source => source.coverage),
  coverage: view.coverage,
});

for (const seam of [
  { name: 'count and event rows', sql: 'SELECT COUNT(*) AS n FROM records', method: 'get', conflict: false },
  { name: 'events and source checkpoints', sql: 'SELECT json FROM records ORDER BY id', method: 'all', conflict: false },
  { name: 'source checkpoints and conflicts', sql: 'SELECT json FROM sources ORDER BY id', method: 'all', conflict: true },
]) test('one read snapshot binds ' + seam.name + ' against a second connection', t => {
  const f = fixture(t, seam.conflict);
  let attempted;
  const result = interleaveAfter(f, seam.sql, seam.method, () => { attempted = f.commitNext(); });
  assert.equal(result.injected(), 1);
  console.log('U1_INTERLEAVING ' + JSON.stringify({ seam: seam.name, attempted,
    expected: observation(f.oldView), observed: observation(result.view) }));
  assert.equal(attempted.committed, false, 'a writer cannot replace the committed snapshot during this read');
  assert.deepEqual(observation(result.view), observation(f.oldView), 'all report inputs belong to the same earlier snapshot');
  assert.equal(sha(fs.readFileSync(f.database)), sha(f.oldBytes));
  assert.equal(f.commitNext().committed, true, 'closing the read releases the writer without a leaked lock');
  assert.deepEqual(observation(readUsage(f.profile)), observation(f.nextView));
});

test('read snapshots remain read-only and create no journals, sidecars or files', t => {
  const f = fixture(t);
  f.close();
  const tree = () => {
    const rows = [];
    function visit(dir, relative = '') {
      for (const name of fs.readdirSync(dir).sort()) {
        const full = path.join(dir, name), ref = relative + '/' + name;
        const stat = fs.statSync(full, { bigint: true });
        if (stat.isDirectory()) { rows.push([ref, 'directory']); visit(full, ref); }
        else rows.push([ref, String(stat.size), String(stat.mtimeNs), sha(fs.readFileSync(full))]);
      }
    }
    visit(f.root); return rows;
  };
  const before = tree();
  for (let n = 0; n < 3; n++) assert.deepEqual(observation(readUsage(f.profile)), observation(f.oldView));
  assert.deepEqual(tree(), before);
});

test('a read failure closes its transaction and preserves the original error', t => {
  const f = fixture(t), failure = new Error('SYNTHETIC_READ_FAILURE');
  const prepare = DatabaseSync.prototype.prepare;
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    const statement = prepare.call(this, sql, ...args);
    if (this !== f.writer && sql === 'SELECT json FROM sources ORDER BY id')
      return { all() { throw failure; } };
    return statement;
  };
  try { assert.throws(() => readUsage(f.profile), error => error === failure); }
  finally { DatabaseSync.prototype.prepare = prepare; }
  assert.equal(f.commitNext().committed, true);
  assert.deepEqual(observation(readUsage(f.profile)), observation(f.nextView));
});
