import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { initializeProject, taskStoreOptions } from '../src/profile-composition.mjs';
import { openStore, readRoleContext } from '../src/store.mjs';
import { verifyTaskCriterion, validateTaskVerification } from '../src/verification.mjs';
import { recommendRoleTask, roleJoinClaimInput, summarizeRoles } from '../src/roles.mjs';

const NOW = 2000000000000;
const A = { sessionUuid: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'Awaiting author owner' };
const B = { sessionUuid: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', name: 'Productive owner' };
const C = { sessionUuid: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc', name: 'Next contender' };
const context = (actor, task) => ({
  actor, requestId: randomUUID(),
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
});

test('real SQLite author-wait history frees productive capacity consistently with role projection', t => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-productive-capacity-')));
  let store;
  t.after(() => {
    try { store?.close(); }
    finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
  const profile = initializeProject(root, { id: 'productive-capacity' });
  const artifact = 'result.txt', body = 'The agreed artifact is complete; author acceptance remains pending.\n';
  fs.writeFileSync(path.join(root, artifact), body);
  const expectedSha256 = createHash('sha256').update(body).digest('hex');
  const registry = [{ id: 'delivery', criticality: 'critical', capacity: 1 }];
  const options = taskStoreOptions(profile);
  store = openStore({
    ...options, initialize: true, now: () => NOW, leaseMs: 10000,
    rolePolicies: { delivery: { capacity: 1 } },
    authorize: ({ action, actor, task }) => action === 'finish'
      ? profile.acceptance?.technicalAcceptance === 'current-holder'
        && task.assignment?.holder?.sessionUuid === actor.sessionUuid
      : undefined,
    verifyEvidence: argument => validateTaskVerification(profile, argument),
  });
  assert.equal(fs.readFileSync(options.dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const committedTask = receipt => {
    assert.equal(Object.hasOwn(receipt, 'task'), false);
    assert.equal(receipt.target.kind, 'task');
    const task = store.getTask(receipt.target.id);
    assert.equal(task.revision, receipt.revision);
    return task;
  };
  const create = id => committedTask(store.createTask({
    id, title: 'Productive capacity ' + id, role: 'delivery',
    acceptance: {
      criterion: { type: 'sha256', artifact, expectedSha256 },
      requiresAuthorAcceptance: true,
    },
  }, context(A)));
  const history = id => store.events({ taskId: id, limit: 1000 }).items;
  const first = create('awaiting-author');
  const held = committedTask(store.claimTask(first.id, {}, context(A, first)));
  const second = create('next-worker');

  const deniedBefore = context(B, second), beforeFinishEvents = store.events({ limit: 1000 }).items;
  assert.throws(() => store.claimTask(second.id, {}, deniedBefore), { code: 'ROLE_BUSY' });
  assert.deepEqual(store.getTask(second.id), second);
  assert.deepEqual(store.events({ limit: 1000 }).items, beforeFinishEvents);
  assert.equal(store.getRequest(deniedBefore.requestId), null);

  // Real M04 proof publication and validation; no permissive evidence stub.
  const proof = verifyTaskCriterion(profile, held, A, { now: () => new Date(NOW) });
  assert.equal(proof.kind, 'technical-sha256');
  assert.equal(proof.artifact.sha256, expectedSha256);
  assert.equal(proof.artifact.bytes, Buffer.byteLength(body));
  const proofFile = path.join(profile.privateRoot, 'verifications', proof.id + '.json');
  const proofBytes = fs.readFileSync(proofFile);
  assert.deepEqual(JSON.parse(proofBytes.toString('utf8')), proof);
  const finishInput = { verification: { ref: proof.ref } }, finishContext = context(A, held);
  const finished = store.finishTask(first.id, finishInput, finishContext);
  const awaiting = store.getTask(first.id), waitingEvents = history(first.id);
  const finishReceipt = store.getRequest(finishContext.requestId);
  assert.equal(finished.target.id, awaiting.id);
  assert.equal(finished.revision, awaiting.revision);
  assert.equal(awaiting.state, 'awaiting_author');
  assert.equal(awaiting.revision, held.revision + 1);
  assert.deepEqual(awaiting.assignment, held.assignment);
  assert.equal(awaiting.assignmentGeneration, held.assignmentGeneration);
  assert.equal(awaiting.evidence, proof.ref);
  assert.equal(awaiting.authorAcceptance, null);
  assert.deepEqual(awaiting.acceptance, held.acceptance);
  assert.equal(finishReceipt.operation, 'finish');
  assert.deepEqual(finishReceipt.result, finished);
  assert.equal(waitingEvents.at(-1).action, 'technical_acceptance');
  assert.equal(waitingEvents.at(-1).details.requestId, finishContext.requestId);
  assert.ok(Date.parse(awaiting.assignment.expiresAt) > NOW, 'Historical lease is still live.');

  // Admission must free the actual seat, not only display an advisory vacancy.
  const assigned = committedTask(store.claimTask(second.id, {}, context(B, second)));
  assert.equal(assigned.state, 'in_progress');
  assert.equal(assigned.assignment.holder.sessionUuid, B.sessionUuid);
  const third = create('same-worker');
  const alsoAssigned = committedTask(store.claimTask(third.id, {}, context(B, third)));
  assert.equal(alsoAssigned.assignment.holder.sessionUuid, B.sessionUuid);
  const fourth = create('another-worker');
  const deniedAfter = context(C, fourth), occupiedEvents = store.events({ limit: 1000 }).items;
  assert.throws(() => store.claimTask(fourth.id, {}, deniedAfter), { code: 'ROLE_BUSY' });
  assert.deepEqual(store.getTask(fourth.id), fourth);
  assert.deepEqual(store.events({ limit: 1000 }).items, occupiedEvents);
  assert.equal(store.getRequest(deniedAfter.requestId), null);
  assert.equal(store.nextTask({ role: 'delivery', actor: C }), null);
  assert.equal(store.nextTask({ role: 'delivery', actor: B }).id, fourth.id);

  const tasks = [first, second, third, fourth].map(task => store.getTask(task.id));
  const [row] = summarizeRoles(tasks, registry, { now: NOW, actor: B });
  assert.equal(row.status, 'covered');
  assert.equal(row.availableSlots, 0);
  assert.equal(row.holders.length, 1, 'Two productive tasks held by one person occupy one seat.');
  assert.equal(row.holders[0].sessionUuid, B.sessionUuid);
  assert.deepEqual(row.holders[0].taskIds, [second.id, third.id].sort());
  assert.deepEqual(row.ownTaskIds, [second.id, third.id].sort());
  assert.equal(row.activeTasks, 4);
  assert.equal(row.openTasks.length, 4);
  assert.equal(row.openTasksCoverage.expected, 4);
  assert.equal(row.openTasksCoverage.returned, 4);
  assert.equal(row.openTasksCoverage.omitted, 0);
  const retained = row.openTasks.find(task => task.id === first.id);
  assert.equal(retained.state, 'awaiting_author');
  assert.equal(retained.assignmentState, 'live');
  assert.equal(retained.lastKnownAssignment.id, held.assignment.id);
  assert.equal(retained.lastKnownAssignment.sessionUuid, A.sessionUuid);
  assert.equal(retained.lastKnownAssignment.expiresAt, held.assignment.expiresAt);

  // Later admission and a repeated finish cannot rewrite historical responsibility.
  assert.deepEqual(store.getTask(first.id), awaiting);
  assert.deepEqual(history(first.id), waitingEvents);
  assert.deepEqual(store.getRequest(finishContext.requestId), finishReceipt);
  assert.deepEqual(store.finishTask(first.id, finishInput, finishContext), finished);
  assert.deepEqual(store.events({ limit: 1000 }).items, occupiedEvents);
  assert.deepEqual(store.getTask(first.id), awaiting);
  assert.deepEqual(history(first.id), waitingEvents);
  assert.deepEqual(store.getRequest(finishContext.requestId), finishReceipt);
  assert.deepEqual(fs.readFileSync(proofFile), proofBytes);
  assert.equal(fs.readFileSync(path.join(root, artifact), 'utf8'), body);
});

for (const hours of [1, -2]) {
  test('SQLite seat summary and admission follow renewed expiry after clock shift of ' + hours + 'h', t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-renewed-seat-'));
    let store, contender, reader;
    t.after(() => {
      try { reader?.close(); }
      finally {
        try { contender?.close(); }
        finally {
          try { store?.close(); }
          finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
        }
      }
    });
    let now = NOW;
    const hour = 3_600_000;
    const registry = [{ id: 'delivery', criticality: 'critical', capacity: 1 }];
    const options = { adapter: 'sqlite', dbPath: path.join(root, 'seat.sqlite'), projectId: 'seat-window',
      now: () => now, leaseMs: 3 * hour, rolePolicies: { delivery: { capacity: 1 } } };
    store = openStore({ ...options, initialize: true });
    contender = openStore(options);
    reader = openStore({ ...options, readOnly: true });
    const create = id => {
      store.createTask({ id, role: 'delivery', title: id, acceptance: 'Check the assigned work.' }, context(A));
      return store.getTask(id);
    };
    const original = create('assigned'), waiting = create('waiting');
    store.claimTask(original.id, {}, context(A, original));
    const held = store.getTask(original.id), history = store.events().items;
    const filters = { actor: B, role: 'delivery', includeExpired: true };
    const check = (task, live) => {
      assert.deepEqual(reader.getTask(task.id), task);
      assert.equal(reader.nextTask(filters)?.id ?? null, live ? null : waiting.id);
      const view = readRoleContext(options, ['delivery'], filters);
      assert.equal(Date.parse(view.observedAt), now);
      const [row] = summarizeRoles(view.tasks, registry, { now, actor: B });
      const slot = row.openTasks.find(item => item.id === task.id);
      assert.equal(slot.assignmentState, live ? 'live' : 'expired');
      assert.equal(slot.lastKnownAssignment.expiresAt, task.assignment.expiresAt);
      assert.equal(row.status, live ? 'covered' : 'stale');
      assert.equal(row.availableSlots, live ? 0 : 1);
      assert.deepEqual(row.holders.map(h => h.sessionUuid), live ? [A.sessionUuid] : []);
      const next = recommendRoleTask(view.tasks, registry, { now, actor: B, candidates: view.candidates });
      assert.equal(next?.task.id ?? null, live ? null : waiting.id);
      if (!live) assert.equal(next.action, 'claim');
      const own = readRoleContext(options, ['delivery'], {
        actor: A, includeExpired: true, continuationInput: roleJoinClaimInput(),
      });
      const advice = recommendRoleTask(own.tasks, registry, { now, actor: A,
        candidates: own.candidates, continuationAdmission: own.continuationAdmission });
      assert.equal(advice.action, live ? 'continue' : 'claim');
      assert.equal(advice.task.id, live ? task.id : waiting.id);
      if (live) assert.deepEqual(advice.task.assignment, task.assignment);
      assert.deepEqual(store.getTask(task.id), task);
      assert.deepEqual(store.events().items, history);
    };

    check(held, true);
    now += hours * hour;
    const renewal = { ...context(A, held), expectedRenewalNumber: 0 };
    store.renewTask(held.id, { progress: 'Work continues.', evidence: 'fixture:seat' }, renewal);
    const current = store.getTask(held.id), expires = now + options.leaseMs;
    assert.equal(current.revision, held.revision);
    assert.equal(current.assignment.renewalNumber, 1);
    assert.equal(Date.parse(current.assignment.expiresAt), expires);
    // For extension the old deadline must not free a seat. For rollback,
    // the new deadline must free it even though the former lease would be live.
    now = Math.min(expires - 1, Date.parse(held.assignment.expiresAt));
    check(current, true);
    const denied = context(B, waiting);
    assert.throws(() => contender.claimTask(waiting.id, {}, denied), { code: 'ROLE_BUSY' });
    assert.equal(store.getRequest(denied.requestId), null);
    assert.deepEqual(store.getTask(waiting.id), waiting);
    now = expires;
    check(current, false);
    contender.claimTask(waiting.id, {}, context(B, waiting));
    assert.equal(reader.getTask(waiting.id).assignment.holder.sessionUuid, B.sessionUuid);
    assert.deepEqual(reader.getTask(held.id), current);
    assert.equal(store.events().items.length, history.length + 1);
  });
}
