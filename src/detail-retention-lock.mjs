import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { requireValue } from './errors.mjs';
import { noSymlinkPath, checkPathIdentities } from './paths.mjs';
import { requireExecutionBudget } from './execution-context.mjs';

// One two-page database plus its rollback journal. This reserved headroom is
// counted before publication; it is not additional capacity beyond 256 MiB.
export const DETAIL_METADATA_BUDGET = 64 * 1024;
const APPLICATION_ID = 0x56445431;
const DATABASE = 'details-retention.sqlite';
const UUID = /^[0-9a-f-]{36}$/;

function paths(profile) {
  const file = path.join(profile.root, '.nomera-shift', DATABASE);
  return [file, file + '-journal', file + '-wal', file + '-shm'];
}

export function needsDetailMetadataInitialization(profile, context) {
  const [file] = paths(profile);
  noSymlinkPath(profile.root, file, { finalMayBeMissing: true }, { operationContext: context });
  requireExecutionBudget(context);
  try {
    const stat = fs.lstatSync(file);
    requireExecutionBudget(context);
    return stat.size === 0;
  } catch (error) { if (error.code === 'ENOENT') return true; throw error; }
}

export function detailMetadataBytes(profile, context) {
  let bytes = 0;
  for (const file of paths(profile)) {
    try { noSymlinkPath(profile.root, file, { finalMayBeMissing: true }, { operationContext: context }); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    requireExecutionBudget(context);
    let stat;
    try { stat = fs.lstatSync(file); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    requireExecutionBudget(context);
    requireValue(stat.isFile() && !stat.isSymbolicLink(), 'DETAIL_STORAGE_INVALID',
      'Temporary detail metadata must be a plain file.');
    bytes += stat.size;
  }
  requireValue(bytes <= DETAIL_METADATA_BUDGET, 'DETAIL_STORAGE_INVALID',
    'Temporary detail metadata exceeds its reserved size.');
  return bytes;
}

// SQLite owns the operating-system exclusion: a killed client releases it.
// This database contains an invalidation epoch and an advisory byte ledger,
// never tasks or detail paths. EXCLUSIVE mode keeps exclusion across the
// epoch commit until close.
//
// The ledger lets an ordinary publication skip a full directory inventory in
// every new process. It is trusted only when its epoch equals the epoch this
// lease acquired AND the caller's directory signature still matches. Every
// mutation first commits a new epoch (advance), so a client that dies before
// recording leaves a ledger that no later client accepts.
function parseLedger(text) {
  if (typeof text !== 'string' || text.length > 2048) return null;
  let value;
  try { value = JSON.parse(text); } catch { return null; }
  const valid = value !== null && typeof value === 'object' && value.v === 1
    && typeof value.epoch === 'string' && UUID.test(value.epoch)
    && typeof value.signature === 'string' && value.signature.length > 0 && value.signature.length <= 1024
    && Number.isSafeInteger(value.bytes) && value.bytes >= 0
    && typeof value.hasAuxiliaries === 'boolean'
    && (value.legacyNewestMs === null || (Number.isFinite(value.legacyNewestMs) && value.legacyNewestMs >= 0));
  return valid ? { v: 1, epoch: value.epoch, signature: value.signature, bytes: value.bytes,
    legacyNewestMs: value.legacyNewestMs, hasAuxiliaries: value.hasAuxiliaries } : null;
}

function tryLockDetails(profile, context) {
  const [file] = paths(profile), runtime = { operationContext: context };
  const identities = noSymlinkPath(profile.root, file, { finalMayBeMissing: true }, runtime);
  detailMetadataBytes(profile, context);
  let database, transaction = false;
  const release = () => {
    const errors = [];
    if (!database) return errors;
    if (transaction) {
      try { database.exec('ROLLBACK'); }
      catch (error) { errors.push({ phase: 'rollback-detail-lock', code: error.code ?? 'IO_ERROR', message: error.message }); }
    }
    try { database.close(); }
    catch (error) { errors.push({ phase: 'close-detail-lock', code: error.code ?? 'IO_ERROR', message: error.message }); }
    database = null;
    return errors;
  };
  const exec = sql => {
    requireExecutionBudget(context);
    database.exec(sql);
    requireExecutionBudget(context);
  };
  const one = sql => {
    requireExecutionBudget(context);
    const value = database.prepare(sql).get();
    requireExecutionBudget(context);
    return value;
  };
  try {
    requireExecutionBudget(context);
    database = new DatabaseSync(file, { timeout: 0, allowExtension: false });
    requireExecutionBudget(context);
    checkPathIdentities(identities, runtime);
    exec('PRAGMA locking_mode=EXCLUSIVE');
    // Acquire the writer before any schema-reading PRAGMA: EXCLUSIVE mode
    // would otherwise retain a shared read lock while two clients upgrade.
    exec('BEGIN EXCLUSIVE');
    transaction = true;
    requireValue(one('PRAGMA journal_mode').journal_mode === 'delete', 'DETAIL_STORAGE_INVALID',
      'Temporary detail metadata requires rollback journaling.');
    requireValue(one('PRAGMA page_size').page_size === 4096, 'DETAIL_STORAGE_INVALID',
      'Temporary detail metadata has an unsupported page size.');
    const applicationId = one('PRAGMA application_id').application_id;
    const pageCount = one('PRAGMA page_count').page_count;
    const initialized = applicationId === APPLICATION_ID;
    requireValue((initialized && pageCount <= 2) || (applicationId === 0 && pageCount <= 1
      && one('SELECT COUNT(*) AS count FROM sqlite_schema').count === 0),
      'DETAIL_STORAGE_INVALID', 'Temporary detail metadata has an unsupported identity.');
    const state = initialized ? one('SELECT * FROM retention_state WHERE id = 1') : null;
    const generation = state?.epoch ?? null;
    requireValue(!initialized || (typeof generation === 'string' && UUID.test(generation)),
      'DETAIL_STORAGE_INVALID', 'Temporary detail metadata has an invalid epoch.');
    // Databases created before the ledger have no ledger column; the first
    // record adds it. Older clients read only the epoch and never record, so
    // their mutations always leave a ledger with a superseded epoch.
    let ledgerColumn = initialized ? Object.hasOwn(state, 'ledger') : false;
    let advanced = false;
    return {
      initialized, generation, release,
      ledger: initialized && ledgerColumn ? parseLedger(state.ledger) : null,
      advance() {
        const epoch = randomUUID();
        if (!initialized) {
          exec('CREATE TABLE retention_state (id INTEGER PRIMARY KEY CHECK(id = 1), epoch TEXT NOT NULL, ledger TEXT)');
          ledgerColumn = true;
          exec('PRAGMA application_id=' + APPLICATION_ID);
          requireExecutionBudget(context);
          database.prepare('INSERT INTO retention_state (id, epoch) VALUES (1, ?)').run(epoch);
        } else {
          requireExecutionBudget(context);
          database.prepare('UPDATE retention_state SET epoch = ? WHERE id = 1').run(epoch);
        }
        requireExecutionBudget(context);
        // Commit invalidation BEFORE mutating payloads. If this client then
        // exits, another client's old inventory cannot still match its epoch.
        database.exec('COMMIT');
        transaction = false;
        advanced = true;
        requireExecutionBudget(context);
        detailMetadataBytes(profile, context);
        return epoch;
      },
      // Record the observed state after this lease's mutation. Only valid
      // after advance(); the recorded epoch must be the one advance returned.
      record(ledger) {
        requireValue(advanced && database && !transaction, 'DETAIL_STORAGE_INVALID',
          'The detail ledger can be recorded only after the epoch advanced.');
        const text = JSON.stringify(ledger);
        requireValue(parseLedger(text) !== null, 'DETAIL_STORAGE_INVALID', 'The detail ledger is invalid.');
        exec('BEGIN EXCLUSIVE');
        transaction = true;
        if (!ledgerColumn) exec('ALTER TABLE retention_state ADD COLUMN ledger TEXT');
        requireExecutionBudget(context);
        const changed = database.prepare('UPDATE retention_state SET ledger = ? WHERE id = 1 AND epoch = ?')
          .run(text, ledger.epoch).changes;
        requireValue(changed === 1, 'DETAIL_STORAGE_INVALID', 'The detail ledger epoch is not current.');
        requireExecutionBudget(context);
        database.exec('COMMIT');
        transaction = false;
        ledgerColumn = true;
        requireExecutionBudget(context);
        detailMetadataBytes(profile, context);
      },
    };
  } catch (error) {
    const errors = release();
    try { if (errors.length && error instanceof Error) error.cleanupErrors = [...(error.cleanupErrors ?? []), ...errors]; }
    catch { /* Retain the original failure. */ }
    throw error;
  }
}

const lockWait = new Int32Array(new SharedArrayBuffer(4));
export function lockDetails(profile, context) {
  for (;;) {
    requireExecutionBudget(context);
    try { return tryLockDetails(profile, context); }
    catch (error) {
      // Multiple EXCLUSIVE contenders may each retain a shared lock during
      // SQLite's busy wait. Close an unsuccessful acquisition completely
      // before retrying, so contenders cannot prevent each other's upgrade.
      if (error.errcode !== 5 || error.cleanupErrors?.length) throw error;
      Atomics.wait(lockWait, 0, 0, Math.min(5, requireExecutionBudget(context)));
    }
  }
}
