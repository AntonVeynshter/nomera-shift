import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { exportLegacySqlite } from '../src/sqlite-legacy-export.mjs';
import { createSqliteClient } from '../src/sqlite-client.mjs';
import { createExecutionContext } from '../src/execution-context.mjs';
import { canonicalJson } from '../src/canonical-json.mjs';
import { encodeSqlString as legacyEncode, SQL_STRING_CODEC_VERSION as LEGACY_CODEC } from '../src/sqlite-strings.mjs';

// A native schema4 -> production exporter -> production schema7 client boundary.
// No production migration writer/fixture helper constructs the old authority.
const PROJECT = 'native-growth-❄';
const TASK = 'task-\u{10000}-e\u0301';
const RESOURCE = 'resource-1';
const ASSIGNMENT = 'assignment-original';
const AT = '2026-12-12T01:00:00.000Z';
const NOW = '2026-12-12T02:00:00.000Z';
const ACTOR = { sessionUuid: '11111111-1111-4111-8111-111111111111', name: 'Original holder', role: null };
const REVIEWER = { sessionUuid: '22222222-2222-4222-8222-222222222222', name: 'Original reviewer', role: null };
const REVIEW_REQUEST = 'request-review-❄';
const TASK_NATIVE = '00090071992547409931234';
const LEDGER_NATIVE = '00090071992547409939999';
const RESOURCE_NATIVE = '-90071992547409931234';
const copy = value => structuredClone(value);
const hash = value => createHash('sha256').update(value).digest('hex');
const canonical = value => canonicalJson(value, { maxBytes: Number.MAX_SAFE_INTEGER });
const budget = () => createExecutionContext({ deadlineMs: 30000 });

