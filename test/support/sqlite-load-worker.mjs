import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { setImmediate } from 'node:timers/promises';
import { loadStoreWithCasReplanCounter } from './sqlite-cas-replan-counter.mjs';
import { observeLoadAdmissionClock, observeLoadAdmissionTelemetry } from './sqlite-load-scenario.mjs';

const storeModuleURL = new URL('../../src/store.mjs', import.meta.url).href;
const admissionClock = observeLoadAdmissionClock(new URL('../../src/sqlite-g/admission.mjs', import.meta.url).href,
  { enabled: process.argv[7] === 'kill-dispatcher' });
const admissionTelemetry = observeLoadAdmissionTelemetry(new URL('../../src/sqlite-g/admission.mjs', import.meta.url).href);
let loadCounter, admissionClockProof, admissionTelemetryProof;
try {
  loadCounter = await loadStoreWithCasReplanCounter(storeModuleURL, { enabled: true, observeAdmission: true });
  admissionClockProof = admissionClock.finish();
  admissionTelemetryProof = await admissionTelemetry.finish();
} catch (error) { admissionClock.cancel(); admissionTelemetry.cancel(); throw error; }
const { openStore, readTaskInventory } = loadCounter.storeModule;
const send = (message, ...args) => process.send({ ...message, casReplans: loadCounter.snapshot(),
  admissionTelemetry: admissionTelemetry.snapshot() }, ...args);

// The OS process-lifetime high-water includes bootstrap.
const memorySnapshot = () => ({
  pid: process.pid,
  rssBytes: process.memoryUsage.rss(),
  processPeakRssBytes: process.resourceUsage().maxRSS * 1024,
});

const errorData = error => ({
  code: error.code ?? error.name ?? 'WORKER_ERROR',
  message: error.message,
  stack: error.stack,
  ...(error.details === undefined ? {} : { details: error.details }),
});

