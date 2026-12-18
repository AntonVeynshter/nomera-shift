import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { joinRole } from '../src/role-join.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { prepareTaskRecord, writeTaskRecord } from '../src/sqlite-task-records.mjs';
import { writeTaskProjection } from '../src/sqlite-projection.mjs';
import { encodeSqlString } from '../src/sqlite-utf8-strings.mjs';
import { openStore } from '../src/store.mjs';

function fixture(t, rolePolicies) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-task-criticality-'));
  let now = Date.UTC(2026, 11, 10, 12), request = 0;
  const actor = { sessionUuid: randomUUID(), name: 'Selecting worker', role: null };
  const options = { dbPath: join(directory, 'coordination.sqlite'),
    projectId: 'criticality-' + randomUUID(), adapter: 'sqlite',
    initialize: true, rolePolicies, now: () => now, authorize: () => true };
  let store = openStore(options);
  const ids = [], requests = [];
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const context = (task, holder = actor) => {
    const requestId = 'criticality-request-' + ++request;
    requests.push(requestId);
    return { actor: holder, requestId, ...(task ? {
      expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
      assignmentGeneration: task.assignmentGeneration,
    } : {}) };
  };
  const snapshot = () => ({
    tasks: ids.map(id => store.getTask(id)),
    events: store.events(),
    receipts: requests.map(id => store.getRequest(id)),
  });
  return { get store() { return store; }, options, actor, snapshot,
    configureRoles(rolePolicies) {
      store.close();
      store = openStore({ ...options, initialize: false, rolePolicies });
    },
    advance(delta) { now += delta; },
    create(input) {
      const result = store.createTask({ title: 'Select actual eligible work',
        acceptance: 'Recommendation leaves the authority unchanged.', ...input }, context());
      const task = store.getTask(result.target.id);
      assert.equal(task.revision, result.revision);
      ids.push(task.id);
      return task;
    },
    claim(task, holder) {
      const receipt = store.claimTask(task.id, {}, context(task, holder));
      assert.equal(receipt.target.id, task.id);
      const held = store.getTask(task.id);
      assert.equal(held.revision, receipt.revision);
      assert.equal(held.assignment.id, receipt.result.assignmentId);
      return held;
    },
    next(filters = {}) {
      const before = snapshot();
      const selected = store.nextTask({ actor, ...filters });
      assert.deepEqual(snapshot(), before, 'Selection must not change cards, revisions, leases, events or receipts.');
      return selected;
    },
  };
}

test('SQLite task next ranks configured role criticality before priority and retains unknown work', t => {
  const f = fixture(t);
  for (const input of [
    { id: 'a-unknown', role: 'unregistered', priority: 0 },
    { id: 'z-roleless', priority: 0 },
    { id: 'low-task', role: 'low', priority: 0 },
    { id: 'normal-task', role: 'normal', priority: 4 },
    { id: 'high-task', role: 'high', priority: 0 },
    { id: 'critical-task', role: 'critical', priority: 4 },
  ]) f.create(input);
  f.configureRoles({
    critical: { capacity: 1, criticality: 'critical' },
    high: { capacity: 1, criticality: 'high' },
    normal: { capacity: 1 },
    low: { capacity: 1, criticality: 'low' },
  });
  const selectedIds = [];
  for (let index = 0; index < 6; index++) {
    const selected = f.next();
    assert.ok(selected);
    selectedIds.push(selected.id);
    f.claim(selected);
  }
  assert.deepEqual(selectedIds,
    ['critical-task', 'high-task', 'normal-task', 'low-task', 'a-unknown', 'z-roleless']);
  assert.equal(f.next(), null);
});

test('SQLite task next checks other eligible critical work before lower available fallback', t => {
  const f = fixture(t, {
    dependency: { capacity: 1, criticality: 'critical' },
    resource: { capacity: 1, criticality: 'critical' },
    full: { capacity: 1, criticality: 'critical' },
    ready: { capacity: 1, criticality: 'critical' },
    low: { capacity: 1, criticality: 'low' },
  });
  const other = { sessionUuid: randomUUID(), name: 'Existing holder', role: null };
  f.create({ id: 'prerequisite', priority: 0 });
  f.create({ id: 'critical-dependency', role: 'dependency', priority: 0, dependencies: ['prerequisite'] });
  const resourceOwner = f.create({ id: 'resource-owner', resource: 'exclusive-resource', priority: 0 });
  f.claim(resourceOwner, other);
  f.create({ id: 'critical-resource', role: 'resource', resource: 'exclusive-resource', priority: 0 });
  const roleOwner = f.create({ id: 'role-owner', role: 'full', priority: 0 });
  f.claim(roleOwner, other);
  f.create({ id: 'critical-full', role: 'full', priority: 0 });
  f.create({ id: 'critical-ready', role: 'ready', priority: 4 });
  f.create({ id: 'low-ready', role: 'low', priority: 0 });

  const selected = f.next();
  assert.equal(selected.id, 'critical-ready');
  f.claim(selected);
  assert.equal(f.next().id, 'low-ready');
  assert.equal(f.next({ role: 'dependency' }), null);
  assert.equal(f.next({ role: 'resource' }), null);
  assert.equal(f.next({ role: 'full' }), null);
});

