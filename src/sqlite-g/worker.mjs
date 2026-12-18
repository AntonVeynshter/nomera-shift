import net from 'node:net';
import { randomUUID } from 'node:crypto';
import { workerData, parentPort } from 'node:worker_threads';
import { PROTOCOL, createMessageDecoder, encodeMessage } from './protocol.mjs';
import { acquireTicket, hasPendingTickets } from './tickets.mjs';
import { tryLaunchDispatcher } from './launcher.mjs';
import { CELL, STATE, ROUTE, ERROR, LIFE, wake } from './control.mjs';

const { config, port } = workerData;
const lifecycle = new Int32Array(workerData.lifecycle);
const now = () => process.hrtime.bigint();
const left = deadline => Math.max(0, Number(deadline - now()) / 1e6);
let active = null, closing = false;
let channelFailed = false;
parentPort?.unref();

function report(request, phase, details = {}) {
  try { port.postMessage({ type: 'diagnostic', operationId: request?.operationId ?? null, phase, ...details }); } catch {}
}
function state(request) { return Atomics.load(request.view, CELL.STATE); }
function beforeOwn(request) { return [STATE.WAITING, STATE.OFFERED].includes(state(request)); }
function same(request) { return active === request; }
function write(request, op, extra = {}) {
  if (!request.socket || request.socket.destroyed || !request.welcomed) return false;
  try {
    request.socket.write(encodeMessage({
      protocol: PROTOCOL, scope: config.scope, op, connectionId: request.connectionId,
      operationId: request.operationId, ...extra
    }, { direction: 'client' }));
    return true;
  } catch (error) { report(request, 'write-error', { message: error.message }); return false; }
}
function stopChannelCheck(request) {
  clearTimeout(request.probeTimer); clearTimeout(request.probeTimeout);
  request.probeId = null;
}
function probeChannel(request) {
  if (!same(request) || request.settling || !request.welcomed || request.socket?.destroyed) return;
  const socket = request.socket, probeId = randomUUID();
  request.probeId = probeId;
  request.probeTimeout = setTimeout(() => {
    if (request.socket !== socket || request.probeId !== probeId || request.settling) return;
    report(request, 'channel-unresponsive');
    socket.destroy(); // Existing lost() distinguishes pre-grant fallback from owned native work.
  }, 1000);
  if (!write(request, 'ping', { probeId })) socket.destroy();
}
function joinChannel(request) {
  const remainingMs = Math.ceil(left(request.deadlineNs));
  if (!same(request) || request.settling || !beforeOwn(request) || remainingMs <= 0) return false;
  if (!write(request, 'join', { remainingMs })) return false;
  probeChannel(request);
  return true;
}
function claimCurrent(request) {
  if (!same(request) || ![STATE.OWNED, STATE.TERMINAL].includes(state(request)) || request.claimSent) return;
  if ([ROUTE.G, ROUTE.GD].includes(Atomics.load(request.view, CELL.ROUTE))) {
    if (write(request, 'claim')) request.claimSent = true;
    else Atomics.store(request.view, CELL.LOST, 1);
  }
}
// Observe the same request-local control block independently of Port delivery.
// This Promise neither blocks the Worker nor attests to a native database outcome.
async function observeState(request) {
  try {
    while (same(request) && !request.settling) {
      const value = state(request);
      if (value === STATE.TERMINAL) { void settle(request, 'done'); return; }
      if (value === STATE.CANCELLED || value === STATE.FAILED) { void settle(request, 'cancel'); return; }
      if (value === STATE.OWNED) claimCurrent(request);
      const waiting = Atomics.waitAsync(request.view, CELL.STATE, value);
      if (waiting.async) await waiting.value;
    }
  } catch (error) {
    report(request, 'state-observer-error', { message: error.message });
    if (markCancelled(request, ERROR.WORKER)) void settle(request, 'cancel');
    else if (state(request) === STATE.OWNED) Atomics.store(request.view, CELL.LOST, 1);
  }
}
function markCancelled(request, code = ERROR.NONE) {
  for (;;) {
    const value = state(request);
    if (value !== STATE.WAITING && value !== STATE.OFFERED) return false;
    if (Atomics.compareExchange(request.view, CELL.STATE, value, STATE.CANCELLED) === value) {
      if (code) Atomics.store(request.view, CELL.ERROR, code);
      wake(request.view); return true;
    }
  }
}
function releaseState(request, route) {
  if (!same(request) || request.settling || now() >= request.deadlineNs) {
    if (now() >= request.deadlineNs) markCancelled(request, ERROR.DEADLINE);
    void settle(request, 'cancel'); return;
  }
  Atomics.store(request.view, CELL.ROUTE, route);
  if (Atomics.compareExchange(request.view, CELL.STATE, STATE.WAITING, STATE.OFFERED) !== STATE.WAITING) {
    if (state(request) !== STATE.OWNED && state(request) !== STATE.OFFERED) void settle(request, 'cancel');
    return;
  }
  wake(request.view);
}
function pause(ms) { return new Promise(resolve => setTimeout(resolve, Math.max(0, ms))); }
function finishClose() {
  if (!closing || active) return;
  Atomics.store(lifecycle, 0, LIFE.RESOURCES_CLOSED); Atomics.notify(lifecycle, 0);
  port.close(); parentPort?.close();
}
async function disconnect(request) {
  stopChannelCheck(request);
  const socket = request.socket;
  if (!socket) return;
  request.ackCancel?.();
  socket.destroy();
  await request.socketClosed;
  if (request.socket === socket) { request.socket = null; request.welcomed = false; }
}
function exactAck(request, action) {
  return new Promise(resolve => {
    let finished = false;
    const finish = value => {
      if (finished) return;
      finished = true; clearTimeout(timer); request.ackResolve = null; request.ackCancel = null; resolve(value);
    };
    const timer = setTimeout(() => finish(false), 100);
    request.ackCancel = () => finish(false);
    request.ackResolve = frame => { if (frame.action === action) finish(true); };
  });
}
async function settleTicket(request, release, initial) {
  let outcome = initial ?? await release(), nextReportNs = 0n;
  for (;;) {
    const terminal = outcome?.released === true || outcome?.retryable !== true;
    const sampled = now();
    if (terminal || sampled >= nextReportNs) {
      report(request, 'ticket-settlement', { outcome });
      nextReportNs = sampled + 5_000_000_000n;
    }
    if (terminal) return outcome;
    // Only a completed transient rejection restores the same ticket's custody.
    // Keep cleanup pending; never retry an unlink in flight or reacquire a turn.
    await pause(100);
    outcome = await release();
  }
}
function settle(request, action) {
  if (request.settlement) return request.settlement;
  if (state(request) === STATE.OWNED) return Promise.resolve(false);
  if (action === 'done') claimCurrent(request);
  request.settling = true;
  stopChannelCheck(request);
  wake(request.view); // Let the per-request observer finish without waiting on settlement.
  clearTimeout(request.deadlineTimer);
  request.dAbort?.abort();
  request.settlement = (async () => {
    let ticketsClean = true;
    if (request.dPromise) {
      try { await request.dPromise; }
      catch (error) {
        // The D provider reports uncertain own-ticket removal explicitly.
        if (error.cleanup?.released === false || error.cleanup?.localSettled === false) {
          ticketsClean = false;
          if (error.cleanup?.retryable === true && typeof error.cleanupRetry === 'function')
            ticketsClean = (await settleTicket(request, error.cleanupRetry, error.cleanup))?.released === true;
        }
      }
    }
    if (request.dTicket) {
      const outcome = await settleTicket(request, request.dTicket.release);
      ticketsClean = outcome?.released === true;
    }
    if (request.welcomed && request.socket && !request.socket.destroyed) {
      const wireAction = action === 'done' && request.claimSent ? 'done' : 'cancel';
      const ack = exactAck(request, wireAction);
      if (!write(request, wireAction)) request.ackCancel?.();
      if (await ack) Atomics.store(request.view, CELL.ACK, 1);
    }
    await disconnect(request);
    if (request.observer) await request.observer;
    // A launch attempt is not a grant, but its local resources still belong to this handle.
    if (request.launchPromise) await request.launchPromise;
    if (request.launchResult?.localSettled === false) {
      Atomics.store(request.view, CELL.ERROR, ERROR.CLEANUP);
      report(request, 'unsettled-launcher', { result: request.launchResult }); wake(request.view); return false;
    }
    if (!ticketsClean) {
      Atomics.store(request.view, CELL.ERROR, ERROR.CLEANUP);
      report(request, 'unsettled-ticket'); wake(request.view); return false;
    }
    Atomics.store(request.view, CELL.SETTLED, 1); wake(request.view);
    if (same(request)) { active = null; parentPort?.unref(); }
    report(request, 'locally-settled', { remoteAcknowledged: Atomics.load(request.view, CELL.ACK) === 1 });
    finishClose(); return true;
  })().catch(error => {
    Atomics.store(request.view, CELL.ERROR, ERROR.CLEANUP);
    report(request, 'settlement-error', { code: error.code ?? null, message: error.message });
    wake(request.view); return false;
  });
  return request.settlement;
}
async function fail(request, error, code) {
  if (!same(request) || request.settling) return;
  if (markCancelled(request, code)) {
    report(request, 'admission-refused', { code: error.code ?? null, message: error.message });
    await settle(request, 'cancel');
  } else if (state(request) === STATE.OWNED) {
    Atomics.store(request.view, CELL.LOST, 1); report(request, 'owned-transport-error', { message: error.message });
  }
}
function ticket(request) {
  if (!request.dPromise) {
    if (!same(request) || request.settling || !beforeOwn(request) || now() >= request.deadlineNs) {
      const error = new Error('Ticket enrollment is no longer admitted'); error.code = 'G_TICKET_ABORTED'; throw error;
    }
    request.dAbort = new AbortController();
    request.dPromise = acquireTicket({
      directory: config.queueDirectory, generation: request.generation,
      operation: request.operationId, deadlineNs: request.deadlineNs,
      owner: request.ticketOwner, custody: request.ticketCustody,
      signal: request.dAbort.signal
    }).then(handle => { request.dTicket = handle; return handle; });
  }
  return request.dPromise;
}
async function fallback(request) {
  if (request.fallbackStarted || !same(request) || request.settling) return;
  for (;;) {
    const value = state(request);
    if (value === STATE.OWNED || value === STATE.TERMINAL) return;
    if (value === STATE.OFFERED) {
      if (Atomics.compareExchange(request.view, CELL.STATE, STATE.OFFERED, STATE.WAITING) !== STATE.OFFERED) continue;
    } else if (value !== STATE.WAITING) { await settle(request, 'cancel'); return; }
    break;
  }
  request.fallbackStarted = true;
  channelFailed = true;
  report(request, 'fallback-started');
  // Revoke and close the old local channel before enrolling in D. No dead-server ACK is required.
  await disconnect(request);
  if (!beforeOwn(request) || request.settling) { await settle(request, 'cancel'); return; }
  try {
    await ticket(request);
    Atomics.store(request.view, CELL.ACK, 2); // D has no dispatcher acknowledgement.
    releaseState(request, ROUTE.D);
  } catch (error) { await fail(request, error, now() >= request.deadlineNs ? ERROR.DEADLINE : ERROR.TICKETS); }
}
async function offered(request) {
  if (!same(request) || request.settling || request.gOffered || request.fallbackStarted) return;
  request.gOffered = true;
  try {
    const needsTickets = await hasPendingTickets({ directory: config.queueDirectory });
    if (!same(request) || request.settling || !beforeOwn(request)) return;
    if (needsTickets) await ticket(request);
    if (!request.welcomed || !request.socket || request.socket.destroyed) {
      await fallback(request); return;
    }
    releaseState(request, needsTickets ? ROUTE.GD : ROUTE.G);
  } catch (error) { await fail(request, error, now() >= request.deadlineNs ? ERROR.DEADLINE : ERROR.TICKETS); }
}
function lost(request) {
  if (!same(request) || request.settling || !request.welcomed) return;
  request.welcomed = false;
  stopChannelCheck(request);
  Atomics.store(request.view, CELL.LOST, 1); wake(request.view);
  // Transport failure after MAIN_OWNS does not prove database release and cannot reacquire.
  if (state(request) === STATE.OWNED || state(request) === STATE.TERMINAL) {
    report(request, 'owned-channel-lost'); return;
  }
  void fallback(request);
}
function attempt(request) {
  return new Promise(resolve => {
    if (!same(request) || request.settling || !beforeOwn(request) || left(request.channelDeadlineNs) <= 0) { resolve(false); return; }
    request.connectError = null;
    const socket = net.createConnection(config.endpoint);
    const connectionId = randomUUID();
    request.socket = socket; request.connectionId = connectionId; request.welcomed = false;
    request.socketClosed = new Promise(done => socket.once('close', done));
    let decided = false;
    const decide = value => { if (!decided) { decided = true; clearTimeout(timer); resolve(value); } };
    const timer = setTimeout(() => { socket.destroy(); decide(false); }, Math.min(100, left(request.channelDeadlineNs)));
    const decoder = createMessageDecoder(frame => {
      if (frame.scope !== config.scope || frame.connectionId !== connectionId) return;
      if (frame.op === 'welcome') {
        if (decided || now() >= request.channelDeadlineNs || !same(request) || !beforeOwn(request)) {
          socket.destroy(); decide(false); return;
        }
        request.welcomed = true; request.dispatcherId = frame.dispatcherId; decide(true); return;
      }
      if (!request.welcomed || frame.operationId !== request.operationId) return;
      if (frame.op === 'offer') void offered(request);
      else if (frame.op === 'settled') request.ackResolve?.(frame);
      else if (frame.op === 'claim') report(request, 'claim-acknowledged');
      else if (frame.op === 'pong' && frame.probeId === request.probeId) {
        clearTimeout(request.probeTimeout);
        request.probeId = null;
        request.probeTimer = setTimeout(() => probeChannel(request), 500);
      }
    }, { direction: 'server' });
    socket.once('connect', () => {
      try { socket.write(encodeMessage({ protocol: PROTOCOL, scope: config.scope, op: 'hello', connectionId }, { direction: 'client' })); }
      catch { socket.destroy(); decide(false); }
    });
    socket.on('data', chunk => {
      try { decoder.push(chunk); }
      catch (error) {
        Atomics.store(request.view, CELL.ERROR, ERROR.PROTOCOL);
        report(request, 'protocol-refusal', { message: error.message }); socket.destroy(); decide(false);
      }
    });
    socket.on('error', error => {
      if (!decided) request.connectError = error.code ?? null;
      report(request, 'channel-error', { code: error.code ?? null }); decide(false);
    });
    socket.once('close', () => { decide(false); if (request.socket === socket) { request.ackCancel?.(); lost(request); } });
  });
}
async function run(request) {
  try {
    const initiallyConnected = await attempt(request);
    let explicitRefusal = ['ENOENT', 'ECONNREFUSED'].includes(request.connectError);
    if (request.fallbackStarted || request.settling) return;
    if (initiallyConnected && request.socket && !request.socket.destroyed && request.welcomed && joinChannel(request)) return;
    await disconnect(request);
    // Keep the fresh recovery probe above without repeating a failed startup allowance.
    if (channelFailed || (explicitRefusal && !config.launch)) { await fallback(request); return; }
    if (config.launch && beforeOwn(request) && !request.settling && now() < request.channelDeadlineNs) {
      request.launchPromise = tryLaunchDispatcher({
        endpoint: config.endpoint, scope: config.scope, markerPath: config.markerPath,
        deadlineNs: request.channelDeadlineNs
      }).then(result => { request.launchResult = result; report(request, 'launcher', { result }); })
        .catch(error => { request.launchResult = { localSettled: false, message: error.message }; report(request, 'launcher-error', request.launchResult); });
    }
    while (same(request) && beforeOwn(request) && !request.settling && now() < request.channelDeadlineNs) {
      // A definite absent endpoint needs no more startup wait after a settled
      // refusal. Pending/uncertain cleanup and actual launches still get the channel allowance.
      const launch = request.launchResult;
      if (explicitRefusal && launch?.localSettled === true && launch.launched === false
          && ['uncertain', 'expired'].includes(launch.status)) break;
      const connected = await attempt(request);
      explicitRefusal &&= ['ENOENT', 'ECONNREFUSED'].includes(request.connectError);
      if (request.fallbackStarted || request.settling) return;
      if (connected && request.socket && !request.socket.destroyed && request.welcomed && joinChannel(request)) return;
      await disconnect(request);
      if (now() < request.channelDeadlineNs) await pause(Math.min(20, left(request.channelDeadlineNs)));
    }
    if (same(request) && beforeOwn(request) && !request.settling) await fallback(request);
    else await settle(request, 'cancel');
  } catch (error) { await fail(request, error, ERROR.TRANSPORT); }
}
function start(message) {
  if (closing || active || !(message.control instanceof SharedArrayBuffer)
      || !(message.ticketCustody instanceof SharedArrayBuffer)) return;
  const request = {
    operationId: message.operationId, generation: message.generation,
    ticketOwner: message.ticketOwner, ticketCustody: message.ticketCustody,
    view: new Int32Array(message.control),
    deadlineNs: BigInt(message.deadlineNs), channelDeadlineNs: BigInt(message.channelDeadlineNs),
    socket: null, socketClosed: Promise.resolve(), welcomed: false, claimSent: false,
    gOffered: false, fallbackStarted: false, settling: false, settlement: null
  };
  active = request;
  // A Promise alone is not a Worker-liveness witness if the custom Port closes.
  parentPort?.ref();
  request.deadlineTimer = setTimeout(() => {
    Atomics.store(request.view, CELL.EXPIRED, 1);
    if (markCancelled(request, ERROR.DEADLINE)) void settle(request, 'cancel');
    // Once owned, only the DB owner can attest terminal writer release.
  }, left(request.deadlineNs));
  request.observer = Promise.resolve().then(() => observeState(request));
  if (!beforeOwn(request)) { void settle(request, 'cancel'); return; }
  void run(request);
}
port.on('message', message => {
  if (message?.type === 'acquire') { start(message); return; }
  if (message?.type === 'close') {
    closing = true; Atomics.store(lifecycle, 0, LIFE.CLOSING); Atomics.notify(lifecycle, 0);
    if (active && state(active) !== STATE.OWNED) {
      markCancelled(active); void settle(active, state(active) === STATE.TERMINAL ? 'done' : 'cancel');
    }
    finishClose(); return;
  }
  const request = active;
  if (!request || message?.operationId !== request.operationId) return;
  if (message.type === 'claim' && [STATE.OWNED, STATE.TERMINAL].includes(state(request))) {
    claimCurrent(request);
  } else if (message.type === 'cancel') {
    markCancelled(request);
    if (state(request) !== STATE.OWNED) void settle(request, 'cancel');
  } else if (message.type === 'terminal' && message.writerReleased === true && state(request) === STATE.TERMINAL) {
    void settle(request, 'done');
  }
});
Atomics.store(lifecycle, 0, LIFE.READY); Atomics.notify(lifecycle, 0);
