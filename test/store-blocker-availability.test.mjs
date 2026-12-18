import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openStore, readRoleContext } from '../src/store.mjs';
import { recommendRoleTask, summarizeRoles } from '../src/roles.mjs';

const registry = [{ id: 'delivery', criticality: 'critical', capacity: 1 }];
const actor = name => ({ name, sessionUuid: randomUUID() });
const request = (actor, task) => ({
  actor, requestId: randomUUID(),
  ...(task && { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration }),
});

for (const blocker of ['Waiting for delivery.', 'reconciliation_required']) {
  test('idle administrative block and release leave other work available: ' + blocker, t => {
    const root = mkdtempSync(join(tmpdir(), 'shift-blocked-seat-'));
    const holder = actor('Holder'), peer = actor('Peer'), editor = actor('Editor');
    let now = 2_000_000_000_000, owner, client;
    t.after(() => {
      try { client?.close(); } finally {
        try { owner?.close(); } finally { rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
      }
    });
    const options = { projectId: 'blocked-seat', dbPath: join(root, 'state.sqlite'), leaseMs: 10_000,
      now: () => now, rolePolicies: { delivery: { capacity: 1 } },
      authorize: ({ actor, action }) => action === 'edit' ? actor.sessionUuid === editor.sessionUuid : undefined };
    owner = openStore({ ...options, initialize: true });
    client = openStore(options);
    const check = (expected, slots, actor = peer) => {
      const filters = { actor, role: 'delivery' };
      const before = owner.events().items;
      assert.equal(client.nextTask(filters)?.id ?? null, expected);
      const view = readRoleContext(options, ['delivery'], filters);
      const [row] = summarizeRoles(view.tasks, registry, { now, actor });
      assert.equal(row.availableSlots, slots);
      const next = recommendRoleTask(view.tasks, registry, { now, actor, candidates: view.candidates });
      assert.equal(next?.task.id ?? null, expected);
      if (expected) assert.equal(next.action, 'claim');
      assert.deepEqual(owner.events().items, before);
    };
    const create = (id, resource = 'shared') => {
      owner.createTask({ id, role: 'delivery', priority: 0, resource, title: id,
        acceptance: 'Demonstrate actual delivery.' }, request(holder));
      return owner.getTask(id);
    };
    const original = create('a-primary'), other = create('b-alternative');
    const fallback = create('c-alternative', 'independent');
    check(original.id, 1);
    owner.claimTask(original.id, {}, request(holder, original));
    const held = client.getTask(original.id);
    const edit = (task, change) => client.editTask(task.id, change,
      { actor: editor, requestId: randomUUID(), expectedRevision: task.revision });
    const renew = { ...request(holder, held), expectedRenewalNumber: 0 };
    const progress = { progress: 'Prepared.', evidence: 'fixture:ready', nextAction: 'Check receiver.' };
    const initial = client.events().items;
    now += 1000;
    const receipt = owner.renewTask(held.id, progress, renew);
    const renewed = client.getTask(held.id);
    assert.equal(renewed.assignment.renewalNumber, 1);
    assert.equal(renewed.revision, held.revision);
    assert.deepEqual(client.events().items, initial);
    edit(held, { blocker });
    const blocked = owner.getTask(held.id);
    assert.equal(blocked.state, 'blocked');
    assert.equal(blocked.blockerOrigin, 'administrative');
    assert.deepEqual(blocked.assignment, renewed.assignment);
    assert.equal(blocked.nextAction, progress.nextAction);
    // At the old deadline the holder still has one seat. It must be able to
    // switch to useful work without claiming the blocked resource twice.
    now = Date.parse(held.assignment.expiresAt);
    check(null, 0);
    check(fallback.id, 0, holder);
    client.claimTask(fallback.id, {}, request(holder, fallback));
    const occupied = owner.getRoleContext(['delivery'], { actor: holder });
    const [seat] = summarizeRoles(occupied.tasks, registry, { now, actor: holder });
    assert.equal(seat.holders.length, 1);
    assert.deepEqual(seat.holders[0].taskIds, [blocked.id, fallback.id]);
    const release = { reason: 'Waiting for receipt.', nextAction: 'Verify this delivery before reopening.' };
    client.releaseTask(fallback.id, release, request(holder, client.getTask(fallback.id)));
    check(null, 0);

    const releaseIntent = request(holder, blocked);
    const released = owner.releaseTask(blocked.id, release, releaseIntent);
    const waiting = client.getTask(blocked.id);
    assert.equal(waiting.state, 'blocked');
    assert.equal(waiting.blocker, blocker);
    assert.equal(waiting.blockerOrigin, 'administrative');
    assert.equal(waiting.resource, original.resource);
    assert.equal(waiting.run, null);
    assert.equal(waiting.assignment, null);
    assert.equal(waiting.assignmentGeneration, held.assignmentGeneration + 1);
    assert.equal(waiting.nextAction, release.nextAction);
    check(other.id, 1);

    const rejected = request(peer, waiting);
    assert.throws(() => client.claimTask(waiting.id, {}, rejected), { code: 'TASK_BLOCKED' });
    assert.equal(owner.getRequest(rejected.requestId), null);
    client.claimTask(other.id, {}, request(peer, other));
    const working = owner.getTask(other.id);
    assert.equal(working.assignment.holder.sessionUuid, peer.sessionUuid);
    const clear = { blocker: null, reason: 'Delivery confirmed.' };
    assert.throws(() => edit(blocked, clear), { code: 'REVISION_CONFLICT' });
    assert.deepEqual(owner.getTask(waiting.id), waiting);
    edit(waiting, clear);
    const ready = owner.getTask(waiting.id);
    assert.equal(ready.state, 'open');
    assert.equal(ready.blocker, null);
    assert.equal(ready.assignment, null);
    assert.equal(ready.assignmentGeneration, waiting.assignmentGeneration);
    assert.equal(ready.resource, waiting.resource);
    assert.equal(ready.run, null);
    assert.equal(ready.nextAction, release.nextAction);
    assert.equal(owner.nextTask({ actor: peer, resource: ready.resource }), null,
      'The other assignment still occupies the resource.');
    client.releaseTask(other.id, release, request(peer, working));
    check(ready.id, 1);
    client.claimTask(ready.id, {}, request(peer, ready));
    const reclaimed = owner.getTask(ready.id), events = owner.events().items;
    assert.equal(reclaimed.assignment.holder.sessionUuid, peer.sessionUuid);
    assert.equal(reclaimed.assignment.renewalNumber, 0);
    assert.notEqual(reclaimed.assignment.id, held.assignment.id);
    assert.deepEqual(client.renewTask(held.id, progress, renew), receipt);
    assert.deepEqual(client.releaseTask(blocked.id, release, releaseIntent), released);
    assert.deepEqual(owner.getTask(reclaimed.id), reclaimed);
    assert.deepEqual(owner.events().items, events);
  });
}
