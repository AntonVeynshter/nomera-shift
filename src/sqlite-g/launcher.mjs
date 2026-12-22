// Marker records suppress spawning only. Exclusive endpoint bind elects the service.
import fs from 'node:fs/promises';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PROTOCOL, isUuid, validateScope, withProtocolNamespace } from './protocol.mjs';
import { pidLiveness } from './pid-liveness.mjs';
import { classifyMarkerName, isUnixSocketIdentity, sameUnixSocketIdentity } from './generation-eligibility.mjs';

const ENTRY = fileURLToPath(new URL('./dispatcher-entry.mjs', import.meta.url));
const RECORD_LIMIT = 4096;
const now = () => process.hrtime.bigint();
const ownerPath = (base, token) => base + '.owner-' + token + '.json';
const candidatePath = (base, token) => base + '.candidate-' + token + '.json';
const boundPath = (base, token) => base + '.bound-' + token + '.json';
const successorPath = (base, token) => base + '.next-' + token;
const expiryError = () => Object.assign(new Error('G launcher deadline exhausted'), { code: 'G_LAUNCH_EXPIRED' });

function checkDeadline(deadlineNs) {
  if (now() >= deadlineNs) throw expiryError();
}
function validPid(pid) { return Number.isSafeInteger(pid) && pid > 0; }
function pidState(pid) {
  if (!validPid(pid)) return 'unknown';
  return pidLiveness(pid);
}
async function readRecord(file) {
  let handle;
  try {
    handle = await fs.open(file, 'r');
    const buffer = Buffer.alloc(RECORD_LIMIT + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead === 0 || bytesRead > RECORD_LIMIT) throw new Error('Invalid G marker record size');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytesRead)));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  } finally { if (handle) await handle.close(); }
}
function matches(record, { endpoint, scope, token }) {
  return record !== null && record.protocol === PROTOCOL && record.endpoint === endpoint &&
    record.scope === scope && record.token === token;
}
async function unlinkTokenRecord(file, token) {
  const record = await readRecord(file);
  if (record === null) return false;
  if (record.token !== token) throw new Error('G marker ownership changed');
  await fs.unlink(file);
  return true;
}

const recoveryError = code => Object.assign(new Error(code), { code });
function validChildRecord(record, kind, identity) {
  const keys = ['protocol', 'endpoint', 'scope', 'token', 'pid'];
  if (kind === 'bound') keys.push('socket');
  return record !== null && typeof record === 'object' && !Array.isArray(record) &&
    Object.keys(record).length === keys.length && keys.every(key => Object.hasOwn(record, key)) &&
    matches(record, identity) && validPid(record.pid) &&
    (kind !== 'bound' || isUnixSocketIdentity(record.socket));
}

async function readPublishedChild({ markerPath, endpoint, scope, token, deadlineNs = null }) {
  const result = { pid: null, owner: null, candidate: null, bound: null };
  for (const kind of ['owner', 'candidate', 'bound']) {
    if (deadlineNs !== null) checkDeadline(deadlineNs);
    const file = markerPath + '.' + kind + '-' + token + '.json';
    const record = await readRecord(file);
    if (deadlineNs !== null) checkDeadline(deadlineNs);
    if (record === null) continue;
    if (!validChildRecord(record, kind, { endpoint, scope, token })) {
      throw recoveryError('G_UNIX_CHILD_RECORD_UNKNOWN');
    }
    if (result.pid !== null && result.pid !== record.pid) throw recoveryError('G_UNIX_CHILD_PID_CONFLICT');
    result.pid = record.pid;
    result[kind] = record;
  }
  return result;
}

