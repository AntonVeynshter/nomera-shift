import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { encodeSqlString } from '../src/sqlite-utf8-strings.mjs';
import { canonicalJSON, readTaskHistoryPage } from '../src/store.mjs';

const PROJECT = 'sqlite-history-growth';
const ACTOR = { sessionUuid: '46a8eac2-079b-44c1-8c8a-945a186fa01c', name: 'History growth fixture', role: null };
const TASK_IDS = ['selected-history-task', 'other-active-task'];
const N = 128, OFFSET = 37, LIMIT = 7, RETURNED = 2;
const AT = '2026-12-10T12:00:00.000Z';
const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
const sha256 = value => createHash('sha256').update(value, 'utf8').digest('hex');
const clone = value => structuredClone(value);

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'shift-history-growth-')));
  const options = { dbPath: join(root, 'coordination.sqlite'), projectId: PROJECT,
    now: () => Date.parse(AT) };
  const client = createSqliteClient(options);
  t.after(() => {
    try { client.close(); }
    finally {
      rmSync(root, { recursive: true, force: true });
      assert.equal(existsSync(root), false);
      t.diagnostic('SQLITE_HISTORY_GROWTH_CLEANUP ' + JSON.stringify({ root, removed: true }));
    }
  });
  client.call('init');
  return { options, client };
}

function histories(taskId, count) {
  const text = taskId + ': complete historical body: ' + '\u03a9 '.repeat(400);
  return {
    comments: Array.from({ length: count }, (_, ordinal) => ({
      id: taskId + '-comment-' + String(ordinal).padStart(4, '0'),
      kind: 'question', createdAt: AT, actor: ACTOR, text,
      readBy: [], resolution: null,
      extension: { ordinal, retained: [null, false, '\u03a9'], tail: 'end of complete comment' },
    })),
    runHistory: Array.from({ length: count }, (_, ordinal) => ({
      runId: taskId + '-run-' + String(ordinal).padStart(4, '0'),
      state: 'completed', archivedAt: AT,
      receiptRef: 'fixture://history/' + taskId + '/' + String(ordinal).padStart(4, '0'),
      verification: { text, passed: true, extension: { ordinal, tail: 'end of complete run' } },
    })),
  };
}

// A trusted planner fixture uses the real engine commit, with its ledger/target
// fences, original canonical request, event and immutable result. Setup is not
// part of the observed page read; no SQL rows or responses are fabricated.
function writeHistories(client, id, count) {
  const snapshot = client.call('snapshot', { projection: 'policy' });
  const previous = snapshot.tasks.find(entry => entry.task.id === id);
  const old = previous?.task;
  const seq = snapshot.ledger.seq + 1;
  const at = new Date(Date.parse(AT) + seq * 1000).toISOString();
  const task = {
    id, projectId: PROJECT, revision: old ? old.revision + 1 : 1,
    title: 'Active card with detached history', state: 'open', priority: 2,
    role: null, resource: null, dependencies: [],
    acceptance: { criterion: 'Keep complete history records.', requiresAuthorAcceptance: false },
    source: 'fixture://history-growth', assignmentGeneration: 0, assignment: null,
    ...histories(id, count), run: null, blocker: null, nextAction: '',
    lastConfirmed: null, lastVerified: null, evidence: null, authorAcceptance: null,
    createdAt: old?.createdAt ?? at, updatedAt: at,
  };
  const requestId = randomUUID(), operation = old ? 'comment' : 'create';
  const request = {
    projectId: PROJECT, operation, targetId: old ? id : null, actor: ACTOR,
    expectedRevision: old?.revision ?? null, assignmentId: null,
    input: { fixture: 'history-growth', id, count },
  };
  const requestCanonical = canonicalJSON(request);
  const result = { task, eventSeq: seq, requestId };
  const committed = client.call('commit', {
    expectedLedger: clone(snapshot.ledger),
    target: { id, expectedNativeRevision: previous?.nativeRevision ?? null, task },
    readGuards: [], resourceChanges: [],
    event: {
      seq, id: randomUUID(), projectId: PROJECT, taskId: id, action: operation, at, actor: ACTOR,
      beforeRevision: old?.revision ?? 0, afterRevision: task.revision,
      details: { requestId, stateBefore: old?.state ?? null, stateAfter: task.state,
        assignmentBefore: null, assignmentAfter: null },
    },
    receipt: { requestId, digest: sha256(requestCanonical), operation, at, requestCanonical, result },
  });
  assert.equal(committed.replayed, false);
  const expectedShort = {
    requestId, digest: sha256(requestCanonical), operation,
    actorId: ACTOR.sessionUuid, projectId: PROJECT, target: { kind: 'task', id },
    at, expiresAt: new Date(Date.parse(at) + 86400000).toISOString(),
    revision: task.revision, eventSeq: seq, result: { state: 'open' },
  };
  assert.deepEqual(committed.result, expectedShort);
  assert.ok(bytes(committed.result) <= 2048, 'Receipt size does not retain growing history bodies.');
  assert.deepEqual(client.call('getTask', { taskId: id }).task, task,
    'Full original history and unknown extensions remain in task storage.');
  const originalEvent = client.call('getRequestEvent', { requestId });
  assert.deepEqual(originalEvent.fingerprint, {
    requestId, digest: sha256(requestCanonical), operation, actorId: ACTOR.sessionUuid,
    projectId: PROJECT, target: { kind: 'task', id }, at, revision: task.revision,
    eventSeq: seq, source: 'event',
  });
  return task;
}

