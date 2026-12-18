import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openStore } from '../src/store.mjs';
import { beadsOptions } from './support/beads.mjs';

const LEASE_MS = 10000;
const progress = { progress: 'Completed the fixture checkpoint.', evidence: 'fixture:checkpoint' };
const person = name => ({ sessionUuid: randomUUID(), name });
const context = (actor, task, extra = {}) => ({
  requestId: randomUUID(), actor,
  ...(task ? { expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration } : {}),
  ...extra,
});

const renewalContext = (actor, task, extra = {}) => ({
  ...context(actor, task), expectedRenewalNumber: task.assignment.renewalNumber, ...extra,
});

function committedTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false, 'The committed reply is a short receipt.');
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

function assertRenewalReceipt(receipt, task, requestId) {
  assert.equal(receipt.requestId, requestId);
  assert.equal(receipt.operation, 'renew');
  assert.equal(receipt.eventSeq, null);
  assert.equal(receipt.result.renewalNumber, task.assignment.renewalNumber);
  assert.equal(receipt.result.expiresAt, task.assignment.expiresAt);
  assert.equal(receipt.result.assignmentId, task.assignment.id);
  assert.equal(receipt.result.assignmentGeneration, task.assignmentGeneration);
}

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-renew-next-'));
  let clock = 2000000000000;
  const settings = {
    projectId: 'renew-next-fixture', dbPath: join(directory, 'beads'),
    ...beadsOptions(), leaseMs: LEASE_MS, now: () => clock,
  };
  const handles = [];
  const open = initialize => {
    const handle = openStore({ ...settings, initialize });
    handles.push(handle);
    return handle;
  };
  let store = open(true);
  const actor = person('Fixture holder');
  t.after(() => {
    for (const handle of handles) { try { handle.close(); } catch {} }
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    actor,
    get store() { return store; },
    clock: () => clock,
    advance(delta) { clock += delta; },
    expire(task) { clock = Date.parse(task.assignment.expiresAt); },
    reopen() { store.close(); store = open(false); },
    own(id, extra = {}) {
      const task = committedTask(store, store.createTask({
        id, title: 'Renewal fixture', acceptance: 'The fixture result is inspected.',
        nextAction: 'Inspect the existing fixture result.', ...extra,
      }, context(actor)));
      return committedTask(store, store.claimTask(id, {}, context(actor, task)));
    },
  };
}

function assertRenewed(before, after, now) {
  assert.equal(after.revision, before.revision);
  assert.equal(after.assignment.renewalNumber, before.assignment.renewalNumber + 1);
  assert.equal(after.assignment.progress, progress.progress);
  assert.equal(after.assignment.evidence, progress.evidence);
  assert.equal(Date.parse(after.assignment.expiresAt), now + LEASE_MS);
  assert.equal(after.assignment.renewedAt, new Date(now).toISOString());
  for (const key of ['id', 'generation', 'holder', 'claimedAt']) {
    assert.deepEqual(after.assignment[key], before.assignment[key], 'assignment.' + key);
  }
  for (const key of ['id', 'projectId', 'assignmentGeneration', 'role', 'resource', 'state',
    'run', 'runHistory', 'lastConfirmed', 'blocker', 'acceptance']) {
    assert.deepEqual(after[key], before[key], key);
  }
}

