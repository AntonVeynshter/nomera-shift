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
      else card.assignment.expiresAt = 'not-a-date';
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

for (const expiry of ['missing', 'invalid']) {
  test('next-task does not advertise imported ' + expiry + ' expiry as expired work', t => {
    const f = fixture(t, expiry);
    assert.equal(roleRow(f).unknownAssignments, 1);
    const before = f.store.getTask(f.task.id);
    const events = f.store.events({ limit: 100 }).items;
    const candidate = f.store.nextTask({ includeExpired: true, actor: f.recipient });
    assert.deepEqual(f.store.getTask(f.task.id), before);
    assert.deepEqual(f.store.events({ limit: 100 }).items, events);
    t.diagnostic(JSON.stringify({
      expiry, offeredId: candidate?.id ?? null, unknownId: f.task.id,
      offeredReason: candidate?.selectionReason ?? null,
    }));
    assert.equal(candidate, null, 'Unknown lease expiry cannot be advertised as an actionable expired takeover.');
  });
}

test('next-task advertises a genuinely expired imported assignment without claiming it', t => {
  const f = fixture(t, 'valid-expired');
  const before = f.store.getTask(f.task.id);
  const events = f.store.events({ limit: 100 }).items;
  const candidate = f.store.nextTask({ includeExpired: true, actor: f.recipient });
  assert.equal(candidate.id, f.task.id);
  assert.deepEqual(candidate.assignment, before.assignment);
  assert.deepEqual(f.store.getTask(f.task.id), before);
  assert.deepEqual(f.store.events({ limit: 100 }).items, events);
});