for (const key of ['assignmentGeneration', 'revision']) {
  for (const expired of [false, true]) {
    test('SQLite advice skips exhausted ' + key + ' for ' + (expired ? 'takeover' : 'claim'), t => {
      const policies = { work: { capacity: 2, criticality: 'critical' }, other: { capacity: 1, criticality: 'low' } };
      const f = fixture(t, policies), limit = Number.MAX_SAFE_INTEGER;
      // Keep MAX as the exhausted control. At MAX−1 only release is still possible.
      const lastHeld = key === 'assignmentGeneration' ? limit - 1 : limit;
      const other = { sessionUuid: randomUUID(), name: 'Prior holder', role: null };
      const first = f.create({ id: 'exhausted', role: 'work', priority: 0 });
      const exhausted = expired ? f.claim(first, other) : first;
      const last = f.create({ id: 'last-step', role: 'work', priority: 4 });
      const available = expired ? f.claim(last, other) : last;
      if (expired) f.advance(3600000);
      f.create({ id: 'lower', role: 'other', priority: 0 });

      // Seed only the two numeric boundaries in this disposable authority.
      // Both the record and its indexed projection must represent the same task.
      const db = new DatabaseSync(f.options.dbPath);
      try {
        db.exec('BEGIN IMMEDIATE');
        for (const [task, value] of [[exhausted, limit], [available, lastHeld - 1]]) {
          const { native_revision: version } = db.prepare('SELECT native_revision FROM tasks WHERE id=?')
            .get(encodeSqlString(task.id));
          task[key] = value;
          if (key === 'assignmentGeneration' && task.assignment) task.assignment.generation = value;
          writeTaskRecord(db, prepareTaskRecord(task), version);
          writeTaskProjection(db, task, version);
        }
        db.exec('COMMIT');
      } finally { db.close(); }
      f.configureRoles(policies);
      const before = f.snapshot();
      assert.equal(f.store.getTask(exhausted.id)[key], limit);
      const context = { actor: f.actor, requestId: 'refused', expectedRevision: exhausted.revision,
        assignmentId: exhausted.assignment?.id ?? null, assignmentGeneration: exhausted.assignmentGeneration };
      const tryFirst = expired
        ? () => f.store.takeoverTask(exhausted.id, { reason: 'Prior claim expired.', nextAction: 'Next.' }, context)
        : () => f.store.claimTask(exhausted.id, {}, context);
      assert.throws(tryFirst, { code: key === 'revision' ? 'REVISION_EXHAUSTED' : 'ASSIGNMENT_GENERATION_EXHAUSTED' });
      assert.equal(f.store.getRequest(context.requestId), null);
      const filters = { actor: f.actor, includeExpired: true };
      const selected = f.next(filters);
      const role = f.store.getRoleContext(['work'], filters);
      t.diagnostic('Observed ' + key + ' expired=' + expired + ' task=' + selected?.id
        + ' role=' + role.candidates[0].task?.id);
      assert.deepEqual(f.snapshot(), before);
      assert.deepEqual([selected?.id, role.candidates[0].task?.id], [available.id, available.id]);
      if (!expired) assert.equal(f.store.nextTask().id, available.id);
      const roles = Object.entries(policies).map(([id, policy]) => ({ id, ...policy }));
      const selection = joinRole(f.store, { roles, storage: { adapter: 'sqlite' } },
        { requestId: 'last-admissible' }, f.actor, { operationContext: createExecutionContext({ deadlineMs: 10000 }) });
      assert.equal(selection.presentation.selection.action, expired ? 'takeover' : 'claim');
      const held = f.store.getTask(available.id);
      assert.equal(held[key], lastHeld);
      assert.equal(held.assignment.holder.sessionUuid, f.actor.sessionUuid);
      assert.deepEqual(f.store.getTask(exhausted.id), exhausted);
      assert.equal(f.next({ ...filters, role: 'work' }), null);
      assert.equal(f.next(filters).id, 'lower');
      const current = f.store.getRoleContext(['work'], { ...filters, continuationInput: { continueExisting: true } });
      assert.equal(current.candidates[0].task, null);
      assert.deepEqual(current.continuationAdmission.taskIds, [available.id]);
      if (key === 'assignmentGeneration') {
        const original = f.snapshot();
        const handoff = { actor: f.actor, requestId: randomUUID(), expectedRevision: held.revision,
          assignmentId: held.assignment.id, assignmentGeneration: held.assignmentGeneration };
        assert.throws(() => f.store.transferTask(held.id, { to: other, reason: 'No room to exit' }, handoff),
          { code: 'ASSIGNMENT_GENERATION_EXHAUSTED' });
        assert.deepEqual(f.snapshot(), original);
        assert.equal(f.store.getRequest(handoff.requestId), null);
        f.store.releaseTask(held.id, { reason: 'Last exit', nextAction: 'Inspect' },
          { ...handoff, requestId: randomUUID() });
        assert.equal(f.store.getTask(held.id).assignmentGeneration, limit);
        assert.equal(f.next(filters).id, 'lower');
      }
      if (key === 'revision') {
        // The lease is still live. A new join, unlike renewal, must record another revision.
        const fallback = f.create({ id: 'another-seat', role: 'work', priority: 4 });
        const next = joinRole(f.store, { roles, storage: { adapter: 'sqlite' } },
          { requestId: 'after-last-revision' }, f.actor, { operationContext: createExecutionContext({ deadlineMs: 10000 }) });
        assert.equal(next.outcome.result.target.id, fallback.id);
        assert.equal(f.store.getTask(fallback.id).assignment.holder.sessionUuid, f.actor.sessionUuid);
        assert.deepEqual(f.store.getTask(available.id), held);
      }
    });
  }
}

