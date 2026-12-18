import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalJSON, openStore } from '../src/store.mjs';

// Create-only reception. The original eleven-case donor
// oracle remains unchanged in Git; this file does not exercise edit or resource policy.
const LIMIT = '🙂'.repeat(5000);
const OVER = LIMIT + 'x';
const NOW = 2000000000000;
const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Optional-text fixture' };
assert.equal(LIMIT.length, 10000);
assert.equal(OVER.length, 10001);
const context = task => ({
  actor: A, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});

function assertCreate(store, input, request, result) {
  const receipt = store.getRequest(request.requestId);
  assert.deepEqual(receipt.result, result);
  assert.deepEqual(result.target, { kind: 'task', id: input.id });
  assert.equal(result.result.state, 'open');
  const expected = { projectId: 'create-optional-text', operation: 'create', targetId: null,
    actor: { ...A, role: null }, expectedRevision: null, assignmentId: null, input };
  assert.equal(receipt.digest, createHash('sha256').update(canonicalJSON(expected)).digest('hex'),
    'The digest binds the original input, not the defaults applied to the task.');
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 4096);
  const task = store.getTask(input.id);
  assert.equal(task.revision, result.revision);
  return task;
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'shift-create-optional-text-'));
  const dbPath = join(root, 'coordination.sqlite');
  const store = openStore({
    adapter: 'sqlite', dbPath, projectId: 'create-optional-text', initialize: true,
    now: () => NOW, leaseMs: 10000,
  });
  t.after(() => {
    try { store.close(); }
    finally { rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
  });
  assert.equal(readFileSync(dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const input = fields => ({
    id: 'optional-text-' + randomUUID(), title: 'Preserve optional text',
    acceptance: 'Keep the original source and next action.', ...fields,
  });
  return { store, input, events: () => store.events({ limit: 1000 }).items };
}

function refusedCreate(f, fields) {
  const input = f.input(fields), request = context(), before = f.events();
  assert.throws(() => f.store.createTask(input, request), { code: 'INVALID_INPUT' });
  assert.throws(() => f.store.getTask(input.id), { code: 'TASK_NOT_FOUND' });
  assert.deepEqual(f.events(), before, 'A refused create must not publish an event.');
  assert.equal(f.store.getRequest(request.requestId), null, 'A refused create must not publish a receipt.');
}

for (const field of ['source', 'nextAction']) {
  test('create preserves exactly 10000 UTF-16 units of emoji in ' + field, t => {
    const f = fixture(t), input = f.input({ [field]: LIMIT }), request = context();
    const result = f.store.createTask(input, request);
    const task = assertCreate(f.store, input, request, result);
    assert.equal(task[field], LIMIT);
    assert.equal(f.events().length, 1);
  });

  test('create refuses 10001 UTF-16 units in ' + field + ' without task, event or receipt', t => {
    refusedCreate(fixture(t), { [field]: OVER });
  });

  test('create receipt precedes current state and changed overlong ' + field + ' validation', t => {
    const f = fixture(t), input = f.input({ [field]: LIMIT }), request = context();
    const original = f.store.createTask(input, request);
    const receipt = f.store.getRequest(request.requestId);
    assert.equal(receipt.operation, 'create');
    const task = assertCreate(f.store, input, request, original);

    // Change the task through its real public lifecycle, never by editing SQLite.
    const claim = f.store.claimTask(input.id, {}, context(task));
    const current = f.store.getTask(input.id);
    assert.equal(current.revision, claim.revision);
    assert.equal(current.revision, original.revision + 1);
    assert.equal(current.state, 'in_progress');
    assert.equal(current.assignment.holder.sessionUuid, A.sessionUuid);
    const beforeReplay = f.events();

    const replay = f.store.createTask(input, request, { includeOutcome: true });
    assert.equal(replay.replayed, true);
    assert.deepEqual(replay.result, original);
    assert.equal(replay.result.result.state, 'open', 'The receipt retains its original create result.');
    assert.deepEqual(f.store.getTask(input.id), current);
    assert.deepEqual(f.store.getRequest(request.requestId), receipt);
    assert.deepEqual(f.events(), beforeReplay);

    assert.throws(() => f.store.createTask({ ...input, [field]: OVER }, request),
      { code: 'REQUEST_ID_CONFLICT' }, 'Changed intent must conflict before fresh field validation.');
    assert.deepEqual(f.store.getTask(input.id), current);
    assert.deepEqual(f.store.getRequest(request.requestId), receipt);
    assert.deepEqual(f.events(), beforeReplay);
  });
}

test('create rejects non-string optional text, including false and zero, without durable effects', t => {
  const f = fixture(t);
  for (const field of ['source', 'nextAction']) {
    for (const value of [false, 0, { ref: 'fixture:wrong-type' }, ['fixture:wrong-type']]) {
      refusedCreate(f, { [field]: value });
    }
  }
  assert.deepEqual(f.events(), []);
});

test('create keeps omitted, null and empty optional-text defaults and the original intent', t => {
  const f = fixture(t), defaultSource = 'agent:' + A.sessionUuid;
  const cases = [
    { fields: {}, source: defaultSource, nextAction: '' },
    { fields: { source: null, nextAction: null }, source: defaultSource, nextAction: '' },
    { fields: { source: '', nextAction: '' }, source: '', nextAction: '' },
    { fields: { source: null, nextAction: 'Explicit next step' }, source: defaultSource, nextAction: 'Explicit next step' },
    { fields: { source: 'fixture:explicit-source', nextAction: null }, source: 'fixture:explicit-source', nextAction: '' },
  ];
  for (const { fields, source, nextAction } of cases) {
    const input = f.input(fields), request = context();
    const result = f.store.createTask(input, request);
    const task = assertCreate(f.store, input, request, result);
    assert.equal(task.source, source);
    assert.equal(task.nextAction, nextAction);
  }
  assert.equal(f.events().length, cases.length);
});
