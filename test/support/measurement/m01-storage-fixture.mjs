import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { performance } from 'node:perf_hooks';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { openStore } from '../../../src/store.mjs';
import { createSqliteClient } from '../../../src/sqlite-client.mjs';
import { canonicalJson } from '../../../src/canonical-json.mjs';
import { buildShortReceipt, SHORT_RECEIPT_TTL_MS } from '../../../src/sqlite-short-receipt.mjs';
import { shortReceiptFromLegacy } from '../../../src/sqlite-growth-import.mjs';
import { prepareRequestRecord, writePreparedRequest } from '../../../src/sqlite-request-records.mjs';
import { prepareTaskRecord, writeTaskRecord } from '../../../src/sqlite-task-records.mjs';
import { writeTaskProjection } from '../../../src/sqlite-projection.mjs';
import {
  enrichTechnicalReviewRecord, validateTechnicalReviewEvent,
  assertTechnicalReviewEventCoverage, resolveTechnicalReviewEvent,
} from '../../../src/technical-review-binding.mjs';

export const RECEIPT_COUNT = 40000;
export const RECEIPT_BYTES = 4096;
export const RENEWAL_COUNT = 10000;
export const CASE_ENVELOPE_MS = 15 * 60 * 1000;
const DAY = SHORT_RECEIPT_TTL_MS;
const MiB = 1024 * 1024;
const HOLDER = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'Measurement holder', role: null };
const REVIEWER = { sessionUuid: '22222222-2222-4222-8222-222222222222', name: 'Measurement reviewer', role: null };
const CAPACITY_PROJECT = 'P' + '\u0001'.repeat(199);
const CAPACITY_TASK = 'T' + '\u0001'.repeat(199);
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const clone = value => structuredClone(value);
const sha = value => createHash('sha256').update(value).digest('hex');
const iso = value => new Date(value).toISOString();
const bytes = value => Buffer.byteLength(JSON.stringify(value), 'utf8');
const info = error => ({ name: error?.name ?? null, code: error?.code ?? null,
  message: error?.message ?? String(error), details: error?.details ?? null });
const inside = (root, value) => {
  const relative = path.relative(root, path.resolve(value));
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative));
};

function save(filename, value) {
  const content = Buffer.from(JSON.stringify(value, null, 2) + '\n');
  fs.writeFileSync(filename, content, { flag: 'wx' });
  return { path: filename, bytes: content.length, sha256: sha(content) };
}
function append(filename, value) { fs.appendFileSync(filename, JSON.stringify(value) + '\n'); }

export function nearestRank(values, fraction) {
  assert.ok(values.length > 0, 'A percentile requires an observed nonempty population.');
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}
export function distribution(values) {
  if (values.length === 0) return { count: 0, min: null, median: null, p95: null, p99: null, max: null, sum: 0 };
  assert.ok(values.every(value => Number.isFinite(value) && value >= 0), 'Unknown time must not become zero.');
  return { count: values.length, min: Math.min(...values), median: nearestRank(values, 0.5),
    p95: nearestRank(values, 0.95), p99: nearestRank(values, 0.99),
    max: Math.max(...values), sum: values.reduce((a, b) => a + b, 0) };
}

export function inventoryOwnedTree(root) {
  const files = [], directories = [];
  function visit(directory) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const filename = path.join(directory, entry.name), stat = fs.lstatSync(filename);
      const relative = path.relative(root, filename).split(path.sep).join('/');
      if (stat.isSymbolicLink() || (!stat.isFile() && !stat.isDirectory())) {
        throw Object.assign(new Error('Unexpected owned fixture entry: ' + relative), { code: 'FIXTURE_ENTRY_TYPE' });
      }
      if (stat.isDirectory()) { directories.push(relative); visit(filename); }
      else files.push({ relative, bytes: stat.size });
    }
  }
  visit(root);
  return { files, directories, totalBytes: files.reduce((n, file) => n + file.bytes, 0) };
}

function sourcePins() {
  const names = ['package.json', 'package-lock.json'];
  function walk(directory) {
    for (const entry of fs.readdirSync(path.join(PROJECT_ROOT, directory), { withFileTypes: true })) {
      const relative = directory + '/' + entry.name;
      if (entry.isDirectory()) walk(relative);
      else if (entry.isFile()) names.push(relative);
      else throw new Error('Source identity cannot follow an unknown entry: ' + relative);
    }
  }
  walk('src');
  names.push('test/support/measurement/m01-storage-fixture.mjs',
    'test/support/measurement/m01-storage-growth.test.mjs');
  const files = names.sort().map(relative => {
    const content = fs.readFileSync(path.join(PROJECT_ROOT, relative));
    return { relative, bytes: content.length, sha256: sha(content) };
  });
  return { files, sha256: sha(JSON.stringify(files)), totalBytes: files.reduce((n, file) => n + file.bytes, 0) };
}

function installConnectionObserver() {
  const prototype = DatabaseSync.prototype;
  const original = Object.getOwnPropertyDescriptor(prototype, 'exec');
  assert.equal(typeof original?.value, 'function');
  const ids = new WeakMap(), observations = [];
  let nextId = 0, restored = false;
  function observe(db, origin) {
    if (ids.has(db)) return observations[ids.get(db) - 1];
    const observation = { id: ++nextId, origin, at: iso(Date.now()), nativeTransaction: null,
      elapsedMs: null, settings: null, error: null, outsideWriter: false };
    ids.set(db, nextId); observations.push(observation);
    const start = process.hrtime.bigint();
    try {
      observation.nativeTransaction = db.isTransaction;
      assert.equal(db.isTransaction, false, 'Connection observer must precede writer admission.');
      observation.outsideWriter = true;
      const get = pragma => Object.values(db.prepare('PRAGMA ' + pragma).get())[0];
      observation.settings = {
        journalMode: get('journal_mode'), synchronous: get('synchronous'),
        autoVacuum: get('auto_vacuum'), walAutocheckpoint: get('wal_autocheckpoint'),
        tempStore: get('temp_store'), pageSize: get('page_size'),
      };
    } catch (error) { observation.error = info(error); }
    finally { observation.elapsedMs = Number(process.hrtime.bigint() - start) / 1e6; }
    return observation;
  }
  const wrapped = function (sql, ...rest) {
    // Preserve the exact native return/error. The observer runs only after the
    // ordinary successful FULL setter during connection open, never after BEGIN.
    const result = Reflect.apply(original.value, this, [sql, ...rest]);
    if (typeof sql === 'string' && /\bPRAGMA\s+synchronous\s*=\s*FULL\b/i.test(sql)) observe(this, 'production_FULL_setter');
    return result;
  };
  Object.defineProperty(prototype, 'exec', { ...original, value: wrapped });
  return {
    observations, observe,
    restore() {
      if (restored) return;
      assert.equal(prototype.exec, wrapped, 'The isolated observer owner changed.');
      Object.defineProperty(prototype, 'exec', original);
      restored = true;
    },
    verify(defaultAutocheckpoint) {
      assert.ok(observations.length >= 3, 'Every owned connection needs direct observation.');
      assert.ok(Number.isSafeInteger(defaultAutocheckpoint) && defaultAutocheckpoint > 0);
      for (const observation of observations) {
        assert.equal(observation.error, null, 'Missing/failed direct settings observation is not PASS.');
        assert.equal(observation.outsideWriter, true);
        assert.equal(observation.settings.journalMode, 'wal');
        assert.equal(observation.settings.synchronous, 2);
        assert.equal(observation.settings.autoVacuum, 2);
        assert.equal(observation.settings.walAutocheckpoint, defaultAutocheckpoint);
      }
    },
  };
}

