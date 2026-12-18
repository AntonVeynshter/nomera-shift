// A store clock outside the Date range has no UTC spelling. Every store
// operation that reads the clock refuses it with the typed clock error and
// leaves the authority unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store.mjs';

const LAST = 8_640_000_000_000_000;

test('an unrepresentable store clock is a typed clock error in reads and writes', t => {
  const directory = mkdtempSync(join(tmpdir(), 'shift-store-clock-bound-'));
  const actor = { sessionUuid: randomUUID(), name: 'Clock reader', role: null };
  const valid = Date.UTC(2026, 11, 15, 9);
  let now = valid, sequence = 0;
  const clock = () => now;
  const store = openStore({
    adapter: 'sqlite', dbPath: join(directory, 'coordination.sqlite'),
    projectId: 'clock-bound-' + randomUUID(), initialize: true, now: clock, authorize: () => true,
    rolePolicies: { work: { capacity: 2, criticality: 'normal' } },
  });
  t.after(() => {
    try { store.close(); }
    finally { rmSync(directory, { recursive: true, force: true }); }
  });
  const context = task => ({ actor, requestId: 'clock-bound-' + ++sequence, ...(task ? {
    expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration,
  } : {}) });
  const created = context();
  store.createTask({ id: 'held', title: 'Held work', acceptance: 'Stay unchanged.', role: 'work' }, created);
  store.claimTask('held', {}, context(store.getTask('held')));
  store.createTask({ id: 'open', title: 'Open work', acceptance: 'Stay unchanged.', role: 'work' }, context());
  const snapshot = () => ({ tasks: ['held', 'open'].map(id => store.getTask(id)), events: store.events() });
  const before = snapshot();

  for (const value of [LAST + 1, Number.MAX_SAFE_INTEGER]) {
    now = value;
    const operations = {
      nextTask: () => store.nextTask({ actor }),
      getRoleContext: () => store.getRoleContext(['work'], { actor }),
      getRequest: () => store.getRequest(created.requestId),
      createTask: () => store.createTask({ id: 'late-' + sequence, title: 'Late', acceptance: 'Never stored.' }, context()),
      claimTask: () => store.claimTask('open', {}, context(store.getTask('open'))),
      commentTask: () => store.commentTask('held', { text: 'Never stored.' }, context(store.getTask('held'))),
      replay: () => store.createTask({ id: 'held', title: 'Held work', acceptance: 'Stay unchanged.', role: 'work' }, created),
    };
    for (const [name, operation] of Object.entries(operations)) {
      assert.throws(operation, error => error.name === 'StoreError' && error.code === 'CLOCK_ERROR',
        name + ' at ' + value);
    }
    now = valid;
    assert.deepEqual(snapshot(), before, 'A refused clock changes no task and records no event.');
  }

  // The last representable instant itself is still a clock value.
  now = LAST;
  assert.doesNotThrow(() => store.getTask('held'));
  for (const operation of [() => store.nextTask({ actor }), () => store.getRequest(created.requestId)]) {
    try { operation(); } catch (error) { assert.notEqual(error.code, 'CLOCK_ERROR'); }
  }
});