function legacyDocument(policy = 'known') {
  const data = {
    format: 'shift.sqlite-export.v2', projectId: PROJECT, tasks: [],
    resources: [{ resourceId: RESOURCE, nativeRevision: RESOURCE_NATIVE,
      record: { resourceId: RESOURCE, taskId: TASK, assignmentId: ASSIGNMENT, unknown: { exact: null } } }],
    ledger: { seq: 0, nativeRevision: LEDGER_NATIVE, retainedExtension: { exact: null } },
    rolePolicy: { projectId: PROJECT, header: null, roles: [] }, events: [], receipts: [],
  };
  const value = {
    id: TASK, projectId: PROJECT, title: 'Original %_ \u00e9 e\u0301 \u{10000}', source: null,
    revision: 1, state: 'open', priority: 2, role: null, resource: RESOURCE, dependencies: [],
    acceptance: { criterion: { type: 'manual', description: 'Inspect original evidence' },
      requiresAuthorAcceptance: false },
    assignment: null, assignmentGeneration: 0,
    comments: Array.from({ length: 305 }, (_, ordinal) => ({
      id: 'comment-' + String(ordinal).padStart(3, '0'), kind: 'note',
      text: 'Original ' + ordinal + ' ❄ \u00e9 e\u0301 \u{1f600}',
      createdAt: AT, originalExtension: { ordinal, exact: null },
    })),
    run: null,
    runHistory: [
      { runId: 'run-\u{10000}', archivedAt: AT, state: 'closed', originalExtension: { exact: null } },
      { runId: 'run-\ue000', archivedAt: AT, state: 'uninspected', originalExtension: ['\u00e9', 'e\u0301'] },
      { runId: 'run-last', archivedAt: AT, state: 'closed', result: null },
    ],
    blocker: null, nextAction: null, currentTechnicalReview: null, createdAt: AT, updatedAt: AT,
    originalExtension: { nullValue: null, '10': 'ten', '2': 'two', '\u{10000}': 'astral', '\ue000': 'bmp' },
  };
  function appendTask(operation, requestId, { by = ACTOR, input = {}, details = {} } = {}) {
    const prior = data.tasks[0]?.task;
    const snapshot = copy(value), seq = data.events.length + 1;
    const request = { projectId: PROJECT, operation, targetId: operation === 'create' ? null : TASK,
      actor: copy(by), expectedRevision: prior?.revision ?? null, assignmentId: prior?.assignment?.id ?? null, input };
    const requestCanonical = canonical(request);
    const event = { seq, id: 'event-' + requestId, projectId: PROJECT, taskId: TASK, action: operation,
      at: AT, actor: copy(by), beforeRevision: prior?.revision ?? 0, afterRevision: snapshot.revision,
      details: { ...copy(details), requestId, stateBefore: prior?.state ?? null, stateAfter: snapshot.state,
        assignmentBefore: prior?.assignment?.id ?? null, assignmentAfter: snapshot.assignment?.id ?? null },
      originalExtension: { exact: null } };
    data.events.push(event);
    data.receipts.push({ requestId, digest: hash(requestCanonical), operation, at: AT, request,
      requestCanonical, result: { requestId, eventSeq: seq, task: copy(snapshot) } });
    data.tasks = [{ nativeRevision: TASK_NATIVE, task: snapshot }];
    data.ledger.seq = seq;
  }
  appendTask('create', 'request-create', { input: { title: value.title, labels: { '2': 'two', '10': 'ten' } } });
  value.revision = 2; value.state = 'in_progress'; value.assignmentGeneration = 1;
  value.assignment = { id: ASSIGNMENT, generation: 1, holder: copy(ACTOR),
    claimedAt: AT, expiresAt: '2026-12-13T12:00:00.000Z', originalExtension: { exact: null } };
  appendTask('claim', 'request-claim', { details: { continued: false, preparation: false } });
  value.revision = 3;
  const artifact = { ref: 'artifacts/original-review.txt', realPath: path.resolve('original-review.txt'),
    sha256: 'a'.repeat(64), bytes: 17 };
  const review = {
    schemaVersion: 1, ref: 'review:' + REVIEW_REQUEST, projectId: PROJECT, taskId: TASK,
    requestId: REVIEW_REQUEST, reviewer: copy(REVIEWER), decision: 'accepted',
    rationale: 'Original evidence was checked.', reviewedAt: AT, reviewedRevision: 2, committedRevision: 3,
    criterionSha256: hash(canonical(value.acceptance.criterion)), assignmentId: ASSIGNMENT,
    assignmentGeneration: 1, holderSessionUuid: ACTOR.sessionUuid,
    runId: null, runSha256: hash('null'), artifact,
  };
  value.currentTechnicalReview = review;
  appendTask('technical_review', REVIEW_REQUEST, { by: REVIEWER,
    input: { decision: review.decision, rationale: review.rationale, artifactRef: artifact.ref },
    details: { technicalReview: copy(review) } });

  function appendPolicy(input, roles) {
    const previous = data.rolePolicy.header, seq = data.events.length + 1;
    const revision = (previous?.revision ?? 0) + 1, requestId = 'request-policy-' + revision;
    const header = { revision, roleCount: roles.length, coordinatorSessionUuids: [],
      preparationClaimRoleIds: [] };
    const request = { projectId: PROJECT, operation: 'role_policy_update', actor: copy(ACTOR),
      expectedPolicyRevision: previous?.revision ?? null, input: copy(input) };
    const requestCanonical = canonical(request), changed = copy(input.upsert ?? []), removed = copy(input.remove ?? []);
    const event = { seq, id: 'event-' + requestId, projectId: PROJECT, subjectKind: 'role_policy',
      taskId: null, action: request.operation, at: AT, actor: copy(ACTOR),
      beforeRevision: previous?.revision ?? null, afterRevision: revision,
      details: { requestId, changedRoleIds: changed.map(role => role.id), removedRoleIds: copy(removed) } };
    data.events.push(event);
    data.receipts.push({ requestId, digest: hash(requestCanonical), operation: request.operation, at: AT,
      request, requestCanonical, result: { requestId, projectId: PROJECT, header: copy(header),
        changed, removed, eventSeq: seq } });
    data.rolePolicy = { projectId: PROJECT, header, roles: copy(roles) };
    data.ledger.seq = seq;
  }
  if (policy !== 'unknown') {
    const roles = [{ id: 'developer', title: 'Developer ❄', criticality: 'normal',
      scope: 'project', resource: null, capacity: 1 }];
    appendPolicy({ upsert: roles }, roles);
    if (policy === 'empty') appendPolicy({ remove: ['developer'] }, []);
  }
  return data;
}