function newClock() {
  const anchor = Date.now(), transitions = [];
  let offset = 0;
  return {
    anchorUtc: iso(anchor), transitions,
    now: () => Date.now() + offset,
    advance(milliseconds, reason) {
      const before = Date.now() + offset;
      offset += milliseconds;
      transitions.push({ hostUtc: iso(Date.now()), before: iso(before),
        after: iso(Date.now() + offset), milliseconds, reason });
    },
  };
}
function requireWithin(deadline) {
  if (performance.now() >= deadline) throw Object.assign(new Error('Original finite case envelope elapsed.'),
    { code: 'MEASUREMENT_ENVELOPE_EXPIRED' });
}
function sampleMemory(fx, phase) {
  const usage = process.memoryUsage();
  fx.memory.push({ phase, elapsedMs: performance.now() - fx.started, ...usage });
}
function schemaRows(db) {
  return db.prepare('SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name').all().map(row => ({ ...row }));
}
function tableCounts(db) {
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name").all();
  return Object.fromEntries(tables.map(({ name }) =>
    [name, db.prepare('SELECT COUNT(*) AS count FROM "' + name.replaceAll('"', '""') + '"').get().count]));
}
function snapshot(fx, stage) {
  assert.equal(fx.reader.isTransaction, false);
  const tree = inventoryOwnedTree(fx.dataRoot);
  const named = Object.fromEntries(['authority.sqlite', 'authority.sqlite-wal', 'authority.sqlite-shm']
    .map(relative => [relative, tree.files.find(file => file.relative === relative) ?? { relative, absent: true, bytes: 0 }]));
  const pragma = name => Object.values(fx.reader.prepare('PRAGMA ' + name).get())[0];
  const value = { stage, at: iso(Date.now()), clockUtc: iso(fx.clock.now()), handles: 'store+maintenance+setup+reader OPEN; no active statement/transaction',
    tree, named, sqliteBytes: Object.values(named).reduce((n, file) => n + file.bytes, 0),
    otherOwnedDataBytes: tree.totalBytes - Object.values(named).reduce((n, file) => n + file.bytes, 0),
    pageSize: pragma('page_size'), pageCount: pragma('page_count'), freelistCount: pragma('freelist_count'),
    counts: tableCounts(fx.reader), schemaSha256: sha(JSON.stringify(schemaRows(fx.reader))),
    evidenceBytes: inventoryOwnedTree(fx.proofRoot).totalBytes,
    indexesCountedInsideDatabase: true };
  fx.snapshots.push(value); sampleMemory(fx, stage);
  append(fx.snapshotLog, value);
  return value;
}

function openFixture(root, kind, observer) {
  const dataRoot = path.join(root, 'data'), proofRoot = path.join(root, 'proof');
  assert.equal(fs.realpathSync(os.tmpdir()), fs.realpathSync(dataRoot), 'Only the internally configured owned temp root is used.');
  const clock = newClock(), dbPath = path.join(dataRoot, 'authority.sqlite');
  const projectId = kind === 'capacity' ? CAPACITY_PROJECT : 'm01-renewal-measurement';
  const taskId = kind === 'capacity' ? CAPACITY_TASK : 'm01-renewal-task';
  const artifactPath = path.join(dataRoot, 'review-artifact.txt');
  fs.writeFileSync(artifactPath, 'Owned M01 measurement technical review evidence.\n', { flag: 'wx' });
  const artifactBytes = fs.readFileSync(artifactPath);
  const artifact = { ref: 'review-artifact.txt', realPath: fs.realpathSync(artifactPath),
    bytes: artifactBytes.length, sha256: sha(artifactBytes) };
  const fx = { root, dataRoot, proofRoot, dbPath, projectId, taskId, clock, artifact, kind,
    started: performance.now(), deadline: performance.now() + CASE_ENVELOPE_MS,
    memory: [], snapshots: [], maintenance: [], setupMaintenance: [], handles: [],
    snapshotLog: path.join(proofRoot, 'SNAPSHOTS.jsonl'), maintenanceLog: path.join(proofRoot, 'MAINTENANCE.jsonl'),
    externalCache: { nodeCompileCache: process.env.NODE_COMPILE_CACHE ?? null, sqliteTmpdir: process.env.SQLITE_TMPDIR ?? null } };
  try {
    fx.store = openStore({ dbPath, projectId, initialize: true, now: clock.now, leaseMs: 3 * DAY,
      authorize: () => true, inspectReviewEvidence: () => clone(artifact) });
    fx.handles.push(fx.store);
    fx.store.createTask({ id: taskId, title: 'M01 storage measurement', acceptance: 'Verify the owned measurement fixture.',
      source: 'measurement:m01', nextAction: 'Measure unchanged storage semantics.' },
    { actor: HOLDER, requestId: 'm01-create-' + kind });
    let task = fx.store.getTask(taskId);
    fx.store.claimTask(taskId, {}, { actor: HOLDER, requestId: 'm01-claim-' + kind,
      expectedRevision: task.revision, assignmentId: null, assignmentGeneration: task.assignmentGeneration });
    task = fx.store.getTask(taskId);
    assert.equal(task.state, 'in_progress');
    assert.equal(task.assignment.holder.sessionUuid, HOLDER.sessionUuid);
    assert.match(task.assignment.id, /^[0-9a-f-]{36}$/i);
    assert.equal(task.assignment.generation, 1);
    assert.equal(task.assignment.renewalNumber, 0, 'Joint public Store eventless-renewal candidate is required.');

    fx.maintenanceClient = createSqliteClient({ dbPath, projectId, now: clock.now });
    fx.handles.push(fx.maintenanceClient);
    fx.maintenanceClient.call('maintenanceStatus');
    fx.setup = new DatabaseSync(dbPath, { timeout: 0 });
    fx.handles.push(fx.setup);
    fx.setup.exec('PRAGMA foreign_keys = ON; PRAGMA synchronous = FULL;');
    fx.defaultAutocheckpoint = observer.observe(fx.setup, 'setup_connection_default').settings?.walAutocheckpoint;
    fx.reader = new DatabaseSync(dbPath, { readOnly: true, timeout: 0 });
    fx.handles.push(fx.reader);
    observer.observe(fx.reader, 'read_only_boundary_connection');
    fx.initialTask = task;
    return fx;
  } catch (error) {
    const failures = [];
    for (const handle of fx.handles.reverse()) try { handle.close(); } catch (cause) { failures.push(info(cause)); }
    error.fixtureCloseErrors = failures; throw error;
  }
}

