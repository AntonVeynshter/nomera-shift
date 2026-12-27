import { observeTask, nextSignals } from './workers/stall-samples.mjs';
import { createRequire } from 'node:module';
import { editions, heads, journal, stopped, writeEntry } from './workers/directive-view.mjs';
import { guardFileLease, nativeFileChange } from './workers/file-state.mjs';
import { commitReview, manifest, matchesSubmission, readProof } from './workers/review-authority.mjs';
import { guardResourceLease, nativeQueueChange, personalQueue, queueBlocks } from './workers/queue-state.mjs';
import { deliveries } from './workers/addresses.mjs';
import fs from 'node:fs';
import { dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteWriterAdmission } from './sqlite-writer-admission.mjs';
import { createAdmission } from './sqlite-g/admission.mjs';
import { createExecutionContext, remainingExecutionMs, requireExecutionBudget } from './execution-context.mjs';
import {
  initializeProjection, requireProjection, writeTaskProjection, readInventoryPage, readPolicyTasks,
} from './sqlite-projection.mjs';
import {
  prepareTaskRecord, writeTaskRecord, createTaskRecordStorage, readTaskRecords, readAllTaskRecords,
} from './sqlite-task-records.mjs';
import { readSqliteTaskHistoryPage } from './sqlite-history.mjs';
import { assertSqliteInventorySnapshot } from './sqlite-inventory.mjs';
import { encodeSqlString, decodeSqlString, SQL_STRING_CODEC_KEY, SQL_STRING_CODEC_VERSION } from './sqlite-utf8-strings.mjs';
import { decodeSqlString as decodeLegacySqlString, SQL_STRING_CODEC_VERSION as LEGACY_CODEC_VERSION } from './sqlite-strings.mjs';
import { prepareGrowthImport, shortReceiptFromLegacy } from './sqlite-growth-import.mjs';
import { digestImportedJson } from './sqlite-import-digest.mjs';
import { normalizeProjectOwnerReceiptEvidence } from './sqlite-short-receipt.mjs';
import { enrichTechnicalReviewRecord } from './technical-review-binding.mjs';
import {
  createRequestStorage, prepareRequestRecord, writePreparedRequest, readRequestEvidence,
  readReceiptMaintenanceEligibility, claimReceiptMaintenance, deleteExpiredReceiptBatch, reclaimReceiptPages,
  releaseReceiptMaintenance, handoffReceiptMaintenance, readRequestEvent,
} from './sqlite-request-records.mjs';
import {
  createRolePolicyStorage, readRolePolicyRows, writeRolePolicyChanges, ROLE_POLICY_HEADER_KEY,
} from './sqlite-role-policy.mjs';

const FORMAT = 'shift.sqlite-export.v5';
const SCHEMA_VERSION = '7';
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
// Keep retry waiting in the budget-checked backoff below.
// Native writer admission does not request an additional busy wait.
const BUSY_SLICE_MS = 0;
const backoffWord = new Int32Array(new SharedArrayBuffer(4));
const sha256 = text => createHash('sha256').update(text).digest('hex');
const nextRevision = value => (BigInt(value) + 1n).toString();
const schema = [
  'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  'CREATE TABLE tasks (id TEXT PRIMARY KEY, native_revision TEXT NOT NULL, json TEXT NOT NULL)',
  'CREATE TABLE resources (id TEXT PRIMARY KEY, native_revision TEXT NOT NULL, json TEXT NOT NULL)',
].join(';\n') + ';';

function defaultError(code, message, details = {}) {
  throw Object.assign(new Error(message), { code, details });
}

// Encode all payload fields before writer admission. Binding one top-level
// numeric field later preserves field order and never rewrites nested content.
function sequenceJSONParts(json, field) {
  if (typeof json !== 'string') return null;
  const value = JSON.parse(json);
  if (!record(value)) return null;
  const keys = Object.keys(value), index = keys.indexOf(field);
  const encode = selected => selected.map(key => `${JSON.stringify(key)}:${JSON.stringify(value[key])}`).join(',');
  const before = encode(index < 0 ? keys : keys.slice(0, index));
  const after = encode(index < 0 ? [] : keys.slice(index + 1));
  return {
    prefix: `{${before ? `${before},` : ''}${JSON.stringify(field)}:`,
    suffix: `${after ? `,${after}` : ''}}`,
  };
}

/**
 * In-process SQLite persistence for the existing Store policy.
 * Inputs come from trusted application adapters. External observations happen
 * before the writer lock; transaction(work) can hold the pure fallback plan.
 * Each public operation shares one M12 budget, including nested pure planning.
 * Optional G admission queues writers without moving SQLite or domain callbacks.
 * Callback retry and implicit migration are not used.
 */