const LEGACY_DDL = [
  'CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)',
  'CREATE TABLE tasks (id TEXT PRIMARY KEY, native_revision TEXT NOT NULL, json TEXT NOT NULL, comments_count INTEGER, run_history_count INTEGER)',
  'CREATE TABLE resources (id TEXT PRIMARY KEY, native_revision TEXT NOT NULL, json TEXT NOT NULL)',
  "CREATE TABLE events (seq INTEGER PRIMARY KEY, task_id TEXT, request_id TEXT NOT NULL UNIQUE, subject_kind TEXT NOT NULL DEFAULT 'task', json TEXT NOT NULL)",
  'CREATE TABLE receipts (request_id TEXT PRIMARY KEY, digest TEXT NOT NULL, operation TEXT NOT NULL, at TEXT NOT NULL, request_canonical TEXT NOT NULL, result_json TEXT NOT NULL)',
  'CREATE TABLE task_comments (task_id TEXT NOT NULL REFERENCES tasks(id), ordinal INTEGER NOT NULL, comment_id TEXT, created_at TEXT, created_ms INTEGER, json TEXT NOT NULL, json_bytes INTEGER NOT NULL, json_hash TEXT NOT NULL, PRIMARY KEY(task_id,ordinal))',
  'CREATE TABLE task_run_history (task_id TEXT NOT NULL REFERENCES tasks(id), ordinal INTEGER NOT NULL, run_id TEXT, archived_at TEXT, archived_ms INTEGER, json TEXT NOT NULL, json_bytes INTEGER NOT NULL, json_hash TEXT NOT NULL, PRIMARY KEY(task_id,ordinal))',
  'CREATE TABLE role_policy_roles (role_id TEXT PRIMARY KEY NOT NULL, json TEXT NOT NULL)',
].join(';');

