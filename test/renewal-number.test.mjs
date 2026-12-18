import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { openStore } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';

// S00/M03 0.3.0: real isolated SQLite authorities, no live project or mocked commit.
// This file does not change the M01 adapter or the sole editor's store.mjs.
const LEASE_MS = 3600000;
const DAY_MS = 24 * 60 * 60 * 1000;
const person = name => ({ sessionUuid: randomUUID(), name });
const context = (actor, task, extra = {}) => ({
  requestId: randomUUID(), actor,
  ...(task ? {
    expectedRevision: task.revision,
    assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration,
  } : {}),
  ...extra,
});
const renewalContext = (actor, task, extra = {}) => context(actor, task, {
  expectedRenewalNumber: task.assignment.renewalNumber, ...extra,
});
const progress = index => ({
  progress: 'Verified step ' + index + ' — result.',
  evidence: 'fixture:renewal-' + index,
  nextAction: 'Inspect existing checkpoint ' + index + '.',
});

function fixture(t, leaseMs = LEASE_MS) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-pusk-renewal-number-'));
  const handles = new Set(), workers = new Set();
  let clock = 2000000000000;
  const settings = {
    adapter: 'sqlite', dbPath: join(directory, 'coordination.sqlite'),
    projectId: 'renewal-number-fixture', leaseMs,
  };
  t.after(async () => {
    const failures = [];
    for (const result of await Promise.allSettled([...workers].map(worker => worker.terminate()))) {
      if (result.status === 'rejected') failures.push(result.reason);
    }
    for (const handle of handles) {
      try { handle.close(); } catch (error) { failures.push(error); }
    }
    try { rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { failures.push(error); }
    if (failures.length) throw new AggregateError(failures, 'Renewal fixture cleanup failed.');
    t.diagnostic('Removed own fixture: ' + directory);
  });
  const store = openStore({ ...settings, initialize: true, now: () => clock, authorize: () => true });
  const reader = createSqliteClient({ ...settings, readOnly: true, now: () => clock });
  handles.add(store); handles.add(reader);
  const actor = person('Renewal fixture holder');
  const own = (id = 'renewal-case') => {
    store.createTask({
      id, title: 'Renewal contract fixture', acceptance: 'The recorded fixture contract holds.',
      nextAction: 'Inspect the existing fixture.', resource: 'fixture:renewal',
    }, context(actor));
    store.claimTask(id, {}, context(actor, store.getTask(id)));
    return store.getTask(id);
  };
  let importedAuthorities = 0;
  return {
    store, reader, settings, workers, actor, own,
    now: () => clock, advance: ms => { clock += ms; },
    snapshot: () => reader.call('export'),
    cleanupReceipts() {
      const client = createSqliteClient({ ...settings, now: () => clock });
      handles.add(client);
      return client.call('cleanupReceipts', { maxBatches: 4 });
    },
    importSnapshot(data) {
      // A new isolated native authority seeds a representable counter boundary.
      // The ordinary importer validates and derives its projection; no raw SQL
      // or hidden state change is used to bypass the operation being checked.
      const importedSettings = {
        ...settings, dbPath: join(directory, 'boundary-' + (++importedAuthorities) + '.sqlite'),
      };
      const client = createSqliteClient({ ...importedSettings, now: () => clock });
      handles.add(client);
      assert.equal(client.call('import', { data }).imported, true);
      const importedStore = openStore({
        ...importedSettings, initialize: false, now: () => clock, authorize: () => true,
      });
      handles.add(importedStore);
      return { store: importedStore, snapshot: () => client.call('export') };
    },
  };
}

function initialCounter(task) {
  assert.equal(task.assignment.renewalNumber, 0, 'A new assignment initializes its observed counter to zero.');
}

