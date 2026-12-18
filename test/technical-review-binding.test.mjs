import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import {
  enrichTechnicalReviewRecord as enrich,
  validateTechnicalReviewEvent as validate,
  resolveTechnicalReviewEvent as consume,
  assertTechnicalReviewEventCoverage as coverage,
} from '../src/technical-review-binding.mjs';

import { canonicalJson } from '../src/canonical-json.mjs';

const PROJECT = 'binding-project', REQUEST = 'review-request-01';
const HOLDER = '11111111-1111-4111-8111-111111111111';
const REVIEWER = '22222222-2222-4222-8222-222222222222';
const WHEN = '2026-12-12T00:00:00.000Z';
const copy = value => structuredClone(value);
const hash = value => createHash('sha256').update(value).digest('hex');
// Fixture serializer copied from the immutable store algorithm, not imported
// from the helper; the independent literal numeric-key vector below fences it.
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
}
const digest = value => hash(canonical(value));

function fixture({ count = 3, decision = 'accepted', independent = false, generationPresent = true,
  requestId = REQUEST, eventSeq = 31, reviewedRevision } = {}) {
  const criterion = { type: 'manual', description: 'Original criterion.',
    metadata: { '2': 'two', '10': 'ten' } };
  const artifact = { ref: 'artifacts/review.txt', realPath: resolve('fixture-review.txt'),
    sha256: 'a'.repeat(64), bytes: 17 };
  const subject = { ref: 'artifacts/subject.txt', revision: 'git:original',
    realPath: resolve('fixture-subject.txt'), sha256: 'b'.repeat(64), bytes: 31 };
  if (independent) criterion.independentReview = {
    authors: [HOLDER], subject: { ref: subject.ref, revision: subject.revision, sha256: subject.sha256 },
  };
  const revision = reviewedRevision ?? Math.max(5, count + 2);
  const task = {
    id: 'task-01', projectId: PROJECT, revision: revision + 1, updatedAt: WHEN, state: 'in_progress',
    title: 'Review target', source: 'fixture:source', priority: 2, nextAction: 'Finish.',
    acceptance: { criterion, requiresAuthorAcceptance: true },
    assignmentGeneration: 3,
    assignment: { id: 'assignment-01', generation: 3, holder: { sessionUuid: HOLDER, name: 'Holder' },
      expiresAt: '2026-12-12T01:00:00.000Z' },
    run: null, resource: 'fixture-resource', dependencies: ['dependency-b', 'dependency-a'],
    comments: Array.from({ length: count }, (_, i) => i === count - 1
      ? { id: 'question-final', kind: 'question', text: 'The final retained question?', readBy: [],
          resolved: true, resolution: { text: 'Original resolution', at: WHEN, by: HOLDER } }
      : { id: 'note-' + i, kind: 'note', text: 'UNIQUE_NOTE_BODY_' + i + ':' + 'x'.repeat(2000),
          readBy: [], resolved: null, resolution: null }),
  };
  const actor = { sessionUuid: REVIEWER, name: 'Reviewer', role: 'reviewer' };
  const input = { decision, rationale: 'Inspected the original evidence.', artifactRef: artifact.ref };
  const record = {
    schemaVersion: 1, ref: 'review:' + requestId, projectId: PROJECT, taskId: task.id,
    requestId, reviewer: copy(actor), decision, rationale: input.rationale,
    reviewedAt: WHEN, reviewedRevision: revision, committedRevision: revision + 1,
    criterionSha256: digest(criterion), assignmentId: task.assignment.id, assignmentGeneration: 3,
    holderSessionUuid: HOLDER, runId: null, runSha256: digest(null), artifact,
    ...(independent ? { subject } : {}),
  };
  task.currentTechnicalReview = record;
  const request = { projectId: PROJECT, operation: 'technical_review', targetId: task.id, actor,
    expectedRevision: revision, assignmentId: task.assignment.id,
    ...(generationPresent ? { assignmentGeneration: 3 } : {}), input };
  const receipt = { requestId, digest: digest(request), operation: 'technical_review', at: WHEN,
    request, result: { task, eventSeq, requestId } };
  const event = { seq: eventSeq, id: 'event-' + requestId, projectId: PROJECT, taskId: task.id,
    action: 'technical_review', at: WHEN, actor: copy(actor),
    beforeRevision: revision, afterRevision: revision + 1,
    details: { technicalReview: copy(record), requestId, stateBefore: 'in_progress',
      stateAfter: 'in_progress', assignmentBefore: task.assignment.id, assignmentAfter: task.assignment.id } };
  return { projectId: PROJECT, receipt, event };
}

