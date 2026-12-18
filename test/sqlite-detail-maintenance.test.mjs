import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { canonicalJson } from '../src/canonical-json.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';

const AT = '2026-12-12T00:00:00.000Z';
const PROJECT = 'detail-hook-project';
const EMPTY = () => ({ removed: 0, remainingBytes: 0, hasMore: false });

function fixture(work) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-detail-maintenance-'));
  const filename = path.join(directory, 'authority.sqlite');
  let clock = Date.parse(AT), cleanup = EMPTY;
  const client = createSqliteClient({ dbPath: filename, projectId: PROJECT,
    now: () => clock, cleanupDetails: options => cleanup(options) });
  const others = [];
  const native = (readOnly = true) => { const db = new DatabaseSync(filename, { readOnly }); others.push(db); return db; };
  try {
    client.call('init');
    return work({ client, filename, directory, native,
      setCleanup: value => { cleanup = value; },
      advance: value => { clock += value; }, now: () => clock,
      second(options = {}) {
        const value = createSqliteClient({ dbPath: filename, projectId: PROJECT, now: () => clock, ...options });
        others.push(value);
        return value;
      },
    });
  } finally {
    for (const value of others.reverse()) value.close();
    client.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

function firstCommit(client) {
  const actor = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'Fixture', role: null };
  const value = {
    id: 'known', projectId: PROJECT, title: 'Known committed task', source: null, revision: 1, state: 'open',
    priority: 2, role: null, resource: null, dependencies: [],
    acceptance: { criterion: 'Verify', requiresAuthorAcceptance: false },
    assignment: null, assignmentGeneration: 0, comments: [], run: null, runHistory: [],
    blocker: null, nextAction: null, currentTechnicalReview: null, createdAt: AT, updatedAt: AT,
  };
  const requestId = 'known-create', requestCanonical = canonicalJson({
    projectId: PROJECT, operation: 'create', targetId: null, actor,
    expectedRevision: null, assignmentId: null, input: {},
  });
  const event = {
    seq: 1, id: 'event-known-create', projectId: PROJECT, taskId: value.id, action: 'create', at: AT,
    actor, beforeRevision: 0, afterRevision: 1,
    details: { requestId, stateBefore: null, stateAfter: 'open', assignmentBefore: null, assignmentAfter: null },
  };
  return {
    expectedLedger: client.call('export').ledger,
    target: { id: value.id, task: value, expectedNativeRevision: null },
    readGuards: [], resourceChanges: [], event,
    receipt: { requestId, digest: createHash('sha256').update(requestCanonical).digest('hex'),
      operation: 'create', at: AT, requestCanonical, result: { requestId, eventSeq: 1, task: value } },
  };
}

test('one shared due pass calls details outside the SQL writer and excludes another client', () => fixture(fx => {
  const context = createExecutionContext({ deadlineMs: 30000 }), seen = [];
  const second = fx.second({ cleanupDetails() { assert.fail('A different client must not clean the same pass'); } });
  fx.setCleanup(options => {
    assert.equal(options.operationContext, context);
    assert.equal(options.batchSize, 128);
    const probe = new DatabaseSync(fx.filename, { timeout: 0 });
    try {
      assert.equal(probe.isTransaction, false);
      probe.exec('BEGIN IMMEDIATE');
      probe.exec('ROLLBACK');
    } finally { probe.close(); }
    const other = second.call('cleanupReceipts');
    assert.equal(other.notDue, true);
    seen.push(options);
    return EMPTY();
  });
  assert.deepEqual(fx.client.call('getTask', { taskId: 'missing' }, { operationContext: context }), { task: null });
  assert.equal(seen.length, 1);
  assert.equal(fx.client.call('maintenanceStatus').complete, true);
  fx.advance(15 * 60 * 1000 - 1);
  fx.client.call('getTask', { taskId: 'missing' }, { operationContext: context });
  assert.equal(seen.length, 1);
  fx.advance(1);
  fx.client.call('getTask', { taskId: 'missing' }, { operationContext: context });
  assert.equal(seen.length, 2);
}));

test('explicit cleanup drains bounded detail batches under the same maintenance owner', () => fixture(fx => {
  const db = fx.native(), owners = [];
  fx.setCleanup(() => {
    owners.push(JSON.parse(db.prepare("SELECT value FROM meta WHERE key='receiptMaintenance'").get().value));
    return { removed: 1, remainingBytes: owners.length === 1 ? 12 : 0, hasMore: owners.length === 1 };
  });
  const result = fx.client.call('cleanupReceipts', { maxBatches: 4 });
  assert.equal(owners.length, 2);
  assert.deepEqual(owners[0], owners[1]);
  assert.equal(result.batches, 2);
  assert.equal(result.complete, true);
  assert.equal(result.details.hasMore, false);
  assert.equal(result.writerTimings.filter(row => row.kind === 'release').length, 1);
}));

