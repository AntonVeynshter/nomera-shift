import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Worker, MessageChannel } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { startDispatcher } from '../src/sqlite-g/dispatcher.mjs';
import { PROTOCOL, validateMessage, encodeMessage, createMessageDecoder, withProtocolNamespace } from '../src/sqlite-g/protocol.mjs';
import { createTicketCustody } from '../src/sqlite-g/ticket-custody.mjs';
import { CELL, STATE, ROUTE, CONTROL_BYTES } from '../src/sqlite-g/control.mjs';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const now = () => process.hrtime.bigint();
async function until(check, label, ms = 2500) {
  const end = now() + BigInt(ms) * 1000000n;
  while (now() < end) { if (await check()) return; await pause(5); }
  throw new Error(label + ' was not observed');
}
function within(promise, ms, label) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(label + ' did not finish')), ms);
  })]).finally(() => clearTimeout(timer));
}
function busy(db) {
  let error;
  try { db.exec('BEGIN IMMEDIATE'); } catch (value) { error = value; }
  if (!error) { db.exec('ROLLBACK'); assert.fail('SQLite writer was released without native terminal'); }
  assert.equal(error.code, 'ERR_SQLITE_ERROR');
  assert.ok([5, 6].includes(Number(error.errcode) & 255));
}
async function fixture(t) {
  const parent = process.env.NOMERA_G_CHANNEL_TMP || os.tmpdir();
  await fsp.mkdir(parent, { recursive: true });
  const root = await fsp.mkdtemp(path.join(parent, 'g-channel-'));
  const id = randomUUID();
  const config = withProtocolNamespace({
    endpoint: process.platform === 'win32' ? '\\\\.\\pipe\\g-channel-' + id : '/tmp/g-channel-' + id + '.sock',
    scope: 'g-channel:' + id, queueDirectory: path.join(root, 'queue'),
    markerPath: path.join(root, 'launch.json'), launch: false,
  });
  await fsp.mkdir(config.queueDirectory);
  const sockets = [], services = [], workers = [], dbs = [];
  const f = { root, config, sockets, services, workers, dbs };
  f.database = () => {
    const db = new DatabaseSync(path.join(root, 'writer.sqlite'), { timeout: 0, allowExtension: false });
    dbs.push(db); return db;
  };
  f.dispatcher = async () => {
    const service = await startDispatcher(config); services.push(service); return service;
  };
  f.peer = async () => {
    const socket = net.createConnection(config.endpoint), connectionId = randomUUID();
    const record = { socket, connectionId, messages: [], closed: false, error: null };
    sockets.push(record);
    record.close = new Promise(resolve => socket.once('close', () => { record.closed = true; resolve(); }));
    socket.on('error', error => { record.error = error; });
    const parser = createMessageDecoder(message => record.messages.push(message), { direction: 'server' });
    socket.on('data', chunk => { try { parser.push(chunk); } catch (error) { record.error = error; socket.destroy(); } });
    record.send = (op, operationId, extra = {}) => socket.write(encodeMessage({
      protocol: PROTOCOL, scope: config.scope, op, connectionId,
      ...(operationId ? { operationId } : {}),
      ...(op === 'join' ? { remainingMs: 5000 } : {}), ...extra,
    }, { direction: 'client' }));
    record.next = async (op, operationId) => {
      await until(() => record.messages.some(frame => frame.op === op &&
        (!operationId || frame.operationId === operationId)) || record.closed, op);
      const message = record.messages.find(frame => frame.op === op &&
        (!operationId || frame.operationId === operationId));
      assert.ok(message, 'peer ended before ' + op);
      return message;
    };
    await within(new Promise((resolve, reject) => {
      socket.once('connect', resolve); socket.once('error', reject);
    }), 2000, 'peer connect');
    record.send('hello'); await record.next('welcome');
    return record;
  };
  f.hung = async offer => {
    const observed = { joins: 0, pings: 0, wrongPongs: 0 };
    const server = net.createServer(socket => {
      const record = { socket, closed: false };
      sockets.push(record);
      record.close = new Promise(resolve => socket.once('close', () => { record.closed = true; resolve(); }));
      socket.on('error', () => {});
      let pending = '';
      socket.on('data', chunk => {
        pending += chunk;
        for (;;) {
          const newline = pending.indexOf('\n'); if (newline < 0) break;
          const frame = JSON.parse(pending.slice(0, newline)); pending = pending.slice(newline + 1);
          const send = (op, extra = {}) => socket.write(JSON.stringify({
            protocol: PROTOCOL, scope: config.scope, op, connectionId: frame.connectionId, ...extra,
          }) + '\n');
          if (frame.op === 'hello') send('welcome', { dispatcherId: randomUUID() });
          else if (frame.op === 'join') {
            observed.joins++;
            if (offer) send('offer', { operationId: frame.operationId });
          } else if (frame.op === 'claim') send('claim', { operationId: frame.operationId });
          else if (frame.op === 'ping') {
            observed.pings++; observed.wrongPongs++;
            // An unrelated late reply must not keep this exact probe alive.
            send('pong', { operationId: frame.operationId, probeId: randomUUID() });
          }
        }
      });
    });
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(config.endpoint, resolve); });
    services.push({ close: () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())) });
    return observed;
  };
  f.worker = (milliseconds = 5000) => {
    const channel = new MessageChannel(), view = new Int32Array(new SharedArrayBuffer(CONTROL_BYTES));
    const operationId = randomUUID(), capsule = createTicketCustody(), began = now();
    const deadlineNs = began + BigInt(milliseconds) * 1000000n;
    const worker = new Worker(new URL('../src/sqlite-g/worker.mjs', import.meta.url), {
      workerData: { config, lifecycle: new SharedArrayBuffer(16), port: channel.port2 },
      transferList: [channel.port2],
    });
    const record = { worker, port: channel.port1, view, operationId, capsule, deadlineNs,
      diagnostics: [], exitCode: null, exited: false, error: null };
    workers.push(record);
    record.exit = new Promise(resolve => worker.once('exit', code => {
      record.exitCode = code; record.exited = true; resolve(code);
    }));
    worker.on('error', error => { record.error = error; });
    channel.port1.on('message', message => record.diagnostics.push(message));
    channel.port1.postMessage({ type: 'acquire', operationId, generation: randomUUID(), ticketOwner: randomUUID(),
      ticketCustody: capsule, control: view.buffer, deadlineNs: String(deadlineNs),
      channelDeadlineNs: String(began + 1000000000n) });
    return record;
  };
  f.own = async record => {
    await until(() => Atomics.load(record.view, CELL.STATE) === STATE.OFFERED, 'offer', 2500);
    assert.ok(now() < record.deadlineNs);
    assert.equal(Atomics.compareExchange(record.view, CELL.STATE, STATE.OFFERED, STATE.OWNED), STATE.OFFERED);
    Atomics.notify(record.view, CELL.STATE);
    record.port.postMessage({ type: 'claim', operationId: record.operationId });
  };
  f.terminal = async (record, effect = 'not-committed') => {
    assert.equal(Atomics.compareExchange(record.view, CELL.STATE, STATE.OWNED, STATE.TERMINAL), STATE.OWNED);
    Atomics.notify(record.view, CELL.STATE);
    record.port.postMessage({ type: 'terminal', operationId: record.operationId, writerReleased: true, effect });
    await until(() => Atomics.load(record.view, CELL.SETTLED) === 1, 'true terminal cleanup');
  };
  t.after(async () => {
    const failures = [];
    // Every native database here belongs only to this fixture.
    for (const db of [...dbs].reverse()) {
      try { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); } catch (error) { failures.push(error); }
    }
    for (const record of sockets) record.socket.destroy();
    for (const record of workers) {
      const state = Atomics.load(record.view, CELL.STATE);
      if (state === STATE.OWNED && failures.length === 0) {
        Atomics.compareExchange(record.view, CELL.STATE, state, STATE.TERMINAL);
        record.port.postMessage({ type: 'terminal', operationId: record.operationId,
          writerReleased: true, effect: 'not-committed' });
      } else if ([STATE.WAITING, STATE.OFFERED].includes(state)) {
        Atomics.compareExchange(record.view, CELL.STATE, state, STATE.CANCELLED);
        record.port.postMessage({ type: 'cancel', operationId: record.operationId });
      }
      Atomics.notify(record.view, CELL.STATE);
      record.port.postMessage({ type: 'close' });
      try { assert.equal(await within(record.exit, 3000, 'owned Worker close'), 0); }
      catch (error) {
        failures.push(error);
        if (!record.exited) await record.worker.terminate();
      }
      record.port.close();
      if (record.error) failures.push(record.error);
    }
    for (const record of sockets) {
      try { await within(record.close, 2000, 'owned socket close'); } catch (error) { failures.push(error); }
    }
    for (const service of services) {
      try { await within(service.close({ force: true }), 2000, 'owned server close'); } catch (error) { failures.push(error); }
    }
    if (failures.length) {
      t.diagnostic('Retained owned fixture: ' + root);
      throw new AggregateError(failures, 'Owned resources did not close');
    }
    assert.deepEqual(await fsp.readdir(config.queueDirectory), []);
    await fsp.rm(root, { recursive: true });
    t.diagnostic('Closed all own Workers/sockets/databases and removed ' + root);
  });
  return f;
}
const options = { concurrency: false, timeout: 15000 };

