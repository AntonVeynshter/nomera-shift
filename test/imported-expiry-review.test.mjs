// Independent signed-M03 boundary review on published 8ae.
// Synthetic incomplete portable metadata is derived from actual Store create/claim
// and complete export history. No live project state or database is modified.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openStore, StoreError } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { importStore } from '../src/sqlite-import.mjs';
import { summarizeRoles } from '../src/roles.mjs';

const NOW = 2_000_000_000_000, LEASE = 10_000, ROLE = 'reviewer';
const actor = name => ({ sessionUuid: randomUUID(), name });
const context = (person, task) => ({
  requestId: randomUUID(), actor: person,
  ...(task ? { expectedRevision: task.revision,
    assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});
function committedTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function fixture(t, expiry) {
  const directory = mkdtempSync(join(tmpdir(), 'granit-imported-expiry-'));
  const sourcePath = join(directory, 'source.sqlite');
  const dbPath = join(directory, 'received.sqlite');
  const projectId = 'granit-imported-expiry';
  const holder = actor('Retained historical holder');
  const recipient = actor('New eligible holder');
  const handles = [];
  t.after(() => {
    const errors = [];
    for (const handle of handles) {
      try { handle.close(); } catch (error) { errors.push(error); }
    }
    try { rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Imported expiry fixture cleanup failed.');
  });
  const common = { projectId, leaseMs: LEASE, rolePolicies: { [ROLE]: { capacity: 1 } },
    authorize: () => true };
  const source = openStore({ ...common, dbPath: sourcePath, initialize: true, now: () => NOW });
  handles.push(source);
  const created = committedTask(source, source.createTask({
    id: 'historical-assignment', title: 'Preserve unknown historical ownership',
    role: ROLE, acceptance: 'Unknown assignment expiry is neither expired work nor a free role seat.',
  }, context(holder)));
  const held = committedTask(source, source.claimTask(created.id, {}, context(holder, created)));
  source.close();
  const exporter = createSqliteClient({ dbPath: sourcePath, projectId });
  let document;
  try { document = exporter.call('export'); } finally { exporter.close(); }
  const receiptsBefore = structuredClone(document.receipts);
  assert.equal(receiptsBefore.length, 2);
  if (expiry !== 'valid-expired') {
    // Change only the imported assignment, not the original 24-hour receipts.
    const cards = document.tasks.map(entry => entry.task);
    for (const card of cards) if (card.assignment?.id === held.assignment.id) {
      if (expiry === 'missing') delete card.assignment.expiresAt;
      else card.assignment.expiresAt = expiry === 'impossible-calendar'
        ? '2033-02-31T12:00:00.000Z' : 'not-a-date';
    }
  }
  assert.deepEqual(document.receipts, receiptsBefore);
  assert.deepEqual(importStore({ dbPath, projectId, data: document }), { projectId, imported: true });
  assert.equal(readFileSync(dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const now = expiry === 'valid-expired' ? NOW + LEASE + 1 : NOW + 1;
  const store = openStore({ ...common, dbPath, now: () => now });
  handles.push(store);
  for (const receipt of receiptsBefore) assert.deepEqual(store.getRequest(receipt.requestId).result, receipt);
  const task = store.getTask(held.id);
  assert.equal(task.assignment.id, held.assignment.id);
  assert.equal(task.assignmentGeneration, held.assignmentGeneration);
  return { store, holder, recipient, task, now, document };
}

function roleRow(f) {
  const rows = summarizeRoles([f.task], [{ id: ROLE, capacity: 1 }], { now: f.now });
  assert.ok(Array.isArray(rows));
  return rows.find(row => row.id === ROLE);
}

function mustRefuseWithoutEffects(t, f, task, request, operation) {
  const before = f.store.getTask(task.id);
  const original = f.store.getTask(f.task.id);
  const events = f.store.events({ limit: 100 }).items;
  let result, error;
  try { result = operation(); } catch (cause) { error = cause; }
  const after = f.store.getTask(task.id);
  const afterEvents = f.store.events({ limit: 100 }).items;
  const receipt = f.store.getRequest(request.requestId);
  t.diagnostic(JSON.stringify({
    case: t.name, actualCode: error?.code ?? null,
    returnedHolder: result ? after.assignment?.holder?.sessionUuid ?? null : null,
    beforeRevision: before.revision, afterRevision: after.revision,
    eventDelta: afterEvents.length - events.length, hasReceipt: receipt !== null,
  }));
  assert.ok(error instanceof StoreError && typeof error.code === 'string',
    'An unknown assignment must cause a definite domain refusal before any commit.');
  assert.deepEqual(after, before);
  assert.deepEqual(f.store.getTask(f.task.id), original);
  assert.deepEqual(afterEvents, events);
  assert.equal(receipt, null);
}

for (const expiry of ['missing', 'invalid', 'impossible-calendar']) {
  test('imported ' + expiry + ' expiry cannot authorize an expired takeover', t => {
    const f = fixture(t, expiry);
    const row = roleRow(f);
    assert.equal(row.unknownAssignments, 1);
    assert.equal(row.availableSlots, null);
    const request = context(f.recipient, f.task);
    mustRefuseWithoutEffects(t, f, f.task, request, () => f.store.takeoverTask(f.task.id, {
      reason: 'Do not infer an expired lease from unknown historical metadata.',
      nextAction: 'Reconcile retained assignment facts.',
    }, request));
  });

  test('imported ' + expiry + ' expiry cannot become a free capacity-one seat', t => {
    const f = fixture(t, expiry);
    const row = roleRow(f);
    assert.equal(row.unknownAssignments, 1);
    assert.equal(row.availableSlots, null);
    const fresh = committedTask(f.store, f.store.createTask({
      id: 'independent-task', title: 'Independent eligible task', role: ROLE,
      acceptance: 'Claim only a definitely available seat.',
    }, context(f.recipient)));
    const request = context(f.recipient, fresh);
    mustRefuseWithoutEffects(t, f, fresh, request,
      () => f.store.claimTask(fresh.id, {}, request));
  });
}

test('known expired imported assignment permits an authorized takeover', t => {
  const f = fixture(t, 'valid-expired');
  const row = roleRow(f);
  assert.equal(row.unknownAssignments, 0);
  assert.equal(row.expiredAssignments, 1);
  assert.equal(row.availableSlots, 1);
  const request = context(f.recipient, f.task);
  const result = f.store.takeoverTask(f.task.id, {
    reason: 'The retained lease has actually expired.', nextAction: 'Continue the retained task.',
  }, request);
  const successor = committedTask(f.store, result);
  assert.equal(successor.id, f.task.id);
  assert.equal(successor.assignment.id, result.result.assignmentId);
  assert.equal(successor.assignment.holder.sessionUuid, f.recipient.sessionUuid);
  assert.notEqual(successor.assignment.id, f.task.assignment.id);
  assert.equal(successor.assignmentGeneration, f.task.assignmentGeneration + 1);
  assert.deepEqual(successor.run, f.task.run);
  assert.deepEqual(f.store.getRequest(request.requestId).result, result);
});

test('known expired imported assignment leaves a capacity-one seat available', t => {
  const f = fixture(t, 'valid-expired');
  const fresh = committedTask(f.store, f.store.createTask({
    id: 'independent-task', title: 'Independent eligible task', role: ROLE,
    acceptance: 'Reuse a definitely expired role seat.',
  }, context(f.recipient)));
  const request = context(f.recipient, fresh);
  const result = f.store.claimTask(fresh.id, {}, request);
  const acquired = committedTask(f.store, result);
  assert.equal(acquired.id, fresh.id);
  assert.equal(acquired.assignment.id, result.result.assignmentId);
  assert.equal(acquired.assignment.holder.sessionUuid, f.recipient.sessionUuid);
  assert.deepEqual(f.store.getTask(f.task.id), f.task);
  assert.deepEqual(f.store.getRequest(request.requestId).result, result);
});
