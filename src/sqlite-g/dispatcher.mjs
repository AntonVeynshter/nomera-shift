// FIFO/socket/exclusive-bind idea retained; benchmark, DB and kill machinery omitted.
import net from 'node:net';
import { startGenerationMaintenance } from './generation-maintenance.mjs';
import { publishBoundSocket } from './launcher.mjs';
import { randomUUID } from 'node:crypto';
import { PROTOCOL, validateScope, encodeMessage, createMessageDecoder, withProtocolNamespace } from './protocol.mjs';

export async function startDispatcher({ endpoint, scope, idleMs = 30000, launchMarker = null }) {
  validateScope(scope);
  if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.includes('\0')) {
    throw new TypeError('G dispatcher requires an endpoint');
  }
  if (!Number.isSafeInteger(idleMs) || idleMs < 1 || idleMs > 2147483647) {
    throw new TypeError('G idleMs must be a positive timer interval');
  }
  if (launchMarker !== null && (typeof launchMarker !== 'object' || Array.isArray(launchMarker))) {
    throw new TypeError('G launchMarker must be an object or null');
  }
  ({ endpoint, scope } = withProtocolNamespace({ endpoint, scope }));
  const dispatcherId = randomUUID();
  const clients = new Set();
  const queue = [];
  let holder = null;
  let draining = false;
  let forced = false;
  let closeRequested = false;
  let closeStarted = false;
  let maintenance = null;
  let publication = null;
  let startupReady = false;
  let closeSequence = null;
  let idle = null;
  let lastActivity = performance.now();
  let runtimeError = null;
  let resolveClosed;
  let rejectClosed;
  const closed = new Promise((resolve, reject) => { resolveClosed = resolve; rejectClosed = reject; });
  // A caller may use close() instead of observing closed directly.
  void closed.catch(() => {});

  function send(client, op, extra = {}) {
    if (client.socket.destroyed) return false;
    client.socket.write(encodeMessage({
      protocol: PROTOCOL, scope, op, connectionId: client.connectionId, ...extra,
    }, { direction: 'server' }), error => { if (error) client.socket.destroy(); });
    return true;
  }

  function recordMaintenanceSettlement(summary) {
    if (summary && (summary.workSettled !== true || summary.resourcesSettled !== true)) {
      runtimeError ??= Object.assign(new Error('G generation maintenance did not settle its owned resources'), {
        code: 'G_MAINTENANCE_UNSETTLED',
      });
    }
  }

  function requestServerClose() {
    if (closeRequested) return;
    closeRequested = true;
    clearTimeout(idle);
    // stop() synchronously prohibits new maintenance work. Keep the exclusive
    // bind until its already issued I/O and owned resources have settled.
    let stopped;
    try { stopped = maintenance?.stop(); }
    catch (error) { runtimeError ??= error; return; }
    closeSequence = Promise.all([
      Promise.resolve(publication).catch(error => { runtimeError ??= error; }),
      Promise.resolve(stopped),
    ]).then(([, summary]) => {
      recordMaintenanceSettlement(summary);
      if (summary && summary.workSettled !== true) return;
      closeStarted = true;
      server.close();
    }).catch(error => {
      // An unexpected stop rejection must not manufacture a closed service or
      // release the bind while a possible mutation is still outstanding.
      runtimeError ??= error;
    });
  }

  function endInactiveClients() {
    if (!draining) return;
    for (const client of clients) {
      if (!client.active && !client.socket.destroyed) {
        client.socket.end();
        client.socket.destroySoon();
      }
    }
  }

  function armIdle() {
    clearTimeout(idle);
    if (draining) {
      endInactiveClients();
      return;
    }
    if (!startupReady) return;
    if (!holder && queue.length === 0) {
      idle = setTimeout(() => { void close().catch(() => {}); }, Math.max(1, idleMs - (performance.now() - lastActivity)));
    }
  }

  function grant() {
    if (holder || forced) return;
    while (queue.length) {
      const item = queue.shift();
      if (item.client.socket.destroyed || item.client.active !== item) continue;
      holder = item;
      item.phase = 'offered';
      clearTimeout(idle);
      send(item.client, 'offer', { operationId: item.operationId });
      return;
    }
    armIdle();
  }

  function remove(item) {
    clearTimeout(item.expiry);
    if (holder === item) holder = null;
    const index = queue.indexOf(item);
    if (index >= 0) queue.splice(index, 1);
    if (item.client.active === item) item.client.active = null;
  }

  function settle(client, item, action) {
    remove(item);
    lastActivity = performance.now();
    send(client, 'settled', { operationId: item.operationId, action });
    endInactiveClients();
    grant();
  }

  function onMessage(client, message) {
    if (client.connectionId === null) {
      if (message.op !== 'hello' || message.scope !== scope) {
        client.socket.destroy();
        return;
      }
      client.connectionId = message.connectionId;
      send(client, 'welcome', { dispatcherId });
      return;
    }
    // Delayed identities must not disconnect a newer holder on this same socket.
    if (message.scope !== scope || message.connectionId !== client.connectionId || message.op === 'hello') return;
    if (message.op === 'join') {
      if (draining) {
        if (!client.active) client.socket.end();
        return;
      }
      if (client.active) return; // one pending operation per connection
      const item = { client, operationId: message.operationId, phase: 'queued' };
      client.active = item;
      // This bounds advisory transport custody, not the SQLite writer. Never
      // emit done/settled or attest native release when the original budget ends.
      item.expiry = setTimeout(() => {
        if (client.active === item) client.socket.destroy();
      }, message.remainingMs);
      queue.push(item);
      lastActivity = performance.now();
      clearTimeout(idle);
      grant();
      return;
    }
    const item = client.active;
    if (!item || item.operationId !== message.operationId) return;
    if (message.op === 'ping') {
      send(client, 'pong', { operationId: item.operationId, probeId: message.probeId });
      return;
    }
    if (message.op === 'claim') {
      if (holder === item && item.phase === 'offered') {
        item.phase = 'claimed';
        send(client, 'claim', { operationId: item.operationId });
      }
      return;
    }
    if (message.op === 'cancel') {
      // Once claimed, only explicit DB-terminal done or real transport loss retires it.
      if (item.phase === 'queued' || item.phase === 'offered') settle(client, item, 'cancel');
      return;
    }
    if (message.op === 'done' && holder === item && item.phase === 'claimed') settle(client, item, 'done');
  }

  const server = net.createServer(socket => {
    // The maintenance drain briefly retains the listener after close starts.
    // New clients must not keep the eventual server.close() pending.
    if (draining) { socket.destroy(); return; }
    const client = { socket, connectionId: null, active: null };
    clients.add(client);
    const parser = createMessageDecoder(message => onMessage(client, message), { direction: 'client' });
    socket.on('error', () => {});
    socket.on('data', chunk => {
      try { parser.push(chunk); } catch { socket.destroy(); }
    });
    socket.on('end', () => {
      try { parser.finish(); } catch { socket.destroy(); }
    });
    socket.on('close', () => {
      clients.delete(client);
      if (client.active) remove(client.active);
      // This is advisory transport loss, never evidence of a SQLite terminal result.
      lastActivity = performance.now();
      grant();
      endInactiveClients();
    });
    // Do not announce welcome before the immutable bound evidence is complete.
    if (!startupReady) socket.pause();
  });
  server.once('close', () => {
    clearTimeout(idle);
    if ((publication || maintenance) && !closeStarted) {
      draining = true;
      runtimeError ??= Object.assign(new Error('G dispatcher lost its bind before the maintenance drain'), {
        code: 'G_BIND_LOST_DURING_MAINTENANCE',
      });
    }
    let stopped;
    try { stopped = maintenance?.stop(); }
    catch (error) { runtimeError ??= error; return; }
    void Promise.all([
      Promise.resolve(publication).catch(error => { runtimeError ??= error; }),
      Promise.resolve(stopped),
    ]).then(([, summary]) => {
      recordMaintenanceSettlement(summary);
      if (summary && summary.workSettled !== true) return;
      if (runtimeError) rejectClosed(runtimeError); else resolveClosed();
    }).catch(error => { runtimeError ??= error; });
  });

  async function close({ force = false } = {}) {
    draining = true;
    if (force) {
      forced = true;
      queue.length = 0;
      holder = null;
      for (const client of clients) {
        if (client.active) remove(client.active);
        client.socket.destroy();
      }
    }
    requestServerClose();
    endInactiveClients();
    grant();
    return closed;
  }

  try {
    await new Promise((resolve, reject) => {
      const fail = error => reject(error);
      server.once('error', fail);
      server.listen({ path: endpoint, exclusive: true }, () => {
        server.off('error', fail);
        resolve();
      });
    });
  } catch (error) {
    clearTimeout(idle);
    for (const client of clients) client.socket.destroy();
    resolveClosed();
    throw error;
  }
  server.on('error', error => {
    runtimeError = error;
    void close({ force: true }).catch(() => {});
  });
  if (launchMarker) {
    try {
      publication = publishBoundSocket({
        ...launchMarker, endpoint, scope,
        isBound: () => server.listening && !closeRequested && !closeStarted,
      });
      await publication;
      if (closeRequested || !server.listening) throw runtimeError ?? new Error('G bind closed during publication');
      maintenance = startGenerationMaintenance({
        markerPath: launchMarker.markerPath,
        claimPath: launchMarker.claimPath,
        token: launchMarker.token,
        endpoint,
        scope,
        isBound: () => server.listening && !closeStarted,
      });
    } catch (error) {
      // Publication has settled here; close retains bind through any issued I/O.
      // The maintenance factory validates before scheduling any I/O.
      runtimeError ??= error;
      await close({ force: true }).catch(() => {});
      throw error;
    }
  }
  startupReady = true;
  for (const client of clients) client.socket.resume();
  armIdle();
  return Object.freeze({
    dispatcherId,
    generationMaintenance: () => maintenance?.status() ?? null,
    address: () => server.address() ?? endpoint,
    close,
    closed,
  });
}
