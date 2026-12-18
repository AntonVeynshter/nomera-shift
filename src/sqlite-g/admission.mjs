import { Worker, MessageChannel, receiveMessageOnPort } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { createTicketCustody, recoverTicketCustody } from './ticket-custody.mjs';
import { validateScope, withProtocolNamespace } from './protocol.mjs';
import { CELL, STATE, ERROR, LIFE, CONTROL_BYTES, SETTLE_WAIT_MS, routeName, wake } from './control.mjs';

const now = () => process.hrtime.bigint();
function failure(code, message, detail) {
  const error = new Error(message); error.code = code;
  if (detail !== undefined) error.detail = detail;
  return error;
}
function milliseconds(ns) { return Number(ns > 0n ? ns : 0n) / 1e6; }
function configured(input) {
  if (!input || typeof input !== 'object') throw failure('G_INVALID_CONFIG', 'G configuration is required');
  const config = {};
  for (const key of ['endpoint', 'scope', 'queueDirectory', 'markerPath']) {
    if (typeof input[key] !== 'string' || !input[key].length || input[key].includes('\0'))
      throw failure('G_INVALID_CONFIG', 'A nonempty exact ' + key + ' is required');
    config[key] = input[key];
  }
  try { validateScope(config.scope); }
  catch (error) { throw failure('G_INVALID_CONFIG', error.message); }
  if (input.launch !== undefined && typeof input.launch !== 'boolean') throw failure('G_INVALID_CONFIG', 'launch must be boolean');
  config.launch = input.launch !== false;
  return Object.freeze(withProtocolNamespace(config));
}
function budgetOf(context, deadlineNs) {
  if (!context || typeof context.remainingMs !== 'function') throw failure('G_INVALID_CONTEXT', 'The original remainingMs context is required');
  const value = context.remainingMs();
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 60000)
    throw failure('G_INVALID_CONTEXT', 'remainingMs must return a finite 0..60000 duration');
  return deadlineNs === undefined ? value : Math.min(value, milliseconds(deadlineNs - now()));
}