test('hung joined channel falls back within original budget despite unrelated pong', options, async t => {
  const f = await fixture(t), server = await f.hung(false), request = f.worker();
  await until(() => server.joins === 1, 'original joined connection');
  await f.own(request);
  assert.equal(Atomics.load(request.view, CELL.ROUTE), ROUTE.D);
  assert.ok(server.pings > 0 && server.wrongPongs > 0);
  assert.equal(request.diagnostics.some(row => row.phase === 'channel-unresponsive'), true);
  assert.equal((await fsp.readdir(f.config.queueDirectory)).length, 1);
  assert.ok(now() < request.deadlineNs, 'fallback uses only the original budget');
  await f.terminal(request);
});

test('hung owned channel never releases the real SQLite writer or reacquires through D', options, async t => {
  const f = await fixture(t); await f.hung(true);
  const request = f.worker(); await f.own(request);
  assert.equal(Atomics.load(request.view, CELL.ROUTE), ROUTE.G);
  const owner = f.database();
  owner.exec('PRAGMA journal_mode=WAL; CREATE TABLE writes(id INTEGER PRIMARY KEY); BEGIN IMMEDIATE; INSERT INTO writes VALUES(1);');
  const next = f.database(); busy(next);
  await until(() => Atomics.load(request.view, CELL.LOST) === 1, 'hung owned channel loss', 2000);
  assert.equal(Atomics.load(request.view, CELL.STATE), STATE.OWNED);
  assert.equal(Atomics.load(request.view, CELL.SETTLED), 0);
  assert.deepEqual(await fsp.readdir(f.config.queueDirectory), []);
  busy(next);
  owner.exec('COMMIT');
  await f.terminal(request, 'committed');
  next.exec('BEGIN IMMEDIATE; INSERT INTO writes VALUES(2); COMMIT;');
  assert.deepEqual(next.prepare('SELECT id FROM writes ORDER BY id').all().map(row => row.id), [1, 2]);
});