function writeLegacy(db, data) {
  db.exec('BEGIN');
  try {
    db.exec(LEGACY_DDL);
    const putMeta = db.prepare('INSERT INTO meta VALUES (?,?)');
    for (const [key, value] of [
      ['schemaVersion', '4'], ['stringCodecVersion', LEGACY_CODEC], ['projectId', legacyEncode(PROJECT)],
      ['ledger', JSON.stringify(data.ledger)], ['taskProjectionVersion', '1'],
    ]) putMeta.run(key, value);
    for (const entry of data.tasks) {
      const core = copy(entry.task), counts = ['comments', 'runHistory'].map(field => {
        if (!Array.isArray(core[field])) return null;
        const count = core[field].length; core[field] = null; return count;
      });
      db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?)')
        .run(legacyEncode(entry.task.id), entry.nativeRevision, JSON.stringify(core), ...counts);
      for (const [field, table, idKey, timeKey] of [
        ['comments', 'task_comments', 'id', 'createdAt'],
        ['runHistory', 'task_run_history', 'runId', 'archivedAt'],
      ]) {
        if (!Array.isArray(entry.task[field])) continue;
        const put = db.prepare('INSERT INTO ' + table + ' VALUES (?,?,?,?,?,?,?,?)');
        entry.task[field].forEach((item, ordinal) => {
          const json = JSON.stringify(item, null, ordinal === 0 ? 2 : undefined), at = item[timeKey];
          put.run(legacyEncode(entry.task.id), ordinal, legacyEncode(item[idKey]), at, Date.parse(at),
            json, Buffer.byteLength(json, 'utf8'), hash(json));
        });
      }
    }
    for (const entry of data.resources) db.prepare('INSERT INTO resources VALUES (?,?,?)')
      .run(legacyEncode(entry.resourceId), entry.nativeRevision, JSON.stringify(entry.record));
    for (const event of data.events) db.prepare('INSERT INTO events VALUES (?,?,?,?,?)')
      .run(event.seq, legacyEncode(event.taskId), legacyEncode(event.details.requestId),
        event.subjectKind ?? 'task', JSON.stringify(event));
    for (const receipt of data.receipts) db.prepare('INSERT INTO receipts VALUES (?,?,?,?,?,?)')
      .run(legacyEncode(receipt.requestId), receipt.digest, receipt.operation, receipt.at,
        receipt.requestCanonical, JSON.stringify(receipt.result));
    if (data.rolePolicy.header !== null) putMeta.run('rolePolicyHeader', JSON.stringify(data.rolePolicy.header));
    for (const role of data.rolePolicy.roles) db.prepare('INSERT INTO role_policy_roles VALUES (?,?)')
      .run(legacyEncode(role.id), JSON.stringify(role));
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function filePins(dbPath) {
  return ['', '-wal'].map(suffix => {
    const bytes = fs.readFileSync(dbPath + suffix);
    return { component: suffix || 'database', bytes: bytes.length, sha256: hash(bytes) };
  });
}
function fixture(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'shift-native-growth-'));
  const sourcePath = path.join(directory, 'original.sqlite'), ownedNames = new Set(['original.sqlite']);
  const clients = [], readers = [];
  let source;
  t.after(() => {
    for (const reader of readers) if (reader.isOpen) reader.close();
    for (const client of clients) client.close();
    if (source?.isOpen) source.close();
    // The exclusive fixture directory contains only our named SQLite files.
    for (const name of fs.readdirSync(directory)) {
      const base = name.replace(/-(?:wal|shm)$/, '');
      assert.ok(ownedNames.has(base), 'No foreign file is removed: ' + name);
      const filename = path.join(directory, name);
      assert.equal(fs.lstatSync(filename).isFile(), true, 'Do not follow links or recurse.');
      fs.unlinkSync(filename);
    }
    fs.rmdirSync(directory);
  });
  const data = legacyDocument(options.policy ?? 'known');
  options.change?.(data);
  source = new DatabaseSync(sourcePath);
  assert.equal(source.prepare('PRAGMA journal_mode=WAL').get().journal_mode, 'wal');
  writeLegacy(source, data);
  const before = filePins(sourcePath);
  assert.ok(before[1].bytes > 32, 'The legacy read exercises committed WAL frames.');
  function target(name, nowUtc = NOW) {
    assert.match(name, /^[a-z0-9-]+[.]sqlite$/);
    assert.equal(ownedNames.has(name), false);
    ownedNames.add(name);
    const filename = path.join(directory, name);
    assert.equal(fs.existsSync(filename), false, 'Start with an absent destination.');
    const client = createSqliteClient({ dbPath: filename, projectId: PROJECT, now: () => Date.parse(nowUtc) });
    clients.push(client);
    assert.equal(fs.existsSync(filename), false, 'Constructing the production client must be lazy.');
    return { client, filename };
  }
  return {
    data, source, sourcePath, target,
    read(operationContext) { return exportLegacySqlite({ dbPath: sourcePath, projectId: PROJECT, operationContext }); },
    inspect(filename) {
      const db = new DatabaseSync(filename, { readOnly: true }); readers.push(db); return db;
    },
    assertSourceUnchanged() {
      const after = filePins(sourcePath);
      assert.deepEqual(after, before, 'Migration must leave original main DB and WAL byte-identical.');
      t.diagnostic(JSON.stringify({ legacyFilesUnchanged: true, before, after }));
    },
  };
}

