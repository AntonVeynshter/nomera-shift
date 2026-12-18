import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { canonicalJSON, openStore } from '../src/store.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';

// Each contender opens its own real SQLite connection. The synchronous policy
// hook holds both already-read snapshots at one barrier, outside a writer lock.
// These are three transition races, not a load or native-process campaign.

// Use only after a fresh fixture mutation. Replays retain their original short
// receipt; this separate read is never an original request or historical DTO.
function freshTask(store, receipt) {
  assert.equal(Object.hasOwn(receipt, 'task'), false);
  assert.equal(receipt.target.kind, 'task');
  const task = store.getTask(receipt.target.id);
  assert.equal(task.id, receipt.target.id);
  assert.equal(task.revision, receipt.revision);
  return task;
}

const person = name => ({ sessionUuid: randomUUID(), name });
const context = (actor, task) => ({
  requestId: randomUUID(), actor,
  ...(task ? {
    expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
    assignmentGeneration: task.assignmentGeneration,
  } : {}),
});
const originalCriterion = { type: 'manual', description: 'Read the exact temporary race evidence.' };
const editedCriterion = { type: 'manual', description: 'The changed criterion requires a separate verification.' };
const proofBytes = 'Actual temporary task-domain evidence for the SQLite transition race.\n';
const permitted = ({ action }) => ['edit', 'cancel', 'finish', 'takeover'].includes(action) ? true : undefined;

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'shift-task-races-'));
  const handles = new Set(), workers = new Set();
  let time = 2000000000000;
  const settings = {
    adapter: 'sqlite', dbPath: join(directory, 'coordination.sqlite'),
    projectId: 'task-race-fixture', leaseMs: 10000,
    rolePolicies: { 'one-seat': { capacity: 1 } },
  };
  const proof = { ref: 'fixture:task-race-evidence', path: join(directory, 'proof.txt') };
  writeFileSync(proof.path, proofBytes);
  t.after(async () => {
    const errors = [];
    const terminated = await Promise.allSettled([...workers].map(worker => worker.terminate()));
    for (const result of terminated) if (result.status === 'rejected') errors.push(result.reason);
    for (const handle of handles) {
      try { handle.close(); } catch (error) { errors.push(error); }
    }
    try { rmSync(directory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
    catch (error) { errors.push(error); }
    if (errors.length) throw new AggregateError(errors, 'Task-race fixture cleanup failed.');
  });
  const store = openStore({ ...settings, initialize: true, now: () => time, authorize: permitted });
  handles.add(store);
  assert.equal(readFileSync(settings.dbPath).subarray(0, 16).toString('ascii'), 'SQLite format 3\0');
  const reader = createSqliteClient({ ...settings, readOnly: true, now: () => time });
  handles.add(reader);
  const actor = person('Original race owner');
  const create = input => freshTask(store, store.createTask({
    title: 'Concurrent transition fixture', source: 'fixture:task-race',
    acceptance: { criterion: originalCriterion, requiresAuthorAcceptance: false },
    nextAction: 'Original checkpoint.', ...input,
  }, context(actor)));
  const claim = task => freshTask(store, store.claimTask(task.id, {}, context(actor, task)));
  return { settings, workers, store, actor, create, claim, proof,
    snapshot: () => reader.call('export'),
    now: () => time,
    expire: task => { time = Date.parse(task.assignment.expiresAt); },
  };
}

const errorRecord = error => ({
  name: error.name, code: error.code ?? null, message: error.message,
  details: error.details ?? null,
});

function runWorker() {
  let store, outcome, authorizeCalls = 0, verifierCalls = 0;
  try {
    const { request, settings, clock, proof } = workerData;
    const barrier = new Int32Array(workerData.barrier);
    store = openStore({
      ...settings, initialize: false, now: () => clock,
      authorize: ({ action, task, actor }) => {
        if (action !== request.operation) return undefined;
        authorizeCalls++;
        parentPort.postMessage({
          type: 'ready', action, revision: task.revision,
          assignmentId: task.assignment?.id ?? null, generation: task.assignmentGeneration,
          actorSessionUuid: actor.sessionUuid,
        });
        if (Atomics.wait(barrier, 0, 0, 15000) === 'timed-out') {
          throw Object.assign(new Error('Both real Store snapshots did not reach the race barrier.'), {
            code: 'RACE_BARRIER_TIMEOUT',
          });
        }
        return true;
      },
      verifyEvidence: ({ task, verification }) => {
        verifierCalls++;
        return verification?.ref === proof.ref &&
          task.acceptance.criterion.type === originalCriterion.type &&
          task.acceptance.criterion.description === originalCriterion.description &&
          readFileSync(proof.path, 'utf8') === proofBytes;
      },
    });
    outcome = { ok: true, result: store[request.method](request.taskId, request.input, request.context) };
  } catch (error) {
    outcome = { ok: false, error: errorRecord(error) };
  } finally {
    try { store?.close(); }
    catch (error) {
      outcome = { ...outcome, cleanupError: errorRecord(error) };
      process.exitCode = 1;
    }
    parentPort.postMessage({ type: 'done', ...outcome, authorizeCalls, verifierCalls });
    parentPort.close();
  }
}

async function race(t, f, requests) {
  const barrier = new SharedArrayBuffer(4), word = new Int32Array(barrier);
  const { outcomes, snapshots } = await new Promise((resolveRace, rejectRace) => {
    const results = new Array(2), ready = new Map(), exited = new Set();
    const timer = setTimeout(() => rejectRace(new Error(
      'Task race exceeded 30 seconds; ready workers: ' + [...ready.keys()].join(','),
    )), 30000);
    const reject = error => { clearTimeout(timer); rejectRace(error); };
    const finish = () => {
      if (results.filter(Boolean).length === 2 && exited.size === 2) {
        clearTimeout(timer);
        resolveRace({ outcomes: results, snapshots: [...ready.entries()].sort(([a], [b]) => a - b).map(([, value]) => value) });
      }
    };
    requests.forEach((request, index) => {
      const worker = new Worker(new URL(import.meta.url), {
        execArgv: [],
        workerData: { kind: 'store-task-race', settings: f.settings, clock: f.now(),
          proof: f.proof, request, barrier },
      });
      f.workers.add(worker);
      worker.on('message', message => {
        if (message.type === 'ready') {
          if (ready.has(index)) return reject(new Error('One contender repeated external authorization.'));
          ready.set(index, message);
          if (ready.size === 2) { Atomics.store(word, 0, 1); Atomics.notify(word, 0, 2); }
        } else if (message.type === 'done') {
          results[index] = message;
          if (!ready.has(index)) return reject(new Error(
            'Contender failed before its snapshot barrier: ' + JSON.stringify(message),
          ));
          finish();
        }
      });
      worker.once('error', reject);
      worker.once('exit', code => {
        f.workers.delete(worker); exited.add(index);
        if (code !== 0 || !results[index]) {
          reject(new Error('Race worker did not exit cleanly: ' + JSON.stringify({ index, code, result: results[index] })));
        } else finish();
      });
    });
  });
  t.diagnostic(JSON.stringify({
    operations: requests.map(request => request.operation), snapshots,
    outcomes: outcomes.map(value => ({
      ok: value.ok, error: value.error ?? null,
      authorizeCalls: value.authorizeCalls, verifierCalls: value.verifierCalls,
    })),
  }));
  for (let index = 0; index < requests.length; index++) {
    assert.equal(snapshots[index].revision, requests[index].context.expectedRevision);
    assert.equal(snapshots[index].assignmentId, requests[index].context.assignmentId);
    assert.equal(snapshots[index].generation, requests[index].context.assignmentGeneration);
    assert.equal(snapshots[index].actorSessionUuid, requests[index].context.actor.sessionUuid);
    assert.equal(outcomes[index].authorizeCalls, 1);
    assert.equal(outcomes[index].verifierCalls, requests[index].operation === 'finish' ? 1 : 0);
  }
  assert.equal(outcomes.filter(value => value.ok).length, 1, 'Exactly one real conditional write must win.');
  const winner = outcomes.findIndex(value => value.ok), loser = 1 - winner;
  assert.equal(outcomes[loser].error.code, 'REVISION_CONFLICT');
  assert.equal(outcomes[loser].error.details.expectedRevision, requests[loser].context.expectedRevision);
  assert.equal(outcomes[loser].error.details.actualRevision, requests[loser].context.expectedRevision + 1);
  return { outcomes, winner, loser };
}

function checkCommitAndReplay(f, task, before, requests, raced) {
  const { outcomes, winner, loser } = raced;
  const request = requests[winner], result = outcomes[winner].result;
  const after = f.snapshot(), current = f.store.getTask(task.id);
  assert.equal(Object.hasOwn(result, 'task'), false);
  assert.deepEqual(result.target, { kind: 'task', id: task.id });
  assert.equal(result.revision, current.revision);
  assert.equal(result.result.state, current.state);
  assert.deepEqual(after.tasks.find(entry => entry.task.id === task.id).task, current,
    'The full persisted task must agree with the public read after the single winning write.');
  assert.equal(current.revision, task.revision + 1);
  assert.equal(after.tasks.length, before.tasks.length);
  assert.equal(BigInt(after.tasks[0].nativeRevision), BigInt(before.tasks[0].nativeRevision) + 1n);
  assert.equal(after.ledger.seq, before.ledger.seq + 1);
  assert.equal(after.events.length, before.events.length + 1);
  assert.deepEqual(after.events.slice(0, before.events.length), before.events);
  const event = after.events.at(-1);
  assert.equal(event.seq, result.eventSeq);
  assert.equal(event.taskId, task.id);
  assert.equal(event.action, request.operation === 'finish' ? 'technical_acceptance' : request.operation);
  assert.equal(event.details.requestId, request.context.requestId);
  assert.equal(event.beforeRevision, task.revision);
  assert.equal(event.afterRevision, current.revision);
  assert.equal(after.receipts.length, before.receipts.length + 1);
  for (const prior of before.receipts) {
    assert.deepEqual(after.receipts.find(receipt => receipt.requestId === prior.requestId), prior);
  }
  const receipt = f.store.getRequest(request.context.requestId);
  assert.equal(receipt.operation, request.operation);
  const originalRequest = { projectId: f.settings.projectId, operation: request.operation, targetId: task.id,
    actor: { ...request.context.actor, role: request.context.actor.role ?? null },
    expectedRevision: request.context.expectedRevision, assignmentId: request.context.assignmentId,
    assignmentGeneration: request.context.assignmentGeneration, input: request.input };
  const originalDigest = createHash('sha256').update(canonicalJSON(originalRequest)).digest('hex');
  assert.equal(receipt.digest, originalDigest);
  assert.equal(result.digest, originalDigest);
  assert.equal(Object.hasOwn(receipt, 'request'), false);
  assert.deepEqual(receipt.result, result);
  assert.equal(f.store.getRequest(requests[loser].context.requestId), null,
    'The losing conditional write must not leave a receipt.');
  assert.equal(after.resources.length, 1);
  assert.equal(BigInt(after.resources[0].nativeRevision), BigInt(before.resources[0].nativeRevision) + 1n);
  assert.deepEqual(f.store[request.method](task.id, request.input, request.context), result,
    'Exact same-request reconciliation must return the one durable result.');
  assert.deepEqual(f.snapshot(), after, 'Reconciliation must not create another write or history entry.');
  assert.equal(f.store.getRequest(requests[loser].context.requestId), null);
  return { current, event, resource: after.resources[0].record, winner };
}

function expectedResource(task, occupied) {
  return {
    resourceId: task.resource, taskId: occupied ? task.id : null,
    assignmentId: occupied ? task.assignment.id : null,
    expiresAt: occupied ? task.assignment.expiresAt : null, runId: null, runState: null,
  };
}

if (!isMainThread && workerData?.kind === 'store-task-race') {
  runWorker();
} else {
  test('material edit and finish from the same real snapshot commit exactly one acceptance contract', { timeout: 45000 }, async t => {
    const f = fixture(t), task = f.claim(f.create({ resource: 'fixture:race-acceptance' }));
    const requests = [
      { method: 'editTask', operation: 'edit', taskId: task.id,
        input: { criterion: editedCriterion, reason: 'Record a changed acceptance criterion.' },
        context: context(f.actor, task) },
      { method: 'finishTask', operation: 'finish', taskId: task.id,
        input: { verification: { ref: f.proof.ref } }, context: context(f.actor, task) },
    ];
    const before = f.snapshot(), raced = await race(t, f, requests);
    const { current, event, resource, winner } = checkCommitAndReplay(f, task, before, requests, raced);
    assert.deepEqual(current.assignment, task.assignment);
    assert.equal(current.assignmentGeneration, task.assignmentGeneration);
    assert.deepEqual(current.runHistory, task.runHistory);
    assert.deepEqual(current.comments, task.comments);
    if (winner === 0) {
      assert.equal(current.state, 'in_progress');
      assert.deepEqual(current.acceptance.criterion, editedCriterion);
      assert.equal(current.lastVerified, null);
      assert.equal(current.evidence, null);
      assert.deepEqual(event.details.materialFields, ['criterion']);
      assert.deepEqual(event.details.invalidatedAcceptance.acceptance, task.acceptance);
      assert.deepEqual(resource, expectedResource(current, true));
    } else {
      assert.equal(current.state, 'completed');
      assert.deepEqual(current.acceptance, task.acceptance);
      assert.deepEqual(current.lastVerified.verification, { ref: f.proof.ref });
      assert.equal(current.evidence, f.proof.ref);
      assert.equal(current.nextAction, '');
      assert.deepEqual(resource, expectedResource(current, false));
    }
  });

  test('idle cancellation and holder release cannot both clear one assignment generation', { timeout: 45000 }, async t => {
    const f = fixture(t), task = f.claim(f.create({ resource: 'fixture:race-release' }));
    const requests = [
      { method: 'cancelTask', operation: 'cancel', taskId: task.id,
        input: { reason: 'The fixture requirement is no longer relevant.' }, context: context(f.actor, task) },
      { method: 'releaseTask', operation: 'release', taskId: task.id,
        input: { reason: 'Hand over from the recorded checkpoint.', nextAction: 'Continue the same fixture task.' },
        context: context(f.actor, task) },
    ];
    const before = f.snapshot(), raced = await race(t, f, requests);
    const { current, event, resource, winner } = checkCommitAndReplay(f, task, before, requests, raced);
    assert.equal(current.assignment, null);
    assert.equal(current.assignmentGeneration, task.assignmentGeneration + 1);
    assert.deepEqual(event.details.previousAssignment, task.assignment);
    assert.equal(event.details.assignmentGenerationBefore, task.assignmentGeneration);
    assert.equal(event.details.assignmentGenerationAfter, task.assignmentGeneration + 1);
    for (const field of ['title', 'source', 'acceptance', 'dependencies', 'comments', 'run', 'runHistory', 'resource']) {
      assert.deepEqual(current[field], task[field], 'Both contenders must preserve ' + field + '.');
    }
    assert.deepEqual(resource, expectedResource(current, false));
    if (winner === 0) {
      assert.equal(current.state, 'cancelled');
      assert.deepEqual(current.cancellation, {
        reason: 'not_relevant', explanation: requests[0].input.reason,
        by: task.assignment.holder, at: new Date(f.now()).toISOString(),
      });
      assert.equal(current.nextAction, task.nextAction);
      assert.equal(event.details.assignmentCleared, true);
    } else {
      assert.equal(current.state, 'open');
      assert.equal(Object.hasOwn(current, 'cancellation'), Object.hasOwn(task, 'cancellation'));
      assert.deepEqual(current.cancellation, task.cancellation);
      assert.equal(current.nextAction, requests[1].input.nextAction);
      assert.equal(event.details.releaseAuthority, 'holder');
    }
  });

  test('two expired takeovers create one successor and one new generation from the same snapshot', { timeout: 45000 }, async t => {
    const f = fixture(t);
    let task = f.claim(f.create({ resource: 'fixture:race-takeover', role: 'one-seat' }));
    task = freshTask(f.store, f.store.commentTask(task.id, { text: 'Preserve the previous owner checkpoint.' }, context(f.actor, task)));
    f.expire(task);
    const successors = [person('First successor'), person('Second successor')];
    const requests = successors.map((actor, index) => ({
      method: 'takeoverTask', operation: 'takeover', taskId: task.id,
      input: { reason: 'The observed assignment expired.', nextAction: 'Successor checkpoint ' + (index + 1) + '.' },
      context: context(actor, task),
    }));
    const before = f.snapshot(), raced = await race(t, f, requests);
    const { current, event, resource, winner } = checkCommitAndReplay(f, task, before, requests, raced);
    assert.notEqual(current.assignment.id, task.assignment.id);
    assert.equal(current.assignment.holder.sessionUuid, successors[winner].sessionUuid);
    assert.equal(current.assignmentGeneration, task.assignmentGeneration + 1);
    assert.equal(current.assignment.generation, current.assignmentGeneration);
    assert.equal(Date.parse(current.assignment.claimedAt), f.now());
    assert.equal(Date.parse(current.assignment.expiresAt), f.now() + f.settings.leaseMs);
    assert.equal(current.nextAction, requests[winner].input.nextAction);
    assert.deepEqual(event.details.previousAssignment, task.assignment);
    for (const field of ['state', 'title', 'source', 'acceptance', 'dependencies', 'comments', 'run', 'runHistory', 'resource', 'role']) {
      assert.deepEqual(current[field], task[field], 'A takeover must preserve ' + field + '.');
    }
    assert.deepEqual(resource, expectedResource(current, true));
  });
}