export function createSqliteClient({
  dbPath, projectId, error = defaultError, readOnly = false, now = Date.now, cleanupDetails, writeAdmission,
}) {
  let db = null;
  const revisionReadStatements = new Map();
  const writeStatements = new Map();
  let metadataReadStatement = null;
  let identityTableStatement = null;
  let autoVacuumStatement = null;
  let metadataWriteStatement = null;
  let busyTimeout = null;
  let closed = false;
  let active = null;
  let writerAdmission = null;
  let gAdmission = null, gHeld = null, gUnsettled = null, gObservation = null;
  let gUnsettledToken = null;
  let ownedCloseSerial = 0;
  let discardedCancellation = null;
  let maintenanceClaim = null;
  let maintenanceRunning = false;
  let nextMaintenanceCheckMs = 0;
  let maintenanceObservation = null;
  let lastMaintenanceClockMs = null;
  const fail = error;
  // An instant outside the Date range has no UTC spelling. Refuse it as a clock
  // error before any lookup instead of letting toISOString throw a bare RangeError.
  const utcNow = () => {
    const date = new Date(now());
    if (Number.isNaN(date.getTime())) fail('CLOCK_ERROR', 'The store clock returned an invalid timestamp.');
    return date.toISOString();
  };
  if (cleanupDetails !== undefined && typeof cleanupDetails !== 'function') {
    fail('INVALID_INPUT', 'cleanupDetails must be a synchronous function.', { field: 'cleanupDetails' });
  }
  if (writeAdmission !== undefined) {
    if (!record(writeAdmission) || writeAdmission.strategy !== 'g'
        || Object.keys(writeAdmission).some(key => !['strategy', 'transport'].includes(key))
        || !record(writeAdmission.transport)
        || Object.keys(writeAdmission.transport).some(key =>
          !['endpoint', 'scope', 'queueDirectory', 'markerPath', 'launch'].includes(key))) {
      fail('INVALID_INPUT', 'writeAdmission requires strategy g and its exact transport configuration.',
        { field: 'writeAdmission' });
    }
    try {
      // Construction validates only. createAdmission starts no Worker or filesystem work.
      gAdmission = createAdmission(writeAdmission.transport);
    } catch (cause) {
      fail('INVALID_INPUT', 'The G writer-admission transport is invalid.',
        { field: 'writeAdmission.transport', causeCode: cause?.code ?? null });
    }
  }
  // Invalid UTF-8 identity must fail before creating a destination or parent.
  encodeSqlString(projectId, { field: 'projectId', error: fail });

  function cleanupFailureSummary(cause) {
    if (cause === null || cause === undefined) return null;
    try {
      return {
        name: typeof cause?.name === 'string' ? cause.name : null,
        code: typeof cause?.code === 'string' ? cause.code : null,
        message: typeof cause?.message === 'string' ? cause.message
          : typeof cause === 'string' ? cause : null,
        errcode: Number.isSafeInteger(cause?.errcode) ? cause.errcode : null,
      };
    } catch { return { name: null, code: null, message: 'Unreadable cleanup error.', errcode: null }; }
  }

  function cancellationSummary(outcome) {
    const summary = { ...outcome };
    for (const key of ['error', 'rollbackError', 'autoRollbackCause']) {
      summary[key] = cleanupFailureSummary(outcome[key]);
    }
    if (outcome.connectionDiscard) {
      summary.connectionDiscard = {
        ...outcome.connectionDiscard, error: cleanupFailureSummary(outcome.connectionDiscard.error),
      };
    }
    return summary;
  }

  function retainCancellation(primary, outcome) {
    // An immutable or primitive primary keeps its exact identity. Its cleanup
    // record is still retained by the quarantined client for a later caller.
    try { Object.defineProperty(primary, 'admissionCleanup', { value: outcome, configurable: true }); } catch {}
    try {
      Object.defineProperty(primary, 'details', {
        value: { ...(record(primary?.details) ? primary.details : {}), admissionCleanup: cancellationSummary(outcome) },
        writable: true, configurable: true, enumerable: true,
      });
    } catch {}
  }

  function nativeConnectionState() {
    let open = null, transaction = null;
    try { open = db ? db.isOpen : false; } catch {}
    try { transaction = db ? db.isTransaction : false; } catch {}
    return { open, transaction };
  }

  function closeOwnedDatabase() {
    if (gHeld) gHeld.nativeStarted = true;
    db.close();
    // For this private client's resource inventory, Node v24.22.3 finalizes
    // every ordinary prepare() statement before close_v2. Record only return,
    // never infer this terminal from isOpen=false following a thrown close.
    if (gAdmission) ownedCloseSerial++;
  }

  function discardCancelledConnection(cancellation) {
    // Domain rollback is already proven. This one native close is cleanup,
    // not another SQL transaction, receipt lookup, retry or operation budget.
    const before = nativeConnectionState();
    const outcome = {
      ...cancellation,
      connectionDiscard: {
        attempted: true, closed: false, error: null,
        nativeOpenBefore: before.open, nativeTransactionBefore: before.transaction,
        nativeOpenAfter: null, nativeTransactionAfter: null,
      },
    };
    discardedCancellation = outcome; // Block reuse even if native close fails.
    revisionReadStatements.clear();
    writeStatements.clear();
    metadataReadStatement = null;
    identityTableStatement = null;
    autoVacuumStatement = null;
    metadataWriteStatement = null;
    busyTimeout = null;
    try {
      closeOwnedDatabase();
      outcome.connectionDiscard.closed = true;
    } catch (cause) { outcome.connectionDiscard.error = cause; }
    const after = nativeConnectionState();
    outcome.connectionDiscard.nativeOpenAfter = after.open;
    outcome.connectionDiscard.nativeTransactionAfter = after.transaction;
    // An observed closed native handle also resolves a lost close reply.
    if (after.open === false) outcome.connectionDiscard.closed = true;
    if (outcome.connectionDiscard.closed) {
      db = null;
      closed = true;
    }
    return outcome;
  }

  function refreshWriterSettlement() {
    const transport = gAdmission?.inspect() ?? null;
    if (gUnsettled && !gHeld && transport?.localSettled && !transport.pending
        && !transport.retired && !transport.closed && !transport.workerExitObserved && !transport.workerError) {
      // This already released token only re-reads its original control block.
      // No SQL, cleanup retry, new request or replacement budget is started.
      const settlement = gUnsettledToken.release();
      if (settlement.localSettled) {
        gUnsettled = null; gUnsettledToken = null;
        gObservation = { ...gObservation, phase: 'settled', settlement };
      }
    }
    return transport;
  }

  function writeAdmissionStatus() {
    const transport = refreshWriterSettlement();
    return {
      strategy: gAdmission ? 'g' : 'current', readOnly,
      transport,
      held: gHeld ? { kind: gHeld.kind, operationId: gHeld.token.operationId,
        effect: gHeld.effect, writerReleased: false, nativeStarted: gHeld.nativeStarted,
        closeSerialAtAcquire: gHeld.closeSerial } : null,
      unsettled: gUnsettled, last: gObservation,
    };
  }

  function acquireWriterTurn(control, kind) {
    if (!gAdmission || readOnly) return null;
    if (closed) fail('STORE_CLOSED', 'This store handle has been closed.');
    refreshWriterSettlement();
    if (gHeld || gUnsettled) {
      fail('G_HANDLE_RETIRED', 'A previous G writer or its transport cleanup remains unresolved.',
        { writeAdmission: writeAdmissionStatus() });
    }
    try {
      const token = gAdmission.acquire(control.operationContext);
      gHeld = { token, kind, effect: 'not-committed', nativeStarted: false, closeSerial: ownedCloseSerial };
      gObservation = { kind, phase: 'acquired', operationId: token.operationId, route: token.route };
      return gHeld;
    } catch (cause) {
      gObservation = { kind, phase: 'admission-refused', error: cleanupFailureSummary(cause),
        transport: gAdmission.inspect() };
      if (cause?.code === 'G_DEADLINE') {
        fail('RUN_DEADLINE_EXCEEDED', 'The original operation budget expired during writer admission.',
          { access: 'write', phase: kind, admissionCode: cause.code });
      }
      throw cause;
    }
  }

  function finishWriterTurn(turn, { effect, writerReleased, evidence }) {
    if (!turn) return;
    turn.effect = effect;
    if (!writerReleased) {
      // Native ownership is still possible. Only an explicit native close may
      // resolve this retained turn; a later operation cannot borrow it.
      gObservation = { kind: turn.kind, phase: 'native-unconfirmed',
        operationId: turn.token.operationId, effect, writerReleased: false, evidence };
      return;
    }
    let settlement;
    try { settlement = turn.token.release({ effect, writerReleased: true }); }
    catch (cause) {
      settlement = { effect, writerReleased: true, localSettled: false,
        errorCode: 'SETTLEMENT_UNCONFIRMED', error: cleanupFailureSummary(cause) };
    }
    gHeld = null;
    if (settlement?.localSettled !== true) {
      gUnsettled = settlement; gUnsettledToken = turn.token;
    }
    gObservation = { kind: turn.kind, phase: settlement?.localSettled === true ? 'settled' : 'transport-unsettled',
      evidence, settlement };
    // A returned native COMMIT or the original domain error remains primary.
  }

  function operation(options = {}, allowExpiredReceipt = false) {
    const operationContext = active?.operationContext ?? createExecutionContext(options);
    if (allowExpiredReceipt) remainingExecutionMs(operationContext);
    else requireExecutionBudget(operationContext);
    return { operationContext, allowExpiredReceipt };
  }

  function setBusyTimeout(timeout) {
    if (busyTimeout === timeout) return;
    // A native setter can change the connection before reporting a failure.
    busyTimeout = null;
    if (gHeld) gHeld.nativeStarted = true;
    db.exec(`PRAGMA busy_timeout = ${timeout}`);
    busyTimeout = timeout;
  }

  function sqlBudget(control, maximum = 60000) {
    const timeout = control.allowExpiredReceipt
      ? 0 : Math.min(maximum, requireExecutionBudget(control.operationContext));
    setBusyTimeout(timeout);
    return timeout;
  }

  function open(create, control, heldWriterTurn = null) {
    if (gHeld && gHeld !== heldWriterTurn) {
      fail('STORE_CLOSED', 'This SQLite connection retains an unconfirmed native writer; close it explicitly.',
        { writeAdmission: writeAdmissionStatus() });
    }
    if (discardedCancellation) fail('STORE_CLOSED', 'This SQLite connection cannot be reused after failed writer cancellation.', {
      admissionCleanup: cancellationSummary(discardedCancellation),
    });
    if (closed) fail('STORE_CLOSED', 'This store handle has been closed.');
    if (db) return db;
    if (control.allowExpiredReceipt) {
      fail('BACKEND_ERROR', 'Receipt recovery requires the existing SQLite connection.');
    }
    requireExecutionBudget(control.operationContext);
    let exists = false;
    try {
      const stat = fs.statSync(dbPath);
      if (stat.isDirectory()) fail('MIGRATION_REQUIRED', 'Import the legacy store into a SQLite file first.');
      exists = true;
    } catch (cause) {
      if (cause.code !== 'ENOENT') throw cause;
    }
    if (!exists && !create) fail('NOT_INITIALIZED', 'The SQLite authority does not exist.');
    if (create && readOnly) fail('READ_ONLY', 'This client cannot initialize or change storage.');
    // A write transaction holds this turn across opening and its native writer.
    // A writable read's first persistent opening instead owns a separate turn.
    const openingTurn = !heldWriterTurn ? acquireWriterTurn(control, 'open') : null;
    let openingReturned = false, nativeOpenAttempted = false;
    try {
      if (create) {
        requireExecutionBudget(control.operationContext);
        fs.mkdirSync(dirname(dbPath), { recursive: true });
      }
      busyTimeout = null;
      revisionReadStatements.clear();
      writeStatements.clear();
      metadataReadStatement = null;
      identityTableStatement = null;
      autoVacuumStatement = null;
      metadataWriteStatement = null;
      const timeout = requireExecutionBudget(control.operationContext);
      nativeOpenAttempted = true;
      const nativeTurn = heldWriterTurn ?? openingTurn;
      if (nativeTurn) nativeTurn.nativeStarted = true;
      db = new DatabaseSync(dbPath, { readOnly, timeout, allowExtension: false });
      sqlBudget(control);
      db.exec('PRAGMA foreign_keys = ON;');
      if (!readOnly) {
        // Verify an existing authority before changing its persistent journal mode.
        sqlBudget(control);
        const objects = schemaObjects(control);
        if (objects.length) {
          if (!objects.some(row => row.name === 'meta' && row.type === 'table')) {
            fail('UNRELATED_DIRECTORY', 'The SQLite file contains unrelated schema objects.');
          }
          identity(control);
        } else if (!create) {
          fail('NOT_INITIALIZED', 'The SQLite authority has not been initialized.');
        } else {
          // Set before any table or WAL exists; old authorities never enter here.
          sqlBudget(control);
          db.exec('PRAGMA auto_vacuum = INCREMENTAL;');
        }
        sqlBudget(control);
        const mode = db.prepare('PRAGMA journal_mode').get().journal_mode;
        if (mode !== 'wal') {
          sqlBudget(control);
          if (db.prepare('PRAGMA journal_mode = WAL').get().journal_mode !== 'wal') {
            fail('BACKEND_ERROR', 'SQLite could not enable WAL journaling.');
          }
        }
        sqlBudget(control);
        db.exec('PRAGMA synchronous = FULL;');
      }
      openingReturned = true;
      return db;
    } catch (cause) {
      busyTimeout = null;
      revisionReadStatements.clear();
      writeStatements.clear();
      metadataReadStatement = null;
      identityTableStatement = null;
      autoVacuumStatement = null;
      metadataWriteStatement = null;
      try { if (db) { closeOwnedDatabase(); db = null; } }
      catch (cleanupError) { cause.cleanupError = cleanupError; }
      throw cause;
    } finally {
      if (openingTurn) {
        const native = nativeConnectionState();
        finishWriterTurn(openingTurn, {
          effect: openingReturned ? 'committed' : nativeOpenAttempted ? 'uncertain' : 'not-committed',
          writerReleased: !openingTurn.nativeStarted || ownedCloseSerial > openingTurn.closeSerial
            || (openingReturned && native.transaction === false),
          evidence: { kind: openingReturned ? 'opening-statements-returned' : 'opening-terminal-error',
            nativeStarted: openingTurn.nativeStarted, successfulOwnedClose: ownedCloseSerial > openingTurn.closeSerial, native },
        });
      }
    }
  }

  function metadata(key) {
    // Only the original read transaction has an immutable metadata snapshot.
    // Writers, including nested reads, must observe their own metadata changes.
    const values = active?.write === false
      ? (active.rawMetadataValues ??= new Map()) : null;
    if (values?.has(key)) return values.get(key);
    // Share compilation with admission before active is installed, not values.
    const statement = metadataReadStatement ??= db.prepare('SELECT value FROM meta WHERE key=?');
    let value;
    try { value = statement.get(key)?.value; }
    catch (cause) {
      metadataReadStatement = null;
      throw cause;
    }
    values?.set(key, value);
    return value;
  }

  function putMetadata(key, value) {
    // Reuse compilation only; every write binds and runs the current values.
    const statement = metadataWriteStatement ??= db.prepare(
      'INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
    try { statement.run(key, value); }
    catch (cause) {
      metadataWriteStatement = null;
      throw cause;
    }
  }

  function schemaObjects(control = active) {
    sqlBudget(control);
    // GLOB's underscore is literal; legal names such as sqliteXreport are not internal.
    return db.prepare("SELECT name,type FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*'").all();
  }

  function identity(control = active) {
    sqlBudget(control);
    if (control === active && active?.identityAdmitted) return;
    let found;
    try {
      identityTableStatement ??= db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='meta'");
      found = identityTableStatement.get();
    } catch (cause) {
      identityTableStatement = null;
      throw cause;
    }
    if (!found) {
      if (schemaObjects(control).length) fail('UNRELATED_DIRECTORY', 'The SQLite file contains unrelated schema objects.');
      fail('NOT_INITIALIZED', 'The SQLite authority has not been initialized.');
    }
    sqlBudget(control);
    const version = metadata('schemaVersion');
    if (['1', '2', '3', '4'].includes(version)) {
      const legacyCodec = metadata(SQL_STRING_CODEC_KEY);
      const originalProject = legacyCodec === LEGACY_CODEC_VERSION
        ? decodeLegacySqlString(metadata('projectId'), { error: fail }) : metadata('projectId');
      if (originalProject !== projectId) fail('PROJECT_MISMATCH', 'SQLite database identity differs.');
      fail('MIGRATION_REQUIRED', 'Import the original authority explicitly into a new UTF-8 SQLite file.',
        { schemaVersion: version, destinationSchema: SCHEMA_VERSION, originalRetained: true });
    }
    if (version !== SCHEMA_VERSION && !['5', '6'].includes(version)) {
      fail('NATIVE_STATE_CONFLICT', 'Unsupported SQLite schema version.');
    }
    sqlBudget(control);
    if (metadata(SQL_STRING_CODEC_KEY) !== SQL_STRING_CODEC_VERSION) {
      fail('NATIVE_STATE_CONFLICT', 'The SQLite UTF-8 codec marker is missing or unsupported.');
    }
    sqlBudget(control);
    if (decodeSqlString(metadata('projectId'), { field: 'projectId', error: fail }) !== projectId) {
      fail('PROJECT_MISMATCH', 'SQLite database identity differs.');
    }
    sqlBudget(control);
    let autoVacuum;
    try {
      autoVacuumStatement ??= db.prepare('PRAGMA auto_vacuum');
      autoVacuum = autoVacuumStatement.get().auto_vacuum;
    } catch (cause) {
      autoVacuumStatement = null;
      throw cause;
    }
    if (autoVacuum !== 2) {
      fail('NATIVE_STATE_CONFLICT', 'The SQLite authority lacks incremental page reclamation.');
    }
    if (version !== SCHEMA_VERSION && !readOnly) {
      fail('MIGRATION_REQUIRED', 'Import the original authority explicitly into a new schema-7 SQLite file.',
        { schemaVersion: version, destinationSchema: SCHEMA_VERSION, originalRetained: true });
    }
    if (version === '5') {
      // Explicit read-only legacy access must not hide owner state through normalization.
      sqlBudget(control);
      const rawHeader = metadata(ROLE_POLICY_HEADER_KEY);
      requireExecutionBudget(control.operationContext);
      if (rawHeader !== undefined) {
        let header;
        try { header = JSON.parse(rawHeader); }
        catch { fail('NATIVE_STATE_CONFLICT', 'The stored role-policy header is not valid JSON.'); }
        if (header !== null && Object.hasOwn(header, 'projectOwner')) {
          fail('NATIVE_STATE_CONFLICT', 'Schema5 cannot contain a project-owner header field.',
            { field: 'rolePolicyHeader.projectOwner', schemaVersion: version });
        }
      }
    }
    control.admittedSchemaVersion = version;
    if (active && control === active) active.identityAdmitted = true;
  }

  function taskRecordOptions(control = active) {
    return {
      error: fail,
      checkBudget: () => requireExecutionBudget(control.operationContext),
      beforeQuery: () => sqlBudget(control),
      readMetadata: metadata,
      writeStatements,
    };
  }

  function initialize() {
    active.identityAdmitted = false;
    try {
      sqlBudget(active);
      const objects = schemaObjects();
      if (objects.length) {
        if (!objects.some(row => row.name === 'meta' && row.type === 'table')) {
          fail('UNRELATED_DIRECTORY', 'The SQLite file contains unrelated schema objects.');
        }
        identity();
        return initializeProjection(db, taskRecordOptions());
      }
      db.exec(schema);
      createTaskRecordStorage(db, taskRecordOptions());
      createRequestStorage(db, taskRecordOptions());
      createRolePolicyStorage(db, taskRecordOptions());
      putMetadata('projectId', encodeSqlString(projectId, { field: 'projectId', error: fail }));
      putMetadata('ledger', JSON.stringify({ seq: 0, nativeRevision: '1' }));
      putMetadata(SQL_STRING_CODEC_KEY, SQL_STRING_CODEC_VERSION);
      initializeProjection(db, taskRecordOptions());
      // Final marker admits only the complete new destination layout.
      putMetadata('schemaVersion', SCHEMA_VERSION);
      return true;
    } finally {
      active.identityAdmitted = false;
    }
  }

  function sqliteFailure(cause, access, phase) {
    if (cause?.code === 'ERR_SQLITE_ERROR') {
      const baseCode = Number(cause.errcode) & 255;
      if (baseCode === 5 || baseCode === 6) fail('STORE_BUSY', 'SQLite could not acquire the required lock.', { access, phase });
      fail('BACKEND_ERROR', 'SQLite could not complete the operation.', { sqliteCode: cause.errcode });
    }
    throw cause;
  }

  function atomic(write, work, create, control) {
    if (write && readOnly) fail('READ_ONLY', 'This client cannot change storage.');
    if (active) {
      if (control.allowExpiredReceipt) {
        fail('STORE_REENTRANT', 'Receipt recovery must follow transaction cleanup.');
      }
      if (write && !active.write) fail('STORE_REENTRANT', 'A read transaction cannot become a mutation.');
      sqlBudget(active);
      const result = work();
      if (result && typeof result.then === 'function') fail('ASYNC_HOOK', 'SQLite transaction callbacks must be synchronous.');
      return result;
    }
    let began = false;
    let committing = false;
    let phase = 'open';
    let writerBeginNs = null, writerAcquiredNs = null;
    let ticket = null;
    let admissionControl = null;
    let gTurn = null, gReleased = false, gEffect = 'not-committed', gReleaseEvidence = null;
    try {
      if (write) gTurn = acquireWriterTurn(control, control.maintenanceKind ?? (create ? 'initialize/import' : 'transaction'));
      open(create, control, gTurn);
      phase = 'begin';
      if (write && !gAdmission && !create && control.plannedWrite) {
        // Only the Store's already prepared plan uses durable admission. The
        // general low-level transaction retains its original atomic contract.
        admissionControl = {
          operationContext: control.operationContext,
          beforeQuery: maximum => sqlBudget(control, maximum),
          checkIdentity: () => identity(control),
        };
        sqlBudget(control);
        writerAdmission ??= createSqliteWriterAdmission(db, { error: fail, setBusyTimeout });
        ticket = writerAdmission.acquire(admissionControl);
        began = true;
      } else if (write) {
        for (;;) {
          sqlBudget(control, BUSY_SLICE_MS);
          try {
            writerBeginNs = process.hrtime.bigint();
            if (gTurn) gTurn.nativeStarted = true;
            db.exec('BEGIN IMMEDIATE');
            writerAcquiredNs = process.hrtime.bigint();
            began = true;
          } catch (cause) {
            const baseCode = Number(cause?.errcode) & 255;
            if (cause?.code !== 'ERR_SQLITE_ERROR' || (baseCode !== 5 && baseCode !== 6)) throw cause;
          }
          if (began) break;
          const wait = Math.min(requireExecutionBudget(control.operationContext), 1 + Math.floor(Math.random() * 5));
          Atomics.wait(backoffWord, 0, 0, wait);
        }
      } else {
        sqlBudget(control);
        db.exec('BEGIN');
        began = true;
      }
      phase = 'work';
      // acquire() returns only after fresh identity admission in this held writer.
      active = { ...control, write, validUntilMs: null, takeoverExpiryMs: null, identityAdmitted: ticket !== null };
      // Restore the actual remaining allowance after writer admission.
      // A late successful BEGIN cannot start fresh work after expiry.
      sqlBudget(control);
      const result = work();
      if (result && typeof result.then === 'function') fail('ASYNC_HOOK', 'SQLite transaction callbacks must be synchronous.');
      if (active.validUntilMs !== null && now() >= active.validUntilMs) {
        fail('ASSIGNMENT_EXPIRED', 'The assignment expired during its transaction.');
      }
      if (active.takeoverExpiryMs !== null && now() < active.takeoverExpiryMs) {
        fail('ASSIGNMENT_NOT_EXPIRED', 'The original assignment is no longer expired during its takeover transaction.');
      }
      if (ticket) writerAdmission.complete(ticket, admissionControl);
      if (write) sqlBudget(control);
      else setBusyTimeout(0);
      committing = true;
      db.exec('COMMIT');
      began = false;
      gEffect = 'committed'; gReleased = true; gReleaseEvidence = 'commit-returned';
      if (write && control.writerTimings && writerAcquiredNs !== null) {
        const releasedNs = process.hrtime.bigint();
        control.writerTimings.push({ kind: control.maintenanceKind, committed: true,
          heldMs: Number(releasedNs - writerAcquiredNs) / 1e6,
          beginCallMs: Number(writerAcquiredNs - writerBeginNs) / 1e6,
          conservativeMs: Number(releasedNs - writerBeginNs) / 1e6 });
      }
      // COMMIT has returned: no later clock check may erase this known result.
      return result;
    } catch (cause) {
      if (committing) gEffect = 'uncertain';
      let rollbackError = null;
      let cancellationCleanup = null;
      // SQLITE_FULL may automatically roll back before COMMIT is attempted.
      // Only the observed native transaction state makes this refusal definite.
      let fullAutoRollback = false;
      if (write && began && !committing && cause?.code === 'ERR_SQLITE_ERROR' &&
          (Number(cause.errcode) & 255) === 13) {
        try { fullAutoRollback = db.isTransaction === false; } catch {}
        if (fullAutoRollback) { gReleased = true; gReleaseEvidence = 'native-auto-rollback-observed'; }
      }
      if (ticket && began && !committing) {
        const cancellation = writerAdmission.cancelDomain(ticket, { primary: cause, commitAttempted: false });
        began = !cancellation.released;
        if (!cancellation.domainRolledBack) {
          fail('COMMIT_UNCONFIRMED', 'The planned transaction could not confirm its domain rollback.', {
            indeterminate: true, phase: 'writer-cancellation', primaryError: cause,
            causeCode: cause?.code ?? null, cancellation,
          });
        }
        if (!cancellation.released) {
          cancellationCleanup = discardCancelledConnection(cancellation);
          began = !cancellationCleanup.connectionDiscard.closed;
        } else if (cancellation.error) {
          cancellationCleanup = cancellation;
        }
      } else if (began && !fullAutoRollback) {
        try {
          db.exec('ROLLBACK');
          gReleased = true; gReleaseEvidence = 'rollback-returned';
        } catch (failure) { rollbackError = failure; }
      }
      if (write && (committing || rollbackError)) {
        fail('COMMIT_UNCONFIRMED', 'SQLite did not confirm the transaction; reconcile its original request ID.', {
          indeterminate: true, causeCode: cause?.code ?? null,
          rollbackCode: rollbackError?.code ?? null,
        });
      }
      if (cause?.code === 'RUN_DEADLINE_EXCEEDED') {
        // Diagnostic enrichment cannot replace an immutable deadline primary.
        try { cause.details = { ...cause.details, access: write ? 'write' : 'read', phase }; } catch {}
      }
      try { sqliteFailure(cause, write ? 'write' : 'read', phase); }
      catch (reported) {
        if (cancellationCleanup) {
          retainCancellation(reported, cancellationCleanup);
          if (reported !== cause && cause?.code === 'ERR_SQLITE_ERROR') {
            // Keep the public SQLite classification and the actual native
            // primary independently; a cleanup report is not its replacement.
            try { Object.defineProperties(reported, {
              cause: { value: cause, configurable: true },
              primaryError: { value: cause, configurable: true },
            }); } catch {}
            try { reported.details = { ...reported.details, primaryFailure: cleanupFailureSummary(cause) }; } catch {}
          }
        }
        throw reported;
      }
    } finally {
      if (ticket) writerAdmission.forget(ticket);
      active = null;
      if (closed) writerAdmission = null;
      if (gTurn) {
        const native = nativeConnectionState();
        if (!gReleased && ownedCloseSerial > gTurn.closeSerial) {
          gReleased = true; gReleaseEvidence = 'successful-owned-close';
        } else if (!gReleased && !gTurn.nativeStarted) {
          gReleased = true; gReleaseEvidence = 'no-native-call-attempted';
        } else if (!gReleased && !began && !committing && phase === 'begin' && native.transaction === false) {
          gReleased = true; gReleaseEvidence = 'no-native-transaction-before-begin';
        }
        finishWriterTurn(gTurn, { effect: gEffect, writerReleased: gReleased,
          evidence: { kind: gReleaseEvidence, nativeStarted: gTurn.nativeStarted,
            successfulOwnedClose: ownedCloseSerial > gTurn.closeSerial, native } });
      }
    }
  }

  function transaction(work, options = {}) {
    const control = { ...operation(options), plannedWrite: options.plannedWrite === true };
    return maintainAfter(atomic(true, () => { identity(); return work(); }, false, control), control);
  }

  function readTransaction(work, options = {}) {
    const control = operation(options);
    return maintainAfter(atomic(false, () => { identity(); return work(); }, false, control), control);
  }

  function ledger() {
    let value;
    try {
      value = JSON.parse(metadata('ledger'));
    } catch (cause) {
      if (cause instanceof SyntaxError) {
        fail('BACKEND_ERROR', 'Stored SQLite ledger metadata is unreadable.', { component: 'ledger' });
      }
      throw cause;
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)
      || !Number.isSafeInteger(value.seq) || value.seq < 0
      || typeof value.nativeRevision !== 'string' || !/^-?\d+$/.test(value.nativeRevision)) {
      fail('BACKEND_ERROR', 'Stored SQLite ledger metadata is invalid.', { component: 'ledger' });
    }
    return value;
  }

  function rolePolicy(roleIds) {
    return { projectId, ...readRolePolicyRows(db, roleIds, taskRecordOptions()) };
  }

  function snapshot({ projection, fullTaskIds = [], metadataTaskId, roleIds = [] } = {}) {
    const selected = projection === 'selected';
    if (selected) requireProjection(db, taskRecordOptions());
    return {
      tasks: selected
        ? (metadataTaskId === undefined ? selectedTasks(fullTaskIds)
          : readPolicyTasks(db, { taskId: metadataTaskId }, taskRecordOptions()))
        : projection === 'policy'
          ? readPolicyTasks(db, { fullTaskIds }, taskRecordOptions())
          : readAllTaskRecords(db, taskRecordOptions()),
      resources: selected ? [] : db.prepare('SELECT id,native_revision,json FROM resources ORDER BY id').all()
        .map(row => ({ resourceId: decodeSqlString(row.id, { error: fail }), nativeRevision: row.native_revision, record: JSON.parse(row.json) })),
      ledger: ledger(),
      rolePolicy: rolePolicy(roleIds),
    };
  }

  function selectedTasks(taskIds) {
    return readTaskRecords(db, taskIds, taskRecordOptions());
  }

  function receiptDTO(receipt) {
    return receipt === null ? null : {
      requestId: receipt.requestId, digest: receipt.digest, operation: receipt.operation,
      at: receipt.at, expiresAt: receipt.expiresAt, result: receipt,
    };
  }

  function requestEvidence(requestId, expectedDigest) {
    sqlBudget(active);
    // Reuse only the schema admitted for this acquired view; receipt reads stay fresh.
    const allowProjectOwnerEvidence = active.identityAdmitted
      && active.admittedSchemaVersion === SCHEMA_VERSION;
    const evidence = readRequestEvidence(db, {
      requestId, expectedDigest, nowUtc: utcNow(),
    }, { ...taskRecordOptions(), allowProjectOwnerEvidence });
    return { ...evidence, receipt: receiptDTO(evidence.receipt) };
  }

  function previousCommitted(receipt) {
    const evidence = requestEvidence(receipt.requestId, receipt.digest);
    if (evidence.receipt) {
      return { result: evidence.receipt.result, replayed: true, receipt: evidence.receipt };
    }
    if (evidence.committed) {
      const committed = evidence.committed;
      let currentRevision = null;
      if (committed.target.kind === 'task') {
        const row = db.prepare('SELECT json FROM tasks WHERE id=?').get(
          encodeSqlString(committed.target.id, { field: 'taskId', error: fail }));
        if (row) currentRevision = JSON.parse(row.json).revision;
      } else {
        currentRevision = rolePolicy([]).header?.revision ?? null;
      }
      fail('ALREADY_COMMITTED', 'The original request is committed; its historical receipt has expired.',
        { requestId: receipt.requestId, committed, currentRevision, replayed: false });
    }
    return null;
  }

  function prepareReceipt(receipt, event, reserveEventSequence, control) {
    if (sha256(receipt.requestCanonical) !== receipt.digest) {
      fail('INVALID_INPUT', 'The request digest does not match its original intent.');
    }
    const request = JSON.parse(receipt.requestCanonical);
    let result = receipt.result?.target && receipt.result?.digest
      ? receipt.result : shortReceiptFromLegacy({ receipt, event, projectId,
        checkBudget: () => requireExecutionBudget(control.operationContext),
        error: (code, message, details) => fail(
          ['LEGACY_EXPORT_INVALID', 'MIGRATION_EVIDENCE_MISSING'].includes(code) ? 'INVALID_INPUT' : code, message, details),
      });
    const hasOwner = record(request) && Object.hasOwn(request, 'projectOwner');
    const suppliedOwner = Object.hasOwn(result, 'projectOwner');
    if (hasOwner) {
      // The Store authenticates the proof; native retention binds only its
      // already captured, digest-covered evidence to this exact request.
      const projectOwner = normalizeProjectOwnerReceiptEvidence(request.projectOwner);
      if (suppliedOwner) {
        const supplied = normalizeProjectOwnerReceiptEvidence(result.projectOwner);
        for (const key of Object.keys(projectOwner)) {
          if (supplied[key] !== projectOwner[key]) {
            fail('INVALID_INPUT', 'The receipt owner evidence differs from the original mutation intent.',
              { field: 'projectOwner.' + key });
          }
        }
      }
      result = { ...result, projectOwner };
    } else if (suppliedOwner) {
      fail('INVALID_INPUT', 'Owner receipt evidence requires its original canonical request metadata.',
        { field: 'projectOwner' });
    }
    const prepared = prepareRequestRecord(result, event, { reserveEventSequence });
    const short = prepared.receipt;
    if (short.requestId !== receipt.requestId || short.digest !== receipt.digest ||
        short.operation !== receipt.operation || short.at !== receipt.at ||
        short.projectId !== projectId || request.projectId !== projectId ||
        request.operation !== receipt.operation || short.actorId !== request.actor?.sessionUuid) {
      fail('INVALID_INPUT', 'The short receipt and original mutation intent disagree.');
    }
    return { prepared, request };
  }

  function checkRecord(table, id, expected, includeJSON = false) {
    // Keep JSON target reads separate; every CAS still reads the current row.
    const cacheable = !includeJSON && (table === 'tasks' || table === 'resources');
    let statement = cacheable ? revisionReadStatements.get(table) : undefined;
    if (statement === undefined) {
      statement = db.prepare(`SELECT native_revision${includeJSON ? ',json' : ''} FROM ${table} WHERE id=?`);
      if (cacheable) revisionReadStatements.set(table, statement);
    }
    let row;
    try { row = statement.get(encodeSqlString(id)); }
    catch (cause) {
      if (cacheable) revisionReadStatements.delete(table);
      throw cause;
    }
    if (expected === null ? !!row : !row || row.native_revision !== expected) {
      fail('CAS_CONFLICT', 'The stored revision changed.', { id });
    }
    return row;
  }

  function writeRecord(table, id, revision, json) {
    db.prepare(`INSERT INTO ${table}(id,native_revision,json) VALUES (?,?,?)
      ON CONFLICT(id) DO UPDATE SET native_revision=excluded.native_revision,json=excluded.json`)
      .run(encodeSqlString(id), revision, json);
  }

  function checkPolicyRevision(expectedPolicyRevision) {
    if (expectedPolicyRevision !== null &&
      (!Number.isSafeInteger(expectedPolicyRevision) || expectedPolicyRevision <= 0)) {
      fail('ROLE_POLICY_REVISION_REQUIRED', 'Supply the observed policy revision, or explicit null for unknown.');
    }
    const actualPolicyRevision = rolePolicy([]).header?.revision ?? null;
    if (actualPolicyRevision !== expectedPolicyRevision) {
      fail('ROLE_POLICY_REVISION_CONFLICT', 'The effective role policy changed since it was observed.',
        { expectedPolicyRevision, actualPolicyRevision });
    }
  }

  function retainLeaseDeadline(validUntilMs) {
    if (validUntilMs == null) return;
    if (!Number.isSafeInteger(validUntilMs) || validUntilMs < 0) {
      fail('INVALID_INPUT', 'The lease deadline must be a non-negative safe integer.', { field: 'validUntilMs' });
    }
    if (now() >= validUntilMs) fail('ASSIGNMENT_EXPIRED', 'The assignment expired before its transaction.');
    active.validUntilMs = active.validUntilMs === null ? validUntilMs : Math.min(active.validUntilMs, validUntilMs);
  }

  function retainTakeoverExpiry(takeoverExpiryMs) {
    if (takeoverExpiryMs == null) return;
    if (!Number.isSafeInteger(takeoverExpiryMs)) {
      fail('INVALID_INPUT', 'The takeover expiry must be a safe integer.', { field: 'takeoverExpiryMs' });
    }
    if (now() < takeoverExpiryMs) {
      fail('ASSIGNMENT_NOT_EXPIRED', 'The original assignment is no longer expired before its takeover transaction.');
    }
    active.takeoverExpiryMs = active.takeoverExpiryMs === null ? takeoverExpiryMs : Math.max(active.takeoverExpiryMs, takeoverExpiryMs);
  }

  function prepareCommitInput(input, control) {
    const { expectedLedger, receipt, validUntilMs, takeoverExpiryMs } = input;
    let { target, event } = input;
    const eventless = event === null;
    if ((receipt.operation === 'renew') !== eventless) {
      fail('INVALID_INPUT', 'Renewal commits must be eventless; other task mutations require an event.');
    }
    if (receipt.operation === 'technical_review') {
      const review = enrichTechnicalReviewRecord({
        receipt: { ...receipt, result: { task: target.task, eventSeq: event.seq, requestId: receipt.requestId } },
        event, projectId,
      });
      target = { ...target, task: { ...target.task, currentTechnicalReview: review } };
      event = { ...event, details: { ...event.details, technicalReview: review } };
    }
    let preparedTask, metadataError, metadataRejected = false;
    try {
      preparedTask = prepareTaskRecord(target.task, {
        error: (code, message, details) => {
          if (code !== 'INVALID_INPUT' || details?.field !== 'task.metadata') fail(code, message, details);
          try { fail(code, message, details); }
          catch (cause) { metadataRejected = true; metadataError = cause; throw cause; }
        },
        checkBudget: () => requireExecutionBudget(control.operationContext),
      });
    } catch (cause) {
      if (!metadataRejected || cause !== metadataError) throw cause;
    }
    const allocateEventSequence = !eventless && input.allocateEventSequence === true;
    // Store grants this only when every observation is independently fenced.
    // A renewal keeps the fresh ledger sequence and never allocates an event.
    const allowIndependentLedgerAdvance = eventless && input.allowIndependentLedgerAdvance === true;
    const { prepared, request } = prepareReceipt(receipt, event, allocateEventSequence, control);
    const short = prepared.receipt;
    if (target.task.id !== target.id || short.target.kind !== 'task' ||
        short.target.id !== target.id || short.revision !== target.task.revision ||
        (!eventless && (event.taskId !== target.id || event.projectId !== projectId ||
          event.seq !== expectedLedger.seq + 1 || expectedLedger.seq < 0))) {
      fail('INVALID_INPUT', 'Commit identities or event sequence disagree.');
    }
    if (eventless && (target.expectedNativeRevision === null || request.targetId !== target.id ||
        request.expectedRevision !== target.task.revision || !Number.isSafeInteger(request.expectedRenewalNumber) || request.expectedRenewalNumber < 0 ||
        request.assignmentId !== target.task.assignment?.id ||
        request.assignmentGeneration !== target.task.assignment?.generation ||
        target.task.assignment.renewalNumber !== request.expectedRenewalNumber + 1 ||
        short.result.renewalNumber !== target.task.assignment.renewalNumber)) {
      fail('INVALID_INPUT', 'An eventless renewal requires its original assignment and renewal number.');
    }
    const sequenceParts = allocateEventSequence ? {
      event: sequenceJSONParts(prepared.eventJSON, 'seq'),
      result: sequenceJSONParts(prepared.receiptJSON, 'eventSeq'),
    } : null;
    const resources = (input.resourceChanges ?? []).map(change => ({ ...change, json: JSON.stringify(change.record) }));
    const write = () => {
      identity();
      const previous = previousCommitted(receipt);
      if (previous) return previous;
      if (metadataRejected) throw metadataError;
      // Re-evaluate after writer admission. A stop may have landed since planning.
      if (receipt.operation === 'claim' || receipt.operation === 'launch') {
        const pending = heads(db, () => sqlBudget(active));
        if (pending.length && stopped(editions(pending, now()), { sessionUuid: short.actorId }, target.task))
          fail('DIRECTIVE_STOP', 'Work paused. Check the current task brief before continuing.');
      }
      if (Object.hasOwn(input, 'expectedPolicyRevision')) checkPolicyRevision(input.expectedPolicyRevision);
      retainLeaseDeadline(validUntilMs);
      const current = ledger();
      if (!allocateEventSequence && !allowIndependentLedgerAdvance &&
          (current.seq !== expectedLedger.seq || current.nativeRevision !== expectedLedger.nativeRevision)) {
        fail('CAS_CONFLICT', 'The ledger changed.');
      }
      const old = checkRecord('tasks', target.id, target.expectedNativeRevision, eventless);
      for (const guard of input.readGuards ?? []) checkRecord('tasks', guard.id, guard.nativeRevision);
      // The original task fence binds this lower UTC bound to the planned holder.
      retainTakeoverExpiry(takeoverExpiryMs);
      if (eventless) {
        const currentTask = JSON.parse(old.json);
        const assignment = currentTask.assignment;
        if (currentTask.revision !== target.task.revision || assignment?.id !== request.assignmentId ||
            assignment?.generation !== request.assignmentGeneration ||
            assignment?.renewalNumber !== request.expectedRenewalNumber) {
          fail('RENEWAL_CONFLICT', 'The original assignment or renewal number changed.',
            { taskId: target.id, expectedRenewalNumber: request.expectedRenewalNumber,
              actualRenewalNumber: assignment?.renewalNumber ?? null });
        }
        guardFileLease(db, currentTask);
        guardResourceLease(db, currentTask);
      }
      const seen = new Set();
      for (const change of resources) {
        if (seen.has(change.resourceId) || change.record.resourceId !== change.resourceId) {
          fail('INVALID_INPUT', 'Invalid or duplicate resource change.');
        }
        seen.add(change.resourceId);
        change.previous = checkRecord('resources', change.resourceId, change.expectedNativeRevision);
      }
      const eventSeq = eventless ? null : allocateEventSequence ? current.seq + 1 : event.seq;
      if (!eventless && (!Number.isSafeInteger(eventSeq) || eventSeq < 1)) {
        fail('EVENT_SEQUENCE_EXHAUSTED', 'The event sequence exceeded the safe range.');
      }
      const committed = allocateEventSequence ? {
        receipt: { ...short, eventSeq },
        receiptJSON: sequenceParts.result.prefix + eventSeq + sequenceParts.result.suffix,
        event: { ...event, seq: eventSeq },
        eventJSON: sequenceParts.event.prefix + eventSeq + sequenceParts.event.suffix,
      } : prepared;
      requireProjection(db, taskRecordOptions());
      const taskRevision = old ? nextRevision(old.native_revision) : '1';
      writeTaskRecord(db, preparedTask, taskRevision, taskRecordOptions());
      writeTaskProjection(db, target.task, taskRevision, taskRecordOptions());
      for (const change of resources) {
        const revision = change.previous ? nextRevision(change.previous.native_revision) : '1';
        nativeQueueChange(db, change.resourceId, change.record.taskId, revision, now, fail);
        writeRecord('resources', change.resourceId, revision, change.json);
      }
      input.sessionCommit?.(target.task, db, now(), () => sqlBudget(active), retainLeaseDeadline);
      if (input.reviewWrite) commitReview(db, input.reviewWrite, target.task.currentTechnicalReview);
      nativeFileChange(db, target.task, event?.action);
      writePreparedRequest(db, committed, taskRecordOptions());
      observeTask(db, target.task, receipt, committed.event);
      putMetadata('ledger', JSON.stringify({
        seq: eventSeq ?? current.seq, nativeRevision: nextRevision(current.nativeRevision),
      }));
      return { result: committed.receipt, replayed: false, receipt: receiptDTO(committed.receipt) };
    };
    return () => {
      requireExecutionBudget(control.operationContext);
      return maintainAfter(atomic(true, write, false, control), control);
    };
  }

  // Pure preparation may precede the initial writer. A retained replan prepares
  // its refreshed payload under the writer it already owns.
  function prepareCommit(input, options = {}) {
    return prepareCommitInput(input, operation(options));
  }

  function commitRolePolicy(input, control) {
    const { expectedLedger, expectedPolicyRevision, policyChanges, event, receipt, validUntilMs } = input;
    const { prepared } = prepareReceipt(receipt, event, false, control);
    return atomic(true, () => {
      identity();
      const previous = previousCommitted(receipt);
      if (previous) return previous;
      checkPolicyRevision(expectedPolicyRevision);
      retainLeaseDeadline(validUntilMs);
      if (!Number.isSafeInteger(event.seq) || event.seq !== expectedLedger.seq + 1 || expectedLedger.seq < 0 ||
          event.subjectKind !== 'role_policy' || event.taskId !== null || event.projectId !== projectId ||
          event.action !== 'role_policy_update' || receipt.operation !== 'role_policy_update' ||
          event.beforeRevision !== expectedPolicyRevision || event.afterRevision !== policyChanges.header?.revision) {
        fail('INVALID_INPUT', 'Role-policy commit identities disagree.');
      }
      const current = ledger();
      if (current.seq !== expectedLedger.seq || current.nativeRevision !== expectedLedger.nativeRevision) {
        fail('CAS_CONFLICT', 'The ledger changed.');
      }
      for (const guard of input.readGuards ?? []) checkRecord('tasks', guard.id, guard.nativeRevision);
      const written = writeRolePolicyChanges(db, policyChanges, taskRecordOptions());
      const result = prepared.receipt.result;
      if (result.policyRevision !== written.header.revision || result.roleCount !== written.header.roleCount ||
          result.changedCount !== written.changed.length || result.removedCount !== written.removed.length) {
        fail('INVALID_INPUT', 'The short policy receipt differs from its actual prepared change.');
      }
      writePreparedRequest(db, prepared, taskRecordOptions());
      putMetadata('ledger', JSON.stringify({ seq: event.seq, nativeRevision: nextRevision(current.nativeRevision) }));
      return { result: prepared.receipt, replayed: false, receipt: receiptDTO(prepared.receipt) };
    }, false, control);
  }

  function exportData() {
    sqlBudget(active);
    const directives = journal(db, () => sqlBudget(active));
    const sourceSchema = metadata('schemaVersion');
    const receipts = db.prepare('SELECT json FROM receipts ORDER BY request_id').all()
      .map(row => JSON.parse(row.json));
    if (sourceSchema !== SCHEMA_VERSION) {
      for (const receipt of receipts) {
        requireExecutionBudget(active.operationContext);
        if (record(receipt) && Object.hasOwn(receipt, 'projectOwner')) {
          fail('NATIVE_STATE_CONFLICT', 'Legacy SQLite receipts cannot contain project-owner evidence.',
            { field: 'receipt.projectOwner', schemaVersion: sourceSchema });
        }
      }
    }
    return {
      format: sourceSchema === SCHEMA_VERSION ? FORMAT : 'shift.sqlite-export.v4',
      projectId, ...snapshot(), rolePolicy: rolePolicy(undefined),
      ...(directives.length && { directives }),
      events: db.prepare('SELECT json FROM events ORDER BY seq').all().map(row => JSON.parse(row.json)),
      requestEvents: db.prepare('SELECT request_id,digest,operation,actor_id,at,seq FROM events ORDER BY seq').all()
        .map(row => ({ requestId: row.request_id, digest: row.digest, operation: row.operation,
          actorId: row.actor_id, at: row.at, eventSeq: row.seq })),
      receipts,
    };
  }

  function importData(data, control) {
    // Every preservation/refusal decision precedes creation of a destination.
    if (record(data) && data.projectId !== projectId) fail('PROJECT_MISMATCH', 'Imported project identity differs.');
    const directives = record(data) && Object.hasOwn(data, 'directives')
      ? createRequire(import.meta.url)('./workers/directives.mjs').validatedJournal(
        data.directives, () => requireExecutionBudget(control.operationContext)) : [];
    const prepared = prepareGrowthImport(data, {
      projectId, nowUtc: new Date(now()).toISOString(), error: fail,
      checkBudget: () => requireExecutionBudget(control.operationContext),
    });
    const tasks = prepared.tasks.map(entry => ({
      ...entry, prepared: prepareTaskRecord(entry.task, {
        error: fail, checkBudget: () => requireExecutionBudget(control.operationContext),
      }),
    }));
    const importDigest = digestImportedJson(data, {
      checkBudget: () => requireExecutionBudget(control.operationContext),
    });
    return atomic(true, () => {
      initialize();
      const previous = metadata('importDigest');
      if (previous) {
        if (previous !== importDigest) fail('IMPORT_CONFLICT', 'A different document was already imported.');
        return { projectId, imported: false };
      }
      const populated = ['tasks', 'resources', 'events', 'receipts', 'role_policy_roles']
        .some(table => db.prepare('SELECT 1 FROM ' + table + ' LIMIT 1').get());
      if (populated || journal(db, () => sqlBudget(active)).length || ledger().seq !== 0 || metadata(ROLE_POLICY_HEADER_KEY) !== undefined) {
        fail('STORE_NOT_EMPTY', 'Import requires an empty target, including unknown role policy.');
      }
      for (const entry of tasks) {
        writeTaskRecord(db, entry.prepared, entry.nativeRevision, taskRecordOptions());
        writeTaskProjection(db, entry.task, entry.nativeRevision, taskRecordOptions());
      }
      for (const entry of prepared.resources) {
        sqlBudget(active);
        db.prepare('INSERT INTO resources(id,native_revision,json) VALUES (?,?,?)')
          .run(encodeSqlString(entry.resourceId, { field: 'resourceId', error: fail }),
            entry.nativeRevision, JSON.stringify(entry.record));
      }
      for (const entry of prepared.events) {
        const event = entry.event, subjectKind = event.subjectKind ?? 'task';
        sqlBudget(active);
        db.prepare('INSERT INTO events(seq,task_id,request_id,subject_kind,digest,operation,actor_id,at,json)' +
          ' VALUES (?,?,?,?,?,?,?,?,?)').run(event.seq, subjectKind === 'role_policy' ? null : event.taskId,
          entry.requestId, subjectKind, entry.digest, entry.operation, entry.actorId, event.at, JSON.stringify(event));
      }
      for (const receipt of prepared.receipts) {
        sqlBudget(active);
        db.prepare('INSERT INTO receipts(request_id,digest,expires_ms,json) VALUES (?,?,?,?)')
          .run(receipt.requestId, receipt.digest, Date.parse(receipt.expiresAt), JSON.stringify(receipt));
      }
      if (prepared.rolePolicy?.header !== null && prepared.rolePolicy?.header !== undefined) {
        const put = db.prepare('INSERT INTO role_policy_roles(role_id,json) VALUES (?,?)');
        for (const role of prepared.rolePolicy.roles) {
          sqlBudget(active);
          put.run(encodeSqlString(role.id, { field: 'role.id', error: fail }), JSON.stringify(role));
        }
        putMetadata(ROLE_POLICY_HEADER_KEY, JSON.stringify(prepared.rolePolicy.header));
      }
      readRolePolicyRows(db, undefined, taskRecordOptions());
      for (const entry of directives) { sqlBudget(active); writeEntry(db, entry); }
      putMetadata('ledger', JSON.stringify(prepared.ledger));
      putMetadata('importDigest', importDigest);
      return { projectId, imported: true };
    }, true, control);
  }

  function cleanupReceipts(input, control) {
    if (readOnly) fail('READ_ONLY', 'This client cannot clean storage.');
    if (active || maintenanceRunning) fail('STORE_REENTRANT', 'Receipt cleanup requires a separate maintenance pass.');
    const maxBatches = input.maxBatches ?? 256;
    if (!Number.isSafeInteger(maxBatches) || maxBatches < 1 || maxBatches > 65536) {
      fail('INVALID_INPUT', 'Receipt cleanup requires 1 to 65536 bounded batches.', { field: 'maxBatches' });
    }
    const observation = {
      startedAt: new Date(now()).toISOString(), removedCount: 0, reclaimedPages: 0,
      batches: 0, receiptBatches: 0, due: false, complete: false, writerTimings: [], error: null,
      details: null, detailsAttempted: false, detailsKnown: false, detailsState: null, detailsDeferred: false,
      receiptPending: null, phasePersisted: false, released: false, passSettled: false,
    };
    maintenanceObservation = observation;
    const step = (kind, work) => atomic(true, () => { identity(); return work(); }, false, {
      ...control, plannedWrite: false, maintenanceKind: kind, writerTimings: observation.writerTimings,
    });
    const includesDetails = cleanupDetails !== undefined;
    maintenanceRunning = true;
    try {
      if (maintenanceClaim && now() < Date.parse(maintenanceClaim.startedAt)) maintenanceClaim = null;
      if (maintenanceClaim === null) {
        const eligibility = atomic(false, () => {
          identity();
          return readReceiptMaintenanceEligibility(db, {
            nowUtc: new Date(now()).toISOString(), includeDetails: includesDetails,
          }, taskRecordOptions());
        }, false, control);
        // A read can avoid an unnecessary writer, but only the held writer
        // may claim work after rechecking the current durable state.
        const admission = eligibility.canClaim ? step('claim', () => {
          const input = { nowUtc: new Date(now()).toISOString(), includeDetails: includesDetails };
          const claim = claimReceiptMaintenance(db, { ownerId: randomUUID(), ...input }, taskRecordOptions());
          const schedule = claim ?? readReceiptMaintenanceEligibility(db, input, taskRecordOptions());
          return { claim, nextAtMs: schedule.nextAtMs };
        }) : { claim: null, nextAtMs: eligibility.nextAtMs };
        maintenanceClaim = admission.claim;
        if (maintenanceClaim === null) nextMaintenanceCheckMs = admission.nextAtMs;
      }
      if (maintenanceClaim === null) {
        observation.notDue = true;
        observation.nextAtMs = nextMaintenanceCheckMs;
        return observation;
      }
      observation.due = true;
      observation.cycle = maintenanceClaim.cycle;
      observation.nextAtMs = maintenanceClaim.nextAtMs;
      observation.generation = maintenanceClaim.generation;
      let receiptComplete = !maintenanceClaim.pending;
      let detailState = maintenanceClaim.detailsState;
      observation.receiptPending = !receiptComplete;
      observation.detailsState = detailState;
      observation.detailsDeferred = detailState === 'deferred';
      observation.phasePersisted = true;

      for (let index = 0; index < maxBatches; index++) {
        let receiptPairDone = false;
        if (!receiptComplete) {
          const deleted = step('delete', () => deleteExpiredReceiptBatch(db, {
            claim: maintenanceClaim, nowUtc: new Date(now()).toISOString(),
          }, taskRecordOptions()));
          observation.removedCount += deleted.removedCount;
          const reclaimed = step('reclaim', () => reclaimReceiptPages(db, {
            claim: maintenanceClaim, nowUtc: new Date(now()).toISOString(),
          }, taskRecordOptions()));
          observation.reclaimedPages += reclaimed.reclaimedPages;
          observation.receiptBatches++;
          receiptPairDone = !deleted.more && reclaimed.remainingPages === 0;
        }
        // A bounded iteration can contain only a remaining detail batch.
        observation.batches++;
        if (includesDetails && detailState === 'pending') {
          // Keep the durable claim while M13 works outside every M01 writer.
          // A busy checkpoint cannot prevent this already due detail phase.
          requireExecutionBudget(control.operationContext);
          observation.detailsAttempted = true;
          const details = cleanupDetails({ operationContext: control.operationContext, batchSize: 128 });
          if (details !== null && ['object', 'function'].includes(typeof details) && typeof details.then === 'function') {
            fail('INVALID_INPUT', 'cleanupDetails must be synchronous.', { field: 'cleanupDetails', reason: 'ASYNC_HOOK' });
          }
          if (!record(details)
              || !Number.isSafeInteger(details.removed) || details.removed < 0
              || typeof details.hasMore !== 'boolean'
              || !(details.remainingBytes === null || (Number.isSafeInteger(details.remainingBytes) && details.remainingBytes >= 0))
              || (details.cleanupErrors !== undefined && !Array.isArray(details.cleanupErrors))) {
            fail('INVALID_INPUT', 'cleanupDetails must return its synchronous cleanup result.', { field: 'cleanupDetails', reason: 'INVALID_DTO' });
          }
          // Retain an exact known DTO even if a later clock or SQL phase fails.
          observation.details = details;
          observation.detailsKnown = true;
          detailState = !details.hasMore ? 'complete' : details.removed > 0 ? 'pending' : 'deferred';
          observation.detailsState = detailState;
          observation.detailsDeferred = detailState === 'deferred';
          observation.phasePersisted = false;
          if (details.cleanupErrors?.length) observation.error = cleanupFailureSummary(details.cleanupErrors[0]);
          requireExecutionBudget(control.operationContext);
        }
        if (!receiptComplete && receiptPairDone) {
          // Checkpoint is separate from both short writers and the callback.
          sqlBudget(control, 0);
          const checkpointTurn = acquireWriterTurn(control, 'checkpoint');
          const checkpointStarted = process.hrtime.bigint();
          const checkpointTiming = {
            kind: 'checkpoint', committed: false, heldMs: null, beginCallMs: null,
            conservativeMs: null, nativeLockNotSeparatelyObserved: true,
          };
          let checkpoint;
          try {
            if (checkpointTurn) checkpointTurn.nativeStarted = true;
            checkpoint = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
            checkpointTiming.committed = checkpoint.busy === 0;
          } catch (cause) {
            checkpointTiming.error = cleanupFailureSummary(cause);
            throw cause;
          } finally {
            checkpointTiming.conservativeMs = Number(process.hrtime.bigint() - checkpointStarted) / 1e6;
            observation.writerTimings.push(checkpointTiming);
            if (checkpointTurn) {
              const native = nativeConnectionState();
              finishWriterTurn(checkpointTurn, {
                effect: checkpoint?.busy === 0 ? 'committed' : 'uncertain',
                writerReleased: checkpoint !== undefined && native.transaction === false,
                evidence: { kind: checkpoint ? 'checkpoint-statement-returned' : 'checkpoint-terminal-error',
                  nativeStarted: checkpointTurn.nativeStarted, native },
              });
            }
          }
          observation.checkpoint = { busy: checkpoint.busy, log: checkpoint.log, checkpointed: checkpoint.checkpointed };
          if (checkpoint.busy !== 0) break;
          receiptComplete = true;
          observation.receiptPending = false;
          observation.phasePersisted = false;
        }

        if (receiptComplete && (detailState !== 'pending' || !includesDetails)) {
          const nextAtMs = maintenanceClaim.nextAtMs;
          // An unbound client completes only its receipt work; it leaves a
          // pending detail phase available to a later bound client this cycle.
          step('release', () => releaseReceiptMaintenance(db, {
            claim: maintenanceClaim, nowUtc: new Date(now()).toISOString(), detailsState: detailState,
          }, taskRecordOptions()));
          maintenanceClaim = null;
          nextMaintenanceCheckMs = nextAtMs;
          observation.released = true;
          observation.phasePersisted = true;
          observation.passSettled = detailState !== 'pending';
          observation.complete = detailState === 'complete' || detailState === 'unbound';
          if (detailState === 'pending') observation.handedOff = true;
          break;
        }
      }
      // Ownership release and global completion differ: deferred or currently
      // unbound detail work must not trigger a second handoff with a null token.
      if (!observation.released) {
        step('handoff', () => handoffReceiptMaintenance(db, {
          claim: maintenanceClaim, nowUtc: new Date(now()).toISOString(),
          pending: !receiptComplete, detailsState: detailState,
        }, taskRecordOptions()));
        maintenanceClaim = null;
        nextMaintenanceCheckMs = 0;
        observation.released = true;
        observation.phasePersisted = true;
        observation.handedOff = true;
        observation.passSettled = receiptComplete && detailState !== 'pending';
      }
      return observation;
    } catch (cause) {
      observation.error = cleanupFailureSummary(cause);
      // Unknown callback effects or a failed phase write cannot be retried by
      // reusing this process's token. Durable ownership fences other clients
      // until nextAt (or UTC rollback); no cleanup gets a replacement budget.
      nextMaintenanceCheckMs = maintenanceClaim?.nextAtMs ?? 0;
      maintenanceClaim = null;
      throw cause;
    } finally {
      maintenanceRunning = false;
      try { observation.finishedAt = new Date(now()).toISOString(); }
      catch (clockError) {
        observation.finishedAt = null;
        observation.finishedAtError = cleanupFailureSummary(clockError);
        observation.error ??= observation.finishedAtError;
      }
    }
  }

  function maintainAfter(result, control) {
    let stage = 'preflight';
    try {
      if (readOnly || active || maintenanceRunning || control.allowExpiredReceipt || remainingExecutionMs(control.operationContext) <= 0) return result;
      const wall = now();
      if (lastMaintenanceClockMs !== null && wall < lastMaintenanceClockMs) nextMaintenanceCheckMs = 0;
      lastMaintenanceClockMs = wall;
      if (wall < nextMaintenanceCheckMs) return result;
      stage = 'cleanup';
      // One bounded pair per successful operation; durable handoff permits
      // subsequent clients to continue the same pass with a fresh ownership fence.
      cleanupReceipts({ maxBatches: 1 }, control);
    } catch (cause) {
      // Every optional preflight, including the retained budget and host clock,
      // follows a known result and cannot replace it with a maintenance error.
      if (stage === 'preflight' || maintenanceObservation === null) {
        maintenanceObservation = { stage, error: cleanupFailureSummary(cause), complete: false };
      }
    }
    return result;
  }

  function validateRoleTaskQuery(input) {
    if (!record(input) || input.roleId === undefined
      || Object.keys(input).some(key => key !== 'roleId' && key !== 'excludeTaskId')) {
      fail('INVALID_INPUT', 'Role metadata reads require roleId and an optional excludeTaskId.');
    }
  }

  // Private Store port: the caller already owns one complete read view.
  // The cache belongs to that view, never to a process or a later transaction.
  function fullViewRoleTasks(input, roleTaskView) {
    if (!active) fail('STORE_REENTRANT', 'Full-view role reads require the original active transaction.');
    return atomic(false, () => {
      identity();
      validateRoleTaskQuery(input);
      if (!record(roleTaskView)
        || (roleTaskView.control !== undefined && roleTaskView.control !== active)) {
        fail('HELPER_PROTOCOL', 'Role selection cache must belong to the original read transaction.');
      }
      roleTaskView.control = active;
      // A nested reader may run in a retained writer. Its own commits can
      // change the projection, so only a read transaction may retain raw rows.
      const readOptions = taskRecordOptions();
      if (!active.write) readOptions.roleTaskView = roleTaskView;
      return {
        tasks: readPolicyTasks(db, input, readOptions),
        ledger: ledger(),
      };
    }, false, active);
  }

  function call(op, input = {}, options = {}) {
    const allowExpiredReceipt = options.allowExpiredReceipt === true;
    if (allowExpiredReceipt && op !== 'getRequest') {
      fail('INVALID_INPUT', 'Only receipt observation may use the expired-budget allowance.');
    }
    const control = operation(options, allowExpiredReceipt);
    const finish = result => op === 'export' || op === 'maintenanceStatus' ? result : maintainAfter(result, control);
    if (op === 'cleanupReceipts') return cleanupReceipts(input, control);
    if (op === 'init') return atomic(true, () => ({ projectId, initialized: initialize() }), true, control);
    if (op === 'import') return importData(input.data, control);
    if (op === 'commit') return prepareCommitInput(input, control)();
    if (op === 'coordination') return finish(atomic(input.write, () => {
      identity();
      return input.work(db, now(), () => sqlBudget(active), retainLeaseDeadline);
    }, false, control));
    if (op === 'recordDirective') return finish(atomic(true, () => {
      identity();
      const { prepareDirective } = createRequire(import.meta.url)('./workers/directives.mjs');
      const { item, replayed } = prepareDirective(journal(db, () => sqlBudget(active)), input.data, input.actorId, now());
      if (!replayed) writeEntry(db, item, () => sqlBudget(active));
      return { id: item.id, seq: item.seq, version: item.version, request: item.request, replayed };
    }, false, control));
    if (op === 'commitRolePolicy') return finish(commitRolePolicy(input, control));
    return finish(atomic(false, () => {
      identity();
      switch (op) {
        case 'snapshot': {
          const view = snapshot(input);
          if (input.requestId !== undefined) {
            view.requestEvidence = requestEvidence(input.requestId, input.expectedDigest);
            view.receipt = view.requestEvidence.receipt;
          }
          return view;
        }
        case 'inventory': {
          const currentLedger = ledger();
          if (input.snapshotId !== undefined) {
            requireProjection(db, taskRecordOptions());
            assertSqliteInventorySnapshot({
              projectId, authorityPath: dbPath, ledger: currentLedger,
            }, input);
          }
          return { ledger: currentLedger, ...readInventoryPage(db, input, taskRecordOptions()) };
        }
        case 'getTasks':
          return { tasks: selectedTasks(input.taskIds), ledger: ledger() };
        case 'resourceView': {
          if (!record(input) || typeof input.resourceId !== 'string' || input.resourceId.length === 0
            || Object.keys(input).some(key => key !== 'resourceId')) {
            fail('INVALID_INPUT', 'Resource metadata reads require only a nonempty resource ID.');
          }
          const tasks = readPolicyTasks(db, { resourceId: input.resourceId }, taskRecordOptions());
          sqlBudget(active);
          const row = db.prepare('SELECT id,native_revision,json FROM resources WHERE id=?')
            .get(encodeSqlString(input.resourceId, { field: 'resourceId', error: fail }));
          const resource = row === undefined ? null : {
            resourceId: decodeSqlString(row.id, { field: 'resources.id', error: fail }),
            nativeRevision: row.native_revision, record: JSON.parse(row.json),
          };
          sqlBudget(active);
          return { tasks, resource, ledger: ledger() };
        }
        case 'roleTasks': {
          validateRoleTaskQuery(input);
          return { tasks: readPolicyTasks(db, input, taskRecordOptions()), ledger: ledger() };
        }
        case 'getTask':
          return { task: selectedTasks([input.taskId])[0]?.task ?? null };
        case 'taskAcceptance': {
          // The complete criterion lives in the parent row; its detached history is unrelated.
          sqlBudget(control);
          const row = db.prepare('SELECT json FROM tasks WHERE id=?')
            .get(encodeSqlString(input.taskId, { field: 'taskId', error: fail }));
          if (!row) return { task: null };
          const { id, projectId, revision, acceptance } = JSON.parse(row.json);
          return { task: { id, projectId, revision, acceptance } };
        }
        case 'taskHistory':
          return readSqliteTaskHistoryPage(db, {
            ...input, projectId, authorityPath: dbPath,
          }, taskRecordOptions());
        case 'getRolePolicy': return rolePolicy(input.roleIds);
        case 'getRequest': return requestEvidence(input.requestId, input.expectedDigest);
        case 'getRequestEvent': return readRequestEvent(db, input.requestId, taskRecordOptions());
        case 'reviewProof': return readProof(db, input.record);
        case 'manifest': return manifest(db, input.taskId);
        case 'matchesSubmission': return matchesSubmission(db, input.record);
        case 'maintenanceStatus': return maintenanceObservation;
        case 'directives': {
          const values = (input.history ? journal : heads)(db, () => sqlBudget(active));
          return values.length ? editions(values, input.at ?? now(), input.history) : [];
        }
        case 'nextSignals': return nextSignals(db, input.task);
        case 'personalQueue': return personalQueue(db, input.actor, input.at);
        case 'queueBlocks': return queueBlocks(db, input.resource, input.actor, input.task, input.at);
        case 'handoffs': return deliveries(db, () => sqlBudget(active));
        case 'events': {
          const { afterSeq = 0, taskId = null, limit = 100 } = input;
          let rows;
          if (input.beforeSeq !== undefined) {
            // Use the existing (task_id, seq) index, including MAX_SAFE_INTEGER on the first page.
            rows = db.prepare('SELECT json FROM events WHERE task_id=? AND seq<=? ORDER BY seq DESC LIMIT ?')
              .all(encodeSqlString(taskId), input.beforeSeq === null ? Number.MAX_SAFE_INTEGER : input.beforeSeq - 1, limit);
          } else {
            rows = taskId
              ? db.prepare('SELECT json FROM events WHERE task_id=? AND seq>? ORDER BY seq LIMIT ?').all(encodeSqlString(taskId), afterSeq, limit)
              : db.prepare('SELECT json FROM events WHERE seq>? ORDER BY seq LIMIT ?').all(afterSeq, limit);
          }
          return { events: rows.map(row => JSON.parse(row.json)),
            ...(input.includeOrigin === true && { origin: metadata('importDigest') ?? null }) };
        }
        case 'export': return exportData();
        default: fail('INVALID_OPERATION', 'Unsupported storage operation.');
      }
    }, false, control));
  }

  function close(options = {}) {
    if (closed) return;
    if (active) fail('STORE_REENTRANT', 'An active transaction cannot be closed.');
    if (gHeld?.nativeStarted && !db) {
      fail('G_NATIVE_RELEASE_UNCONFIRMED', 'Native construction failed without returning a handle whose close can be confirmed.',
        { writeAdmission: writeAdmissionStatus() });
    }
    // Normal explicit close is a separate public operation: SQLite may perform
    // an implicit final checkpoint. Cleanup of an unresolved native writer,
    // however, uses its existing owned turn without a replacement budget.
    let closeTurn = gHeld;
    let admissionFailure = null;
    try {
      if (!closeTurn && gAdmission && !readOnly && db)
        closeTurn = acquireWriterTurn(operation(options), 'close');
    } catch (cause) {
      // A refused public close must still dispose this client's resources,
      // without acquiring another turn or replacing its operation budget.
      admissionFailure = { cause };
    }
    const inheritedEffect = closeTurn?.effect ?? 'not-committed';
    let closeReturned = false;
    try {
      revisionReadStatements.clear();
      writeStatements.clear();
      metadataReadStatement = null;
      identityTableStatement = null;
      autoVacuumStatement = null;
      metadataWriteStatement = null;
      busyTimeout = null;
      // A quarantined handle is retried only by this explicit close call. If a
      // previous close returned an error after actually closing, observe that
      // state instead of pretending that a still-open handle was released.
      if (db && !(discardedCancellation && nativeConnectionState().open === false)) closeOwnedDatabase();
      db = null;
      writerAdmission = null;
      closed = true;
      closeReturned = true;
      if (discardedCancellation) discardedCancellation.explicitCloseConfirmed = true;
    } catch (cause) {
      if (admissionFailure === null) throw cause;
      gObservation = { ...gObservation, closeCleanupError: cleanupFailureSummary(cause) };
    } finally {
      if (closeTurn) {
        const native = nativeConnectionState();
        finishWriterTurn(closeTurn, {
          effect: closeTurn.kind === 'close' ? closeReturned ? 'committed' : 'uncertain' : inheritedEffect,
          writerReleased: ownedCloseSerial > closeTurn.closeSerial,
          evidence: { kind: closeReturned ? 'close-returned' : 'close-error-state',
            successfulOwnedClose: ownedCloseSerial > closeTurn.closeSerial, native },
        });
      }
      if (gAdmission && closed) {
        try {
          const transportClose = gAdmission.close();
          gObservation = { ...gObservation, transportClose };
        } catch (cause) {
          gObservation = { ...gObservation, transportCloseError: cleanupFailureSummary(cause) };
        }
      }
    }
    if (admissionFailure) throw admissionFailure.cause;
  }

  return { call, close, transaction, readTransaction, prepareCommit, fullViewRoleTasks, writeAdmissionStatus };
}
