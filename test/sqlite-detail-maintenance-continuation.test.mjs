import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

const PROJECT = 'detail-maintenance-continuation';
const AT = '2026-12-12T00:00:00.000Z';
const INTERVAL = 15 * 60 * 1000;
const EMPTY = () => ({ removed: 0, remainingBytes: 0, hasMore: false });
const later = milliseconds => new Date(milliseconds).toISOString();

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-detail-continuation-'));
  const filename = path.join(directory, 'authority.sqlite');
  const dispose = [];
  t.after(() => {
    const failures = [];
    for (const close of dispose.reverse()) {
      try { close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) {
      t.diagnostic('Retained own fixture after close failure: ' + directory);
      throw new AggregateError(failures, 'Own fixture did not close.');
    }
    fs.rmSync(directory, { recursive: true, force: true });
    assert.equal(fs.existsSync(directory), false);
    t.diagnostic(JSON.stringify({ fixtureCleaned: directory }));
  });
  const f = {
    filename,
    open({ cleanupDetails, nowUtc = AT, readOnly = false } = {}) {
      const client = createSqliteClient({
        dbPath: filename, projectId: PROJECT, cleanupDetails, readOnly, now: () => Date.parse(nowUtc),
      });
      dispose.push(() => client.close());
      return client;
    },
    native(readOnly = true) {
      const db = new DatabaseSync(filename, { readOnly });
      dispose.push(() => { if (db.isOpen) db.close(); });
      assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
      assert.equal(db.prepare('PRAGMA synchronous').get().synchronous, 2);
      return db;
    },
  };
  const initial = f.open();
  initial.call('init');
  initial.close();
  return f;
}

function phase(filename) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try {
    const raw = db.prepare("SELECT value FROM meta WHERE key='receiptMaintenance'").get()?.value;
    return { raw, value: raw === undefined ? null : JSON.parse(raw) };
  } finally { db.close(); }
}
function ordinary(client, options = {}) {
  assert.deepEqual(client.call('getTask', { taskId: 'missing' }, options), { task: null });
  return client.call('maintenanceStatus');
}
function sameCycle(actual, original) {
  assert.equal(actual.cycle, original.cycle);
  assert.equal(actual.startedAt, original.startedAt);
  assert.equal(actual.nextAtMs, original.nextAtMs);
}
function onlyFixedPhase(state) {
  assert.deepEqual(Object.keys(state).sort(),
    ['ownerId', 'generation', 'cycle', 'startedAt', 'nextAtMs', 'pending', 'detailsState'].sort());
}
function holdReadSnapshot(f) {
  const db = f.native();
  db.exec('BEGIN');
  assert.equal(db.prepare("SELECT value FROM meta WHERE key='schemaVersion'").get().value, '7');
  let ended = false;
  return () => {
    if (ended) return;
    db.exec('ROLLBACK');
    db.close();
    ended = true;
  };
}

test('completed details survive a real close and new client without body persistence or repetition', t => {
  const f = fixture(t);
  let calls = 0;
  const first = f.open({ cleanupDetails() {
    calls++;
    return { removed: 3, remainingBytes: 0, hasMore: false, fixtureDetailBody: 'never-store-detail-body' };
  } });
  const complete = ordinary(first);
  assert.equal(complete.complete, true);
  assert.equal(complete.released, true);
  assert.equal(complete.passSettled, true);
  assert.equal(complete.phasePersisted, true);
  const initial = phase(f.filename);
  assert.equal(initial.value.ownerId, null);
  assert.equal(initial.value.pending, false);
  assert.equal(initial.value.detailsState, 'complete');
  assert.equal(initial.value.nextAtMs, Date.parse(AT) + INTERVAL);
  onlyFixedPhase(initial.value);
  assert.equal(initial.raw.includes('never-store-detail-body'), false);
  first.close();

  const second = f.open({ cleanupDetails() { assert.fail('Completed phase repeated before nextAt.'); } });
  assert.equal(ordinary(second).notDue, true);
  assert.deepEqual(phase(f.filename), initial);
  second.close();
  const next = f.open({ nowUtc: later(initial.value.nextAtMs), cleanupDetails() { calls++; return EMPTY(); } });
  const fresh = ordinary(next);
  assert.equal(fresh.complete, true);
  assert.equal(calls, 2);
  const renewed = phase(f.filename).value;
  assert.equal(renewed.cycle, renewed.generation);
  assert.equal(renewed.generation, initial.value.generation + 1);
  assert.equal(renewed.startedAt, later(initial.value.nextAtMs));
});

