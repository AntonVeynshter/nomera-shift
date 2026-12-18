import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { encodeSqlString } from '../src/sqlite-utf8-strings.mjs';
import { createWriterTrace, phaseCounts } from './support/sqlite-writer-trace.mjs';

test('policy replay wins a real receipt-to-snapshot race after the original actor loses its grant', t => {
  const directory = fs.mkdtempSync(join(tmpdir(), 'shift-policy-replay-race-'));
  const dbPath = join(directory, 'state.sqlite');
  const projectId = 'policy-replay-race';
  const A = { sessionUuid: '10000000-0000-4000-8000-000000000001', name: 'Coordinator A', role: 'coordinator' };
  const B = { sessionUuid: '20000000-0000-4000-8000-000000000002', name: 'Coordinator B', role: 'coordinator' };
  const CHIEF = 'shift-chief-architect', KEEPER = 'shift-decision-keeper';
  const requestId = 'same-policy-request';
  const input = { upsert: [{ id: 'ops', capacity: 2 }, { id: KEEPER, capacity: 1 }],
    coordinatorSessionUuids: [B.sessionUuid] };
  const context = { actor: A, requestId, expectedPolicyRevision: null };
  const handles = new Set();
  const open = extra => {
    const handle = openStore({
      dbPath, projectId,
      rolePolicies: { [CHIEF]: { capacity: 1 } },
      rolePolicyAuthority: { roleIds: [CHIEF, KEEPER] },
      ...extra,
    });
    handles.add(handle);
    return handle;
  };
  const close = handle => {
    assert.equal(handles.delete(handle), true, 'Each owned Store is closed once.');
    handle.close();
  };
  t.after(() => {
    let first;
    for (const handle of handles) {
      try { handle.close(); } catch (cause) { first ??= cause; }
    }
    handles.clear();
    if (first) throw first;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  // Authority creation is setup, outside the measured race. No policy exists.
  const seed = open({ initialize: true, authorize: () => true });
  assert.deepEqual(seed.getRolePolicy(), { projectId, header: null, roles: [] });
  assert.deepEqual(seed.events().items, []);
  const created = seed.createTask({ id: 'held-authority', title: 'Hold the actual authority role',
    acceptance: 'Keep policy authority and historical replay distinct.', role: CHIEF },
  { actor: A, requestId: 'setup-create-authority', expectedRevision: null });
  const task = seed.getTask(created.target.id);
  assert.equal(task.revision, created.revision);
  const claimed = seed.claimTask(task.id, {}, { actor: A, requestId: 'setup-claim-authority',
    expectedRevision: task.revision, assignmentId: null, assignmentGeneration: task.assignmentGeneration });
  const held = seed.getTask(claimed.target.id), setupEvents = seed.events().items;
  assert.equal(held.assignment.id, claimed.result.assignmentId);
  assert.equal(held.assignment.holder.sessionUuid, A.sessionUuid);
  assert.equal(setupEvents.length, 2);
  assert.equal(seed.getRolePolicy().header, null, 'Holding the role does not activate a durable catalogue.');
  close(seed);

  let primaryApprovals = 0, peerApprovals = 0;
  const primary = open({ authorize: () => { primaryApprovals++; return true; } });
  const peer = open({ authorize: () => { peerApprovals++; return true; } });
  // Initialization and receipt maintenance are outside the observed interleaving.
  assert.equal(primary.getRolePolicy().header, null);
  assert.equal(peer.getRolePolicy().header, null);
  const originalExec = DatabaseSync.prototype.exec;
  const originalPrepare = DatabaseSync.prototype.prepare;
  const transactions = new WeakMap();
  const writerTrace = createWriterTrace();
  const writers = new Map();
  let primaryDatabase = null, peerDatabase = null;
  let initialMisses = 0, injections = 0, writerAttempts = 0, writerCommits = 0, writerRollbacks = 0;
  let inPeer = false, peerOutcome, primaryOutcome;
  const restore = () => {
    DatabaseSync.prototype.exec = originalExec;
    DatabaseSync.prototype.prepare = originalPrepare;
  };

  DatabaseSync.prototype.prepare = function (sql, ...args) {
    const statement = Reflect.apply(originalPrepare, this, [sql, ...args]);
    if (sql !== 'SELECT request_id,digest,expires_ms,json FROM receipts WHERE request_id=?') return statement;
    const database = this;
    return {
      get(...parameters) {
        const row = Reflect.apply(statement.get, statement, parameters);
        if (parameters[0] !== encodeSqlString(requestId)) return row;
        const transaction = transactions.get(database);
        if (inPeer) {
          peerDatabase = database;
        } else if (primaryDatabase === null) {
          assert.equal(row, undefined, 'The primary must observe a real missing receipt, not a fabricated result.');
          assert.ok(transaction && !transaction.write, 'The initial lookup is an actual read transaction.');
          primaryDatabase = database;
          transaction.initialMissingReceipt = true;
          initialMisses++;
        }
        // Return the original SQLite result even though the peer will commit
        // after this read transaction ends and before the planning view starts.
        return row;
      },
    };
  };
  DatabaseSync.prototype.exec = function (sql, ...args) {
    const transaction = transactions.get(this);
    if (sql === 'BEGIN IMMEDIATE') writerAttempts++;
    const result = Reflect.apply(originalExec, this, [sql, ...args]);
    writerTrace.record(this, sql);
    if (sql === 'BEGIN' || sql === 'BEGIN IMMEDIATE') {
      const write = sql === 'BEGIN IMMEDIATE';
      transactions.set(this, { write, initialMissingReceipt: false });
      if (write) writers.set(this, (writers.get(this) ?? 0) + 1);
    } else if (sql === 'COMMIT' || sql === 'ROLLBACK') {
      transactions.delete(this);
      if (transaction?.write) {
        if (sql === 'COMMIT') writerCommits++;
        else writerRollbacks++;
      }
    }
    if (sql === 'COMMIT' && this === primaryDatabase && transaction?.initialMissingReceipt
        && !transaction.write && injections === 0) {
      injections++;
      inPeer = true;
      try {
        // A holds Chief. The first durable catalogue retains a different
        // trusted authority, retiring A's held role in this same peer write.
        peerOutcome = peer.updateRolePolicy(input, context, { includeOutcome: true });
      } finally {
        inPeer = false;
      }
    }
    return result;
  };
  try {
    primaryOutcome = primary.updateRolePolicy(input, context, { includeOutcome: true });
  } finally {
    restore();
  }

  assert.equal(initialMisses, 1);
  assert.equal(injections, 1);
  assert.ok(primaryDatabase && peerDatabase, 'Both real SQLite connections were observed.');
  assert.notEqual(primaryDatabase, peerDatabase);
  assert.equal(peerOutcome.replayed, false);
  assert.deepEqual(primaryOutcome, { result: peerOutcome.result, replayed: true });
  assert.equal(primaryApprovals, 0, 'The planning receipt must precede both fresh authorization and policy revision checks.');
  assert.equal(peerApprovals, 1);
  assert.equal(writerAttempts, 2, 'Only the identical peer request registers and acquires a domain writer.');
  assert.equal(writers.size, 1);
  assert.equal(writers.get(peerDatabase), 2);
  assert.equal(writers.get(primaryDatabase) ?? 0, 0);
  assert.equal(writerCommits, 2);
  assert.equal(writerRollbacks, 0);
  assert.deepEqual(phaseCounts(writerTrace.counts(peerDatabase)), {
    writerBegins: 2, writeRollbacks: 0, writeCommits: 2,
    domainStarts: 1, domainRollbacks: 0, domainCommits: 1,
    admissionCommits: 1, cancellationCommits: 0,
  }, 'One peer policy mutation has two actual writer phases and one domain COMMIT.');
  assert.deepEqual(phaseCounts(writerTrace.counts(primaryDatabase)), writerTrace.emptyCounts(),
    'Receipt-to-snapshot replay performs no registration, domain writer or mutation.');
  const changed = primary.getRolePolicy();
  assert.equal(peerOutcome.result.revision, 1, 'The original null policy revision is now stale.');
  assert.deepEqual(peerOutcome.result.target, { kind: 'role_policy', id: projectId });
  assert.deepEqual(peerOutcome.result.result, { policyRevision: 1, roleCount: 2, changedCount: 2, removedCount: 0 });
  assert.equal(changed.header.revision, peerOutcome.result.revision);
  assert.deepEqual(changed.header.coordinatorSessionUuids, [B.sessionUuid]);
  assert.deepEqual(changed.roles.map(({ id, capacity }) => ({ id, capacity })), input.upsert);
  assert.deepEqual(primary.getRolePolicy({ roleIds: [CHIEF] }).roles, [], 'The held authority role is retired.');
  assert.deepEqual(primary.getTask(held.id), held, 'Retirement preserves the historical assignment.');
  assert.equal(peerOutcome.result.eventSeq, claimed.eventSeq + 1);
  const freshContext = { ...context, requestId: 'fresh-retired-authority', expectedPolicyRevision: 1 };
  assert.throws(() => primary.updateRolePolicy(input, freshContext), { code: 'NOT_AUTHORIZED' });
  assert.equal(primary.getRequest(freshContext.requestId), null);

  const receipt = primary.getRequest(requestId);
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.equal(receipt.digest, createHash('sha256').update(canonicalJSON({
    projectId, operation: 'role_policy_update', actor: A, expectedPolicyRevision: null, input,
  })).digest('hex'));
  assert.deepEqual(receipt.result, peerOutcome.result);
  const events = primary.events().items;
  assert.equal(events.length, setupEvents.length + 1);
  assert.deepEqual(events.slice(0, setupEvents.length), setupEvents);
  const policyEvent = events.at(-1);
  assert.equal(policyEvent.subjectKind, 'role_policy');
  assert.equal(policyEvent.taskId, null);
  assert.equal(policyEvent.details.requestId, requestId);
  assert.deepEqual([policyEvent.beforeRevision, policyEvent.afterRevision], [null, 1]);
  close(primary);
  close(peer);

  let reopenedApprovals = 0;
  const reopened = open({ authorize: () => { reopenedApprovals++; return true; } });
  assert.deepEqual(reopened.getRolePolicy(), changed);
  assert.deepEqual(reopened.getRequest(requestId), receipt);
  assert.deepEqual(reopened.updateRolePolicy(input, context, { includeOutcome: true }), primaryOutcome);
  assert.equal(reopenedApprovals, 0);
  assert.deepEqual(reopened.events().items, events);
  close(reopened);

  const database = new DatabaseSync(dbPath, { readOnly: true });
  try {
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM events').get().count, setupEvents.length + 1);
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM receipts').get().count, 3);
    assert.equal(JSON.parse(database.prepare('SELECT value FROM meta WHERE key=?').get('ledger').value).seq,
      claimed.eventSeq + 1);
  } finally {
    database.close();
  }
  // Retirement cannot turn a retry into a fresh granted action, even at expiry.
  const expires = Date.parse(receipt.expiresAt);
  assert.equal(expires - Date.parse(receipt.at), 24 * 60 * 60 * 1000);
  let now = expires - 1;
  const aged = open({ now: () => now, authorize: () => { reopenedApprovals++; return true; } });
  assert.deepEqual(aged.updateRolePolicy(input, context, { includeOutcome: true }), primaryOutcome);
  now = expires;
  const proof = aged.getRequestEvidence(requestId);
  assert.equal(proof.receipt, null);
  assert.equal(proof.journalChecked, true);
  assert.equal(proof.committed.source, 'event');
  assert.equal(proof.committed.digest, receipt.digest);
  assert.throws(() => aged.updateRolePolicy(input, context), error =>
    error.code === 'ALREADY_COMMITTED' && error.details.currentRevision === changed.header.revision &&
    error.details.committed.eventSeq === policyEvent.seq && error.details.replayed === false);
  assert.throws(() => aged.updateRolePolicy({ ...input, upsert: [{ id: 'ops', capacity: 3 }] }, context),
    { code: 'REQUEST_ID_CONFLICT' });
  assert.equal(reopenedApprovals, 0);
  assert.deepEqual(aged.events().items, events);
  assert.deepEqual(aged.getRolePolicy(), changed);
  close(aged);
  assert.equal(handles.size, 0, 'All Store connections are closed before fixture cleanup.');
});
