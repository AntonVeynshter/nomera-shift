import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore } from '../src/store.mjs';

// The peer commits inside a real authorization observation, while the
// original connection still sees the pre-edit, pre-renewal WAL snapshot.
for (const first of ['edit', 'renew']) {
  test('title edit preserves concurrent checkpoint: ' + first + ' commits first', t => {
    const root = mkdtempSync(join(tmpdir(), 'shift-edit-renew-'));
    let peer, observer;
    t.after(() => {
      try { observer?.close(); }
      finally {
        try { peer?.close(); }
        finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
      }
    });
    const holder = { sessionUuid: randomUUID(), name: 'Holder' };
    const editor = { sessionUuid: randomUUID(), name: 'Editor' };
    const permit = ({ actor, action }) => action === 'edit' ? actor.sessionUuid === editor.sessionUuid : undefined;
    let now = 2_000_000_000_000;
    const settings = { projectId: 'edit-renew', dbPath: join(root, 'state.sqlite'),
      leaseMs: 10_000, now: () => now };
    peer = openStore({ ...settings, initialize: true, authorize: permit });
    const id = 'draft';
    const created = peer.createTask({ id, title: 'Original', acceptance: 'Keep the new checkpoint.',
      nextAction: 'Initial next step.', resource: 'workspace:one' }, { actor: holder, requestId: randomUUID() });
    peer.claimTask(id, {}, { actor: holder, requestId: randomUUID(), expectedRevision: created.revision,
      assignmentId: null, assignmentGeneration: 0 });
    const original = peer.getTask(id), events = peer.events().items;
    const title = { title: 'Revised title' };
    const checkpoint = { progress: 'Work retained.', evidence: 'fixture:checkpoint', nextAction: 'Continue here.' };
    const edit = { actor: editor, requestId: randomUUID(), expectedRevision: original.revision };
    const renew = { actor: holder, requestId: randomUUID(), expectedRevision: original.revision,
      assignmentId: original.assignment.id, assignmentGeneration: original.assignmentGeneration,
      expectedRenewalNumber: original.assignment.renewalNumber };
    const issue = (store, action) => action === 'edit'
      ? store.editTask(id, title, edit)
      : store.renewTask(id, checkpoint, renew, { outcomeContext: { priorDispatch: 'none' } });
    const second = first === 'edit' ? 'renew' : 'edit';
    let winner, calls = 0;
    observer = openStore({ ...settings, authorize(input) {
      assert.equal(++calls, 1);
      assert.equal(input.action, second);
      assert.deepEqual(input.task, original);
      winner = issue(peer, first);
      return permit(input);
    } });

    now += 1000;
    assert.throws(() => issue(observer, second), { code: first === 'edit' ? 'REVISION_CONFLICT' : 'STORE_BUSY' });
    assert.equal(calls, 1);
    const intermediate = observer.getTask(id);
    assert.deepEqual(observer.getRequest(winner.requestId).result, winner);
    assert.equal(observer.getRequest(second === 'edit' ? edit.requestId : renew.requestId), null);
    if (first === 'edit') {
      assert.deepEqual(intermediate.assignment, original.assignment);
      assert.equal(intermediate.title, title.title);
      assert.equal(intermediate.revision, original.revision + 1);
    } else {
      assert.deepEqual(observer.events().items, events);
      assert.equal(intermediate.title, original.title);
      assert.equal(intermediate.assignment.renewalNumber, 1);
      assert.equal(intermediate.revision, original.revision);
    }

    // A new observation may authorize the title edit under the same ID.
    // A revision-changing edit requires a new renewal intent and request ID.
    now += 500;
    const renewalTime = first === 'edit' ? now : now - 500;
    const acceptedRenew = first === 'edit'
      ? { ...renew, requestId: randomUUID(), expectedRevision: intermediate.revision } : renew;
    const edited = first === 'edit' ? winner : peer.editTask(id, title, edit);
    const renewed = first === 'renew' ? winner : peer.renewTask(id, checkpoint, acceptedRenew);
    const final = observer.getTask(id), history = observer.events().items;
    assert.equal(edited.eventSeq, events.length + 1);
    assert.equal(renewed.eventSeq, null);
    assert.equal(renewed.revision, first === 'edit' ? final.revision : original.revision);
    assert.equal(history.length, events.length + 1);
    assert.deepEqual(history.slice(0, -1), events);
    assert.equal(history.at(-1).details.requestId, edit.requestId);
    assert.equal(final.revision, original.revision + 1);
    assert.equal(final.title, title.title);
    assert.equal(final.resource, original.resource);
    assert.equal(final.assignmentGeneration, original.assignmentGeneration);
    assert.equal(final.assignment.id, original.assignment.id);
    assert.deepEqual(final.assignment.holder, original.assignment.holder);
    assert.equal(final.assignment.renewalNumber, 1);
    assert.equal(final.assignment.progress, checkpoint.progress);
    assert.equal(final.assignment.evidence, checkpoint.evidence);
    assert.equal(final.assignment.progressRef.requestId, acceptedRenew.requestId);
    assert.equal(final.nextAction, checkpoint.nextAction);
    assert.equal(final.assignment.renewedAt, new Date(renewalTime).toISOString());
    assert.equal(final.assignment.expiresAt, new Date(renewalTime + settings.leaseMs).toISOString());
    assert.equal(final.assignment.expiresAt, renewed.result.expiresAt);
    if (first === 'renew') assert.deepEqual(final.assignment, intermediate.assignment);

    now += 1000;
    assert.deepEqual(observer.editTask(id, title, edit), edited);
    assert.deepEqual(observer.renewTask(id, checkpoint, acceptedRenew), renewed);
    assert.equal(calls, 1, 'Neither historical replay invokes the hook again.');
    assert.deepEqual(peer.events().items, history);
    assert.deepEqual(peer.getTask(id), final);
  });
}