// Opt-in only. No filesystem, pipe, Worker or SQLite operation occurs at construction.
export function createAdmission(input) {
  const config = configured(input);
  const lifecycle = new Int32Array(new SharedArrayBuffer(4 * Int32Array.BYTES_PER_ELEMENT));
  let worker = null, port = null, active = null, closed = false, retired = false;
  let softRetiredRequest = null;
  let workerExitObserved = false, workerExitCode = null, workerError = null;
  let lastDiagnostic = null, lastTicketRecovery = null;

  function retire(request = null) {
    // A soft settlement wait never downgrades a prior Worker/channel failure.
    if (request && retired && softRetiredRequest === null) return;
    retired = true; softRetiredRequest = request;
  }
  function refresh() {
    if (port) {
      let item;
      while ((item = receiveMessageOnPort(port)) !== undefined) {
        const message = item.message;
        if (message?.type === 'diagnostic') lastDiagnostic = message;
      }
    }
    if (active && Atomics.load(active.view, CELL.SETTLED) === 1) {
      const completed = active;
      active = null;
      if (softRetiredRequest === completed) {
        softRetiredRequest = null;
        if (!closed && !workerExitObserved && !workerError) retired = false;
      }
    }
  }
  function inspect() {
    refresh();
    const view = active?.view;
    return {
      workerStarted: worker !== null, workerExitObserved, workerExitCode, workerError,
      closed, retired, pending: active !== null,
      localSettled: !view || Atomics.load(view, CELL.SETTLED) === 1,
      transportLost: Boolean(view && Atomics.load(view, CELL.LOST)),
      resourcesClosed: Atomics.load(lifecycle, 0) === LIFE.RESOURCES_CLOSED,
      lastDiagnostic, ticketRecovery: lastTicketRecovery
    };
  }
  function send(message) {
    try { port.postMessage(message); return true; }
    catch (error) { workerError = { code: error.code ?? null, message: error.message }; return false; }
  }
  function recoverAfterWorkerExit(request) {
    if (!request || !workerExitObserved || request.recoveryPromise) return;
    const value = cancelBeforeOwn(request);
    const authority = { workerExitObserved, workerExitCode, operationId: request.operationId,
      callerGranted: request.callerGranted, state: value, nativeTerminal: request.nativeTerminal };
    const preCaller = !request.callerGranted && [STATE.CANCELLED, STATE.FAILED].includes(value);
    const nativeTerminal = value === STATE.TERMINAL && request.nativeTerminal?.writerReleased === true;
    if (!preCaller && !nativeTerminal) {
      request.ticketRecovery = lastTicketRecovery = {
        operationId: request.operationId, status: 'awaiting-native-terminal', released: false,
        workerExitObserved: true,
      };
      return;
    }
    request.ticketRecovery = lastTicketRecovery = {
      operationId: request.operationId, status: 'recovering-own-ticket', released: false,
      workerExitObserved: true,
    };
    // The main loop can observe 'exit' only after it runs again. This Promise
    // is private terminal cleanup, not a synchronous progress/exit guarantee.
    request.recoveryPromise = Promise.resolve().then(() => recoverTicketCustody({
      capsule: request.ticketCustody, directory: config.queueDirectory,
      expected: { pid: process.pid, generation: request.generation,
        operation: request.operationId, owner: request.ticketOwner, deadlineNs: request.deadlineNs },
      authority,
    })).then(result => {
      request.ticketRecovery = lastTicketRecovery = result;
      // Removing D is not proof of launcher settlement or a remote G ACK.
      // Keep the failed handle retired and do not manufacture CELL.SETTLED.
      return result;
    }).catch(error => {
      request.ticketRecovery = lastTicketRecovery = {
        operationId: request.operationId, status: 'recovery-error', released: false,
        workerExitObserved: true, error: { code: error.code ?? null, message: error.message },
      };
      return request.ticketRecovery;
    });
  }

  function ensureWorker() {
    if (worker) return;
    const channel = new MessageChannel(); port = channel.port1;
    port.unref();
    try {
      worker = new Worker(new URL('./worker.mjs', import.meta.url), {
        workerData: { config, lifecycle: lifecycle.buffer, port: channel.port2 },
        transferList: [channel.port2]
      });
      worker.unref();
      worker.on('error', error => {
        workerError = { code: error.code ?? null, message: error.message };
        retire();
        if (active) { Atomics.store(active.view, CELL.LOST, 1); wake(active.view); }
      });
      worker.on('exit', code => {
        workerExitObserved = true; workerExitCode = code;
        if (!closed || active) retire();
        if (active) { Atomics.store(active.view, CELL.LOST, 1); wake(active.view); }
        recoverAfterWorkerExit(active);
      });
    } catch (error) {
      port.close(); channel.port2.close(); port = null; retire();
      throw failure('G_ADMISSION_FAILED', 'Notification Worker could not start', { message: error.message });
    }
  }
  function waitForSettlement(request) {
    const stop = now() + BigInt(SETTLE_WAIT_MS) * 1000000n;
    while (Atomics.load(request.view, CELL.SETTLED) !== 1 && now() < stop)
      Atomics.wait(request.view, CELL.SETTLED, 0, Math.min(20, milliseconds(stop - now())));
    refresh();
    return Atomics.load(request.view, CELL.SETTLED) === 1;
  }
  function cancelBeforeOwn(request) {
    for (;;) {
      const state = Atomics.load(request.view, CELL.STATE);
      if (state !== STATE.WAITING && state !== STATE.OFFERED) return state;
      if (Atomics.compareExchange(request.view, CELL.STATE, state, STATE.CANCELLED) === state) {
        wake(request.view); send({ type: 'cancel', operationId: request.operationId });
        return STATE.CANCELLED;
      }
    }
  }
  function snapshot(request, effect, writerReleased, extra = {}) {
    const view = request.view, ack = Atomics.load(view, CELL.ACK);
    return {
      operationId: request.operationId, route: routeName(Atomics.load(view, CELL.ROUTE)),
      effect, writerReleased, localSettled: Atomics.load(view, CELL.SETTLED) === 1,
      remoteAcknowledged: ack === 2 ? null : ack === 1,
      transportLost: Boolean(Atomics.load(view, CELL.LOST)), retired,
      transportError: Atomics.load(view, CELL.ERROR), ticketRecovery: request.ticketRecovery ?? null, ...extra
    };
  }
  function acquire(context) {
    refresh();
    if (closed) throw failure('G_CLOSED', 'G handle is closed');
    if (retired) throw failure('G_HANDLE_RETIRED', 'G handle has unresolved resources or a failed Worker', inspect());
    if (active) throw failure('G_ACQUISITION_ACTIVE', 'A G acquisition is already active');
    const sampledAt = now(), remaining = budgetOf(context);
    const deadlineNs = sampledAt + BigInt(Math.floor(remaining * 1e6));
    if (remaining <= 0 || now() >= deadlineNs) throw failure('G_DEADLINE', 'Admission budget is exhausted');
    ensureWorker();
    const request = { operationId: randomUUID(), generation: randomUUID(), ticketOwner: randomUUID(),
      ticketCustody: createTicketCustody(), callerGranted: false, nativeTerminal: null,
      view: new Int32Array(new SharedArrayBuffer(CONTROL_BYTES)), deadlineNs };
    active = request;
    if (!send({
      type: 'acquire', operationId: request.operationId, control: request.view.buffer,
      generation: request.generation, ticketOwner: request.ticketOwner, ticketCustody: request.ticketCustody,
      deadlineNs: String(deadlineNs),
      channelDeadlineNs: String(deadlineNs < sampledAt + 1000000000n ? deadlineNs : sampledAt + 1000000000n)
    })) {
      Atomics.store(request.view, CELL.STATE, STATE.FAILED);
      Atomics.store(request.view, CELL.ERROR, ERROR.WORKER);
      retire();
      throw failure('G_ADMISSION_FAILED', 'Admission request could not reach Worker', inspect());
    }
    try {
      for (;;) {
        const timeLeft = budgetOf(context, deadlineNs);
        if (timeLeft <= 0) {
          cancelBeforeOwn(request);
          throw failure('G_DEADLINE', 'Admission budget is exhausted');
        }
        const state = Atomics.load(request.view, CELL.STATE);
        if (state === STATE.OFFERED) {
          // This second check closes the offered-versus-budget race at the DB-owner boundary.
          if (budgetOf(context, deadlineNs) <= 0) continue;
          if (Atomics.compareExchange(request.view, CELL.STATE, STATE.OFFERED, STATE.OWNED) !== STATE.OFFERED) continue;
          wake(request.view);
          if (!send({ type: 'claim', operationId: request.operationId })) {
            Atomics.store(request.view, CELL.LOST, 1);
            // No caller/native work has started: retire this offered turn explicitly.
            request.nativeTerminal = { effect: 'not-committed', writerReleased: true,
              source: 'claim-notification-refused-before-return' };
            Atomics.compareExchange(request.view, CELL.STATE, STATE.OWNED, STATE.TERMINAL);
            wake(request.view);
            throw failure('G_ADMISSION_FAILED', 'The claim notification channel failed before native work');
          }
          break;
        }
        if (state === STATE.CANCELLED || state === STATE.FAILED) {
          const code = Atomics.load(request.view, CELL.ERROR) === ERROR.DEADLINE ? 'G_DEADLINE' : 'G_ADMISSION_FAILED';
          throw failure(code, 'G/D admission did not obtain a usable turn', snapshot(request, 'not-committed', true));
        }
        Atomics.wait(request.view, CELL.STATE, state, Math.min(20, timeLeft));
      }
    } catch (error) {
      cancelBeforeOwn(request);
      if (!waitForSettlement(request)) retire(request);
      throw error;
    }
    let releasedEffect = null;
    const token = Object.freeze({
      operationId: request.operationId,
      get route() { return routeName(Atomics.load(request.view, CELL.ROUTE)); },
      release(terminal) {
        // Cleanup is secondary to the actual domain result; never throw over a known COMMIT.
        try {
          if (releasedEffect !== null) return snapshot(request, releasedEffect, true);
          if (terminal?.writerReleased !== true)
            return snapshot(request, terminal?.effect ?? 'uncertain', false, { errorCode: 'WRITER_RELEASE_UNCONFIRMED' });
          if (!['committed', 'not-committed', 'uncertain'].includes(terminal.effect))
            return snapshot(request, 'uncertain', true, { errorCode: 'INVALID_EFFECT' });
          if (Atomics.compareExchange(request.view, CELL.STATE, STATE.OWNED, STATE.TERMINAL) !== STATE.OWNED)
            return snapshot(request, terminal.effect, true, { errorCode: 'OWNERSHIP_STATE_INVALID' });
          request.nativeTerminal = { effect: terminal.effect, writerReleased: true, source: 'caller-terminal' };
          releasedEffect = terminal.effect;
          wake(request.view);
          if (!send({ type: 'terminal', operationId: request.operationId, effect: terminal.effect, writerReleased: true }))
            Atomics.store(request.view, CELL.LOST, 1);
          recoverAfterWorkerExit(request);
          if (!waitForSettlement(request)) retire(request);
          return snapshot(request, releasedEffect, true);
        } catch (error) {
          retire();
          return snapshot(request, releasedEffect ?? 'uncertain', releasedEffect !== null, { errorCode: 'SETTLEMENT_UNCONFIRMED', message: error.message });
        }
      }
    });
    request.callerGranted = true;
    return token;
  }
  function close() {
    refresh();
    if (active && Atomics.load(active.view, CELL.STATE) === STATE.OWNED)
      return { ...inspect(), closed: false, errorCode: 'WRITER_NOT_RELEASED' };
    closed = true;
    if (!worker) return inspect();
    if (active) cancelBeforeOwn(active);
    send({ type: 'close' });
    const stop = now() + BigInt(SETTLE_WAIT_MS) * 1000000n;
    while (Atomics.load(lifecycle, 0) !== LIFE.RESOURCES_CLOSED && now() < stop) {
      const value = Atomics.load(lifecycle, 0);
      Atomics.wait(lifecycle, 0, value, Math.min(20, milliseconds(stop - now())));
    }
    if (Atomics.load(lifecycle, 0) !== LIFE.RESOURCES_CLOSED) retire();
    return inspect();
  }
  return Object.freeze({ acquire, close, inspect });
}
