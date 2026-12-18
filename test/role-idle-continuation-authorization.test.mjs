import test from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { recommendRoleTask, summarizeRoles } from '../src/roles.mjs';
import { joinRole } from '../src/role-join.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { importStore } from '../src/sqlite-import.mjs';
import { DatabaseSync } from 'node:sqlite';
import { encodeSqlString } from '../src/sqlite-utf8-strings.mjs';

const NOW = 2_000_000_000_000;
const REGISTRY = [
  { id: 'critical', criticality: 'critical', capacity: 1 },
  { id: 'routine', criticality: 'normal', capacity: 1 },
];
const joinInput = () => ({ continueExisting: true, selection: { kind: 'role-join-v1' } });
function committedTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function fixture(t, adjustImported = null) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-own-idle-authorization-'));
  const dbPath = join(directory, 'authority.sqlite');
  const actor = { sessionUuid: randomUUID(), name: 'Current project worker' };
  const options = { dbPath, projectId: 'own-idle-authorization', adapter: 'sqlite',
    now: () => NOW, rolePolicies: Object.fromEntries(REGISTRY.map(role => [role.id, role])) };
  let store = openStore({ ...options, initialize: true });
  t.after(() => {
    try { store.close(); }
    finally { rmSync(directory, { recursive: true, force: true }); }
  });
  assert.equal(readFileSync(dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const ids = [];
  const context = task => ({ requestId: randomUUID(), actor,
    ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
      assignmentGeneration: task.assignmentGeneration } : {}) });
  const create = (id, fields = {}) => {
    const task = committedTask(store, store.createTask({ id, title: id, role: 'critical',
      acceptance: 'Only permitted work is recommended.', ...fields }, context()));
    ids.push(id);
    return task;
  };
  const initial = create('own-idle', { priority: 0 });
  let own = committedTask(store, store.claimTask(initial.id, {}, context(initial)));
  if (adjustImported) {
    store.close();
    const source = createSqliteClient(options);
    let data;
    try { data = source.call('export'); } finally { source.close(); }
    options.dbPath = join(directory, 'received.sqlite');
    assert.equal(importStore({ ...options, data }).imported, true);
    // Import now refuses these damaged shapes; a store
    // written before that rule can still hold them, so seed the imported row.
    const db = new DatabaseSync(options.dbPath);
    try {
      const key = encodeSqlString(initial.id);
      const stored = JSON.parse(db.prepare('SELECT json FROM tasks WHERE id=?').get(key).json);
      adjustImported(stored);
      db.prepare('UPDATE tasks SET json=? WHERE id=?').run(JSON.stringify(stored), key);
    } finally { db.close(); }
    store = openStore(options);
    own = store.getTask(initial.id);
  }
  const read = (filters = {}) => store.getRoleContext(REGISTRY.map(role => role.id), {
    actor, includeExpired: true, ...filters,
  });
  const recommend = view => recommendRoleTask(view.tasks, REGISTRY, {
    now: NOW, actor, candidates: view.candidates, continuationAdmission: view.continuationAdmission,
  });
  return { get store() { return store; }, actor, own, create, read, recommend,
    reopen(authorize) { store.close(); store = openStore({ ...options, authorize }); },
    joinWork(requestId, beforeDispatch) {
      return joinRole(store, { roles: REGISTRY, storage: { adapter: 'sqlite' } }, { requestId }, actor, {
        operationContext: createExecutionContext({ deadlineMs: 10000 }), beforeDispatch,
      });
    },
    snapshot: () => ({ tasks: ids.map(id => store.getTask(id)), events: store.events({ limit: 1000 }).items }),
  };
}