function noDestination(filename) {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    assert.equal(fs.existsSync(filename + suffix), false, 'Refusal must precede destination creation: ' + suffix);
  }
}
function byRequest(receipts) {
  return [...receipts].sort((a, b) => a.requestId < b.requestId ? -1 : a.requestId > b.requestId ? 1 : 0);
}
function expectedFingerprints(original) {
  const receipts = new Map(original.receipts.map(receipt => [receipt.requestId, receipt]));
  return original.events.map(event => {
    const receipt = receipts.get(event.details.requestId);
    return { requestId: receipt.requestId, digest: receipt.digest, operation: receipt.operation,
      actorId: receipt.request.actor.sessionUuid, at: receipt.at, eventSeq: event.seq };
  });
}
function assertNativeSchema(f, target) {
  const db = f.inspect(target.filename);
  const meta = Object.fromEntries(db.prepare('SELECT key,value FROM meta').all().map(row => [row.key, row.value]));
  assert.equal(meta.schemaVersion, '7');
  assert.equal(meta.stringCodecVersion, 'utf8.v1');
  assert.equal(meta.taskProjectionVersion, '3');
  assert.equal(meta.projectId, PROJECT);
  assert.equal(db.prepare('SELECT id FROM tasks').get().id, TASK);
  assert.notEqual(db.prepare('SELECT id FROM tasks').get().id, legacyEncode(TASK));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_comments').get().n, 305);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM task_run_history').get().n, 3);
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name='technical_review_bindings'").get(), undefined);
}
function assertRetained(original, exported) {
  assert.equal(exported.format, 'shift.sqlite-export.v5');
  assert.equal(exported.projectId, PROJECT);
  assert.deepEqual(exported.resources, original.resources);
  assert.deepEqual(exported.ledger, original.ledger);
  assert.deepEqual(exported.rolePolicy, original.rolePolicy);
  assert.equal(exported.tasks[0].nativeRevision, TASK_NATIVE);
  const originalReview = original.tasks[0].task.currentTechnicalReview;
  const currentReview = exported.tasks[0].task.currentTechnicalReview;
  for (const [field, value] of Object.entries(originalReview)) assert.deepEqual(currentReview[field], value);
  const reviewReceipt = original.receipts.find(receipt => receipt.requestId === REVIEW_REQUEST);
  assert.equal(currentReview.bindingVersion, 1);
  assert.equal(currentReview.requestDigest, reviewReceipt.digest);
  assert.deepEqual(currentReview.requestAssignmentGeneration, { present: false });
  const expectedTask = copy(original.tasks[0].task);
  expectedTask.assignment.renewalNumber = 0;
  expectedTask.currentTechnicalReview = copy(currentReview);
  assert.deepEqual(exported.tasks, [{ nativeRevision: TASK_NATIVE, task: expectedTask }]);
  assert.equal(Object.hasOwn(original.tasks[0].task.assignment, 'renewalNumber'), false);
  const expectedEvents = copy(original.events);
  expectedEvents.find(event => event.details.requestId === REVIEW_REQUEST).details.technicalReview = copy(currentReview);
  assert.deepEqual(exported.events, expectedEvents, 'Only the original review record gains verified bindings.');
  assert.deepEqual(exported.requestEvents, expectedFingerprints(original));
  assert.equal(exported.receipts.length, original.receipts.length);
  for (const receipt of exported.receipts) {
    const old = original.receipts.find(value => value.requestId === receipt.requestId);
    assert.equal(receipt.digest, old.digest);
    assert.equal(receipt.eventSeq, old.result.eventSeq);
    assert.equal(receipt.revision, old.operation === 'role_policy_update' ? old.result.header.revision : old.result.task.revision);
    assert.ok(Buffer.byteLength(JSON.stringify(receipt), 'utf8') <= 2048);
    for (const field of ['task', 'request', 'requestCanonical']) assert.equal(Object.hasOwn(receipt, field), false);
    assert.equal(JSON.stringify(receipt).includes('Original 304'), false);
  }
  const claim = exported.receipts.find(receipt => receipt.requestId === 'request-claim');
  assert.equal(Object.hasOwn(claim.result, 'renewalNumber'), false, 'Do not rewrite original receipt facts.');
}

