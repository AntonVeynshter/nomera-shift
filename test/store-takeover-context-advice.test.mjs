// Expired-assignment advice and the takeover that follows it must agree for
// retained (imported) assignments: an assignment no context can address is
// never advised, and one without an ID keeps an explicitly authorized way out.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store.mjs';
import { prepareTaskRecord, writeTaskRecord } from '../src/sqlite-task-records.mjs';
import { writeTaskProjection } from '../src/sqlite-projection.mjs';
import { encodeSqlString } from '../src/sqlite-utf8-strings.mjs';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-takeover-context-advice-'));
  const actor = { sessionUuid: randomUUID(), name: 'Successor', role: null };
  const prior = { sessionUuid: randomUUID(), name: 'Retained holder', role: null };
  let now = Date.UTC(2026, 11, 15, 9), sequence = 0, store;
  const ids = [], requests = [];
  const options = {
    adapter: 'sqlite', dbPath: join(directory, 'coordination.sqlite'),
    projectId: 'takeover-context-' + randomUUID(), initialize: true, leaseMs: 1000,
    now: () => now, authorize: () => true,
    rolePolicies: {
      work: { capacity: 4, criticality: 'critical' },
      other: { capacity: 1, criticality: 'low' },
    },
  };
  t.after(() => {
    try { store?.close(); }
    finally { rmSync(directory, { recursive: true, force: true }); }
  });
  store = openStore(options);
  const context = (task, holder = actor, observed = {}) => {
    const requestId = 'takeover-context-' + ++sequence;
    requests.push(requestId);
    return { actor: holder, requestId, ...(task ? {
      expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
      assignmentGeneration: task.assignmentGeneration,
    } : {}), ...observed };
  };
  const create = input => {
    const receipt = store.createTask({ title: 'Continue retained work',
      acceptance: 'Keep exact ownership.', ...input }, context());
    ids.push(receipt.target.id);
    return store.getTask(receipt.target.id);
  };
  return {
    get store() { return store; }, actor, prior, context, create,
    advance(ms) { now += ms; },
    claim(task, holder) { return store.getTask(store.claimTask(task.id, {}, context(task, holder)).target.id); },
    snapshot() {
      return { tasks: ids.map(id => store.getTask(id)), events: store.events(),
        receipts: requests.map(id => store.getRequest(id)) };
    },
    // Retained records reach a store only through import; write the complete
    // record and its indexed projection in one disposable authority.
    retain(id, edit) {
      const task = store.getTask(id);
      store.close();
      store = null;
      const db = new DatabaseSync(options.dbPath);
      try {
        db.exec('BEGIN IMMEDIATE');
        const row = db.prepare('SELECT native_revision FROM tasks WHERE id=?').get(encodeSqlString(id));
        assert.match(row.native_revision, /^[1-9]\d*$/);
        edit(task);
        writeTaskRecord(db, prepareTaskRecord(task), row.native_revision);
        writeTaskProjection(db, task, row.native_revision);
        db.exec('COMMIT');
      } finally { db.close(); }
      store = openStore({ ...options, initialize: false });
      return store.getTask(id);
    },
  };
}

function expiredPair(t, edit, { expire = true } = {}) {
  const f = fixture(t);
  f.claim(f.create({ id: 'retained', role: 'work', priority: 0 }), f.prior);
  f.create({ id: 'same-role', role: 'work', priority: 4 });
  f.create({ id: 'other-role', role: 'other', priority: 4 });
  if (expire) f.advance(1000);
  return { f, retained: f.retain('retained', edit) };
}
const filters = f => ({ actor: f.actor, includeExpired: true });
const takeoverInput = { reason: 'The retained holder expired.', nextAction: 'Continue the retained task.' };

// No takeover context can address these; advice must move on to other work.
const unaddressable = [
  ['assignment generation ahead of the task', task => { task.assignment.generation++; }, 'same-role'],
  ['task generation ahead of the assignment', task => { task.assignmentGeneration += 3; }, 'same-role'],
  ['assignment without a generation', task => { delete task.assignment.generation; }, 'same-role'],
  ['blank ID', task => { task.assignment.id = '   '; }, 'same-role'],
  ['201-character ID', task => { task.assignment.id = 'x'.repeat(201); }, 'same-role'],
  // A non-string ID leaves the role's occupancy unknown, so only other roles remain.
  ['numeric ID', task => { task.assignment.id = 7; }, 'other-role'],
];
for (const [name, edit, next] of unaddressable) {
  test('expired retained assignment that no takeover can address is not advised: ' + name, t => {
    const { f, retained } = expiredPair(t, edit);
    const before = f.snapshot();
    assert.equal(f.store.nextTask(filters(f))?.id, next);
    const observations = [
      {}, { assignmentId: null },
      { assignmentGeneration: retained.assignment.generation ?? retained.assignmentGeneration },
      { assignmentId: null, assignmentGeneration: retained.assignment.generation ?? retained.assignmentGeneration },
    ];
    for (const observed of observations) {
      assert.throws(() => f.store.takeoverTask('retained', takeoverInput, f.context(retained, f.actor, observed)),
        error => ['STALE_ASSIGNMENT', 'INVALID_INPUT'].includes(error.code), name + ' ' + JSON.stringify(observed));
    }
    assert.deepEqual(f.snapshot().tasks, before.tasks);
    assert.deepEqual(f.snapshot().events, before.events);
  });
}

