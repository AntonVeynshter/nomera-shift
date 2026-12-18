import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { canonicalJson } from '../src/canonical-json.mjs';

const PROJECT = 'renewal-storage-project';
const TASK = 'retained-renewal-task';
const AT = '2026-12-12T12:00:00.000Z';
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const ACTOR = { sessionUuid: '40b974d3-e444-48e1-a07b-56ebc80ac426', name: 'Store', role: null };
const clone = value => structuredClone(value);
const hash = value => createHash('sha256').update(value, 'utf8').digest('hex');
const iso = value => new Date(value).toISOString();

function taskEntry(view) {
  assert.equal(view.tasks.length, 1);
  assert.equal(view.tasks[0].task.id, TASK);
  return view.tasks[0];
}
function readView(client) { return client.call('getTasks', { taskIds: [TASK] }); }

function fixture(t, work, { leaseMs = HOUR } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-renewal-storage-'));
  const filename = path.join(directory, 'authority.sqlite');
  const clients = [], readers = [];
  let clock = Date.parse(AT);
  // Every handle is owned by this unique fixture. A close failure retains its
  // directory rather than attempting deletion with uncertain live handles.
  t.after(() => {
    const errors = [];
    for (const connection of [...readers, ...clients.reverse()]) {
      try { connection.close(); } catch (error) { errors.push(error); }
    }
    if (errors.length) throw new AggregateError(errors, 'Could not close owned renewal fixture ' + directory);
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const openClient = () => {
    const client = createSqliteClient({ dbPath: filename, projectId: PROJECT, now: () => clock });
    clients.push(client);
    return client;
  };
  const reader = () => {
    const db = new DatabaseSync(filename, { readOnly: true });
    readers.push(db);
    return db;
  };
  const client = openClient();
  client.call('init');
  const comments = Array.from({ length: 300 }, (_, index) => ({
    id: 'retained-comment-' + index, kind: 'note', text: 'Original comment ' + index + ': Ø e\u0301',
    createdAt: AT,
  }));
  // This is a trusted M01 storage fixture. Domain claim/holder admission is
  // tested by M02/M03; all persistence here still goes through client.commit.
  const value = {
    id: TASK, projectId: PROJECT, title: 'Retained renewal storage', source: null,
    revision: 1, state: 'in_progress', priority: 2, role: null, resource: null, dependencies: [],
    acceptance: { criterion: 'Verify retained renewal state', requiresAuthorAcceptance: false },
    assignmentGeneration: 1,
    assignment: { id: 'assignment-renewal-1', generation: 1, renewalNumber: 0, holder: clone(ACTOR),
      claimedAt: AT, expiresAt: iso(clock + leaseMs), progress: 'Seed progress', evidence: 'Seed evidence' },
    comments: clone(comments), run: null, runHistory: [], blocker: null, nextAction: 'Seed next action',
    currentTechnicalReview: null, createdAt: AT, updatedAt: AT,
  };
  const initial = client.call('snapshot', { projection: 'selected', fullTaskIds: [TASK] });
  const requestId = 'seed-retained-task';
  const request = { projectId: PROJECT, operation: 'create', targetId: null, actor: clone(ACTOR),
    expectedRevision: null, assignmentId: null, input: { title: value.title } };
  const requestCanonical = canonicalJson(request);
  const event = { seq: initial.ledger.seq + 1, id: 'event-seed-retained-task',
    projectId: PROJECT, taskId: TASK, action: 'create', at: AT, actor: clone(ACTOR),
    beforeRevision: 0, afterRevision: 1,
    details: { requestId, stateBefore: null, stateAfter: value.state,
      assignmentBefore: null, assignmentAfter: value.assignment.id } };
  const seeded = client.call('commit', {
    expectedLedger: initial.ledger,
    target: { id: TASK, task: value, expectedNativeRevision: null },
    readGuards: [], resourceChanges: [], event,
    receipt: { requestId, digest: hash(requestCanonical), operation: 'create', at: AT, requestCanonical,
      result: { requestId, eventSeq: event.seq, task: value } },
  });
  assert.equal(seeded.replayed, false);
  return work({
    client, openClient, reader, comments, leaseMs,
    now: () => clock, setClock: value => { clock = value; }, advance: delta => { clock += delta; },
    baseline: readView(client),
  });
}

function renewalPlan(view, { requestId, now, leaseMs, progress, evidence, nextAction }) {
  const before = taskEntry(view), original = before.task.assignment;
  assert.ok(original && Number.isSafeInteger(original.renewalNumber));
  const at = iso(now);
  const value = {
    ...clone(before.task), updatedAt: at, nextAction,
    assignment: { ...clone(original), renewalNumber: original.renewalNumber + 1,
      progress, evidence, renewedAt: at, expiresAt: iso(now + leaseMs) },
  };
  const request = {
    projectId: PROJECT, operation: 'renew', targetId: TASK, actor: clone(ACTOR),
    expectedRevision: before.task.revision, assignmentId: original.id,
    assignmentGeneration: original.generation, expectedRenewalNumber: original.renewalNumber,
    input: { progress, evidence, nextAction },
  };
  const requestCanonical = canonicalJson(request);
  return {
    expectedLedger: clone(view.ledger),
    validUntilMs: Date.parse(original.expiresAt),
    target: { id: TASK, task: value, expectedNativeRevision: before.nativeRevision },
    readGuards: [], resourceChanges: [], event: null,
    receipt: { requestId, digest: hash(requestCanonical), operation: 'renew', at, requestCanonical,
      result: { requestId, eventSeq: null, task: value } },
  };
}

function assertOneNativeStep(before, after) {
  const a = taskEntry(before), b = taskEntry(after);
  assert.equal(b.task.revision, a.task.revision);
  assert.equal(after.ledger.seq, before.ledger.seq);
  assert.equal(BigInt(b.nativeRevision), BigInt(a.nativeRevision) + 1n);
  assert.equal(BigInt(after.ledger.nativeRevision), BigInt(before.ledger.nativeRevision) + 1n);
}
function assertRetained(view, comments) {
  const value = taskEntry(view).task;
  assert.deepEqual(value.comments, comments);
  assert.deepEqual(value.runHistory, []);
  assert.equal(value.assignment.id, 'assignment-renewal-1');
  assert.equal(value.assignment.generation, 1);
  assert.equal(value.assignmentGeneration, 1);
  assert.equal(value.assignment.claimedAt, AT);
  assert.deepEqual(value.assignment.holder, ACTOR);
}
function counts(db) {
  return {
    events: db.prepare('SELECT COUNT(*) AS n FROM events').get().n,
    receipts: db.prepare('SELECT COUNT(*) AS n FROM receipts').get().n,
    comments: db.prepare('SELECT COUNT(*) AS n FROM task_comments').get().n,
  };
}
function refreshNativeFencesOnly(original, view) {
  const retry = clone(original);
  retry.expectedLedger = clone(view.ledger);
  retry.target.expectedNativeRevision = taskEntry(view).nativeRevision;
  // Physical CAS refresh must not manufacture a new request/domain intent.
  assert.equal(retry.receipt.requestId, original.receipt.requestId);
  assert.equal(retry.receipt.requestCanonical, original.receipt.requestCanonical);
  assert.equal(retry.receipt.digest, original.receipt.digest);
  assert.equal(retry.validUntilMs, original.validUntilMs);
  assert.deepEqual(retry.target.task, original.target.task);
  assert.deepEqual(retry.receipt.result, original.receipt.result);
  return retry;
}

test('500 actual client renewals retain 300 comments, consecutive numbers and only the latest assignment values', t => fixture(t, fx => {
  const db = fx.reader();
  assert.equal(db.prepare("SELECT value FROM meta WHERE key='schemaVersion'").get().value, '7');
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
  const initialCounts = counts(db), baselineEvents = fx.client.call('events', { limit: 1000 });
  assert.deepEqual(initialCounts, { events: 1, receipts: 1, comments: 300 });
  let before = fx.baseline, firstInput, firstResult;
  for (let number = 1; number <= 500; number++) {
    fx.advance(1000);
    const progress = 'Progress for renewal ' + number;
    const evidence = 'artifact:renewal-evidence-' + number;
    const nextAction = 'Next action after renewal ' + number;
    const input = renewalPlan(before, {
      requestId: 'renewal-' + number, now: fx.now(), leaseMs: fx.leaseMs, progress, evidence, nextAction,
    });
    const originalCanonical = input.receipt.requestCanonical, originalDigest = input.receipt.digest;
    const committed = fx.client.call('commit', input);
    assert.equal(committed.replayed, false, 'renewal ' + number);
    assert.equal(committed.result.eventSeq, null);
    assert.equal(committed.result.revision, taskEntry(fx.baseline).task.revision);
    assert.equal(committed.result.result.renewalNumber, number);
    assert.equal(committed.result.result.expiresAt, iso(fx.now() + fx.leaseMs));
    assert.equal(input.receipt.requestCanonical, originalCanonical);
    assert.equal(input.receipt.digest, originalDigest);
    const observed = JSON.parse(originalCanonical);
    assert.equal(observed.expectedRenewalNumber, number - 1);
    assert.equal(observed.assignmentId, 'assignment-renewal-1');
    assert.equal(observed.assignmentGeneration, 1);
    assert.equal(observed.expectedRevision, taskEntry(fx.baseline).task.revision);
    const after = readView(fx.client), current = taskEntry(after).task;
    assertOneNativeStep(before, after);
    assert.equal(current.assignment.renewalNumber, number);
    assert.equal(current.assignment.progress, progress);
    assert.equal(current.assignment.evidence, evidence);
    assert.equal(current.assignment.renewedAt, iso(fx.now()));
    assert.equal(current.assignment.expiresAt, iso(fx.now() + fx.leaseMs));
    assert.equal(current.nextAction, nextAction);
    assert.equal(current.comments.length, 300);
    if (number === 1) { firstInput = clone(input); firstResult = clone(committed.result); }
    before = after;
  }
  assertRetained(before, fx.comments);
  assert.deepEqual(counts(db), { events: initialCounts.events, receipts: 501, comments: 300 });
  assert.deepEqual(fx.client.call('events', { limit: 1000 }), baselineEvents);
  const finalView = readView(fx.client);
  const replay = fx.client.call('commit', firstInput);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.result, firstResult);
  assert.equal(replay.result.result.renewalNumber, 1);
  assert.notEqual(replay.result.result.expiresAt, taskEntry(finalView).task.assignment.expiresAt);
  assert.deepEqual(readView(fx.client), finalView);
  assert.deepEqual(counts(db), { events: 1, receipts: 501, comments: 300 });
}));

test('two independent clients plan the same original renewal number and only one fresh request commits', t => fixture(t, fx => {
  const other = fx.openClient(), db = fx.reader();
  const leftView = readView(fx.client), rightView = readView(other);
  assert.deepEqual(leftView, rightView);
  fx.advance(1000);
  const values = { now: fx.now(), leaseMs: fx.leaseMs, progress: 'Shared original progress',
    evidence: 'artifact:shared-original-evidence', nextAction: 'Shared next action' };
  // Both plans exist before either commit. This deterministic interleaving
  // checks the actual writer CAS; it makes no timing/concurrency benchmark claim.
  const left = renewalPlan(leftView, { ...values, requestId: 'contender-left' });
  const right = renewalPlan(rightView, { ...values, requestId: 'contender-right' });
  assert.notEqual(left.receipt.requestId, right.receipt.requestId);
  assert.equal(left.receipt.requestCanonical, right.receipt.requestCanonical);
  assert.equal(left.receipt.digest, right.receipt.digest);
  assert.equal(JSON.parse(right.receipt.requestCanonical).expectedRenewalNumber, 0);
  const won = fx.client.call('commit', left);
  assert.equal(won.replayed, false);
  assert.equal(won.result.result.renewalNumber, 1);
  assert.throws(() => other.call('commit', right),
    error => error.code === 'CAS_CONFLICT' || error.code === 'RENEWAL_CONFLICT');
  const afterWinner = readView(fx.client);
  assertOneNativeStep(leftView, afterWinner);
  assert.deepEqual(counts(db), { events: 1, receipts: 2, comments: 300 });
  assert.deepEqual(other.call('getRequest', { requestId: right.receipt.requestId, expectedDigest: right.receipt.digest }),
    { receipt: null, committed: null, journalChecked: true });
  const retried = refreshNativeFencesOnly(right, readView(other));
  assert.throws(() => other.call('commit', retried), error => error.code === 'RENEWAL_CONFLICT' &&
    error.details.expectedRenewalNumber === 0 && error.details.actualRenewalNumber === 1);
  assert.deepEqual(readView(fx.client), afterWinner);
  assertRetained(afterWinner, fx.comments);
  assert.deepEqual(counts(db), { events: 1, receipts: 2, comments: 300 });
}));

test('a two-hour UTC rollback permits a live renewal whose new expiry is earlier than the previous expiry', t => fixture(t, fx => {
  const before = fx.baseline, originalExpiry = taskEntry(before).task.assignment.expiresAt;
  fx.setClock(Date.parse(AT) - 2 * HOUR);
  assert.ok(Date.parse(originalExpiry) > fx.now());
  const input = renewalPlan(before, { requestId: 'renew-after-clock-rollback', now: fx.now(), leaseMs: fx.leaseMs,
    progress: 'Progress after clock rollback', evidence: 'artifact:clock-rollback', nextAction: 'Continue after rollback' });
  assert.equal(input.validUntilMs, Date.parse(originalExpiry));
  const committed = fx.client.call('commit', input);
  assert.equal(committed.replayed, false);
  const after = readView(fx.client), assignment = taskEntry(after).task.assignment;
  assertOneNativeStep(before, after);
  assert.equal(assignment.renewalNumber, 1);
  assert.equal(assignment.renewedAt, iso(Date.parse(AT) - 2 * HOUR));
  assert.equal(assignment.expiresAt, iso(fx.now() + fx.leaseMs));
  assert.ok(Date.parse(assignment.expiresAt) < Date.parse(originalExpiry));
  assert.ok(Date.parse(assignment.expiresAt) > fx.now());
  assert.equal(assignment.progress, 'Progress after clock rollback');
  assert.equal(assignment.evidence, 'artifact:clock-rollback');
  assert.equal(committed.result.result.expiresAt, assignment.expiresAt);
  assert.equal(committed.result.eventSeq, null);
  assertRetained(after, fx.comments);
  assert.deepEqual(counts(fx.reader()), { events: 1, receipts: 2, comments: 300 });
}));

test('after 24-hour receipt GC an original renewal stays unknown and its stale number fails while the lease is live', t =>
  fixture(t, fx => {
    const db = fx.reader();
    fx.advance(1000);
    const original = renewalPlan(fx.baseline, {
      requestId: 'original-uncertain-renewal', now: fx.now(), leaseMs: fx.leaseMs,
      progress: 'Original confirmed progress', evidence: 'artifact:original-confirmed', nextAction: 'Original next action',
    });
    const originalContext = JSON.parse(original.receipt.requestCanonical);
    const originalCanonical = original.receipt.requestCanonical, originalDigest = original.receipt.digest;
    assert.equal(fx.client.call('commit', original).result.result.renewalNumber, 1);
    assert.equal(fx.client.call('commit', original).replayed, true);
    const liveView = readView(fx.client), liveAssignment = taskEntry(liveView).task.assignment;
    // Capture lease evidence before advancing the clock: a successful client
    // read afterward may itself perform the scheduled cleanup we test explicitly.
    fx.setClock(Date.parse(original.receipt.at) + DAY);
    assert.ok(Date.parse(liveAssignment.expiresAt) > fx.now());
    assert.ok(original.validUntilMs > fx.now());
    const cleaned = fx.client.call('cleanupReceipts');
    assert.equal(cleaned.complete, true);
    assert.equal(counts(db).receipts, 0);
    const unknown = { receipt: null, committed: null, journalChecked: true };
    assert.deepEqual(fx.client.call('getRequest', {
      requestId: original.receipt.requestId, expectedDigest: originalDigest,
    }), unknown);
    const beforeRetry = readView(fx.client);
    // First preserve the entire old request and old native observation.
    assert.throws(() => fx.client.call('commit', original),
      error => error.code === 'CAS_CONFLICT' || error.code === 'RENEWAL_CONFLICT');
    // Even refreshing only physical CAS cannot refresh the original domain number.
    const retry = refreshNativeFencesOnly(original, beforeRetry);
    assert.equal(retry.receipt.requestCanonical, originalCanonical);
    assert.equal(retry.receipt.digest, originalDigest);
    assert.deepEqual(JSON.parse(retry.receipt.requestCanonical), originalContext);
    assert.equal(originalContext.expectedRenewalNumber, 0);
    assert.throws(() => fx.client.call('commit', retry), error => error.code === 'RENEWAL_CONFLICT' &&
      error.details.expectedRenewalNumber === 0 && error.details.actualRenewalNumber === 1);
    assert.deepEqual(readView(fx.client), beforeRetry);
    assert.deepEqual(fx.client.call('getRequest', {
      requestId: original.receipt.requestId, expectedDigest: originalDigest,
    }), unknown);
    assertRetained(beforeRetry, fx.comments);
    assert.equal(taskEntry(beforeRetry).task.assignment.renewalNumber, 1);
    assert.deepEqual(counts(db), { events: 1, receipts: 0, comments: 300 });
  }, { leaseMs: 3 * DAY }));