function population(f, count) {
  const active = f.client.call('snapshot', { projection: 'policy' }).tasks
    .map(({ task }) => [task.id, task.state, task.role, task.resource, task.assignment])
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  assert.equal(active.length, TASK_IDS.length);
  const db = new DatabaseSync(f.options.dbPath, { readOnly: true });
  try {
    assert.equal(db.prepare("SELECT value FROM meta WHERE key='schemaVersion'").get().value, '7');
    for (const table of ['task_comments', 'task_run_history']) {
      for (const id of TASK_IDS) {
        assert.equal(db.prepare('SELECT count(*) AS count FROM ' + table + ' WHERE task_id=?')
          .get(encodeSqlString(id)).count, count);
      }
    }
  } finally { db.close(); }
  return active;
}

// Count actual returned StatementSync rows, including numeric-only metadata.
// Observing only response bytes would miss fetch-all-metadata-then-slice.
// These measurements do not measure SQLite pages visited, latency or memory.
function observePage(operation) {
  const prepare = DatabaseSync.prototype.prepare;
  const trace = { metadata: [], bodies: [], rowCount: 0, textBytes: 0,
    metadataTextBytes: 0, bodyTextBytes: 0 };
  function record(sql, row) {
    if (row === undefined) return;
    trace.rowCount++;
    const textBytes = Object.values(row).reduce((sum, value) =>
      sum + (typeof value === 'string' ? Buffer.byteLength(value, 'utf8') : 0), 0);
    trace.textBytes += textBytes;
    const table = /\b(?:FROM|JOIN)\s*["\[\x60]?(task_comments|task_run_history)\b/i.exec(sql)?.[1];
    if (!table) return;
    const entry = { table, ...row };
    if (Object.hasOwn(row, 'json')) {
      trace.bodies.push(entry);
      trace.bodyTextBytes += textBytes;
    } else {
      trace.metadata.push(entry);
      trace.metadataTextBytes += textBytes;
    }
  }
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    const statement = Reflect.apply(prepare, this, [sql, ...args]);
    return new Proxy(statement, {
      get(target, property) {
        const member = Reflect.get(target, property, target);
        if (property === 'all') return (...parameters) => {
          const rows = Reflect.apply(member, target, parameters);
          for (const row of rows) record(sql, row);
          return rows;
        };
        if (property === 'get') return (...parameters) => {
          const row = Reflect.apply(member, target, parameters);
          record(sql, row);
          return row;
        };
        if (property === 'iterate') return function* (...parameters) {
          for (const row of Reflect.apply(member, target, parameters)) {
            record(sql, row);
            yield row;
          }
        };
        return typeof member === 'function' ? member.bind(target) : member;
      },
    });
  };
  let value, error;
  try { value = operation(); } catch (cause) { error = cause; }
  finally { DatabaseSync.prototype.prepare = prepare; }
  return { value, error, trace };
}

function expectedPage(cursor, task, kind) {
  return { ...cursor, items: task[kind].slice(OFFSET, OFFSET + RETURNED),
    offset: OFFSET, returned: RETURNED, nextOffset: OFFSET + RETURNED };
}

