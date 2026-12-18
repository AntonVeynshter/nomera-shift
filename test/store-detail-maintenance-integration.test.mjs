import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore, readTaskInventory } from '../src/store.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

const PROJECT = 'public-store-detail-hook';
const AT = '2026-12-12T00:00:00.000Z';
const EMPTY = () => ({ removed: 0, remainingBytes: 0, hasMore: false });
const errorSummary = error => ({ code: error?.code ?? null, message: error?.message ?? String(error) });

function fixture(t, initialize = true) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-public-store-hook-'));
  const filename = path.join(directory, 'authority.sqlite');
  const stores = [];
  t.after(() => {
    const failures = [];
    for (const store of stores.reverse()) {
      try { store.close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) {
      t.diagnostic('Retained own fixture after close failure: ' + directory);
      throw new AggregateError(failures, 'Public Store fixture handles did not all close.');
    }
    fs.rmSync(directory, { recursive: true, force: true });
    assert.equal(fs.existsSync(directory), false);
    t.diagnostic(JSON.stringify({ fixtureCleaned: directory }));
  });
  const f = {
    directory, filename,
    open(options = {}) {
      const store = openStore({ dbPath: filename, projectId: PROJECT,
        now: () => Date.parse(AT), ...options });
      stores.push(store);
      return store;
    },
  };
  if (initialize) f.open({ initialize: true }).close();
  return f;
}

function inspect(filename) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const rows = db.prepare('SELECT key,value FROM meta ORDER BY key').all();
    const raw = rows.find(row => row.key === 'receiptMaintenance')?.value;
    return {
      rows, maintenance: raw === undefined ? null : JSON.parse(raw),
      counts: Object.fromEntries(['tasks', 'resources', 'events', 'receipts']
        .map(table => [table, db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n])),
    };
  } finally { db.close(); }
}

test('public Store forwards the original context to a constructor-time detail callback outside the native writer', t => {
  const f = fixture(t);
  assert.equal(inspect(f.filename).maintenance, null);
  const operationContext = createExecutionContext({ deadlineMs: 30000 });
  const seen = [];
  let constructorReturned = false;
  const cleanupDetails = options => {
    // This callback deliberately never references the not-yet-returned Store.
    // Record facts here; assert them outside the optional known-result guard.
    const observed = {
      operationContext: options.operationContext, batchSize: options.batchSize,
      beforeConstructorReturn: !constructorReturned, writerAcquired: false,
      transactionBefore: null, transactionDuring: null, claim: null,
      journalMode: null, synchronous: null, failure: null, cleanupFailures: [],
    };
    seen.push(observed);
    let probe;
    try {
      probe = new DatabaseSync(f.filename, { timeout: 0 });
      observed.journalMode = probe.prepare('PRAGMA journal_mode').get().journal_mode;
      observed.synchronous = probe.prepare('PRAGMA synchronous').get().synchronous;
      observed.transactionBefore = probe.isTransaction;
      probe.exec('BEGIN IMMEDIATE');
      observed.writerAcquired = true;
      observed.transactionDuring = probe.isTransaction;
      const row = probe.prepare("SELECT value FROM meta WHERE key='receiptMaintenance'").get();
      observed.claim = row ? JSON.parse(row.value) : null;
    } catch (error) {
      observed.failure = errorSummary(error);
    } finally {
      try { if (probe?.isTransaction) probe.exec('ROLLBACK'); }
      catch (error) { observed.cleanupFailures.push(errorSummary(error)); }
      try { probe?.close(); }
      catch (error) { observed.cleanupFailures.push(errorSummary(error)); }
    }
    return EMPTY();
  };

  const store = f.open({ operationContext, cleanupDetails });
  constructorReturned = true;
  assert.equal(seen.length, 1, 'Existing writable open must exercise the forwarded callback.');
  const observed = seen[0];
  assert.equal(observed.operationContext, operationContext);
  assert.equal(observed.batchSize, 128);
  assert.equal(observed.beforeConstructorReturn, true);
  assert.equal(observed.failure, null, JSON.stringify(observed.failure));
  assert.deepEqual(observed.cleanupFailures, []);
  assert.equal(observed.journalMode, 'wal');
  assert.equal(observed.synchronous, 2);
  assert.equal(observed.transactionBefore, false);
  assert.equal(observed.writerAcquired, true);
  assert.equal(observed.transactionDuring, true);
  assert.equal(typeof observed.claim?.ownerId, 'string');
  assert.ok(observed.claim.ownerId.length > 0);
  assert.equal(observed.claim.detailsState, 'pending');

  const settled = inspect(f.filename);
  assert.equal(settled.maintenance.ownerId, null);
  assert.equal(settled.maintenance.pending, false);
  assert.equal(settled.maintenance.detailsState, 'complete');
  assert.deepEqual(store.events(), { items: [], nextSeq: 0, hasMore: false });
  assert.equal(seen.length, 1, 'Ordinary activity must not repeat the constructor-completed pass.');
  store.close();
});

test('read-only public Store and public inventory reads do not invoke the forwarded callback or claim maintenance', t => {
  const f = fixture(t);
  const before = inspect(f.filename);
  assert.equal(before.maintenance, null);
  let calls = 0;
  const options = {
    cleanupDetails() { calls++; return EMPTY(); },
    now: () => Date.parse(AT) + 30 * 60 * 1000,
  };
  const store = f.open({ ...options, readOnly: true });
  assert.deepEqual(store.events(), { items: [], nextSeq: 0, hasMore: false });
  store.close();

  // This public snapshot reader forces its native connection read-only itself.
  const inventory = readTaskInventory({
    dbPath: f.filename, projectId: PROJECT, ...options,
  }, { limit: 10 });
  assert.notEqual(inventory, null);
  assert.equal(typeof inventory, 'object');
  assert.equal(calls, 0);
  assert.deepEqual(inspect(f.filename), before);
});

test('public source-only and invalid-hook admission refuse before accessing storage or creating a database parent', t => {
  const f = fixture(t, false);
  const accessed = [];
  const sourceOnly = { kind: 'source-only' };
  for (const key of ['dbPath', 'projectId', 'cleanupDetails', 'initialize']) {
    Object.defineProperty(sourceOnly, key, {
      get() { accessed.push(key); throw new Error('Source-only task option was accessed: ' + key); },
    });
  }
  assert.throws(() => openStore(sourceOnly), { code: 'SOURCE_ONLY_OPERATION_REFUSED' });
  assert.deepEqual(accessed, []);
  assert.equal(fs.existsSync(f.filename), false);
  assert.deepEqual(fs.readdirSync(f.directory), []);

  for (const [index, cleanupDetails] of [null, true, {}, 'invalid'].entries()) {
    const parent = path.join(f.directory, 'refused-' + index);
    const filename = path.join(parent, 'absent.sqlite');
    assert.equal(fs.existsSync(parent), false);
    assert.throws(() => openStore({
      dbPath: filename, projectId: PROJECT, initialize: true, cleanupDetails,
      now: () => Date.parse(AT),
    }), error => error.code === 'INVALID_INPUT' && /cleanupDetails/.test(error.message));
    assert.equal(fs.existsSync(parent), false);
    assert.equal(fs.existsSync(filename), false);
  }
  assert.deepEqual(fs.readdirSync(f.directory), []);
});