test('expired holder transport unblocks the queue without a synthetic native completion', options, async t => {
  const f = await fixture(t); await f.dispatcher();
  const holder = await f.peer(), waiting = await f.peer(), firstId = randomUUID(), nextId = randomUUID();
  const owner = f.database();
  owner.exec('PRAGMA journal_mode=WAL; CREATE TABLE writes(id INTEGER PRIMARY KEY); BEGIN IMMEDIATE; INSERT INTO writes VALUES(1);');
  const next = f.database();
  holder.send('join', firstId, { remainingMs: 200 });
  await holder.next('offer', firstId); holder.send('claim', firstId); await holder.next('claim', firstId);
  waiting.send('join', nextId, { remainingMs: 3000 });
  await waiting.next('offer', nextId);
  await until(() => holder.closed, 'expired holder socket close');
  assert.equal(holder.messages.some(frame => frame.op === 'settled'), false);
  assert.equal(owner.isTransaction, true); busy(next);
  owner.exec('COMMIT');
  waiting.send('claim', nextId); await waiting.next('claim', nextId);
  next.exec('BEGIN IMMEDIATE; INSERT INTO writes VALUES(2); COMMIT;');
  waiting.send('done', nextId); await waiting.next('settled', nextId);
  assert.deepEqual(next.prepare('SELECT id FROM writes ORDER BY id').all().map(row => row.id), [1, 2]);
});

test('join budget and correlated liveness frames keep exact bounded protocol fields', () => {
  const base = { protocol: PROTOCOL, scope: 'owned-protocol', connectionId: randomUUID(), operationId: randomUUID() };
  assert.equal(validateMessage({ ...base, op: 'join', remainingMs: 60000 }, { direction: 'client' }).remainingMs, 60000);
  for (const remainingMs of [0, -1, 60001, 1.5, '100', NaN])
    assert.throws(() => validateMessage({ ...base, op: 'join', remainingMs }, { direction: 'client' }), TypeError);
  const probeId = randomUUID();
  for (const [op, direction] of [['ping', 'client'], ['pong', 'server']]) {
    assert.equal(validateMessage({ ...base, op, probeId }, { direction }).probeId, probeId);
    assert.throws(() => validateMessage({ ...base, op, probeId: 'stale' }, { direction }), TypeError);
    assert.throws(() => validateMessage({ ...base, op, probeId, writerReleased: true }, { direction }), TypeError);
  }
});