test('ordinary activity runs one detail batch and continues on the next active call', () => fixture(fx => {
  let calls = 0;
  fx.setCleanup(() => ({ removed: 1, remainingBytes: ++calls === 1 ? 12 : 0, hasMore: calls === 1 }));
  assert.deepEqual(fx.client.call('getTask', { taskId: 'missing' }), { task: null });
  assert.equal(calls, 1);
  assert.equal(fx.client.call('maintenanceStatus').complete, false);
  assert.deepEqual(fx.client.call('getTask', { taskId: 'missing' }), { task: null });
  assert.equal(calls, 2);
  assert.equal(fx.client.call('maintenanceStatus').complete, true);
}));

test('zero detail progress stops an explicit large batch loop without claiming completion', () => fixture(fx => {
  let calls = 0;
  fx.setCleanup(() => { calls++; return { removed: 0, remainingBytes: 12, hasMore: true }; });
  const result = fx.client.call('cleanupReceipts', { maxBatches: 256 });
  assert.equal(calls, 1);
  assert.equal(result.batches, 1);
  assert.equal(result.complete, false);
  assert.equal(result.detailsDeferred, true);
  assert.equal(result.details.hasMore, true);
  assert.equal(result.released, true);
  assert.equal(result.passSettled, true);
  const phase = JSON.parse(fx.native().prepare("SELECT value FROM meta WHERE key='receiptMaintenance'").get().value);
  assert.equal(phase.ownerId, null);
  assert.equal(phase.pending, false);
  assert.equal(phase.detailsState, 'deferred');
  fx.client.call('getTask', { taskId: 'missing' });
  assert.equal(calls, 1);
}));

test('a detail cleanup exception cannot replace an already committed native result', () => fixture(fx => {
  const input = firstCommit(fx.client), db = fx.native(), failure = Object.assign(new Error('detail fixture failure'), { code: 'EACCES' });
  let calls = 0;
  fx.setCleanup(() => {
    calls++;
    assert.ok(db.prepare('SELECT 1 FROM receipts WHERE request_id=?').get(input.receipt.requestId));
    throw failure;
  });
  const committed = fx.client.call('commit', input);
  assert.equal(committed.replayed, false);
  assert.equal(committed.result.requestId, input.receipt.requestId);
  assert.equal(calls, 1);
  const status = fx.client.call('maintenanceStatus');
  assert.equal(status.complete, false);
  assert.equal(status.error.code, 'EACCES');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tasks').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM receipts').get().n, 1);
}));

test('late detail observation failure preserves completed removal and its unknown remaining bytes', () => fixture(fx => {
  const warning = { phase: 'observe-detail-bytes', code: 'EACCES', message: 'late observation fixture' };
  fx.setCleanup(() => ({ removed: 3, remainingBytes: null, hasMore: false, cleanupErrors: [warning] }));
  const result = fx.client.call('cleanupReceipts');
  assert.equal(result.complete, true);
  assert.deepEqual(result.details, { removed: 3, remainingBytes: null, hasMore: false, cleanupErrors: [warning] });
  assert.equal(result.error.code, 'EACCES');
}));

test('the original operation budget remains binding after a completed detail batch', () => fixture(fx => {
  const input = firstCommit(fx.client);
  let remaining = 30000, calls = 0;
  const operationContext = { remainingMs: () => remaining };
  fx.setCleanup(options => {
    assert.equal(options.operationContext, operationContext);
    calls++;
    remaining = 0;
    return { removed: 1, remainingBytes: 0, hasMore: false };
  });
  const result = fx.client.call('commit', input, { operationContext });
  assert.equal(result.result.requestId, input.receipt.requestId);
  assert.equal(calls, 1);
  const status = fx.client.call('maintenanceStatus');
  assert.equal(status.error.code, 'RUN_DEADLINE_EXCEEDED');
  assert.equal(status.details.removed, 1);
  assert.equal(status.complete, false);
  assert.equal(fx.native().prepare('SELECT COUNT(*) AS n FROM receipts').get().n, 1);
}));

test('read-only activity never acquires the shared detail cleanup pass', () => fixture(fx => {
  let calls = 0;
  const reader = fx.second({ readOnly: true, cleanupDetails() { calls++; return EMPTY(); } });
  fx.advance(30 * 60 * 1000);
  assert.deepEqual(reader.call('getTask', { taskId: 'missing' }), { task: null });
  assert.equal(calls, 0);
  assert.throws(() => reader.call('cleanupReceipts'), { code: 'READ_ONLY' });
  assert.equal(calls, 0);
}));

test('a thenable detail result is refused and cannot be mistaken for completed maintenance', () => fixture(fx => {
  fx.setCleanup(() => Promise.resolve(EMPTY()));
  assert.throws(() => fx.client.call('cleanupReceipts'), { code: 'INVALID_INPUT' });
  const status = fx.client.call('maintenanceStatus');
  assert.equal(status.complete, false);
  assert.equal(status.error.code, 'INVALID_INPUT');
}));

test('an invalid callback is refused before a database file can be created', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-detail-hook-admission-'));
  const filename = path.join(directory, 'absent.sqlite');
  try {
    assert.throws(() => createSqliteClient({ dbPath: filename, projectId: PROJECT, cleanupDetails: true }), { code: 'INVALID_INPUT' });
    assert.equal(fs.existsSync(filename), false);
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
