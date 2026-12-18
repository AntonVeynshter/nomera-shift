import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { isUnixSocketIdentity } from '../../src/sqlite-g/generation-eligibility.mjs';

import { PROTOCOL, withProtocolNamespace } from '../../src/sqlite-g/protocol.mjs';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const validPid = value => Number.isSafeInteger(value) && value > 0;
const isUuid = value => typeof value === 'string' && value.length === 36 && UUID.test(value);

async function entries(directory) {
  try {
    const stat = await fs.lstat(directory);
    if (!stat.isDirectory()) throw new Error('not a directory');
    return await fs.readdir(directory);
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function readRecord(file) {
  let handle;
  try {
    const before = await fs.lstat(file);
    if (!before.isFile() || before.size < 1 || before.size > 4096) throw new Error('invalid record type or size');
    handle = await fs.open(file, 'r');
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
        opened.size !== before.size) throw new Error('record identity changed');
    const buffer = Buffer.alloc(4097);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== opened.size) throw new Error('incomplete record');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead)));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally {
    if (handle) await handle.close();
  }
}

function processState(pid) {
  try { process.kill(pid, 0); return 'alive'; }
  catch (error) { return error.code === 'ESRCH' ? 'gone' : 'unknown'; }
}

// Selection has no filesystem or service effects. Every load child receives
// this same writeAdmission value; it must not create another namespace.
export function createLoadAdmission(directory, { mode = process.env.NOMERA_SHIFT_SQLITE_LOAD_ADMISSION ?? 'current' } = {}) {
  if (mode !== 'current' && mode !== 'g') throw new TypeError('NOMERA_SHIFT_SQLITE_LOAD_ADMISSION must be current or g');
  if (mode === 'current') {
    return Object.freeze({
      mode, writeAdmission: undefined,
      describe: () => ({ mode }),
      settle: async () => ({ mode, settled: true, dispatcherPids: [] }),
    });
  }
  if (typeof directory !== 'string' || !directory || directory.includes('\0')) {
    throw new TypeError('G load admission requires its fixture directory');
  }
  const namespace = randomUUID();
  const namespaceDirectory = path.join(path.resolve(directory), 'g-load-' + namespace);
  const transport = Object.freeze(withProtocolNamespace({
    endpoint: process.platform === 'win32'
      ? '\\\\.\\pipe\\shift-g-load-' + namespace
      : '/tmp/shift-g-load-' + namespace + '.sock',
    scope: 'shift-load-' + namespace,
    queueDirectory: path.join(namespaceDirectory, 'tickets'),
    markerPath: path.join(namespaceDirectory, 'launcher.json'),
    launch: true,
  }));
  const markerName = path.basename(transport.markerPath);
  const writeAdmission = Object.freeze({ strategy: 'g', transport });
  const dispatcherPids = new Set();
  const unresolvedRecords = new Map();
  let settlement;
  let lastObservation = null;

  function recordKind(name) {
    if (name === markerName) return { kind: 'claim' };
    const next = markerName + '.next-';
    if (name.startsWith(next) && isUuid(name.slice(next.length))) return { kind: 'claim' };
    for (const kind of ['owner', 'candidate', 'bound']) {
      const prefix = markerName + '.' + kind + '-';
      if (name.startsWith(prefix) && name.endsWith('.json')) {
        const token = name.slice(prefix.length, -5);
        if (isUuid(token)) return { kind, token };
      }
    }
    return null;
  }

  async function observe() {
    const unknown = [];
    let records = [], tickets = [], socketPresent = false;
    try {
      records = (await entries(namespaceDirectory)).filter(name => name !== 'tickets').sort();
    } catch (error) { unknown.push('namespace: ' + (error.code ?? error.message)); }
    const generations = new Map();
    for (const name of records) {
      try {
        const kind = recordKind(name);
        if (!kind) throw new Error('unexpected namespace entry');
        const record = await readRecord(path.join(namespaceDirectory, name));
        if (record === null) continue;
        const pidKey = kind.kind === 'claim' ? 'launcherPid' : 'pid';
        const keys = ['protocol', 'endpoint', 'scope', 'token', pidKey];
        if (kind.kind === 'bound') keys.push('socket');
        if (!record || typeof record !== 'object' || Array.isArray(record) ||
            Object.keys(record).length !== keys.length || !keys.every(key => Object.hasOwn(record, key)) ||
            record.protocol !== PROTOCOL || record.endpoint !== transport.endpoint ||
            record.scope !== transport.scope || !isUuid(record.token) ||
            kind.token !== undefined && record.token !== kind.token || !validPid(record[pidKey]) ||
            kind.kind === 'bound' && !isUnixSocketIdentity(record.socket)) {
          throw new Error('record does not match this load namespace');
        }
        unresolvedRecords.delete(name);
        // launcherPid may be the still-running load harness. It is not the
        // detached dispatcher whose terminal state this observer must establish.
        if (kind.kind !== 'claim') {
          const values = generations.get(record.token) ?? [];
          values.push({ name, pid: record.pid });
          generations.set(record.token, values);
        }
      } catch (error) {
        unresolvedRecords.set(name, error.code ?? error.message);
      }
    }
    for (const values of generations.values()) {
      if (values.some(value => value.pid !== values[0].pid)) {
        for (const value of values) unresolvedRecords.set(value.name, 'contradictory child PIDs');
      } else {
        dispatcherPids.add(values[0].pid);
      }
    }
    try { tickets = (await entries(transport.queueDirectory)).sort(); }
    catch (error) { unknown.push('tickets: ' + (error.code ?? error.message)); }
    if (process.platform !== 'win32') {
      try { await fs.lstat(transport.endpoint); socketPresent = true; }
      catch (error) {
        if (error.code !== 'ENOENT') unknown.push('socket: ' + (error.code ?? error.message));
      }
    }
    for (const [name, reason] of unresolvedRecords) unknown.push(name + ': ' + reason);
    const processes = [...dispatcherPids].sort((a, b) => a - b).map(pid => ({ pid, state: processState(pid) }));
    return { mode, namespaceDirectory, records, tickets, socketPresent, processes, unknown };
  }

  async function waitForSettlement(timeoutMs) {
    const started = performance.now();
    const deadline = started + timeoutMs;
    for (;;) {
      const observation = await observe();
      lastObservation = { ...observation, elapsedMs: performance.now() - started };
      if (!observation.records.length && !observation.tickets.length && !observation.socketPresent &&
          !observation.unknown.length && observation.processes.every(item => item.state === 'gone')) {
        return { mode, settled: true, dispatcherPids: [...dispatcherPids], elapsedMs: lastObservation.elapsedMs };
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        const error = new Error('G load admission did not settle; preserve the fixture');
        error.code = 'SQLITE_LOAD_ADMISSION_UNSETTLED';
        error.details = { ...lastObservation, timeoutMs };
        throw error;
      }
      await delay(Math.min(100, remaining));
    }
  }

  return Object.freeze({
    mode, writeAdmission,
    describe: () => ({ mode, writeAdmission, namespaceDirectory,
      dispatcherPids: [...dispatcherPids], settlement: lastObservation }),
    settle({ timeoutMs = 35000 } = {}) {
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 35000) {
        return Promise.reject(new TypeError('G settlement timeout must be an integer from 0 to 35000 ms'));
      }
      // One observation operation per fixture, including a failed result.
      // A repeated caller cannot restart its deadline or hide earlier evidence.
      settlement ??= waitForSettlement(timeoutMs);
      return settlement;
    },
  });
}