async function unixSocketIdentity(endpoint) {
  let stat;
  try { stat = await fs.lstat(endpoint, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  const socket = { dev: String(stat.dev), ino: String(stat.ino),
    ctimeNs: String(stat.ctimeNs), birthtimeNs: String(stat.birthtimeNs) };
  if (!stat.isSocket() || !isUnixSocketIdentity(socket)) throw recoveryError('G_UNIX_SOCKET_IDENTITY_UNKNOWN');
  return socket;
}

// Immutable post-bind evidence. The early owner/candidate records are never
// rewritten. The caller retains its listener through every issued I/O and close.
export async function publishBoundSocket({ markerPath, claimPath, token, endpoint, scope, isBound }) {
  if (process.platform === 'win32') return null;
  if (typeof isBound !== 'function' || !isBound()) throw recoveryError('G_UNIX_BIND_NOT_HELD');
  const claim = await readRecord(claimPath);
  if (!matches(claim, { endpoint, scope, token }) || !validPid(claim.launcherPid)) {
    throw recoveryError('G_UNIX_CLAIM_UNKNOWN');
  }
  const child = await readPublishedChild({ markerPath, endpoint, scope, token });
  if (!child.owner || child.pid !== process.pid) throw recoveryError('G_UNIX_OWNER_UNKNOWN');
  if (!isBound()) throw recoveryError('G_UNIX_BIND_NOT_HELD');
  const socket = await unixSocketIdentity(endpoint);
  if (socket === null || !isBound()) throw recoveryError('G_UNIX_BIND_NOT_HELD');
  const record = { protocol: PROTOCOL, endpoint, scope, token, pid: process.pid, socket };
  let handle;
  try {
    handle = await fs.open(boundPath(markerPath, token), 'wx', 0o600);
    if (!isBound()) throw recoveryError('G_UNIX_BIND_NOT_HELD');
    await handle.writeFile(JSON.stringify(record) + '\n');
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const existing = await readRecord(boundPath(markerPath, token));
    if (!validChildRecord(existing, 'bound', record) || existing.pid !== process.pid ||
        !sameUnixSocketIdentity(existing.socket, socket)) throw error;
  } finally { if (handle) await handle.close(); }
  if (!isBound()) throw recoveryError('G_UNIX_BIND_NOT_HELD');
  return record;
}

async function findUnixRecovery({ markerPath, endpoint, scope, deadlineNs }) {
  if (process.platform === 'win32') return null;
  checkDeadline(deadlineNs);
  const socket = await unixSocketIdentity(endpoint);
  checkDeadline(deadlineNs);
  if (socket === null) return null;
  let found = null;
  const cursor = await fs.opendir(path.dirname(markerPath));
  try {
    for (;;) {
      checkDeadline(deadlineNs);
      const entry = await cursor.read();
      checkDeadline(deadlineNs);
      if (entry === null) break;
      const name = classifyMarkerName(path.basename(markerPath), entry.name);
      if (name?.kind !== 'bound') continue;
      const record = await readRecord(path.join(path.dirname(markerPath), entry.name));
      checkDeadline(deadlineNs);
      if (!validChildRecord(record, 'bound', { endpoint, scope, token: name.token })) {
        throw recoveryError('G_UNIX_BOUND_RECORD_UNKNOWN');
      }
      if (!sameUnixSocketIdentity(record.socket, socket)) continue;
      if (found) throw recoveryError('G_UNIX_SOCKET_OWNER_AMBIGUOUS');
      found = record;
    }
  } finally { await cursor.close(); }
  if (found === null) throw recoveryError('G_UNIX_SOCKET_OWNER_UNKNOWN');
  const child = await readPublishedChild({ markerPath, endpoint, scope, token: found.token, deadlineNs });
  if (child.pid !== found.pid || !child.bound || !sameUnixSocketIdentity(child.bound.socket, socket)) {
    throw recoveryError('G_UNIX_BOUND_RECORD_CHANGED');
  }
  const state = pidState(child.pid);
  if (state === 'unknown') throw recoveryError('G_UNIX_LIVENESS_UNKNOWN');
  return { token: found.token, pid: child.pid, socket, live: state === 'alive' };
}

async function recoverUnixSocket({ recovery, markerPath, claimPath, token, endpoint, scope, deadlineNs }) {
  // All recovery writers for this exact old socket begin at the same immutable
  // successor. A base CLAIM or a stale, disconnected suffix is not authority.
  let current = successorPath(markerPath, recovery.token);
  const visited = new Set();
  for (;;) {
    checkDeadline(deadlineNs);
    const claim = await readRecord(current);
    checkDeadline(deadlineNs);
    if (!claim || !matches(claim, { endpoint, scope, token: claim.token }) ||
        !isUuid(claim.token) || !validPid(claim.launcherPid) || Object.keys(claim).length !== 5 ||
        visited.has(claim.token)) throw recoveryError('G_UNIX_RECOVERY_CHAIN_CHANGED');
    visited.add(claim.token);
    if (current === claimPath) {
      if (claim.token !== token || claim.launcherPid !== process.pid) throw recoveryError('G_UNIX_RECOVERY_CLAIM_CHANGED');
      break;
    }
    const child = await readPublishedChild({ markerPath, endpoint, scope, token: claim.token, deadlineNs });
    if (child.pid === null || pidState(child.pid) !== 'dead') throw recoveryError('G_UNIX_PREDECESSOR_UNCONFIRMED');
    checkDeadline(deadlineNs);
    const fresh = await readRecord(current);
    if (!matches(fresh, { endpoint, scope, token: claim.token }) ||
        fresh.launcherPid !== claim.launcherPid) throw recoveryError('G_UNIX_RECOVERY_CHAIN_CHANGED');
    current = successorPath(markerPath, claim.token);
  }
  const owner = await readPublishedChild({ markerPath, endpoint, scope, token: recovery.token, deadlineNs });
  if (owner.pid !== recovery.pid || !owner.bound ||
      !sameUnixSocketIdentity(owner.bound.socket, recovery.socket) || pidState(owner.pid) !== 'dead') {
    throw recoveryError('G_UNIX_SOCKET_OWNER_CHANGED');
  }
  checkDeadline(deadlineNs);
  const socket = await unixSocketIdentity(endpoint);
  if (!sameUnixSocketIdentity(socket, recovery.socket)) throw recoveryError('G_UNIX_SOCKET_CHANGED');
  checkDeadline(deadlineNs);
  // One unlink, before spawn. No retry from a previous pathname observation.
  await fs.unlink(endpoint);
}

const BOOTSTRAP = fileURLToPath(new URL('./dispatcher-bootstrap.mjs', import.meta.url));
const BOOTSTRAP_PROTOCOL = 'shift-g-bootstrap/1';

async function launchUnixBootstrap({ endpoint, scope, idleMs, markerPath, claimPath, token, deadlineNs }) {
  const args = [endpoint, scope, String(idleMs), markerPath, claimPath, token, deadlineNs.toString()];
  const identity = createHash('sha256').update(JSON.stringify([BOOTSTRAP_PROTOCOL, ...args, process.pid])).digest('hex');
  const diagnostic = {
    pid: null, spawnObserved: false, exit: null, close: null, error: null,
    stdoutBytes: 0, stderrBytes: 0, stdoutEnded: false, stderrEnded: false,
    stdoutClosed: false, stderrClosed: false, streamErrors: [],
    reportValid: false, reportComplete: false, reportOutcome: null, localResourcesClosed: false,
  };
  if (now() >= deadlineNs) return { diagnostic, noDispatcher: true, verified: false, pid: null, reason: 'G_LAUNCH_EXPIRED' };
  let child;
  try {
    child = spawn(process.execPath, [BOOTSTRAP, ...args],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    diagnostic.error = { code: error.code ?? null, message: String(error.message).slice(0, 256) };
    return { diagnostic, noDispatcher: false, verified: false, pid: null, reason: 'bootstrap-spawn-threw' };
  }
  diagnostic.pid = validPid(child.pid) ? child.pid : null;
  const closed = new Promise(resolve => {
    child.once('spawn', () => { diagnostic.spawnObserved = true; });
    child.on('error', error => {
      diagnostic.error ??= { code: error.code ?? null, message: String(error.message).slice(0, 256) };
    });
    child.once('exit', (code, signal) => { diagnostic.exit = { code, signal }; });
    child.once('close', (code, signal) => { diagnostic.close = { code, signal }; resolve(); });
  });
  const capture = (stream, name) => {
    const chunks = [];
    let stored = 0;
    if (!stream) { diagnostic.streamErrors.push(name + '-missing'); return chunks; }
    diagnostic[name + 'Ended'] = stream.readableEnded === true;
    diagnostic[name + 'Closed'] = stream.closed === true;
    stream.on('data', chunk => {
      diagnostic[name + 'Bytes'] += chunk.length;
      // Continue draining after the cap; retain a complete first frame, if any,
      // so a proved dispatcher PID is not erased by later malformed output.
      const keep = Math.min(chunk.length, RECORD_LIMIT + 1 - stored);
      if (keep > 0) { chunks.push(chunk.subarray(0, keep)); stored += keep; }
    });
    stream.once('end', () => { diagnostic[name + 'Ended'] = true; });
    stream.once('close', () => { diagnostic[name + 'Closed'] = true; });
    stream.on('error', error => {
      if (diagnostic.streamErrors.length < 4) diagnostic.streamErrors.push(name + ':' + String(error.code ?? error.message).slice(0, 128));
    });
    return chunks;
  };
  const stdout = capture(child.stdout, 'stdout');
  capture(child.stderr, 'stderr');
  // Do not unref this bootstrap. Its actual close drains/reaps the only child
  // owned by this Worker; a missing report does not authorize a second launch.
  await closed;
  diagnostic.localResourcesClosed = diagnostic.stdoutClosed && diagnostic.stderrClosed &&
    (diagnostic.spawnObserved ? diagnostic.exit !== null : diagnostic.error !== null && diagnostic.pid === null);
  const bytes = Buffer.concat(stdout);
  const end = bytes.indexOf(10);
  let report = null;
  if (end >= 0 && end + 1 <= RECORD_LIMIT) {
    try {
      const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, end)));
      const keys = value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).sort().join(',') : '';
      if (keys === 'dispatcherPid,identity,outcome,protocol,reason' &&
          value.protocol === BOOTSTRAP_PROTOCOL && value.identity === identity &&
          ['spawned', 'not-spawned', 'unknown'].includes(value.outcome) &&
          (value.dispatcherPid === null || validPid(value.dispatcherPid)) &&
          (value.outcome !== 'spawned' || validPid(value.dispatcherPid)) &&
          (value.outcome !== 'not-spawned' || value.dispatcherPid === null) &&
          (value.reason === null || typeof value.reason === 'string' && Buffer.byteLength(value.reason, 'utf8') <= 256)) {
        report = value;
      }
    } catch { /* A truncated or foreign report remains unknown. */ }
  }
  diagnostic.reportValid = report !== null;
  diagnostic.reportComplete = report !== null && diagnostic.stdoutBytes === end + 1 &&
    diagnostic.stdoutEnded && diagnostic.stderrEnded && diagnostic.stderrBytes === 0 && diagnostic.streamErrors.length === 0;
  diagnostic.reportOutcome = report?.outcome ?? null;
  const cleanExit = diagnostic.spawnObserved && diagnostic.exit?.code === 0 && diagnostic.exit.signal === null &&
    diagnostic.close?.code === 0 && diagnostic.close.signal === null && diagnostic.error === null && diagnostic.localResourcesClosed;
  // Node may emit error+close without exit when exec never started. Preserve
  // that actual null exit instead of waiting for or inventing one.
  const execFailed = !diagnostic.spawnObserved && diagnostic.error !== null && diagnostic.pid === null &&
    diagnostic.exit === null && diagnostic.close !== null && diagnostic.localResourcesClosed;
  const noDispatcher = execFailed || cleanExit && diagnostic.reportComplete && report.outcome === 'not-spawned';
  const verified = cleanExit && diagnostic.reportComplete && report.outcome === 'spawned';
  return {
    diagnostic, noDispatcher, verified,
    pid: report && validPid(report.dispatcherPid) ? report.dispatcherPid : null,
    reason: execFailed ? 'bootstrap-exec-failed' : noDispatcher ? report.reason ?? 'dispatcher-not-spawned' :
      verified ? 'spawned' : 'bootstrap-handoff-unknown',
  };
}

