import fs from 'node:fs';
import path from 'node:path';
import { requireValue } from './errors.mjs';
import { DETAIL_METADATA_BUDGET, detailMetadataBytes, lockDetails, needsDetailMetadataInitialization } from './detail-retention-lock.mjs';
import {
  checkCleanupPathIdentities, checkPathIdentities, ensurePrivateDirectory, noSymlinkPath, readJsonFile, prepareImmutableJson,
} from './paths.mjs';
import { createExecutionContext, isExecutionControlError, requireExecutionBudget } from './execution-context.mjs';

export const DETAIL_LIFETIME_MS = 60 * 60 * 1000;
export const MAX_DETAIL_BYTES = 256 * 1024 * 1024;
export const DETAIL_EXPIRED_MESSAGE = 'The temporary detail has expired or was evicted.';
const quotaMessage = 'The temporary detail cannot fit the project detail limit.';
const PAYLOAD = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i;
const OLD_INDEX = /^detail-[0-9a-f]{64}\.json$/;
const UUID_PART = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const RESERVATION = new RegExp('^(' + UUID_PART + ')\\.json\\.lock$', 'i');
const TEMPORARY = new RegExp('^\\.(' + UUID_PART + ')\\.json\\.' + UUID_PART + '\\.tmp$', 'i');
const legacyRoot = profile => path.join(profile.root, '.nomera-shift', 'details-index');
const legacyDirectory = profile => path.join(legacyRoot(profile), 'sha256-v1');

function observe(context, call) {
  requireExecutionBudget(context);
  const result = call();
  requireExecutionBudget(context);
  return result;
}

// A detail payload is written once. Its last-write timestamp is its creation
// timestamp; reads and the final rename never refresh it. No path, identity or
// expiry is taken from an optional sidecar or the former content-reuse index.
export function assertDetailFresh(stat, now = Date.now()) {
  requireValue(Number.isFinite(stat.mtimeMs) && stat.mtimeMs >= 0
    && Number.isFinite(now) && now - stat.mtimeMs < DETAIL_LIFETIME_MS,
  'DETAIL_EXPIRED', DETAIL_EXPIRED_MESSAGE);
}

function cleanupError(error, phase) {
  return { phase, code: error?.code ?? 'IO_ERROR', message: error?.message ?? String(error) };
}
function appendCleanup(error, errors) {
  try {
    if (error instanceof Error && errors.length)
      error.cleanupErrors = [...(error.cleanupErrors ?? []), ...errors];
  } catch { /* Keep the original failure even when it cannot be annotated. */ }
}

function sameFile(left, right) {
  return left.isFile() && !left.isSymbolicLink()
    && ['dev', 'ino', 'size', 'mtimeNs'].every(key => left[key] === right[key]);
}