for (const [name, adjust, expected] of [
  ['different generations', task => { task.assignment.generation++; }, 'STALE_ASSIGNMENT'],
  ['last matching generation', task => {
    task.assignmentGeneration = task.assignment.generation = Number.MAX_SAFE_INTEGER;
  }, null],
]) {
  test('live idle join on an imported task: ' + name, t => {
    const f = fixture(t, adjust);
    const ready = f.create('another-critical', { priority: 4 });
    const before = f.snapshot();
    const view = f.read({ continuationInput: joinInput() });
    const row = summarizeRoles(view.tasks, REGISTRY, { actor: f.actor, now: NOW })
      .find(role => role.id === 'critical');
    assert.deepEqual(row.ownTaskIds, [f.own.id]);
    assert.equal(row.availableSlots, 0);
    if (expected) {
      const context = { requestId: randomUUID(), actor: f.actor, expectedRevision: f.own.revision,
        assignmentId: f.own.assignment.id, assignmentGeneration: f.own.assignmentGeneration };
      assert.throws(() => f.store.claimTask(f.own.id, joinInput(), context), { code: expected });
      assert.equal(f.store.getRequest(context.requestId), null);
    }
    assert.deepEqual(f.snapshot(), before);
    const joined = f.joinWork(randomUUID());
    const selected = committedTask(f.store, joined.outcome.result);
    const wanted = expected ? ready.id : f.own.id;
    assert.equal(selected.id, wanted);
    assert.equal(f.recommend(view).task.id, wanted);
    assert.equal(f.snapshot().events.length, before.events.length + 1);
    assert.deepEqual(f.store.getTask(f.own.id).assignment, f.own.assignment);
    if (expected) assert.deepEqual(f.store.getTask(f.own.id), f.own);
    else assert.deepEqual(f.store.getTask(ready.id), ready);
  });
}

test('reopened project policy can deny own idle continuation without hiding permitted critical work', t => {
  const f = fixture(t);
  const ready = f.create('ready-critical', { priority: 4 });
  const routine = f.create('ready-routine', { role: 'routine', priority: 0 });
  const observedOwnInputs = [];
  f.reopen(({ action, task, input, actor }) => {
    if (action !== 'claim' || task.id !== f.own.id) return undefined;
    assert.deepEqual(task, f.own, 'Continuation policy receives the complete current card.');
    assert.equal(actor.sessionUuid, f.actor.sessionUuid);
    observedOwnInputs.push(input);
    return input.continueExisting !== true;
  });
  const before = f.snapshot();
  const view = f.read({ continuationInput: joinInput() });
  assert.deepEqual(view.tasks.find(task => task.id === f.own.id), f.own);
  assert.equal(view.candidates.find(value => value.roleId === 'critical').task.id, ready.id);
  assert.equal(f.recommend(view).task.id, ready.id);
  assert.deepEqual(observedOwnInputs, [joinInput()]);
  assert.deepEqual(f.snapshot(), before);

  const requestId = randomUUID();
  const joined = f.joinWork(requestId);
  const assigned = committedTask(f.store, joined.outcome.result);
  assert.equal(assigned.id, ready.id);
  assert.equal(assigned.assignment.holder.sessionUuid, f.actor.sessionUuid);
  assert.equal(joined.outcome.result.result.assignmentId, assigned.assignment.id);
  assert.deepEqual(f.store.getTask(f.own.id), f.own);
  assert.deepEqual(f.store.getTask(routine.id), routine);
  assert.deepEqual(f.store.getRequest(requestId).result, joined.outcome.result);
});

test('known exact continuation intent preserves ordinary undefined and null policy defaults', t => {
  const f = fixture(t);
  f.create('other-work', { priority: 4 });
  const before = f.snapshot();
  for (const answer of [undefined, null, true]) {
    f.reopen(({ action, task, input }) => {
      if (action !== 'claim') return undefined;
      if (task.id !== f.own.id || !isDeepStrictEqual(input, joinInput())) return false;
      return answer;
    });
    const recommendation = f.recommend(f.read({ continuationInput: joinInput() }));
    assert.equal(recommendation.action, 'continue');
    assert.equal(recommendation.task.id, f.own.id);
  }
  assert.deepEqual(f.snapshot(), before);
  const requestId = randomUUID();
  const joined = f.joinWork(requestId);
  const resumed = committedTask(f.store, joined.outcome.result);
  assert.equal(resumed.id, f.own.id);
  assert.deepEqual(resumed.assignment, f.own.assignment);
  assert.equal(joined.outcome.result.result.continued, true);
  const expected = { projectId: 'own-idle-authorization', operation: 'claim', targetId: f.own.id,
    actor: { ...f.actor, role: null }, expectedRevision: f.own.revision,
    assignmentId: f.own.assignment.id, assignmentGeneration: f.own.assignmentGeneration, input: joinInput() };
  assert.equal(joined.outcome.result.digest, createHash('sha256').update(canonicalJSON(expected)).digest('hex'));
  assert.deepEqual(f.store.getRequest(requestId).result, joined.outcome.result);
});

