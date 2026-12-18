import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { openStore, StoreError, readTaskInventory, readTaskSnapshot, readTaskHistoryPage,
  readRoleContext, readRolePolicy } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';

const ACTOR = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Read cleanup fixture' };
const ROLE = 'fixture.reader';
const CLOCK = Date.parse('2026-12-11T15:30:00.000Z');
const NOTE = 'Retained source text. '.repeat(1500);
const context = task => ({ actor: ACTOR, requestId: randomUUID(), ...(task ? {
  expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
  assignmentGeneration: task.assignmentGeneration,
} : {}) });

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'shift-store-read-cleanup-'));
  t.after(() => {
    rmSync(root, { recursive: true, force: true });
    assert.equal(existsSync(root), false);
  });
  const options = { dbPath: join(root, 'coordination.sqlite'), projectId: 'store-read-cleanup',
    now: () => CLOCK, authorize: () => true,
    rolePolicies: { [ROLE]: { capacity: 1 } }, rolePolicyAuthority: { roleIds: [ROLE] } };
  const store = openStore({ ...options, initialize: true });
  let task;
  const taskId = 'retained-read-task';
  try {
    store.createTask({ id: taskId, role: ROLE, title: 'Read the retained SQLite result.',
      acceptance: 'Preserve the complete observation when its connection closes.' }, context());
    task = store.getTask(taskId);
    store.claimTask(taskId, {}, context(task));
    task = store.getTask(taskId);
    store.commentTask(taskId, { kind: 'note', text: NOTE }, context(task));
    task = store.getTask(taskId);
    store.updateRolePolicy({ upsert: [{ id: ROLE, capacity: 1, criticality: 'normal',
      description: 'A retained role definition.', instructions: 'Keep the actual read result.' }] },
    { actor: ACTOR, requestId: randomUUID(), expectedPolicyRevision: null });
  } finally { store.close(); }
  const exported = () => {
    const client = createSqliteClient({ ...options, readOnly: true });
    try { return client.call('export'); } finally { client.close(); }
  };
  return { options, task, exported };
}

function failRealClose(t, invoke) {
  const original = DatabaseSync.prototype.close;
  const details = { phase: 'fixture-native-close' };
  const cleanupError = Object.assign(new Error('The real SQLite close completed, then reported EIO.'),
    { code: 'EIO', details });
  let closes = 0, error;
  const replacement = t.mock.method(DatabaseSync.prototype, 'close', function (...args) {
    closes++;
    Reflect.apply(original, this, args);
    throw cleanupError;
  });
  try { invoke(); } catch (cause) { error = cause; }
  finally { replacement.mock.restore(); }
  return { error, cleanupError, details, closes };
}

const reads = [
  ['readTaskInventory', f => readTaskInventory(f.options, { limit: 10 })],
  ['readTaskSnapshot', f => readTaskSnapshot(f.options, f.task.id)],
  ['readTaskHistoryPage', f => readTaskHistoryPage(f.options, f.task.id, 'comments')],
  ['readRoleContext', f => readRoleContext(f.options, [ROLE], { actor: ACTOR })],
  ['readRolePolicy', f => readRolePolicy(f.options, { roleIds: [ROLE] })],
];

for (const [name, read] of reads) {
  test(name + ' retains its actual result on the same sole SQLite close error', t => {
    const f = fixture(t), before = f.exported();
    const expected = read(f);
    assert.ok(expected && typeof expected === 'object');
    if (name === 'readTaskSnapshot') {
      assert.equal(expected.comments[0].text, NOTE);
      assert.ok(Buffer.byteLength(JSON.stringify(expected), 'utf8') > 2048,
        'The retained result exceeds a compact error envelope.');
    }
    if (name === 'readRolePolicy') assert.equal(expected.roles[0].id, ROLE);
    assert.deepEqual(f.exported(), before, 'The ordinary observation is read-only.');
    const observed = failRealClose(t, () => read(f));
    assert.equal(observed.closes, 1);
    assert.deepEqual(f.exported(), before, 'A failed close adds no task, event, receipt or policy mutation.');
    assert.equal(observed.error, observed.cleanupError, 'The original cleanup error remains visible.');
    assert.equal(observed.error.details, observed.details);
    assert.deepEqual(observed.error.details, { phase: 'fixture-native-close' },
      'The result must not be copied into compact error details.');
    assert.equal(Object.hasOwn(observed.error, 'committed'), false, 'Reading is not a committed mutation.');
    assert.equal(Object.hasOwn(observed.error, 'result'), true, 'The completed read result must survive cleanup.');
    assert.deepEqual(observed.error.result, expected, 'The completed read remains available to its caller.');
  });
}

test('a real failed read stays primary when SQLite close also fails, without an invented result', t => {
  const f = fixture(t), before = f.exported();
  const observed = failRealClose(t, () => readTaskSnapshot(f.options, 'missing-task'));
  assert.equal(observed.closes, 1);
  assert.deepEqual(f.exported(), before);
  assert.ok(observed.error instanceof StoreError);
  assert.equal(observed.error.code, 'TASK_NOT_FOUND');
  assert.deepEqual(observed.error.details, { taskId: 'missing-task' });
  assert.equal(observed.error.cleanupError, observed.cleanupError);
  for (const error of [observed.error, observed.cleanupError]) {
    assert.equal(Object.hasOwn(error, 'result'), false);
    assert.equal(Object.hasOwn(error, 'committed'), false);
  }
  assert.deepEqual(observed.cleanupError.details, { phase: 'fixture-native-close' });
});