function upgrade(f) {
  const record = enrich(f), event = copy(f.event), task = copy(f.receipt.result.task);
  event.details.technicalReview = copy(record);
  task.currentTechnicalReview = copy(record);
  return { record, event, task };
}
function resolved(event, task, extra = {}) {
  return consume({ event, task, projectId: PROJECT, verification: { ref: event?.details?.technicalReview?.ref ?? 'review:' + REQUEST },
    authorizeReview: () => true, ...extra });
}
function refreshDigest(f) { f.receipt.digest = digest(f.receipt.request); }
function hasCode(code) { return error => error.code === code; }

test('enrichment preserves every original record field and adds only permanent fingerprints', () => {
  const f = fixture(), before = copy(f), original = copy(f.receipt.result.task.currentTechnicalReview);
  const { record, event, task } = upgrade(f);
  for (const [key, value] of Object.entries(original)) assert.deepEqual(record[key], value, key);
  const added = ['bindingVersion', 'requestDigest', 'requestAssignmentGeneration', 'resource', 'dependenciesSha256', 'questionsSha256'];
  assert.deepEqual(Object.keys(record).filter(key => !Object.hasOwn(original, key)).sort(), added.sort());
  assert.equal(record.bindingVersion, 1); assert.equal(record.requestDigest, f.receipt.digest);
  assert.deepEqual(record.requestAssignmentGeneration, { present: true, value: 3 });
  assert.deepEqual(event.details.technicalReview, task.currentTechnicalReview);
  assert.deepEqual(validate({ event, projectId: PROJECT, requestId: REQUEST, digest: f.receipt.digest }), record);
  assert.deepEqual(f, before);
  const encoded = JSON.stringify(record);
  for (const key of ['"request":', '"requestCanonical":', '"task":', '"comments":', '"input":', 'UNIQUE_NOTE_BODY_']) {
    assert.equal(encoded.includes(key), false, key);
  }
});

test('transient canonical request evidence enriches identically without persisting its body', () => {
  const f = fixture(), original = enrich(f);
  f.receipt.requestCanonical = canonical(f.receipt.request);
  delete f.receipt.request;
  assert.deepEqual(enrich(f), original);
});

test('original optional generation absence survives reconstruction and cannot be added silently', () => {
  const f = fixture({ generationPresent: false }), { record, event, task } = upgrade(f);
  assert.deepEqual(record.requestAssignmentGeneration, { present: false });
  assert.equal(record.assignmentGeneration, 3);
  assert.equal(validate({ event, projectId: PROJECT }).requestDigest, f.receipt.digest);
  assert.equal(resolved(event, task).reviewRecord.requestDigest, f.receipt.digest);
  event.details.technicalReview.requestAssignmentGeneration = { present: true, value: 3 };
  assert.throws(() => validate({ event, projectId: PROJECT }), error =>
    error.code === 'TECHNICAL_REVIEW_BINDING_INVALID' && error.details.reason === 'reconstructed_request_digest');
});