test('zero-progress deferred details survive close and do not run again until the next scheduled cycle', t => {
  const f = fixture(t);
  let calls = 0;
  const first = f.open({ cleanupDetails() {
    calls++;
    return { removed: 0, remainingBytes: 100, hasMore: true };
  } });
  const result = first.call('cleanupReceipts', { maxBatches: 256 });
  assert.equal(result.batches, 1);
  assert.equal(result.complete, false);
  assert.equal(result.detailsDeferred, true);
  assert.equal(result.released, true);
  assert.equal(result.passSettled, true);
  const initial = phase(f.filename);
  assert.equal(initial.value.detailsState, 'deferred');
  assert.equal(initial.value.pending, false);
  assert.equal(initial.value.ownerId, null);
  first.close();

  const second = f.open({ cleanupDetails() { assert.fail('Deferred cleanup immediately repeated.'); } });
  assert.equal(ordinary(second).notDue, true);
  assert.equal(second.call('cleanupReceipts', { maxBatches: 256 }).notDue, true);
  assert.equal(calls, 1);
  assert.deepEqual(phase(f.filename), initial);
  second.close();
  const next = f.open({ nowUtc: later(initial.value.nextAtMs), cleanupDetails() { calls++; return EMPTY(); } });
  assert.equal(ordinary(next).complete, true);
  assert.equal(calls, 2);
  assert.equal(phase(f.filename).value.detailsState, 'complete');
});

test('pending details continue on a new bound client without repeating completed receipt writers or checkpoint', t => {
  const f = fixture(t);
  let calls = 0;
  const firstContext = createExecutionContext();
  const first = f.open({ cleanupDetails(options) {
    assert.equal(options.operationContext, firstContext);
    assert.equal(options.batchSize, 128);
    calls++;
    return { removed: 1, remainingBytes: 12, hasMore: true };
  } });
  const yielded = ordinary(first, { operationContext: firstContext });
  assert.equal(yielded.receiptBatches, 1);
  assert.equal(yielded.batches, 1);
  assert.equal(yielded.complete, false);
  assert.equal(yielded.released, true);
  assert.equal(yielded.handedOff, true);
  assert.equal(yielded.phasePersisted, true);
  const initial = phase(f.filename);
  assert.equal(initial.value.ownerId, null);
  assert.equal(initial.value.pending, false);
  assert.equal(initial.value.detailsState, 'pending');
  first.close();

  const unbound = f.open();
  assert.equal(ordinary(unbound).notDue, true);
  assert.deepEqual(phase(f.filename), initial);
  unbound.close();

  const secondContext = createExecutionContext();
  const second = f.open({ cleanupDetails(options) {
    assert.equal(options.operationContext, secondContext);
    assert.equal(options.batchSize, 128);
    calls++;
    return { removed: 2, remainingBytes: 0, hasMore: false };
  } });
  const completed = ordinary(second, { operationContext: secondContext });
  assert.equal(completed.complete, true);
  assert.equal(completed.receiptBatches, 0);
  assert.equal(completed.batches, 1);
  assert.equal(completed.writerTimings.some(row => ['delete', 'reclaim', 'checkpoint'].includes(row.kind)), false);
  assert.equal(calls, 2);
  const current = phase(f.filename).value;
  sameCycle(current, initial.value);
  assert.equal(current.generation, initial.value.generation + 1);
  assert.equal(current.detailsState, 'complete');
  assert.equal(current.pending, false);
  onlyFixedPhase(current);
});

