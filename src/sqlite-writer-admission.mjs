import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { performance } from 'node:perf_hooks';
import { requireExecutionBudget } from './execution-context.mjs';
import { createAdvisoryTickClock } from './sqlite-admission-clock.mjs';
import { pidLiveness } from './sqlite-g/pid-liveness.mjs';

// Advisory state shares the selected SQLite authority. It is not a task lease
// or an event counter, and disappears when no registered writers remain.
const KEY = 'writerAdmission.v1';
const VERSION = 1;
const MAX_TICKETS = 1024;
const MAX_BYTES = 1024 * 1024;
const WINDOWS_HANDOFF = process.platform === 'win32';
const REGISTRATION_POLL_MS = 2;
const REGISTRATION_POLL_ATTEMPTS = 128;
// Bound Windows active handoff to the head and its immediate successor.
// Other platforms retain their existing polling policy.
const ACTIVE_POLL_MS = WINDOWS_HANDOFF ? 20 : 2;
const ACTIVE_POLL_READS = WINDOWS_HANDOFF ? 1024 : 128;
const ACTIVE_POLL_DISTANCE = WINDOWS_HANDOFF ? 1 : 3;
const HOST = createHash('sha256').update(hostname()).digest('hex');
const OWNER = randomUUID();
const live = new Set();
const waitWord = new Int32Array(new SharedArrayBuffer(4));
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function errorCode(cause) {
  try { return cause?.code ?? null; } catch { return null; }
}
function sqliteCode(cause) {
  try { return errorCode(cause) === 'ERR_SQLITE_ERROR' ? Number(cause?.errcode) & 255 : null; }
  catch { return null; }
}
function unconfirmed(cause) {
  try { return errorCode(cause) === 'COMMIT_UNCONFIRMED' || cause?.details?.indeterminate === true; }
  catch { return true; }
}
const busy = cause => [5, 6].includes(sqliteCode(cause));
function attachSecondary(primary, key, value) {
  // A primitive or frozen primary must remain the original thrown value.
  try {
    if (primary !== null && (typeof primary === 'object' || typeof primary === 'function')) {
      Object.defineProperty(primary, key, { value, configurable: true, writable: true });
    }
  } catch {}
}

const MAX_AGE_NS = 60_001_000_000n;
const MAX_U64 = (1n << 64n) - 1n;
const UINT = /^(?:0|[1-9][0-9]{0,19})$/;
const HOST_KEY = /^[a-f0-9]{64}$/;

function immutableTicketKey(ticket) {
  // Keep this in sync with readQueue's exact allowed immutable fields.
  return JSON.stringify([ticket.id, ticket.owner, ticket.host, ticket.pid,
    ticket.clockDomain, ticket.registeredTick, ticket.expiryTick]);
}

function validRecoveryObservation(value) {
  if (value === undefined) return true;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort().join(',');
  if (keys !== 'clockDomain,core,firstTick,host,version' || value.version !== 1
      || typeof value.core !== 'string' || value.core.length > 2048
      || typeof value.host !== 'string' || !HOST_KEY.test(value.host)
      || typeof value.clockDomain !== 'string' || value.clockDomain.length < 1
      || value.clockDomain.length > 160 || typeof value.firstTick !== 'string'
      || !UINT.test(value.firstTick)) return false;
  return BigInt(value.firstTick) <= MAX_U64;
}

function markerKey(marker) {
  return marker === undefined ? null : JSON.stringify([
    marker.version, marker.core, marker.host, marker.clockDomain, marker.firstTick,
  ]);
}

