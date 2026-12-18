import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { prepareGrowthImport as prepare, shortReceiptFromLegacy as compact } from '../src/sqlite-growth-import.mjs';
import { canonicalJson } from '../src/canonical-json.mjs';
import { buildShortReceipt } from '../src/sqlite-short-receipt.mjs';

const P = 'migration-project', A = '11111111-1111-4111-8111-111111111111';
const R = '22222222-2222-4222-8222-222222222222';
const T = '2026-12-11T03:00:00.000Z', NOW = '2026-12-12T02:00:00.000Z';
const copy = value => structuredClone(value);
const canonical = value => canonicalJson(value, { maxBytes: Number.MAX_SAFE_INTEGER });
const hash = value => createHash('sha256').update(value, 'utf8').digest('hex');
const actor = { sessionUuid: A, name: 'Holder' };
const code = name => error => error.code === name;
function empty(version = 2) {
  return { format: 'shift.sqlite-export.v' + version, projectId: P, tasks: [], resources: [],
    ledger: { seq: 0, nativeRevision: '90071992547409931234', retainedExtension: { exact: null } },
    ...(version === 1 ? {} : { rolePolicy: { projectId: P, header: null, roles: [] } }),
    events: [], receipts: [] };
}
function task() {
  return { id: 'task-1', projectId: P, revision: 1, assignmentGeneration: 0, assignment: null,
    state: 'open', title: 'Original', createdAt: T, updatedAt: T, resource: null,
    dependencies: [], comments: [], run: null, runHistory: null,
    acceptance: { criterion: { type: 'manual', description: 'Inspect original evidence' },
      requiresAuthorAcceptance: false },
    unknownHistory: { known: false, count: 17, extension: ['u4:0041', '\u00e9', 'e\u0301'] } };
}
function append(data, value, { operation = 'create', at = T, by = actor, input = {},
  details = {}, action = operation, requestId, canonicalOnly = false } = {}) {
  const prior = data.tasks.find(entry => entry.task.id === value.id)?.task;
  const seq = data.events.length + 1;
  requestId ??= 'request-' + seq;
  const snapshot = copy(value); snapshot.updatedAt = at;
  const request = { projectId: P, operation, targetId: operation === 'create' ? null : snapshot.id,
    actor: copy(by), expectedRevision: prior?.revision ?? null, assignmentId: prior?.assignment?.id ?? null, input };
  const event = { seq, id: 'event-' + seq, projectId: P, taskId: snapshot.id, action, at, actor: copy(by),
    beforeRevision: prior?.revision ?? 0, afterRevision: snapshot.revision,
    details: { ...details, requestId, stateBefore: prior?.state ?? null, stateAfter: snapshot.state,
      assignmentBefore: prior?.assignment?.id ?? null, assignmentAfter: snapshot.assignment?.id ?? null } };
  const receipt = { requestId, digest: hash(canonical(request)), operation, at,
    ...(canonicalOnly ? { requestCanonical: canonical(request) } : { request }),
    result: { requestId, eventSeq: seq, task: copy(snapshot) } };
  data.tasks = data.tasks.filter(entry => entry.task.id !== value.id);
  data.tasks.push({ nativeRevision: String(seq) + '00000000000000000001', task: snapshot });
  data.events.push(event); data.receipts.push(receipt); data.ledger.seq = seq;
  return { receipt, event };
}
function base(version = 2) {
  const data = empty(version), t = task();
  append(data, t);
  return data;
}
function modern(prepared) {
  return { format: 'shift.sqlite-export.v3', projectId: P, tasks: copy(prepared.tasks),
    resources: copy(prepared.resources), ledger: copy(prepared.ledger), rolePolicy: copy(prepared.rolePolicy),
    events: prepared.events.map(value => copy(value.event)),
    requestEvents: prepared.events.map(({ event, requestId, digest, operation, actorId }) =>
      ({ requestId, digest, operation, actorId, at: event.at, eventSeq: event.seq })),
    receipts: copy(prepared.receipts) };
}
function run(data, nowUtc = NOW, extra = {}) { return prepare(data, { projectId: P, nowUtc, ...extra }); }
function reviewFixture() {
  const data = base(), t = copy(data.tasks[0].task);
  t.revision = 2; t.state = 'in_progress'; t.assignmentGeneration = 1;
  t.assignment = { id: 'assignment-1', generation: 1, holder: copy(actor),
    expiresAt: '2026-12-12T04:00:00.000Z' };
  append(data, t, { operation: 'claim' });
  t.revision = 3;
  const reviewer = { sessionUuid: R, name: 'Reviewer' };
  const artifact = { ref: 'artifacts/review.txt', realPath: resolve('review.txt'), sha256: 'a'.repeat(64), bytes: 10 };
  const record = { schemaVersion: 1, ref: 'review:review-1', projectId: P, taskId: t.id, requestId: 'review-1',
    reviewer, decision: 'accepted', rationale: 'Checked original evidence.', reviewedAt: T,
    reviewedRevision: 2, committedRevision: 3, criterionSha256: hash(canonical(t.acceptance.criterion)),
    assignmentId: 'assignment-1', assignmentGeneration: 1, holderSessionUuid: A, runId: null,
    runSha256: hash('null'), artifact };
  t.currentTechnicalReview = record;
  const original = append(data, t, { operation: 'technical_review', requestId: 'review-1', by: reviewer,
    input: { decision: record.decision, rationale: record.rationale, artifactRef: artifact.ref },
    details: { technicalReview: copy(record) } });
  return { data, ...original, record };
}