test('historical lexical numeric-key criterion digest remains unchanged by enrichment', () => {
  const f = fixture(), expected = '{"description":"Original criterion.","metadata":{"10":"ten","2":"two"},"type":"manual"}';
  const { record, event, task } = upgrade(f);
  assert.equal(record.criterionSha256, hash(expected));
  assert.notEqual(hash(expected), hash(JSON.stringify(task.acceptance.criterion)));
  assert.equal(resolved(event, task).reviewRecord.criterionSha256, hash(expected));
});

test('300 comments and expired/deleted receipt still resolve through only the permanent event', () => {
  const f = fixture({ count: 300 }), { record, event, task } = upgrade(f);
  assert.ok(Buffer.byteLength(JSON.stringify(f.receipt)) > 500000);
  assert.ok(Buffer.byteLength(JSON.stringify(record)) < 4096);
  task.revision += 5; task.updatedAt = '2026-12-14T01:00:00.000Z';
  task.assignment.expiresAt = '2026-12-14T02:00:00.000Z';
  delete f.receipt;
  const args = { event: JSON.parse(JSON.stringify(event)), task, projectId: PROJECT,
    verification: { ref: record.ref }, authorizeReview: () => true };
  for (const field of ['receipt', 'binding', 'reviewedTask']) {
    Object.defineProperty(args, field, { get() { throw Error('Forbidden alternate authority: ' + field); } });
  }
  const result = consume(args);
  assert.deepEqual(result.reviewedTask, { projectId: PROJECT, id: task.id,
    revision: record.committedRevision, currentTechnicalReview: record });
  assert.equal(Object.hasOwn(result.reviewedTask, 'comments'), false);
  task.comments[299].text = 'Changed final question outside a default page.';
  assert.throws(() => resolved(event, task), hasCode('VERIFICATION_STALE'));
});

test('a receipt or separate binding cannot replace the absent permanent review event', () => {
  const f = fixture(), { record, task } = upgrade(f);
  assert.throws(() => consume({ event: null, task, verification: { ref: record.ref }, projectId: PROJECT,
    authorizeReview: () => true, receipt: f.receipt, binding: record }), hasCode('VERIFICATION_RECORD_INVALID'));
});

test('final event allocation changes only sequence and does not rewrite the enriched record or digest', () => {
  const f = fixture(), { record, event, task } = upgrade(f), saved = copy(record);
  event.seq = 12345;
  assert.deepEqual(validate({ event, projectId: PROJECT }), saved);
  assert.deepEqual(resolved(event, task).reviewRecord, saved);
  assert.equal(Object.hasOwn(record, 'eventSeq'), false);
});

for (const [name, change] of [
  ['original request digest mismatch', f => { f.receipt.request.input.rationale = 'Changed request body'; }],
  ['domain-prefixed replacement digest', f => { f.receipt.digest = hash('shift.canonical-json.v1\n' + canonical(f.receipt.request)); }],
  ['receipt request ID', f => { f.receipt.requestId = 'wrong'; }],
  ['response request ID', f => { f.receipt.result.requestId = 'wrong'; }],
  ['receipt operation', f => { f.receipt.operation = 'finish'; }],
  ['receipt time', f => { f.receipt.at = '2026-12-12T00:00:01.000Z'; }],
  ['request target', f => { f.receipt.request.targetId = 'other'; refreshDigest(f); }],
  ['project identity', f => { f.projectId = 'other-project'; }],
  ['request assignment generation', f => { f.receipt.request.assignmentGeneration = 4; refreshDigest(f); }],
  ['snapshot assignment identity', f => { f.receipt.result.task.assignment.id = 'other'; }],
  ['snapshot generation counter', f => { f.receipt.result.task.assignmentGeneration = 4; }],
  ['snapshot holder', f => { f.receipt.result.task.assignment.holder.sessionUuid = REVIEWER; }],
  ['snapshot reviewed revision', f => { f.receipt.result.task.revision++; }],
  ['record artifact ref', f => { f.receipt.result.task.currentTechnicalReview.artifact.ref = 'other'; }],
  ['record artifact hash syntax', f => { f.receipt.result.task.currentTechnicalReview.artifact.sha256 = 'not-a-hash'; }],
  ['record artifact relative path', f => { f.receipt.result.task.currentTechnicalReview.artifact.realPath = 'relative'; }],
  ['record artifact negative bytes', f => { f.receipt.result.task.currentTechnicalReview.artifact.bytes = -1; }],
  ['record changed only in event', f => { f.event.details.technicalReview.rationale = 'Other'; }],
  ['event task target', f => { f.event.taskId = 'other'; }],
  ['event operation', f => { f.event.action = 'finish'; }],
  ['event sequence mismatch', f => { f.event.seq++; }],
  ['event actor mismatch', f => { f.event.actor.sessionUuid = HOLDER; }],
  ['event assignment mismatch', f => { f.event.details.assignmentAfter = 'other'; }],
  ['event request identity', f => { f.event.details.requestId = 'other'; }],
  ['event intent fingerprint', f => { f.event.digest = '0'.repeat(64); }],
  ['missing original receipt', f => { delete f.receipt; }],
  ['missing original event', f => { delete f.event; }],
]) {
  test('legacy preservation refuses ' + name, () => {
    const f = fixture(); change(f);
    assert.throws(() => enrich(f), hasCode('TECHNICAL_REVIEW_BINDING_INVALID'));
  });
}