async function drainCleanup(fx, { measured, label }) {
  const calls = measured ? fx.maintenance : fx.setupMaintenance;
  const start = performance.now();
  for (let index = 0; index < 65536; index++) {
    requireWithin(fx.deadline);
    const before = performance.now();
    let observation = null, error = null;
    try { observation = fx.maintenanceClient.call('cleanupReceipts', { maxBatches: 32 }); }
    catch (cause) {
      error = cause;
      try { observation = fx.maintenanceClient.call('maintenanceStatus'); }
      catch (readError) { observation = { unavailable: true, statusReadError: info(readError) }; }
    }
    const call = { label, index, at: iso(Date.now()), elapsedMs: performance.now() - before,
      measured, observation, error: error ? info(error) : null };
    calls.push(call); append(fx.maintenanceLog, call);
    sampleMemory(fx, measured ? 'measured_cleanup' : 'preparation_cleanup');
    if (error) throw error; // Never repeat an uncertain native commit.
    assert.equal(observation?.error ?? null, null, 'A reported maintenance error cannot become PASS.');
    assert.equal(observation?.finishedAtError ?? null, null);
    assert.ok(Array.isArray(observation?.writerTimings), 'Missing timings are not zero.');
    if (observation.complete === true) return { elapsedMs: performance.now() - start, calls: index + 1,
      removedCount: calls.filter(call => call.label === label).reduce((n, call) => n + call.observation.removedCount, 0) };
    assert.equal(observation.due, true, 'Deferred/not-due cleanup is incomplete, not a successful drain.');
    assert.ok(observation.batches > 0, 'Only a successful bounded batch may continue this original cleanup.');
    await yieldTurn();
  }
  throw Object.assign(new Error('Cleanup exceeded its finite batch envelope.'), { code: 'MEASUREMENT_BATCH_ENVELOPE' });
}

function writerDistributions(fx) {
  const groups = {}, combined = [];
  for (const call of fx.maintenance) {
    for (const timing of call.observation?.writerTimings ?? []) {
      const checkpoint = timing.kind === 'checkpoint';
      const value = checkpoint ? timing.conservativeMs : timing.heldMs;
      assert.equal(timing.committed, true, 'A failed/busy maintenance interval cannot be dropped.');
      assert.equal(timing.error ?? null, null);
      assert.ok(Number.isFinite(value) && value >= 0, 'Missing native interval is not zero.');
      if (checkpoint) assert.equal(timing.nativeLockNotSeparatelyObserved, true);
      (groups[timing.kind] ??= []).push(value);
      combined.push(value);
    }
  }
  for (const required of ['delete', 'reclaim', 'checkpoint']) assert.ok(groups[required]?.length > 0,
    'Required native maintenance population is absent: ' + required);
  return {
    definition: 'delete/reclaim: successful native BEGIN IMMEDIATE return to native COMMIT return; checkpoint: whole native call conservative bound',
    observerOutsideWriter: true,
    groups: Object.fromEntries(Object.entries(groups).map(([kind, values]) => [kind, distribution(values)])),
    combined: distribution(combined),
    rawPath: fx.maintenanceLog,
  };
}
function enforceWriterTargets(summary) {
  // M01 section 5 targets deletion and reclamation separately; other phase timings stay reported.
  for (const kind of ['delete', 'reclaim']) {
    const values = summary.groups[kind];
    assert.ok(values.p95 <= 50, kind + ' p95 exceeds 50 ms: ' + values.p95);
    assert.ok(values.max <= 150, kind + ' maximum exceeds 150 ms: ' + values.max);
  }
}
function ledger(db) { return JSON.parse(db.prepare("SELECT value FROM meta WHERE key='ledger'").get().value); }
function nativeTask(db, id) {
  return db.prepare('SELECT native_revision,json,comments_count,run_history_count FROM tasks WHERE id=?').get(id);
}
function streamEvents(fx) {
  const digest = createHash('sha256');
  let after = 0, count = 0;
  for (;;) {
    const rows = fx.reader.prepare('SELECT seq,request_id,digest,json FROM events WHERE seq>? ORDER BY seq LIMIT 128').all(after);
    if (rows.length === 0) break;
    for (const row of rows) {
      digest.update(String(row.seq) + ':' + Buffer.byteLength(row.json, 'utf8') + ':').update(row.json);
      count++; after = row.seq;
    }
  }
  return { count, lastSeq: after, sha256: digest.digest('hex') };
}