test('renew next-action contracts share one isolated authority', async t => {
  const f = fixture(t);

  await t.test('omitted nextAction preserves its original intent and durable replay', () => {
    const owned = f.own('renew-legacy');
    const input = { ...progress };
    const request = renewalContext(f.actor, owned);
    f.advance(1000);
    const events = f.store.events({});
    const result = f.store.renewTask(owned.id, input, request);
    const renewed = committedTask(f.store, result);
    assertRenewalReceipt(result, renewed, request.requestId);
    assertRenewed(owned, renewed, f.clock());
    assert.equal(renewed.nextAction, owned.nextAction);
    const receipt = f.store.getRequest(request.requestId);
    assert.deepEqual(receipt.result, result);
    assert.equal(Object.hasOwn(input, 'nextAction'), false);
    assert.deepEqual(f.store.events({}), events);
    assert.throws(() => f.store.renewTask(owned.id, { ...input, nextAction: 'Different original intent.' }, request),
      { code: 'REQUEST_ID_CONFLICT' });
    f.reopen();
    f.advance(3000);
    assert.deepEqual(f.store.renewTask(owned.id, input, request), result);
    assert.deepEqual(f.store.getTask(owned.id), renewed);
    assert.deepEqual(f.store.getRequest(request.requestId), receipt);
  });

  await t.test('explicit nextAction preserves exact text and changes no operation or assignment identity', () => {
    const owned = f.own('renew-exact', { role: 'fixture-role', resource: 'fixture-resource' });
    const nextAction = '  Inspect “résumé” → check №2.\nKeep the existing operation.  ';
    f.advance(1000);
    const request = renewalContext(f.actor, owned);
    const result = f.store.renewTask(owned.id, { ...progress, nextAction }, request);
    const renewed = committedTask(f.store, result);
    assertRenewalReceipt(result, renewed, request.requestId);
    assertRenewed(owned, renewed, f.clock());
    assert.equal(renewed.nextAction, nextAction);
    assert.equal(renewed.state, 'in_progress');
    assert.equal(renewed.run, null);
    assert.deepEqual(renewed.runHistory, []);
    assert.equal(renewed.lastConfirmed, null);
    assert.deepEqual(f.store.getRequest(request.requestId).result, result);
    f.reopen();
    assert.equal(f.store.getTask(owned.id).nextAction, nextAction);
    const events = f.store.events({}).items.filter(item => item.taskId === owned.id);
    assert.deepEqual(events.map(item => item.action), ['create', 'claim']);
    assert.equal(renewed.assignment.progress, progress.progress);
    assert.equal(renewed.assignment.evidence, progress.evidence);
  });

  await t.test('the 10000-character boundary accepts exact multibyte text', () => {
    const owned = f.own('renew-boundary');
    const nextAction = 'é'.repeat(10000);
    assert.equal(nextAction.length, 10000);
    assert.ok(Buffer.byteLength(nextAction, 'utf8') > 10000);
    f.advance(1000);
    const request = renewalContext(f.actor, owned);
    const result = f.store.renewTask(owned.id, { ...progress, nextAction }, request);
    const renewed = committedTask(f.store, result);
    assertRenewalReceipt(result, renewed, request.requestId);
    assertRenewed(owned, renewed, f.clock());
    assert.equal(renewed.nextAction, nextAction);
  });

  await t.test('historical replay does not roll back a later next action or extend its lease', () => {
    const owned = f.own('renew-history');
    const firstInput = { ...progress, nextAction: 'Inspect checkpoint one.' };
    const firstRequest = renewalContext(f.actor, owned);
    f.advance(1000);
    const first = f.store.renewTask(owned.id, firstInput, firstRequest);
    const firstTask = committedTask(f.store, first);
    assertRenewalReceipt(first, firstTask, firstRequest.requestId);
    f.advance(2000);
    const laterRequest = renewalContext(f.actor, firstTask);
    const later = f.store.renewTask(owned.id, {
      ...progress, nextAction: 'Inspect checkpoint two.',
    }, laterRequest);
    const laterTask = committedTask(f.store, later);
    assertRenewalReceipt(later, laterTask, laterRequest.requestId);
    const events = f.store.events({});
    f.reopen();
    f.expire(laterTask);
    f.advance(1);
    assert.deepEqual(f.store.renewTask(owned.id, firstInput, firstRequest), first);
    assert.deepEqual(f.store.getTask(owned.id), laterTask);
    assert.throws(() => f.store.renewTask(owned.id, {
      ...firstInput, nextAction: 'Changed retry text.',
    }, firstRequest), { code: 'REQUEST_ID_CONFLICT' });
    assert.deepEqual(f.store.getTask(owned.id), laterTask);
    assert.deepEqual(f.store.events({}), events);
  });

  await t.test('invalid explicit nextAction values fail without a task or event mutation', () => {
    const owned = f.own('renew-invalid');
    const events = f.store.events({});
    const invalid = ['', ' \t\n', null, undefined, 7, {}, 'x'.repeat(10001)];
    for (const nextAction of invalid) {
      assert.throws(() => f.store.renewTask(owned.id, {
        ...progress, nextAction,
      }, renewalContext(f.actor, owned)), { code: 'INVALID_INPUT' });
    }
    assert.deepEqual(f.store.getTask(owned.id), owned);
    assert.deepEqual(f.store.events({}), events);
  });

  await t.test('supplying nextAction retains revision, holder, assignment and expiry fences', () => {
    const owned = f.own('renew-fences');
    const input = { ...progress, nextAction: 'Only the current live holder may record this.' };
    const events = f.store.events({});
    const rejected = [
      [renewalContext(f.actor, owned, { expectedRevision: owned.revision - 1 }), 'REVISION_CONFLICT'],
      [renewalContext(person('Other fixture worker'), owned), 'STALE_ASSIGNMENT'],
      [renewalContext(f.actor, owned, { assignmentId: randomUUID() }), 'STALE_ASSIGNMENT'],
    ];
    for (const [request, code] of rejected) {
      assert.throws(() => f.store.renewTask(owned.id, input, request), { code });
    }
    f.expire(owned);
    assert.throws(() => f.store.renewTask(owned.id, input, renewalContext(f.actor, owned)),
      { code: 'ASSIGNMENT_EXPIRED' });
    assert.deepEqual(f.store.getTask(owned.id), owned);
    assert.deepEqual(f.store.events({}), events);
  });
});
