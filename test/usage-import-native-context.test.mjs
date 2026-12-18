import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { importUsage, readUsage } from '../src/usage-ledger.mjs';
import { parseUsageText } from '../src/usage-adapters.mjs';
import { createUsageImport, usageImportFailureValue } from '../src/usage-import.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

const ACTOR = '166ec0a8-c083-4694-9a0a-1b114ac431de';
const sha = value => createHash('sha256').update(value).digest('hex');
const nativeKeys = ['ok', 'sourceId', 'status', 'inserted', 'updated', 'duplicates', 'conflicts',
  'parsedBytes', 'observedSourceBytes', 'coverage', 'checkpoint'];

function logicalRows(file) {
  if (!fs.existsSync(file)) return { records: [], sources: [], sightings: [], conflicts: [] };
  const db = new DatabaseSync(file, { readOnly: true, allowExtension: false });
  try {
    return {
      records: db.prepare('SELECT * FROM records ORDER BY id').all(),
      sources: db.prepare('SELECT * FROM sources ORDER BY id').all(),
      sightings: db.prepare('SELECT * FROM sightings ORDER BY event_id,source_id').all(),
      conflicts: db.prepare('SELECT * FROM conflicts ORDER BY event_id,fingerprint').all(),
    };
  } finally { db.close(); }
}