test('v1 and v2 preserve complete snapshots, unknown history, exact counters and original fingerprints', () => {
  for (const version of [1, 2]) {
    const data = base(version);
    data.resources.push({ resourceId: 'resource-1', nativeRevision: '-10000000000000000000',
      record: { resourceId: 'resource-1', taskId: 'task-1', unknown: { exact: null } } });
    const before = copy(data), out = run(data);
    assert.deepEqual(data, before);
    assert.deepEqual(out.tasks, data.tasks); assert.deepEqual(out.resources, data.resources);
    assert.deepEqual(out.ledger, data.ledger);
    assert.equal(out.events[0].digest, data.receipts[0].digest);
    assert.equal(out.events[0].actorId, A);
    assert.deepEqual(out.events[0].event, data.events[0]);
    assert.deepEqual(out.rolePolicy, { projectId: P, header: null, roles: [] });
    assert.equal(out.receipts[0].result.state, 'open');
    assert.equal(out.receipts[0].target.id, 'task-1'); // create request target is null
    const encoded = JSON.stringify(out.receipts);
    for (const forbidden of ['"request":', '"requestCanonical":', '"task":', '"unknownHistory":']) {
      assert.equal(encoded.includes(forbidden), false);
    }
    assert.notEqual(out.tasks, data.tasks);
  }
});

test('exact 24-hour boundary and UTC jumps affect only short lifetime, never permanent events or task state', () => {
  const data = base(), expiry = '2026-12-12T03:00:00.000Z';
  assert.equal(run(data, '2026-12-12T02:59:59.999Z').receipts.length, 1);
  assert.equal(run(data, expiry).receipts.length, 0);
  assert.equal(run(data, '2026-12-12T05:00:00.000Z').receipts.length, 0);
  assert.equal(run(data, '2026-12-12T01:00:00.000Z').receipts.length, 1);
  assert.equal(run(data, '2026-12-10T01:00:00.000Z').receipts.length, 1);
  const terminal = copy(data); terminal.tasks[0].task.state = 'completed';
  assert.equal(run(terminal).receipts.length, 1);
  assert.equal(run(data, expiry).events.length, 1);
});

