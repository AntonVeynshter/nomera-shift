import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

// These clocks pin the existing fixture; its original request bytes/times never change.
export const LIVE_IMPORT_TIME = '2026-12-10T15:25:07.000Z';
export const FIRST_EXPIRY_TIME = '2026-12-11T15:25:02.816Z';
export const ALL_EXPIRED_TIME = '2026-12-11T15:25:06.327Z';

// Explicit historical outcomes, not today's task and not the production compactor.
const results = {
  'fixture-create-a': { state: 'open' },
  'fixture-claim-a': {
    state: 'in_progress',
    assignmentId: '6ef99768-75b7-438d-b14a-2a0410120f0a',
    assignmentGeneration: 1,
    expiresAt: '2026-12-10T16:25:03.487Z',
  },
  'fixture-comment-a': {
    state: 'in_progress', commentId: 'e30dc9d1-65c5-4e49-8e97-a7cd4ce53075',
  },
  'fixture-wait-a': { state: 'waiting', runId: 'fixture-run-a' },
  'fixture-resume-a': { state: 'in_progress', runId: 'fixture-run-a' },
  'fixture-create-b': { state: 'open' },
};

const liveIds = {
  [LIVE_IMPORT_TIME]: Object.keys(results),
  [FIRST_EXPIRY_TIME]: Object.keys(results).filter(id => id !== 'fixture-create-a'),
  [ALL_EXPIRED_TIME]: [],
};

function sameRows(actual, expected, key, field) {
  assert.equal(actual.length, expected.length, field + ' count');
  const rows = new Map(actual.map(row => [key(row), row]));
  assert.equal(rows.size, expected.length, field + ' unique identities');
  for (const row of expected) assert.deepEqual(rows.get(key(row)), row, field + ': ' + key(row));
}

/** Independent fixture oracle; imports no production migration/receipt helper. */
export function assertMigratedLegacyFixture(actual, original, nowUtc) {
  assert.equal(original.format, 'shift.sqlite-export.v1');
  assert.equal(original.projectId, 'fixture-legacy-beads-export-v1');
  assert.ok(Object.hasOwn(liveIds, nowUtc), 'Use one of the fixed fixture clocks.');
  assert.equal(actual.format, 'shift.sqlite-export.v5');
  assert.equal(actual.projectId, original.projectId);
  assert.deepEqual(actual.ledger, original.ledger);
  assert.deepEqual(actual.events, original.events, 'Every original event, actor, time and revision survives.');
  assert.deepEqual(actual.rolePolicy, { projectId: original.projectId, header: null, roles: [] });

  const tasks = structuredClone(original.tasks);
  const assigned = tasks.find(row => row.task.id === 'fixture-legacy-task-a');
  const vacant = tasks.find(row => row.task.id === 'fixture-legacy-task-b');
  assert.equal(Object.hasOwn(assigned.task.assignment, 'renewalNumber'), false);
  assigned.task.assignment.renewalNumber = 0; // The sole approved legacy task addition.
  assert.equal(vacant.task.assignment, null);
  sameRows(actual.tasks, tasks, row => row.task.id, 'tasks with complete history/native revisions');
  sameRows(actual.resources, original.resources, row => row.resourceId, 'resources');

  const originals = new Map(original.receipts.map(receipt => [receipt.requestId, receipt]));
  assert.deepEqual([...originals.keys()].sort(), Object.keys(results).sort());
  for (const receipt of original.receipts) {
    assert.deepEqual(JSON.parse(receipt.requestCanonical), receipt.request);
    assert.equal(createHash('sha256').update(receipt.requestCanonical, 'utf8').digest('hex'), receipt.digest,
      'The original canonical request keeps its original digest.');
  }
  const evidence = original.events.map(event => {
    const receipt = originals.get(event.details.requestId);
    assert.equal(receipt.result.eventSeq, event.seq);
    return {
      requestId: receipt.requestId, digest: receipt.digest, operation: receipt.operation,
      actorId: receipt.request.actor.sessionUuid, at: receipt.at, eventSeq: event.seq,
    };
  });
  assert.deepEqual(actual.requestEvents, evidence, 'Permanent fingerprints survive receipt expiry.');

  const receipts = liveIds[nowUtc].map(requestId => {
    const originalReceipt = originals.get(requestId);
    const task = originalReceipt.result.task;
    return {
      requestId, digest: originalReceipt.digest, operation: originalReceipt.operation,
      actorId: originalReceipt.request.actor.sessionUuid, projectId: original.projectId,
      target: { kind: 'task', id: task.id }, at: originalReceipt.at,
      expiresAt: new Date(Date.parse(originalReceipt.at) + 24 * 60 * 60 * 1000).toISOString(),
      revision: task.revision, eventSeq: originalReceipt.result.eventSeq,
      result: results[requestId],
    };
  });
  sameRows(actual.receipts, receipts, row => row.requestId, 'live short receipts with historical outcomes');
  for (const receipt of actual.receipts) {
    assert.ok(Date.parse(nowUtc) < Date.parse(receipt.expiresAt), 'Expiry is exclusive, independent of task state.');
    assert.ok(Buffer.byteLength(JSON.stringify(receipt), 'utf8') <= 2048, 'Common IDs fit the 2 KiB limit.');
  }
}