function checkPage(observed, cursor, task, kind, count, maxBytes) {
  assert.equal(observed.error, undefined);
  const expected = expectedPage(cursor, task, kind);
  assert.equal(cursor.total, count);
  assert.equal(cursor.taskId, task.id);
  assert.equal(cursor.taskRevision, task.revision);
  assert.equal(cursor.kind, kind);
  assert.deepEqual(observed.value, expected);
  assert.ok(bytes(observed.value) <= maxBytes);
  assert.ok(bytes({ ...expected, items: task[kind].slice(OFFSET, OFFSET + RETURNED + 1),
    returned: RETURNED + 1, nextOffset: OFFSET + RETURNED + 1 }) > maxBytes,
  'The fixed byte budget must admit two whole records but exclude the next record.');

  const table = kind === 'comments' ? 'task_comments' : 'task_run_history';
  const { metadata, bodies } = observed.trace;
  assert.ok(metadata.length <= LIMIT,
    'Even numeric length metadata must be bounded by the requested page, before JS slicing.');
  assert.ok(metadata.every(row => row.table === table
    && row.ordinal >= OFFSET && row.ordinal < OFFSET + LIMIT),
  'No history outside this task/kind page may be returned as child metadata.');
  assert.equal(bodies.length, RETURNED,
    'Fetch only the complete bodies admitted by the response budget.');
  assert.ok(bodies.every(row => row.table === table));
  assert.deepEqual(bodies.map(row => row.ordinal), [OFFSET, OFFSET + 1]);
  assert.deepEqual(bodies.map(row => row.json), expected.items.map(item => JSON.stringify(item)));
  assert.equal(observed.trace.bodyTextBytes,
    expected.items.reduce((sum, item) => sum + bytes(item), 0));
  return {
    metadataRows: metadata.length, bodyRows: bodies.length,
    metadataTextBytes: observed.trace.metadataTextBytes,
    bodyTextBytes: observed.trace.bodyTextBytes,
    allReturnedRows: observed.trace.rowCount, allReturnedTextBytes: observed.trace.textBytes,
  };
}

test('SQLite fixed history pages bound returned query work when history grows tenfold', t => {
  const f = fixture(t);
  const tasks = TASK_IDS.map(id => writeHistories(f.client, id, N));
  const activeBefore = population(f, N);
  const baselines = new Map();

  for (const kind of ['comments', 'runHistory']) {
    const cursor = readTaskHistoryPage(f.options, TASK_IDS[0], kind, { limit: 1 });
    const maxBytes = bytes(expectedPage(cursor, tasks[0], kind)) + 32;
    assert.ok(maxBytes >= 1024 && maxBytes < 65536);
    const observed = observePage(() => readTaskHistoryPage(f.options, TASK_IDS[0], kind, {
      offset: OFFSET, limit: LIMIT, maxBytes, snapshotId: cursor.snapshotId,
    }));
    const metrics = checkPage(observed, cursor, tasks[0], kind, N, maxBytes);
    baselines.set(kind, { cursor, maxBytes, metrics, items: observed.value.items });
    t.diagnostic('SQLITE_HISTORY_GROWTH ' + JSON.stringify({ count: N, kind, offset: OFFSET,
      limit: LIMIT, maxBytes, ...metrics }));
  }

  // Grow both histories on both existing cards: the same active set and the
  // selected records stay fixed while each physical history becomes tenfold.
  const grown = TASK_IDS.map(id => writeHistories(f.client, id, N * 10));
  assert.deepEqual(population(f, N * 10), activeBefore);

  for (const kind of ['comments', 'runHistory']) {
    const before = baselines.get(kind);
    const stale = observePage(() => readTaskHistoryPage(f.options, TASK_IDS[0], kind, {
      offset: OFFSET, limit: LIMIT, maxBytes: before.maxBytes, snapshotId: before.cursor.snapshotId,
    }));
    assert.equal(stale.error?.code, 'HISTORY_SNAPSHOT_CHANGED');
    assert.equal(stale.trace.metadata.length, 0);
    assert.equal(stale.trace.bodies.length, 0);

    const cursor = readTaskHistoryPage(f.options, TASK_IDS[0], kind, { limit: 1 });
    assert.notEqual(cursor.snapshotId, before.cursor.snapshotId);
    assert.equal(cursor.authorityId, before.cursor.authorityId);
    const observed = observePage(() => readTaskHistoryPage(f.options, TASK_IDS[0], kind, {
      offset: OFFSET, limit: LIMIT, maxBytes: before.maxBytes, snapshotId: cursor.snapshotId,
    }));
    const metrics = checkPage(observed, cursor, grown[0], kind, N * 10, before.maxBytes);
    assert.deepEqual(observed.value.items, before.items);
    assert.deepEqual(metrics, before.metrics,
      'Tenfold history growth must not increase rows or text returned for the same selected page.');
    t.diagnostic('SQLITE_HISTORY_GROWTH ' + JSON.stringify({ count: N * 10, kind, offset: OFFSET,
      limit: LIMIT, maxBytes: before.maxBytes, ...metrics }));
  }
});
