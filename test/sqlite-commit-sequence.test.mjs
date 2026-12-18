import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { encodeSqlString } from '../src/sqlite-utf8-strings.mjs';
import { openStore } from '../src/store.mjs';
import { prepareTaskRecord, writeTaskRecord } from '../src/sqlite-task-records.mjs';
import { writeTaskProjection } from '../src/sqlite-projection.mjs';

const PROJECT = 'commit-sequence-fixture';
const ACTOR = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'Sequence fixture', role: null };
const AT = '2026-12-11T15:00:00.000Z';
const hash = value => createHash('sha256').update(value).digest('hex');
const code = expected => cause => cause?.code === expected;

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-commit-sequence-'));
  const dbPath = join(directory, 'authority.sqlite'), clients = [];
  function open() {
    const client = createSqliteClient({ dbPath, projectId: PROJECT, now: () => Date.parse(AT) });
    clients.push(client);
    return client;
  }
  t.after(() => {
    const failures = [];
    for (const client of clients.reverse()) {
      try { client.close(); } catch (cause) { failures.push(cause); }
    }
    if (failures.length) throw new AggregateError(failures, 'Owned sequence clients did not close.');
    rmSync(directory, { recursive: true, force: true });
  });
  const client = open();
  client.call('init');
  return { client, open, dbPath };
}

function freeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) freeze(nested);
    Object.freeze(value);
  }
  return value;
}

function inspect(dbPath, work, { readOnly = true } = {}) {
  const db = new DatabaseSync(dbPath, { readOnly });
  try { return work(db); } finally { db.close(); }
}

// These trusted engine plans exercise storage guards, not a second policy planner.
function command(view, id, requestId, options = {}) {
  const old = view.tasks.find(entry => entry.task.id === id);
  const value = old ? { ...structuredClone(old.task), revision: old.task.revision + 1 } : {
    id, projectId: PROJECT, revision: 1, state: 'open', priority: 2,
    acceptance: { type: 'manual', description: 'Preserve committed history and exact intent.' },
    source: 'fixture://commit-sequence', role: null, resource: null, dependencies: [],
    assignmentGeneration: 0, assignment: null, comments: [], run: null, runHistory: [],
    lastConfirmed: null, lastVerified: null, evidence: null, authorAcceptance: null,
    blocker: null, nextAction: '', createdAt: AT, updatedAt: AT,
  };
  value.title = options.title ?? requestId;
  if (options.dependencies) value.dependencies = options.dependencies;
  const operation = old ? 'edit' : 'create';
  const requestCanonical = JSON.stringify({
    projectId: PROJECT, operation, targetId: old ? id : null, actor: ACTOR,
    expectedRevision: old?.task.revision ?? null, assignmentId: null,
    input: { id, title: value.title, dependencies: value.dependencies },
  }, null, 1) + '\n';
  const seq = view.ledger.seq + 1;
  return {
    allocateEventSequence: true,
    expectedLedger: structuredClone(view.ledger),
    expectedPolicyRevision: view.rolePolicy.header?.revision ?? null,
    target: { id, expectedNativeRevision: old?.nativeRevision ?? null, task: value },
    readGuards: options.readGuards ?? [], resourceChanges: options.resourceChanges ?? [],
    event: { seq, id: 'event-' + requestId, projectId: PROJECT, taskId: id, action: operation, at: AT, actor: ACTOR,
      beforeRevision: old?.task.revision ?? 0, afterRevision: value.revision, details: { requestId } },
    receipt: { requestId, digest: hash(requestCanonical), operation, at: AT, requestCanonical,
      result: { task: value, eventSeq: seq, requestId } },
  };
}