test('unsupported original authorization fields stop migration without stripping or changing digest', () => {
  const f = fixture();
  f.receipt.request.input.policyFlag = { privateMeaning: 'must not persist' };
  refreshDigest(f);
  const original = f.receipt.digest;
  assert.throws(() => enrich(f), error => {
    assert.equal(error.code, 'TECHNICAL_REVIEW_BINDING_UNPRESERVABLE');
    assert.equal(error.details.requestId, REQUEST);
    assert.equal(error.details.field, 'request.input');
    assert.deepEqual(error.details.unknownFields, ['policyFlag']);
    assert.equal(error.details.reason, 'undocumented_authorization_input');
    assert.equal(JSON.stringify(error.details).includes('privateMeaning'), false);
    return true;
  });
  assert.equal(f.receipt.digest, original);
});

test('both original request representations and canonical byte spelling must agree', () => {
  const f = fixture(); f.receipt.requestCanonical = canonical(f.receipt.request);
  f.receipt.request.input.decision = 'rejected';
  assert.throws(() => enrich(f), hasCode('TECHNICAL_REVIEW_BINDING_INVALID'));
  const g = fixture(); g.receipt.requestCanonical = JSON.stringify(g.receipt.request);
  g.receipt.digest = hash(g.receipt.requestCanonical);
  assert.throws(() => enrich(g), hasCode('TECHNICAL_REVIEW_BINDING_INVALID'));
});

for (const [name, change] of [
  ['fingerprint', e => { e.details.technicalReview.requestDigest = '0'.repeat(64); }],
  ['generation presence', e => { e.details.technicalReview.requestAssignmentGeneration = { present: false }; }],
  ['generation value', e => { e.details.technicalReview.requestAssignmentGeneration.value++; }],
  ['unknown generation shape', e => { e.details.technicalReview.requestAssignmentGeneration.extra = true; }],
  ['original actor', e => { e.actor.name = 'Changed'; }],
  ['reviewer and actor together', e => { e.actor.name = 'Changed'; e.details.technicalReview.reviewer.name = 'Changed'; }],
  ['rationale', e => { e.details.technicalReview.rationale = 'Changed'; }],
  ['artifact reference', e => { e.details.technicalReview.artifact.ref = 'Changed'; }],
  ['assignment identity', e => { e.details.technicalReview.assignmentId = 'other'; }],
  ['expected revision', e => { e.details.technicalReview.reviewedRevision++; e.details.technicalReview.committedRevision++; e.beforeRevision++; e.afterRevision++; }],
  ['event task', e => { e.taskId = 'other'; }],
  ['event project', e => { e.projectId = 'other'; }],
  ['event action', e => { e.action = 'finish'; }],
  ['missing event ID', e => { delete e.id; }],
  ['nonpositive event seq', e => { e.seq = 0; }],
  ['event time', e => { e.at = '2026-12-12T00:00:01.000Z'; }],
  ['event request ID', e => { e.details.requestId = 'other'; }],
  ['subject kind', e => { e.subjectKind = 'role_policy'; }],
  ['missing reviewed record', e => { delete e.details.technicalReview; }],
  ['extra persisted request body', e => { e.details.technicalReview.request = {}; }],
]) {
  test('permanent event validation refuses changed ' + name, () => {
    const f = fixture(), { event } = upgrade(f); change(event);
    assert.throws(() => validate({ event, projectId: PROJECT, requestId: REQUEST, digest: f.receipt.digest }),
      hasCode('TECHNICAL_REVIEW_BINDING_INVALID'));
  });
}

