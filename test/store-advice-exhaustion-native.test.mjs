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
  const directory = mkdtempSync(join(tmpdir(), 'shift-advice-exhaustion-native-'));
  const actor = { sessionUuid: randomUUID(), name: 'Native boundary worker', role: null };
  let now = Date.UTC(2026, 11, 10, 12), sequence = 0, store;
  const ids = [], requests = [];
  const options = {
    adapter: 'sqlite', dbPath: join(directory, 'coordination.sqlite'),
    projectId: 'exhaustion-' + randomUUID(), initialize: true, leaseMs: 1000,
    now: () => now, authorize: () => true,
    rolePolicies: {
      work: { capacity: 2, criticality: 'critical' },
      other: { capacity: 1, criticality: 'low' },
      custody: { capacity: 1, criticality: 'normal' },
    },
  };
  t.after(() => {
    try { store?.close(); }
    finally { rmSync(directory, { recursive: true, force: true }); }
  });
  store = openStore(options);
  const context = (task, holder = actor) => {
    const requestId = 'native-boundary-' + ++sequence;
    requests.push(requestId);
    return { actor: holder, requestId, ...(task ? {
      expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
      assignmentGeneration: task.assignmentGeneration,
    } : {}) };
  };
  const current = receipt => {
    assert.equal(Object.hasOwn(receipt, 'task'), false);
    assert.equal(receipt.target.kind, 'task');
    const task = store.getTask(receipt.target.id);
    assert.equal(task.revision, receipt.revision);
    return task;
  };
  return {
    get store() { return store; }, actor, context, current,
    advance(ms) { now += ms; },
    create(input) {
      const task = current(store.createTask({ title: 'Inspect the native boundary',
        acceptance: 'Retain exact assignment and operation custody.', ...input }, context()));
      ids.push(task.id);
      return task;
    },
    claim(task, holder) { return current(store.claimTask(task.id, {}, context(task, holder))); },
    snapshot() {
      return { tasks: ids.map(id => store.getTask(id)), events: store.events(),
        receipts: requests.map(id => store.getRequest(id)) };
    },
    seedCoordinate(field, entries) {
      const records = entries.map(([id, value]) => ({ task: store.getTask(id), value }));
      store.close();
      store = null;
      const db = new DatabaseSync(options.dbPath);
      try {
        db.exec('BEGIN IMMEDIATE');
        for (const { task, value } of records) {
          const row = db.prepare('SELECT native_revision FROM tasks WHERE id=?').get(encodeSqlString(task.id));
          assert.ok(row, 'Native boundary seed target must exist.');
          assert.match(row.native_revision, /^[1-9]\d*$/);
          task[field] = value;
          if (field === 'assignmentGeneration' && task.assignment) task.assignment.generation = value;
          // Keep the complete record and indexed observation in the same disposable authority.
          writeTaskRecord(db, prepareTaskRecord(task), row.native_revision);
          writeTaskProjection(db, task, row.native_revision);
        }
        db.exec('COMMIT');
      } finally { db.close(); }
      store = openStore({ ...options, initialize: false });
    },
  };
}