function maximumReview(fx, task, index, startingSequence) {
  const at = iso(fx.clock.now()), committedRevision = task.revision + index, seq = startingSequence + index;
  const prefix = 'm01-review-' + String(index).padStart(5, '0') + '-';
  const shape = requestId => ({
    requestId, digest: 'a'.repeat(64), operation: 'technical_review', actorId: REVIEWER.sessionUuid,
    projectId: fx.projectId, target: { kind: 'task', id: fx.taskId }, at,
    revision: committedRevision, eventSeq: seq,
    result: { state: task.state, reviewRef: 'review:' + requestId, decision: 'accepted' },
  });
  // Only the original, domain-admitted request ID changes. It appears once as
  // requestId and once in the operation's required reviewRef. No result padding.
  const missing = RECEIPT_BYTES - bytes(buildShortReceipt(shape(prefix)));
  assert.ok(missing >= 0 && missing % 2 === 0,
    'CAPACITY_RECIPE_DOMAIN_CONFLICT: exact 4096 bytes cannot be calibrated with the legal request ID.');
  const oneCopyBytes = missing / 2;
  const requestId = prefix + '\u0001'.repeat(Math.floor(oneCopyBytes / 6)) + 'x'.repeat(oneCopyBytes % 6);
  assert.ok(requestId.trim().length > 0 && requestId.length <= 200 && requestId.isWellFormed());
  assert.equal(bytes(buildShortReceipt(shape(requestId))), RECEIPT_BYTES);
  const current = { ...clone(task), revision: committedRevision, updatedAt: at };
  const input = { decision: 'accepted', rationale: 'Verified the unchanged owned measurement evidence.',
    artifactRef: fx.artifact.ref };
  const request = { projectId: fx.projectId, operation: 'technical_review', targetId: fx.taskId,
    actor: clone(REVIEWER), expectedRevision: committedRevision - 1,
    assignmentId: current.assignment.id, assignmentGeneration: current.assignment.generation, input };
  const requestCanonical = canonicalJson(request);
  const originalDigest = sha(requestCanonical);
  const record = {
    schemaVersion: 1, ref: 'review:' + requestId, projectId: fx.projectId, taskId: fx.taskId,
    requestId, reviewer: clone(REVIEWER), decision: input.decision, rationale: input.rationale,
    reviewedAt: at, reviewedRevision: committedRevision - 1, committedRevision,
    criterionSha256: sha(canonicalJson(current.acceptance.criterion)),
    assignmentId: current.assignment.id, assignmentGeneration: current.assignment.generation,
    holderSessionUuid: current.assignment.holder.sessionUuid, runId: null, runSha256: sha(canonicalJson(null)),
    artifact: clone(fx.artifact),
  };
  current.currentTechnicalReview = record;
  const event = {
    seq, id: '00000000-0000-4000-8000-' + String(index).padStart(12, '0'),
    projectId: fx.projectId, taskId: fx.taskId, action: 'technical_review', at, actor: clone(REVIEWER),
    beforeRevision: committedRevision - 1, afterRevision: committedRevision,
    details: { requestId, stateBefore: current.state, stateAfter: current.state,
      assignmentBefore: current.assignment.id, assignmentAfter: current.assignment.id, technicalReview: clone(record) },
  };
  const original = { requestId, digest: originalDigest, operation: 'technical_review', at, requestCanonical,
    result: { requestId, eventSeq: seq, task: current } };
  const enriched = enrichTechnicalReviewRecord({ receipt: original, event, projectId: fx.projectId });
  current.currentTechnicalReview = enriched;
  event.details.technicalReview = clone(enriched);
  validateTechnicalReviewEvent({ event, projectId: fx.projectId, requestId, digest: originalDigest });
  assertTechnicalReviewEventCoverage({ task: current, event, projectId: fx.projectId });
  const short = shortReceiptFromLegacy({ receipt: original, event, projectId: fx.projectId });
  const prepared = prepareRequestRecord(short, event);
  assert.equal(Buffer.byteLength(prepared.receiptJSON, 'utf8'), RECEIPT_BYTES,
    'CAPACITY_RECIPE_DOMAIN_CONFLICT: producer/validator no longer admits the exact legal 4096-byte record.');
  assert.deepEqual(Object.keys(short.result), ['state', 'reviewRef', 'decision']);
  assert.equal(short.actorId, REVIEWER.sessionUuid);
  assert.equal(short.digest, originalDigest);
  // Deliberately return no original canonical request/body/full receipt.
  return { prepared, task: current, originalDigest, requestId };
}

function runSpaceReservationCheck(fx, reserveBytes, freeBytes, baselineOwnedDataBytes) {
  if (fx.checkSpaceReservation === undefined) return;
  const asynchronousCheck = () => Object.assign(
    new Error('The pre-growth space reservation check must return synchronously.'),
    { code: 'ASYNC_MEASUREMENT_RESERVATION_CHECK' });
  if (Object.prototype.toString.call(fx.checkSpaceReservation) === '[object AsyncFunction]') {
    throw asynchronousCheck();
  }
  const result = fx.checkSpaceReservation(Object.freeze({
    kind: fx.kind, root: fx.root, dataRoot: fx.dataRoot,
    reserveBytes, freeBytes, baselineOwnedDataBytes,
  }));
  if (result !== null && result !== undefined && typeof result.then === 'function') {
    if (result instanceof Promise) void result.catch(() => {});
    throw asynchronousCheck();
  }
}