test('an unbound client finishes receipt work but preserves pending details for another bound client', t => {
  const f = fixture(t);
  const endReader = holdReadSnapshot(f);
  let calls = 0;
  const first = f.open({ cleanupDetails() { calls++; return { removed: 1, remainingBytes: 12, hasMore: true }; } });
  const stalled = ordinary(first);
  assert.equal(stalled.checkpoint.busy, 1);
  assert.equal(stalled.detailsKnown, true);
  const initial = phase(f.filename).value;
  assert.equal(initial.pending, true);
  assert.equal(initial.detailsState, 'pending');
  assert.equal(initial.ownerId, null);
  endReader();
  first.close();

  const unbound = f.open();
  const receiptDone = ordinary(unbound);
  assert.equal(receiptDone.complete, false);
  assert.equal(receiptDone.released, true);
  assert.equal(receiptDone.passSettled, false);
  assert.equal(receiptDone.handedOff, true);
  assert.equal(receiptDone.receiptPending, false);
  assert.equal(receiptDone.detailsAttempted, false);
  const waiting = phase(f.filename).value;
  sameCycle(waiting, initial);
  assert.equal(waiting.pending, false);
  assert.equal(waiting.detailsState, 'pending');
  assert.equal(waiting.ownerId, null);
  unbound.close();

  const bound = f.open({ cleanupDetails() { calls++; return EMPTY(); } });
  const done = ordinary(bound);
  assert.equal(done.complete, true);
  assert.equal(done.receiptBatches, 0);
  assert.equal(calls, 2);
  const finished = phase(f.filename).value;
  sameCycle(finished, initial);
  assert.equal(finished.generation, initial.generation + 2);
  assert.equal(finished.detailsState, 'complete');
});

test('a busy checkpoint does not starve details and a later client does not repeat a completed detail phase', t => {
  const f = fixture(t);
  const endReader = holdReadSnapshot(f);
  let calls = 0;
  const first = f.open({ cleanupDetails() { calls++; return EMPTY(); } });
  const stalled = ordinary(first);
  assert.equal(calls, 1);
  assert.equal(stalled.checkpoint.busy, 1);
  assert.equal(stalled.complete, false);
  assert.equal(stalled.detailsState, 'complete');
  assert.equal(stalled.phasePersisted, true);
  assert.equal(stalled.handedOff, true);
  const initial = phase(f.filename).value;
  assert.equal(initial.pending, true);
  assert.equal(initial.detailsState, 'complete');
  assert.equal(initial.ownerId, null);
  endReader();
  first.close();

  const second = f.open({ cleanupDetails() { assert.fail('Completed details repeated after busy checkpoint.'); } });
  const done = ordinary(second);
  assert.equal(done.complete, true);
  assert.equal(done.checkpoint.busy, 0);
  assert.equal(done.detailsAttempted, false);
  assert.equal(done.receiptBatches, 1);
  assert.equal(calls, 1);
  sameCycle(phase(f.filename).value, initial);
});

test('a thrown callback keeps its exact failure and cannot retry on the same or a new client within the cycle', t => {
  const f = fixture(t);
  const failure = Object.assign(new Error('unknown partial fixture removal'), { code: 'EACCES' });
  let calls = 0;
  const first = f.open({ cleanupDetails() { calls++; throw failure; } });
  assert.throws(() => first.call('cleanupReceipts'), error => error === failure);
  const failed = first.call('maintenanceStatus');
  assert.equal(failed.detailsAttempted, true);
  assert.equal(failed.detailsKnown, false);
  assert.equal(failed.details, null);
  assert.equal(failed.complete, false);
  assert.equal(failed.released, false);
  const initial = phase(f.filename);
  assert.notEqual(initial.value.ownerId, null);
  assert.equal(initial.value.detailsState, 'pending');
  assert.deepEqual(first.call('getTask', { taskId: 'missing' }), { task: null });
  assert.equal(first.call('cleanupReceipts').notDue, true);
  assert.equal(calls, 1, 'A fresh public budget must not reuse the failed local ownership token.');
  assert.deepEqual(phase(f.filename), initial);
  first.close();

  const second = f.open({ cleanupDetails() { assert.fail('Another client guessed the failed owner dead.'); } });
  assert.equal(ordinary(second).notDue, true);
  assert.deepEqual(phase(f.filename), initial);
  second.close();
  const next = f.open({ nowUtc: later(initial.value.nextAtMs), cleanupDetails() { calls++; return EMPTY(); } });
  assert.equal(ordinary(next).complete, true);
  assert.equal(calls, 2);
  assert.equal(phase(f.filename).value.cycle, initial.value.generation + 1);
});

