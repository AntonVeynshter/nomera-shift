import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { importStore } from '../src/sqlite-import.mjs';
import { openStore, readTaskInventory } from '../src/store.mjs';

const legacy = JSON.parse(readFileSync(new URL('./fixtures/beads-export-v1.json', import.meta.url), 'utf8'));

test('an off-page eventless renewal invalidates migrated inventory cursors; replay and refusal do not', t => {
  const dir = mkdtempSync(join(tmpdir(), 'shift-migrated-cursor-'));
  let now = Date.parse(legacy.events.at(-1).at) + 1000;
  const options = { dbPath: join(dir, 'tasks.sqlite'), projectId: legacy.projectId, now: () => now };
  const client = createSqliteClient(options);
  let writer;
  t.after(() => {
    try { writer?.close(); } finally {
      try { client.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  });
  assert.equal(importStore({ ...options, client, data: legacy }).imported, true);
  writer = openStore({ ...options, initialize: false, authorize: () => true });
  const id = 'fixture-legacy-task-a', task = writer.getTask(id), actor = task.assignment.holder;
  assert.equal(task.assignment.renewalNumber, 0);
  assert.equal(Object.hasOwn(legacy.tasks.find(row => row.task.id === id).task.assignment, 'renewalNumber'), false);

  // Place the imported live assignment on page two. Read through independent
  // public connections: both the complete record and the bounded metadata.
  const prefix = 'fixture-legacy-task-';
  writer.createTask({ id: prefix + '0', title: 'First page', acceptance: 'The first card stays unchanged.' },
    { actor, requestId: 'cursor-first' });
  const page = (metadataOnly, previous) => readTaskInventory(options, {
    literal: prefix, limit: 1,
    ...(previous ? { offset: previous.nextOffset, snapshotId: previous.snapshotId } : {}),
  }, { metadataOnly });
  const modes = [false, true];
  const first = modes.map(metadataOnly => page(metadataOnly));
  for (const [i, metadataOnly] of modes.entries()) {
    assert.equal(first[i].nextOffset, 1);
    assert.equal(first[i].tasks[0].id, prefix + '0');
    const next = page(metadataOnly, first[i]);
    assert.equal(next.tasks[0].id, id);
    assert.equal(next.tasks[0].assignment.renewalNumber, 0);
  }

  const before = client.call('export');
  const context = { requestId: 'cursor-renew', actor, expectedRevision: task.revision,
    assignmentId: task.assignment.id, assignmentGeneration: task.assignmentGeneration,
    expectedRenewalNumber: task.assignment.renewalNumber };
  const input = { progress: 'Second page inspected', evidence: 'fixture:renewed', nextAction: 'Read again' };
  now += 1000;
  const receipt = writer.renewTask(id, input, context);
  assert.equal(receipt.eventSeq, null);
  assert.equal(receipt.revision, task.revision);
  assert.equal(receipt.result.renewalNumber, 1);
  const after = client.call('export');
  assert.deepEqual(after.events, before.events);
  assert.equal(after.ledger.seq, before.ledger.seq);
  assert.equal(BigInt(after.ledger.nativeRevision), BigInt(before.ledger.nativeRevision) + 1n);

  const fresh = modes.map(metadataOnly => page(metadataOnly));
  for (const [i, metadataOnly] of modes.entries()) {
    assert.throws(() => page(metadataOnly, first[i]), { code: 'INVENTORY_SNAPSHOT_CHANGED' });
    assert.equal(fresh[i].authorityId, first[i].authorityId);
    assert.notEqual(fresh[i].snapshotId, first[i].snapshotId);
    assert.deepEqual(fresh[i].tasks, first[i].tasks);
    const [renewed] = page(metadataOnly, fresh[i]).tasks;
    assert.equal(renewed.id, id);
    assert.equal(renewed.revision, task.revision);
    assert.equal(renewed.assignment.id, task.assignment.id);
    assert.equal(renewed.assignment.generation, task.assignment.generation);
    assert.equal(renewed.assignment.renewalNumber, 1);
    assert.equal(renewed.assignment.expiresAt, receipt.result.expiresAt);
    if (!metadataOnly) assert.deepEqual(renewed, writer.getTask(id));
  }

  now += 1000;
  const replay = writer.renewTask(id, input, context, {
    includeOutcome: true, outcomeContext: { priorDispatch: 'uncertain' },
  });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, receipt);
  assert.throws(() => writer.renewTask(id, input, { ...context, requestId: 'cursor-stale' },
    { outcomeContext: { priorDispatch: 'none' } }), { code: 'RENEWAL_CONFLICT' });
  assert.deepEqual(client.call('export'), after);
  for (const [i, metadataOnly] of modes.entries()) {
    assert.deepEqual(page(metadataOnly), fresh[i]);
    assert.equal(page(metadataOnly, fresh[i]).tasks[0].assignment.renewalNumber, 1);
  }
});