async function seedCapacity(fx, before) {
  const task = fx.store.getTask(fx.taskId);
  const initialLedger = ledger(fx.reader), initialNative = nativeTask(fx.reader, fx.taskId).native_revision;
  save(path.join(fx.proofRoot, 'CAPACITY_BLUEPRINT.json'), {
    subject: { projectId: task.projectId, taskId: task.id, revision: task.revision, state: task.state,
      assignmentId: task.assignment.id, assignmentGeneration: task.assignment.generation,
      holderSessionUuid: task.assignment.holder.sessionUuid,
      criterionSha256: sha(canonicalJson(task.acceptance.criterion)), resource: task.resource,
      dependenciesSha256: sha(canonicalJson(task.dependencies)), commentsCount: task.comments.length },
    ledger: initialLedger, nativeRevision: initialNative, artifact: fx.artifact,
    recipe: 'Only project/task/request identifiers calibrated; every original digest verified before permanent event enrichment.',
  });
  assert.equal(task.revision, 2);
  assert.equal(initialLedger.seq, 2);
  const estimates = [1, 8, 98, 998, 9998, RECEIPT_COUNT].map(index => maximumReview(fx, task, index, initialLedger.seq));
  const largestRecord = Math.max(...estimates.map(value => Buffer.byteLength(value.prepared.eventJSON, 'utf8') +
    Buffer.byteLength(value.prepared.receiptJSON, 'utf8') + 4096));
  // Four times measured row+index allowance covers DB allocation, indexes,
  // transient WAL/overflow pages and setup headroom. Root's existing machine
  // free-space floor is additional; this is an operation reservation only.
  const reserveBytes = largestRecord * RECEIPT_COUNT * 4 + 64 * MiB;
  const filesystem = fs.statfsSync(fx.dataRoot, { bigint: true });
  const freeBytes = filesystem.bavail * filesystem.bsize;
  assert.ok(freeBytes >= BigInt(reserveBytes), 'Insufficient free bytes for the declared owned fixture reservation.');
  const reservation = { observedAt: iso(Date.now()), reserveBytes, freeBytes: freeBytes.toString(),
    largestMeasuredRecordAndIndexAllowance: largestRecord, multiplication: '40000 * largest * 4 + 64 MiB',
    machineFloorAdditional: true, retainedReviewEvents: RECEIPT_COUNT, receiptPayloadBytes: RECEIPT_COUNT * RECEIPT_BYTES,
    eventSampleBytes: estimates.map(value => Buffer.byteLength(value.prepared.eventJSON, 'utf8')) };
  save(path.join(fx.proofRoot, 'CAPACITY_RESERVATION.json'), reservation);
  runSpaceReservationCheck(fx, reserveBytes, freeBytes, before.tree.totalBytes);
  const seedLog = path.join(fx.proofRoot, 'CAPACITY_SEED.jsonl');
  const identityHash = createHash('sha256');
  let last = null, firstEvent = null, committed = 0, peakDataBytes = before.tree.totalBytes;
  for (let first = 1; first <= RECEIPT_COUNT; first += 128) {
    requireWithin(fx.deadline);
    const batch = [];
    for (let index = first; index <= Math.min(RECEIPT_COUNT, first + 127); index++) {
      batch.push(maximumReview(fx, task, index, initialLedger.seq));
    }
    const final = batch.at(-1), finalCount = first + batch.length - 1;
    const preparedTask = prepareTaskRecord(final.task);
    const nativeRevision = String(BigInt(initialNative) + BigInt(finalCount));
    const nextLedger = { seq: initialLedger.seq + finalCount,
      nativeRevision: String(BigInt(initialLedger.nativeRevision) + BigInt(finalCount)) };
    let begun = false;
    const start = performance.now();
    try {
      fx.setup.exec('BEGIN IMMEDIATE'); begun = true;
      const expectedBefore = initialLedger.seq + committed;
      assert.equal(ledger(fx.setup).seq, expectedBefore, 'Unexpected concurrent fixture writer.');
      for (const value of batch) writePreparedRequest(fx.setup, value.prepared);
      writeTaskRecord(fx.setup, preparedTask, nativeRevision);
      writeTaskProjection(fx.setup, final.task, nativeRevision);
      fx.setup.prepare("UPDATE meta SET value=? WHERE key='ledger'").run(JSON.stringify(nextLedger));
      fx.setup.exec('COMMIT'); begun = false;
    } catch (error) {
      if (begun && fx.setup.isTransaction) try { fx.setup.exec('ROLLBACK'); }
      catch (rollbackError) { error.rollbackError = info(rollbackError); }
      throw error;
    }
    for (const value of batch) identityHash.update(value.requestId).update(':').update(value.originalDigest).update('\n');
    if (firstEvent === null) firstEvent = clone(batch[0].prepared.event);
    committed = finalCount; last = final;
    const physical = inventoryOwnedTree(fx.dataRoot);
    peakDataBytes = Math.max(peakDataBytes, physical.totalBytes);
    append(seedLog, { first, last: committed, count: batch.length, elapsedMs: performance.now() - start,
      physicalBytes: physical.totalBytes, receiptBytes: RECEIPT_BYTES, setupOnly: true });
    sampleMemory(fx, 'capacity_setup');
    await yieldTurn();
  }
  const histogram = fx.reader.prepare('SELECT length(CAST(json AS BLOB)) AS bytes,COUNT(*) AS count FROM receipts GROUP BY bytes ORDER BY bytes').all();
  assert.deepEqual(histogram.map(row => ({ ...row })), [{ bytes: RECEIPT_BYTES, count: RECEIPT_COUNT }]);
  assert.equal(fx.reader.prepare("SELECT COUNT(*) AS count FROM events WHERE operation='technical_review'").get().count, RECEIPT_COUNT);
  assert.equal(ledger(fx.reader).seq, initialLedger.seq + RECEIPT_COUNT);
  const latest = fx.maintenanceClient.call('getTask', { taskId: fx.taskId }).task;
  const event = JSON.parse(fx.reader.prepare('SELECT json FROM events WHERE request_id=?').get(last.requestId).json);
  assert.deepEqual(latest, last.task);
  save(path.join(fx.proofRoot, 'CAPACITY_EDGE_EVENTS.json'), { firstEvent, lastEvent: event,
    currentTechnicalReview: latest.currentTechnicalReview });
  assertTechnicalReviewEventCoverage({ task: latest, event, projectId: fx.projectId });
  return { count: committed, histogram: histogram.map(row => ({ ...row })), reservation, peakDataBytes,
    identitySha256: identityHash.digest('hex'), firstRequestId: estimates[0].requestId, lastRequestId: last.requestId,
    lastEvent: event, lastTask: latest, retainedEvents: streamEvents(fx), seedLog };
}

async function capacityCase(fx) {
  // Clear only the two genuine create/claim receipts through production GC.
  // Their permanent events remain part of every later baseline.
  fx.clock.advance(DAY + 1, 'Expire fixture create/claim receipts for stable capacity baseline.');
  await drainCleanup(fx, { measured: false, label: 'capacity_baseline' });
  const before = snapshot(fx, 'capacity_before_seed_open');
  assert.equal(before.counts.receipts, 0);
  const seeded = await seedCapacity(fx, before);
  const seededSnapshot = snapshot(fx, 'capacity_40000_receipts_open');
  fx.clock.advance(DAY + 1, 'Expire the original 40000 verified review receipts; host clock unchanged.');
  const cleanup = await drainCleanup(fx, { measured: true, label: 'capacity_measured' });
  const after = snapshot(fx, 'capacity_after_cleanup_open');
  assert.equal(cleanup.removedCount, RECEIPT_COUNT);
  assert.equal(after.counts.receipts, 0);
  assert.equal(after.counts.events, seededSnapshot.counts.events);
  assert.equal(after.schemaSha256, before.schemaSha256, 'Production indexes/schema must survive receipt reclamation.');
  assert.deepEqual(streamEvents(fx), seeded.retainedEvents);
  const latest = fx.maintenanceClient.call('getTask', { taskId: fx.taskId }).task;
  assert.deepEqual(latest, seeded.lastTask);
  const permanent = fx.maintenanceClient.call('getRequestEvent', { requestId: seeded.lastRequestId });
  assert.equal(permanent.fingerprint.requestId, seeded.lastRequestId);
  const resolved = resolveTechnicalReviewEvent({ event: permanent.event, task: latest, projectId: fx.projectId,
    verification: { ref: latest.currentTechnicalReview.ref }, authorizeReview: () => true });
  assert.equal(resolved.reviewRecord.requestDigest, permanent.fingerprint.digest);
  assert.equal(fx.reader.prepare('SELECT COUNT(*) AS count FROM receipts').get().count, 0);
  assert.equal(sha(fs.readFileSync(fx.artifact.realPath)), fx.artifact.sha256);
  const timings = writerDistributions(fx);
  const result = {
    dataset: { receipts: seeded.count, receiptBytes: RECEIPT_BYTES, histogram: seeded.histogram,
      retainedReviewEvents: RECEIPT_COUNT, currentLastReviewPreserved: true,
      originalCanonicalBodiesPersisted: false, identitySha256: seeded.identitySha256,
      firstRequestId: seeded.firstRequestId, lastRequestId: seeded.lastRequestId },
    reservation: seeded.reservation, peakSetupDataBytes: seeded.peakDataBytes,
    before, seeded: seededSnapshot, after, cleanup, timings,
    logicalReceiptPayloadBytes: RECEIPT_COUNT * RECEIPT_BYTES,
    physicalBytesRemoved: seededSnapshot.tree.totalBytes - after.tree.totalBytes,
    retainedEventHash: seeded.retainedEvents,
  };
  // Preserve complete measured evidence before asserting unchanged targets.
  fx.completedCaseEvidence = result;
  enforceWriterTargets(timings);
  return result;
}

