import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store.mjs';

function fixture(t) {
  const root = mkdtempSync(join(process.env.NOMERA_SHIFT_TEST_TMP_ROOT || tmpdir(), 'shift-takeover-clock-'));
  let now = 2_000_000_000_000, authorized = 0;
  const holder = { sessionUuid: randomUUID(), name: 'Original holder' };
  const successor = { sessionUuid: randomUUID(), name: 'Authorized successor' };
  const store = openStore({
    adapter: 'sqlite', dbPath: join(root, 'state.sqlite'), initialize: true,
    projectId: 'takeover-commit-clock', leaseMs: 10_000, now: () => now,
    rolePolicies: { work: { capacity: 1 } },
    authorize({ action }) {
      if (action === 'takeover') { authorized++; return true; }
      return undefined;
    },
  });
  t.after(() => {
    try { store.close(); }
    finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
  });
  const id = 'job';
  const created = store.createTask({ id, role: 'work', title: 'Keep the current lease',
    acceptance: 'Take over only after expiry is checked in the writer.' },
  { actor: holder, requestId: randomUUID() });
  store.claimTask(id, {}, { actor: holder, requestId: randomUUID(),
    expectedRevision: created.revision, assignmentId: null, assignmentGeneration: 0 });
  const original = store.getTask(id), expiry = Date.parse(original.assignment.expiresAt);
  const context = { actor: successor, requestId: randomUUID(),
    expectedRevision: original.revision, assignmentId: original.assignment.id,
    assignmentGeneration: original.assignmentGeneration };
  const input = { reason: 'Observed expiry.', nextAction: 'Continue the saved task.' };
  return { store, id, original, expiry, context, input,
    clock: () => now, setClock: value => { now = value; }, authorized: () => authorized,
    snapshot: () => ({ task: store.getTask(id), events: store.events({ taskId: id, limit: 1000 }).items }),
    takeover: () => store.takeoverTask(id, input, context) };
}

// Observe real SQLite calls; only the fixture's supplied UTC clock changes.
// SQL, transaction boundaries and returned database results remain real.
for (const [phase, rollbackMs] of [['writer-entry', 1], ['receipt-written', 2 * 60 * 60 * 1000]]) {
  test('takeover refuses UTC rollback at ' + phase + ' without committed effects', t => {
    const f = fixture(t), before = f.snapshot();
    const originalExec = DatabaseSync.prototype.exec;
    const originalPrepare = DatabaseSync.prototype.prepare;
    let injected = false, receiptWrites = 0, returned, failure;
    f.setClock(f.expiry);
    try {
      DatabaseSync.prototype.exec = function (sql) {
        const result = originalExec.call(this, sql);
        if (phase === 'writer-entry' && sql === 'BEGIN IMMEDIATE' && !injected) {
          assert.equal(f.authorized(), 1, 'The fresh plan was authorized before writer admission.');
          f.setClock(f.expiry - rollbackMs);
          injected = true;
        }
        return result;
      };
      DatabaseSync.prototype.prepare = function (sql) {
        const statement = originalPrepare.call(this, sql);
        if (phase !== 'receipt-written'
          || sql !== 'INSERT INTO receipts(request_id,digest,expires_ms,json) VALUES (?,?,?,?)') return statement;
        return { run(...args) {
          const result = statement.run(...args);
          if (args[0] === f.context.requestId) {
            receiptWrites++;
            f.setClock(f.expiry - rollbackMs);
            injected = true;
          }
          return result;
        } };
      };
      try { returned = f.takeover(); } catch (error) { failure = error; }
    } finally {
      DatabaseSync.prototype.exec = originalExec;
      DatabaseSync.prototype.prepare = originalPrepare;
    }
    const after = f.snapshot();
    t.diagnostic(JSON.stringify({ phase, rollbackMs, injected, receiptWrites,
      error: failure?.code ?? null, returnedReceipt: returned !== undefined,
      originalHolderRetained: after.task.assignment?.id === f.original.assignment.id }));
    assert.equal(injected, true, 'The supplied clock changed at the actual SQLite boundary.');
    if (phase === 'receipt-written') assert.equal(receiptWrites, 1, 'Rollback follows an actual domain receipt INSERT.');
    assert.equal(returned, undefined);
    assert.equal(failure?.code, 'ASSIGNMENT_NOT_EXPIRED');
    assert.notEqual(failure.details?.indeterminate, true);
    assert.deepEqual(after, before, 'Refusal preserves task, assignment, revision and all events.');
    assert.equal(f.store.getRequest(f.context.requestId), null, 'Refusal leaves no committed request receipt.');
  });
}

test('takeover at exact expiry succeeds and historical replay survives UTC rollback', t => {
  const f = fixture(t), before = f.snapshot();
  f.setClock(f.expiry);
  const originalReceipt = f.takeover(), after = f.snapshot();
  assert.equal(originalReceipt.operation, 'takeover');
  assert.equal(after.task.assignment.id, originalReceipt.result.assignmentId);
  assert.notEqual(after.task.assignment.id, f.original.assignment.id);
  assert.equal(after.task.assignmentGeneration, f.original.assignmentGeneration + 1);
  assert.equal(after.events.length, before.events.length + 1);
  assert.equal(f.authorized(), 1);
  f.setClock(f.expiry - 2 * 60 * 60 * 1000);
  assert.deepEqual(f.takeover(), originalReceipt, 'Replay precedes fresh expiry admission.');
  assert.equal(f.authorized(), 1, 'A historical receipt needs no new authorization.');
  assert.deepEqual(f.snapshot(), after, 'Replay cannot rewrite the accepted successor.');
  assert.deepEqual(f.store.getRequest(f.context.requestId).result, originalReceipt);
});
