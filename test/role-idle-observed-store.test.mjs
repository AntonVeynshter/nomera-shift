import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openStore } from '../src/store.mjs';
import { recommendRoleTask, roleJoinClaimInput, summarizeRoles } from '../src/roles.mjs';
import { prepareTaskRecord, writeTaskRecord } from '../src/sqlite-task-records.mjs';
import { writeTaskProjection } from '../src/sqlite-projection.mjs';
import { encodeSqlString } from '../src/sqlite-utf8-strings.mjs';

const max = Number.MAX_SAFE_INTEGER;
const role = { id: 'work', criticality: 'critical', capacity: 1 };
const now = Date.UTC(2026, 11, 10, 12);

for (const [name, adjust, refusal] of [
  ['differing generations', task => { task.assignment.generation++; }, 'STALE_ASSIGNMENT'],
  ['revision exhausted', task => { task.revision = max; }, 'REVISION_EXHAUSTED'],
  ['blank ID', task => { task.assignment.id = '  '; }, 'INVALID_INPUT'],
  ['oversize ID', task => { task.assignment.id = 'a'.repeat(201); }, 'INVALID_INPUT'],
  ['boundary ID', task => { task.assignment.id = 'ø'.repeat(200); }, null],
  ['matching final generation', task => { task.assignmentGeneration = task.assignment.generation = max; }, null],
]) {
  test('idle assignment advice agrees with a fresh native claim: ' + name, t => {
    const dir = mkdtempSync(join(tmpdir(), 'shift-idle-observed-'));
    const actor = { sessionUuid: randomUUID(), name: 'Current worker' };
    const options = { dbPath: join(dir, 'authority.sqlite'), now: () => now,
      projectId: 'idle-observed', rolePolicies: { work: role } };
    let store = openStore({ ...options, initialize: true });
    t.after(() => {
      try { store.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
    });
    const context = task => ({ actor, requestId: randomUUID(), expectedRevision: task.revision,
      assignmentId: task.assignment?.id ?? null, assignmentGeneration: task.assignmentGeneration });
    for (const [id, priority] of [['idle', 0], ['other', 4]]) {
      store.createTask({ id, priority, title: id, role: role.id,
        acceptance: 'Recommend an actionable record.' }, { actor, requestId: randomUUID() });
    }
    store.claimTask('idle', {}, context(store.getTask('idle')));
    const original = store.getTask('idle');
    store.close();
    // The disposable fixture seeds only the boundary being tested. The current
    // native record and its metadata index must describe the same assignment.
    adjust(original);
    const db = new DatabaseSync(options.dbPath);
    try {
      db.exec('BEGIN IMMEDIATE');
      const { native_revision: revision } = db.prepare('SELECT native_revision FROM tasks WHERE id=?')
        .get(encodeSqlString(original.id));
      writeTaskRecord(db, prepareTaskRecord(original), revision);
      writeTaskProjection(db, original, revision);
      db.exec('COMMIT');
    } finally { db.close(); }
    store = openStore(options);
    const before = store.events();
    const input = roleJoinClaimInput();
    const view = store.getRoleContext([role.id], { actor, includeExpired: true, continuationInput: input });
    assert.deepEqual(view.continuationAdmission.taskIds, ['idle']);
    const [row] = summarizeRoles(view.tasks, [role], { actor, now });
    assert.deepEqual(row.ownTaskIds, ['idle']);
    assert.equal(row.availableSlots, 0);
    const advice = recommendRoleTask(view.tasks, [role], { actor, now,
      candidates: view.candidates, continuationAdmission: view.continuationAdmission });
    if (refusal) {
      const attempt = context(original);
      assert.throws(() => store.claimTask('idle', input, attempt), { code: refusal });
      assert.equal(store.getRequest(attempt.requestId), null);
    }
    assert.deepEqual(store.events(), before);
    assert.deepEqual(store.getTask('idle'), original);
    assert.equal(advice.action, refusal ? 'claim' : 'continue');
    const wanted = refusal ? 'other' : 'idle';
    assert.equal(advice.task.id, wanted);
    const receipt = store.claimTask(wanted, input, context(advice.task));
    assert.equal(receipt.target.id, wanted);
    assert.equal(store.getTask(wanted).assignment.holder.sessionUuid, actor.sessionUuid);
    assert.deepEqual(store.getTask('idle').assignment, original.assignment);
    if (refusal) assert.deepEqual(store.getTask('idle'), original);
  });
}