function acknowledged(reply, requestId, expectedRevision, number) {
  const outcome = reply && typeof reply.replayed === 'boolean' && reply.result?.requestId
    ? reply.result : reply;
  if (reply && typeof reply.replayed === 'boolean') assert.equal(reply.replayed, false);
  assert.equal(outcome?.requestId, requestId);
  assert.equal(outcome?.eventSeq, null, 'Public Store renewal must be eventless.');
  const revision = outcome.revision ?? outcome.task?.revision;
  const renewalNumber = outcome.result?.renewalNumber ?? outcome.renewalNumber ?? outcome.task?.assignment?.renewalNumber;
  assert.equal(revision, expectedRevision, 'Renewal must preserve the original task revision.');
  assert.equal(renewalNumber, number, 'The acknowledged original renewal fence must advance exactly once.');
  return { requestId, eventSeq: null, revision, renewalNumber, replyBytes: bytes(reply) };
}
function retainedSubject(task) {
  return { comments: task.comments, run: task.run, runHistory: task.runHistory, resource: task.resource,
    dependencies: task.dependencies, acceptance: task.acceptance, title: task.title, source: task.source,
    role: task.role, priority: task.priority, createdAt: task.createdAt,
    assignmentId: task.assignment.id, assignmentGeneration: task.assignment.generation,
    holder: task.assignment.holder, claimedAt: task.assignment.claimedAt };
}