test('indexed request ID/digest can be checked against the exact event record', () => {
  const { event } = upgrade(fixture());
  assert.throws(() => validate({ event, projectId: PROJECT, requestId: 'foreign' }),
    hasCode('TECHNICAL_REVIEW_BINDING_INVALID'));
  assert.throws(() => validate({ event, projectId: PROJECT, digest: '0'.repeat(64) }),
    hasCode('TECHNICAL_REVIEW_BINDING_INVALID'));
});

for (const [name, change] of [
  ['absent comments', t => { delete t.comments; }],
  ['null comments', t => { t.comments = null; }],
  ['non-array comments', t => { t.comments = {}; }],
  ['unknown comment kind', t => { t.comments[0].kind = 'unknown'; }],
  ['malformed comment', t => { t.comments[0] = null; }],
  ['absent readBy', t => { delete t.comments.at(-1).readBy; }],
  ['null readBy', t => { t.comments.at(-1).readBy = null; }],
  ['non-array readBy', t => { t.comments.at(-1).readBy = {}; }],
  ['absent question identity', t => { delete t.comments.at(-1).id; }],
  ['unknown dependencies', t => { delete t.dependencies; }],
]) {
  test('incomplete question/dependency history remains explicit: ' + name, () => {
    const f = fixture(), { event, task } = upgrade(f);
    change(f.receipt.result.task);
    assert.throws(() => enrich(f), hasCode('HISTORY_FIELD_UNAVAILABLE'));
    change(task);
    assert.throws(() => resolved(event, task), hasCode('HISTORY_FIELD_UNAVAILABLE'));
  });
}

test('neutral metadata, notes, read marks, dependency order and lease renewal preserve event review', () => {
  const { record, event, task } = upgrade(fixture()), seen = [];
  task.title = 'Neutral'; task.source = ''; task.priority = 0; task.nextAction = 'Updated';
  task.revision += 5; task.updatedAt = '2026-12-12T00:05:00.000Z';
  task.assignment.expiresAt = '2026-12-12T02:00:00.000Z'; task.assignment.renewalNumber = 123;
  task.comments[0].text = 'Neutral note changed';
  task.comments.push({ id: 'new-note', kind: 'note', text: 'Neutral', readBy: [], resolved: null, resolution: null });
  task.comments.at(-2).readBy.push({ sessionUuid: HOLDER, at: task.updatedAt });
  task.dependencies.reverse();
  const out = resolved(event, task, { authorizeReview: x => { seen.push(x); return true; } });
  assert.equal(seen.length, 1); assert.equal(seen[0].task, task);
  assert.deepEqual(seen[0].actor, record.reviewer);
  assert.deepEqual(seen[0].input, { decision: 'accepted', rationale: record.rationale,
    artifactRef: record.artifact.ref, consumeReviewRef: record.ref });
  assert.equal(out.reviewedTask.revision, record.committedRevision);
  assert.notEqual(out.reviewedTask.revision, task.revision);
});

