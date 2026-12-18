import { parentPort, workerData } from 'node:worker_threads';
import { openStore } from '../../src/store.mjs';
import { observePlannedSqlite } from './sqlite-planned-admission-observer.mjs';

// Explicit test barriers around real forwarded SQLite operations. No fake
// SQLite result, product option, admission implementation or clock is supplied.
const gates = new Int32Array(workerData.gates);
const REGISTRATION = 0, CHILD_FAILURE = 1, FIRST_WRITER = 2, OLD_ROLLBACK_GAP = 3, START_OPERATION = 4;
const send = (kind, data = {}) => parentPort.postMessage({ kind, label: workerData.label, ...data });
function wait(index) {
  const result = Atomics.wait(gates, index, 0, 10000);
  if (result === 'timed-out') {
    throw Object.assign(new Error('Owned planned-admission test barrier timed out.'), { code: 'FIXTURE_BARRIER_TIMEOUT' });
  }
}
let ownNonce = null, hooks = 0, busyReported = false, waitingReported = false;
let observer, store, result = null, error = null, operationStarted = false;
try {
  observer = observePlannedSqlite({
    requestId: workerData.requestId,
    onRegistered({ queue }) {
      if (!queue.value?.tickets?.length) throw new Error('No durable registered ticket was observed.');
      // The parent admits these registration barriers one at a time; the
      // append-only registration contract identifies this new tail nonce.
      ownNonce = queue.value.tickets.at(-1).id;
      send('registered', { queue: queue.value, queueText: queue.text, ownNonce });
      wait(REGISTRATION);
    },
    onWriterAcquired(info) {
      if (workerData.holdFirstWriter && !info.registrationConfirmed) {
        send('writer-acquired', { phase: info.phase, queue: info.queue.value, queueText: info.queue.text });
        wait(FIRST_WRITER);
      }
    },
    onBusy(info) {
      if (operationStarted && !busyReported) {
        busyReported = true; send('native-busy', { ...info, phase: 'operation' });
      }
    },
    onQueueRead({ queue }) {
      if (!waitingReported && ownNonce && queue?.tickets?.length && queue.tickets[0].id !== ownNonce) {
        waitingReported = true;
        send('waiting-behind', { head: queue.tickets[0].id, ownNonce });
      }
    },
    onChildWrite({ childWrites }) {
      if (workerData.failChild && childWrites === 1) {
        send('child-written');
        wait(CHILD_FAILURE);
        throw Object.freeze(Object.assign(new Error('Controlled failure after a real child-row INSERT.'), {
          code: 'FIXTURE_CHILD_WRITE',
        }));
      }
    },
    onFullRollback() {
      // If a regression releases the domain writer before ticket removal, hold
      // that actual gap open. The registrar must observe it, not win a race.
      if (workerData.failChild) {
        send('old-rollback-gap');
        wait(OLD_ROLLBACK_GAP);
      }
    },
  });
  store = openStore({
    ...workerData.settings,
    authorize() { hooks++; return undefined; },
  });
  if (workerData.holdOperationStart) {
    // Construct this one Store once, before the parent acquires the head's
    // domain writer. No public operation/context exists at this barrier.
    // Retain all constructor SQL in the same observer; do not reset its trace.
    send('ready', { hooks, operationStarted, trace: observer.trace });
    wait(START_OPERATION);
  }
  operationStarted = true;
  result = store.commentTask(workerData.taskId, { text: workerData.label + ' actual comment' }, {
    actor: workerData.actor, requestId: workerData.requestId, expectedRevision: 1,
  }, { includeOutcome: true });
} catch (cause) {
  error = { code: cause?.code ?? null, message: cause?.message ?? String(cause), details: cause?.details ?? null };
} finally {
  observer?.restore();
  try { store?.close(); }
  catch (cause) { error ??= { code: cause?.code ?? null, message: cause?.message ?? String(cause) }; }
  send('finished', { result, error, hooks, trace: observer?.trace ?? null });
  parentPort.close();
}