test('expired original receipts do not need to fit the live short size bound', () => {
  const data = base(), receipt = data.receipts[0];
  // Legacy request/result evidence remains valid; only an unused old minimal result is huge.
  receipt.result.status = '\u0000'.repeat(1000);
  assert.equal(run(data, '2026-12-12T04:00:00.000Z').receipts.length, 0);
  assert.throws(() => run(data), code('INVALID_INPUT'));
});

test('request-only fallback uses original lexical numeric-key identity, with no new digest domain', () => {
  const data = base(), receipt = data.receipts[0];
  receipt.request.input = { '2': 'two', '10': 'ten' };
  const bytes = '{"actor":{"name":"Holder","sessionUuid":"11111111-1111-4111-8111-111111111111"},' +
    '"assignmentId":null,"expectedRevision":null,"input":{"10":"ten","2":"two"},' +
    '"operation":"create","projectId":"migration-project","targetId":null}';
  receipt.digest = hash(bytes);
  assert.notEqual(hash(JSON.stringify(receipt.request)), receipt.digest);
  assert.equal(run(data).events[0].digest, hash(bytes));
  receipt.requestCanonical = bytes; delete receipt.request;
  assert.equal(run(data).events[0].digest, hash(bytes));
});

test('canonical bytes are hashed as provided and neither whitespace nor Unicode identity is normalized', () => {
  const data = base(), receipt = data.receipts[0];
  receipt.request.input = { title: 'e\u0301', text: '\u00e9' };
  receipt.requestCanonical = ' \n' + canonical(receipt.request) + ' \n';
  receipt.digest = hash(receipt.requestCanonical);
  const before = copy(data);
  assert.equal(run(data).events[0].digest, receipt.digest);
  assert.deepEqual(data, before);
  receipt.request.input.title = '\u00e9';
  assert.throws(() => run(data), code('LEGACY_EXPORT_INVALID'));
});

test('unprovable permanent event refuses with request/seq, including expired old receipts', () => {
  const data = base(); data.receipts = [];
  assert.throws(() => run(data, '2026-12-20T00:00:00.000Z'),
    e => e.code === 'MIGRATION_EVIDENCE_MISSING' && e.details.requestId === 'request-1' && e.details.seq === 1);
  const broken = base(); delete broken.events[0].details.requestId;
  assert.throws(() => run(broken), code('MIGRATION_EVIDENCE_MISSING'));
});

test('original digest mismatch, actor mismatch and canonical disagreement cannot be repaired', () => {
  for (const mutate of [
    data => { data.receipts[0].digest = 'a'.repeat(64); },
    data => { data.events[0].actor.sessionUuid = R; },
  ]) {
    const data = base(); mutate(data);
    assert.throws(() => run(data), code('MIGRATION_EVIDENCE_MISSING'));
  }
  const data = base();
  data.receipts[0].requestCanonical = canonical({ ...data.receipts[0].request, operation: 'edit' });
  assert.throws(() => run(data), code('LEGACY_EXPORT_INVALID'));
});

test('sequence gaps, duplicate identities, foreign project and final revision drift refuse', () => {
  for (const mutate of [
    data => { data.events[0].seq = 2; },
    data => { data.receipts.push(copy(data.receipts[0])); },
    data => { data.tasks.push(copy(data.tasks[0])); },
    data => { data.tasks[0].task.projectId = 'other-project'; },
    data => { data.tasks[0].task.revision = 2; },
    data => { data.ledger.seq = 2; },
    data => { data.resources.push({ resourceId: 'r', nativeRevision: '1', record: { resourceId: 'other' } }); },
  ]) {
    const data = base(); mutate(data);
    assert.throws(() => run(data), code('LEGACY_EXPORT_INVALID'));
  }
  const extra = base(), receipt = copy(extra.receipts[0]); receipt.requestId = 'extra';
  receipt.result.requestId = 'extra'; extra.receipts.push(receipt);
  assert.throws(() => run(extra), code('MIGRATION_EVIDENCE_MISSING'));
});