async function renewalCase(fx) {
  // Real public comment writes establish a retained history that must not be
  // copied into renewal receipts or changed by progress replacement.
  for (let index = 0; index < 300; index++) {
    requireWithin(fx.deadline);
    const current = fx.store.getTask(fx.taskId);
    fx.store.commentTask(fx.taskId, { kind: 'note', text: 'Retained measurement comment ' + index },
      { actor: HOLDER, requestId: 'm01-retained-comment-' + index, expectedRevision: current.revision,
        assignmentId: current.assignment.id, assignmentGeneration: current.assignment.generation });
    if (index % 25 === 0) await yieldTurn();
  }
  fx.clock.advance(DAY + 1, 'Expire setup receipts before the same-open-handle renewal baseline.');
  await drainCleanup(fx, { measured: false, label: 'renewal_baseline' });
  const baselineTask = fx.store.getTask(fx.taskId);
  assert.equal(baselineTask.comments.length, 300);
  assert.equal(baselineTask.assignment.renewalNumber, 0);
  const initialLedger = ledger(fx.reader), initialNative = nativeTask(fx.reader, fx.taskId).native_revision;
  const retained = retainedSubject(baselineTask);
  const before = snapshot(fx, 'renewal_before_open');
  assert.equal(before.counts.receipts, 0);
  const reserveBytes = before.tree.totalBytes * 2 + RENEWAL_COUNT * 2048 * 4 + 64 * MiB;
  const filesystem = fs.statfsSync(fx.dataRoot, { bigint: true });
  const freeBytes = filesystem.bavail * filesystem.bsize;
  assert.ok(freeBytes >= BigInt(reserveBytes), 'Insufficient free bytes for the owned renewal fixture reservation.');
  const reservation = { observedAt: iso(Date.now()), reserveBytes, freeBytes: freeBytes.toString(),
    multiplication: 'baseline * 2 + 10000 * common-receipt-limit2048 * 4 + 64 MiB', machineFloorAdditional: true };
  save(path.join(fx.proofRoot, 'RENEWAL_RESERVATION.json'), reservation);
  runSpaceReservationCheck(fx, reserveBytes, freeBytes, before.tree.totalBytes);
  const initialEvents = streamEvents(fx);
  const samples = [], sampleLog = path.join(fx.proofRoot, 'RENEWALS.jsonl');
  let first = null, latest = null;
  for (let number = 1; number <= RENEWAL_COUNT; number++) {
    requireWithin(fx.deadline);
    const requestId = 'm01-renew-' + String(number).padStart(5, '0');
    const input = { progress: 'Progress ' + number, evidence: 'artifact:measurement-' + number,
      nextAction: 'Next action ' + number };
    const context = { actor: HOLDER, requestId, expectedRevision: baselineTask.revision,
      assignmentId: baselineTask.assignment.id, assignmentGeneration: baselineTask.assignment.generation,
      expectedRenewalNumber: number - 1 };
    const start = performance.now();
    const reply = fx.store.renewTask(fx.taskId, input, context);
    const elapsedMs = performance.now() - start;
    const acknowledgement = acknowledged(reply, requestId, baselineTask.revision, number);
    const sample = { number, elapsedMs, ...acknowledgement };
    samples.push(sample); append(sampleLog, sample);
    if (number === 1) first = { input: clone(input), context: clone(context) };
    latest = { input, context };
    if (number % 100 === 0) { sampleMemory(fx, 'renewals'); await yieldTurn(); }
  }
  const finalTask = fx.store.getTask(fx.taskId), finalLedger = ledger(fx.reader);
  const finalNative = nativeTask(fx.reader, fx.taskId).native_revision;
  assert.equal(finalTask.assignment.renewalNumber, RENEWAL_COUNT);
  assert.equal(finalTask.revision, baselineTask.revision);
  assert.deepEqual(retainedSubject(finalTask), retained);
  assert.equal(finalTask.assignment.progress, latest.input.progress);
  assert.equal(finalTask.assignment.evidence, latest.input.evidence);
  assert.equal(finalTask.nextAction, latest.input.nextAction);
  assert.equal(finalLedger.seq, initialLedger.seq);
  assert.equal(BigInt(finalLedger.nativeRevision), BigInt(initialLedger.nativeRevision) + BigInt(RENEWAL_COUNT));
  assert.equal(BigInt(finalNative), BigInt(initialNative) + BigInt(RENEWAL_COUNT));
  assert.deepEqual(streamEvents(fx), initialEvents);
  const middle = snapshot(fx, 'renewal_after_10000_open');
  assert.equal(middle.counts.receipts, RENEWAL_COUNT);
  const receiptSizes = fx.reader.prepare(
    'SELECT COUNT(*) AS count,MIN(length(CAST(json AS BLOB))) AS minimum,MAX(length(CAST(json AS BLOB))) AS maximum,' +
    'SUM(length(CAST(json AS BLOB))) AS total FROM receipts').get();
  assert.equal(receiptSizes.count, RENEWAL_COUNT);
  assert.ok(receiptSizes.maximum <= 2048, 'Normal <=64-unit identities retain the 2 KiB receipt bound.');
  const receiptBodies = fx.reader.prepare(
    "SELECT COUNT(*) AS count FROM receipts WHERE json LIKE '%Retained measurement comment%' OR json LIKE '%\"requestCanonical\"%'").get().count;
  assert.equal(receiptBodies, 0);

  fx.clock.advance(DAY + 1, 'Expire all acknowledged renewal receipts without changing the host clock.');
  const cleanup = await drainCleanup(fx, { measured: true, label: 'renewal_measured' });
  const after = snapshot(fx, 'renewal_after_cleanup_open');
  assert.equal(cleanup.removedCount, RENEWAL_COUNT);
  assert.equal(after.counts.receipts, 0);
  assert.equal(after.counts.events, before.counts.events);
  assert.equal(after.schemaSha256, before.schemaSha256, 'Production indexes/schema must survive renewal receipt cleanup.');
  assert.equal(after.counts.task_comments, before.counts.task_comments);
  assert.equal(after.counts.task_run_history, before.counts.task_run_history);
  assert.deepEqual(streamEvents(fx), initialEvents);
  const retainedAfter = fx.store.getTask(fx.taskId);
  assert.deepEqual(retainedAfter, finalTask);
  assert.ok(Date.parse(finalTask.assignment.expiresAt) > fx.clock.now(), 'The stale retry must still have a live original assignment.');
  assert.throws(() => fx.store.renewTask(fx.taskId, first.input, first.context),
    error => error?.code === 'RENEWAL_CONFLICT', 'Expired receipt absence must not reapply original renewal number zero.');
  assert.deepEqual(fx.store.getTask(fx.taskId), finalTask);
  assert.deepEqual(ledger(fx.reader), finalLedger);
  assert.equal(nativeTask(fx.reader, fx.taskId).native_revision, finalNative);
  assert.equal(fx.reader.prepare('SELECT COUNT(*) AS count FROM receipts').get().count, 0);

  const netBytes = after.tree.totalBytes - before.tree.totalBytes;
  const grossBytes = middle.tree.totalBytes - before.tree.totalBytes;
  const timings = writerDistributions(fx);
  const result = {
    acknowledgedLogicalRenewals: samples.length, call: 'Store.renewTask -> production commit; no SQL renewal substitute',
    reservation,
    normalReceiptBytes: { ...receiptSizes }, retainedCommentCount: baselineTask.comments.length,
    taskRevisionBefore: baselineTask.revision, taskRevisionAfter: finalTask.revision,
    taskNativeRevisionBefore: initialNative, taskNativeRevisionAfter: finalNative,
    ledgerBefore: initialLedger, ledgerAfter: finalLedger, retainedEventHash: initialEvents,
    originalFenceRefusedAfterExpiry: true, before, middle, after, cleanup, timings,
    physicalGrowth: { grossBytes, netBytes, maximumNetBytes: MiB,
      grossBytesPerAcknowledgedRenewal: grossBytes / samples.length,
      netBytesPerAcknowledgedRenewal: netBytes / samples.length, sameOpenHandles: true },
    renewalLatencyMs: distribution(samples.map(sample => sample.elapsedMs)),
    publicReplyBytes: distribution(samples.map(sample => sample.replyBytes)),
    rawSamplesPath: sampleLog,
  };
  fx.completedCaseEvidence = result;
  assert.equal(samples.length, RENEWAL_COUNT);
  assert.ok(netBytes <= MiB, 'Net physical growth after 10000 real renewals and GC exceeds 1 MiB: ' + netBytes);
  enforceWriterTargets(timings);
  return result;
}

function machineIdentity(root) {
  const executable = fs.realpathSync(process.execPath), content = fs.readFileSync(executable);
  const stat = fs.statfsSync(root, { bigint: true });
  return {
    host: os.hostname(), platform: process.platform, architecture: process.arch, osRelease: os.release(),
    osVersion: os.version(), cpuModels: [...new Set(os.cpus().map(cpu => cpu.model))], logicalCpuCount: os.cpus().length,
    totalMemoryBytes: os.totalmem(), freeMemoryBytesAtStart: os.freemem(),
    filesystem: { type: String(stat.type), blockSize: String(stat.bsize), freeBytes: String(stat.bavail * stat.bsize),
      storageModel: null, powerState: null },
    node: { executable, bytes: content.length, sha256: sha(content), version: process.version, versions: process.versions,
      execArgv: process.execArgv, nodeOptions: process.env.NODE_OPTIONS ?? null },
    machineRank: 'UNESTABLISHED: ordinary-load contrast is not a cleanup-lock ranking',
  };
}
function physicalCoverage(fx) {
  const external = [];
  for (const [kind, value] of Object.entries(fx.externalCache)) {
    if (value && !inside(fx.dataRoot, value)) external.push({ kind, path: value, bytes: null, coverage: 'outside_owned_tree_unknown' });
  }
  return { ownedTreeObserved: true, boundaryNoActiveStatementOrTransaction: true,
    transientUnlinkedPeakSeparatelyObserved: false, external, completeBoundaryCoverage: external.length === 0 };
}
function memorySummary(fx) {
  const native = process.resourceUsage();
  const steady = fx.memory.filter(sample => !['capacity_setup'].includes(sample.phase));
  return {
    samples: fx.memory, maxSampledRssBytes: Math.max(0, ...fx.memory.map(sample => sample.rss)),
    maxSteadySampledRssBytes: Math.max(0, ...steady.map(sample => sample.rss)),
    nativeMaxRssBytes: native.maxRSS * 1024, nativeResourceUsage: native,
    steadyLimitBytes: 512 * MiB, peakLimitBytes: 1024 * MiB,
    steadyDefinition: 'all boundary/renewal/measured-cleanup samples; excludes only bulk capacity setup',
  };
}

