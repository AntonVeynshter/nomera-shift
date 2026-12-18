// Addressed D fallback adapted from the captured ROUND4 addressed-queue/watcher.
// Numerical (ticket, PID) order is advisory. SQLite remains the actual writer lock.
// This module runs in the notification Worker: no blocking wait, nested Worker or DB.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { validateTicketCustody, beginTicketCustody, sealTicketCustody,
  beginTicketRemoval, restoreTicketCustody, finishTicketCustody } from './ticket-custody.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PROTOCOL = 'shift-d-ticket/1';
const NS_PER_MS = 1_000_000n;
const MAX_ADMISSION_BUDGET_NS = 60_000n * NS_PER_MS;
const SAFETY_MS = 200;
const EXPIRY_GRACE_NS = 200n * NS_PER_MS;
const CLEANUP_RETRY_MS = 100;
const RETRYABLE = new Set(['EBUSY', 'EPERM', 'EACCES']);
const activeOperations = new Set();

function failure(code, message, details = {}, cause) {
  const error = Object.assign(new Error(message), { name: 'TicketAdmissionError', code, details });
  if (cause !== undefined) error.cause = cause;
  return error;
}
function queueDirectory(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || directory.includes('\0')) {
    throw failure('G_TICKET_INVALID', 'An absolute queue directory is required.');
  }
  return path.resolve(directory);
}
function absoluteDeadline(value) {
  if (typeof value === 'bigint' && value > 0n) return value;
  if (typeof value === 'string' && /^[1-9][0-9]{0,29}$/.test(value)) return BigInt(value);
  throw failure('G_TICKET_INVALID', 'deadlineNs must be the original absolute monotonic deadline.');
}
function parseName(name) {
  const match = /^([0-9]+)-([0-9]+)$/.exec(name);
  if (!match) return null;
  const sequence = BigInt(match[1]), pid = Number(match[2]);
  // Never probe PID zero (a process group), negative, truncated or unsafe values.
  if (sequence < 1n || !Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) return null;
  return { name, sequence, pid };
}
async function snapshot(directory) {
  let entries;
  try { entries = await fsp.readdir(directory, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return entries.filter(entry => entry.isFile()).map(entry => parseName(entry.name)).filter(Boolean)
    .sort((a, b) => a.sequence < b.sequence ? -1 : a.sequence > b.sequence ? 1
      : a.pid - b.pid || a.name.localeCompare(b.name));
}
function identity(stat) {
  return [stat.dev, stat.ino, stat.birthtimeNs].map(String).join(':');
}
function errorSummary(error) {
  return { name: error?.name ?? 'Error', code: error?.code ?? null, message: String(error?.message ?? error) };
}
async function inspectFile(file) {
  try {
    const before = await fsp.lstat(file, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink() || before.size > 4096n) {
      return { safe: false, identity: identity(before), text: null };
    }
    const text = await fsp.readFile(file, 'utf8');
    const after = await fsp.lstat(file, { bigint: true });
    return { safe: after.isFile() && !after.isSymbolicLink()
        && identity(before) === identity(after) && before.size === after.size
        && before.mtimeNs === after.mtimeNs,
      identity: identity(after), mtimeNs: after.mtimeNs, text };
  } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function knownTicketBody(item, text) {
  if (text === '') return true; // The original D prototype enrolls empty files.
  let value;
  try { value = JSON.parse(text); } catch { return false; }
  return value?.protocol === PROTOCOL && value.sequence === item.sequence.toString()
    && value.pid === item.pid && UUID.test(value.generation) && UUID.test(value.operation)
    && UUID.test(value.owner);
}
function absentPid(pid) {
  try { process.kill(pid, 0); return false; }
  catch (error) { return error.code === 'ESRCH'; }
}

// The queue is advisory: expiry can stop waiting behind a stale ticket, but
// never proves SQLite release or authorizes deleting somebody else's file.
async function ticketDeadlineExpired(directory, item) {
  try {
    const current = await inspectFile(path.join(directory, item.name));
    if (!current?.safe) return false;
    let body;
    try { body = JSON.parse(current.text); }
    catch {
      // A crash may leave no readable deadline. A body is written right after
      // its file is created by the process named in the file, so an unreadable
      // ticket of a provably absent process can never become a writer: skip it
      // at once. A live or unknown process keeps a fresh ticket in place, but an
      // empty or damaged body never outlives any admission budget. SQLite stays
      // the only write authority, so skipping never admits two committed writes.
      if (absentPid(item.pid)) return true;
      return BigInt(Date.now()) * NS_PER_MS - current.mtimeNs > MAX_ADMISSION_BUDGET_NS;
    }
    if (!knownTicketBody(item, current.text)) return false;
    const { deadlineNs } = body;
    if (typeof deadlineNs !== 'string') return false;
    const deadline = absoluteDeadline(deadlineNs);
    const now = process.hrtime.bigint();
    // A persisted pre-reboot deadline may exceed any current admission budget.
    return deadline - now > MAX_ADMISSION_BUDGET_NS
      || now >= deadline + EXPIRY_GRACE_NS;
  } catch { return false; } // Uncertain I/O and unsupported readable tickets keep their place.
}

/** Read-only coexistence check. It never creates a queue or a Worker. */
export async function hasPendingTickets({ directory }) {
  directory = queueDirectory(directory);
  for (const item of await snapshot(directory)) {
    if (!await ticketDeadlineExpired(directory, item)) return true;
  }
  return false;
}

/**
 * Enroll one operation in the actual addressed D queue. After this promise
 * resolves, only an explicit release may remove its ticket: budget expiry and
 * AbortSignal are no longer release authority for a potentially active writer.
 */
export async function acquireTicket({ directory, generation, operation, deadlineNs, signal, owner = randomUUID(), custody }) {
  directory = queueDirectory(directory);
  const deadline = absoluteDeadline(deadlineNs);
  if (typeof generation !== 'string' || !UUID.test(generation)
      || typeof operation !== 'string' || !UUID.test(operation)
      || typeof owner !== 'string' || !UUID.test(owner)) {
    throw failure('G_TICKET_INVALID', 'A canonical generation and operation UUID are required.');
  }
  if (signal !== undefined && (typeof signal?.aborted !== 'boolean'
      || typeof signal.addEventListener !== 'function' || typeof signal.removeEventListener !== 'function')) {
    throw failure('G_TICKET_INVALID', 'signal must be an AbortSignal when supplied.');
  }
  validateTicketCustody(custody);
  const key = JSON.stringify([directory, generation, operation]);
  if (activeOperations.has(key)) {
    const error = failure('G_TICKET_DUPLICATE', 'This operation is already enrolled in this Worker.');
    error.cleanup = Object.freeze({ released: false, removed: false, absent: false,
      status: 'duplicate-operation', ticket: null, generation, operation, error: null });
    throw error;
  }
  // A rejected capsule start owns neither the operation key nor any file.
  // Keep it outside terminal cleanup so prior custody cannot be overwritten.
  beginTicketCustody(custody);
  activeOperations.add(key);

  let own = null, directoryIdentity = null, held = false, watcher = null, watchError = null;
  let predecessor = null, wakeVersion = 0, pendingWake = null, releasePromise = null;
  let cleanupResult = null, enrolledNs = null, acquiredNs = null;
  const counters = { scans: 0, enrollmentRetries: 0, watchEvents: 0, predecessorWakes: 0,
    unnamedWakes: 0, safetyWakes: 0, lostWakeRescans: 0, watchErrors: 0,
    deadHeadProbes: 0, deadHeadsRemoved: 0, uncertainHeadObservations: 0 };
  function diagnostics() {
    return Object.freeze({ ...counters, ticket: own?.name ?? null, generation, operation,
      enrolledNs, acquiredNs, predecessor, held, cleanup: cleanupResult });
  }
  function check() {
    if (signal?.aborted) throw failure('G_TICKET_ABORTED', 'Ticket admission was cancelled before ownership.');
    if (process.hrtime.bigint() >= deadline) throw failure('G_TICKET_DEADLINE', 'The original ticket admission deadline expired.');
    if (watchError) throw failure('G_TICKET_WATCH_FAILED', 'The addressed ticket watcher failed.', {}, watchError);
  }
  function wake(reason) {
    wakeVersion++;
    pendingWake?.(reason);
  }
  const onAbort = () => wake('abort');
  function wait(milliseconds, version = wakeVersion) {
    check();
    const remaining = deadline - process.hrtime.bigint();
    if (remaining <= 0n) { check(); }
    const delay = Math.min(milliseconds, Number((remaining + NS_PER_MS - 1n) / NS_PER_MS));
    return new Promise(resolve => {
      let timer, settled = false;
      const done = reason => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (pendingWake === done) pendingWake = null;
        resolve(reason);
      };
      pendingWake = done;
      timer = setTimeout(() => done(delay === SAFETY_MS ? 'safety' : 'timer'), Math.max(1, delay));
      // Close the event/abort window between the caller's check and arming.
      if (wakeVersion !== version) done('event-before-arm');
      else if (signal?.aborted) done('abort');
      else if (watchError) done('watch-error');
    });
  }
  async function items() {
    check();
    const value = await snapshot(directory);
    counters.scans++;
    check();
    return value;
  }
  function outcome(status, fields = {}) {
    return Object.freeze({ released: false, removed: false, absent: false,
      status, ticket: own?.name ?? null, generation, operation, error: null, ...fields });
  }
  async function removeOwnOnce() {
    if (!own) return outcome('not-enrolled', { released: true, absent: true });
    try {
      let dirStat;
      try { dirStat = await fsp.lstat(directory, { bigint: true }); }
      catch (error) {
        if (error.code === 'ENOENT') return outcome('absent', { released: true, absent: true });
        throw error;
      }
      if (!dirStat.isDirectory() || dirStat.isSymbolicLink() || identity(dirStat) !== directoryIdentity) {
        return outcome('ownership-mismatch');
      }
      const current = await inspectFile(own.file);
      if (current === null) return outcome('absent', { released: true, absent: true });
      // A partial write is removable only for the exact file exclusively created
      // by this acquisition and only while its bytes remain our own prefix.
      const ownBytes = current.text === own.text
        || (!own.complete && typeof current.text === 'string' && own.text.startsWith(current.text));
      if (!own.identity || !current.safe || current.identity !== own.identity || !ownBytes) {
        return outcome('ownership-mismatch');
      }
      const previousPhase = beginTicketRemoval(custody);
      try { await fsp.unlink(own.file); }
      catch (error) {
        if (error.code === 'ENOENT') return outcome('absent', { released: true, absent: true });
        if (RETRYABLE.has(error.code)) restoreTicketCustody(custody, previousPhase);
        throw error;
      }
      return outcome('removed', { released: true, removed: true });
    } catch (error) {
      return outcome('cleanup-failed', { retryable: RETRYABLE.has(error.code), error: errorSummary(error) });
    }
  }
  async function removeOwn() {
    // Cleanup has its own bounded retry interval: admission may already have
    // expired, but only this explicit release authorizes removing the ticket.
    const retryDeadline = process.hrtime.bigint() + BigInt(CLEANUP_RETRY_MS) * NS_PER_MS;
    for (;;) {
      const result = await removeOwnOnce(); // Revalidate the exact file each time.
      const remaining = retryDeadline - process.hrtime.bigint();
      if (!result.retryable || remaining <= 0n) return result;
      await new Promise(resolve => setTimeout(resolve,
        Math.min(4, Number((remaining + NS_PER_MS - 1n) / NS_PER_MS))));
      if (process.hrtime.bigint() >= retryDeadline) return result;
    }
  }
  function release() {
    if (releasePromise) return releasePromise;
    // Concurrent callers share the current attempt. Successful or uncertain
    // outcomes remain terminal; a settled transient failure can retry this same
    // owned file later, using its restored custody and fresh identity checks.
    releasePromise = removeOwn().then(result => {
      if (!result.retryable) finishTicketCustody(custody, result);
      cleanupResult = result;
      if (result.released) { held = false; activeOperations.delete(key); }
      else if (result.retryable) releasePromise = null;
      return result;
    });
    return releasePromise;
  }
  async function enroll() {
    let sequence = ((await items()).at(-1)?.sequence ?? 0n) + 1n;
    for (;;) {
      check();
      const name = sequence.toString() + '-' + process.pid;
      const file = path.join(directory, name);
      const text = JSON.stringify({ protocol: PROTOCOL, sequence: sequence.toString(), pid: process.pid,
        generation, operation, owner, deadlineNs: deadline.toString() }) + '\n';
      let handle;
      try { handle = await fsp.open(file, 'wx', 0o600); }
      catch (error) {
        if (error.code === 'EEXIST') { sequence++; continue; }
        if (RETRYABLE.has(error.code)) { counters.enrollmentRetries++; await wait(4); continue; }
        throw error;
      }
      own = { name, file, sequence, text, identity: null, complete: false };
      let primary = null;
      try {
        own.identity = identity(await handle.stat({ bigint: true }));
        await handle.writeFile(text, 'utf8');
        own.complete = true;
      } catch (error) { primary = error; throw error; }
      finally {
        try { await handle.close(); }
        catch (error) {
          if (primary) primary.closeError = error;
          else throw error;
        }
      }
      // Seal only after complete bytes and successful FileHandle.close().
      sealTicketCustody(custody, { name: own.name, directoryIdentity,
        fileIdentity: own.identity, text: own.text });
      enrolledNs = process.hrtime.bigint().toString();
      return;
    }
  }
  async function pruneDeadHead(item) {
    if (item.pid === process.pid) return false;
    check();
    counters.deadHeadProbes++;
    if (!absentPid(item.pid)) return false; // EPERM/unknown is never death.
    try {
      const file = path.join(directory, item.name), first = await inspectFile(file);
      check();
      if (first === null) return true;
      if (!first.safe || !knownTicketBody(item, first.text)) return false;
      const second = await inspectFile(file);
      check();
      if (second === null) return true;
      if (!second.safe || second.identity !== first.identity || second.text !== first.text
          || !absentPid(item.pid)) return false;
      try { await fsp.unlink(file); }
      catch (error) { if (error.code === 'ENOENT') return true; throw error; }
      counters.deadHeadsRemoved++;
      return true;
    } catch (error) {
      if (error?.code?.startsWith('G_TICKET_')) throw error;
      counters.uncertainHeadObservations++;
      return false;
    }
  }

  try {
    check();
    await fsp.mkdir(directory, { recursive: true });
    check();
    const dirStat = await fsp.lstat(directory, { bigint: true });
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      throw failure('G_TICKET_INVALID', 'The ticket queue must be a real directory.');
    }
    directoryIdentity = identity(dirStat);
    signal?.addEventListener('abort', onAbort, { once: true });
    watcher = fs.watch(directory, { encoding: 'utf8' }, (_event, filename) => {
      counters.watchEvents++;
      if (filename == null) { counters.unnamedWakes++; wake('unnamed'); }
      else if (filename === predecessor) { counters.predecessorWakes++; wake('predecessor'); }
      // In particular, no stat or enumeration for unrelated named events.
    });
    watcher.on('error', error => { counters.watchErrors++; watchError = error; wake('watch-error'); });
    await enroll();
    let safety = false;
    for (;;) {
      const queue = await items();
      while (queue.length && queue[0].name !== own.name) {
        check();
        if (!await ticketDeadlineExpired(directory, queue[0])) break;
        check();
        await pruneDeadHead(queue[0]); // Only the existing proven-death rule may remove it.
        check();
        queue.shift(); // Skip only; even a still-active writer keeps its own ticket.
      }
      if (safety && queue.length && queue[0].name !== own.name && await pruneDeadHead(queue[0])) {
        safety = false;
        continue;
      }
      safety = false;
      const place = queue.findIndex(item => item.name === own.name);
      if (place < 0) throw failure('G_TICKET_MISSING', 'The original owned ticket disappeared.');
      if (place === 0) {
        const current = await inspectFile(own.file);
        check();
        if (!current?.safe || current.identity !== own.identity || current.text !== own.text) {
          throw failure('G_TICKET_OWNERSHIP', 'The original ticket generation changed.');
        }
        predecessor = null;
        acquiredNs = process.hrtime.bigint().toString();
        held = true;
        return Object.freeze({ ticket: own.name, sequence: own.sequence.toString(), pid: process.pid,
          generation, operation, enrolledNs, acquiredNs, diagnostics, release });
      }
      predecessor = queue[place - 1].name;
      const version = wakeVersion;
      try { await fsp.lstat(path.join(directory, predecessor)); }
      catch (error) {
        if (error.code === 'ENOENT') { counters.lostWakeRescans++; continue; }
        throw error;
      }
      check();
      if (version !== wakeVersion) { counters.lostWakeRescans++; continue; }
      const reason = await wait(SAFETY_MS, version);
      if (reason === 'safety') { counters.safetyWakes++; safety = true; }
      if (reason === 'event-before-arm') counters.lostWakeRescans++;
    }
  } catch (cause) {
    const error = typeof cause?.code === 'string' && cause.code.startsWith('G_TICKET_') ? cause
      : failure('G_TICKET_IO', 'Addressed ticket admission could not complete.', {}, cause);
    cleanupResult = await release();
    error.cleanup = cleanupResult;
    if (cleanupResult.retryable) error.cleanupRetry = release; // Local same-owner cleanup, never a new admission.
    error.diagnostics = diagnostics();
    throw error;
  } finally {
    predecessor = null;
    signal?.removeEventListener('abort', onAbort);
    if (watcher) {
      try { watcher.close(); }
      catch { counters.watchErrors++; }
    }
    // No automatic release here: a resolved handle may protect an active writer.
    if (!held && (!own || cleanupResult?.released)) activeOperations.delete(key);
  }
}