test('all stored Unicode keys and values refuse with their path before any native replacement', () => {
  const locations = [
    data => { data.tasks[0].task.unknownHistory.text = '\ud800'; },
    data => { data.tasks[0].task.unknownHistory['bad\udc00'] = true; },
    data => { data.events[0].details.future = ['\udfff']; },
    data => { data.resources.push({ resourceId: 'r', nativeRevision: '1', record: { resourceId: 'r', x: '\ud800' } }); },
    data => { data.receipts[0].requestCanonical = '{"x":"\\ud800"}'; },
  ];
  for (const mutate of locations) {
    const data = base(); mutate(data);
    assert.throws(() => run(data), e => e.code === 'LEGACY_EXPORT_INVALID' && typeof e.details.field === 'string');
  }
  const safe = base(); safe.tasks[0].task.unknownHistory['\ud800\udc00'] = 'u4:0041\0\ud83d\ude00';
  assert.equal(run(safe).tasks[0].task.unknownHistory['\ud800\udc00'], 'u4:0041\0\ud83d\ude00');
});

test('unavailable history states remain different and no hostile object framework is introduced', () => {
  const absent = base(); delete absent.tasks[0].task.runHistory;
  const nullHistory = base();
  const arrayHistory = base(); arrayHistory.tasks[0].task.runHistory = [];
  assert.equal(Object.hasOwn(run(absent).tasks[0].task, 'runHistory'), false);
  assert.equal(run(nullHistory).tasks[0].task.runHistory, null);
  assert.deepEqual(run(arrayHistory).tasks[0].task.runHistory, []);
});

test('budget cancellation propagates unchanged and injected errors retain concrete fields', () => {
  const stop = new Error('STOP_BUDGET'); let calls = 0;
  assert.throws(() => run(base(), NOW, { checkBudget() { if (++calls === 17) throw stop; } }), e => e === stop);
  const data = base(); data.tasks[0].task.title = '\ud800'; let seen;
  assert.throws(() => run(data, NOW, { error(code, message, details) {
    seen = { code, message, details }; return Object.assign(new Error(message), { code, details, custom: true });
  } }), e => e.custom === true && e.details.field.includes('title'));
  assert.equal(seen.code, 'LEGACY_EXPORT_INVALID');
});

test('old renewal event is preserved with original counters; eventless new renewal produces only a short receipt', () => {
  const data = base(), t = copy(data.tasks[0].task);
  t.revision = 2; t.assignmentGeneration = 1; t.state = 'in_progress';
  t.assignment = { id: 'assignment-1', generation: 1, holder: copy(actor), renewalNumber: 4,
    expiresAt: '2026-12-12T04:00:00.000Z' };
  const original = append(data, t, { operation: 'renew' });
  const out = run(data);
  assert.equal(out.events[1].operation, 'renew'); assert.deepEqual(out.events[1].event, original.event);
  assert.deepEqual(out.receipts[1].result, { state: 'in_progress', assignmentId: 'assignment-1',
    assignmentGeneration: 1, renewalNumber: 4, expiresAt: t.assignment.expiresAt });
  const receipt = copy(original.receipt); receipt.result.eventSeq = null;
  const short = compact({ receipt, event: null, projectId: P });
  assert.equal(short.eventSeq, null); assert.equal(short.result.renewalNumber, 4);
  receipt.operation = 'edit'; receipt.request.operation = 'edit'; receipt.digest = hash(canonical(receipt.request));
  assert.throws(() => compact({ receipt, event: null, projectId: P }), code('LEGACY_EXPORT_INVALID'));
});

