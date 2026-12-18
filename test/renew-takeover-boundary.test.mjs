import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openStore } from '../src/store.mjs';

// Both callers observe the same assignment. Commit on the second connection
// while the first still holds its read snapshot, before it takes the writer.
// One shared UTC clock advances from one millisecond before expiry to equality.
for (const winner of ['renew', 'takeover']) {
  test('mixed renewal and expiry takeover: ' + winner + ' commits first', t => {
    const root = mkdtempSync(join(tmpdir(), 'shift-renew-takeover-'));
    let first, second;
    t.after(() => {
      try { first?.close(); }
      finally {
        try { second?.close(); }
        finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
      }
    });
    const holder = { sessionUuid: randomUUID(), name: 'Holder' };
    const successor = { sessionUuid: randomUUID(), name: 'Successor' };
    let now = 2_000_000_000_000;
    const settings = { adapter: 'sqlite', dbPath: join(root, 'state.sqlite'),
      projectId: 'lease-boundary', leaseMs: 10_000, now: () => now,
      rolePolicies: { work: { capacity: 1 } } };
    const allow = ({ action }) => action === 'takeover' ? true : undefined;
    second = openStore({ ...settings, initialize: true, authorize: allow });
    const id = 'job';
    const created = second.createTask({ id, role: 'work', title: id, acceptance: 'Verify the latest checkpoint.' },
      { actor: holder, requestId: randomUUID() });
    second.claimTask(id, {}, { actor: holder, requestId: randomUUID(), expectedRevision: created.revision,
      assignmentId: null, assignmentGeneration: 0 });
    const original = second.getTask(id), before = second.events({ taskId: id }).items;
    const expiry = Date.parse(original.assignment.expiresAt);
    const fence = { expectedRevision: original.revision, assignmentId: original.assignment.id,
      assignmentGeneration: original.assignmentGeneration };
    const renew = { ...fence, actor: holder, requestId: randomUUID(),
      expectedRenewalNumber: original.assignment.renewalNumber };
    const takeover = { ...fence, actor: successor, requestId: randomUUID() };
    const progress = { progress: 'Saved work.', evidence: 'fixture:checkpoint' };
    const handoff = { reason: 'Lease reached expiry.', nextAction: 'Resume the work.' };
    const call = (store, action, priorDispatch = 'none') => action === 'renew'
      ? store.renewTask(id, progress, renew, { outcomeContext: { priorDispatch } })
      : store.takeoverTask(id, handoff, takeover);
    const loser = winner === 'renew' ? 'takeover' : 'renew';
    let won, observations = 0;
    first = openStore({ ...settings, authorize(input) {
      if (input.action !== loser) return allow(input);
      assert.equal(++observations, 1);
      assert.equal(now, expiry - 1);
      assert.deepEqual(input.task, original);
      if (winner === 'takeover') now = expiry;
      won = call(second, winner);
      now = expiry;
      return allow(input);
    } });

    now = expiry - 1;
    assert.throws(() => call(first, loser), error => {
      t.diagnostic('First attempted ' + loser + ': ' + error.code);
      assert.notEqual(error.details?.indeterminate, true);
      // The stale reader can refuse on the changed native row, or recheck
      // the extended expiry. A fresh observation below must be definitive.
      return loser === 'renew'
        ? ['ASSIGNMENT_EXPIRED', 'REVISION_CONFLICT'].includes(error.code)
        : ['STORE_BUSY', 'ASSIGNMENT_NOT_EXPIRED'].includes(error.code);
    });
    assert.equal(observations, 1);
    const completed = winner === 'renew' ? renew : takeover;
    const rejected = loser === 'renew' ? renew : takeover;
    const current = first.getTask(id), events = first.events({ taskId: id }).items;
    assert.equal(won.requestId, completed.requestId);
    assert.equal(won.operation, winner);
    assert.equal(won.actorId, completed.actor.sessionUuid);
    assert.equal(won.target.id, id);
    assert.deepEqual(first.getRequest(completed.requestId).result, won);
    assert.equal(first.getRequest(rejected.requestId), null);
    assert.equal(current.assignment.holder.sessionUuid, completed.actor.sessionUuid);
    assert.equal(current.assignment.id, won.result.assignmentId);
    assert.equal(current.revision, won.revision);
    if (winner === 'renew') {
      assert.equal(won.eventSeq, null);
      assert.equal(current.revision, original.revision);
      assert.equal(current.assignment.id, original.assignment.id);
      assert.equal(current.assignmentGeneration, original.assignmentGeneration);
      assert.equal(current.assignment.renewalNumber, 1);
      assert.equal(current.assignment.evidence, progress.evidence);
      assert.equal(current.assignment.progress, progress.progress);
      assert.equal(current.assignment.renewalNumber, won.result.renewalNumber);
      assert.equal(Date.parse(current.assignment.expiresAt), expiry - 1 + settings.leaseMs);
      assert.deepEqual(events, before);
      assert.throws(() => call(second, 'takeover'), { code: 'ASSIGNMENT_NOT_EXPIRED' });
    } else {
      assert.equal(current.revision, original.revision + 1);
      assert.notEqual(current.assignment.id, original.assignment.id);
      assert.equal(current.assignmentGeneration, original.assignmentGeneration + 1);
      assert.equal(current.assignment.renewalNumber, 0);
      assert.equal(Date.parse(current.assignment.claimedAt), expiry);
      assert.equal(events.length, before.length + 1);
      assert.equal(events.at(-1).action, 'takeover');
      assert.equal(events.at(-1).seq, won.eventSeq);
      assert.deepEqual(events.at(-1).details.previousAssignment, original.assignment);
      assert.throws(() => call(second, 'renew'), { code: 'REVISION_CONFLICT' });
    }
    assert.equal(second.getRequest(rejected.requestId), null);
    assert.deepEqual(call(first, winner, 'uncertain'), won);
    assert.deepEqual(second.getTask(id), current);
    assert.deepEqual(second.events({ taskId: id }).items, events);

    if (winner === 'renew') {
      // Only the NEW expiry permits handoff. Retrying an observed renewal
      // afterwards must return its original receipt, not the successor.
      now = Date.parse(current.assignment.expiresAt);
      const fresh = { ...takeover, requestId: randomUUID() };
      second.takeoverTask(id, handoff, fresh);
      const changed = first.getTask(id), history = first.events({ taskId: id }).items;
      assert.equal(changed.assignment.holder.sessionUuid, successor.sessionUuid);
      assert.equal(changed.assignmentGeneration, current.assignmentGeneration + 1);
      assert.equal(changed.assignment.renewalNumber, 0);
      assert.equal(history.length, before.length + 1);
      assert.deepEqual(history.at(-1).details.previousAssignment, current.assignment);
      assert.deepEqual(call(first, 'renew', 'uncertain'), won);
      assert.deepEqual(second.getTask(id), changed);
      assert.deepEqual(second.events({ taskId: id }).items, history);
    }
  });
}
