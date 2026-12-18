import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store.mjs';

const LIMIT = '🙂'.repeat(5000);
const OVER = LIMIT + 'x';
assert.equal(LIMIT.length, 10000);
assert.equal(OVER.length, 10001);
const context = (actor, task) => ({
  requestId: randomUUID(), actor,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'shift-create-text-bound-'));
  const dbPath = join(root, 'coordination.sqlite');
  const actor = { sessionUuid: randomUUID(), name: 'Create-boundary fixture holder' };
  const store = openStore({
    adapter: 'sqlite', dbPath, projectId: 'create-text-bound-fixture', initialize: true,
    authorize: ({ action, actor: caller }) => action === 'edit'
      ? caller.sessionUuid === actor.sessionUuid : undefined,
  });
  t.after(() => {
    const errors = [];
    try { store.close(); } catch (error) { errors.push(error); }
    try { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Create-boundary cleanup failed.');
  });
  assert.equal(readFileSync(dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const input = values => ({
    id: 'boundary-' + randomUUID(), title: 'Ordinary task-field boundary',
    acceptance: 'Preserve supported source and next-action bounds.', ...values,
  });
  const create = values => {
    const fields = input(values);
    const receipt = store.createTask(fields, context(actor));
    assert.deepEqual(receipt.target, { kind: 'task', id: fields.id });
    const task = store.getTask(fields.id);
    assert.equal(task.revision, receipt.revision);
    return task;
  };
  return { store, actor, input, create };
}

function refusedCreate(t, f, values) {
  const input = f.input(values), request = context(f.actor);
  const events = f.store.events({ limit: 1000 }).items;
  assert.throws(() => {
    const result = f.store.createTask(input, request);
    const actual = f.store.getTask(result.target.id);
    t.diagnostic(JSON.stringify({
      unexpectedlyCreated: actual.id,
      fields: Object.keys(values).map(field => ({
        field, type: typeof actual[field],
        utf16Length: typeof actual[field] === 'string' ? actual[field].length : null,
      })),
    }));
  }, { code: 'INVALID_INPUT' });
  assert.throws(() => f.store.getTask(input.id), { code: 'TASK_NOT_FOUND' });
  assert.deepEqual(f.store.events({ limit: 1000 }).items, events);
  assert.equal(f.store.getRequest(request.requestId), null);
}

for (const field of ['source', 'nextAction']) {
  test('create preserves exactly10000 UTF-16 units in ' + field, t => {
    const f = fixture(t), task = f.create({ [field]: LIMIT });
    assert.equal(task[field], LIMIT);
    assert.equal(f.store.getTask(task.id)[field], LIMIT);
  });

  test('create refuses10001 UTF-16 units in ' + field + ' without a durable effect', t => {
    const f = fixture(t);
    refusedCreate(t, f, { [field]: OVER });
  });
}

test('create refuses an ordinary non-string source object without a durable effect', t => {
  const f = fixture(t);
  refusedCreate(t, f, { source: { ref: 'fixture://wrong-field-type' } });
});

test('existing edit path retains the same source and next-action overflow refusals', t => {
  const f = fixture(t), task = f.create({ source: '', nextAction: '' });
  const events = f.store.events({ limit: 1000 }).items;
  for (const field of ['source', 'nextAction']) {
    const request = context(f.actor, task);
    assert.throws(() => f.store.editTask(task.id, { [field]: OVER }, request), { code: 'INVALID_INPUT' });
    assert.deepEqual(f.store.getTask(task.id), task);
    assert.deepEqual(f.store.events({ limit: 1000 }).items, events);
    assert.equal(f.store.getRequest(request.requestId), null);
  }
});

test('create continues to accept omitted and explicitly empty optional source/next-action fields', t => {
  const f = fixture(t), omitted = f.create({}), empty = f.create({ source: '', nextAction: '' });
  assert.equal(typeof omitted.source, 'string');
  assert.equal(omitted.nextAction, '');
  assert.equal(empty.source, '');
  assert.equal(empty.nextAction, '');
  assert.deepEqual(f.store.getTask(empty.id), empty);
});

test('create preserves a valid128-character resource identifier', t => {
  const f = fixture(t), resource = 'A' + '.:_-'.repeat(31) + 'abc';
  assert.equal(resource.length, 128);
  const task = f.create({ resource });
  assert.equal(task.resource, resource);
  assert.equal(f.store.getTask(task.id).resource, resource);
});

test('create refuses a129-character resource identifier without a durable effect', t => {
  const f = fixture(t);
  refusedCreate(t, f, { resource: 'a'.repeat(129) });
});

test('create refuses an internal-space resource identifier without a durable effect', t => {
  const f = fixture(t);
  refusedCreate(t, f, { resource: 'floor 2' });
});

test('create preserves explicit null and omitted unbound resources', t => {
  const f = fixture(t), omitted = f.create({}), explicit = f.create({ resource: null });
  assert.equal(omitted.resource, null);
  assert.equal(explicit.resource, null);
  assert.equal(f.store.getTask(explicit.id).resource, null);
});