test('coverage reads and unknown or different continuation intents cannot grant role-join admission', t => {
  const f = fixture(t);
  const ready = f.create('ready-critical', { priority: 4 });
  let ownPolicyCalls = 0;
  f.reopen(({ action, task }) => {
    if (action === 'claim' && task.id === f.own.id) ownPolicyCalls += 1;
    return undefined;
  });
  const before = f.snapshot(), coverage = f.read();
  assert.equal(ownPolicyCalls, 0, 'Coverage-only reads must not observe continuation policy.');
  assert.deepEqual(coverage.tasks.find(task => task.id === f.own.id), f.own);
  assert.equal(f.recommend(coverage).task.id, ready.id);
  for (const input of [{}, { continueExisting: true },
    { continueExisting: true, selection: { kind: 'different-intent' } },
    { ...joinInput(), extra: true }]) {
    const view = f.read({ continuationInput: input });
    assert.equal(f.recommend(view).task.id, ready.id);
  }
  const admitted = f.read({ continuationInput: joinInput() });
  assert.equal(f.recommend(admitted).task.id, f.own.id);
  const anotherActor = { ...admitted, continuationAdmission: {
    ...admitted.continuationAdmission, actorId: randomUUID(),
  } };
  assert.equal(f.recommend(anotherActor).task.id, ready.id);
  assert.deepEqual(f.snapshot(), before);
});

test('denied own idle work remains accountable when no other work can be selected', t => {
  const f = fixture(t);
  f.reopen(({ action }) => action === 'claim' ? false : undefined);
  const before = f.snapshot(), view = f.read({ continuationInput: joinInput() });
  assert.equal(f.recommend(view), null);
  const coverage = summarizeRoles(view.tasks, REGISTRY, { now: NOW, actor: f.actor });
  const row = coverage.find(value => value.id === 'critical');
  assert.equal(row.status, 'covered');
  assert.deepEqual(row.ownTaskIds, [f.own.id]);
  assert.equal(row.openTasks[0].id, f.own.id);
  const requestId = randomUUID();
  const joined = f.joinWork(requestId);
  assert.equal(joined.value.task, null);
  assert.equal(joined.value.requestRecorded, false);
  assert.equal(f.store.getRequest(requestId), null);
  assert.deepEqual(f.snapshot(), before);
});

test('continuation advice cannot override a later explicit mutation denial', t => {
  const f = fixture(t);
  let permitted = true;
  f.reopen(({ action }) => action === 'claim' ? permitted : undefined);
  const before = f.snapshot(), requestId = randomUUID();
  let dispatched = false;
  assert.throws(() => f.joinWork(requestId, () => {
    dispatched = true;
    permitted = false;
  }), { code: 'NOT_AUTHORIZED' });
  assert.equal(dispatched, true);
  assert.equal(f.store.getRequest(requestId), null);
  assert.deepEqual(f.snapshot(), before);
});

test('ordinary own continuation policy errors remain errors instead of permission or fallback', t => {
  const f = fixture(t);
  f.create('ready-critical', { priority: 4 });
  const before = f.snapshot(), failure = new Error('Current project policy unavailable.');
  f.reopen(({ action, task }) => { if (action === 'claim' && task.id === f.own.id) throw failure; });
  assert.throws(() => f.read({ continuationInput: joinInput() }), error => error === failure);
  assert.doesNotThrow(() => f.read(), 'Coverage-only reads do not request that policy observation.');
  f.reopen(({ action, task }) => action === 'claim' && task.id === f.own.id ? Promise.resolve(true) : undefined);
  assert.throws(() => f.read({ continuationInput: joinInput() }), { code: 'ASYNC_HOOK' });
  assert.deepEqual(f.snapshot(), before);
});