// Entry-only ownership transfer. A live child record supersedes the launcher's PID.
// Foreign/dead generations are never unlinked by recovery contenders.
export async function adoptLaunchMarker({ markerPath, claimPath, token, endpoint, scope }) {
  validateScope(scope);
  if (!isUuid(token) || typeof markerPath !== 'string' || typeof claimPath !== 'string') {
    throw new TypeError('Invalid G launch marker identity');
  }
  const marker = await readRecord(claimPath);
  if (!matches(marker, { endpoint, scope, token }) || !validPid(marker.launcherPid)) {
    throw new Error('G launch marker does not identify this candidate');
  }
  const ownRecord = { protocol: PROTOCOL, endpoint, scope, token, pid: process.pid };
  const ownPath = ownerPath(markerPath, token);
  try { await fs.writeFile(ownPath, JSON.stringify(ownRecord) + '\n', { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const existing = await readRecord(ownPath);
    if (!matches(existing, { endpoint, scope, token }) || existing.pid !== process.pid) throw error;
  }
  let released = false;
  return async function releaseOwnLaunchMarker() {
    if (released) return;
    released = true;
    const own = await readRecord(ownPath);
    if (!matches(own, { endpoint, scope, token }) || own.pid !== process.pid) {
      throw new Error('G candidate cannot remove another owner record');
    }
    const child = await readPublishedChild({ markerPath, endpoint, scope, token });
    if (child.pid !== process.pid) throw new Error('G candidate child identity changed before cleanup');
    if (child.bound) await unlinkTokenRecord(boundPath(markerPath, token), token);
    // Only this live generation removes its own marker on a normal exit.
    // On a crash its immutable marker remains an anchor for a successor.
    const current = await readRecord(claimPath);
    if (matches(current, { endpoint, scope, token })) await fs.unlink(claimPath);
    else if (current !== null) throw new Error('G launch marker changed before cleanup');
    await unlinkTokenRecord(candidatePath(markerPath, token), token);
    await unlinkTokenRecord(ownPath, token);
  };
}

export async function tryLaunchDispatcher({
  endpoint, scope, markerPath, deadlineNs, idleMs = 30000,
}) {
  validateScope(scope);
  if (typeof endpoint !== 'string' || endpoint.length === 0 || endpoint.includes('\0') ||
      typeof markerPath !== 'string' || !path.isAbsolute(markerPath) ||
      typeof deadlineNs !== 'bigint' || !Number.isSafeInteger(idleMs) ||
      idleMs < 1 || idleMs > 2147483647) {
    throw new TypeError('Invalid G launcher arguments');
  }
  ({ endpoint, scope, markerPath } = withProtocolNamespace({ endpoint, scope, markerPath }));
  if (now() >= deadlineNs) return { status: 'expired', launched: false, startupObserved: false, localSettled: true };

  const progress = { launched: false, pid: null, token: null, markerPath: null };
  const cleanupErrors = [];
  // FS completion may arrive after the work deadline. The tail only settles owned
  // metadata; every new launch phase checks the original monotonic deadline.
  const job = (async () => {
    let handle = null;
    let created = false;
    let markerWritten = false;
    let claimPath = markerPath;
    let recovery = null;
    const token = randomUUID();
    const visited = new Set();
    let cleanupStarted = false;
    let spawnAttempted = false;
    let spawnFailed = false;

    async function cleanupUnlaunched() {
      if (cleanupStarted || !created || progress.launched || (spawnAttempted && !spawnFailed)) return;
      cleanupStarted = true;
      if (handle) { await handle.close(); handle = null; }
      // Contenders never unlink this live creator's incomplete or complete file.
      // Only this invocation, which actually created it with wx, removes it.
      if (markerWritten) await unlinkTokenRecord(claimPath, token);
      else await fs.unlink(claimPath).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }

    try {
      await fs.mkdir(path.dirname(markerPath), { recursive: true });
      checkDeadline(deadlineNs);
      recovery = await findUnixRecovery({ markerPath, endpoint, scope, deadlineNs });
      if (recovery?.live) return { status: 'busy', launched: false, pid: recovery.pid,
        reason: 'candidate-live', startupObserved: false };
      if (recovery) claimPath = successorPath(markerPath, recovery.token);
      for (;;) {
        checkDeadline(deadlineNs);
        try {
          handle = await fs.open(claimPath, 'wx', 0o600);
          created = true;
          progress.token = token;
          progress.markerPath = claimPath;
          checkDeadline(deadlineNs);
          break;
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
          const marker = await readRecord(claimPath);
          checkDeadline(deadlineNs);
          if (!marker || marker.protocol !== PROTOCOL || marker.endpoint !== endpoint ||
              marker.scope !== scope || !isUuid(marker.token) || !validPid(marker.launcherPid)) {
            return { status: 'uncertain', launched: false, reason: 'marker-unreadable-or-foreign', markerPath: claimPath, startupObserved: false };
          }
          if (visited.has(marker.token)) {
            return { status: 'uncertain', launched: false, reason: 'marker-generation-cycle', markerPath: claimPath, startupObserved: false };
          }
          visited.add(marker.token);
          if (recovery) {
            const child = await readPublishedChild({ markerPath, endpoint, scope, token: marker.token, deadlineNs });
            if (child.pid === null) return { status: 'uncertain', launched: false,
              reason: 'startup-unrecorded', markerPath: claimPath, startupObserved: false };
            const state = pidState(child.pid);
            if (state !== 'dead') return { status: state === 'alive' ? 'busy' : 'uncertain',
              launched: false, pid: child.pid, reason: 'recovery-predecessor-' + state,
              markerPath: claimPath, startupObserved: false };
            claimPath = successorPath(markerPath, marker.token);
            continue;
          }
          const owned = await readRecord(ownerPath(markerPath, marker.token));
          checkDeadline(deadlineNs);
          const candidate = owned ?? await readRecord(candidatePath(markerPath, marker.token));
          checkDeadline(deadlineNs);
          if (candidate) {
            if (!matches(candidate, { endpoint, scope, token: marker.token }) || !validPid(candidate.pid)) {
              return { status: 'uncertain', launched: false, reason: 'candidate-record-mismatch', markerPath: claimPath, startupObserved: false };
            }
            const state = pidState(candidate.pid);
            if (state !== 'dead') {
              return { status: state === 'alive' ? 'busy' : 'uncertain', launched: false, pid: candidate.pid,
                reason: state === 'alive' ? 'candidate-live' : 'candidate-liveness-unknown', markerPath: claimPath, startupObserved: false };
            }
          } else {
            const state = pidState(marker.launcherPid);
            if (state !== 'dead') {
              return { status: 'uncertain', launched: false, reason: 'startup-unrecorded',
                launcherPid: marker.launcherPid, markerPath: claimPath, startupObserved: false };
            }
          }
          // All contenders follow the same immutable successor. No rename, stale
          // shared-path unlink, arbitrary generation cap, or service lease.
          claimPath = successorPath(markerPath, marker.token);
        }
      }

      const marker = { protocol: PROTOCOL, endpoint, scope, token, launcherPid: process.pid };
      await handle.writeFile(JSON.stringify(marker) + '\n');
      markerWritten = true;
      await handle.close();
      handle = null;
      checkDeadline(deadlineNs);
      if (recovery) {
        await recoverUnixSocket({ recovery, markerPath, claimPath, token, endpoint, scope, deadlineNs });
        checkDeadline(deadlineNs);
      }
      spawnAttempted = true;
      // A dispatcher spawned directly by this Worker becomes an uncollected zombie
      // when it outlives the Worker. The bootstrap hands it to init instead.
      if (process.platform !== 'win32') {
        const launch = await launchUnixBootstrap({ endpoint, scope, idleMs, markerPath, claimPath, token, deadlineNs });
        progress.bootstrap = launch.diagnostic;
        if (launch.noDispatcher) {
          spawnFailed = true;
          if (launch.reason === 'G_LAUNCH_EXPIRED') throw expiryError();
          throw Object.assign(new Error(launch.reason), { code: launch.reason });
        }
        if (launch.pid !== null) {
          progress.launched = true;
          progress.pid = launch.pid;
        }
        if (!launch.verified) cleanupErrors.push('Dispatcher handoff remains uncertain');
        if (progress.launched) {
          // Publish the actual dispatcher PID, including a valid report followed
          // by an uncertain bootstrap outcome. The bootstrap PID is never owner.
          const candidate = { protocol: PROTOCOL, endpoint, scope, token, pid: progress.pid };
          await fs.writeFile(candidatePath(markerPath, token), JSON.stringify(candidate) + '\n', { flag: 'wx', mode: 0o600 });
          const stillOwn = await readRecord(claimPath);
          if (stillOwn === null) await unlinkTokenRecord(candidatePath(markerPath, token), token);
        }
        if (!launch.verified) throw new Error(launch.reason);
        checkDeadline(deadlineNs);
        return { status: 'launched', ...progress, startupObserved: false };
      }
      let child;
      try {
        child = spawn(process.execPath,
          [ENTRY, endpoint, scope, String(idleMs), markerPath, claimPath, token],
          { detached: true, windowsHide: true, stdio: 'ignore' });
      } catch (error) { spawnFailed = true; throw error; }
      // Observe this original spawn, including a real failure, before claiming
      // its owned local launch resources have settled. No process is replayed.
      const spawned = new Promise((resolve, reject) => {
        child.once('spawn', resolve);
        child.once('error', error => { spawnFailed = true; reject(error); });
      });
      child.unref();
      await spawned;
      if (!validPid(child.pid)) {
        cleanupErrors.push('Spawn occurred without an observed PID; ownership remains uncertain');
        throw new Error('G child spawn has no observed PID');
      }
      progress.launched = true;
      progress.pid = child.pid;
      const candidate = { protocol: PROTOCOL, endpoint, scope, token, pid: child.pid };
      await fs.writeFile(candidatePath(markerPath, token), JSON.stringify(candidate) + '\n', { flag: 'wx', mode: 0o600 });
      // If a short-lived candidate already cleaned its own marker, avoid an orphan
      // candidate record from this late parent-side write.
      const stillOwn = await readRecord(claimPath);
      if (stillOwn === null) await unlinkTokenRecord(candidatePath(markerPath, token), token);
      checkDeadline(deadlineNs);
      return { status: 'launched', launched: true, pid: child.pid, token, markerPath: claimPath, startupObserved: false };
    } catch (error) {
      return { status: error.code === 'G_LAUNCH_EXPIRED' ? 'expired' : 'uncertain',
        ...progress, reason: error.code ?? error.message, startupObserved: false };
    } finally {
      if (handle) {
        await handle.close().catch(error => cleanupErrors.push(error.message));
        handle = null;
      }
      if (!progress.launched) await cleanupUnlaunched().catch(error => cleanupErrors.push(error.message));
    }
  })();
  // The caller independently enforces its admission deadline. Required owned
  // launch cleanup may outlast that work budget, exactly as other transport cleanup.
  // Resolution describes actual local settlement, never a detached hidden FS tail.
  const result = await job;
  if (cleanupErrors.length) return { ...result, status: 'uncertain', localSettled: false, cleanupErrors };
  return { ...result, localSettled: true };
}