function planDurableObservation(ticket, sample, { host, currentDomain }) {
  // readQueue validates the ticket core through clock.valid().
  if (typeof host !== 'string' || !HOST_KEY.test(host)
      || typeof currentDomain !== 'string' || currentDomain.length < 1
      || currentDomain.length > 160 || typeof sample.tick !== 'bigint'
      || sample.tick < 0n || sample.tick > MAX_U64) return null;
  if (!validRecoveryObservation(ticket.recoveryObservation)) {
    throw new TypeError('Invalid durable writer observation.');
  }

  // The ordinary compatible path keeps clock.expiryEvidence() unchanged.
  // It produces no marker and no extra queue SQL write.
  if (ticket.host === host && ticket.clockDomain === currentDomain
      && typeof ticket.registeredTick === 'string'
      && UINT.test(ticket.registeredTick)
      && sample.tick >= BigInt(ticket.registeredTick)) return null;

  const core = immutableTicketKey(ticket);
  const previous = ticket.recoveryObservation;
  const expectedMarker = markerKey(previous);
  if (previous && previous.core === core && previous.host === host
      && previous.clockDomain === currentDomain) {
    const first = BigInt(previous.firstTick);
    if (sample.tick >= first) {
      if (sample.tick - first < MAX_AGE_NS) return null; // NEVER refresh it.
      return Object.freeze({ kind: 'prune', id: ticket.id, core, expectedMarker,
        reason: 'durable-local-maximum-duration-unshared-ticket-clock' });
    }
    // Counter regression/another epoch is uncertainty: restart the observation,
    // never infer that the owner died or reuse an incomparable absolute tick.
  }

  const marker = Object.freeze({ version: 1, core, host,
    clockDomain: currentDomain, firstTick: sample.tick.toString() });
  return Object.freeze({ kind: 'record', id: ticket.id, core, expectedMarker, marker });
}

function applyDurableObservationAtHead(queue, plan) {
  // Call ONLY while the existing registration/prune writer is already held.
  // Caller has checked the ORIGINAL context/identity, reread current queue, and
  // will writeQueue only if this returns true. This function starts no SQL.
  if (!plan) return false;
  const head = queue.tickets[0];
  if (!head || head.id !== plan.id || immutableTicketKey(head) !== plan.core) return false;
  if (!validRecoveryObservation(head.recoveryObservation)) {
    throw new TypeError('Invalid durable writer observation.');
  }
  if (markerKey(head.recoveryObservation) !== plan.expectedMarker) return false;
  if (plan.kind === 'prune') {
    queue.tickets.shift();
    return true;
  }
  if (plan.kind !== 'record') throw new TypeError('Invalid writer observation plan.');
  head.recoveryObservation = { ...plan.marker };
  return true;
}

/**
 * Queue committed registrations, after the caller's external observations.
 * Registration itself competes for SQLite's writer; this is FIFO among durable
 * registrations, not a claim about public arrival times or older binaries.
 * No read transaction, sidecar, worker, or external callback is held while waiting.
 */