function policyCommand(view, requestId) {
  const expectedPolicyRevision = view.rolePolicy.header?.revision ?? null;
  const header = {
    revision: (expectedPolicyRevision ?? 0) + 1, roleCount: 0,
    coordinatorSessionUuids: [], preparationClaimRoleIds: [],
  };
  const requestCanonical = JSON.stringify({ projectId: PROJECT, operation: 'role_policy_update', actor: ACTOR,
    expectedPolicyRevision, input: { upsert: [], remove: [] } });
  const eventSeq = view.ledger.seq + 1;
  return {
    allocateEventSequence: true, expectedLedger: view.ledger, expectedPolicyRevision, readGuards: [],
    policyChanges: { header, upsert: [], remove: [] },
    event: { seq: eventSeq, id: 'event-' + requestId, projectId: PROJECT, taskId: null, subjectKind: 'role_policy',
      action: 'role_policy_update', at: AT, actor: ACTOR, beforeRevision: expectedPolicyRevision,
      afterRevision: header.revision, details: { requestId } },
    receipt: { requestId, digest: hash(requestCanonical), operation: 'role_policy_update', at: AT,
      requestCanonical, result: { projectId: PROJECT, header, changed: [], removed: [], eventSeq, requestId } },
  };
}

// This oracle uses the original synthetic plan, not the production compactor.
function shortTaskResult(input, eventSeq) {
  return {
    requestId: input.receipt.requestId, digest: input.receipt.digest,
    operation: input.receipt.operation, actorId: ACTOR.sessionUuid, projectId: PROJECT,
    target: { kind: 'task', id: input.target.id }, at: input.receipt.at,
    expiresAt: new Date(Date.parse(input.receipt.at) + 86400000).toISOString(),
    revision: input.target.task.revision, eventSeq, result: { state: input.target.task.state },
  };
}

test('SQLite allocates disjoint prepared commits in writer order and replays the actual historical sequence', t => {
  const f = fixture(t), peer = f.open(), view = f.client.call('snapshot');
  const first = command(view, 'first', 'first-request');
  const second = command(view, 'second', 'second-request', { title: 'Literal "seq":1 and "eventSeq":1' });
  const nested = JSON.parse('{"seq":1,"eventSeq":1,"text":"\\\"seq\\\":1","__proto__":{"seq":1},"items":[{"seq":1}]}');
  second.event.details.nested = structuredClone(nested);
  second.receipt.result.nested = structuredClone(nested);
  Object.defineProperty(second.receipt.result, '__proto__', { enumerable: true, value: { eventSeq: 1 } });
  const before = JSON.stringify([first, second]);
  freeze(first); freeze(second);
  const invokeFirst = f.client.prepareCommit(first), invokeSecond = peer.prepareCommit(second);
  assert.equal(invokeFirst().result.eventSeq, 1);
  const committed = invokeSecond();
  assert.equal(committed.replayed, false);
  assert.equal(committed.result.eventSeq, 2);
  assert.deepEqual(committed.result, shortTaskResult(second, 2));
  assert.equal(Object.hasOwn(committed.result, 'nested'), false, 'Full result extensions are not durable receipt data.');
  assert.equal(Object.hasOwn(committed.result, '__proto__'), false);
  assert.equal(Object.getPrototypeOf(committed.result), Object.prototype);
  assert.equal(JSON.stringify([first, second]), before, 'The prepared input and original intent remain immutable.');
  const data = f.client.call('export');
  assert.equal(data.ledger.seq, 2);
  assert.equal(data.ledger.nativeRevision, '3');
  assert.deepEqual(data.events.map(event => [event.seq, event.taskId, event.details.requestId]),
    [[1, 'first', 'first-request'], [2, 'second', 'second-request']]);
  assert.deepEqual(data.events[1], { ...second.event, seq: 2 });
  assert.equal(data.receipts.length, 2);
  assert.deepEqual(data.tasks.find(row => row.task.id === 'second').task, second.target.task);
  inspect(f.dbPath, db => {
    const event = db.prepare('SELECT * FROM events WHERE request_id=?').get(encodeSqlString('second-request'));
    const receipt = db.prepare('SELECT * FROM receipts WHERE request_id=?').get(encodeSqlString('second-request'));
    assert.deepEqual({ ...event }, {
      seq: 2, task_id: 'second', request_id: 'second-request', subject_kind: 'task',
      digest: second.receipt.digest, operation: 'create', actor_id: ACTOR.sessionUuid,
      at: AT, json: JSON.stringify({ ...second.event, seq: 2 }),
    });
    assert.equal(hash(second.receipt.requestCanonical), event.digest, 'Permanent evidence keeps the original intent digest.');
    assert.deepEqual({ ...receipt }, {
      request_id: 'second-request', digest: second.receipt.digest,
      expires_ms: Date.parse(AT) + 86400000, json: JSON.stringify(shortTaskResult(second, 2)),
    });
    assert.deepEqual(JSON.parse(receipt.json), committed.result);
    assert.deepEqual(JSON.parse(event.json).details.nested, nested, 'Only the top-level event sequence changes.');
  });
  const later = command(f.client.call('snapshot'), 'second', 'later-edit');
  f.client.call('commit', later);
  const preserved = f.client.call('export');
  // Every old guard is now stale; an exact original receipt must still win.
  const replayInput = { ...second, expectedPolicyRevision: 999, validUntilMs: 0,
    readGuards: [{ id: 'missing-dependency', nativeRevision: '9' }] };
  const replay = peer.call('commit', replayInput);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, committed.result);
  assert.deepEqual(replay.receipt, committed.receipt);
  assert.deepEqual(invokeSecond(), replay);
  const changedIntent = { ...second, receipt: { ...second.receipt,
    requestCanonical: second.receipt.requestCanonical + ' ', digest: hash(second.receipt.requestCanonical + ' ') } };
  assert.throws(() => peer.call('commit', changedIntent), code('REQUEST_ID_CONFLICT'));
  assert.deepEqual(f.client.call('export'), preserved);
});