for (const [name, change] of [
  ['criterion', t => { t.acceptance.criterion.description = 'Different'; }],
  ['assignment', t => { t.assignment.id = 'new'; }],
  ['generation', t => { t.assignment.generation++; t.assignmentGeneration++; }],
  ['holder', t => { t.assignment.holder.sessionUuid = REVIEWER; }],
  ['run', t => { t.run = { runId: 'new-run', state: 'completed' }; }],
  ['resource', t => { t.resource = 'new-resource'; }],
  ['dependencies', t => { t.dependencies.push('new-dependency'); }],
  ['question text', t => { t.comments.at(-1).text = 'New question'; }],
  ['question resolution', t => { t.comments.at(-1).resolution.text = 'Other answer'; }],
  ['artifact identity in current record', t => { t.currentTechnicalReview.artifact.sha256 = 'c'.repeat(64); }],
  ['current record fingerprint', t => { t.currentTechnicalReview.requestDigest = '0'.repeat(64); }],
  ['current review pointer', t => { t.currentTechnicalReview.ref = 'review:newer'; }],
  ['task revision before review commit', t => { t.revision--; }],
]) {
  test('event-only resolution rejects changed ' + name, () => {
    const { event, task } = upgrade(fixture()); change(task);
    assert.throws(() => resolved(event, task), hasCode('VERIFICATION_STALE'));
  });
}

test('same permanent record is required, not merely matching current reference', () => {
  const { event, task } = upgrade(fixture());
  event.details.technicalReview.artifact.sha256 = 'c'.repeat(64);
  assert.doesNotThrow(() => validate({ event, projectId: PROJECT }));
  assert.throws(() => resolved(event, task), hasCode('VERIFICATION_STALE'));
});

test('missing or revoked current reviewer authorization cannot consume the permanent event', () => {
  const { event, task } = upgrade(fixture());
  for (const authorizeReview of [undefined, () => false, () => undefined]) {
    assert.throws(() => resolved(event, task, { authorizeReview }), hasCode('NOT_AUTHORIZED'));
  }
});

test('negative review remains negative and newer rejection defeats the old accepted event', () => {
  const old = upgrade(fixture()), newer = upgrade(fixture({ decision: 'rejected',
    requestId: 'review-request-newer', eventSeq: 32, reviewedRevision: old.record.committedRevision }));
  assert.equal(validate({ event: newer.event, projectId: PROJECT }).decision, 'rejected');
  assert.throws(() => resolved(newer.event, newer.task), hasCode('EVIDENCE_UNVERIFIED'));
  assert.throws(() => resolved(old.event, newer.task), hasCode('VERIFICATION_STALE'));
});

test('strict true question resolution is fingerprinted without truthy coercion', () => {
  const f = fixture(); f.receipt.result.task.comments.at(-1).resolved = 'yes';
  const { event, task } = upgrade(f); assert.doesNotThrow(() => resolved(event, task));
  task.comments.at(-1).resolved = true;
  assert.throws(() => resolved(event, task), hasCode('VERIFICATION_STALE'));
});

test('independent author and exact subject pins survive the receipt deletion', () => {
  const f = fixture({ independent: true }), { record, event, task } = upgrade(f);
  delete f.receipt;
  assert.deepEqual(resolved(event, task).reviewRecord.subject, record.subject);
  task.acceptance.criterion.independentReview.authors.push(REVIEWER);
  assert.throws(() => resolved(event, task), hasCode('REVIEW_AUTHOR_CONFLICT'));
  const other = upgrade(fixture({ independent: true }));
  other.task.acceptance.criterion.independentReview.subject.revision = 'git:other';
  assert.throws(() => resolved(other.event, other.task), hasCode('REVIEW_SUBJECT_MISMATCH'));
});