export async function runMeasurementCase(kind, root, { checkSpaceReservation } = {}) {
  assert.ok(['capacity', 'renewals'].includes(kind), 'Unknown finite measurement case.');
  assert.ok(checkSpaceReservation === undefined || typeof checkSpaceReservation === 'function',
    'The optional space reservation check must be a synchronous function.');
  root = fs.realpathSync(root);
  const proofRoot = path.join(root, 'proof');
  const beforeSources = sourcePins();
  const intent = { at: iso(Date.now()), pid: process.pid, parentPid: process.ppid, kind, root,
    cwd: process.cwd(), method: fileURLToPath(import.meta.url), source: beforeSources,
    machine: machineIdentity(root), envelopeMs: CASE_ENVELOPE_MS,
    actualEnvironment: { TMP: process.env.TMP ?? null, TEMP: process.env.TEMP ?? null, TMPDIR: process.env.TMPDIR ?? null,
      NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE ?? null, SQLITE_TMPDIR: process.env.SQLITE_TMPDIR ?? null },
    requirements: { receiptCount: RECEIPT_COUNT, receiptBytes: RECEIPT_BYTES, renewals: RENEWAL_COUNT,
      deleteAndReclaimP95Ms: 50, deleteAndReclaimMaxMs: 150,
      checkpointConservativeTimingOnly: true, otherMaintenanceDistributionsTimingOnly: true,
      netRenewalGrowthBytes: MiB, synchronous: 'FULL', autoCheckpointChanged: false,
      fixtureClockOnly: true, nativeDurationClock: 'monotonic', caseRetryCount: 0 } };
  save(path.join(proofRoot, 'CHILD_INTENT.json'), intent);
  const observer = installConnectionObserver();
  let fx = null, error = null, evidence = null, settingsVerified = false;
  const closeErrors = [];
  try {
    fx = openFixture(root, kind, observer);
    fx.checkSpaceReservation = checkSpaceReservation;
    const schema = schemaRows(fx.reader);
    save(path.join(proofRoot, 'SCHEMA_AND_INDEXES.json'), schema);
    const metadata = Object.fromEntries(fx.reader.prepare('SELECT key,value FROM meta').all().map(row => [row.key, row.value]));
    assert.equal(metadata.schemaVersion, '7');
    assert.equal(metadata.stringCodecVersion, 'utf8.v1');
    assert.equal(metadata.taskProjectionVersion, '3');
    observer.verify(fx.defaultAutocheckpoint); settingsVerified = true;
    evidence = kind === 'capacity' ? await capacityCase(fx) : await renewalCase(fx);
    observer.verify(fx.defaultAutocheckpoint);
    assert.equal(physicalCoverage(fx).completeBoundaryCoverage, true,
      'An inherited external cache/temp location has unknown bytes; it cannot silently count as zero.');
    const memory = memorySummary(fx);
    assert.ok(memory.maxSteadySampledRssBytes <= memory.steadyLimitBytes, 'Steady controller RSS exceeds 512 MiB.');
    assert.ok(memory.nativeMaxRssBytes <= memory.peakLimitBytes, 'Native peak RSS exceeds 1 GiB.');
  } catch (cause) {
    error = cause;
    for (const closeError of cause?.fixtureCloseErrors ?? []) closeErrors.push({ stage: 'native_close', ...closeError });
    evidence = fx?.completedCaseEvidence ?? evidence;
  } finally {
    if (fx) {
      // Preserve the last known OPEN footprint even when a target or operation failed.
      try { snapshot(fx, error ? 'failure_terminal_open' : 'success_terminal_open'); }
      catch (cause) { closeErrors.push({ stage: 'terminal_open_snapshot', ...info(cause) }); }
      for (const handle of [...fx.handles].reverse()) {
        try { handle.close(); } catch (cause) { closeErrors.push({ stage: 'native_close', ...info(cause) }); }
      }
    }
    try { observer.restore(); } catch (cause) { closeErrors.push({ stage: 'observer_restore', ...info(cause) }); }
  }
  let afterSources = null;
  try { afterSources = sourcePins(); assert.equal(afterSources.sha256, beforeSources.sha256, 'Source changed during the original measurement.'); }
  catch (cause) { closeErrors.push({ stage: 'source_after', ...info(cause) }); }
  const closedData = inventoryOwnedTree(path.join(root, 'data'));
  const result = {
    at: iso(Date.now()), pid: process.pid, parentPid: process.ppid, kind,
    status: !error && closeErrors.length === 0 ? 'PASS'
      : error?.code === 'ERR_ASSERTION' && closeErrors.length === 0 ? 'FAILED_TARGET' : 'INCOMPLETE',
    error: error ? info(error) : null, closeErrors, sourceBefore: beforeSources, sourceAfter: afterSources,
    settingsVerified, observer: { description: 'original native exec first; one PRAGMA readback after FULL outside writer; prototype restored',
      observations: observer.observations },
    clock: fx ? { hostAnchorUtc: fx.clock.anchorUtc, transitions: fx.clock.transitions } : null,
    evidence, partialSnapshots: fx?.snapshots ?? [], maintenanceCalls: fx?.maintenance ?? [],
    setupMaintenanceCalls: fx?.setupMaintenance ?? [], memory: fx ? memorySummary(fx) : null,
    physicalCoverage: fx ? physicalCoverage(fx) : null,
    allHandlesClosed: closeErrors.every(item => item.stage !== 'native_close'), postCloseData: closedData,
    proofBytesBeforeResult: inventoryOwnedTree(proofRoot).totalBytes,
    fixtureRetainedForCustody: true, fixtureDeleted: false, moduleAcceptanceClaim: false,
    requiredNativeParentExitCloseProof: 'PARENT_RESULT.json is authoritative for child exit/close, not this in-process receipt',
  };
  const pin = save(path.join(proofRoot, 'RESULT.json'), result);
  console.log(JSON.stringify({ at: iso(Date.now()), status: result.status, kind, pid: process.pid, result: pin }));
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [kind, root] = process.argv.slice(2);
  try {
    const result = await runMeasurementCase(kind, root);
    if (result.status !== 'PASS') process.exitCode = 1;
  } catch (error) {
    // A pre-intent/source-open failure is still a real child failure; parent
    // retains raw stderr and native terminal identity even without RESULT.json.
    console.error(JSON.stringify({ at: iso(Date.now()), pid: process.pid, preflightError: info(error) }));
    process.exitCode = 1;
  }
}
