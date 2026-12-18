// Administrative blocker provenance regression. Trusted domain fixtures only.
// These tests exercise public Store/role behavior through real SQLite persistence.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openStore } from '../src/store.mjs';
import { recommendRoleTask, summarizeRoles } from '../src/roles.mjs';

const NOW = 2_000_000_000_000;
const REGISTRY = [{ id: 'reviewer', criticality: 'critical', capacity: 1 }];
const LABELS = [
  { text: 'reconciliation_required', state: 'unknown' },
  { text: 'operation_failed', state: 'failed' },
];
const context = (actor, task) => ({
  requestId: randomUUID(), actor,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});

function freshTask(store, receipt) {
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  assert.equal(task.state, receipt.result.state);
  return task;
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shayba-administrative-origin-'));
  const holder = { sessionUuid: randomUUID(), name: 'Operation holder' };
  const editor = { sessionUuid: randomUUID(), name: 'Administrative editor' };
  const inspections = new Set(), handles = new Set();
  let run, serial = 0, store;
  const open = initialize => {
    const handle = openStore({
      dbPath: join(directory, 'authority.sqlite'), projectId: 'administrative-origin',
      initialize, now: () => NOW, leaseMs: 60_000,
      rolePolicies: { reviewer: { capacity: 1 } },
      authorize: ({ action, actor }) => action === 'edit'
        ? actor.sessionUuid === editor.sessionUuid : actor.sessionUuid === holder.sessionUuid,
      verifyInspection: ({ inspection }) => inspections.has(JSON.stringify(inspection)),
    });
    handles.add(handle);
    return handle;
  };
  store = open(true);
  t.after(() => {
    const failures = [];
    for (const handle of handles) {
      try { handle.close(); } catch (error) { failures.push(error); }
    }
    try { rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Fixture cleanup failed');
  });
  const inspection = state => {
    const value = { runId: run.runId, resourceId: run.resourceId, state,
      receiptRef: 'fixture:observation-' + (++serial), observedAt: new Date(NOW).toISOString(),
      ...(state === 'running' ? { startedAt: new Date(NOW).toISOString() } : {}),
      ...(['completed', 'failed'].includes(state) ? { finishedAt: new Date(NOW).toISOString() } : {}),
    };
    inspections.add(JSON.stringify(value));
    return value;
  };
  const observe = (task, state, method = 'resumeTask') => {
    const input = method === 'waitTask'
      ? { run: { runId: run.runId, resourceId: run.resourceId }, inspection: inspection(state),
        release: false, nextAction: 'Observe the same retained operation.' }
      : { inspection: inspection(state) };
    return freshTask(store, store[method](task.id, input, context(holder, task)));
  };
  return {
    get store() { return store; }, holder, editor, observe,
    reopen() { store.close(); handles.delete(store); store = open(false); },
    edit(task, blocker) {
      return freshTask(store, store.editTask(task.id, { blocker,
        ...(blocker === null ? { reason: 'The administrative condition is resolved.' } : {}),
      }, context(editor, task)));
    },
    link(state = 'running') {
      const created = freshTask(store, store.createTask({
        title: 'Blocker provenance fixture', acceptance: 'Preserve administrative authority.',
        role: 'reviewer', resource: 'fixture-resource',
      }, context(holder)));
      const claimed = freshTask(store, store.claimTask(created.id, {}, context(holder, created)));
      run = { runId: 'fixture-run-' + randomUUID(), resourceId: claimed.resource,
        assignmentId: claimed.assignment.id, initiatingSessionId: holder.sessionUuid,
        receiptRef: 'fixture:linked-run' };
      return freshTask(store, store.waitTask(claimed.id, {
        run, inspection: inspection(state), release: false, nextAction: 'Observe this operation.',
      }, context(holder, claimed)));
    },
  };
}

for (const label of LABELS) {
  test('administrative text ' + label.text + ' survives every trusted inspection state', t => {
    for (const method of ['waitTask', 'resumeTask']) {
      for (const state of ['running', 'completed', 'unknown', 'failed']) {
        const f = fixture(t), linked = f.link();
        const blocked = f.edit(linked, label.text);
        assert.deepEqual(blocked.run, linked.run);
        f.reopen();
        let observed = f.observe(blocked, state, method);
        assert.equal(observed.blocker, label.text);
        assert.equal(observed.state, 'blocked');
        assert.equal(observed.run.inspection.state, state);
        assert.equal(observed.run.runId, blocked.run.runId);
        assert.deepEqual(observed.assignment, blocked.assignment);
        assert.equal(observed.assignmentGeneration, blocked.assignmentGeneration);
        assert.equal(observed.resource, blocked.resource);
        if (state === 'unknown' || state === 'failed') {
          const request = context(f.editor, observed);
          assert.throws(() => f.store.editTask(observed.id, {
            blocker: null, reason: 'Administrative condition resolved but run is unresolved.',
          }, request), { code: 'RUN_RECONCILIATION_REQUIRED' });
          assert.deepEqual(f.store.getTask(observed.id), observed);
          assert.equal(f.store.getRequest(request.requestId), null);
          observed = f.observe(observed, 'running');
          assert.equal(observed.blocker, label.text);
        }
        const cleared = f.edit(observed, null);
        assert.equal(cleared.blocker, null);
        assert.deepEqual(cleared.run, observed.run);
        assert.deepEqual(cleared.assignment, observed.assignment);
      }
    }
  });

  test('an explicit same-text ' + label.text + ' edit survives reopen and run reconciliation', t => {
    const f = fixture(t), generated = f.link(label.state);
    assert.equal(generated.blocker, label.text);
    const blocked = f.edit(generated, label.text);
    assert.equal(blocked.revision, generated.revision + 1);
    assert.deepEqual(blocked.run, generated.run);
    f.reopen();
    const observed = f.observe(f.store.getTask(blocked.id), 'running');
    assert.equal(observed.blocker, label.text);
    assert.equal(observed.state, 'blocked');
    const cleared = f.edit(observed, null);
    assert.equal(cleared.blocker, null);
    assert.equal(cleared.state, 'waiting');
    assert.deepEqual(cleared.run, observed.run);
  });
}

test('administrative reconciliation text is not an own-work recommendation but retains capacity', t => {
  const f = fixture(t), generated = f.link('unknown');
  const before = f.store.getRoleContext(['reviewer'], { actor: f.holder });
  assert.equal(recommendRoleTask(before.tasks, REGISTRY, {
    now: NOW, actor: f.holder, candidates: before.candidates,
  }).action, 'continue');
  const blocked = f.edit(generated, 'reconciliation_required');
  f.reopen();
  const current = f.store.getRoleContext(['reviewer'], { actor: f.holder });
  assert.equal(recommendRoleTask(current.tasks, REGISTRY, {
    now: NOW, actor: f.holder, candidates: current.candidates,
  }), null);
  const retained = current.tasks.find(task => task.id === blocked.id);
  assert.ok(retained);
  assert.deepEqual(retained.assignment, blocked.assignment);
  assert.equal(retained.run.runId, blocked.run.runId);
  const [row] = summarizeRoles(current.tasks, REGISTRY, { now: NOW, actor: f.holder });
  assert.equal(row.availableSlots, 0);
  assert.deepEqual(row.holders[0].taskIds, [blocked.id]);
});

test('administrative reconciliation text refuses an ordinary continue claim without effects', t => {
  const f = fixture(t), generated = f.link('unknown');
  const blocked = f.edit(generated, 'reconciliation_required');
  const request = context(f.holder, blocked);
  const events = f.store.events({ taskId: blocked.id, limit: 1000 }).items;
  assert.throws(() => f.store.claimTask(blocked.id, { continueExisting: true }, request),
    { code: 'TASK_BLOCKED' });
  assert.deepEqual(f.store.getTask(blocked.id), blocked);
  assert.deepEqual(f.store.events({ taskId: blocked.id, limit: 1000 }).items, events);
  assert.equal(f.store.getRequest(request.requestId), null);
});

test('next-task selection hydrates an unassigned administrative reconciliation blocker', t => {
  const f = fixture(t), generated = f.link('unknown');
  const released = freshTask(f.store, f.store.releaseTask(generated.id, {
    reason: 'Handoff while retaining the observed operation.', nextAction: 'Inspect the same operation.',
  }, context(f.holder, generated)));
  assert.equal(released.assignment, null);
  assert.equal(f.store.nextTask({ role: 'reviewer', actor: f.holder }).id, released.id);
  const blocked = f.edit(released, 'reconciliation_required');
  f.reopen();
  assert.equal(f.store.nextTask({ role: 'reviewer', actor: f.holder }), null);
  const retained = f.store.getTask(blocked.id);
  assert.equal(retained.assignment, null);
  assert.equal(retained.run.runId, released.run.runId);
  assert.equal(retained.resource, released.resource);
  assert.equal(retained.state, 'blocked');
});
