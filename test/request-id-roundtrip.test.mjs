import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canonicalJSON, openStore } from '../src/store.mjs';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-request-id-roundtrip-'));
  const dbPath = join(directory, 'coordination.sqlite');
  const actor = { sessionUuid: randomUUID(), name: 'Request identity fixture' };
  const handles = new Set();
  const close = () => {
    const failures = [];
    for (const store of handles) {
      try { store.close(); } catch (error) { failures.push(error); }
    }
    handles.clear();
    if (failures.length) throw new AggregateError(failures, 'Fixture stores did not close.');
  };
  t.after(() => {
    try { close(); }
    finally { rmSync(directory, { recursive: true, force: true }); }
  });
  const open = (initialize = false) => {
    const store = openStore({ adapter: 'sqlite', dbPath,
      projectId: 'request-id-roundtrip-fixture', initialize });
    handles.add(store); return store;
  };
  const store = open(true);
  assert.equal(readFileSync(dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const create = (requestId, index = 0) => {
    const input = { id: 'request-effect-' + index, title: 'Intended effect ' + index,
      acceptance: 'Preserve each distinct request and its original result.' };
    const context = { actor, requestId };
    const result = store.createTask(input, context);
    return { input, context, result };
  };
  return { store, actor, create, reopen: () => { close(); return open(); } };
}

function assertReceipt(store, operation) {
  const { context, input, result } = operation;
  const receipt = store.getRequest(context.requestId);
  assert.equal(receipt.requestId, context.requestId);
  assert.equal(receipt.result.requestId, context.requestId);
  assert.deepEqual(receipt.result, result);
  assert.equal(result.target.id, input.id);
  assert.equal(result.revision, 1);
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.equal(Object.hasOwn(result, 'task'), false);
  assert.equal(Object.hasOwn(result, 'request'), false);
  const request = { projectId: 'request-id-roundtrip-fixture', operation: 'create', targetId: null,
    actor: { ...context.actor, role: null }, expectedRevision: null, assignmentId: null, input };
  const digest = createHash('sha256').update(canonicalJSON(request)).digest('hex');
  assert.equal(receipt.digest, digest);
  assert.equal(result.digest, digest);
  return receipt;
}

test('unpaired request IDs fail by field without creating a replacement-character receipt', t => {
  const f = fixture(t);
  const malformed = ['receipt-\uD800', 'receipt-\uD801', 'receipt-\uDC00'];
  const invalid = error => error.code === 'INVALID_INPUT' && error.details?.field === 'requestId';
  for (const id of malformed) assert.throws(() => f.create(id), invalid);
  assert.deepEqual(f.store.events().items, []);
  assert.equal(f.store.getRequest('receipt-\uFFFD'), null);

  const valid = f.create('receipt-\uFFFD'), reopened = f.reopen();
  const before = reopened.events().items;
  assert.equal(before.length, 1);
  for (const id of malformed) {
    assert.throws(() => reopened.getRequest(id), invalid);
    assert.throws(() => reopened.createTask(valid.input, { ...valid.context, requestId: id }), invalid);
  }
  assertReceipt(reopened, valid);
  assert.deepEqual(reopened.events().items, before);
});

test('an absent distinct scalar ID has no receipt and lookup makes no change after reopen', t => {
  const f = fixture(t), operation = f.create('receipt-\uD800\uDC00');
  const reopened = f.reopen();
  const before = { task: reopened.getTask(operation.input.id), events: reopened.events().items };
  assert.equal(reopened.getRequest('receipt-\uD801\uDC00'), null);
  assert.deepEqual({ task: reopened.getTask(operation.input.id), events: reopened.events().items }, before);
  assertReceipt(reopened, operation);
});

for (const [label, ids] of [
  ['well-formed Unicode', ['receipt-\u03A9', 'receipt-\uD83D\uDE00']],
  ['canonically equivalent but distinct', ['receipt-\u00e9', 'receipt-e\u0301']],
  ['valid pairs at the 200-unit boundary', ['a'.repeat(198) + '\uD800\uDC00', 'a'.repeat(198) + '\uD801\uDC00']],
]) {
  test(label + ' request IDs commit independently and replay their own historical results', t => {
    const f = fixture(t);
    const operations = ids.map((id, index) => f.create(id, index));
    const receipts = operations.map(operation => assertReceipt(f.store, operation));
    assert.deepEqual(f.store.events({ limit: 1000 }).items.map(event => event.details.requestId), ids);
    for (const operation of operations) {
      const task = f.store.getTask(operation.result.target.id);
      assert.equal(task.revision, operation.result.revision);
      f.store.commentTask(task.id, { kind: 'note', text: 'Later state must survive create replay.' }, {
        actor: f.actor, requestId: randomUUID(), expectedRevision: task.revision,
        assignmentId: task.assignment?.id ?? null, assignmentGeneration: task.assignmentGeneration,
      });
    }
    const reopened = f.reopen();
    const observe = () => ({
      tasks: operations.map(operation => reopened.getTask(operation.result.target.id)),
      events: reopened.events({ limit: 1000 }).items,
    });
    const beforeReplay = observe();
    assert.equal(beforeReplay.events.length, 4);
    for (const [index, operation] of operations.entries()) {
      assert.deepEqual(reopened.createTask(operation.input, operation.context), operation.result);
      assert.deepEqual(assertReceipt(reopened, operation), receipts[index]);
      assert.deepEqual(observe(), beforeReplay, 'Replay must not create another effect or restore old state.');
      assert.throws(() => reopened.createTask(
        { ...operation.input, title: 'Changed intent for the same request.' }, operation.context),
      { code: 'REQUEST_ID_CONFLICT' });
      assert.deepEqual(observe(), beforeReplay, 'A conflicting replay must not change task or history.');
    }
  });
}
