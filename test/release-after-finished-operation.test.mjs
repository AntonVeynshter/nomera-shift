// A voluntary release
// returns in-progress work to open unless a live or unknown operation remains.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store.mjs';

const actor = { sessionUuid: randomUUID(), name: 'Release fixture', role: null };
const context = task => ({ actor, requestId: randomUUID(), ...(task ? { expectedRevision: task.revision,
  assignmentId: task.assignment?.id ?? null, assignmentGeneration: task.assignmentGeneration } : {}) });

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-release-finished-'));
  const store = openStore({ adapter: 'sqlite', dbPath: join(directory, 'state.sqlite'), projectId: 'release-finished',
    initialize: true, authorize: () => true, verifyInspection: () => true });
  t.after(() => { try { store.close(); } finally { rmSync(directory, { recursive: true, force: true }); } });
  return store;
}

for (const [label, inspected, expectedState] of [
  ['completed', 'completed', 'open'], ['failed', 'failed', null], ['running', 'running', null], ['unknown', 'unknown', null],
]) {
  test('release after a ' + label + ' operation leaves the task ' + (expectedState ?? 'with its operation state'), t => {
    const store = fixture(t);
    const id = 'work-' + label, runId = 'run-' + label;
    store.createTask({ id, title: 'Linked operation', acceptance: 'Keep the operation custody.' }, context());
    store.claimTask(id, {}, context(store.getTask(id)));
    store.waitTask(id, { run: { runId }, nextAction: 'Inspect the linked operation.', release: false }, context(store.getTask(id)));
    store.resumeTask(id, { inspection: { runId, state: inspected } }, context(store.getTask(id)));
    const before = store.getTask(id);
    store.releaseTask(id, { reason: 'Hand over.', nextAction: 'Continue from the recorded result.' }, context(before));
    const after = store.getTask(id);
    assert.equal(after.assignment, null);
    assert.equal(after.assignmentGeneration, before.assignmentGeneration + 1);
    assert.deepEqual(after.run, before.run, 'The run link is kept.');
    if (expectedState) assert.equal(after.state, expectedState);
    else assert.equal(after.state, before.state, 'Only finished work without a live or unknown operation changes state.');
    if (label === 'completed') assert.notEqual(after.state, 'in_progress', 'No unassigned in-progress work remains.');
  });
}

test('release without any operation still returns in-progress work to open', t => {
  const store = fixture(t);
  store.createTask({ id: 'plain', title: 'No operation', acceptance: 'Return to open.' }, context());
  store.claimTask('plain', {}, context(store.getTask('plain')));
  const held = store.getTask('plain');
  store.releaseTask('plain', { reason: 'Hand over.', nextAction: 'Next holder continues.' }, context(held));
  assert.equal(store.getTask('plain').state, 'open');
});