test('migration coverage requires matching current record and actual event, including stale historical review', () => {
  const { event, task } = upgrade(fixture());
  assert.equal(coverage({ task, event, projectId: PROJECT }), true);
  assert.throws(() => coverage({ task, event: null, projectId: PROJECT }), hasCode('TECHNICAL_REVIEW_BINDING_MISSING'));
  const altered = copy(task); altered.currentTechnicalReview.rationale = 'Different';
  assert.throws(() => coverage({ task: altered, event, projectId: PROJECT }), hasCode('TECHNICAL_REVIEW_BINDING_INVALID'));
  task.resource = 'later'; assert.equal(coverage({ task, event, projectId: PROJECT }), true);
  assert.throws(() => resolved(event, task), hasCode('VERIFICATION_STALE'));
  delete task.currentTechnicalReview; assert.equal(coverage({ task, event: null, projectId: PROJECT }), false);
});

test('new material hashes use shared canonical bytes for well-formed Unicode and lexical keys', () => {
  const f = fixture(), q = f.receipt.result.task.comments.at(-1);
  q.text = 'Identity 🧪 \u0000 𐀀 \u2028';
  q.resolution = { '\uE000': 1, '𐀀': 2, '2': 3, '10': 4, text: 'Reply 🎉' };
  const { record, event, task } = upgrade(f);
  const subject = [{ id: q.id, text: q.text, resolved: true, resolution: q.resolution }];
  assert.equal(record.questionsSha256, hash(canonicalJson(subject)));
  assert.equal(canonical(subject), canonicalJson(subject));
  assert.doesNotThrow(() => resolved(event, task));
});

test('more than 1 MiB complete question history remains verifiable without a new artificial cap', () => {
  const f = fixture({ count: 20 }), task = f.receipt.result.task;
  task.comments = task.comments.map((_, i) => ({ id: 'question-' + i, kind: 'question',
    text: 'q'.repeat(70000), readBy: [], resolved: true, resolution: null }));
  const subject = task.comments.map(q => ({ id: q.id, text: q.text, resolved: true, resolution: null }));
  assert.ok(Buffer.byteLength(canonical(subject)) > 1024 * 1024);
  assert.throws(() => canonicalJson(subject), hasCode('CANONICAL_JSON_INVALID'));
  const upgraded = upgrade(f);
  assert.equal(upgraded.record.questionsSha256, hash(canonicalJson(subject, { maxBytes: Number.MAX_SAFE_INTEGER })));
  assert.doesNotThrow(() => resolved(upgraded.event, upgraded.task));
});

test('an original UTF16 digest is unchanged when its new durable record refuses malformed Unicode', () => {
  const f = fixture(), value = 'Historical isolated unit: ' + String.fromCharCode(0xd800);
  f.receipt.request.input.rationale = value;
  f.receipt.result.task.currentTechnicalReview.rationale = value;
  f.event.details.technicalReview.rationale = value; refreshDigest(f);
  const original = f.receipt.digest;
  assert.throws(() => enrich(f), error => error.code === 'TECHNICAL_REVIEW_BINDING_INVALID' &&
    error.details.reason === 'durable_json_unrepresentable' && error.details.field === 'technicalReview' &&
    error.details.requestId === REQUEST);
  assert.equal(f.receipt.digest, original);
});

test('detached outputs never modify original event, task, receipt or stored record', () => {
  const f = fixture(), original = copy(f), { event, task } = upgrade(f), oldEvent = copy(event), oldTask = copy(task);
  const record = validate({ event, projectId: PROJECT }); record.rationale = 'Changed local';
  const out = resolved(event, task); out.reviewRecord.rationale = 'Changed return';
  out.reviewedTask.currentTechnicalReview.artifact.ref = 'Changed return context';
  assert.deepEqual(event, oldEvent); assert.deepEqual(task, oldTask); assert.deepEqual(f, original);
});