function fixture(t, unchanged = false) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-usage-import-context-')));
  fs.mkdirSync(path.join(root, 'data'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const profile = { projectId: 'usage-import-context', root, privateRoot: path.join(root, '.nomera-shift'),
    usage: { schemaVersion: 1, allowedRoots: ['data'], sources: [
      { id: 'sdk', adapter: 'openai-api', path: 'data/source.json', scopeId: 'fixture-account',
        context: { taskId: 'task-one', agentId: 'agent-one', role: 'developer' } },
    ] } };
  const source = path.join(root, 'data', 'source.json');
  const bytes = Buffer.from(JSON.stringify({
    id: 'resp-one', model: 'test-model', created_at: 1796551200,
    usage: { input_tokens: '9007199254740993', output_tokens: '20' },
  }));
  fs.writeFileSync(source, bytes);
  const f = { root, profile, source, bytes, unchanged, elapsed: 0, parses: 0,
    database: path.join(profile.privateRoot, 'usage', 'ledger.sqlite') };
  if (unchanged) {
    f.seed = importUsage(profile, { sourceId: 'sdk' });
    assert.equal(f.seed.inserted, 1);
  }
  f.before = logicalRows(f.database);
  f.context = createExecutionContext({ deadlineMs: 1000 }, { now: () => f.elapsed });
  f.parse = (...args) => { f.parses++; return parseUsageText(...args); };
  return f;
}

function invoke(f, { common = false, outputFits } = {}) {
  if (common) return createUsageImport(f.profile, { sourceId: 'sdk' }, {
    actorId: ACTOR.toUpperCase(), operationContext: f.context, outputFits,
  });
  return importUsage(f.profile, { sourceId: 'sdk' }, {
    parse: f.parse, operationContext: f.context, outputFits,
  });
}

// Every source read, SQL statement and close delegates to its real operation.
// Clock expiration follows an actual completed operation. COMMIT/close error
// injections occur after the real operation, making lost acknowledgement
// distinguishable from a refusal before that effect.
function observe(f, { expireAt, closeError, commitError } = {}) {
  const names = ['openSync', 'readSync', 'closeSync', 'readFileSync', 'writeFileSync',
    'writeSync', 'mkdirSync', 'lstatSync', 'statSync', 'fstatSync', 'existsSync', 'fsyncSync', 'chmodSync'];
  const originalFs = Object.fromEntries(names.map(name => [name, fs[name]]));
  const originalDb = { exec: DatabaseSync.prototype.exec, prepare: DatabaseSync.prototype.prepare,
    close: DatabaseSync.prototype.close };
  const descriptors = new Map(), openFds = new Set(), openDbs = new Set();
  const trace = { sourceOpens: 0, sourceReads: 0, sourceCloses: 0,
    begins: 0, recordWrites: 0, sourceUpdates: 0, commits: 0,
    rollbackAttempts: 0, rollbacks: 0, closes: 0, late: [] };
  const owned = value => typeof value === 'string' && (value === f.root || value.startsWith(f.root + path.sep));
  const late = (name, value) => { if (f.elapsed === 1000) trace.late.push([name, value]); };
  for (const name of names) fs[name] = function (...args) {
    const filename = typeof args[0] === 'number' ? descriptors.get(args[0]) : args[0];
    if (owned(filename) && name !== 'closeSync') late(name, filename);
    const result = Reflect.apply(originalFs[name], fs, args);
    if (name === 'openSync' && owned(args[0])) {
      descriptors.set(result, args[0]); openFds.add(result);
      if (args[0] === f.source) {
        trace.sourceOpens++;
        if (expireAt === 'source-open') f.elapsed = 1000;
      }
    }
    if (name === 'readSync' && filename === f.source) trace.sourceReads += result;
    if (name === 'closeSync') {
      descriptors.delete(args[0]); openFds.delete(args[0]);
      if (filename === f.source) trace.sourceCloses++;
    }
    return result;
  };
  DatabaseSync.prototype.exec = function (sql, ...args) {
    openDbs.add(this);
    if (sql === 'ROLLBACK') trace.rollbackAttempts++;
    else late('sqlite.exec', sql);
    const result = Reflect.apply(originalDb.exec, this, [sql, ...args]);
    if (sql === 'BEGIN IMMEDIATE') {
      trace.begins++;
      if (expireAt === 'begin') f.elapsed = 1000;
    } else if (sql === 'COMMIT') {
      trace.commits++;
      if (expireAt === 'commit') f.elapsed = 1000;
      if (commitError) throw commitError;
    } else if (sql === 'ROLLBACK') trace.rollbacks++;
    return result;
  };
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    openDbs.add(this); late('sqlite.prepare', sql);
    const statement = Reflect.apply(originalDb.prepare, this, [sql, ...args]);
    return new Proxy(statement, {
      get(target, property) {
        const member = Reflect.get(target, property, target);
        if (['get', 'all', 'run'].includes(property)) return (...parameters) => {
          late('sqlite.' + property, sql);
          const value = Reflect.apply(member, target, parameters);
          if (property === 'run' && sql.startsWith('INSERT INTO records(')) {
            trace.recordWrites++;
            if (expireAt === 'record-write') f.elapsed = 1000;
          }
          if (property === 'run' && sql === 'UPDATE sources SET json=? WHERE id=?') trace.sourceUpdates++;
          return value;
        };
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
  };
  DatabaseSync.prototype.close = function (...args) {
    const tracked = openDbs.has(this);
    const result = Reflect.apply(originalDb.close, this, args);
    openDbs.delete(this);
    if (tracked) {
      trace.closes++;
      if (closeError) throw closeError;
    }
    return result;
  };
  trace.restore = () => {
    for (const name of names) fs[name] = originalFs[name];
    DatabaseSync.prototype.exec = originalDb.exec;
    DatabaseSync.prototype.prepare = originalDb.prepare;
    DatabaseSync.prototype.close = originalDb.close;
    // Cleanup happens after restoration and cannot disguise a missing native close.
    for (const fd of openFds) try { originalFs.closeSync(fd); } catch { /* Preserve test result. */ }
    for (const db of openDbs) try { Reflect.apply(originalDb.close, db, []); } catch { /* Preserve test result. */ }
  };
  return trace;
}

function committedResult(f, result, { common = false } = {}) {
  assert.deepEqual(Object.keys(result).sort(), [...nativeKeys, ...(common ? ['collectedBy'] : [])].sort());
  assert.equal(result.ok, true); assert.equal(result.sourceId, 'sdk');
  assert.equal(result.inserted, f.unchanged ? 0 : 1);
  for (const key of ['updated', 'duplicates', 'conflicts']) assert.equal(result[key], 0);
  assert.equal(result.parsedBytes, f.unchanged ? 0 : f.bytes.length);
  assert.equal(result.observedSourceBytes, f.bytes.length);
  assert.deepEqual(result.checkpoint, { offset: f.bytes.length, sha256: sha(f.bytes) });
  if (common) assert.equal(result.collectedBy, ACTOR);
  const rows = logicalRows(f.database);
  assert.equal(rows.records.length, 1); assert.equal(rows.sources.length, 1);
  const source = JSON.parse(rows.sources[0].json);
  assert.equal(result.status, f.unchanged ? 'unchanged' : source.coverage.complete ? 'imported' : 'partial');
  assert.deepEqual(result.coverage, source.coverage);
  assert.equal(source.offset, result.checkpoint.offset);
  assert.equal(source.snapshotSha256, result.checkpoint.sha256);
  const record = JSON.parse(rows.records[0].json);
  assert.equal(record.metrics.inputTokens.value, '9007199254740993');
  assert.equal(record.agentId, 'agent-one', 'Collection identity does not overwrite source attribution.');
  if (f.unchanged) {
    assert.deepEqual(rows.records, f.before.records);
    const before = JSON.parse(f.before.sources[0].json);
    assert.deepEqual({ ...source, checkedAt: before.checkedAt }, before);
    assert.equal(typeof source.checkedAt, 'string');
  }
  assert.deepEqual(fs.readFileSync(f.source), f.bytes);
}

test('usage import stops after acquiring the actual source fd and closes it once', t => {
  const f = fixture(t), trace = observe(f, { expireAt: 'source-open' });
  let failure;
  try { invoke(f); } catch (error) { failure = error; } finally { trace.restore(); }
  assert.equal(failure?.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(trace.sourceOpens, 1); assert.equal(trace.sourceCloses, 1);
  assert.equal(trace.sourceReads, 0); assert.equal(f.parses, 0);
  assert.equal(trace.begins, 0); assert.equal(trace.closes, 0); assert.deepEqual(trace.late, []);
  assert.equal(fs.existsSync(f.profile.privateRoot), false);
  assert.deepEqual(fs.readFileSync(f.source), f.bytes);
});

test('usage import rolls back actual BEGIN and record-write expiry and keeps the primary error over close failure', t => {
  for (const stage of ['begin', 'record-write']) {
    const f = fixture(t);
    const closeError = stage === 'record-write'
      ? Object.assign(new Error('Injected after the real SQLite close.'), { code: 'EIO' }) : undefined;
    const trace = observe(f, { expireAt: stage, closeError });
    let failure;
    try { invoke(f); } catch (error) { failure = error; } finally { trace.restore(); }
    assert.equal(failure?.code, 'RUN_DEADLINE_EXCEEDED');
    assert.notStrictEqual(failure, closeError);
    assert.equal(usageImportFailureValue(failure), null);
    assert.equal(trace.begins, 1); assert.equal(trace.commits, 0);
    assert.equal(trace.rollbackAttempts, 1); assert.equal(trace.rollbacks, 1); assert.equal(trace.closes, 1);
    assert.equal(trace.recordWrites, stage === 'record-write' ? 1 : 0);
    assert.equal(f.parses, stage === 'record-write' ? 1 : 0);
    assert.deepEqual(trace.late, [], 'Only rollback and required closes may follow expiry.');
    assert.deepEqual(logicalRows(f.database), f.before, 'No event, sighting, conflict or checkpoint was committed.');
    assert.deepEqual(fs.readFileSync(f.source), f.bytes);
  }
});

test('usage import refuses native or reserved close-error output before COMMIT for new and unchanged sources', t => {
  for (const unchanged of [false, true]) for (const common of [false, true]) {
    const f = fixture(t, unchanged), admitted = [];
    const trace = observe(f);
    let failure;
    try {
      invoke(f, { common, outputFits(value) {
        admitted.push(structuredClone(value));
        // The common service must reserve its complete close-error envelope,
        // even when the complete success alone fits.
        return common ? value.ok === true : false;
      } });
    } catch (error) { failure = error; }
    finally { trace.restore(); }
    assert.equal(failure?.code, 'USAGE_OUTPUT_TOO_LARGE');
    assert.equal(trace.begins, 1); assert.equal(trace.commits, 0);
    assert.equal(trace.rollbacks, 1); assert.equal(trace.closes, 1);
    assert.equal(trace.sourceUpdates, unchanged ? 1 : 0);
    assert.deepEqual(logicalRows(f.database), f.before, 'Rollback includes unchanged-path checkedAt and the source checkpoint.');
    assert.equal(admitted.length, common ? 2 : 1);
    assert.deepEqual(Object.keys(admitted[0]).sort(), [...nativeKeys, ...(common ? ['collectedBy'] : [])].sort());
    assert.deepEqual(admitted[0].checkpoint, { offset: f.bytes.length, sha256: sha(f.bytes) });
    assert.equal(admitted[0].inserted, unchanged ? 0 : 1);
    if (common) {
      assert.equal(admitted[0].collectedBy, ACTOR);
      assert.equal(admitted[1].error.code, 'USAGE_IMPORT_CLOSE_FAILED');
      assert.deepEqual(admitted[1].error.details.result, admitted[0]);
      assert.equal(admitted[1].error.details.committed, true);
      assert.equal(admitted[1].error.details.closed, false);
      assert.equal(admitted[1].error.details.retryOperation, false);
    }
  }
});

test('usage import returns the complete known result when actual COMMIT exhausts the original context', t => {
  for (const unchanged of [false, true]) {
    const f = fixture(t, unchanged), trace = observe(f, { expireAt: 'commit' });
    let result, admitted, admissions = 0;
    try { result = invoke(f, { outputFits(value) { admissions++; admitted = structuredClone(value); return true; } }); }
    finally { trace.restore(); }
    assert.equal(f.context.remainingMs(), 0);
    assert.equal(trace.commits, 1); assert.equal(trace.rollbackAttempts, 0); assert.equal(trace.closes, 1);
    assert.equal(trace.sourceUpdates, unchanged ? 1 : 0);
    assert.equal(f.parses, unchanged ? 0 : 1);
    assert.equal(admissions, 1); assert.deepEqual(result, admitted);
    assert.deepEqual(trace.late, [], 'Acknowledged COMMIT leaves only cleanup, not a second query or write.');
    committedResult(f, result);
  }
});

test('usage import retains a known COMMIT when actual close reports EIO, including common caller attribution', t => {
  for (const unchanged of [false, true]) {
    const f = fixture(t, unchanged), common = unchanged;
    const closeError = Object.assign(new Error('Injected EIO after the real SQLite close.'), { code: 'EIO' });
    const trace = observe(f, { closeError });
    let failure;
    try { invoke(f, { common }); } catch (error) { failure = error; } finally { trace.restore(); }
    assert.equal(failure?.code, 'USAGE_IMPORT_CLOSE_FAILED');
    assert.deepEqual(Object.keys(failure.details).sort(), ['causeCode', 'closed', 'committed', 'result', 'retryOperation']);
    assert.equal(failure.details.committed, true); assert.equal(failure.details.closed, false);
    assert.equal(failure.details.causeCode, 'EIO'); assert.equal(failure.details.retryOperation, false);
    assert.equal(trace.commits, 1); assert.equal(trace.rollbackAttempts, 0); assert.equal(trace.closes, 1);
    committedResult(f, failure.details.result, { common });
    if (common) {
      const formatted = usageImportFailureValue(failure);
      assert.ok(formatted); assert.equal(formatted.ok, false);
      assert.equal(formatted.error.code, 'USAGE_IMPORT_CLOSE_FAILED');
      assert.deepEqual(formatted.error.details, failure.details);
    }
  }
});

test('usage import does not manufacture confirmation or retry when actual COMMIT reports an error', t => {
  const f = fixture(t);
  const lostAck = Object.assign(new Error('Injected acknowledgement loss after real COMMIT.'), { code: 'EIO' });
  const trace = observe(f, { commitError: lostAck });
  let failure;
  try { invoke(f); } catch (error) { failure = error; } finally { trace.restore(); }
  assert.strictEqual(failure, lostAck, 'The caller retains the original unconfirmed COMMIT error.');
  assert.equal(usageImportFailureValue(failure), null);
  assert.notEqual(failure.details?.committed, true);
  assert.equal(trace.begins, 1); assert.equal(trace.commits, 1); assert.equal(trace.closes, 1);
  assert.equal(trace.rollbackAttempts, 1);
  assert.equal(trace.rollbacks, 0, 'The actual earlier COMMIT leaves no active transaction to roll back.');
  const observed = readUsage(f.profile);
  assert.equal(observed.records.length, 1, 'This injected error follows a physically committed transaction.');
  assert.equal(observed.records[0].metrics.inputTokens.value, '9007199254740993');
  assert.deepEqual(observed.sources[0].checkpoint, { offset: f.bytes.length, sha256: sha(f.bytes) });
});
