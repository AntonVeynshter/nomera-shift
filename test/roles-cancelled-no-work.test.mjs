import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openStore } from '../src/store.mjs';
import { summarizeRoles, recommendRoleTask } from '../src/roles.mjs';

const registry = [{ id: 'delivery', criticality: 'critical', capacity: 1 }];

for (const claimedFirst of [false, true]) {
  test('M03 ordinary cancellation leaves no recruiting work' + (claimedFirst ? ' after claim' : ' before claim'), () => {
    const dir = mkdtempSync(join(tmpdir(), 'shift-cancelled-role-'));
    const actor = { sessionUuid: randomUUID(), name: 'Role fixture author' };
    const store = openStore({
      dbPath: join(dir, 'fixture.sqlite'), projectId: 'private-role-fixture', initialize: true,
      rolePolicies: { delivery: { capacity: 1 } },
      authorize: ({ action }) => action === 'cancel' ? true : undefined,
    });
    const view = () => {
      const current = store.getRoleContext(['delivery'], { actor, includeExpired: true });
      const options = { actor, now: Date.parse(current.observedAt) };
      return {
        row: summarizeRoles(current.tasks, registry, options)[0],
        choice: recommendRoleTask(current.tasks, registry, { ...options, candidates: current.candidates }),
      };
    };
    try {
      assert.equal(view().row.status, 'no_work');
      const created = store.createTask({
        id: 'obsolete', role: 'delivery', title: 'Obsolete task', acceptance: 'Fixture only',
      }, { actor, requestId: randomUUID() });
      let task = store.getTask(created.target.id);
      assert.equal(task.revision, created.revision);
      const ready = view();
      assert.equal(ready.row.status, 'vacant');
      assert.equal(ready.row.unassignedTasks, 1);
      assert.equal(ready.choice.task.id, task.id);
      if (claimedFirst) {
        const claimed = store.claimTask(task.id, {}, {
          actor, requestId: randomUUID(), expectedRevision: task.revision,
          assignmentId: null, assignmentGeneration: task.assignmentGeneration,
        });
        task = store.getTask(claimed.target.id);
        assert.equal(task.revision, claimed.revision);
        assert.equal(task.assignment.id, claimed.result.assignmentId);
        assert.equal(view().row.status, 'covered');
      }
      const cancellation = store.cancelTask(task.id, { reason: 'No longer needed.' }, {
        actor, requestId: randomUUID(), expectedRevision: task.revision,
        assignmentId: task.assignment?.id ?? null, assignmentGeneration: task.assignmentGeneration,
      });
      assert.equal(cancellation.target.id, task.id);
      const cancelled = store.getTask(task.id);
      assert.equal(cancelled.revision, cancellation.revision);
      assert.equal(cancelled.state, 'cancelled');
      assert.equal(cancelled.run, null);
      const result = view();
      assert.equal(result.row.status, 'no_work');
      assert.equal(result.row.availableSlots, 1);
      assert.equal(result.row.unassignedTasks, 0);
      assert.deepEqual(result.row.holders, []);
      assert.equal(result.choice, null);
      assert.equal(result.row.activeTasks, 1);
      assert.deepEqual(result.row.openTasks.map(item => [item.id, item.state]), [['obsolete', 'cancelled']]);
      assert.deepEqual(result.row.openTasksCoverage, {
        status: 'complete', expected: 1, returned: 1, omitted: 0,
        scope: 'non-completed tasks in the supplied authority snapshot',
      });
      assert.deepEqual(store.getTask(task.id), cancelled, 'Projection must not change retained task history.');
      store.createTask({
        id: 'new-work', role: 'delivery', title: 'Current task', acceptance: 'Fixture only',
      }, { actor, requestId: randomUUID() });
      const resumed = view();
      assert.equal(resumed.row.status, 'vacant');
      assert.equal(resumed.row.unassignedTasks, 1);
      assert.equal(resumed.choice.task.id, 'new-work');
      assert.equal(resumed.row.activeTasks, 2, 'The cancelled record remains visible beside new work.');
    } finally {
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