test('a known completed DTO remains visible when its original budget expires before durable phase update', t => {
  const f = fixture(t);
  let remaining = 30000, calls = 0;
  const context = { remainingMs: () => remaining };
  const dto = { removed: 7, remainingBytes: null, hasMore: false,
    cleanupErrors: [{ phase: 'observe-detail-bytes', code: 'EACCES', message: 'Known late observation failure' }] };
  const first = f.open({ cleanupDetails(options) {
    assert.equal(options.operationContext, context);
    calls++;
    remaining = 0;
    return dto;
  } });
  assert.deepEqual(first.call('getTask', { taskId: 'missing' }, { operationContext: context }), { task: null });
  const failed = first.call('maintenanceStatus');
  assert.equal(failed.error.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(failed.detailsKnown, true);
  assert.deepEqual(failed.details, dto);
  assert.equal(failed.detailsState, 'complete');
  assert.equal(failed.phasePersisted, false);
  assert.equal(failed.complete, false);
  assert.equal(failed.released, false);
  const initial = phase(f.filename);
  assert.notEqual(initial.value.ownerId, null);
  assert.equal(initial.value.detailsState, 'pending', 'Known local completion is not a durable completion claim.');
  assert.equal(first.call('cleanupReceipts').notDue, true);
  assert.equal(calls, 1);
  first.close();

  const second = f.open({ cleanupDetails() { assert.fail('Budget expiry must not immediately repeat known removal.'); } });
  assert.equal(ordinary(second).notDue, true);
  assert.deepEqual(phase(f.filename), initial);
  assert.equal(calls, 1);
});

test('invalid DTO and thenable results have typed refusals and no immediate callback retry', t => {
  for (const [reason, result] of [
    ['INVALID_DTO', () => ({ removed: -1, remainingBytes: 0, hasMore: false })],
    ['ASYNC_HOOK', () => Promise.resolve(EMPTY())],
  ]) {
    const f = fixture(t);
    let calls = 0;
    const first = f.open({ cleanupDetails() { calls++; return result(); } });
    assert.throws(() => first.call('cleanupReceipts'), error =>
      error.code === 'INVALID_INPUT' && error.details.field === 'cleanupDetails' && error.details.reason === reason);
    assert.equal(first.call('maintenanceStatus').detailsKnown, false);
    assert.equal(first.call('maintenanceStatus').details, null);
    const initial = phase(f.filename);
    assert.notEqual(initial.value.ownerId, null);
    assert.equal(first.call('cleanupReceipts').notDue, true);
    assert.equal(calls, 1);
    first.close();
    const next = f.open({ cleanupDetails() { assert.fail(reason + ' unexpectedly retried after close.'); } });
    assert.equal(ordinary(next).notDue, true);
    assert.deepEqual(phase(f.filename), initial);
  }
});

test('same-client callback reads preserve the original context and explicit recursive maintenance is refused', t => {
  const f = fixture(t);
  const context = createExecutionContext();
  let calls = 0, client;
  client = f.open({ cleanupDetails(options) {
    calls++;
    assert.equal(options.operationContext, context);
    assert.deepEqual(client.call('getTask', { taskId: 'missing' }, { operationContext: context }), { task: null });
    assert.throws(() => client.call('cleanupReceipts', {}, { operationContext: context }), { code: 'STORE_REENTRANT' });
    return EMPTY();
  } });
  const result = ordinary(client, { operationContext: context });
  assert.equal(calls, 1);
  assert.equal(result.complete, true);
  assert.equal(result.error, null);
  assert.equal(result.detailsKnown, true);
  assert.equal(client.call('cleanupReceipts').notDue, true, 'The in-flight guard must reset in finally.');
});