for (const [name, flag] of [['absent', undefined], ['false', false], ['truthy string', 'true']]) {
  test('SQLite retains strict ledger CAS when allocation is ' + name, t => {
    const f = fixture(t), view = f.client.call('snapshot');
    const pending = command(view, 'strict', 'strict-request');
    if (flag === undefined) delete pending.allocateEventSequence;
    else pending.allocateEventSequence = flag;
    const invoke = f.client.prepareCommit(pending);
    f.open().call('commit', command(view, 'peer', 'peer-request'));
    const before = f.client.call('export');
    assert.throws(invoke, code('CAS_CONFLICT'));
    assert.deepEqual(f.client.call('export'), before);
  });
}

test('SQLite task allocation does not relax the role-policy ledger guard', t => {
  const f = fixture(t), view = f.client.call('snapshot'), pending = policyCommand(view, 'policy-pending');
  f.open().call('commit', command(view, 'peer', 'peer-request'));
  const before = f.client.call('export');
  assert.throws(() => f.client.call('commitRolePolicy', pending), code('CAS_CONFLICT'));
  assert.deepEqual(f.client.call('export'), before);
});

test('SQLite allocated commits still reject an altered target', t => {
  const f = fixture(t);
  f.client.call('commit', command(f.client.call('snapshot'), 'target', 'seed'));
  const view = f.client.call('snapshot');
  const invoke = f.client.prepareCommit(command(view, 'target', 'stale-target'));
  f.open().call('commit', command(view, 'target', 'peer-edit'));
  const before = f.client.call('export');
  assert.throws(invoke, cause => cause?.code === 'CAS_CONFLICT' && cause.details?.id === 'target');
  assert.deepEqual(f.client.call('export'), before);
});

test('SQLite allocated commits still reject an altered dependency read guard', t => {
  const f = fixture(t);
  f.client.call('commit', command(f.client.call('snapshot'), 'dependency', 'seed'));
  const view = f.client.call('snapshot'), dependency = view.tasks[0];
  const invoke = f.client.prepareCommit(command(view, 'dependent', 'stale-dependency', {
    dependencies: ['dependency'], readGuards: [{ id: 'dependency', nativeRevision: dependency.nativeRevision }],
  }));
  f.open().call('commit', command(view, 'dependency', 'peer-edit'));
  const before = f.client.call('export');
  assert.throws(invoke, cause => cause?.code === 'CAS_CONFLICT' && cause.details?.id === 'dependency');
  assert.deepEqual(f.client.call('export'), before);
});