for (const policy of ['known', 'unknown', 'empty']) {
  test('native schema4 -> schema7 preserves full records and ' + policy + ' policy', t => {
    const f = fixture(t, { policy }), operationContext = budget();
    const original = f.read(operationContext), frozenOriginal = copy(original);
    assert.deepEqual(original, { ...f.data, receipts: byRequest(f.data.receipts) });
    for (const receipt of original.receipts) assert.equal(hash(receipt.requestCanonical), receipt.digest);
    const target = f.target('destination.sqlite');
    assert.deepEqual(target.client.call('import', { data: original }, { operationContext }),
      { projectId: PROJECT, imported: true });
    assert.deepEqual(original, frozenOriginal, 'Preparation must not mutate the original portable evidence.');
    assertNativeSchema(f, target);
    const out = target.client.call('export');
    assertRetained(original, out);
    assert.deepEqual(target.client.call('getTask', { taskId: TASK }).task, out.tasks[0].task);
    assert.deepEqual(target.client.call('getRolePolicy'), original.rolePolicy);
    assert.deepEqual(target.client.call('events', { limit: 100 }).events, out.events);
    const secondPage = target.client.call('taskHistory', { taskId: TASK, kind: 'comments', page: { limit: 100 } });
    const allComments = [...secondPage.items];
    let offset = secondPage.nextOffset;
    while (offset !== null) {
      const page = target.client.call('taskHistory', { taskId: TASK, kind: 'comments',
        page: { offset, limit: 100, snapshotId: secondPage.snapshotId } });
      assert.equal(page.offset, offset);
      assert.ok(page.nextOffset === null || page.nextOffset > offset, 'History pagination must advance.');
      allComments.push(...page.items); offset = page.nextOffset;
      assert.ok(allComments.length <= 305);
    }
    assert.deepEqual(allComments, original.tasks[0].task.comments);
    assert.deepEqual(target.client.call('taskHistory', { taskId: TASK, kind: 'runHistory',
      page: { limit: 100 } }).items, original.tasks[0].task.runHistory);
    for (const old of original.receipts) {
      const evidence = target.client.call('getRequest', { requestId: old.requestId, expectedDigest: old.digest });
      assert.equal(evidence.receipt.digest, old.digest);
      assert.equal(evidence.receipt.result.eventSeq, old.result.eventSeq);
      assert.equal(evidence.committed, null);
      assert.equal(evidence.journalChecked, false);
      const durable = target.client.call('getRequestEvent', { requestId: old.requestId });
      assert.equal(durable.fingerprint.digest, old.digest);
      assert.equal(durable.fingerprint.eventSeq, old.result.eventSeq);
      assert.deepEqual(durable.event, out.events.find(event => event.details.requestId === old.requestId));
    }
    assert.equal(target.client.call('import', { data: original }).imported, false);
    assert.deepEqual(target.client.call('export'), out, 'Replaying the same import must not reset or change state.');
    const second = f.target('portable-copy.sqlite');
    assert.equal(second.client.call('import', { data: out }).imported, true);
    assert.deepEqual(second.client.call('export'), out);
    f.assertSourceUnchanged();
  });
}

