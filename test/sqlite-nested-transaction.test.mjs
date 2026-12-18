import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSqliteClient } from '../src/sqlite-client.mjs';

const PROJECT = 'sqlite-nested-transaction-fixture';
const AT = '2026-12-10T16:00:00.000Z';
const RESOURCE = 'fixture-resource';
const ACTOR = {
  name: 'SQLite nested transaction fixture',
  role: null,
  sessionUuid: 'c2f856ef-017a-4cd4-a603-d6b2c3a3b937',
};

function fixture(t) {
  const parent = fileURLToPath(new URL('../fixtures/', import.meta.url));
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, 'sqlite-nested-'));
  const dbPath = join(directory, 'coordination.sqlite');
  const clients = [];
  t.after(() => {
    const failures = [];
    for (const client of clients) {
      try { client.close(); } catch (error) { failures.push(error); }
    }
    try { rmSync(directory, { recursive: true, force: true }); }
    catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'SQLite fixture cleanup failed.');
  });
  const open = () => {
    const client = createSqliteClient({ dbPath, projectId: PROJECT, now: () => Date.parse(AT) });
    clients.push(client);
    return client;
  };
  const client = open();
  client.call('init');
  assert.equal(readFileSync(dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  return { client, open };
}

// Trusted Store planner envelope, following sqlite-store.test.mjs.
// Only the public client writes the database. Every request object's keys,
// including ACTOR and input, are in canonical lexical order.
function command(snapshot, requestId) {
  const id = 'task-one';
  const task = {
    id, projectId: PROJECT, revision: 1, state: 'open', priority: 2,
    title: 'Retained \u03a9 task',
    acceptance: { type: 'manual', description: 'Preserve exact fixture history.' },
    source: 'fixture://original', role: null, resource: RESOURCE, dependencies: [],
    assignmentGeneration: 0, assignment: null, comments: [], run: null, runHistory: [],
    lastConfirmed: null, lastVerified: null, evidence: null, authorAcceptance: null,
    blocker: null, nextAction: '', createdAt: AT, updatedAt: AT,
  };
  const request = {
    actor: ACTOR, assignmentId: null, expectedRevision: null,
    input: { id, nextAction: task.nextAction, title: task.title },
    operation: 'create', projectId: PROJECT, targetId: null,
  };
  const requestCanonical = JSON.stringify(request);
  const digest = createHash('sha256').update(requestCanonical).digest('hex');
  const eventSeq = snapshot.ledger.seq + 1;
  const result = { task, eventSeq, requestId };
  return {
    expectedLedger: structuredClone(snapshot.ledger),
    target: { id, expectedNativeRevision: null, task },
    readGuards: [],
    resourceChanges: [{
      resourceId: RESOURCE, expectedNativeRevision: null,
      record: { resourceId: RESOURCE, taskId: null, assignmentId: null,
        expiresAt: null, runId: null, runState: null },
    }],
    event: {
      seq: eventSeq, id: randomUUID(), projectId: PROJECT, taskId: id, action: 'create',
      at: AT, actor: ACTOR, beforeRevision: 0, afterRevision: 1,
      details: { requestId, stateBefore: null, stateAfter: 'open',
        assignmentBefore: null, assignmentAfter: null },
    },
    receipt: { requestId, digest, operation: 'create', at: AT, requestCanonical, result },
  };
}

function shortResult(input) {
  return {
    requestId: input.receipt.requestId, digest: input.receipt.digest, operation: 'create',
    actorId: ACTOR.sessionUuid, projectId: PROJECT,
    target: { kind: 'task', id: input.target.id }, at: AT,
    expiresAt: '2026-12-11T16:00:00.000Z', revision: 1,
    eventSeq: input.event.seq, result: { state: 'open' },
  };
}

function observe(client, input) {
  return {
    exported: client.call('export'),
    receipt: client.call('getRequest', { requestId: input.receipt.requestId }).receipt,
    events: client.call('events', { taskId: input.target.id }).events,
  };
}

function outcome(t, f, input, counters, staged, result, error) {
  const after = observe(f.client, input);
  f.client.close();
  const reopened = observe(f.open(), input);
  t.diagnostic(JSON.stringify({
    callbacks: counters, errorCode: error?.code ?? null, returnedType: typeof result,
    stagedWrite: staged?.replayed === false,
    tasksAfter: after.exported.tasks.length, resourcesAfter: after.exported.resources.length,
    eventsAfter: after.events.length, receiptVisible: after.receipt !== null,
    receiptAfterReopen: reopened.receipt !== null,
  }));
  return { after, reopened };
}

test('direct Promise-returning transaction refuses ASYNC_HOOK and rolls back all state', t => {
  const f = fixture(t);
  const input = command(f.client.call('snapshot'), 'direct-promise');
  const before = observe(f.client, input);
  const counters = { outer: 0 };
  let staged, result, error;
  try {
    result = f.client.transaction(() => {
      counters.outer++;
      staged = f.client.call('commit', input);
      return Promise.resolve('not-a-synchronous-result');
    });
  } catch (cause) { error = cause; }
  const { after, reopened } = outcome(t, f, input, counters, staged, result, error);
  assert.equal(error?.code, 'ASYNC_HOOK');
  assert.deepEqual(counters, { outer: 1 });
  assert.equal(staged?.replayed, false);
  assert.deepEqual(after, before, 'Task, resource, ledger, event and receipt must all roll back.');
  assert.deepEqual(reopened, before, 'Rollback must survive closing and reopening the SQLite file.');
});

test('synchronous nested transaction runs each callback once and persists the whole command', t => {
  const f = fixture(t);
  const input = command(f.client.call('snapshot'), 'synchronous-nested');
  const before = observe(f.client, input);
  const counters = { outer: 0, inner: 0 };
  let staged, result, error;
  try {
    result = f.client.transaction(() => {
      counters.outer++;
      return f.client.transaction(() => {
        counters.inner++;
        staged = f.client.call('commit', input);
        return staged;
      });
    });
  } catch (cause) { error = cause; }
  const { after, reopened } = outcome(t, f, input, counters, staged, result, error);
  assert.equal(error, undefined);
  assert.deepEqual(counters, { outer: 1, inner: 1 });
  assert.equal(result?.replayed, false);
  const expectedShort = shortResult(input);
  assert.deepEqual(result.result, expectedShort);
  const receipt = {
    requestId: input.receipt.requestId, digest: input.receipt.digest,
    operation: input.receipt.operation, at: input.receipt.at,
    expiresAt: expectedShort.expiresAt, result: expectedShort,
  };
  assert.deepEqual(after, {
    exported: {
      ...before.exported,
      format: 'shift.sqlite-export.v5',
      tasks: [{ nativeRevision: '1', task: input.target.task }],
      resources: [{ resourceId: RESOURCE, nativeRevision: '1', record: input.resourceChanges[0].record }],
      ledger: { seq: 1, nativeRevision: '2' },
      events: [input.event],
      requestEvents: [{
        requestId: input.receipt.requestId,
        digest: createHash('sha256').update(input.receipt.requestCanonical).digest('hex'),
        operation: 'create', actorId: ACTOR.sessionUuid, at: AT, eventSeq: input.event.seq,
      }],
      receipts: [expectedShort],
    },
    receipt,
    events: [input.event],
  });
  assert.deepEqual(reopened, after, 'The successful command must be durable across close/reopen.');
});

test('nested Promise cannot hide behind an ordinary outer return or commit staged state', t => {
  const f = fixture(t);
  const input = command(f.client.call('snapshot'), 'nested-promise');
  const before = observe(f.client, input);
  const counters = { outer: 0, inner: 0 };
  let staged, result, error;
  try {
    result = f.client.transaction(() => {
      counters.outer++;
      f.client.transaction(() => {
        counters.inner++;
        staged = f.client.call('commit', input);
        return Promise.resolve('hidden-nested-result');
      });
      return 'ordinary-outer-result';
    });
  } catch (cause) { error = cause; }
  const { after, reopened } = outcome(t, f, input, counters, staged, result, error);
  assert.equal(error?.code, 'ASYNC_HOOK');
  assert.deepEqual(counters, { outer: 1, inner: 1 });
  assert.equal(staged?.replayed, false);
  assert.deepEqual(after, before, 'An invalid nested callback must roll back the entire outer transaction.');
  assert.deepEqual(reopened, before, 'No staged task, resource, event or receipt may survive reopening.');
});
