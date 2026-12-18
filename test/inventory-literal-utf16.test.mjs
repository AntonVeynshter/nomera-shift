import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, readTaskInventory } from '../src/store.mjs';

const literal = '\uFFFD';

function freshTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.id, receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function fixture(t) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'shift-inventory-literal-utf16-')));
  const options = { adapter: 'sqlite', dbPath: join(directory, 'coordination.sqlite'),
    projectId: 'inventory-literal-utf16-fixture', initialize: false };
  const store = openStore({ ...options, initialize: true });
  let closed = false;
  const close = () => { if (!closed) { store.close(); closed = true; } };
  t.after(() => {
    try { close(); }
    finally {
      rmSync(directory, { recursive: true, force: true });
      assert.equal(existsSync(directory), false);
    }
  });
  assert.equal(readFileSync(options.dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const actor = { sessionUuid: randomUUID(), name: 'Literal UTF-16 fixture' };
  const create = (input, requestId = randomUUID()) => {
    const result = store.createTask({ ...input,
      acceptance: 'Preserve literal matching against the original task fields.' },
    { actor, requestId });
    const task = freshTask(store, result);
    assert.equal(task.id, input.id);
    assert.equal(task.title, input.title);
    return task;
  };
  return { options, store, create, close };
}

for (const [field, inputs] of [
  ['ID', [
    { id: 'lone-\uD800-tail', title: 'Plain first title' },
    { id: 'real-\uFFFD-tail', title: 'Plain second title' },
  ]],
  ['title', [
    { id: 'a-lone-title', title: 'Before \uD800 after' },
    { id: 'b-real-title', title: 'Before \uFFFD after' },
  ]],
]) {
  test('SQLite literal search distinguishes U+FFFD from a lone UTF-16 unit in the task ' + field, t => {
    const f = fixture(t), rejectedRequestId = randomUUID();
    const before = readTaskInventory(f.options), beforeEvents = f.store.events({ limit: 1000 });
    assert.throws(() => f.create(inputs[0], rejectedRequestId), error => {
      assert.equal(error.code, 'INVALID_INPUT');
      assert.match(error.message, /surrogate/i);
      if (field === 'ID') assert.match(error.details.field, /(?:^|\.)(?:id|taskId|taskIds\[\d+\])$/);
      else assert.equal(error.details.field, 'input["receipt"]["result"]["task"]["title"]');
      return true;
    });
    assert.deepEqual(readTaskInventory(f.options), before);
    assert.deepEqual(f.store.events({ limit: 1000 }), beforeEvents);
    assert.deepEqual(f.store.getRequestEvidence(rejectedRequestId),
      { receipt: null, committed: null, journalChecked: true });
    // The signed UTF-8 contract refuses the invalid unit before storage.
    // A valid pair retains the original two-record non-aliasing/count checks.
    const nonmatching = f.create({ ...inputs[0],
      id: inputs[0].id.replace(/\uD800/g, '\u{10000}'),
      title: inputs[0].title.replace(/\uD800/g, '\u{10000}') });
    const genuine = f.create(inputs[1]);
    assert.equal(nonmatching.id.includes(literal) || nonmatching.title.includes(literal), false);
    assert.equal(genuine.id.includes(literal) || genuine.title.includes(literal), true);
    f.close();

    // Distinct ASCII prefixes avoid the separately covered task-key collision.
    // Read through the public inventory API after reopening the real authority.
    const all = readTaskInventory(f.options, { limit: 100 });
    assert.deepEqual(all.tasks, [nonmatching, genuine]);
    assert.equal(all.total, 2);
    assert.equal(all.countsByState.open, 2);

    const selected = readTaskInventory(f.options, { literal, limit: 100 });
    t.diagnostic(JSON.stringify({ field, ids: selected.tasks.map(task => task.id),
      titles: selected.tasks.map(task => task.title), total: selected.total,
      sourceTotal: selected.sourceTotal, open: selected.countsByState.open }));
    assert.ok(selected.tasks.some(task => task.id === genuine.id),
      'The actual replacement-character match must remain discoverable.');
    assert.deepEqual(selected.tasks, [genuine],
      'A well-formed literal must match the original fields without UTF-8 replacement aliases.');
    assert.deepEqual(selected.filter, { literal });
    assert.equal(selected.total, 1);
    assert.equal(selected.sourceTotal, 2);
    assert.equal(selected.returned, 1);
    assert.equal(selected.nextOffset, null);
    assert.equal(selected.countsByState.open, 1);
    assert.equal(Object.values(selected.countsByState).reduce((sum, count) => sum + count, 0), 1);
  });
}