for (const field of ['assignmentGeneration', 'revision']) {
  for (const expired of [false, true]) {
    test('native advice fences exhausted ' + field + ' for ' + (expired ? 'takeover' : 'claim'), t => {
      const f = fixture(t), limit = Number.MAX_SAFE_INTEGER;
      // Only a new assignment reserves a generation for the subsequent release.
      const lastHeld = field === 'assignmentGeneration' ? limit - 1 : limit;
      const prior = { sessionUuid: randomUUID(), name: 'Prior native holder', role: null };
      let exhausted = f.create({ id: 'exhausted', role: 'work', priority: 0 });
      let available = f.create({ id: 'last-step', role: 'work', priority: 4 });
      if (expired) {
        exhausted = f.claim(exhausted, prior);
        available = f.claim(available, prior);
        f.advance(1000);
      }
      f.create({ id: 'lower', role: 'other', priority: 0 });
      let custody = f.claim(f.create({ id: 'custody', role: 'custody', resource: 'native-custody' }));
      custody = f.current(f.store.waitTask(custody.id, {
        run: { runId: 'retained-native-run', resourceId: 'native-custody',
          receiptRef: 'fixture:retained-native-run',
          instance: { runnerKind: 'fixture', runnerId: 'original-native-runner', processId: null } },
        nextAction: 'Inspect the same retained operation.',
      }, f.context(custody)));
      const originalRun = structuredClone(custody.run);
      f.seedCoordinate(field, [[exhausted.id, limit], [available.id, lastHeld - 1], [custody.id, limit]]);
      exhausted = f.store.getTask(exhausted.id);
      available = f.store.getTask(available.id);
      custody = f.store.getTask(custody.id);
      assert.equal(exhausted[field], limit);
      assert.equal(available[field], lastHeld - 1);
      assert.equal(custody[field], limit);

      const refused = f.context(exhausted);
      const before = f.snapshot();
      const transition = (task, context) => expired
        ? f.store.takeoverTask(task.id, { reason: 'The observed holder expired.',
          nextAction: 'Continue the selected native task.' }, context)
        : f.store.claimTask(task.id, {}, context);
      assert.throws(() => transition(exhausted, refused),
        { code: field === 'revision' ? 'REVISION_EXHAUSTED' : 'ASSIGNMENT_GENERATION_EXHAUSTED' });
      assert.equal(f.store.getRequest(refused.requestId), null);
      assert.deepEqual(f.snapshot(), before, 'A refused boundary transition records no event, receipt or task change.');

      const filters = { actor: f.actor, includeExpired: true };
      assert.equal(f.store.nextTask(filters)?.id, available.id);
      const advised = f.store.getRoleContext(['work'], filters);
      assert.deepEqual(advised.candidates.map(({ roleId, task }) => [roleId, task?.id]),
        [['work', available.id]]);
      if (!expired) assert.equal(f.store.nextTask()?.id, available.id);
      assert.deepEqual(f.snapshot(), before, 'Advice is a read and still prefers critical work over the lower alternative.');

      const request = f.context(available);
      const result = transition(available, request);
      const held = f.current(result);
      assert.equal(result.operation, expired ? 'takeover' : 'claim');
      assert.equal(held[field], lastHeld);
      assert.equal(held.assignment.holder.sessionUuid, f.actor.sessionUuid);
      if (expired) assert.notEqual(held.assignment.id, available.assignment.id);
      assert.equal(held.assignment.generation, available.assignmentGeneration + 1);
      assert.equal(held.assignmentGeneration, held.assignment.generation);
      assert.equal(held.revision, available.revision + 1);
      assert.deepEqual(held.run, available.run);
      assert.deepEqual(held.runHistory, available.runHistory);
      assert.equal(f.store.getRequest(request.requestId).result.eventSeq, result.eventSeq);
      assert.deepEqual(f.store.getTask(exhausted.id), exhausted);

      const after = f.snapshot();
      assert.equal(f.store.nextTask({ ...filters, role: 'work' }), null);
      assert.equal(f.store.nextTask(filters).id, 'lower');
      const current = f.store.getRoleContext(['work'], {
        ...filters, continuationInput: { continueExisting: true },
      });
      assert.equal(current.candidates[0].task, null);
      assert.deepEqual(current.continuationAdmission.taskIds, [held.id]);
      assert.deepEqual(current.tasks.find(task => task.id === held.id), held);
      assert.deepEqual(current.tasks.find(task => task.id === custody.id), custody);
      assert.deepEqual(custody.run, originalRun);
      assert.deepEqual(f.snapshot(), after, 'Continuation admission and retained-run custody do not change authority.');
      if (field === 'assignmentGeneration') {
        const released = f.current(f.store.releaseTask(held.id,
          { reason: 'Release the last legal assignment', nextAction: 'Inspect' }, f.context(held)));
        assert.equal(released.assignment, null);
        assert.equal(released.assignmentGeneration, limit);
        assert.equal(f.store.nextTask(filters).id, 'lower');
      }
    });
  }
}