test('comment, question and claim operation results use original event and snapshot facts', () => {
  const data = base(), t = copy(data.tasks[0].task); t.revision = 2;
  t.comments = [{ id: 'comment-old', kind: 'question', text: 'Original body', readBy: [], resolved: false, resolution: null }];
  const comment = append(data, t, { operation: 'comment', details: { commentId: 'comment-old' } });
  const got = compact({ ...comment, projectId: P }); assert.equal(got.result.commentId, 'comment-old');
  assert.equal(JSON.stringify(got).includes('Original body'), false);
  t.revision = 3; const question = append(data, t, { operation: 'question_read',
    input: { questionId: 'comment-old' }, details: { questionId: 'comment-old' } });
  assert.equal(compact({ ...question, projectId: P }).result.questionId, 'comment-old');
  t.revision = 4; t.assignmentGeneration = 2; t.assignment = { id: 'assignment-old', generation: 2,
    holder: copy(actor), expiresAt: '2026-12-12T04:00:00.000Z' };
  const claim = append(data, t, { operation: 'claim', details: { continued: true, preparation: true } });
  const claimResult = compact({ ...claim, projectId: P }).result;
  assert.equal(claimResult.continued, true); assert.equal(claimResult.preparation, true);
  assert.equal(claimResult.assignmentGeneration, 2);
});

test('launch grant IDs come from the original committed run and never from the latest task', () => {
  const data = base(), t = copy(data.tasks[0].task); t.revision = 2;
  const grant = { grantId: 'grant-old', commandDigest: 'b'.repeat(64), attemptId: 'attempt-old',
    assignmentId: 'assignment-old' };
  t.run = { runId: 'run-old', state: 'uninspected', launchGrant: grant };
  const original = append(data, t, { operation: 'launch',
    details: { runId: t.run.runId, grantId: grant.grantId, commandDigest: grant.commandDigest } });
  data.tasks[0].task.run = { runId: 'run-now', launchGrant: { grantId: 'grant-now' } };
  const result = run(data).receipts[1].result;
  assert.equal(result.runId, 'run-old'); assert.equal(result.grantId, 'grant-old');
  assert.equal(result.attemptId, 'attempt-old'); assert.equal(result.assignmentId, 'assignment-old');
  assert.equal(compact({ ...original, projectId: P }).result.commandDigest, 'b'.repeat(64));
});

test('legitimate event action differs from request operation for technical acceptance', () => {
  const data = base(), t = copy(data.tasks[0].task); t.revision = 2; t.state = 'completed';
  append(data, t, { operation: 'finish', action: 'technical_acceptance' });
  const out = run(data);
  assert.equal(out.events[1].operation, 'finish'); assert.equal(out.events[1].event.action, 'technical_acceptance');
});

test('portable v2 policy history retains catalogue and original role/count result', () => {
  const data = empty(), role = { id: 'developer', title: 'Developer', criticality: 'normal',
    scope: 'project', resource: null, capacity: 1 };
  const header = { revision: 1, roleCount: 1, coordinatorSessionUuids: [], preparationClaimRoleIds: [] };
  const request = { projectId: P, operation: 'role_policy_update', actor: copy(actor),
    expectedPolicyRevision: null, input: { upsert: [role] } };
  const receipt = { requestId: 'policy-1', digest: hash(canonical(request)), operation: request.operation, at: T,
    request, result: { projectId: P, header, changed: [role], removed: [], eventSeq: 1, requestId: 'policy-1' } };
  data.events = [{ seq: 1, id: 'policy-event', projectId: P, subjectKind: 'role_policy', taskId: null,
    action: request.operation, at: T, actor: copy(actor), beforeRevision: null, afterRevision: 1,
    details: { requestId: 'policy-1', changedRoleIds: ['developer'], removedRoleIds: [] } }];
  data.receipts = [receipt]; data.ledger.seq = 1;
  data.rolePolicy = { projectId: P, header, roles: [role] };
  const out = run(data);
  assert.deepEqual(out.rolePolicy, data.rolePolicy);
  assert.deepEqual(out.receipts[0].result, { policyRevision: 1, changedCount: 1, removedCount: 0, roleCount: 1 });
  assert.deepEqual(out.receipts[0].target, { kind: 'role_policy', id: P });
  assert.deepEqual(run(modern(out)), out);
  const changed = copy(data); changed.rolePolicy.roles = copy(changed.rolePolicy.roles);
  changed.rolePolicy.roles[0].title = 'Changed after original event';
  assert.throws(() => run(changed), code('LEGACY_EXPORT_INVALID'));
});

