// Private metadata recovery for an already bound G dispatcher.
// No endpoint unlink, SQL, child launch, queue state or caller deadline changes.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isUuid, validateScope } from './protocol.mjs';
import { classifyMarkerName, isGenerationRecord, classifyRetirementEvidence } from './generation-eligibility.mjs';

const PASS_NS = 20_000_000n;
const PASS_ISSUES = 32;
const PASS_PAUSE_MS = 10;
const CYCLE_PAUSE_MS = 50;
const BATCH_SIZE = 8;
const ERROR_LIMIT = 8;
const MAX_COUNTER = Number.MAX_SAFE_INTEGER;
const bump = (value, by = 1) => Math.min(MAX_COUNTER, value + by);

// All validation is synchronous and precedes scheduling. isBound is the
// dispatcher's internal pure guard, not a domain callback or a new authority.
export function startGenerationMaintenance({ markerPath, claimPath, token, endpoint, scope, isBound } = {}) {
  for (const value of [markerPath, claimPath]) {
    if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) {
      throw new TypeError('Generation maintenance requires absolute marker paths');
    }
  }
  if (!isUuid(token) || typeof endpoint !== 'string' || !endpoint || endpoint.includes('\0') ||
      Buffer.byteLength(endpoint, 'utf8') > 4096 || typeof isBound !== 'function') {
    throw new TypeError('Invalid generation maintenance identity');
  }
  validateScope(scope);
  const base = path.resolve(markerPath);
  const ownClaim = path.resolve(claimPath);
  const directory = path.dirname(base);
  const namespace = Object.freeze({ baseName: path.basename(base), endpoint, scope });
  const claimName = path.basename(ownClaim);
  const ownClass = classifyMarkerName(namespace.baseName, claimName);
  if (path.dirname(ownClaim) !== directory || !ownClass || ownClass.kind !== 'claim' ||
      ownClass.predecessorToken === token || isBound() !== true) {
    throw new TypeError('Generation maintenance requires its actual bound namespace');
  }
  const current = Object.freeze({ token, claimName, pid: process.pid });
  const counters = { passes: 0, cycles: 0, entries: 0, reads: 0, probes: 0, removedClaims: 0,
    removedMetadata: 0, alreadyAbsent: 0, preserved: 0, incompleteScans: 0 };
  const errors = [];
  let errorCount = 0, fileCloseFailures = 0, directoryCloseFailures = 0;
  let openFiles = 0, openDirectories = 0, bindingLost = false;
  let stopping = false, stopped = false, stopReason = null, stopPromise = null, stopResolve = null;
  let timer = null, inFlight = null, finishing = false;
  let passActive = false, passDeadline = 0n, passIssues = 0;
  let nextDelay = PASS_PAUSE_MS;
  const machine = scan();

  function noteError(phase, error) {
    errorCount = bump(errorCount);
    errors.push(Object.freeze({ phase: String(phase).slice(0, 64),
      code: String(error?.code ?? error?.name ?? 'UNKNOWN').slice(0, 48),
      message: String(error?.message ?? error).slice(0, 160) }));
    if (errors.length > ERROR_LIMIT) errors.shift();
  }

  function status() {
    return Object.freeze({
      stopping, stopped, stopReason, bindingLost,
      workSettled: stopped && inFlight === null && timer === null,
      resourcesSettled: stopped && openFiles === 0 && openDirectories === 0 &&
        fileCloseFailures === 0 && directoryCloseFailures === 0,
      openHandles: Object.freeze({ files: openFiles, directories: openDirectories }),
      closeFailures: Object.freeze({ files: fileCloseFailures, directories: directoryCloseFailures }),
      counters: Object.freeze({ ...counters }), errorCount,
      errors: Object.freeze([...errors]),
    });
  }

  function requestStop(reason) {
    if (stopPromise) return stopPromise;
    stopping = true;
    stopReason = reason;
    if (timer !== null) { clearTimeout(timer); timer = null; }
    stopPromise = new Promise(resolve => { stopResolve = resolve; });
    if (inFlight === null) void finishStop();
    return stopPromise;
  }

  async function finishStop() {
    if (finishing || stopped || inFlight !== null) return;
    finishing = true;
    try {
      // return() propagates through the delegated reader and closes owned
      // handles/cursor. Their finally blocks never issue ordinary new work.
      await machine.return();
    } catch (error) {
      noteError('drain', error);
    }
    passActive = false;
    stopped = true;
    finishing = false;
    stopResolve(status());
  }

  function stillBound() {
    if (stopping) return false;
    try {
      if (isBound() === true) return true;
      noteError('binding', new Error('Exclusive binding no longer held'));
    } catch (error) {
      noteError('binding', error);
    }
    bindingLost = true;
    requestStop('binding-lost');
    return false;
  }

  // A pause preserves the exact phase and cursor. Each resumed ordinary issue
  // rechecks stopping, retained bind, the same finite pass deadline and count.
  async function* ready() {
    while (!stopping) {
      if (!stillBound()) return false;
      if (passActive && passIssues < PASS_ISSUES && process.hrtime.bigint() < passDeadline) {
        passIssues += 1;
        return true;
      }
      yield;
    }
    return false;
  }

  async function closeFile(handle) {
    try { await handle.close(); openFiles -= 1; }
    catch (error) {
      fileCloseFailures = bump(fileCloseFailures);
      noteError('file-close', error);
      requestStop('resource-close-unknown');
    }
  }

  async function closeDirectory(cursor) {
    try { await cursor.close(); openDirectories -= 1; }
    catch (error) {
      directoryCloseFailures = bump(directoryCloseFailures);
      noteError('directory-close', error);
      requestStop('resource-close-unknown');
    }
  }

  // Reads at most 4097 bytes, rejects nonregular paths and open-time identity
  // changes, and closes the actual handle before returning a record.
  async function* readRecord(name) {
    let handle = null;
    const full = path.join(directory, name);
    const unknown = reason => ({ name, state: 'unknown', reason });
    try {
      if (!(yield* ready())) return unknown('stopping');
      let before;
      try { before = await fs.lstat(full, { bigint: true }); }
      catch (error) {
        if (error.code === 'ENOENT') return { name, state: 'missing' };
        noteError('record-lstat', error); return unknown('unreadable');
      }
      yield;
      if (!before.isFile() || before.size < 1n || before.size > 4096n) return unknown('nonregular-or-size');
      if (!(yield* ready())) return unknown('stopping');
      try { handle = await fs.open(full, 'r'); openFiles += 1; }
      catch (error) {
        if (error.code === 'ENOENT') return { name, state: 'missing' };
        noteError('record-open', error); return unknown('unreadable');
      }
      yield;
      if (!(yield* ready())) return unknown('stopping');
      let opened;
      try { opened = await handle.stat({ bigint: true }); }
      catch (error) { noteError('record-fstat', error); return unknown('unreadable'); }
      yield;
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino ||
          opened.size < 1n || opened.size > 4096n) return unknown('identity-or-size-changed');
      if (!(yield* ready())) return unknown('stopping');
      const bytes = Buffer.alloc(4097);
      let count;
      try { ({ bytesRead: count } = await handle.read(bytes, 0, bytes.length, 0)); }
      catch (error) { noteError('record-read', error); return unknown('unreadable'); }
      counters.reads = bump(counters.reads);
      yield;
      if (count < 1 || count > 4096 || count !== Number(opened.size)) return unknown('size-or-short-read');
      try {
        const record = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count)));
        return { name, state: 'record', regular: true, bytes: count, record };
      } catch { return unknown('utf8-or-json'); }
    } finally {
      // Closing issued resources may outlast a work quantum. No new mutation
      // is authorized by that cleanup tail, even if close itself rejects.
      if (handle !== null) await closeFile(handle);
    }
  }

  const metadataName = (kind, selectedToken) => namespace.baseName + '.' + kind + '-' + selectedToken + '.json';

  async function* readChildRecords(selectedToken) {
    const owner = yield* readRecord(metadataName('owner', selectedToken));
    const candidate = yield* readRecord(metadataName('candidate', selectedToken));
    const bound = yield* readRecord(metadataName('bound', selectedToken));
    return { owner, candidate, bound };
  }

  function childPid(pair, selectedToken) {
    if (selectedToken === current.token) return null;
    const values = [];
    for (const kind of ['owner', 'candidate', 'bound']) {
      const snapshot = pair[kind];
      if (snapshot?.state === 'missing') continue;
      if (!isGenerationRecord(snapshot, kind, selectedToken, namespace)) return null;
      values.push(snapshot.record.pid);
    }
    if (!values.length || values.some(pid => pid !== values[0]) || values[0] === current.pid) return null;
    return values[0];
  }

  async function* deathWitness(pid) {
    if (!(yield* ready())) return null;
    counters.probes = bump(counters.probes);
    let state = 'unknown';
    try { process.kill(pid, 0); state = 'alive'; }
    catch (error) { if (error.code === 'ESRCH') state = 'dead'; }
    yield;
    return { pid, state };
  }

  async function* unlinkOnce(name, kind) {
    if (!(yield* ready())) return false;
    try {
      await fs.unlink(path.join(directory, name));
      counters[kind] = bump(counters[kind]);
      yield;
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') counters.alreadyAbsent = bump(counters.alreadyAbsent);
      else noteError('unlink', error);
      yield;
      return false; // No retry at a shared pathname from a stale snapshot.
    }
  }

  async function* reclaimClaim(priorClaim) {
    const selectedToken = priorClaim.record.token;
    if (selectedToken === current.token || priorClaim.name === current.claimName) return;
    const initialPair = yield* readChildRecords(selectedToken);
    const pid = childPid(initialPair, selectedToken);
    if (pid === null) { counters.preserved = bump(counters.preserved); return; }
    const witness = yield* deathWitness(pid);
    if (witness?.state !== 'dead') { counters.preserved = bump(counters.preserved); return; }
    // Mandatory order: actual ESRCH, then a newly issued full CLAIM read.
    const claim = yield* readRecord(priorClaim.name);
    const pair = yield* readChildRecords(selectedToken);
    const decision = classifyRetirementEvidence({ namespace, current, token: selectedToken,
      priorClaim, claim, ...pair, pidObservation: witness });
    if (decision.status !== 'candidate') { counters.preserved = bump(counters.preserved); return; }
    yield* unlinkOnce(claim.name, 'removedClaims');
    // Keep child evidence until a complete later scoped scan proves absence.
    // A late original candidate tail is then handled in a future cycle.
  }

  async function* removeOrphan(selectedToken, expectedPid) {
    const claimAbsence = { kind: 'complete-namespace-absence', ...namespace, token: selectedToken };
    // Do not discard the early PID evidence while a bound record is retained.
    for (const kind of ['bound', 'candidate', 'owner']) {
      const initialPair = yield* readChildRecords(selectedToken);
      const pid = childPid(initialPair, selectedToken);
      if (pid === null || pid !== expectedPid) { counters.preserved = bump(counters.preserved); return; }
      const witness = yield* deathWitness(pid);
      if (witness?.state !== 'dead') { counters.preserved = bump(counters.preserved); return; }
      const pair = yield* readChildRecords(selectedToken);
      const decision = classifyRetirementEvidence({ namespace, current, token: selectedToken,
        claim: null, ...pair, pidObservation: witness, claimAbsence });
      if (decision.status !== 'candidate' || decision.childPid !== expectedPid) {
        counters.preserved = bump(counters.preserved); return;
      }
      const name = metadataName(kind, selectedToken);
      if (decision.metadataNames.includes(name) && !(yield* unlinkOnce(name, 'removedMetadata'))) return;
    }
  }

  async function* scan() {
    // Two bounded batches pipeline a complete absence scan. There is exactly
    // one advancing Dir cursor, never an array of the directory or a seen set.
    // Rotating ordinal selection prevents a stable preserved prefix from
    // occupying every batch; no token or restart count is a permanent limit.
    let batch = new Map();
    let selectionOffset = 0n;
    while (!stopping) {
      let cursor = null, complete = false, coverageSafe = true;
      let ordinal = 0n, lastSelected = null;
      const nextTokens = new Set();
      for (const item of batch.values()) item.claimSeen = false;
      try {
        if (!(yield* ready())) return;
        try { cursor = await fs.opendir(directory, { bufferSize: 16 }); openDirectories += 1; }
        catch (error) { noteError('directory-open', error); requestStop('directory-unavailable'); return; }
        yield;
        while (!stopping) {
          if (!(yield* ready())) return;
          let entry;
          try { entry = await cursor.read(); }
          catch (error) { noteError('directory-read', error); requestStop('directory-unreadable'); return; }
          yield;
          if (entry === null) { complete = true; break; }
          counters.entries = bump(counters.entries);
          const classified = classifyMarkerName(namespace.baseName, entry.name);
          if (!classified) continue;
          if (classified.kind === 'claim') {
            const snapshot = yield* readRecord(entry.name);
            if (snapshot.state === 'missing') continue;
            const selectedToken = snapshot.record?.token;
            if (!isGenerationRecord(snapshot, 'claim', selectedToken, namespace)) {
              // An unreadable recognized CLAIM could hide any selected token.
              coverageSafe = false; counters.preserved = bump(counters.preserved); continue;
            }
            if (batch.has(selectedToken)) batch.get(selectedToken).claimSeen = true;
            yield* reclaimClaim(snapshot);
          } else {
            const position = ordinal++;
            if (position >= selectionOffset && nextTokens.size < BATCH_SIZE &&
                classified.token !== current.token && !nextTokens.has(classified.token)) {
              nextTokens.add(classified.token);
              lastSelected = position;
            }
          }
        }
      } finally {
        if (cursor !== null) await closeDirectory(cursor);
      }
      if (stopping) return;
      if (!complete || !coverageSafe) counters.incompleteScans = bump(counters.incompleteScans);
      for (const [selectedToken, item] of batch) {
        if (complete && coverageSafe && !item.claimSeen) yield* removeOrphan(selectedToken, item.pid);
        else counters.preserved = bump(counters.preserved);
        if (stopping) return;
      }
      // Evidence is obtained before the next complete scan, then refreshed
      // after that scan before any metadata deletion.
      batch = new Map();
      for (const selectedToken of nextTokens) {
        const pair = yield* readChildRecords(selectedToken);
        const pid = childPid(pair, selectedToken);
        if (pid === null) continue;
        const witness = yield* deathWitness(pid);
        if (witness?.state === 'dead') batch.set(selectedToken, { pid, claimSeen: false });
      }
      selectionOffset = nextTokens.size === BATCH_SIZE && lastSelected !== null && lastSelected + 1n < ordinal
        ? lastSelected + 1n : 0n;
      counters.cycles = bump(counters.cycles);
      yield 'cycle';
    }
  }

  async function runPass() {
    passActive = true;
    passDeadline = process.hrtime.bigint() + PASS_NS;
    passIssues = 0;
    nextDelay = PASS_PAUSE_MS;
    counters.passes = bump(counters.passes);
    try {
      while (!stopping && passIssues < PASS_ISSUES && process.hrtime.bigint() < passDeadline) {
        const step = await machine.next();
        if (step.done) { requestStop('scan-ended'); break; }
        if (step.value === 'cycle') { nextDelay = CYCLE_PAUSE_MS; break; }
      }
    } catch (error) {
      noteError('scan', error);
      requestStop('scan-error');
    } finally { passActive = false; }
  }

  function schedule(delay) {
    if (stopping || timer !== null || inFlight !== null) return;
    timer = setTimeout(() => {
      timer = null;
      // Publish the promise before runPass can request its own stop.
      inFlight = Promise.resolve().then(runPass);
      inFlight.then(() => {
        inFlight = null;
        if (stopping) void finishStop();
        else schedule(nextDelay);
      }, error => {
        inFlight = null;
        noteError('pass', error);
        requestStop('pass-error');
      });
    }, delay);
    timer.unref?.();
  }

  const handle = Object.freeze({ stop: () => requestStop('requested'), status });
  schedule(0);
  return handle;
}