test('native migration initializes renewal once; a real renew and v5 import retain one, while missing v5 refuses', t => {
  const f = fixture(t), operationContext = budget(), original = f.read(operationContext);
  const target = f.target('renewed.sqlite');
  target.client.call('import', { data: original }, { operationContext });
  const migrated = target.client.call('export');
  const before = target.client.call('snapshot'), task = copy(before.tasks[0].task);
  assert.equal(task.assignment.renewalNumber, 0);
  task.assignment.renewalNumber = 1;
  task.assignment.renewedAt = NOW;
  task.assignment.expiresAt = '2026-12-14T12:00:00.000Z';
  const request = { projectId: PROJECT, operation: 'renew', targetId: TASK, actor: copy(ACTOR),
    expectedRevision: task.revision, assignmentId: ASSIGNMENT, assignmentGeneration: 1,
    expectedRenewalNumber: 0, input: {} };
  const requestCanonical = canonical(request), requestId = 'renew-after-migration';
  const input = {
    expectedLedger: before.ledger,
    target: { id: TASK, task, expectedNativeRevision: before.tasks[0].nativeRevision },
    readGuards: [], resourceChanges: [], event: null,
    receipt: { requestId, digest: hash(requestCanonical), operation: 'renew', at: NOW,
      requestCanonical, result: { requestId, eventSeq: null, task: copy(task) } },
  };
  const committed = target.client.call('commit', input);
  assert.equal(committed.replayed, false);
  assert.equal(committed.result.eventSeq, null);
  assert.equal(committed.result.result.renewalNumber, 1);
  const after = target.client.call('export');
  assert.equal(after.tasks[0].task.assignment.renewalNumber, 1);
  assert.equal(after.tasks[0].task.revision, original.tasks[0].task.revision);
  assert.equal(after.tasks[0].nativeRevision, (BigInt(TASK_NATIVE) + 1n).toString());
  assert.equal(after.ledger.nativeRevision, (BigInt(LEDGER_NATIVE) + 1n).toString());
  assert.equal(after.ledger.seq, before.ledger.seq);
  assert.deepEqual(after.events, migrated.events, 'Eventless renewal must retain the original journal exactly.');
  assert.deepEqual(after.requestEvents, expectedFingerprints(original));
  assert.deepEqual(after.resources, original.resources);
  assert.equal(after.receipts.find(receipt => receipt.requestId === requestId).eventSeq, null);
  assert.equal(target.client.call('commit', input).replayed, true);
  assert.equal(target.client.call('import', { data: original }).imported, false);
  assert.deepEqual(target.client.call('export'), after, 'Legacy import replay must not reset a renewed assignment.');
  const second = f.target('renewed-copy.sqlite');
  assert.equal(second.client.call('import', { data: after }).imported, true);
  assert.deepEqual(second.client.call('export'), after);
  const invalid = copy(after); delete invalid.tasks[0].task.assignment.renewalNumber;
  const refused = f.target('missing-v3-counter.sqlite');
  assert.throws(() => refused.client.call('import', { data: invalid }), error =>
    error.code === 'LEGACY_EXPORT_INVALID' && error.details.field.endsWith('assignment.renewalNumber'));
  noDestination(refused.filename);
  f.assertSourceUnchanged();
});

test('a retained native lone surrogate is refused before a UTF8 destination exists', t => {
  const f = fixture(t, { change(data) { data.tasks[0].task.originalExtension.invalid = '\ud800'; } });
  const operationContext = budget(), original = f.read(operationContext);
  assert.equal(original.tasks[0].task.originalExtension.invalid, '\ud800');
  const refused = f.target('surrogate-refused.sqlite');
  assert.throws(() => refused.client.call('import', { data: original }, { operationContext }), error =>
    error.code === 'LEGACY_EXPORT_INVALID' && error.details.field.includes('originalExtension') &&
      error.details.field.includes('invalid'));
  noDestination(refused.filename);
  f.assertSourceUnchanged();
});

test('lost original native review receipt cannot be replaced from current state before destination creation', t => {
  const f = fixture(t, { change(data) {
    data.receipts = data.receipts.filter(receipt => receipt.requestId !== REVIEW_REQUEST);
  } });
  const operationContext = budget(), original = f.read(operationContext);
  assert.equal(original.events.some(event => event.details.requestId === REVIEW_REQUEST), true);
  assert.equal(original.tasks[0].task.currentTechnicalReview.requestId, REVIEW_REQUEST);
  assert.equal(original.receipts.some(receipt => receipt.requestId === REVIEW_REQUEST), false);
  // Even after all old receipts would expire, durable review evidence is mandatory.
  const refused = f.target('review-refused.sqlite', '2026-12-14T02:00:00.000Z');
  assert.throws(() => refused.client.call('import', { data: original }, { operationContext }), error =>
    error.code === 'MIGRATION_EVIDENCE_MISSING' && error.details.requestId === REVIEW_REQUEST && error.details.seq === 3);
  noDestination(refused.filename);
  f.assertSourceUnchanged();
});