function inventory(profile, directory, context, { removableAuxiliaries = true } = {}) {
  const runtime = { operationContext: context }, entries = [], foreign = [];
  // ledgerable: no directory besides the payload and the two legacy levels,
  // whose signatures the ledger covers. Nested foreign trees are never trusted.
  let bytes = 0, ledgerable = true;
  const oldDirectory = legacyDirectory(profile);
  function visit(file, parentIdentities) {
    let stat;
    try { stat = observe(context, () => fs.lstatSync(file, { bigint: true })); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      if (file !== directory && file !== legacyRoot(profile) && file !== oldDirectory) ledgerable = false;
      const identities = noSymlinkPath(profile.root, file, {}, runtime);
      for (const name of observe(context, () => fs.readdirSync(file))) {
        visit(path.join(file, name), identities);
      }
      checkPathIdentities(identities, runtime);
      return;
    }
    // Foreign directories are traversed only as plain confined directories.
    // Links are counted as entries, never followed or removed as payloads.
    bytes += Number(stat.size);
    requireValue(Number.isSafeInteger(bytes), 'DETAIL_STORAGE_INVALID', 'Temporary detail accounting exceeds its supported range.');
    const parent = path.dirname(file), name = path.basename(file);
    const legacy = parent === oldDirectory && OLD_INDEX.test(name);
    const auxiliaryMatch = parent === directory && (RESERVATION.exec(name) || TEMPORARY.exec(name));
    const auxiliary = Boolean(auxiliaryMatch), payloadId = auxiliaryMatch ? auxiliaryMatch[1].toLowerCase() : null;
    // Auxiliary bytes can be cached. Their presence separately excludes
    // bounded cleanup, which has no complete .tmp association lookup.
    const removable = stat.isFile() && !stat.isSymbolicLink()
      && (legacy || (auxiliary && removableAuxiliaries) || (parent === directory && PAYLOAD.test(name)));
    // A foreign file can grow or shrink without changing its parent. Keep
    // only a bounded set of plain files for revalidation under the next lease.
    if (!removable) {
      if (!stat.isFile() || stat.isSymbolicLink() || foreign.length >= 16) ledgerable = false;
      else foreign.push({ file, stat });
    }
    entries.push({ file, stat,
      identities: removable ? parentIdentities : null,
      removable, legacy, auxiliary, payloadId, createdAt: Number(stat.mtimeMs) });
  }
  visit(directory);
  visit(legacyRoot(profile));
  return { entries, bytes, ledgerable, foreign };
}

