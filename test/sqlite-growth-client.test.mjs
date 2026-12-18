import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { canonicalJson } from '../src/canonical-json.mjs';
import { resolveTechnicalReviewEvent } from '../src/technical-review-binding.mjs';
import { importStore } from '../src/sqlite-import.mjs';
import { encodeSqlString as legacyEncode, SQL_STRING_CODEC_VERSION as LEGACY_CODEC } from '../src/sqlite-strings.mjs';

const PROJECT = 'project';
const AT = '2026-12-12T00:00:00.000Z';
const ACTOR = { sessionUuid: '40b974d3-e444-48e1-a07b-56ebc80ac426', name: 'Store', role: null };
const hash = text => createHash('sha256').update(text).digest('hex');
const clone = value => JSON.parse(JSON.stringify(value));

function fixture(work) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-growth-client-'));
  const filename = path.join(directory, 'authority.sqlite');
  let clock = Date.parse(AT);
  const client = createSqliteClient({ dbPath: filename, projectId: PROJECT, now: () => clock });
  const readers = [];
  try {
    client.call('init');
    return work({ client, filename, directory,
      setClock: value => { clock = Date.parse(value); },
      reader() { const db = new DatabaseSync(filename, { readOnly: true }); readers.push(db); return db; },
    });
  } finally {
    for (const reader of readers) reader.close();
    client.close();
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
function task(id = 'task', changes = {}) {
  return {
    id, projectId: PROJECT, title: 'Task ' + id, source: null, revision: 1, state: 'open',
    priority: 2, role: null, resource: null, dependencies: [], acceptance: { criterion: 'Verify', requiresAuthorAcceptance: false },
    assignment: null, assignmentGeneration: 0, comments: [], run: null, runHistory: [],
    blocker: null, nextAction: null, currentTechnicalReview: null,
    createdAt: AT, updatedAt: AT, ...changes,
  };
}
function prepare(client, value, {
  operation = 'create', requestId = 'request-' + value.id, input = {},
  expectedRevision = operation === 'create' ? null : value.revision - 1,
  assignmentId = null, assignmentGeneration, expectedRenewalNumber, actor = ACTOR,
} = {}) {
  const view = client.call('snapshot', { projection: 'selected', fullTaskIds: [value.id] });
  const before = view.tasks.find(entry => entry.task.id === value.id);
  const request = { projectId: PROJECT, operation, targetId: operation === 'create' ? null : value.id,
    actor, expectedRevision, assignmentId,
    ...(assignmentGeneration === undefined ? {} : { assignmentGeneration }),
    ...(expectedRenewalNumber === undefined ? {} : { expectedRenewalNumber }), input };
  const requestCanonical = canonicalJson(request);
  const event = operation === 'renew' ? null : {
    seq: view.ledger.seq + 1, id: 'event-' + requestId, projectId: PROJECT, taskId: value.id,
    action: operation, at: value.updatedAt, actor, beforeRevision: before?.task.revision ?? 0,
    afterRevision: value.revision, details: { requestId, stateBefore: before?.task.state ?? null,
      stateAfter: value.state, assignmentBefore: before?.task.assignment?.id ?? null,
      assignmentAfter: value.assignment?.id ?? null },
  };
  return {
    expectedLedger: view.ledger, target: { id: value.id, task: value, expectedNativeRevision: before?.nativeRevision ?? null },
    readGuards: [], resourceChanges: [], event,
    receipt: { requestId, digest: hash(requestCanonical), operation, at: value.updatedAt, requestCanonical,
      result: { requestId, eventSeq: event?.seq ?? null, task: value } },
  };
}

function observeTargetReads(taskId, work) {
  const originalPrepare = DatabaseSync.prototype.prepare;
  const calls = [], wrapped = [];
  DatabaseSync.prototype.prepare = function (sql, ...args) {
    const statement = Reflect.apply(originalPrepare, this, [sql, ...args]);
    const normalized = sql.trim().replace(/\s+/g, ' ').replace(/;$/, '');
    if (/^SELECT\b.*\bFROM tasks WHERE id=\?$/i.test(normalized)) {
      const originalGet = statement.get;
      wrapped.push({ statement, originalGet });
      statement.get = function (...params) {
        const result = Reflect.apply(originalGet, this, params);
        if (params[0] === taskId) calls.push(normalized);
        return result;
      };
    }
    return statement;
  };
  try { return { result: work(), calls }; }
  finally {
    DatabaseSync.prototype.prepare = originalPrepare;
    for (const { statement, originalGet } of wrapped) statement.get = originalGet;
  }
}

test('new destination is schema7/plain UTF8/projection3 with incremental reclamation and FULL WAL', () => fixture(({ reader }) => {
  const db = reader();
  const meta = Object.fromEntries(db.prepare('SELECT key,value FROM meta').all().map(row => [row.key, row.value]));
  assert.equal(meta.schemaVersion, '7');
  assert.equal(meta.stringCodecVersion, 'utf8.v1');
  assert.equal(meta.taskProjectionVersion, '3');
  assert.equal(meta.projectId, PROJECT);
  assert.equal(db.prepare('PRAGMA auto_vacuum').get().auto_vacuum, 2);
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='technical_review_bindings'").get(), undefined);
}));

test('old schema init refuses before changing journal mode or the original database', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-growth-old-'));
  const filename = path.join(directory, 'original.sqlite');
  let original = new DatabaseSync(filename);
  original.exec('CREATE TABLE meta(key TEXT PRIMARY KEY,value TEXT NOT NULL)');
  const put = original.prepare('INSERT INTO meta(key,value) VALUES (?,?)');
  put.run('schemaVersion', '4'); put.run('projectId', legacyEncode(PROJECT)); put.run('stringCodecVersion', LEGACY_CODEC);
  original.close();
  const before = fs.readFileSync(filename);
  const client = createSqliteClient({ dbPath: filename, projectId: PROJECT });
  try {
    assert.throws(() => client.call('init'), { code: 'MIGRATION_REQUIRED' });
    assert.deepEqual(fs.readFileSync(filename), before);
    original = new DatabaseSync(filename, { readOnly: true });
    assert.equal(original.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
    original.close();
  } finally {
    client.close(); fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('300 comments stay in history while a committed receipt stays below 2 KiB', () => fixture(({ client, reader }) => {
  const value = task('history', { comments: Array.from({ length: 300 }, (_, i) =>
    ({ id: 'comment-' + i, kind: 'note', text: 'Note ' + i + ' Ø'.repeat(100), createdAt: AT })) });
  const input = prepare(client, value);
  const result = client.call('commit', input);
  assert.equal(result.replayed, false);
  assert.equal(result.result.requestId, input.receipt.requestId);
  assert.equal(result.result.revision, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(result.result), 'utf8') <= 2048);
  assert.equal(Object.hasOwn(result.result, 'task'), false);
  const db = reader();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_comments').get().n, 300);
  const row = db.prepare('SELECT json FROM receipts WHERE request_id=?').get(input.receipt.requestId);
  assert.equal(row.json.includes('Note 299'), false);
  assert.deepEqual(client.call('getTask', { taskId: value.id }).task, value);
  assert.deepEqual(client.call('commit', input).result, result.result);
}));

test('cleaned receipts reconcile through the unique event and cannot execute changed intent', () => fixture(({ client, setClock, reader }) => {
  const input = prepare(client, task());
  client.call('commit', input);
  setClock('2026-12-13T00:00:00.000Z');
  const cleanup = client.call('cleanupReceipts');
  assert.equal(cleanup.complete, true);
  assert.equal(reader().prepare('SELECT COUNT(*) AS n FROM receipts').get().n, 0);
  const found = client.call('getRequest', { requestId: input.receipt.requestId, expectedDigest: input.receipt.digest });
  assert.equal(found.receipt, null);
  assert.equal(found.committed.eventSeq, 1);
  assert.throws(() => client.call('commit', input), error => error.code === 'ALREADY_COMMITTED' &&
    error.details.currentRevision === 1 && error.details.committed.eventSeq === 1);
  const changed = clone(input);
  const request = JSON.parse(changed.receipt.requestCanonical); request.input = { changed: true };
  changed.receipt.requestCanonical = canonicalJson(request);
  changed.receipt.digest = hash(changed.receipt.requestCanonical);
  assert.throws(() => client.call('commit', changed), { code: 'REQUEST_ID_CONFLICT' });
  assert.equal(client.call('events').events.length, 1);
}));

test('renewal keeps task revision and journal sequence while changing native revision and renewal number', t => fixture(({ client, setClock }) => {
  const assignment = { id: 'assignment', generation: 1, renewalNumber: 0, holder: ACTOR, claimedAt: AT,
    expiresAt: '2026-12-15T00:00:00.000Z' };
  const before = task('renew', { state: 'in_progress', assignmentGeneration: 1, assignment });
  client.call('commit', prepare(client, before));
  const first = client.call('getTasks', { taskIds: [before.id] });
  const after = { ...before, assignment: { ...assignment, renewalNumber: 1,
    renewedAt: AT, expiresAt: '2026-12-16T00:00:00.000Z' } };
  const input = prepare(client, after, { operation: 'renew', requestId: 'renew-original',
    expectedRevision: 1, assignmentId: assignment.id, assignmentGeneration: 1, expectedRenewalNumber: 0 });
  const observed = observeTargetReads(before.id, () => client.call('commit', input));
  const committed = observed.result;
  t.diagnostic('Native renewal target reads: ' + observed.calls.length);
  t.diagnostic('Target statements: ' + observed.calls.join(' | '));
  assert.equal(committed.result.eventSeq, null);
  assert.equal(committed.result.revision, 1);
  assert.equal(committed.result.result.renewalNumber, 1);
  const current = client.call('getTasks', { taskIds: [before.id] });
  assert.equal(current.ledger.seq, first.ledger.seq);
  assert.notEqual(current.ledger.nativeRevision, first.ledger.nativeRevision);
  assert.notEqual(current.tasks[0].nativeRevision, first.tasks[0].nativeRevision);
  assert.equal(current.tasks[0].task.revision, 1);
  assert.equal(client.call('commit', input).replayed, true);
  setClock('2026-12-13T00:00:00.000Z');
  client.call('cleanupReceipts');
  assert.deepEqual(client.call('getRequest', { requestId: 'renew-original' }),
    { receipt: null, committed: null, journalChecked: true });
  // A retry may reread native CAS, but its original domain renewal number remains.
  const refreshedNative = clone(input);
  const view = client.call('getTasks', { taskIds: [before.id] });
  refreshedNative.expectedLedger = view.ledger;
  refreshedNative.target.expectedNativeRevision = view.tasks[0].nativeRevision;
  assert.throws(() => client.call('commit', refreshedNative), { code: 'RENEWAL_CONFLICT' });
  assert.equal(client.call('events').events.length, 1);
  assert.equal(client.call('getTask', { taskId: before.id }).task.assignment.renewalNumber, 1);
  assert.equal(observed.calls.length, 1, 'Renewal must read the authoritative target row once.');
}));

test('renewal checks target CAS and read guards before parsing stored target JSON', () => fixture(({ client, filename }) => {
  const assignment = { id: 'ordered-assignment', generation: 1, renewalNumber: 0, holder: ACTOR, claimedAt: AT,
    expiresAt: '2026-12-15T00:00:00.000Z' };
  const before = task('ordered-renew', { state: 'in_progress', assignmentGeneration: 1, assignment });
  const guard = task('renew-guard');
  client.call('commit', prepare(client, before));
  client.call('commit', prepare(client, guard));
  const guardRevision = client.call('getTasks', { taskIds: [guard.id] }).tasks[0].nativeRevision;
  const after = { ...before, assignment: { ...assignment, renewalNumber: 1,
    renewedAt: AT, expiresAt: '2026-12-16T00:00:00.000Z' } };
  const input = prepare(client, after, { operation: 'renew', requestId: 'renew-precedence',
    expectedRevision: 1, assignmentId: assignment.id, assignmentGeneration: 1, expectedRenewalNumber: 0 });
  input.readGuards = [{ id: guard.id, nativeRevision: guardRevision }];
  const writer = new DatabaseSync(filename);
  try {
    writer.prepare('UPDATE tasks SET json=? WHERE id=?').run('{', before.id);
    const wrongTarget = clone(input);
    wrongTarget.target.expectedNativeRevision = '0';
    wrongTarget.readGuards[0].nativeRevision = '0';
    assert.throws(() => client.call('commit', wrongTarget),
      error => error.code === 'CAS_CONFLICT' && error.details.id === before.id,
      'The target CAS precedes both a stale guard and invalid stored JSON.');
    const wrongGuard = clone(input);
    wrongGuard.readGuards[0].nativeRevision = '0';
    assert.throws(() => client.call('commit', wrongGuard),
      error => error.code === 'CAS_CONFLICT' && error.details.id === guard.id,
      'Read guards precede parsing the stored target JSON.');
    assert.throws(() => client.call('commit', input), SyntaxError,
      'Stored target JSON is parsed once all native revision fences pass.');
    assert.equal(writer.prepare('SELECT json FROM tasks WHERE id=?').get(before.id).json, '{');
    assert.equal(writer.prepare('SELECT 1 FROM receipts WHERE request_id=?').get(input.receipt.requestId), undefined);
    assert.equal(client.call('events').events.length, 2);
  } finally { writer.close(); }
}));

test('UTF8 inventory uses code-point order and literal percent/underscore search', () => fixture(({ client, reader }) => {
  for (const id of ['\u{10000}', '\uE000', 'u0061', 'a']) {
    client.call('commit', prepare(client, task(id, { title: id === 'a' ? 'literal %_ text' : 'plain' })));
  }
  const all = client.call('inventory', { limit: 100 });
  assert.deepEqual(all.tasks.map(value => value.id), ['a', 'u0061', '\uE000', '\u{10000}']);
  const literal = client.call('inventory', { filter: { literal: '%_' }, limit: 100 });
  assert.deepEqual(literal.tasks.map(value => value.id), ['a']);
  assert.equal(reader().prepare('SELECT hex(id) AS encoded FROM tasks WHERE id=?').get('\u{10000}').encoded, 'F0908080');
}));

test('surrogate refusal leaves task, history, event and receipt unchanged', () => fixture(({ client, reader }) => {
  const value = task('bad-title', { title: 'bad\uD800' });
  const input = prepare(client, value);
  assert.throws(() => client.call('commit', input), error => error.code === 'INVALID_INPUT' &&
    typeof error.details.field === 'string' && error.details.field.includes('task') && error.details.field.includes('title'));
  const db = reader();
  for (const table of ['tasks', 'task_comments', 'events', 'receipts']) {
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ' + table).get().n, 0);
  }
}));

test('v5 export/import retains full history and durable request fingerprints in a new file', () => fixture(({ client, directory }) => {
  const value = task('copy', { comments: [{ id: 'note', kind: 'note', text: 'Ø', createdAt: AT }] });
  client.call('commit', prepare(client, value));
  const data = client.call('export');
  assert.equal(data.format, 'shift.sqlite-export.v5');
  const target = createSqliteClient({ dbPath: path.join(directory, 'copy.sqlite'), projectId: PROJECT,
    now: () => Date.parse(AT) });
  try {
    assert.equal(target.call('import', { data }).imported, true);
    assert.deepEqual(target.call('getTask', { taskId: value.id }).task, value);
    assert.deepEqual(target.call('events'), client.call('events'));
    assert.deepEqual(target.call('getRequest', { requestId: 'request-copy' }),
      client.call('getRequest', { requestId: 'request-copy' }));
    assert.equal(target.call('import', { data }).imported, false);
  } finally { target.close(); }
}));

test('post-COMMIT optional budget-clock failure preserves the known short result', () => fixture(({ client, reader }) => {
  const input = prepare(client, task('known'));
  const db = reader();
  const clockError = Object.assign(new Error('post-commit clock failure'), { code: 'RUN_CONTEXT_INVALID' });
  let observed = false;
  const operationContext = { remainingMs() {
    if (db.prepare('SELECT 1 FROM receipts WHERE request_id=?').get(input.receipt.requestId)) {
      observed = true;
      throw clockError;
    }
    return 30000;
  } };
  const result = client.call('commit', input, { operationContext });
  assert.equal(observed, true);
  assert.equal(result.replayed, false);
  assert.equal(result.result.requestId, input.receipt.requestId);
  assert.equal(client.call('maintenanceStatus').error.code, 'RUN_CONTEXT_INVALID');
  assert.equal(client.call('getTask', { taskId: 'known' }).task.revision, 1);
}));

test('cleanup records deletion and reclamation as distinct committed writer intervals', () => fixture(({ client, setClock }) => {
  client.call('commit', prepare(client, task()));
  setClock('2026-12-13T00:00:00.000Z');
  const cleaned = client.call('cleanupReceipts');
  assert.equal(cleaned.complete, true);
  for (const kind of ['delete', 'reclaim']) {
    const rows = cleaned.writerTimings.filter(row => row.kind === kind);
    assert.ok(rows.length > 0);
    assert.ok(rows.every(row => row.committed && row.heldMs >= 0 && row.conservativeMs >= row.heldMs));
  }
  assert.equal(client.call('events').events.length, 1);
}));

test('an active later client uses the persisted due time rather than delaying another 15 minutes', () => fixture(({ client, filename, reader }) => {
  client.call('commit', prepare(client, task()));
  const db = reader();
  let clock = Date.parse('2026-12-12T00:14:00.000Z');
  const second = createSqliteClient({ dbPath: filename, projectId: PROJECT, now: () => clock });
  try {
    const initial = JSON.parse(db.prepare("SELECT value FROM meta WHERE key='receiptMaintenance'").get().value);
    second.call('getTask', { taskId: 'task' });
    const notYet = JSON.parse(db.prepare("SELECT value FROM meta WHERE key='receiptMaintenance'").get().value);
    assert.equal(notYet.generation, initial.generation);
    clock = Date.parse('2026-12-12T00:15:00.000Z');
    second.call('getTask', { taskId: 'task' });
    const due = JSON.parse(db.prepare("SELECT value FROM meta WHERE key='receiptMaintenance'").get().value);
    assert.equal(due.generation, initial.generation + 1);
    assert.equal(due.startedAt, '2026-12-12T00:15:00.000Z');
  } finally { second.close(); }
}));

test('cleanup completion-clock failure is recorded without replacing known cleanup', () => fixture(({ client, filename, reader }) => {
  client.call('commit', prepare(client, task()));
  const db = reader(), future = '2026-12-13T00:00:00.000Z';
  const failure = Object.assign(new Error('finished clock unavailable'), { code: 'RUN_CONTEXT_INVALID' });
  const second = createSqliteClient({ dbPath: filename, projectId: PROJECT, now() {
    const row = db.prepare("SELECT value FROM meta WHERE key='receiptMaintenance'").get();
    const state = row ? JSON.parse(row.value) : null;
    if (state?.startedAt === future && state.ownerId === null) throw failure;
    return Date.parse(future);
  } });
  try {
    const result = second.call('cleanupReceipts');
    assert.equal(result.complete, true);
    assert.equal(result.removedCount, 1);
    assert.equal(result.finishedAt, null);
    assert.equal(result.finishedAtError.code, 'RUN_CONTEXT_INVALID');
    assert.equal(result.error.code, 'RUN_CONTEXT_INVALID');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM receipts').get().n, 0);
  } finally { second.close(); }
}));

test('native technical review remains verifiable from its permanent event after receipt cleanup', () => fixture(({ client, setClock, reader, directory }) => {
  const reviewer = { sessionUuid: '22222222-2222-4222-8222-222222222222', name: 'Independent reviewer', role: 'reviewer' };
  const criterion = { type: 'manual', description: 'Check the original retained evidence.' };
  const assignment = { id: 'review-assignment', generation: 1, renewalNumber: 0,
    holder: ACTOR, claimedAt: AT, expiresAt: '2026-12-15T00:00:00.000Z' };
  const comments = Array.from({ length: 300 }, (_, i) => ({
    id: 'review-note-' + i, kind: 'note', text: 'Retained review history ' + i + ' Ø'.repeat(64),
    createdAt: AT, readBy: [], resolved: null, resolution: null,
  }));
  comments[299] = { id: 'review-question-final', kind: 'question', text: 'Was the last record checked?',
    createdAt: AT, readBy: [], resolved: true, resolution: { text: 'Yes', at: AT, by: ACTOR.sessionUuid } };
  const before = task('reviewed', { state: 'in_progress', acceptance: { criterion, requiresAuthorAcceptance: true },
    assignmentGeneration: 1, assignment, comments });
  client.call('commit', prepare(client, before));
  const requestId = 'native-technical-review';
  const artifact = { ref: 'review-proof.txt', realPath: path.join(directory, 'review-proof.txt'),
    sha256: hash('original evidence'), bytes: Buffer.byteLength('original evidence') };
  const record = {
    schemaVersion: 1, ref: 'review:' + requestId, projectId: PROJECT, taskId: before.id,
    requestId, reviewer, decision: 'accepted', rationale: 'Original evidence and all history checked.',
    reviewedAt: AT, reviewedRevision: 1, committedRevision: 2,
    criterionSha256: hash(canonicalJson(criterion)), assignmentId: assignment.id, assignmentGeneration: 1,
    holderSessionUuid: ACTOR.sessionUuid, runId: null, runSha256: hash('null'), artifact,
  };
  const after = { ...before, revision: 2, currentTechnicalReview: record };
  const input = prepare(client, after, { operation: 'technical_review', requestId,
    expectedRevision: 1, assignmentId: assignment.id, assignmentGeneration: 1, actor: reviewer,
    input: { decision: record.decision, rationale: record.rationale, artifactRef: artifact.ref } });
  input.event.details.technicalReview = record;
  const committed = client.call('commit', input);
  assert.equal(committed.result.result.reviewRef, record.ref);
  assert.equal(committed.result.result.decision, 'accepted');
  assert.equal(committed.result.eventSeq, 2);
  const native = client.call('getRequestEvent', { requestId });
  const current = client.call('getTask', { taskId: before.id }).task;
  assert.equal(current.comments.length, 300);
  assert.equal(current.currentTechnicalReview.bindingVersion, 1);
  assert.equal(current.currentTechnicalReview.requestDigest, input.receipt.digest);
  assert.deepEqual(native.event.details.technicalReview, current.currentTechnicalReview);
  for (const [key, value] of Object.entries(record)) assert.deepEqual(current.currentTechnicalReview[key], value);
  assert.ok(Buffer.byteLength(reader().prepare('SELECT json FROM receipts WHERE request_id=?').get(requestId).json) <= 2048);
  assert.equal(client.call('commit', input).replayed, true);

  setClock('2026-12-13T00:00:00.000Z');
  assert.equal(client.call('cleanupReceipts').complete, true);
  assert.equal(reader().prepare('SELECT COUNT(*) AS n FROM receipts').get().n, 0);
  const permanent = client.call('getRequestEvent', { requestId });
  assert.deepEqual(permanent.event, native.event);
  let authorityChecks = 0;
  const resolveReview = (event, value, allowed = true) => resolveTechnicalReviewEvent({
    event, task: value, projectId: PROJECT, verification: { ref: record.ref },
    authorizeReview(context) {
      authorityChecks++;
      assert.equal(context.action, 'technical_review');
      assert.deepEqual(context.actor, reviewer);
      assert.equal(context.input.consumeReviewRef, record.ref);
      return allowed;
    },
  });
  const resolved = resolveReview(permanent.event, current);
  assert.equal(authorityChecks, 1);
  assert.equal(resolved.reviewRecord.requestDigest, input.receipt.digest);
  assert.deepEqual(Object.keys(resolved.reviewedTask).sort(),
    ['projectId', 'id', 'revision', 'currentTechnicalReview'].sort());
  assert.throws(() => resolveReview(permanent.event, current, false), { code: 'NOT_AUTHORIZED' });
  const changed = clone(current);
  changed.comments[299].resolution.text = 'Different evidence';
  assert.throws(() => resolveReview(permanent.event, changed), { code: 'VERIFICATION_STALE' });
  assert.throws(() => resolveReview(null, current), { code: 'VERIFICATION_RECORD_INVALID' });
  assert.equal(client.call('events').events.length, 2);
  assert.throws(() => client.call('commit', input), { code: 'ALREADY_COMMITTED' });
}));

test('public portable import accepts v5 permanent evidence after expired receipts are reclaimed', () => fixture(({ client, directory, setClock }) => {
  const value = task('public-import', { comments: [{ id: 'retained', kind: 'note', text: 'Original text', createdAt: AT }] });
  const input = prepare(client, value);
  client.call('commit', input);
  setClock('2026-12-13T00:00:00.000Z');
  assert.equal(client.call('cleanupReceipts').complete, true);
  const data = client.call('export');
  assert.equal(data.format, 'shift.sqlite-export.v5');
  assert.equal(data.receipts.length, 0);
  assert.equal(data.requestEvents.length, 1);
  const dbPath = path.join(directory, 'public-copy.sqlite');
  const options = { dbPath, projectId: PROJECT, data, deadlineMs: 10000 };
  assert.deepEqual(importStore(options), { projectId: PROJECT, imported: true });
  const target = createSqliteClient({ dbPath, projectId: PROJECT, readOnly: true });
  try {
    assert.deepEqual(target.call('getTask', { taskId: value.id }).task, value);
    const found = target.call('getRequest', { requestId: input.receipt.requestId, expectedDigest: input.receipt.digest });
    assert.equal(found.receipt, null);
    assert.equal(found.committed.digest, input.receipt.digest);
    assert.equal(found.committed.eventSeq, 1);
    assert.deepEqual(target.call('export').requestEvents, data.requestEvents);
  } finally { target.close(); }
  assert.deepEqual(importStore(options), { projectId: PROJECT, imported: false });
  assert.deepEqual(data.receipts, [], 'The caller document remains unchanged.');

  const malformed = clone(data);
  malformed.requestEvents[0].actorId = 'different-original-actor';
  const refusedPath = path.join(directory, 'not-created.sqlite');
  assert.throws(() => importStore({ dbPath: refusedPath, projectId: PROJECT, data: malformed }),
    error => ['LEGACY_EXPORT_INVALID', 'MIGRATION_EVIDENCE_MISSING'].includes(error.code));
  assert.equal(fs.existsSync(refusedPath), false, 'Malformed permanent evidence cannot create a target file.');
}));

test('checkpoint failure records its conservative interval without replacing a known operation result', t => fixture(({ client, setClock }) => {
  const value = task('checkpoint-known');
  client.call('commit', prepare(client, value));
  setClock('2026-12-13T00:00:00.000Z');
  const failure = Object.assign(new Error('injected checkpoint failure'), { code: 'TEST_CHECKPOINT_ERROR' });
  let checkpointAttempts = 0;
  const originalPrepare = DatabaseSync.prototype.prepare;
  const mocked = t.mock.method(DatabaseSync.prototype, 'prepare', function (sql, ...args) {
    if (sql === 'PRAGMA wal_checkpoint(TRUNCATE)') { checkpointAttempts++; throw failure; }
    return Reflect.apply(originalPrepare, this, [sql, ...args]);
  });
  try {
    assert.deepEqual(client.call('getTask', { taskId: value.id }).task, value);
    const observed = client.call('maintenanceStatus');
    assert.equal(observed.complete, false);
    assert.equal(observed.error.code, failure.code);
    const attempt = observed.writerTimings.find(row => row.kind === 'checkpoint');
    assert.ok(attempt);
    assert.equal(attempt.committed, false);
    assert.equal(attempt.heldMs, null);
    assert.equal(attempt.nativeLockNotSeparatelyObserved, true);
    assert.equal(attempt.error.code, failure.code);
    assert.ok(Number.isFinite(attempt.conservativeMs) && attempt.conservativeMs >= 0);
    assert.equal(checkpointAttempts, 1);
    assert.equal(client.call('cleanupReceipts').notDue, true,
      'The failed owner must not retry the same pass immediately with a new public budget.');
    assert.equal(checkpointAttempts, 1);
    setClock('2026-12-13T00:15:00.000Z');
    assert.throws(() => client.call('cleanupReceipts'), error => error === failure);
    assert.equal(checkpointAttempts, 2);
    const explicit = client.call('maintenanceStatus').writerTimings.find(row => row.kind === 'checkpoint');
    assert.equal(explicit.error.code, failure.code);
    assert.ok(Number.isFinite(explicit.conservativeMs) && explicit.conservativeMs >= 0);
  } finally { mocked.mock.restore(); }
  setClock('2026-12-13T00:30:00.000Z');
  assert.equal(client.call('cleanupReceipts').complete, true);
  assert.deepEqual(client.call('getTask', { taskId: value.id }).task, value);
}));

test('explicit native init rebuilds an older derived cache while ordinary reads leave it untouched', () => fixture(({ client, filename }) => {
  const assignment = { id: 'cache-assignment', generation: 1, renewalNumber: 19,
    holder: ACTOR, claimedAt: AT, expiresAt: '2026-12-15T00:00:00.000Z' };
  const value = task('old-cache', { state: 'in_progress', assignmentGeneration: 1, assignment });
  client.call('commit', prepare(client, value));
  const writer = new DatabaseSync(filename);
  try {
    const authority = () => Object.fromEntries(['tasks', 'task_comments', 'task_run_history', 'events', 'receipts', 'resources']
      .map(table => [table, writer.prepare('SELECT * FROM ' + table + ' ORDER BY 1').all()]));
    const before = authority();
    const projection = JSON.parse(writer.prepare('SELECT metadata_json FROM task_meta WHERE task_id=?').get(value.id).metadata_json);
    delete projection.assignment.renewalNumber;
    writer.exec('BEGIN IMMEDIATE');
    writer.prepare('UPDATE task_meta SET metadata_json=? WHERE task_id=?').run(JSON.stringify(projection), value.id);
    writer.prepare("UPDATE meta SET value='2' WHERE key='taskProjectionVersion'").run();
    writer.exec('COMMIT');
    const stale = writer.prepare('SELECT metadata_json FROM task_meta WHERE task_id=?').get(value.id).metadata_json;
    assert.throws(() => client.call('inventory', { metadataOnly: true }), { code: 'MIGRATION_REQUIRED' });
    assert.equal(writer.prepare('SELECT metadata_json FROM task_meta WHERE task_id=?').get(value.id).metadata_json, stale);
    assert.deepEqual(client.call('init'), { projectId: PROJECT, initialized: true });
    assert.equal(writer.prepare("SELECT value FROM meta WHERE key='taskProjectionVersion'").get().value, '3');
    assert.equal(client.call('inventory', { metadataOnly: true }).tasks[0].assignment.renewalNumber, 19);
    assert.deepEqual(authority(), before);
    assert.deepEqual(client.call('init'), { projectId: PROJECT, initialized: false });
    assert.deepEqual(authority(), before);
  } finally { writer.close(); }
}));