function start() {
  const [dbPath, projectId, actorJSON, initialNowString, admissionJSON = 'null', scenario = 'normal'] = process.argv.slice(2);
  const writeAdmission = JSON.parse(admissionJSON);
  const selectedAdmission = writeAdmission === null ? 'current' : writeAdmission.strategy;
  const suppliedActor = JSON.parse(actorJSON);
  const actor = {
    sessionUuid: suppliedActor.sessionUuid.toLowerCase(),
    name: suppliedActor.name,
    role: suppliedActor.role ?? null,
  };
  let clock = Number(initialNowString);
  assert.ok(Number.isSafeInteger(clock) && clock >= 0);
  const options = {
    dbPath, projectId, initialize: false, leaseMs: 60000,
    ...(writeAdmission === null ? {} : { writeAdmission }),
    now: () => clock,
    authorize: ({ action }) => ['finish', 'takeover'].includes(action) ? true : undefined,
    verifyEvidence: ({ task, verification }) => verification.ref === 'fixture:load:' + task.id,
  };
  const store = openStore(options);
  const actualAdmission = loadCounter.readAdmission(store);
  try {
    assert.equal(actualAdmission.strategy, selectedAdmission,
      'The real Store client must use the selected load admission.');
  } catch (error) { store.close(); throw error; }
  let originalClaim = null;
  let releaseLoadGate = null;

  const context = (task, suffix, assignmentId = task.assignment?.id ?? null) => ({
    actor, requestId: actor.sessionUuid + '-' + suffix,
    expectedRevision: task.revision, assignmentId,
    assignmentGeneration: task.assignmentGeneration,
  });
  const acknowledgement = result => {
    assert.equal(result.target.kind, 'task');
    assert.equal(Object.hasOwn(result, 'task'), false, 'Load acknowledgements use short receipts.');
    return {
      requestId: result.requestId, taskId: result.target.id, operation: result.operation,
      revision: result.revision, eventSeq: result.eventSeq,
    };
  };
  function fresh(method, id, input, ctx, client = store) {
    const started = performance.now();
    try {
      const outcome = client[method](id, input, ctx, { includeOutcome: true });
      const mutationMs = performance.now() - started;
      assert.equal(outcome.replayed, false, 'A fresh load write must not be a request replay.');
      const settlement = scenario === 'kill-dispatcher' ? loadCounter.readAdmission(client).last?.settlement : null;
      return { result: outcome.result, ack: acknowledgement(outcome.result), mutationMs,
        ...(scenario === 'kill-dispatcher' ? { admissionRoute: settlement?.route ?? null,
          admissionOperationId: settlement?.operationId ?? null,
          admissionGrantedNs: settlement?.loadGrantedNs ?? null } : {}) };
    } catch (error) {
      error.details = { ...error.details, method, taskId: id,
        requestId: ctx.requestId, expectedRevision: ctx.expectedRevision,
        elapsedMs: performance.now() - started };
      throw error;
    }
  }
  const renewalContext = (task, suffix, assignmentId = task.assignment?.id ?? null) => ({
    ...context(task, suffix, assignmentId), expectedRenewalNumber: task.assignment?.renewalNumber,
  });
  const renewalInput = id => ({
    progress: 'Synthetic load progressed for ' + id,
    evidence: 'fixture:load:' + id,
  });
  const finishInput = id => ({ verification: { ref: 'fixture:load:' + id } });

  async function execute(message) {
    if (message.now !== undefined) {
      assert.ok(Number.isSafeInteger(message.now) && message.now >= 0);
      clock = Math.max(clock, message.now);
    }
    const taskId = message.taskId ?? 'load-000';
    switch (message.action) {
      case 'advanceClock':
        releaseLoadGate?.();
        releaseLoadGate = null;
        return { now: clock };
      case 'createReplayRace': {
        const started = performance.now();
        const outcome = store.createTask(message.input, message.context, { includeOutcome: true });
        const mutationMs = performance.now() - started;
        return { result: outcome.result, replayed: outcome.replayed,
          ack: acknowledgement(outcome.result), mutationMs };
      }
      case 'race': {
        const input = {};
        const ctx = {
          actor, requestId: actor.sessionUuid + '-race',
          expectedRevision: message.expectedRevision, assignmentId: message.assignmentId,
          assignmentGeneration: message.assignmentGeneration,
        };
        const raceStore = openStore({ ...options, leaseMs: 100 });
        try {
          const written = fresh('claimTask', taskId, input, ctx, raceStore);
          assert.equal(written.result.actorId, actor.sessionUuid);
          assert.equal(written.result.result.assignmentGeneration, message.assignmentGeneration + 1);
          assert.equal(written.result.result.renewalNumber, 0);
          originalClaim = { taskId, input, ctx, result: written.result };
          return { status: 'won', ...written };
        } catch (error) {
          if (['REVISION_CONFLICT', 'ALREADY_ASSIGNED'].includes(error.code)) {
            return { status: 'lost', code: error.code };
          }
          throw error;
        } finally {
          raceStore.close();
        }
      }
      case 'observe':
        return { task: store.getTask(taskId) };
      case 'expired': {
        assert.ok(originalClaim, 'Only the original winning client checks expiry.');
        const id = originalClaim.taskId;
        const task = store.getTask(id);
        const assignmentId = originalClaim.result.result.assignmentId;
        assert.equal(task.assignment.id, assignmentId);
        assert.throws(() => store.renewTask(id, renewalInput(id),
          renewalContext(task, 'expired-renew', assignmentId)), { code: 'ASSIGNMENT_EXPIRED' });
        assert.throws(() => store.finishTask(id, finishInput(id),
          context(task, 'expired-finish', assignmentId)), { code: 'ASSIGNMENT_EXPIRED' });
        assert.deepEqual(store.getTask(id), task);
        return { fenced: true };
      }
      case 'takeover': {
        const task = store.getTask(taskId);
        const written = fresh('takeoverTask', taskId, {
          reason: 'Take over the observed expired load assignment.',
          nextAction: 'Continue the same load fixture work with preserved history.',
        }, context(task, 'takeover'));
        assert.equal(written.result.actorId, actor.sessionUuid);
        assert.notEqual(written.result.result.assignmentId, task.assignment.id);
        assert.equal(written.result.result.assignmentGeneration, task.assignment.generation + 1);
        assert.equal(written.result.result.renewalNumber, 0);
        return written;
      }
      case 'fenced': {
        assert.ok(originalClaim, 'Only the original winning client checks its stale assignment.');
        assert.equal(taskId, originalClaim.taskId);
        assert.equal(message.assignmentId, originalClaim.result.result.assignmentId);
        const task = store.getTask(taskId);
        assert.notEqual(task.assignment.id, message.assignmentId);
        assert.throws(() => store.renewTask(taskId, renewalInput(taskId),
          renewalContext(task, 'fenced-renew', message.assignmentId)), { code: 'STALE_ASSIGNMENT' });
        const replay = store.claimTask(taskId, originalClaim.input, originalClaim.ctx,
          { includeOutcome: true });
        assert.equal(replay.replayed, true);
        assert.deepEqual(replay.result, originalClaim.result);
        assert.deepEqual(store.getTask(taskId).assignment, task.assignment);
        return { fenced: true, replayed: true };
      }
      case 'load': {
        const acks = [], mutationMs = [], listMs = [], completed = [], errors = [];
        const sample = data => send({ kind: 'sample', callId: message.callId, data });
        let firstWriteGate = message.pauseAfterFirstWrite
          ? new Promise(resolve => { releaseLoadGate = resolve; }) : null;
        try {
          for (const { id, alreadyClaimed } of message.jobs) {
            const task = store.getTask(id);
            assert.equal(task.revision, alreadyClaimed ? 4 : 2);
            if (alreadyClaimed) assert.deepEqual(task.assignment.holder, actor);
            else assert.equal(task.assignment, null);
            // Only the observed guards needed by the next request are retained locally.
            // A short receipt is not reconstructed into a full task snapshot.
            let cursor = {
              revision: task.revision, assignmentId: task.assignment?.id ?? null,
              assignmentGeneration: task.assignmentGeneration,
              renewalNumber: task.assignment?.renewalNumber, expiresAt: task.assignment?.expiresAt,
            };
            async function write(method, input, suffix) {
              const renewing = method === 'renewTask';
              const ctx = {
                actor, requestId: actor.sessionUuid + '-' + id + '-' + suffix,
                expectedRevision: cursor.revision, assignmentId: cursor.assignmentId,
                assignmentGeneration: cursor.assignmentGeneration,
                ...(renewing ? { expectedRenewalNumber: cursor.renewalNumber } : {}),
              };
              const written = fresh(method, id, input, ctx);
              assert.deepEqual(written.result.target, { kind: 'task', id });
              assert.equal(written.result.actorId, actor.sessionUuid);
              assert.equal(written.result.operation, method.slice(0, -4));
              assert.equal(written.result.revision, cursor.revision + (renewing ? 0 : 1));
              acks.push(written.ack);
              mutationMs.push(written.mutationMs);
              cursor = { ...cursor, revision: written.result.revision };
              if (method === 'claimTask' || renewing) {
                const assignment = written.result.result;
                assert.equal(typeof assignment.assignmentId, 'string');
                assert.ok(Number.isSafeInteger(assignment.assignmentGeneration));
                assert.ok(Number.isSafeInteger(assignment.renewalNumber));
                assert.ok(Number.isFinite(Date.parse(assignment.expiresAt)));
                cursor = { revision: written.result.revision,
                  assignmentId: assignment.assignmentId, assignmentGeneration: assignment.assignmentGeneration,
                  renewalNumber: assignment.renewalNumber, expiresAt: assignment.expiresAt };
              }
              sample({ ack: written.ack, mutationMs: written.mutationMs,
                ...(scenario === 'kill-dispatcher' ? { admissionRoute: written.admissionRoute,
                  admissionOperationId: written.admissionOperationId, admissionGrantedNs: written.admissionGrantedNs } : {}) });
              if (firstWriteGate) {
                const gate = firstWriteGate;
                firstWriteGate = null;
                await gate;
              }
              await setImmediate();
              return { input, ctx, result: written.result };
            }
            if (!alreadyClaimed) await write('claimTask', {}, 'claim');
            const { assignmentId: oldAssignmentId, assignmentGeneration: oldGeneration,
              expiresAt: oldExpiry, renewalNumber: oldRenewalNumber, revision: originalRevision } = cursor;
            assert.equal(oldRenewalNumber, 0);
            const renewalClock = ++clock;
            const renewal = await write('renewTask', renewalInput(id), 'renew');
            const renewedExpiry = Date.parse(cursor.expiresAt);
            assert.ok(renewedExpiry > Date.parse(oldExpiry), 'Renewal must extend the existing lease.');
            assert.equal(renewedExpiry, renewalClock + 60000);
            assert.equal(cursor.assignmentId, oldAssignmentId);
            assert.equal(cursor.assignmentGeneration, oldGeneration);
            assert.equal(cursor.renewalNumber, oldRenewalNumber + 1);
            assert.equal(renewal.ctx.expectedRenewalNumber, oldRenewalNumber);
            assert.equal(renewal.result.eventSeq, null);
            assert.equal(renewal.result.revision, originalRevision);

            const listStarted = performance.now();
            let inventory;
            try {
              inventory = readTaskInventory(options, { limit: 100 });
            } catch (error) {
              error.details = { ...error.details, method: 'readTaskInventory',
                elapsedMs: performance.now() - listStarted };
              throw error;
            }
            const elapsedListMs = performance.now() - listStarted;
            listMs.push(elapsedListMs);
            sample({ listMs: elapsedListMs });
            assert.equal(inventory.total, 250);
            assert.equal(inventory.returned, 100);
            assert.equal(inventory.tasks.length, 100);
            await setImmediate();

            for (let index = 0; index < (alreadyClaimed ? 3 : 4); index++) {
              await write('commentTask', { text: 'Synthetic load note ' + index + ' for ' + id },
                'comment-' + index);
            }
            const finished = await write('finishTask', finishInput(id), 'finish');
            assert.equal(finished.result.result.state, 'completed');
            assert.equal(cursor.revision, 8);

            const replay = store.renewTask(id, renewal.input, renewal.ctx, { includeOutcome: true });
            assert.equal(replay.replayed, true);
            assert.deepEqual(replay.result, renewal.result);
            // Keep the existing final authoritative read; no per-write full-task reloads.
            const finalTask = store.getTask(id);
            assert.equal(finalTask.state, 'completed');
            assert.equal(finalTask.revision, cursor.revision);
            assert.equal(finalTask.updatedAt, finished.result.at);
            assert.deepEqual(finalTask.assignment.holder, actor);
            assert.equal(finalTask.assignment.id, cursor.assignmentId);
            assert.equal(finalTask.assignment.generation, cursor.assignmentGeneration);
            assert.equal(finalTask.assignment.renewalNumber, cursor.renewalNumber);
            assert.equal(finalTask.assignment.expiresAt, cursor.expiresAt);
            assert.equal(finalTask.assignment.renewedAt, renewal.result.at);
            assert.equal(finalTask.assignment.progress, renewal.input.progress);
            assert.equal(finalTask.assignment.evidence, renewal.input.evidence);
            completed.push(id);
            await setImmediate();
          }
        } catch (error) {
          errors.push(errorData(error));
        } finally {
          releaseLoadGate?.();
          releaseLoadGate = null;
        }
        return { acks, mutationMs, listMs, replays: completed.length, completed, pid: process.pid, errors,
          writeAdmission: loadCounter.readAdmission(store) };
      }
      case 'close': {
        const before = loadCounter.readAdmission(store);
        store.close();
        return { closed: true, writeAdmission: { before, after: loadCounter.readAdmission(store) } };
      }
      default:
        throw new Error('Unknown SQLite load-worker action: ' + message.action);
    }
  }

  process.on('disconnect', () => store.close());
  process.on('message', async message => {
    const includeMemory = message.action === 'load' || message.action === 'close';
    try {
      const data = await execute(message);
      send({ callId: message.callId, ok: true, data,
        ...(includeMemory ? { memory: memorySnapshot() } : {}) },
        message.action === 'close' ? () => process.disconnect() : undefined);
    } catch (error) {
      send({ callId: message.callId, ok: false, error: errorData(error),
        ...(includeMemory ? { memory: memorySnapshot() } : {}) });
    }
  });
  send({ kind: 'ready', pid: process.pid, memory: memorySnapshot(), casReplanInstrumentation: loadCounter.instrumentation,
    writeAdmission: actualAdmission, admissionTelemetryProof,
    ...(scenario === 'kill-dispatcher' ? { admissionClockProof, clockNs: process.hrtime.bigint().toString() } : {}) });
}

try {
  start();
} catch (error) {
  console.error(error.stack ?? error.message);
  process.exitCode = 1;
  if (process.connected) {
    send({ kind: 'error', error: errorData(error) }, () => process.disconnect());
  }
}