test('v3 accepts expired journal-only evidence and retains eventless renewal only within its lifetime', () => {
  const prepared = run(base()), data = modern(prepared), identity = data.receipts[0];
  data.receipts.push(buildShortReceipt({ requestId: 'renew-eventless', digest: 'c'.repeat(64), operation: 'renew',
    actorId: A, projectId: P, target: { kind: 'task', id: 'task-1' }, at: T, revision: 1, eventSeq: null,
    result: { assignmentId: 'assignment-1', assignmentGeneration: 1, renewalNumber: 7 } }));
  const out = run(data); assert.equal(out.events.length, 1); assert.equal(out.receipts.length, 2);
  const expired = run(data, '2026-12-13T03:00:00.000Z');
  assert.equal(expired.events[0].digest, identity.digest); assert.equal(expired.receipts.length, 0);
  data.receipts[1].eventSeq = 1;
  assert.throws(() => run(data), code('MIGRATION_EVIDENCE_MISSING'));
});

test('v3 refuses journal digest/actor conflicts, malformed short lifetime and duplicate fingerprints', () => {
  const data = modern(run(base()));
  for (const mutate of [
    d => { d.requestEvents[0].digest = 'a'.repeat(64); },
    d => { d.requestEvents[0].actorId = R; },
  ]) {
    const changed = copy(data); mutate(changed);
    assert.throws(() => run(changed), code('MIGRATION_EVIDENCE_MISSING'));
  }
  for (const mutate of [
    d => { d.receipts[0].expiresAt = NOW; },
    d => { d.receipts[0].request = {}; },
    d => { d.requestEvents.push(copy(d.requestEvents[0])); },
  ]) {
    const changed = copy(data); mutate(changed);
    assert.throws(() => run(changed), error => ['LEGACY_EXPORT_INVALID', 'INVALID_INPUT'].includes(error.code));
  }
});

test('legacy technical review is enriched inside the same permanent event before expired receipts disappear', () => {
  const f = reviewFixture(), original = copy(f.data);
  const out = run(f.data, '2026-12-13T00:00:00.000Z');
  assert.equal(out.receipts.length, 0);
  assert.deepEqual(f.data, original);
  assert.equal(Object.hasOwn(out, 'technicalReviewBindings'), false);
  const event = out.events[2].event, record = event.details.technicalReview;
  assert.equal(record.requestDigest, f.receipt.digest);
  assert.equal(record.bindingVersion, 1);
  assert.deepEqual(record.requestAssignmentGeneration, { present: false });
  assert.deepEqual(out.tasks[0].task.currentTechnicalReview, record);
  for (const [key, value] of Object.entries(f.record)) assert.deepEqual(record[key], value);
  const stripped = copy(event); stripped.details.technicalReview = copy(f.record);
  assert.deepEqual(stripped, f.event); // seq/id/revision/actor/time and all other fields are exact
  assert.equal(out.events[2].digest, f.receipt.digest);
  assert.deepEqual(run(modern(out), '2026-12-13T00:00:00.000Z'), out);
});

test('current review coverage and durable event integrity cannot be replaced with a side-table record', () => {
  const f = reviewFixture(), out = run(f.data), data = modern(out);
  const missing = copy(data); delete missing.events[2].details.technicalReview;
  missing.technicalReviewBindings = [copy(data.events[2].details.technicalReview)];
  assert.throws(() => run(missing), e => /TECHNICAL_REVIEW/.test(e.code));
  const changed = copy(data); changed.events[2].details.technicalReview.requestDigest = 'd'.repeat(64);
  assert.throws(() => run(changed), e => /TECHNICAL_REVIEW/.test(e.code));
  const pointer = copy(data); pointer.tasks[0].task.currentTechnicalReview.rationale = 'Another record';
  assert.throws(() => run(pointer), e => /TECHNICAL_REVIEW/.test(e.code));
});

