import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import {
  claimReceiptMaintenance, handoffReceiptMaintenance, RECEIPT_MAINTENANCE_INTERVAL_MS,
} from '../src/sqlite-request-records.mjs';

const PROJECT = 'not-due-maintenance';
const AT = Date.parse('2026-12-14T00:00:00.000Z');
const EMPTY_DETAILS = () => ({ removed: 0, remainingBytes: 0, hasMore: false });

function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-not-due-maintenance-'));
  const filename = path.join(directory, 'authority.sqlite');
  const clients = [];
  t.after(() => {
    const failures = [];
    for (const client of clients.reverse()) {
      try { client.close(); } catch (error) { failures.push(error); }
    }
    if (failures.length) {
      t.diagnostic('Retained own fixture after close failure: ' + directory);
      throw new AggregateError(failures, 'Own fixture clients did not close.');
    }
    fs.rmSync(directory, { recursive: true, force: true });
    assert.equal(fs.existsSync(directory), false);
  });
  const f = {
    filename,
    open({ at = AT, cleanupDetails } = {}) {
      const client = createSqliteClient({
        dbPath: filename, projectId: PROJECT, now: () => at, cleanupDetails,
      });
      clients.push(client);
      return client;
    },
  };
  const initial = f.open();
  initial.call('init');
  initial.close();
  return f;
}

function phase(f) {
  const db = new DatabaseSync(f.filename, { readOnly: true });
  try {
    const raw = db.prepare("SELECT value FROM meta WHERE key='receiptMaintenance'").get()?.value;
    return { raw, value: raw === undefined ? null : JSON.parse(raw) };
  } finally { db.close(); }
}

// Use the existing durable claim/handoff API. Only the legacy fixture omits
// fields that were absent in the earlier schema5 maintenance record.
function seedPhase(f, { pending = false, detailsState = 'complete', owned = false, legacy = false } = {}) {
  const db = new DatabaseSync(f.filename);
  try {
    db.exec('BEGIN IMMEDIATE');
    const claim = claimReceiptMaintenance(db, {
      ownerId: 'original-maintenance-owner', nowUtc: new Date(AT).toISOString(),
      includeDetails: detailsState !== 'unbound',
    });
    if (!owned) handoffReceiptMaintenance(db, {
      claim, nowUtc: new Date(AT).toISOString(), pending, detailsState,
    });
    if (legacy) {
      const old = JSON.parse(db.prepare("SELECT value FROM meta WHERE key='receiptMaintenance'").get().value);
      delete old.cycle;
      delete old.pending;
      delete old.detailsState;
      db.prepare("UPDATE meta SET value=? WHERE key='receiptMaintenance'").run(JSON.stringify(old));
    }
    db.exec('COMMIT');
  } finally { db.close(); }
  return phase(f);
}

function ordinary(client) {
  assert.deepEqual(client.call('getTask', { taskId: 'absent' }), { task: null });
  return client.call('maintenanceStatus');
}

function assertNoMaintenanceWriter(t, result) {
  assert.equal(result.notDue, true);
  assert.equal(result.due, false);
  assert.equal(result.error, null);
  t.diagnostic(JSON.stringify({
    notDue: result.notDue,
    writerTimings: result.writerTimings.map(({ kind, committed }) => ({ kind, committed })),
  }));
  assert.deepEqual(result.writerTimings, [],
    'A durable not-due decision must not acquire a maintenance writer transaction.');
}