export function createSqliteWriterAdmission(db, { error: fail, setBusyTimeout }) {
  const read = db.prepare('SELECT value FROM meta WHERE key=?');
  const put = db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
  const remove = db.prepare('DELETE FROM meta WHERE key=?');
  const firstSeen = new Map();
  const clock = createAdvisoryTickClock(HOST);
  const domainFrames = new WeakMap();
  let validatedQueue = null;

  function copyQueue(queue) {
    return { ...queue, tickets: queue.tickets.map(ticket => ({
      ...ticket,
      ...(ticket.recoveryObservation === undefined ? {}
        : { recoveryObservation: { ...ticket.recoveryObservation } }),
    })) };
  }

  function readQueue() {
    const text = read.get(KEY)?.value;
    // Reuse only validation of identical bytes. Every SQL read and all later
    // budget, clock, process, ownership and FIFO observations remain fresh.
    if (validatedQueue !== null && text === validatedQueue.text) return validatedQueue.value;
    validatedQueue = null;
    if (text === undefined) return { version: VERSION, tickets: [] };
    if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_BYTES) {
      fail('BACKEND_ERROR', 'Writer admission metadata exceeds its bound.');
    }
    let value;
    try { value = JSON.parse(text); }
    catch { fail('BACKEND_ERROR', 'Writer admission metadata is unreadable.'); }
    if (!object(value) || value.version !== VERSION ||
        !Array.isArray(value.tickets) || value.tickets.length > MAX_TICKETS) {
      fail('BACKEND_ERROR', 'Writer admission metadata is invalid.');
    }
    const ids = new Set();
    for (const ticket of value.tickets) {
      if (!object(ticket) || !uuid(ticket.id) || !uuid(ticket.owner) || ids.has(ticket.id) ||
          typeof ticket.host !== 'string' || !/^[a-f0-9]{64}$/.test(ticket.host) ||
          !Number.isSafeInteger(ticket.pid) || ticket.pid < 1 ||
          !clock.valid(ticket) ||
          Object.keys(ticket).filter(key => key !== 'recoveryObservation').sort().join(',') !==
            'clockDomain,expiryTick,host,id,owner,pid,registeredTick' ||
          !validRecoveryObservation(ticket.recoveryObservation)) {
        fail('BACKEND_ERROR', 'A writer admission ticket is invalid.');
      }
      ids.add(ticket.id);
    }
    validatedQueue = { text, value, ids };
    return value;
  }

  function readMutableQueue() {
    return copyQueue(readQueue());
  }

  function writeQueue(queue) {
    // A failed or rolled-back write must not publish a mutable candidate cache.
    validatedQueue = null;
    if (!queue.tickets.length) {
      remove.run(KEY);
      return;
    }
    const text = JSON.stringify(queue);
    if (Buffer.byteLength(text) > MAX_BYTES) fail('BACKEND_ERROR', 'Writer admission metadata exceeds its bound.');
    put.run(KEY, text);
  }

  function pause(control) {
    const remaining = requireExecutionBudget(control.operationContext);
    Atomics.wait(waitWord, 0, 0, Math.min(remaining, 1 + Math.floor(Math.random() * 5)));
  }

  // Observe unchanged-ticket expiry and actual process absence outside the writer.
  // Shared ticks are compared only in their verified host/domain. UTC is not authority.
  function observePruning(queue, currentDomain) {
    const observation = clock.sample(), mono = observation.localMs, stale = new Map();
    let durable = null;
    const present = validatedQueue?.value === queue
      ? validatedQueue.ids : new Set(queue.tickets.map(ticket => ticket.id));
    for (const id of firstSeen.keys()) if (!present.has(id)) firstSeen.delete(id);
    for (const ticket of queue.tickets) {
      // A recovery marker can change without resetting the immutable ticket's age.
      const signature = immutableTicketKey(ticket);
      let observed = firstSeen.get(ticket.id);
      if (!observed || observed.signature !== signature) {
        observed = { signature, at: mono, lastMono: mono, probedAt: -Infinity, dead: false };
        firstSeen.set(ticket.id, observed);
      }
      if (mono < observed.lastMono) observed.probedAt = -Infinity;
      let expired = clock.expiryEvidence(ticket, observed, observation) !== null || observed.dead;
      if (!expired && ticket.host === HOST && ticket.pid === process.pid && ticket.owner === OWNER) {
        expired = !live.has(ticket.id);
      }
      if (!expired && ticket.host === HOST && ticket.pid !== process.pid && mono - observed.probedAt >= 10) {
        observed.probedAt = mono;
        observed.dead = expired = pidLiveness(ticket.pid) === 'dead';
      }
      if (expired) stale.set(ticket.id, signature);
      else {
        // This may become the head after the observed stale prefix is removed.
        // The current head, immutable core and marker are checked again under writer.
        durable = planDurableObservation(ticket, observation, { host: HOST, currentDomain });
        break;
      }
    }
    return { stale, durable };
  }

  function pruneObserved(queue, { stale, durable }) {
    const length = queue.tickets.length;
    queue.tickets = queue.tickets.filter(ticket => stale.get(ticket.id) !== immutableTicketKey(ticket));
    const pruned = queue.tickets.length !== length;
    return applyDurableObservationAtHead(queue, durable) || pruned;
  }
  function begin(control, wait) {
    // Windows sleepers can miss many short writer releases. Sample those
    // gaps in bounded bursts before yielding; never reset the run budget.
    const activeRegistration = WINDOWS_HANDOFF && wait;
    let pollStarted = activeRegistration ? performance.now() : 0, attempts = 0;
    for (;;) {
      control.beforeQuery(0);
      try { db.exec('BEGIN IMMEDIATE'); return; }
      catch (cause) { if (!busy(cause) || !wait) throw cause; }
      if (!activeRegistration || ++attempts >= REGISTRATION_POLL_ATTEMPTS ||
          performance.now() - pollStarted >= REGISTRATION_POLL_MS) {
        pause(control);
        if (activeRegistration) { pollStarted = performance.now(); attempts = 0; }
      }
    }
  }

  function coordination(control, work, { cleanup = false, wait = true } = {}) {
    let began = false, committing = false;
    try {
      if (cleanup) {
        setBusyTimeout(0);
        db.exec('BEGIN IMMEDIATE');
      } else begin(control, wait);
      began = true;
      if (!cleanup) {
        control.beforeQuery();
        control.checkIdentity();
      }
      const result = work();
      if (!cleanup) control.beforeQuery();
      committing = true;
      db.exec('COMMIT');
      began = false;
      return result;
    } catch (cause) {
      let rollbackError = null, autoRollback = false;
      if (began && !committing && sqliteCode(cause) === 13) {
        try { autoRollback = db.isTransaction === false; } catch {}
      }
      if (began && !autoRollback) {
        try { db.exec('ROLLBACK'); } catch (failure) { rollbackError = failure; }
      }
      if (committing || rollbackError) {
        // Keep the actual thrown values in-process and JSON-safe diagnostic
        // fields separately. Error.message/cause are not JSON-enumerable.
        const summary = value => Object.fromEntries(['name', 'code', 'message', 'errcode'].map(key => {
          let field;
          try { field = value?.[key]; } catch {}
          return [key, typeof field === 'string' || (typeof field === 'number' && Number.isFinite(field)) ? field : null];
        }));
        try {
          fail('COMMIT_UNCONFIRMED', 'Writer registration or cleanup was not confirmed.', {
            indeterminate: true, phase: 'writer-admission', domainStarted: false,
            causeCode: errorCode(cause), rollbackCode: errorCode(rollbackError),
            primaryFailure: summary(cause),
            ...(rollbackError === null ? {} : { rollbackFailure: summary(rollbackError) }),
          });
        } catch (failure) {
          attachSecondary(failure, 'cause', cause);
          attachSecondary(failure, 'primaryError', cause);
          if (rollbackError !== null) attachSecondary(failure, 'rollbackError', rollbackError);
          throw failure;
        }
      }
      throw cause;
    }
  }

  function cleanup(ticket) {
    // One nonwaiting cleanup attempt is allowed after definite refusal/expiry.
    // It never runs after an uncertain domain COMMIT.
    setBusyTimeout(0);
    const queue = readQueue();
    if (!queue.tickets.some(entry => entry.id === ticket.id)) return;
    coordination(null, () => {
      const current = readMutableQueue();
      current.tickets = current.tickets.filter(entry => entry.id !== ticket.id);
      writeQueue(current);
    }, { cleanup: true, wait: false });
  }


  function transactionState() {
    try {
      const active = db.isTransaction;
      return { known: typeof active === 'boolean', active };
    } catch { return { known: false, active: null }; }
  }

  function cancellationError(message) {
    try { fail('COMMIT_UNCONFIRMED', message, { indeterminate: true, phase: 'writer-cancellation' }); }
    catch (cause) { return cause; }
    return new Error(message);
  }

  function cancelDomain(ticket, { primary = null, commitAttempted } = {}) {
    // The caller must positively state that no DOMAIN COMMIT was attempted.
    // Never use this entry point to reconcile an uncertain domain COMMIT.
    const frame = domainFrames.get(ticket);
    const outcome = {
      status: 'CANCELLATION_NOT_STARTED', domainRolledBack: false, released: false,
      ticketRemoved: false, coordinationUnconfirmed: false, fallbackAttempted: false,
      commitAttempted: false, error: null, rollbackError: null, autoRollbackCause: null,
    };
    if (commitAttempted !== false) {
      outcome.status = 'REFUSED_WITHOUT_PRECOMMIT_PROOF';
      outcome.coordinationUnconfirmed = true;
      outcome.error = cancellationError('Cancellation requires proof that the domain COMMIT was not attempted.');
      return outcome; // No SQL, including no new BEGIN or rollback.
    }
    if (!frame) {
      outcome.status = 'NO_ACQUIRED_DOMAIN_FRAME';
      outcome.coordinationUnconfirmed = true;
      outcome.error = cancellationError('No acquired domain savepoint is available.');
      return outcome;
    }
    if (frame.cancelAttempted) {
      return frame.outcome ?? {
        ...outcome, status: 'CANCELLATION_ALREADY_IN_PROGRESS', coordinationUnconfirmed: true,
        error: cancellationError('Cancellation must not be repeated.'),
      };
    }
    frame.cancelAttempted = true;
    const finish = () => { frame.outcome = Object.freeze(outcome); return frame.outcome; };

    function autoRollbackFallback(cause) {
      const state = transactionState();
      if (sqliteCode(cause) !== 13 || !state.known || state.active !== false) return false;
      outcome.domainRolledBack = true;
      outcome.released = true;
      outcome.fallbackAttempted = true;
      outcome.autoRollbackCause = cause;
      // Only observed pre-COMMIT SQLITE_FULL auto-rollback permits this one
      // nonwaiting fallback BEGIN. No retry and no fresh operation context.
      try {
        cleanup(ticket);
        outcome.status = 'AUTO_ROLLBACK_TICKET_REMOVED';
        outcome.ticketRemoved = true;
        outcome.error = null;
      } catch (cleanupError) {
        outcome.status = 'AUTO_ROLLBACK_CLEANUP_FAILED';
        outcome.error = cleanupError;
        outcome.coordinationUnconfirmed = unconfirmed(cleanupError);
        const after = transactionState();
        outcome.released = after.known && after.active === false;
      }
      return true;
    }

    const initial = transactionState();
    if (!initial.known || initial.active !== true) {
      if (autoRollbackFallback(primary)) return finish();
      outcome.status = 'WRITER_ABSENCE_NOT_PROVEN_AUTO_ROLLBACK';
      outcome.released = initial.known && initial.active === false;
      outcome.coordinationUnconfirmed = true;
      outcome.error = cancellationError('Writer loss lacks the required pre-COMMIT auto-rollback proof.');
      return finish();
    }

    let committing = false;
    try {
      setBusyTimeout(0);
      db.exec(`ROLLBACK TO SAVEPOINT ${frame.savepoint}`);
      outcome.domainRolledBack = true;
      const queue = readMutableQueue();
      if (queue.tickets[0]?.id !== ticket.id) {
        fail('STORE_BUSY', 'The original writer ticket is not the cancellation head.', { retryable: false });
      }
      queue.tickets.shift();
      writeQueue(queue);
      // COMMIT closes this savepoint and the outer writer together. A confirmed
      // return remains confirmed; no later budget/clock observation can erase it.
      committing = true;
      outcome.commitAttempted = true;
      db.exec('COMMIT');
      outcome.status = 'DOMAIN_ROLLED_BACK_TICKET_REMOVED';
      outcome.released = true;
      outcome.ticketRemoved = true;
      return finish();
    } catch (cause) {
      outcome.error = cause;
      if (!committing && autoRollbackFallback(cause)) return finish();
      outcome.coordinationUnconfirmed = committing;
      // At most one rollback releases a still-held writer. It never begins
      // another transaction or retries a COMMIT, including cancellation COMMIT.
      const state = transactionState();
      if (!state.known || state.active === true) {
        try {
          db.exec('ROLLBACK');
          outcome.domainRolledBack = true;
          outcome.released = true;
        } catch (rollbackError) {
          outcome.rollbackError = rollbackError;
          outcome.coordinationUnconfirmed = true;
          const after = transactionState();
          outcome.released = after.known && after.active === false;
        }
      } else {
        outcome.released = true;
      }
      outcome.status = committing
        ? 'CANCELLATION_COMMIT_UNCONFIRMED' : 'CANCELLATION_FAILED_TICKET_NOT_REMOVED';
      return finish();
    }
  }

  function acquire(control) {
    const remaining = requireExecutionBudget(control.operationContext);
    const ticket = {
      id: randomUUID(), owner: OWNER, host: HOST, pid: process.pid,
      ...clock.fields(remaining),
    };
    let registered = false, held = false, acquired = false;
    live.add(ticket.id);
    try {
      control.beforeQuery();
      const pruning = observePruning(readQueue(), ticket.clockDomain);
      coordination(control, () => {
        const queue = readMutableQueue();
        pruneObserved(queue, pruning);
        if (queue.tickets.length >= MAX_TICKETS) {
          fail('STORE_BUSY', 'The writer admission queue is full.', { retryable: false });
        }
        queue.tickets.push(ticket);
        writeQueue(queue);
      });
      registered = true;

      let observedHead, observedTail, pollStarted = 0, pollReads = 0;
      function observe(queue) {
        const head = queue.tickets[0]?.id ?? null;
        const tail = queue.tickets.at(-1)?.id ?? null;
        if (head !== observedHead || (!WINDOWS_HANDOFF && tail !== observedTail)) {
          observedHead = head;
          observedTail = tail;
          pollStarted = performance.now();
          pollReads = 0;
        }
        pollReads += 1;
      }
      function yieldIfNeeded(index) {
        // A sleep does not reset the burst. Windows opens a new bounded
        // window only on head progress; other platforms also observe the tail.
        if (index > ACTIVE_POLL_DISTANCE || pollReads >= ACTIVE_POLL_READS ||
            performance.now() - pollStarted >= ACTIVE_POLL_MS) pause(control);
      }

      for (;;) {
        control.beforeQuery(0);
        const queue = readQueue();
        observe(queue);
        const index = queue.tickets.findIndex(entry => entry.id === ticket.id);
        if (index < 0) fail('STORE_BUSY', 'This writer registration expired or was removed.', { retryable: false });
        if (index === 0) {
          try { db.exec('BEGIN IMMEDIATE'); held = true; }
          catch (cause) { if (!busy(cause)) throw cause; }
          if (!held) { yieldIfNeeded(index); continue; }
          control.beforeQuery();
          control.checkIdentity();
          const current = readQueue();
          observe(current);
          if (current.tickets[0]?.id === ticket.id) {
            const savepoint = 'shift_writer_domain_' + ticket.id.replaceAll('-', '');
            db.exec(`SAVEPOINT ${savepoint}`);
            domainFrames.set(ticket, { savepoint, cancelAttempted: false, outcome: null });
            acquired = true;
            return ticket;
          }
          db.exec('ROLLBACK');
          held = false;
          yieldIfNeeded(index);
          continue;
        }
        const pruning = observePruning(queue, ticket.clockDomain);
        if (pruning.stale.size || pruning.durable) {
          try {
            coordination(control, () => {
              const current = readMutableQueue();
              observe(current);
              if (pruneObserved(current, pruning)) writeQueue(current);
            }, { wait: false });
          } catch (cause) { if (!busy(cause)) throw cause; }
          yieldIfNeeded(index);
          continue;
        }
        yieldIfNeeded(index);
      }
    } catch (cause) {
      let primary = cause;
      let definite = !unconfirmed(cause);
      if (held) {
        try { db.exec('ROLLBACK'); held = false; }
        catch (rollbackError) {
          definite = false;
          try {
            fail('COMMIT_UNCONFIRMED', 'Writer admission rollback was not confirmed.', {
              indeterminate: true, phase: 'writer-admission', domainStarted: false,
              causeCode: errorCode(cause), rollbackCode: errorCode(rollbackError),
              primaryError: cause,
            });
          } catch (failure) {
            primary = failure;
            attachSecondary(primary, 'primaryError', cause);
            attachSecondary(primary, 'rollbackError', rollbackError);
          }
        }
      }
      if (registered && definite) {
        try { cleanup(ticket); }
        catch (cleanupError) { attachSecondary(primary, 'cleanupError', cleanupError); }
      }
      throw primary;
    } finally {
      // This runs even when a thrown value is null, frozen, or non-extensible,
      // and even when attaching secondary cleanup evidence is impossible.
      if (!acquired) {
        live.delete(ticket.id);
        domainFrames.delete(ticket);
      }
    }
  }

  function complete(ticket, control) {
    const frame = domainFrames.get(ticket);
    if (!frame || frame.cancelAttempted) fail('STORE_BUSY', 'The domain writer is not available for commit.', { retryable: false });
    control.beforeQuery();
    const queue = readMutableQueue();
    if (queue.tickets[0]?.id !== ticket.id) {
      fail('STORE_BUSY', 'Writer admission changed before commit.', { retryable: false });
    }
    queue.tickets.shift();
    writeQueue(queue);
  }

  function forget(ticket) {
    if (ticket) {
      live.delete(ticket.id);
      domainFrames.delete(ticket);
    }
  }

  return { acquire, complete, cancelDomain, cleanup, forget };
}