// Only staged members of this failed reply, still under its original lease.
// No eviction, retry, new execution context or further publication is allowed.
function rollbackStaged(entry) {
  try {
    checkCleanupPathIdentities(entry.identities);
    if (!sameFile(fs.lstatSync(entry.file, { bigint: true }), entry.stat)) return false;
    fs.unlinkSync(entry.file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    throw error;
  }
}

function removeEntry(entry, context) {
  const runtime = { operationContext: context };
  try {
    checkPathIdentities(entry.identities, runtime);
    const current = observe(context, () => fs.lstatSync(entry.file, { bigint: true }));
    if (!sameFile(current, entry.stat)) return false;
    requireExecutionBudget(context);
    fs.unlinkSync(entry.file);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return true;
    if (['EBUSY', 'EACCES', 'EPERM'].includes(error.code)) return false;
    throw error;
  }
}

// Discard used to rescan every snapshot entry, and to reread every legacy
// index file, for each removed payload. With a large expired backlog that is
// quadratic in entries and file reads and cannot finish inside one operation
// budget. Build both lookups once per snapshot; each legacy record is read at
// most once. Selection and removal rules are unchanged.
function auxiliaryLookup(snapshot) {
  if (snapshot.auxiliaryByPayload) return snapshot.auxiliaryByPayload;
  const lookup = new Map();
  for (const item of snapshot.entries) {
    if (!item.auxiliary || !item.removable) continue;
    const list = lookup.get(item.payloadId);
    if (list) list.push(item); else lookup.set(item.payloadId, [item]);
  }
  return (snapshot.auxiliaryByPayload = lookup);
}

// M13: an associated index leaves with its payload; a payload never leaves
// its legacy index behind (an index may leave first: it is never read for a
// path, an identity or a read). Every expired legacy index is removed before
// any payload (clearExpiredLegacy). Read every remaining index to pair it:
// an index may cross the lifetime after that preclear. The already-expired
// legacy backlog still costs no content reads.
function legacyLookup(snapshot, context) {
  if (snapshot.legacyByDetail) return snapshot.legacyByDetail;
  const lookup = new Map();
  for (const index of snapshot.entries) {
    if (!index.legacy || !index.removable || index.removed) continue;
    let record;
    try { record = readJsonFile(index.file, { root: path.dirname(index.file), maxBytes: 4096 },
      { operationContext: context }); }
    catch (error) { if (isExecutionControlError(error)) throw error; continue; }
    // This field only selects metadata to remove alongside its payload.
    // It never selects a payload, a read path or an external artifact.
    if (typeof record?.detailId !== 'string') continue;
    const list = lookup.get(record.detailId);
    if (list) list.push(index); else lookup.set(record.detailId, [index]);
  }
  return (snapshot.legacyByDetail = lookup);
}

// Returns -1 while an expired legacy index remains; otherwise the count removed.
// Cache both success and blockage for this inventory, so one busy index does
// not trigger another full scan for every payload considered for eviction.
function clearExpiredLegacy(snapshot, context) {
  if (snapshot.expiredLegacyCleared !== undefined) return snapshot.expiredLegacyCleared ? 0 : -1;
  const now = Date.now();
  let removed = 0, blocked = false;
  for (const index of snapshot.entries) {
    if (!index.legacy || !index.removable || index.removed || now - index.createdAt < DETAIL_LIFETIME_MS) continue;
    if (removeEntry(index, context)) {
      index.removed = true;
      snapshot.bytes -= Number(index.stat.size);
      removed++;
    } else blocked = true;
  }
  snapshot.expiredLegacyRemoved = (snapshot.expiredLegacyRemoved ?? 0) + removed;
  snapshot.expiredLegacyCleared = !blocked;
  return blocked ? -1 : removed;
}

function discard(snapshot, entry, context) {
  if (entry.removed) return 0;
  let removed = 0;
  if (!entry.legacy && !entry.auxiliary) {
    const before = snapshot.expiredLegacyRemoved ?? 0;
    const cleared = clearExpiredLegacy(snapshot, context);
    removed += (snapshot.expiredLegacyRemoved ?? 0) - before;
    // Count successful metadata removals even when another index is busy.
    // A remaining expired index could belong to this payload: keep it.
    if (cleared < 0) return removed;
    const id = path.basename(entry.file, '.json');
    // Metadata may leave first. A busy associated index or auxiliary must
    // keep its payload. Never follow a reservation's temporary path field.
    const related = [
      ...(auxiliaryLookup(snapshot).get(id.toLowerCase()) ?? []),
      ...(legacyLookup(snapshot, context).get(id) ?? []),
    ];
    let blocked = false;
    for (const metadata of related) {
      if (metadata.removed) continue;
      if (removeEntry(metadata, context)) {
        metadata.removed = true;
        snapshot.bytes -= Number(metadata.stat.size);
        removed++;
      } else blocked = true;
    }
    if (blocked) return removed;
  }
  if (!removeEntry(entry, context)) return removed;
  entry.removed = true;
  snapshot.bytes -= Number(entry.stat.size);
  return removed + 1;
}

function makeRoom(snapshot, required, context) {
  requireValue(required <= MAX_DETAIL_BYTES,
    'DETAIL_QUOTA_EXCEEDED', quotaMessage);
  if (snapshot.bytes + required <= MAX_DETAIL_BYTES) return;
  const removable = snapshot.entries.filter(entry => entry.removable)
    .sort((a, b) => a.createdAt - b.createdAt || a.file.localeCompare(b.file));
  for (const entry of removable) {
    if (snapshot.bytes + required <= MAX_DETAIL_BYTES) break;
    discard(snapshot, entry, context);
  }
  requireValue(snapshot.bytes + required <= MAX_DETAIL_BYTES,
    'DETAIL_QUOTA_EXCEEDED', quotaMessage);
}

function publicationOverhead(directory, id) {
  // The immutable publisher creates this reservation while its completed
  // temporary payload exists. The payload is renamed, never copied.
  const temporary = path.join(directory, '.' + id + '.json.00000000-0000-0000-0000-000000000000.tmp');
  return Buffer.byteLength(JSON.stringify({ pid: process.pid, temporary, createdAt: new Date().toISOString() }) + '\n');
}

// The durable ledger in the lock database replaces a per-process inventory.
// Its signature covers the payload directory and both legacy index levels.
// Under native exclusion every Shift mutation of these directories is
// followed by a new record; any other creation, removal or rename changes a
// directory's identity or timestamps and forces one full inventory.
// Limit: timestamps move in filesystem clock ticks. A change by another
// program in the same tick as Shift's own last write, or during that write,
// leaves the signature unchanged and is counted only by a later inventory.
// Reject old ledgers that may include mutable foreign bytes without any
// way to revalidate them. A mixed inventory never goes into the database.
// Returns null when a level is not a plain directory (never trusted).
function storageSignature(profile, directory, context) {
  const runtime = { operationContext: context }, parts = ['work-aux-v3'];
  for (const level of [directory, legacyRoot(profile), legacyDirectory(profile)]) {
    try { noSymlinkPath(profile.root, level, {}, runtime); }
    catch (error) { if (error.code === 'ENOENT') { parts.push('absent'); continue; } throw error; }
    let stat;
    try { stat = observe(context, () => fs.lstatSync(level, { bigint: true })); }
    catch (error) { if (error.code === 'ENOENT') { parts.push('absent'); continue; } throw error; }
    if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    parts.push(['dev', 'ino', 'mtimeNs', 'ctimeNs'].map(key => String(stat[key])).join(':'));
  }
  return parts.join('|');
}

// Never persist foreign names or use paths from storage. Only the same
// profile can reuse a mixed inventory, after checking every foreign file.
// A fresh process, changed entry or stale epoch falls back to inventory.
const mixedLedgers = new WeakMap();

function currentLedger(lease, profile, directory, context) {
  const signature = storageSignature(profile, directory, context);
  if (signature === null) return null;
  const local = mixedLedgers.get(profile);
  const ledger = local?.epoch === lease.generation && local.directory === directory ? local : lease.ledger;
  if (!ledger || ledger.epoch !== lease.generation || ledger.signature !== signature) return null;
  for (const { file, stat } of ledger.foreign ?? []) {
    try {
      if (!sameFile(observe(context, () => fs.lstatSync(file, { bigint: true })), stat)) return null;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }
  return ledger;
}

function newestLegacy(snapshot) {
  let newest = null;
  for (const entry of snapshot.entries)
    if (entry.legacy && !entry.removed && (newest === null || entry.createdAt > newest)) newest = entry.createdAt;
  return newest;
}

function remainingAuxiliaries(snapshot) {
  return snapshot.entries.some(entry => entry.auxiliary && !entry.removed);
}

// Advisory: a failed record leaves the previous ledger, whose epoch is now
// superseded, so the next client inventories once. Never fails the caller.
function recordLedger(lease, profile, directory, context, { epoch, bytes, legacyNewestMs, hasAuxiliaries, foreign }) {
  try {
    const signature = storageSignature(profile, directory, context);
    if (signature === null || !Number.isSafeInteger(bytes) || bytes < 0) return false;
    const ledger = { v: 1, epoch, signature, bytes, legacyNewestMs, hasAuxiliaries };
    if (foreign?.length) mixedLedgers.set(profile, { ...ledger, directory, foreign });
    else {
      mixedLedgers.delete(profile);
      lease.record(ledger);
    }
    return true;
  } catch { return false; }
}

// Even evicting every eligible file cannot free bytes held by foreign files.
// Refuse an impossible set before evicting useful earlier replies. Keep the
// existing cleanup policy if the directory itself already exceeds the cap.
function checkCapacity(snapshot, required) {
  if (snapshot.bytes + required <= MAX_DETAIL_BYTES || snapshot.bytes > MAX_DETAIL_BYTES) return;
  const fixed = snapshot.entries.reduce((sum, e) => sum + (e.removable ? 0 : Number(e.stat.size)), 0);
  requireValue(fixed + required <= MAX_DETAIL_BYTES, 'DETAIL_QUOTA_EXCEEDED', quotaMessage);
}

function bootstrap(profile, directory, required, context) {
  if (!needsDetailMetadataInitialization(profile, context)) return;
  const snapshot = inventory(profile, directory, context, { removableAuxiliaries: false });
  // Another client can initialize the database during the inventory. Never
  // evict its tentative publications on the strength of a stale observation.
  checkCapacity(snapshot, required);
  if (snapshot.bytes + DETAIL_METADATA_BUDGET > MAX_DETAIL_BYTES && needsDetailMetadataInitialization(profile, context))
    makeRoom(snapshot, DETAIL_METADATA_BUDGET, context);
}

function admit(lease, profile, directory, required, context, batch) {
  // A foreign file may arrive in the same directory clock tick as the
  // previous publication. Check the actual inventory under the lease for
  // an atomic set. Ordinary single-file publications retain the fast path.
  const ledger = batch ? null : currentLedger(lease, profile, directory, context);
  if (ledger && ledger.bytes + required <= MAX_DETAIL_BYTES)
    return { ...ledger, epoch: lease.advance(), recordable: true };

  const snapshot = inventory(profile, directory, context);
  checkCapacity(snapshot, required);
  // Invalidate before eviction. An empty database first needs room for
  // its initial pages and rollback journal.
  let epoch = lease.initialized ? lease.advance() : null;
  makeRoom(snapshot, required, context);
  if (!lease.initialized) epoch = lease.advance();
  return { epoch, bytes: snapshot.bytes, legacyNewestMs: newestLegacy(snapshot),
    hasAuxiliaries: remainingAuxiliaries(snapshot), recordable: snapshot.ledgerable, foreign: snapshot.foreign };
}

export function writeRetainedDetail(profile, value, { id, operationContext } = {}) {
  return writeRetainedDetails(profile, [{ id, value }], { operationContext })[0];
}

// One reply, one exclusion interval and one ledger epoch. Only one reservation
// is live at a time. No member of the set can be evicted to admit a sibling.
export function writeRetainedDetails(profile, records, { operationContext } = {}) {
  if (!records.length) return [];
  const context = createExecutionContext({ operationContext }), runtime = { operationContext: context };
  const directory = ensurePrivateDirectory(profile.root, path.join('.nomera-shift', 'details'), runtime);
  const prepared = records.map(({ id, value }) => prepareImmutableJson(directory, value, { id }, runtime));
  const batch = prepared.length > 1;
  let required = DETAIL_METADATA_BUDGET, payload = 0;
  for (const item of prepared) {
    payload += item.bytes;
    required = Math.max(required, DETAIL_METADATA_BUDGET + payload + publicationOverhead(directory, item.id));
  }
  requireValue(required <= MAX_DETAIL_BYTES, 'DETAIL_QUOTA_EXCEEDED', quotaMessage);
  bootstrap(profile, directory, required, context);
  const lease = lockDetails(profile, context);
  const written = [], staged = [];
  let failure;
  try {
    const state = admit(lease, profile, directory, required, context, batch);
    const identities = noSymlinkPath(profile.root, directory, {}, runtime);
    for (const item of prepared) {
      // Remember the temporary file's identity before rename. Even a failed
      // rename can have an uncertain outcome. Never undo by filename alone.
      const result = item.publish(temporary => {
        const stat = observe(context, () => fs.lstatSync(temporary, { bigint: true }));
        staged.push({ file: item.file, stat, identities });
      });
      written.push(result);
      if (batch) {
        requireExecutionBudget(context);
        requireValue(!result.warning && !result.cleanupErrors?.length, 'DETAIL_PUBLICATION_INCOMPLETE',
          'Detail publication was interrupted. Retry the same read.');
      }
    }
    // A confirmed single rename already has a usable result, even if its
    // deadline then expired. Only a set needs a further all-members check.
    if (batch) {
      checkPathIdentities(identities, runtime);
      for (const entry of staged) {
        const current = observe(context, () => fs.lstatSync(entry.file, { bigint: true }));
        requireValue(sameFile(current, entry.stat), 'DETAIL_PUBLICATION_INCOMPLETE',
          'Detail changed before publication. Retry the same read.');
      }
    }
    // A failed or uncertain publication leaves the advanced epoch unrecorded.
    if (state.recordable && written.every(w => !w.cleanupErrors?.length && !w.warning)) {
      let size = payload;
      if (!batch) {
        try { size = Number(observe(context, () => fs.lstatSync(written[0].file, { bigint: true })).size); }
        catch { size = null; }
      }
      if (size !== null) recordLedger(lease, profile, directory, context, { ...state, bytes: state.bytes + size });
    }
    return written;
  } catch (error) {
    failure = error;
    for (const entry of staged) {
      try {
        if (!rollbackStaged(entry))
          appendCleanup(error, [{ phase: 'rollback-detail', code: 'DETAIL_NOT_REMOVED' }]);
      } catch (cause) { appendCleanup(error, [cleanupError(cause, 'rollback-detail')]); }
    }
    throw error;
  } finally {
    const errors = lease.release();
    if (failure) appendCleanup(failure, errors);
    else if (errors.length) for (const result of written) {
      result.published = true;
      result.cleanupErrors = [...(result.cleanupErrors ?? []), ...errors];
    }
  }
}

// One bounded pass over one directory in directory order: no full
// inventory and no sort. Stops when the budget is used; complete only when
// the directory end was reached.
function streamLevel(profile, level, context, now, budget, accept) {
  if (budget <= 0) return { candidates: [], complete: false };
  const runtime = { operationContext: context }, candidates = [];
  let identities;
  try { identities = noSymlinkPath(profile.root, level, {}, runtime); }
  catch (error) { if (error.code === 'ENOENT') return { candidates, complete: true }; throw error; }
  const handle = observe(context, () => fs.opendirSync(level));
  let complete = true;
  try {
    for (;;) {
      const item = observe(context, () => handle.readSync());
      if (item === null) break;
      if (!accept(item.name)) continue;
      const file = path.join(level, item.name);
      let stat;
      try { stat = observe(context, () => fs.lstatSync(file, { bigint: true })); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      const createdAt = Number(stat.mtimeMs);
      if (now - createdAt < DETAIL_LIFETIME_MS) continue;
      candidates.push({ file, stat, identities, removable: true, createdAt });
      if (candidates.length >= budget) { complete = false; break; }
    }
  } finally { handle.closeSync(); }
  checkPathIdentities(identities, runtime);
  return { candidates, complete };
}

// Trusted-ledger cleanup: expired legacy indexes first, then payloads.
// The caller excludes ledgers with publication auxiliaries; those use the
// full path, including .tmp association. Do not scan the whole
// payload directory for absent auxiliaries before every bounded batch.
function streamCleanup(profile, directory, context, now, batchSize) {
  let budget = batchSize, removed = 0, removedBytes = 0, pending = false;
  const take = list => {
    for (const entry of list) {
      if (removeEntry(entry, context)) { removed++; removedBytes += Number(entry.stat.size); }
      else pending = true;
    }
  };
  const legacy = streamLevel(profile, legacyDirectory(profile), context, now, budget, name => OLD_INDEX.test(name));
  take(legacy.candidates); budget -= legacy.candidates.length;
  if (!legacy.complete || pending) return { removed, removedBytes, hasMore: true };
  const payloads = streamLevel(profile, directory, context, now, budget, name => PAYLOAD.test(name));
  for (const entry of payloads.candidates) {
    // This bounded name probe never follows reservation content. Remove a
    // reservation first; if it is busy, preserve the payload for a later call.
    const reservation = entry.file + '.lock';
    let stat;
    try { stat = observe(context, () => fs.lstatSync(reservation, { bigint: true })); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (stat?.isFile() && !stat.isSymbolicLink()) {
      if (!removeEntry({ file: reservation, stat, identities: entry.identities }, context)) {
        pending = true; continue;
      }
      removed++; removedBytes += Number(stat.size);
    }
    if (!removeEntry(entry, context)) { pending = true; continue; }
    removed++; removedBytes += Number(entry.stat.size);
  }
  return { removed, removedBytes, hasMore: !payloads.complete || pending };
}

// The M01 shared maintenance caller invokes this entrypoint on its one
// 15-minute activity schedule. This module starts no timer, worker or store.
// Bounded batches release the detail writer between calls. A caller stops
// immediate continuation when removed is zero, even when hasMore is true.
export function cleanupDetails(profile, { operationContext, batchSize = 128 } = {}) {
  requireValue(Number.isInteger(batchSize) && batchSize >= 1 && batchSize <= 1024,
    'DETAIL_CLEANUP_INVALID', 'The detail cleanup batch must contain 1 through 1024 entries.');
  const context = createExecutionContext({ operationContext }), runtime = { operationContext: context };
  let directory = path.join(profile.root, '.nomera-shift', 'details');
  try { noSymlinkPath(profile.root, directory, {}, runtime); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    try { noSymlinkPath(profile.root, legacyRoot(profile), {}, runtime); }
    catch (legacyError) {
      if (legacyError.code === 'ENOENT') return { removed: 0,
        remainingBytes: detailMetadataBytes(profile, context), hasMore: false };
      throw legacyError;
    }
    directory = ensurePrivateDirectory(profile.root, path.join('.nomera-shift', 'details'), runtime);
  }
  bootstrap(profile, directory, DETAIL_METADATA_BUDGET, context);
  const lease = lockDetails(profile, context);
  let result, failure, retainedPayloadBytes = null;
  try {
    const now = Date.now();
    const ledger = currentLedger(lease, profile, directory, context);
    // A legacy index younger than the lifetime may still belong to a payload
    // and must leave with it; only the full path reads it to pair them. The
    // legacy index is never written again: at most one hour after upgrade.
    const legacyQuiet = ledger && (ledger.legacyNewestMs === null || now - ledger.legacyNewestMs >= DETAIL_LIFETIME_MS);
    if (legacyQuiet && !ledger.hasAuxiliaries) {
      const epoch = lease.advance();
      const { removed, removedBytes, hasMore } = streamCleanup(profile, directory, context, now, batchSize);
      retainedPayloadBytes = Math.max(0, ledger.bytes - removedBytes);
      recordLedger(lease, profile, directory, context, { ...ledger, epoch, bytes: retainedPayloadBytes });
      result = { removed, remainingBytes: null, hasMore };
      return result;
    }
    const snapshot = inventory(profile, directory, context);
    let epoch = lease.initialized ? lease.advance() : null;
    // Expired legacy index files first, in bounded batches: no payload goes
    // while one remains (discard enforces it), and none needs a content read.
    const expired = snapshot.entries.filter(entry => entry.removable
      && now - entry.createdAt >= DETAIL_LIFETIME_MS)
      .sort((a, b) => Number(b.legacy) - Number(a.legacy)
        || a.createdAt - b.createdAt || a.file.localeCompare(b.file));
    let removed = 0;
    for (const entry of expired.slice(0, batchSize)) removed += discard(snapshot, entry, context);
    if (!lease.initialized && snapshot.bytes + DETAIL_METADATA_BUDGET <= MAX_DETAIL_BYTES) epoch = lease.advance();
    retainedPayloadBytes = snapshot.bytes;
    if (epoch !== null && snapshot.ledgerable)
      recordLedger(lease, profile, directory, context, { epoch, bytes: snapshot.bytes, foreign: snapshot.foreign,
        legacyNewestMs: newestLegacy(snapshot), hasAuxiliaries: remainingAuxiliaries(snapshot) });
    result = { removed, remainingBytes: null, hasMore: expired.some(entry => !entry.removed) };
    return result;
  } catch (error) { failure = error; throw error; }
  finally {
    const errors = lease.release();
    if (result) {
      // Closing native exclusion can remove its rollback journal. Observe the
      // remaining metadata afterwards; a late observation failure cannot erase
      // completed cleanup or manufacture a byte count from the earlier state.
      try { result.remainingBytes = retainedPayloadBytes + detailMetadataBytes(profile, context); }
      catch (error) { errors.push(cleanupError(error, 'observe-detail-bytes')); }
      if (errors.length) result.cleanupErrors = errors;
    } else appendCleanup(failure, errors);
  }
}
