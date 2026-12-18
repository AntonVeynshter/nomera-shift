// Independent M03 current-live-holder boundary on exact published 8ae.
// Synthetic incomplete portable metadata; no live project state is modified.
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
const context = (actor, task) => ({ requestId: randomUUID(), actor,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}) });

const renewalContext = (actor, task, extra = {}) => ({
  ...context(actor, task), expectedRenewalNumber: task.assignment.renewalNumber, ...extra,
});

function committedTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false, 'The committed reply is a short receipt.');
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function fixture(t, expiry) {
  const directory = mkdtempSync(join(tmpdir(), 'granit-expiry-held-'));
  const sourcePath = join(directory, 'source.sqlite'), dbPath = join(directory, 'received.sqlite');
  const projectId = 'granit-expiry-held';
  const holder = { sessionUuid: randomUUID(), name: 'Retained holder' };
  const handles = new Set();
  t.after(() => {
    const errors = [];
    for (const handle of handles) { try { handle.close(); } catch (error) { errors.push(error); } }
    try { rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Held-expiry fixture cleanup failed.');
  });
  let now = NOW, authorized = true;
  const common = { projectId, leaseMs: LEASE, rolePolicies: { [ROLE]: { capacity: 1 } },
    authorize: () => authorized, now: () => now };
  const source = openStore({ ...common, dbPath: sourcePath, initialize: true });
  handles.add(source);
  const created = committedTask(source, source.createTask({ id: 'retained-task', title: 'Retained incomplete assignment',
    role: ROLE, acceptance: 'Only a definitely live current assignment authorizes renewal.' }, context(holder)));
  const held = committedTask(source, source.claimTask(created.id, {}, context(holder, created)));
  source.close(); handles.delete(source);
  const exporter = createSqliteClient({ dbPath: sourcePath, projectId });
  let document;
  try { document = exporter.call('export'); } finally { exporter.close(); }
  const receiptsBefore = structuredClone(document.receipts);
  if (['missing', 'invalid', 'impossible-calendar'].includes(expiry)) {
    const cards = document.tasks.map(entry => entry.task);
    for (const card of cards) if (card.assignment?.id === held.assignment.id) {
      if (expiry === 'missing') delete card.assignment.expiresAt;
      else card.assignment.expiresAt = expiry === 'impossible-calendar'
        ? '2034-02-31T12:00:00.000Z' : 'not-a-date';
    }
  }
  assert.deepEqual(document.receipts, receiptsBefore, 'Editing retained task metadata cannot rewrite immutable short receipts.');
  assert.deepEqual(importStore({ dbPath, projectId, data: document }), { projectId, imported: true });
  assert.equal(readFileSync(dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  now = expiry === 'valid-expired' ? NOW + LEASE + 1 : NOW + 1;
  const store = openStore({ ...common, dbPath });
  handles.add(store);
  const task = store.getTask(held.id);
  assert.equal(task.assignment.id, held.assignment.id);
  assert.equal(task.assignmentGeneration, held.assignmentGeneration);
  return { store, holder, task, now, advance: amount => { now += amount; }, deny: () => { authorized = false; } };
}

const renewal = () => ({ progress: 'Retained progress observation', evidence: 'fixture://held-expiry-progress' });

function refuseWithoutEffects(t, f, expectedCode) {
  const request = renewalContext(f.holder, f.task), input = renewal();
  const events = f.store.events({ limit: 100 }).items;
  let result, error;
  // This retained request was just generated and has never been dispatched.
  try { result = f.store.renewTask(f.task.id, input, request,
    { outcomeContext: { priorDispatch: 'none' } }); } catch (cause) { error = cause; }
  const after = f.store.getTask(f.task.id), afterEvents = f.store.events({ limit: 100 }).items;
  const receipt = f.store.getRequest(request.requestId);
  t.diagnostic(JSON.stringify({ case: t.name, actualCode: error?.code ?? null,
    beforeExpiry: f.task.assignment.expiresAt ?? null, afterExpiry: after.assignment?.expiresAt ?? null,
    beforeRevision: f.task.revision, afterRevision: after.revision,
    generationBefore: f.task.assignmentGeneration, generationAfter: after.assignmentGeneration,
    eventDelta: afterEvents.length - events.length, hasReceipt: receipt !== null,
    returnedRequest: result?.requestId ?? null }));
  assert.ok(error instanceof StoreError && typeof error.code === 'string' && error.details?.indeterminate !== true,
    'Unknown or expired assignment must cause a definite refusal, not become a renewed live lease.');
  if (expectedCode) assert.equal(error.code, expectedCode);
  assert.deepEqual(after, f.task);
  assert.deepEqual(afterEvents, events);
  assert.equal(receipt, null);
}

for (const expiry of ['missing', 'invalid']) {
  test('current holder cannot renew an imported assignment with ' + expiry + ' expiry', t => {
    const f = fixture(t, expiry);
    const row = summarizeRoles([f.task], [{ id: ROLE, capacity: 1 }], { now: f.now })[0];
    assert.equal(row.unknownAssignments, 1);
    assert.equal(row.availableSlots, null);
    refuseWithoutEffects(t, f);
  });
}

test('impossible calendar expiry cannot authorize a holder renewal or write a receipt', t => {
  refuseWithoutEffects(t, fixture(t, 'impossible-calendar'), 'ASSIGNMENT_EXPIRY_UNKNOWN');
});

test('a genuinely expired imported assignment still refuses holder renewal', t => {
  refuseWithoutEffects(t, fixture(t, 'valid-expired'), 'ASSIGNMENT_EXPIRED');
});

test('a genuinely live imported assignment renews once and replays historically after expiry and denial', t => {
  const f = fixture(t, 'valid-live');
  const input = renewal(), request = renewalContext(f.holder, f.task);
  const events = f.store.events({ limit: 100 }).items;
  const result = f.store.renewTask(f.task.id, input, request);
  const renewed = committedTask(f.store, result);
  assert.equal(result.operation, 'renew');
  assert.equal(result.eventSeq, null);
  assert.equal(result.result.renewalNumber, f.task.assignment.renewalNumber + 1);
  assert.equal(result.result.renewalNumber, renewed.assignment.renewalNumber);
  assert.equal(result.result.expiresAt, renewed.assignment.expiresAt);
  assert.equal(renewed.revision, f.task.revision);
  assert.equal(renewed.assignment.id, f.task.assignment.id);
  assert.equal(renewed.assignmentGeneration, f.task.assignmentGeneration);
  assert.deepEqual(renewed.assignment.holder, f.task.assignment.holder);
  assert.equal(Date.parse(renewed.assignment.expiresAt), f.now + LEASE);
  assert.deepEqual(renewed.run, f.task.run);
  assert.deepEqual(renewed.runHistory, f.task.runHistory);
  assert.deepEqual(f.store.events({ limit: 100 }).items, events);
  const receipt = f.store.getRequest(request.requestId), committedEvents = f.store.events({ limit: 100 }).items;
  assert.deepEqual(receipt.result, result);
  f.advance(2 * LEASE); f.deny();
  assert.deepEqual(f.store.renewTask(f.task.id, input, request), result);
  assert.deepEqual(f.store.getTask(f.task.id), renewed);
  assert.deepEqual(f.store.events({ limit: 100 }).items, committedEvents);
  assert.deepEqual(f.store.getRequest(request.requestId), receipt);
});