function assertOneRenewal(before, after, clock, input, leaseMs) {
  assert.equal(after.revision, before.revision, 'Renewal must not consume a task revision.');
  assert.equal(after.assignment.renewalNumber, before.assignment.renewalNumber + 1);
  assert.equal(after.assignment.expiresAt, new Date(clock + leaseMs).toISOString());
  assert.equal(after.assignment.renewedAt, new Date(clock).toISOString());
  assert.equal(after.assignment.progress, input.progress);
  assert.equal(after.assignment.evidence, input.evidence);
  assert.equal(after.nextAction, input.nextAction ?? before.nextAction);
  for (const key of ['id', 'generation', 'holder', 'claimedAt']) {
    assert.deepEqual(after.assignment[key], before.assignment[key], 'assignment.' + key);
  }
  for (const key of ['id', 'projectId', 'assignmentGeneration', 'role', 'resource', 'state',
    'run', 'runHistory', 'lastConfirmed', 'lastVerified', 'blocker', 'acceptance']) {
    assert.deepEqual(after[key], before[key], key);
  }
}

function assertRenewalReply(outcome, task, requestId) {
  const receipt = outcome.result;
  assert.equal(outcome.replayed, false);
  assert.equal(receipt.requestId, requestId);
  assert.equal(receipt.operation, 'renew');
  assert.deepEqual(receipt.target, { kind: 'task', id: task.id });
  assert.equal(receipt.revision, task.revision);
  assert.equal(receipt.eventSeq, null);
  assert.equal(receipt.result.renewalNumber, task.assignment.renewalNumber);
  assert.equal(receipt.result.expiresAt, task.assignment.expiresAt);
  assert.equal(receipt.result.assignmentId, task.assignment.id);
  assert.equal(receipt.result.assignmentGeneration, task.assignment.generation);
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(Object.hasOwn(receipt, 'request'), false);
}

const errorRecord = error => ({
  code: error.code ?? null, message: error.message, details: error.details ?? null,
});

function runContender() {
  let store, outcome, authorizations = 0;
  try {
    const { settings, clock, request } = workerData;
    const barrier = new Int32Array(workerData.barrier);
    store = openStore({
      ...settings, initialize: false, now: () => clock,
      authorize: ({ action, task }) => {
        if (action !== 'renew') return true;
        authorizations++;
        parentPort.postMessage({
          type: 'ready', revision: task.revision,
          assignmentId: task.assignment.id, generation: task.assignmentGeneration,
          renewalNumber: task.assignment.renewalNumber,
        });
        if (Atomics.wait(barrier, 0, 0, 15000) === 'timed-out') {
          throw Object.assign(new Error('Renewal contenders did not reach the same snapshot barrier.'),
            { code: 'RACE_BARRIER_TIMEOUT' });
        }
        return true;
      },
    });
    outcome = { ok: true, result: store.renewTask(request.id, request.input, request.context, request.options) };
  } catch (error) {
    outcome = { ok: false, error: errorRecord(error) };
  } finally {
    try { store?.close(); }
    catch (error) { outcome = { ...outcome, cleanupError: errorRecord(error) }; process.exitCode = 1; }
    parentPort.postMessage({ type: 'done', ...outcome, authorizations });
    parentPort.close();
  }
}

async function sameCounterRace(f, requests) {
  const barrier = new SharedArrayBuffer(4), word = new Int32Array(barrier);
  return new Promise((resolve, reject) => {
    const results = new Array(2), ready = new Map(), exited = new Set();
    const timer = setTimeout(() => reject(new Error('The two-client renewal race exceeded 30 seconds.')), 30000);
    const fail = error => { clearTimeout(timer); reject(error); };
    const finish = () => {
      if (results.filter(Boolean).length === 2 && exited.size === 2) {
        clearTimeout(timer);
        resolve({ results, ready: [...ready.entries()].sort(([a], [b]) => a - b).map(([, value]) => value) });
      }
    };
    requests.forEach((request, index) => {
      const worker = new Worker(new URL(import.meta.url), {
        execArgv: [], workerData: {
          kind: 'renewal-number-race', settings: f.settings, clock: f.now(), request, barrier,
        },
      });
      f.workers.add(worker);
      worker.on('message', message => {
        if (message.type === 'ready') {
          if (ready.has(index)) return fail(new Error('A contender repeated external authorization.'));
          ready.set(index, message);
          if (ready.size === 2) { Atomics.store(word, 0, 1); Atomics.notify(word, 0, 2); }
        } else if (message.type === 'done') {
          results[index] = message;
          if (!ready.has(index)) return fail(new Error('A contender failed before its snapshot barrier: ' + JSON.stringify(message)));
          finish();
        }
      });
      worker.once('error', fail);
      worker.once('exit', code => {
        f.workers.delete(worker); exited.add(index);
        if (code !== 0 || !results[index]) return fail(new Error('A renewal contender did not close cleanly.'));
        finish();
      });
    });
  });
}