for (const [name, run] of [
  ['ordinary call', client => ordinary(client)],
  ['read transaction', client => assert.equal(client.readTransaction(() => 'read-result'), 'read-result')],
  ['write transaction', client => assert.equal(client.transaction(() => 'write-result'), 'write-result')],
  ['explicit cleanup', client => client.call('cleanupReceipts', { maxBatches: 1 })],
]) {
  test('fresh ' + name + ' skips maintenance writer after a completed durable pass', t => {
    const f = fixture(t);
    const first = f.open({ cleanupDetails: EMPTY_DETAILS });
    const complete = first.call('cleanupReceipts', { maxBatches: 1 });
    assert.equal(complete.complete, true);
    assert.equal(complete.released, true);
    const before = phase(f);
    assert.equal(before.value.pending, false);
    assert.equal(before.value.detailsState, 'complete');
    assert.equal(before.value.nextAtMs, AT + RECEIPT_MAINTENANCE_INTERVAL_MS);
    first.close();

    const fresh = f.open({ cleanupDetails() { assert.fail('Completed details repeated.'); } });
    run(fresh);
    const result = fresh.call('maintenanceStatus');
    assert.deepEqual(phase(f), before, 'A fresh client must preserve the completed durable record.');
    assertNoMaintenanceWriter(t, result);
  });
}

for (const sample of [
  { name: 'deferred details', seed: { detailsState: 'deferred' }, bound: true },
  { name: 'pending details without a bound callback', seed: { detailsState: 'pending' } },
  { name: 'active owner with pending work', seed: { pending: true, detailsState: 'pending', owned: true },
    bound: true, nextAtMs: 0 },
  { name: 'legacy released receipt pass without details', seed: { detailsState: 'unbound', legacy: true } },
]) {
  test('fresh client observes ' + sample.name + ' without a maintenance writer', t => {
    const f = fixture(t);
    const before = seedPhase(f, sample.seed);
    const client = f.open(sample.bound
      ? { cleanupDetails() { assert.fail('Ineligible details ran.'); } } : {});
    const result = ordinary(client);
    assert.deepEqual(phase(f), before, 'A read-only refusal must not normalize or steal the durable record.');
    if (sample.nextAtMs !== undefined) assert.equal(result.nextAtMs, sample.nextAtMs,
      'Pending work owned elsewhere must remain observable after a later durable handoff.');
    assertNoMaintenanceWriter(t, result);
  });
}

for (const sample of [
  { name: 'pending receipt handoff', seed: { pending: true }, receiptBatches: 1 },
  { name: 'late-bound unbound details', seed: { detailsState: 'unbound' }, bound: true, receiptBatches: 0 },
  { name: 'pending detail handoff', seed: { detailsState: 'pending' }, bound: true, receiptBatches: 0 },
  { name: 'legacy released pass with bound details', seed: { detailsState: 'unbound', legacy: true },
    bound: true, receiptBatches: 0 },
  { name: 'UTC rollback before the active pass', seed: { owned: true, pending: true, detailsState: 'pending' },
    bound: true, at: AT - 1, newCycle: true, receiptBatches: 1 },
  { name: 'scheduled boundary of the active pass', seed: { owned: true, pending: true, detailsState: 'pending' },
    bound: true, at: AT + RECEIPT_MAINTENANCE_INTERVAL_MS, newCycle: true, receiptBatches: 1 },
]) {
  test('read-only eligibility still admits ' + sample.name, t => {
    const f = fixture(t);
    const before = seedPhase(f, sample.seed).value;
    let detailCalls = 0;
    const client = f.open({
      at: sample.at ?? AT,
      cleanupDetails: sample.bound ? () => { detailCalls++; return EMPTY_DETAILS(); } : undefined,
    });
    const result = ordinary(client);
    assert.equal(result.error, null);
    assert.equal(result.due, true);
    assert.equal(result.complete, true);
    assert.equal(result.receiptBatches, sample.receiptBatches);
    assert.equal(result.writerTimings.some(row => row.kind === 'claim' && row.committed), true);
    assert.equal(detailCalls, sample.bound ? 1 : 0);
    const after = phase(f).value;
    assert.equal(after.ownerId, null);
    assert.equal(after.pending, false);
    assert.equal(after.generation, before.generation + 1);
    assert.equal(after.cycle, sample.newCycle ? after.generation : (before.cycle ?? before.generation));
    assert.equal(after.startedAt, sample.newCycle ? new Date(sample.at).toISOString() : before.startedAt);
    assert.equal(after.nextAtMs, sample.newCycle
      ? sample.at + RECEIPT_MAINTENANCE_INTERVAL_MS : before.nextAtMs);
  });
}