test('SQLite allocated commits still reject an altered resource CAS', t => {
  const f = fixture(t);
  const change = (expectedNativeRevision, owner) => ({ resourceId: 'shared', expectedNativeRevision,
    record: { resourceId: 'shared', owner } });
  f.client.call('commit', command(f.client.call('snapshot'), 'seed', 'seed-resource', {
    resourceChanges: [change(null, 'seed')],
  }));
  const view = f.client.call('snapshot'), revision = view.resources[0].nativeRevision;
  const invoke = f.client.prepareCommit(command(view, 'pending', 'stale-resource', {
    resourceChanges: [change(revision, 'pending')],
  }));
  f.open().call('commit', command(view, 'peer', 'peer-resource', {
    resourceChanges: [change(revision, 'peer')],
  }));
  const before = f.client.call('export');
  assert.throws(invoke, cause => cause?.code === 'CAS_CONFLICT' && cause.details?.id === 'shared');
  assert.deepEqual(f.client.call('export'), before);
});

test('SQLite allocated commits still reject a changed durable role policy and expired lease', t => {
  const f = fixture(t);
  f.client.call('commitRolePolicy', policyCommand(f.client.call('snapshot'), 'seed-policy'));
  const view = f.client.call('snapshot');
  const invoke = f.client.prepareCommit(command(view, 'pending', 'stale-policy'));
  f.open().call('commitRolePolicy', policyCommand(view, 'peer-policy'));
  const before = f.client.call('export');
  assert.throws(invoke, code('ROLE_POLICY_REVISION_CONFLICT'));
  const expired = { ...command(f.client.call('snapshot'), 'expired', 'expired-request'), validUntilMs: 0 };
  assert.throws(() => f.client.call('commit', expired), code('ASSIGNMENT_EXPIRED'));
  assert.deepEqual(f.client.call('export'), before);
});

test('SQLite allocation retains candidate and original-digest validation', t => {
  const f = fixture(t), input = command(f.client.call('snapshot'), 'invalid', 'invalid-request');
  const before = f.client.call('export');
  assert.throws(() => f.client.prepareCommit({ ...input, event: { ...input.event, seq: 2 } }), code('INVALID_INPUT'));
  assert.throws(() => f.client.prepareCommit({ ...input, receipt: { ...input.receipt, digest: '0'.repeat(64) } }),
    code('INVALID_INPUT'));
  assert.deepEqual(f.client.call('export'), before);
});

test('SQLite sequence exhaustion rolls back without a task, event, receipt or resource effect', t => {
  const f = fixture(t);
  const input = command(f.client.call('snapshot'), 'overflow', 'overflow-request', {
    resourceChanges: [{ resourceId: 'overflow-resource', expectedNativeRevision: null,
      record: { resourceId: 'overflow-resource', owner: 'overflow' } }],
  });
  const invoke = f.client.prepareCommit(freeze(input));
  // A direct owned fixture boundary is necessary; no safe event can follow MAX_SAFE_INTEGER.
  inspect(f.dbPath, db => db.prepare("UPDATE meta SET value=? WHERE key='ledger'")
    .run(JSON.stringify({ seq: Number.MAX_SAFE_INTEGER, nativeRevision: '9' })), { readOnly: false });
  const before = f.client.call('export');
  const exec = DatabaseSync.prototype.exec, endings = [];
  DatabaseSync.prototype.exec = function (sql, ...args) {
    const result = Reflect.apply(exec, this, [sql, ...args]);
    if (['BEGIN IMMEDIATE', 'COMMIT', 'ROLLBACK'].includes(sql)) endings.push({ sql, active: this.isTransaction });
    return result;
  };
  try { assert.throws(invoke, code('EVENT_SEQUENCE_EXHAUSTED')); }
  finally { DatabaseSync.prototype.exec = exec; }
  assert.deepEqual(endings, [{ sql: 'BEGIN IMMEDIATE', active: true }, { sql: 'ROLLBACK', active: false }]);
  assert.deepEqual(f.client.call('export'), before);
  assert.equal(f.client.call('getTask', { taskId: 'overflow' }).task, null);
  assert.equal(f.client.call('getRequest', { requestId: 'overflow-request' }).receipt, null);
});