test('expired retained assignment with a 200-character ID is advised and taken over', t => {
  const { f, retained } = expiredPair(t, task => { task.assignment.id = 'y'.repeat(200); });
  const advised = f.store.nextTask(filters(f));
  assert.equal(advised.id, 'retained');
  assert.match(advised.selectionReason, /takeover_required$/);
  const result = f.store.takeoverTask('retained', takeoverInput, f.context(retained));
  assert.equal(result.operation, 'takeover');
  assert.equal(f.store.getTask('retained').assignment.holder.sessionUuid, f.actor.sessionUuid);
});

const unnamed = [
  ['null ID', task => { task.assignment.id = null; }],
  ['absent ID', task => { delete task.assignment.id; }],
];
for (const [name, edit] of unnamed) {
  test('expired retained assignment with ' + name + ' is advised and ends only by explicit takeover', t => {
    const { f, retained } = expiredPair(t, edit);
    assert.equal(retained.assignment.id ?? null, null);
    const advised = f.store.nextTask(filters(f));
    assert.equal(advised.id, 'retained');
    assert.match(advised.selectionReason, /takeover_required$/);

    // A null observation is still no proof of an empty slot for ordinary operations.
    const before = f.snapshot();
    const refused = [
      () => f.store.claimTask('retained', {}, f.context(retained)),
      () => f.store.releaseTask('retained', { reason: 'Unnamed.', nextAction: 'None.' }, f.context(retained, f.prior)),
      () => f.store.reassignTask('retained', { reason: 'Unnamed.', to: f.actor }, f.context(retained)),
    ];
    for (const operation of refused) assert.throws(operation, { code: 'STALE_ASSIGNMENT' });
    assert.deepEqual(f.snapshot().tasks, before.tasks);
    assert.deepEqual(f.snapshot().events, before.events);

    // The generation is still the fence.
    assert.throws(() => f.store.takeoverTask('retained', takeoverInput,
      f.context(retained, f.actor, { assignmentGeneration: retained.assignmentGeneration + 1 })),
    { code: 'STALE_ASSIGNMENT' });

    const result = f.store.takeoverTask('retained', takeoverInput, f.context(retained));
    assert.equal(result.operation, 'takeover');
    const held = f.store.getTask('retained');
    assert.equal(held.assignment.holder.sessionUuid, f.actor.sessionUuid);
    assert.equal(typeof held.assignment.id, 'string');
    assert.ok(held.assignment.id.trim());
    assert.equal(held.assignmentGeneration, retained.assignmentGeneration + 1);
    assert.equal(held.assignment.generation, held.assignmentGeneration);
    // The role is healthy again: its remaining open work is advised next.
    assert.equal(f.store.nextTask(filters(f)).id, 'same-role');
    // The new assignment is an ordinary one.
    assert.equal(f.store.releaseTask('retained', { reason: 'Done here.', nextAction: 'Next holder continues.' },
      f.context(held)).operation, 'release');
  });

  test('live retained assignment with ' + name + ' cannot be taken over but can be cancelled', t => {
    const { f, retained } = expiredPair(t, edit, { expire: false });
    assert.notEqual(f.store.nextTask(filters(f))?.id, 'retained');
    assert.throws(() => f.store.takeoverTask('retained', takeoverInput, f.context(retained)),
      { code: 'ASSIGNMENT_NOT_EXPIRED' });
    const result = f.store.cancelTask('retained', { reason: 'The retained record cannot be continued.' },
      f.context(retained));
    assert.equal(result.operation, 'cancel');
    const cancelled = f.store.getTask('retained');
    assert.equal(cancelled.state, 'cancelled');
    assert.equal(cancelled.assignment, null);
    assert.equal(cancelled.assignmentGeneration, retained.assignmentGeneration + 1);
    assert.equal(f.store.nextTask(filters(f)).id, 'same-role');
  });
}