if (!isMainThread && workerData?.kind === 'renewal-number-race') {
  runContender();
} else {
  test('a new assignment exposes renewal number zero', t => {
    const f = fixture(t), task = f.own();
    initialCounter(task);
    assert.equal(task.assignmentGeneration, 1);
    assert.equal(task.assignment.generation, 1);
  });

  test('renew requires an explicitly observed number without a partial write', t => {
    const f = fixture(t), task = f.own(), before = f.snapshot();
    assert.throws(() => f.store.renewTask(task.id, progress(1), context(f.actor, task)),
      error => error.code === 'INVALID_INPUT' && error.details?.field === 'expectedRenewalNumber');
    assert.deepEqual(f.snapshot(), before);
  });

  test('invalid observed renewal numbers refuse without any domain change', t => {
    const f = fixture(t), task = f.own(), before = f.snapshot();
    initialCounter(task);
    for (const value of [-1, 0.5, '0', null, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
      assert.throws(() => f.store.renewTask(task.id, progress(1), {
        ...context(f.actor, task), expectedRenewalNumber: value,
      }), { code: 'INVALID_INPUT' });
      assert.deepEqual(f.snapshot(), before);
    }
  });

  test('omitting nextAction retains it while replacing the latest renewal values', t => {
    const f = fixture(t), task = f.own();
    initialCounter(task);
    const request = renewalContext(f.actor, task);
    const { nextAction, ...input } = progress(1);
    assert.equal(Object.hasOwn(input, 'nextAction'), false);
    const result = f.store.renewTask(task.id, input, request, {
          includeOutcome: true, outcomeContext: { priorDispatch: 'none' },
        });
    const current = f.store.getTask(task.id);
    assertOneRenewal(task, current, f.now(), input, f.settings.leaseMs);
    assert.equal(current.nextAction, task.nextAction);
    assertRenewalReply(result, current, request.requestId);
    assert.equal(f.snapshot().events.length, 2);
  });

  test('the largest stored safe renewal number cannot overflow or partially renew', t => {
    const f = fixture(t), task = f.own();
    initialCounter(task);
    const seed = f.snapshot();
    seed.tasks.find(entry => entry.task.id === task.id).task.assignment.renewalNumber = Number.MAX_SAFE_INTEGER;
    const imported = f.importSnapshot(seed), boundary = imported.store.getTask(task.id);
    assert.equal(boundary.assignment.renewalNumber, Number.MAX_SAFE_INTEGER);
    const before = imported.snapshot();
    assert.throws(() => imported.store.renewTask(task.id, progress(1),
      renewalContext(f.actor, boundary)), { code: 'RENEWAL_NUMBER_EXHAUSTED' });
    assert.deepEqual(imported.snapshot(), before);
  });

  test('500 renewals retain latest values without events or task revisions; replay keeps the original result',
    { timeout: 180000 }, t => {
      const f = fixture(t);
      let task = f.own();
      initialCounter(task);
      const original = task, before = f.snapshot();
      let firstRequest, firstInput, firstResult;
      for (let index = 1; index <= 500; index++) {
        const input = progress(index), request = renewalContext(f.actor, task);
        f.advance(1);
        const result = f.store.renewTask(task.id, input, request, {
          includeOutcome: true, outcomeContext: { priorDispatch: 'none' },
        });
        assert.equal(result.replayed, false);
        assert.equal(result.result.requestId, request.requestId);
        assert.equal(result.result.eventSeq, null);
        const current = f.store.getTask(task.id);
        assertOneRenewal(task, current, f.now(), input, f.settings.leaseMs);
        assert.equal(current.assignment.renewalNumber, index);
        assertRenewalReply(result, current, request.requestId);
        if (index === 1) { firstRequest = request; firstInput = input; firstResult = result; }
        task = current;
      }
      const after = f.snapshot();
      assert.equal(task.revision, original.revision);
      assert.deepEqual(after.events, before.events);
      assert.equal(after.ledger.seq, before.ledger.seq);
      assert.equal(BigInt(after.ledger.nativeRevision), BigInt(before.ledger.nativeRevision) + 500n);
      assert.equal(BigInt(after.tasks[0].nativeRevision), BigInt(before.tasks[0].nativeRevision) + 500n);
      assert.equal(after.receipts.length, before.receipts.length + 500);
      const replay = f.store.renewTask(task.id, firstInput, firstRequest, {
        includeOutcome: true, outcomeContext: { priorDispatch: 'uncertain' },
      });
      assert.equal(replay.replayed, true);
      assert.deepEqual(replay.result, firstResult.result);
      assert.deepEqual(f.store.getTask(task.id), task);
      assert.deepEqual(f.snapshot(), after);
      assert.throws(() => f.store.renewTask(task.id, {
        ...firstInput, progress: 'Different intent under the retained request.',
      }, firstRequest), { code: 'REQUEST_ID_CONFLICT' });
      assert.deepEqual(f.snapshot(), after);
    });

  test('a stale number is rejected while the same revision and live assignment remain', t => {
    const f = fixture(t), task = f.own();
    initialCounter(task);
    const observed = renewalContext(f.actor, task);
    f.store.renewTask(task.id, progress(1), observed);
    const current = f.store.getTask(task.id), after = f.snapshot();
    assert.equal(current.revision, task.revision);
    assert.equal(current.assignment.id, task.assignment.id);
    assert.equal(current.assignment.renewalNumber, 1);
    assert.throws(() => f.store.renewTask(task.id, progress(2), {
      ...observed, requestId: randomUUID(),
    }, { outcomeContext: { priorDispatch: 'none' } }), error => {
      assert.equal(error.code, 'RENEWAL_CONFLICT');
      assert.equal(error.details.effect, 'absent');
      assert.notEqual(error.details.indeterminate, true);
      return true;
    });
    assert.deepEqual(f.snapshot(), after);
  });

  test('after receipt cleanup the original stale renewal stays unknown while its assignment is live', t => {
    const f = fixture(t, 3 * DAY_MS), task = f.own();
    initialCounter(task);
    const input = progress(1), request = renewalContext(f.actor, task);
    f.store.renewTask(task.id, input, request);
    const renewed = f.store.getTask(task.id);
    assertOneRenewal(task, renewed, f.now(), input, f.settings.leaseMs);
    f.advance(DAY_MS + 1);
    assert.ok(Date.parse(renewed.assignment.expiresAt) > f.now());
    const cleanup = f.cleanupReceipts();
    assert.equal(cleanup.error, null);
    const evidence = f.reader.call('getRequest', { requestId: request.requestId });
    assert.equal(evidence.receipt, null);
    assert.equal(evidence.committed, null);
    assert.equal(evidence.journalChecked, true);
    const beforeRetry = f.snapshot();
    assert.equal(beforeRetry.receipts.some(item => item.requestId === request.requestId), false);
    assert.deepEqual(beforeRetry.events.filter(event => event.action === 'renew'), []);
    assert.throws(() => f.store.renewTask(task.id, input, request), error => {
      assert.equal(error.code, 'RENEWAL_CONFLICT');
      assert.equal(error.details.indeterminate, true);
      assert.equal(error.details.effect, 'unknown');
      assert.equal(error.details.currentAttemptEffect, 'absent');
      assert.equal(error.details.expectedRenewalNumber, 0);
      assert.equal(error.details.actualRenewalNumber, 1);
      return true;
    }, 'Missing expired evidence cannot turn the original failed guard into a definite absent effect.');
    assert.deepEqual(f.snapshot(), beforeRetry);
    assert.deepEqual(f.store.getTask(task.id), renewed);
  });

  for (const action of ['transfer', 'reassign']) {
    test(action + ' retains the former renewal checkpoint before replacing ownership', t => {
      const f = fixture(t), task = f.own();
      initialCounter(task);
      const input = progress(1);
      f.store.renewTask(task.id, input, renewalContext(f.actor, task));
      const before = f.store.getTask(task.id), beforeEvents = f.snapshot().events;
      const recipient = person('Checkpoint recipient');
      const caller = action === 'transfer' ? f.actor : person('Fixture coordinator');
      const request = context(caller, before);
      f.store[action + 'Task'](task.id, {
        to: recipient, reason: 'Continue from the retained progress checkpoint.',
      }, request);
      const after = f.store.getTask(task.id), events = f.snapshot().events;
      assert.notEqual(after.assignment.id, before.assignment.id);
      assert.equal(after.assignmentGeneration, before.assignmentGeneration + 1);
      assert.equal(after.assignment.holder.sessionUuid, recipient.sessionUuid);
      assert.equal(after.assignment.holder.name, recipient.name);
      assert.equal(after.assignment.renewalNumber, 0);
      assert.equal(after.revision, before.revision + 1);
      assert.equal(after.nextAction, before.nextAction);
      assert.deepEqual(after.run, before.run);
      assert.deepEqual(after.runHistory, before.runHistory);
      assert.equal(events.length, beforeEvents.length + 1);
      const handoff = events.find(event => event.details?.requestId === request.requestId);
      assert.equal(handoff.action, action);
      assert.deepEqual(handoff.details.previousAssignment, before.assignment,
        'The permanent handoff keeps the full former checkpoint after its short receipt expires.');
      assert.equal(handoff.details.previousAssignment.progress, input.progress);
      assert.equal(handoff.details.previousAssignment.evidence, input.evidence);
    });
  }

  test('an original renewal remains unknown after cleanup and an ownership change', t => {
    const f = fixture(t, 3 * DAY_MS), task = f.own();
    const input = progress(1), request = renewalContext(f.actor, task);
    f.store.renewTask(task.id, input, request);
    const current = f.store.getTask(task.id), recipient = person('Later holder');
    f.store.transferTask(task.id, { to: recipient, reason: 'Preserve the checkpoint.' },
      context(f.actor, current));
    f.advance(DAY_MS + 1); f.cleanupReceipts();
    const before = f.snapshot();
    assert.throws(() => f.store.renewTask(task.id, input, request), error => {
      assert.equal(error.code, 'REVISION_CONFLICT');
      assert.equal(error.details.indeterminate, true);
      assert.equal(error.details.effect, 'unknown');
      assert.equal(error.details.currentAttemptEffect, 'absent');
      return true;
    });
    assert.deepEqual(f.snapshot(), before);
  });

  test('a two-hour UTC rollback renews a live assignment with the new UTC expiry', t => {
    const f = fixture(t), task = f.own();
    initialCounter(task);
    const request = renewalContext(f.actor, task), input = progress(1);
    f.advance(-2 * 60 * 60 * 1000);
    assert.ok(Date.parse(task.assignment.expiresAt) > f.now());
    f.store.renewTask(task.id, input, request);
    const current = f.store.getTask(task.id);
    assertOneRenewal(task, current, f.now(), input, f.settings.leaseMs);
    assert.ok(Date.parse(current.assignment.expiresAt) < Date.parse(task.assignment.expiresAt));
    assert.equal(f.snapshot().events.length, 2);
  });

  test('invalid dispatch provenance cannot change a valid renewal intent or state', t => {
    const f = fixture(t), task = f.own(), before = f.snapshot();
    const inherited = Object.assign(Object.create({ priorDispatch: 'none' }), { unrelated: true });
    for (const outcomeContext of [null, {}, { priorDispatch: 'fresh' }, inherited,
      { priorDispatch: 'none', extra: true }]) {
      assert.throws(() => f.store.renewTask(task.id, progress(1), renewalContext(f.actor, task),
        { outcomeContext }), error => error.code === 'INVALID_INPUT' &&
          error.details.field === 'outcomeContext');
      assert.deepEqual(f.snapshot(), before);
    }
  });

  test('an uncertain renewal keeps unknown outcome when an equal-counter contender wins',
    { timeout: 45000 }, async t => {
      const f = fixture(t), task = f.own(), before = f.snapshot();
      const requests = [1, 2].map(index => ({
        id: task.id, input: progress(index), context: renewalContext(f.actor, task),
        options: { outcomeContext: { priorDispatch: 'uncertain' } },
      }));
      const raced = await sameCounterRace(f, requests);
      assert.equal(raced.results.filter(result => result.ok).length, 1);
      for (const snapshot of raced.ready) assert.equal(snapshot.renewalNumber, 0);
      const winner = raced.results.findIndex(result => result.ok), loser = 1 - winner;
      const error = raced.results[loser].error;
      assert.equal(error.code, 'RENEWAL_CONFLICT');
      assert.equal(error.details.indeterminate, true);
      assert.equal(error.details.effect, 'unknown');
      assert.equal(error.details.currentAttemptEffect, 'absent');
      assert.match(error.details.digest, /^[a-f0-9]{64}$/);
      assert.equal(error.details.requestId, requests[loser].context.requestId);
      const after = f.snapshot(), current = f.store.getTask(task.id);
      assertOneRenewal(task, current, f.now(), requests[winner].input, f.settings.leaseMs);
      assert.deepEqual(after.events, before.events);
      assert.equal(after.receipts.length, before.receipts.length + 1);
      for (const result of raced.results) assert.equal(result.authorizations, 1);
    });

  test('two real SQLite snapshots with the same renewal number have one winner',
    { timeout: 45000 }, async t => {
      const f = fixture(t), task = f.own();
      initialCounter(task);
      const before = f.snapshot();
      const requests = [1, 2].map(index => ({
        id: task.id, input: progress(index), context: renewalContext(f.actor, task),
        options: { outcomeContext: { priorDispatch: 'none' } },
      }));
      const raced = await sameCounterRace(f, requests);
      t.diagnostic(JSON.stringify(raced));
      for (const snapshot of raced.ready) {
        assert.equal(snapshot.revision, task.revision);
        assert.equal(snapshot.assignmentId, task.assignment.id);
        assert.equal(snapshot.generation, task.assignmentGeneration);
        assert.equal(snapshot.renewalNumber, 0);
      }
      assert.equal(raced.results.filter(result => result.ok).length, 1);
      const winner = raced.results.findIndex(result => result.ok), loser = 1 - winner;
      assert.equal(raced.results[loser].error.code, 'RENEWAL_CONFLICT');
      assert.equal(raced.results[loser].error.details.expectedRenewalNumber, 0);
      assert.equal(raced.results[loser].error.details.actualRenewalNumber, 1);
      assert.equal(raced.results[loser].error.details.effect, 'absent');
      assert.notEqual(raced.results[loser].error.details.indeterminate, true);
      for (const result of raced.results) assert.equal(result.authorizations, 1);
      const current = f.store.getTask(task.id), after = f.snapshot();
      assertOneRenewal(task, current, f.now(), requests[winner].input, f.settings.leaseMs);
      assertRenewalReply({ result: raced.results[winner].result, replayed: false }, current,
        requests[winner].context.requestId);
      assert.deepEqual(after.events, before.events);
      assert.equal(after.ledger.seq, before.ledger.seq);
      assert.equal(BigInt(after.ledger.nativeRevision), BigInt(before.ledger.nativeRevision) + 1n);
      assert.equal(BigInt(after.tasks[0].nativeRevision), BigInt(before.tasks[0].nativeRevision) + 1n);
      assert.equal(after.receipts.length, before.receipts.length + 1);
      assert.ok(after.receipts.some(receipt => receipt.requestId === requests[winner].context.requestId));
      assert.equal(after.receipts.some(receipt => receipt.requestId === requests[loser].context.requestId), false);
    });
}
