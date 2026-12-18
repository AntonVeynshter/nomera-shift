import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openStore } from '../src/store.mjs';

const context = (actor, task) => ({
  requestId: randomUUID(), actor,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'shift-task-role-domain-'));
  const dbPath = join(root, 'coordination.sqlite');
  const actor = { sessionUuid: randomUUID(), name: 'Task role domain holder' };
  const store = openStore({
    adapter: 'sqlite', dbPath, projectId: 'task-role-domain', initialize: true,
    authorize: ({ action, actor: caller }) => action === 'edit'
      ? caller.sessionUuid === actor.sessionUuid : undefined,
  });
  t.after(() => {
    const errors = [];
    try { store.close(); } catch (error) { errors.push(error); }
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Task role domain cleanup failed.');
  });
  assert.equal(readFileSync(dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const input = values => ({
    id: 'role-domain-' + randomUUID(), title: 'Ordinary task role',
    acceptance: 'Keep fresh role IDs in the declared role domain.', ...values,
  });
  const committedTask = receipt => {
    assert.equal(Object.hasOwn(receipt, 'task'), false);
    assert.equal(receipt.target.kind, 'task');
    const task = store.getTask(receipt.target.id);
    assert.equal(task.revision, receipt.revision);
    return task;
  };
  const create = values => committedTask(store.createTask(input(values), context(actor)));
  const edit = (task, fields) => committedTask(store.editTask(task.id, fields, context(actor, task)));
  return { store, actor, input, create, edit };
}

test('fresh create refuses a padded role ID before durable task/event/receipt effects', t => {
  const f = fixture(t), input = f.input({ role: ' reviewer ' }), request = context(f.actor);
  const events = f.store.events({ limit: 1000 }).items;
  assert.throws(() => {
    f.store.createTask(input, request);
    t.diagnostic(JSON.stringify({ unexpectedlyStoredRole: f.store.getTask(input.id).role }));
  }, { code: 'INVALID_INPUT' });
  assert.throws(() => f.store.getTask(input.id), { code: 'TASK_NOT_FOUND' });
  assert.deepEqual(f.store.events({ limit: 1000 }).items, events);
  assert.equal(f.store.getRequest(request.requestId), null);
});

test('authorized edit refuses a padded role ID without changing task/event/receipt', t => {
  const f = fixture(t), task = f.create({ role: 'reviewer' }), request = context(f.actor, task);
  const events = f.store.events({ limit: 1000 }).items;
  assert.throws(() => {
    f.store.editTask(task.id, { role: ' reviewer ' }, request);
    t.diagnostic(JSON.stringify({ unexpectedlyStoredRole: f.store.getTask(task.id).role }));
  }, { code: 'INVALID_INPUT' });
  assert.deepEqual(f.store.getTask(task.id), task);
  assert.deepEqual(f.store.events({ limit: 1000 }).items, events);
  assert.equal(f.store.getRequest(request.requestId), null);
});

test('fresh task role writes preserve Unicode, the 200-unit boundary and valid unregistered IDs', t => {
  const f = fixture(t), role = '🙂'.repeat(100);
  assert.equal(role.length, 200);
  const task = f.create({ role });
  assert.equal(f.store.getTask(task.id).role, role);
  const changed = f.edit(task, { role: 'review résumé' });
  assert.equal(changed.role, 'review résumé');
  assert.equal(f.store.getTask(task.id).role, 'review résumé');
});

test('fresh task role writes preserve omitted and null defaults and edit omission', t => {
  const f = fixture(t), omitted = f.create({}), explicitNull = f.create({ role: null });
  assert.equal(omitted.role, null);
  assert.equal(explicitNull.role, null);
  const task = f.create({ role: 'unregistered-reviewer' });
  const retitled = f.edit(task, { title: 'Changed title' });
  assert.equal(retitled.role, task.role);
  const cleared = f.edit(retitled, { role: null });
  assert.equal(cleared.role, null);
  assert.equal(f.store.getTask(task.id).role, null);
});