test('live review receipt remains short while durable event/current record retain original evidence', () => {
  const f = reviewFixture(), out = run(f.data);
  const receipt = out.receipts.find(value => value.operation === 'technical_review');
  assert.equal(receipt.result.reviewRef, 'review:review-1'); assert.equal(receipt.result.decision, 'accepted');
  assert.equal(Buffer.byteLength(JSON.stringify(receipt)) <= 2048, true);
  assert.equal(JSON.stringify(receipt).includes('Checked original evidence.'), false);
  assert.equal(out.events[2].event.details.technicalReview.rationale, 'Checked original evidence.');
});

test('requestCanonical parsing validates escaped lone surrogate at its concrete decoded field', () => {
  const data = base(), receipt = data.receipts[0];
  const bytes = canonical(receipt.request).replace('"input":{}', '"input":{"label":"\\ud800"}');
  receipt.requestCanonical = bytes; receipt.digest = hash(bytes); delete receipt.request;
  assert.throws(() => run(data),
    e => e.code === 'LEGACY_EXPORT_INVALID' && e.details.field.includes('requestCanonical(JSON)') && e.details.field.includes('label'));
});

test('only explicit v1/v2 migration initializes an absent retained assignment renewal number once at zero', () => {
  for (const version of [1, 2]) {
    const data = base(version), t = copy(data.tasks[0].task);
    t.revision = 2; t.assignmentGeneration = 1; t.state = 'in_progress';
    t.assignment = { id: 'assignment-legacy', generation: 1, holder: copy(actor),
      claimedAt: T, expiresAt: '2026-12-12T04:00:00.000Z', custody: { retained: true } };
    append(data, t, { operation: 'claim' });
    const before = copy(data), out = run(data);
    assert.deepEqual(data, before);
    assert.deepEqual(out.tasks[0].task.assignment, { ...t.assignment, renewalNumber: 0 });
    assert.equal(Object.hasOwn(out.receipts[1].result, 'renewalNumber'), false);
    assert.equal(out.events[1].digest, data.receipts[1].digest);
    assert.deepEqual(out.events[1].event, data.events[1]);
    const current = modern(out);
    assert.equal(run(current).tasks[0].task.assignment.renewalNumber, 0);
    delete current.tasks[0].task.assignment.renewalNumber;
    assert.throws(() => run(current), e => e.code === 'LEGACY_EXPORT_INVALID' &&
      e.details.field.endsWith('assignment.renewalNumber'));
  }
});

test('known assignment renewal numbers are retained, while null/invalid or unknown assignment never becomes zero/vacant', () => {
  const data = base(), t = copy(data.tasks[0].task); t.revision = 2; t.assignmentGeneration = 1;
  t.assignment = { id: 'assignment-legacy', generation: 1, holder: copy(actor), renewalNumber: 27,
    expiresAt: '2026-12-12T04:00:00.000Z' };
  append(data, t, { operation: 'renew' });
  assert.equal(run(data).tasks[0].task.assignment.renewalNumber, 27);
  for (const value of [null, -1, 1.5, '0', Number.MAX_SAFE_INTEGER + 1]) {
    const changed = copy(data); changed.tasks[0].task.assignment.renewalNumber = value;
    assert.throws(() => run(changed), code('LEGACY_EXPORT_INVALID'));
    assert.equal(changed.tasks[0].task.assignment.renewalNumber, value);
  }
  for (const value of ['unknown', [], 0]) {
    const changed = copy(data); changed.tasks[0].task.assignment = value;
    assert.throws(() => run(changed), code('LEGACY_EXPORT_INVALID'));
  }
  const unknown = base(); delete unknown.tasks[0].task.assignment;
  assert.equal(Object.hasOwn(run(unknown).tasks[0].task, 'assignment'), false);
  assert.equal(run(base()).tasks[0].task.assignment, null);
});
