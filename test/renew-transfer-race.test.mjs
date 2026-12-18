import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store.mjs';

for (const first of ['renew', 'transfer']) {
  test('voluntary handoff and live renewal: ' + first + ' commits first', t => {
    const root = mkdtempSync(join(tmpdir(), 'shift-renew-transfer-'));
    let peer, observer;
    t.after(() => {
      try { observer?.close(); }
      finally {
        try { peer?.close(); }
        finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
      }
    });

    let now = 2_000_000_000_000;
    const settings = { dbPath: join(root, 'state.sqlite'), projectId: 'handoff',
      rolePolicies: { writer: { capacity: 1 } }, leaseMs: 10_000, now: () => now };
    const holder = { sessionUuid: randomUUID(), name: 'Owner' };
    const successor = { sessionUuid: randomUUID(), name: 'Successor' };
    peer = openStore({ ...settings, initialize: true });
    const create = id => peer.createTask({ id, title: id, role: 'writer', resource: 'work:' + id,
      acceptance: 'Continue the same work.', nextAction: 'Begin.' }, { actor: holder, requestId: randomUUID() });
    const id = 'first', created = create(id);
    create('next');
    peer.claimTask(id, {}, { actor: holder, requestId: randomUUID(), expectedRevision: created.revision,
      assignmentId: null, assignmentGeneration: 0 });
    const before = peer.getTask(id), history = peer.events().items;
    const fences = { actor: holder, expectedRevision: before.revision,
      assignmentId: before.assignment.id, assignmentGeneration: before.assignmentGeneration };
    const renew = { ...fences, requestId: randomUUID(), expectedRenewalNumber: before.assignment.renewalNumber };
    const transfer = { ...fences, requestId: randomUUID() };
    const progress = { progress: 'First section complete.', evidence: 'fixture:first', nextAction: 'Second section.' };
    const handoff = { to: successor, reason: 'Continue with the next available writer.' };
    const issue = (store, action) => action === 'transfer'
      ? store.transferTask(id, handoff, transfer)
      : store.renewTask(id, progress, renew, { outcomeContext: { priorDispatch: 'none' } });

    // The second client already observed the old assignment when the first
    // client commits. No decision made on this stale snapshot may be reused.
    const second = first === 'renew' ? 'transfer' : 'renew';
    const expected = first === 'renew' ? ['transfer', 'claim'] : ['renew'];
    const observations = [];
    let winner;
    observer = openStore({ ...settings, authorize(input) {
      assert.equal(input.action, expected[observations.length]);
      assert.equal(input.actor.sessionUuid, input.action === 'claim' ? successor.sessionUuid : holder.sessionUuid);
      assert.deepEqual(input.task, before);
      observations.push(input.action);
      if (input.action === second) winner = issue(peer, first);
    } });
    now += 1000;
    assert.throws(() => issue(observer, second), { code: first === 'renew' ? 'STORE_BUSY' : 'REVISION_CONFLICT' });
    assert.deepEqual(observations, expected);
    assert.deepEqual(observer.getRequest(winner.requestId).result, winner);
    assert.equal(observer.getRequest(first === 'renew' ? transfer.requestId : renew.requestId), null);

    const checkpoint = first === 'renew' ? observer.getTask(id) : before;
    if (first === 'renew') {
      assert.deepEqual(observer.events().items, history);
      assert.equal(winner.eventSeq, null);
      assert.equal(checkpoint.revision, before.revision);
      assert.equal(checkpoint.assignment.renewalNumber, 1);
      assert.equal(checkpoint.assignment.progress, progress.progress);
      assert.equal(checkpoint.assignment.evidence, progress.evidence);
      assert.equal(checkpoint.assignment.expiresAt, winner.result.expiresAt);
    }
    now += 500;
    const handed = first === 'renew' ? issue(peer, 'transfer') : winner;
    const after = observer.getTask(id), events = observer.events().items;
    assert.equal(after.revision, before.revision + 1);
    assert.equal(after.assignmentGeneration, before.assignmentGeneration + 1);
    assert.equal(after.resource, before.resource);
    assert.equal(after.nextAction, checkpoint.nextAction);
    assert.notEqual(after.assignment.id, before.assignment.id);
    assert.deepEqual(after.assignment.holder, { ...successor, role: null });
    assert.equal(after.assignment.renewalNumber, 0);
    assert.equal(handed.result.assignmentId, after.assignment.id);
    assert.deepEqual(events.slice(0, -1), history);
    assert.equal(events.at(-1).action, 'transfer');
    assert.equal(events.at(-1).seq, handed.eventSeq);
    assert.deepEqual(events.at(-1).details.previousAssignment, checkpoint.assignment);
    assert.equal(peer.nextTask({ role: 'writer', actor: holder }), null);
    assert.equal(peer.nextTask({ role: 'writer', actor: successor }).id, 'next');

    now += 500;
    const nextReceipt = peer.renewTask(id, { progress: 'Second section.', evidence: 'fixture:second' },
      { actor: successor, requestId: randomUUID(), expectedRevision: after.revision,
        assignmentId: after.assignment.id, assignmentGeneration: after.assignmentGeneration, expectedRenewalNumber: 0 });
    const current = peer.getTask(id);
    assert.equal(nextReceipt.eventSeq, null);
    assert.equal(current.revision, after.revision);
    assert.equal(current.assignment.id, after.assignment.id);
    assert.equal(current.assignment.renewalNumber, 1);
    assert.equal(current.assignment.progressRef.requestId, nextReceipt.requestId);
    assert.deepEqual(issue(observer, 'transfer'), handed);
    if (first === 'renew') assert.deepEqual(issue(observer, 'renew'), winner);
    else {
      assert.throws(() => issue(peer, 'renew'), { code: 'REVISION_CONFLICT' });
      assert.equal(peer.getRequest(renew.requestId), null);
    }
    assert.deepEqual(observations, expected, 'Historical calls must replay without new observations.');
    assert.deepEqual(observer.getTask(id), current);
    assert.deepEqual(observer.events().items, events);
  });
}