test('SQLite same-role selection keeps priority then creation time then ID and unlimited capacity', t => {
  const f = fixture(t, { work: { capacity: null, criticality: 'critical' } });
  f.create({ id: 'old-low-priority', role: 'work', priority: 4 });
  f.advance(10);
  f.create({ id: 'z-earlier', role: 'work', priority: 1 });
  f.advance(10);
  f.create({ id: 'z-tie', role: 'work', priority: 1 });
  f.create({ id: 'a-tie', role: 'work', priority: 1 });
  f.advance(10);
  f.create({ id: 'latest-high-priority', role: 'work', priority: 0 });
  const selectedIds = [];
  for (let index = 0; index < 5; index++) {
    const selected = f.next({ role: 'work' });
    assert.ok(selected);
    selectedIds.push(selected.id);
    f.claim(selected, { sessionUuid: randomUUID(), name: 'Distinct unlimited holder', role: null });
  }
  assert.deepEqual(selectedIds, ['latest-high-priority', 'z-earlier', 'a-tie', 'z-tie', 'old-low-priority']);
});

test('SQLite omitted and empty role catalogues retain named and roleless priority selection', t => {
  for (const rolePolicies of [undefined, {}]) {
    const f = fixture(t, rolePolicies);
    f.create({ id: 'named-first', role: 'not-in-catalogue', priority: 0 });
    f.create({ id: 'roleless-second', priority: 1 });
    f.create({ id: 'other-third', role: 'another-role', priority: 2 });
    assert.equal(f.next({ role: 'another-role' }).id, 'other-third');
    const selectedIds = [];
    for (let index = 0; index < 3; index++) {
      const selected = f.next();
      assert.ok(selected);
      selectedIds.push(selected.id);
      f.claim(selected);
    }
    assert.deepEqual(selectedIds, ['named-first', 'roleless-second', 'other-third']);
  }
});

test('SQLite role-policy criticality uses the existing enum and preserves capacity-only policies', t => {
  const f = fixture(t, { normal: { capacity: 2 }, unlimited: { capacity: null } });
  f.create({ id: 'normal-task', role: 'normal', priority: 1 });
  f.create({ id: 'unlimited-task', role: 'unlimited', priority: 0 });
  assert.equal(f.next().id, 'unlimited-task');
  const before = f.snapshot();
  for (const criticality of ['urgent', null, 2]) {
    let invalid;
    try {
      assert.throws(() => {
        invalid = openStore({ ...f.options, initialize: false,
          rolePolicies: { normal: { capacity: 2, criticality } } });
      }, error => error?.code === 'INVALID_INPUT');
    } finally { invalid?.close(); }
  }
  assert.deepEqual(f.snapshot(), before);
});