for (const [coordinate, exhaustion] of [
  ['revision', 'REVISION_EXHAUSTED'], ['sequence', 'EVENT_SEQUENCE_EXHAUSTED'],
]) {
  test('at the final safe ' + coordinate + ' an eventless renewal still commits and replays', t => {
    const f = fixture(t), id = 'finite-coordinates';
    let now = Date.parse(AT);
    const settings = { dbPath: f.dbPath, projectId: PROJECT, now: () => now };
    const snapshot = () => f.client.call('export');
    const setup = openStore(settings);
    try {
      const created = setup.createTask({ id, title: 'Boundary', acceptance: 'Retain the latest progress.' },
        { actor: ACTOR, requestId: 'setup-create' });
      setup.claimTask(id, {}, { actor: ACTOR, requestId: 'setup-claim', expectedRevision: created.revision,
        assignmentId: null, assignmentGeneration: 0 });
    } finally { setup.close(); }

    // Only the numeric boundary is seeded in this disposable database. Let
    // the public Store itself perform the last representable event and all retries.
    const seed = snapshot(), limit = Number.MAX_SAFE_INTEGER;
    inspect(f.dbPath, db => {
      db.exec('BEGIN IMMEDIATE');
      if (coordinate === 'sequence') {
        db.prepare("UPDATE meta SET value=? WHERE key='ledger'")
          .run(JSON.stringify({ ...seed.ledger, seq: limit - 1 }));
      } else {
        const { task, nativeRevision } = seed.tasks.find(entry => entry.task.id === id);
        task.revision = limit - 1;
        writeTaskRecord(db, prepareTaskRecord(task), nativeRevision);
        writeTaskProjection(db, task, nativeRevision);
      }
      db.exec('COMMIT');
    }, { readOnly: false });

    const store = openStore(settings);
    const context = (task, requestId) => ({ actor: ACTOR, requestId, expectedRevision: task.revision,
      assignmentId: task.assignment.id, assignmentGeneration: task.assignment.generation });
    const note = { kind: 'note', text: 'The last representable event.' };
    try {
      const last = context(store.getTask(id), 'final-note');
      const committed = store.commentTask(id, note, last);
      const held = store.getTask(id), before = snapshot();
      assert.equal(coordinate === 'sequence' ? committed.eventSeq : committed.revision, limit);
      assert.equal(held.revision, committed.revision);
      assert.equal(before.ledger.seq, committed.eventSeq);
      assert.equal(before.events.at(-1).seq, committed.eventSeq);
      assert.equal(before.events.at(-1).details.requestId, last.requestId);
      const rejected = context(held, 'one-too-many');
      assert.throws(() => store.commentTask(id, note, rejected), code(exhaustion));
      assert.equal(store.getRequest(rejected.requestId), null);
      assert.deepEqual(snapshot(), before);

      now += 1000;
      const renewal = { ...context(held, 'progress'), expectedRenewalNumber: held.assignment.renewalNumber };
      const input = { progress: 'Verified.', evidence: 'fixture:limit' };
      const renewed = store.renewTask(id, input, renewal);
      assert.equal(renewed.eventSeq, null);
      assert.equal(renewed.revision, held.revision);
      assert.equal(renewed.result.renewalNumber, renewal.expectedRenewalNumber + 1);
      const after = snapshot();
      assert.equal(after.ledger.seq, before.ledger.seq);
      assert.deepEqual(after.events, before.events);
      assert.equal(after.receipts.length, before.receipts.length + 1);
      const current = store.getTask(id);
      assert.equal(current.assignment.id, held.assignment.id);
      assert.equal(current.assignment.renewalNumber, renewed.result.renewalNumber);
      assert.equal(current.assignment.progress, input.progress);
      assert.equal(current.assignment.expiresAt, renewed.result.expiresAt);
      assert.equal(current.revision, held.revision);
      now += 1000;
      assert.deepEqual(store.commentTask(id, note, last), committed);
      assert.deepEqual(store.renewTask(id, input, renewal), renewed);
      assert.deepEqual(snapshot(), after);
    } finally { store.close(); }
  });
}
