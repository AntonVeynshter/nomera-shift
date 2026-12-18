import { createHash } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { canonicalJson } from './canonical-json.mjs';
import { fail, requireValue } from './errors.mjs';
import {
  assertManualCriterion, isManualCriterion, assertIndependentReviewer,
  pinIndependentReviewSubject,
} from './manual-review-policy.mjs';

const SHA = /^[a-f0-9]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  [Object.prototype, null].includes(Object.getPrototypeOf(value));
const text = (value, max = 200) => typeof value === 'string' && value.trim().length > 0 && value.length <= max;
const time = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const positive = value => Number.isSafeInteger(value) && value >= 1;
const clone = value => JSON.parse(JSON.stringify(value));

// Exact historical store canonicalJSON algorithm. Do not use a new domain,
// JSON.stringify(sortedObject), locale order, or the UTF-8 codec as an identity.
function legacyCanonicalJSON(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number' && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(legacyCanonicalJSON).join(',') + ']';
  if (value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    return '{' + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ':' + legacyCanonicalJSON(value[key])).join(',') + '}';
  }
  fail('INVALID_INPUT', 'Inputs must contain JSON values only.');
}
const hashText = value => createHash('sha256').update(value).digest('hex');
const legacyDigest = value => hashText(legacyCanonicalJSON(value));
// New material hashes share the S00 canonical serializer. Retained histories
// have no newly imposed 1 MiB cap; historical request/criterion/run pins below
// remain on their exact old identity algorithm and never gain a digest domain.
function digest(value, field = 'binding.subject', requestId) {
  try { return hashText(canonicalJson(value, { maxBytes: Number.MAX_SAFE_INTEGER })); }
  catch (error) {
    if (error?.code === 'CANONICAL_JSON_INVALID') {
      invalid('durable_json_unrepresentable', { field, requestId, causeCode: error.code });
    }
    throw error;
  }
}
const same = (a, b) => legacyCanonicalJSON(a) === legacyCanonicalJSON(b);

function invalid(reason, details = {}) {
  fail('TECHNICAL_REVIEW_BINDING_INVALID', 'Cannot preserve an inconsistent technical review binding.',
    { reason, ...details });
}
function check(condition, reason, details) {
  if (!condition) invalid(reason, details);
}
function keys(value, required, optional = []) {
  return object(value) && required.every(key => Object.hasOwn(value, key)) &&
    Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}
function unknownKeys(value, allowed, requestId, field) {
  const unknown = Object.keys(value).filter(key => !allowed.includes(key));
  if (unknown.length) {
    fail('TECHNICAL_REVIEW_BINDING_UNPRESERVABLE',
      'The original review authorization cannot be reproduced without retaining undocumented request fields.',
      { requestId, field, unknownFields: unknown, reason: 'undocumented_authorization_input' });
  }
}
function refId(ref) {
  check(typeof ref === 'string' && ref.startsWith('review:') && ref.length > 7 && ref.length <= 207,
    'review_reference');
  const id = ref.slice(7);
  check(text(id), 'request_id');
  return id;
}

function artifact(value) {
  check(keys(value, ['ref', 'realPath', 'sha256', 'bytes']) &&
    text(value.ref, 10000) && typeof value.realPath === 'string' && isAbsolute(value.realPath) &&
    typeof value.sha256 === 'string' && SHA.test(value.sha256) &&
    Number.isSafeInteger(value.bytes) && value.bytes >= 0, 'artifact_pin');
}
function legacyReviewRecord(record) {
  const fields = ['schemaVersion', 'ref', 'projectId', 'taskId', 'requestId', 'reviewer', 'decision',
    'rationale', 'reviewedAt', 'reviewedRevision', 'committedRevision', 'criterionSha256',
    'assignmentId', 'assignmentGeneration', 'holderSessionUuid', 'runId', 'runSha256', 'artifact'];
  check(keys(record, fields, ['subject']), 'review_record_shape');
  check(record.schemaVersion === 1 && refId(record.ref) === record.requestId &&
    text(record.projectId) && text(record.taskId) &&
    ['accepted', 'rejected'].includes(record.decision) && text(record.rationale, 10000) &&
    time(record.reviewedAt) && positive(record.reviewedRevision) &&
    positive(record.committedRevision) && record.committedRevision === record.reviewedRevision + 1,
  'review_record_identity');
  check(keys(record.reviewer, ['sessionUuid', 'name'], ['role']) &&
    UUID.test(record.reviewer.sessionUuid) && text(record.reviewer.name) &&
    (!Object.hasOwn(record.reviewer, 'role') || record.reviewer.role === null || text(record.reviewer.role)),
  'reviewer_identity');
  check(typeof record.criterionSha256 === 'string' && SHA.test(record.criterionSha256) &&
    typeof record.runSha256 === 'string' && SHA.test(record.runSha256) &&
    text(record.assignmentId) && positive(record.assignmentGeneration) &&
    typeof record.holderSessionUuid === 'string' && UUID.test(record.holderSessionUuid) &&
    (record.runId === null || text(record.runId)), 'review_subject_binding');
  artifact(record.artifact);
  if (Object.hasOwn(record, 'subject')) {
    const subject = record.subject;
    check(keys(subject, ['ref', 'revision', 'realPath', 'sha256', 'bytes']) &&
      text(subject.ref, 10000) && text(subject.revision) && typeof subject.realPath === 'string' &&
      isAbsolute(subject.realPath) && typeof subject.sha256 === 'string' && SHA.test(subject.sha256) &&
      Number.isSafeInteger(subject.bytes) && subject.bytes >= 0, 'independent_subject_pin');
  }
}

function unavailable(task, field, extra = {}) {
  fail('HISTORY_FIELD_UNAVAILABLE', 'Complete retained history is required to preserve or resolve the review.',
    { taskId: task?.id, kind: field, fieldState: !Object.hasOwn(task ?? {}, field) ? 'absent'
      : task[field] === null ? 'null' : Array.isArray(task[field]) ? 'array' : 'non-array', ...extra });
}
function questionSubject(task) {
  if (!Array.isArray(task.comments)) unavailable(task, 'comments');
  if (task.comments.some(comment => !object(comment) || !['note', 'question'].includes(comment.kind))) {
    unavailable(task, 'comments', { coverage: 'unknown' });
  }
  return task.comments.filter(comment => comment.kind === 'question').map(comment => {
    if (!Array.isArray(comment.readBy)) {
      unavailable(task, 'comments', { questionId: comment.id, field: 'readBy',
        fieldState: !Object.hasOwn(comment, 'readBy') ? 'absent' : comment.readBy === null ? 'null' : 'non-array' });
    }
    if (!text(comment.id) || !text(comment.text, 100000) || !Object.hasOwn(comment, 'resolved') ||
        !Object.hasOwn(comment, 'resolution')) unavailable(task, 'comments', { coverage: 'unknown' });
    return { id: comment.id, text: comment.text, resolved: comment.resolved === true,
      resolution: comment.resolution ?? null };
  });
}
function dependencySubject(task) {
  if (!Array.isArray(task.dependencies) || !task.dependencies.every(value => text(value))) {
    unavailable(task, 'dependencies', { coverage: 'unknown' });
  }
  return [...task.dependencies].sort();
}
function material(task) {
  check(Object.hasOwn(task, 'resource') && (task.resource === null || text(task.resource, 128)),
    'resource_unknown', { taskId: task.id });
  return { resource: task.resource, dependenciesSha256: digest(dependencySubject(task), 'task.dependencies', task.currentTechnicalReview?.requestId),
    questionsSha256: digest(questionSubject(task), 'task.questions', task.currentTechnicalReview?.requestId) };
}
function taskBinding(task) {
  check(object(task.assignment) && text(task.assignment.id) && positive(task.assignment.generation) &&
    object(task.assignment.holder) && typeof task.assignment.holder.sessionUuid === 'string' &&
    UUID.test(task.assignment.holder.sessionUuid) &&
    task.assignmentGeneration === task.assignment.generation, 'assignment_binding', { taskId: task.id });
  check(Object.hasOwn(task, 'run') && (task.run === null || object(task.run)),
    'run_unknown', { taskId: task.id });
  return { criterionSha256: legacyDigest(task.acceptance.criterion), assignmentId: task.assignment.id,
    assignmentGeneration: task.assignment.generation, holderSessionUuid: task.assignment.holder.sessionUuid,
    runId: task.run?.runId ?? null, runSha256: legacyDigest(task.run) };
}


const LEGACY_FIELDS = ['schemaVersion', 'ref', 'projectId', 'taskId', 'requestId', 'reviewer', 'decision',
  'rationale', 'reviewedAt', 'reviewedRevision', 'committedRevision', 'criterionSha256',
  'assignmentId', 'assignmentGeneration', 'holderSessionUuid', 'runId', 'runSha256', 'artifact'];
const ENRICHED_FIELDS = ['bindingVersion', 'requestDigest', 'requestAssignmentGeneration',
  'resource', 'dependenciesSha256', 'questionsSha256'];

function enrichedReviewRecord(record) {
  check(keys(record, [...LEGACY_FIELDS, ...ENRICHED_FIELDS], ['subject']), 'enriched_review_shape',
    { requestId: record?.requestId });
  const legacy = Object.fromEntries(LEGACY_FIELDS.map(field => [field, record[field]]));
  if (Object.hasOwn(record, 'subject')) legacy.subject = record.subject;
  legacyReviewRecord(legacy);
  check(record.bindingVersion === 1 && typeof record.requestDigest === 'string' && SHA.test(record.requestDigest),
    'enriched_request_fingerprint', { requestId: record.requestId });
  const generation = record.requestAssignmentGeneration;
  check((keys(generation, ['present']) && generation.present === false) ||
    (keys(generation, ['present', 'value']) && generation.present === true &&
      positive(generation.value) && generation.value === record.assignmentGeneration),
  'original_generation_presence', { requestId: record.requestId });
  check(record.resource === null || text(record.resource, 128), 'resource_unknown', { requestId: record.requestId });
  for (const field of ['dependenciesSha256', 'questionsSha256']) {
    check(typeof record[field] === 'string' && SHA.test(record[field]), 'review_material_hash',
      { requestId: record.requestId, field });
  }
  // A new permanent UTF-8 record cannot admit malformed Unicode merely because
  // its legacy request hash could represent isolated UTF-16 units.
  digest(record, 'technicalReview', record.requestId);
  return record;
}

function reconstructedRequest(event, record) {
  return {
    projectId: event.projectId,
    operation: 'technical_review',
    targetId: event.taskId,
    actor: clone(event.actor),
    expectedRevision: record.reviewedRevision,
    assignmentId: record.assignmentId,
    ...(record.requestAssignmentGeneration.present
      ? { assignmentGeneration: record.requestAssignmentGeneration.value } : {}),
    input: { decision: record.decision, rationale: record.rationale, artifactRef: record.artifact.ref },
  };
}

function eventMatchesRecord(event, record, projectId) {
  check(object(event) && event.action === 'technical_review' && event.projectId === projectId &&
    record.projectId === projectId && event.taskId === record.taskId &&
    (!Object.hasOwn(event, 'subjectKind') || event.subjectKind === 'task') &&
    positive(event.seq) && text(event.id) && event.at === record.reviewedAt &&
    event.beforeRevision === record.reviewedRevision && event.afterRevision === record.committedRevision &&
    object(event.actor) && same(event.actor, record.reviewer) &&
    object(event.details) && event.details.requestId === record.requestId &&
    typeof event.details.stateBefore === 'string' && event.details.stateBefore === event.details.stateAfter &&
    event.details.assignmentBefore === record.assignmentId && event.details.assignmentAfter === record.assignmentId,
  'event_record_mismatch', { requestId: record.requestId, taskId: record.taskId });
}

/**
 * The only resolution authority is the permanent journal event fetched by its
 * unique request_id. Caller may supply the indexed requestId/digest as an extra
 * cross-check. No receipt, secondary binding table or historical task is read.
 */
export function validateTechnicalReviewEvent({ event, projectId, requestId, digest: expectedDigest } = {}) {
  check(text(projectId) && object(event) && object(event.details), 'missing_permanent_review_event',
    { requestId });
  const record = enrichedReviewRecord(event.details.technicalReview);
  eventMatchesRecord(event, record, projectId);
  if (requestId !== undefined) check(record.requestId === requestId, 'event_request_id', { requestId });
  if (expectedDigest !== undefined) check(record.requestDigest === expectedDigest,
    'event_indexed_digest', { requestId: record.requestId });
  for (const field of ['requestId', 'digest', 'requestDigest']) {
    if (Object.hasOwn(event, field)) check(event[field] === (field === 'requestId' ? record.requestId : record.requestDigest),
      'event_request_fingerprint', { requestId: record.requestId, field });
  }
  const request = reconstructedRequest(event, record);
  check(legacyDigest(request) === record.requestDigest, 'reconstructed_request_digest',
    { requestId: record.requestId });
  return clone(record);
}

/**
 * Before old receipt cleanup, prove the original request and full reviewed task
 * once, then add only permanent fingerprint/material fields to its exact record.
 * Fresh writes use the same transient legacy-shaped evidence before compaction.
 * Caller copies this record into event.details.technicalReview and the matching
 * task.currentTechnicalReview atomically. Event sequence remains outside it.
 */
export function enrichTechnicalReviewRecord({ receipt, event, projectId } = {}) {
  check(text(projectId) && object(receipt) && object(event), 'missing_original_evidence');
  const requestId = receipt.requestId;
  check(text(requestId) && typeof receipt.digest === 'string' && SHA.test(receipt.digest),
    'receipt_identity', { requestId });
  let request, canonical;
  if (Object.hasOwn(receipt, 'requestCanonical')) {
    check(typeof receipt.requestCanonical === 'string', 'request_canonical_type', { requestId });
    canonical = receipt.requestCanonical;
    try { request = JSON.parse(canonical); }
    catch { invalid('request_canonical_json', { requestId }); }
    check(object(request) && legacyCanonicalJSON(request) === canonical, 'request_canonical_bytes', { requestId });
    if (Object.hasOwn(receipt, 'request')) check(same(receipt.request, request), 'two_request_representations', { requestId });
  } else {
    check(object(receipt.request), 'missing_original_request', { requestId });
    request = receipt.request;
    canonical = legacyCanonicalJSON(request);
  }
  check(hashText(canonical) === receipt.digest, 'request_digest_mismatch', { requestId });
  unknownKeys(request, ['projectId', 'operation', 'targetId', 'actor', 'expectedRevision',
    'assignmentId', 'assignmentGeneration', 'input'], requestId, 'request');
  check(object(request.input), 'request_input', { requestId });
  unknownKeys(request.input, ['decision', 'rationale', 'artifactRef'], requestId, 'request.input');
  check(object(receipt.result) && object(receipt.result.task), 'missing_reviewed_task', { requestId });
  const task = receipt.result.task, record = task.currentTechnicalReview;
  legacyReviewRecord(record);
  check(receipt.operation === 'technical_review' && request.operation === 'technical_review' &&
    request.projectId === projectId && task.projectId === projectId && record.projectId === projectId &&
    request.targetId === task.id && record.taskId === task.id && record.requestId === requestId &&
    receipt.result.requestId === requestId && receipt.at === record.reviewedAt &&
    request.expectedRevision === record.reviewedRevision && task.revision === record.committedRevision &&
    task.updatedAt === record.reviewedAt && object(request.actor) && same(record.reviewer, request.actor) &&
    request.input.decision === record.decision && request.input.rationale === record.rationale &&
    request.input.artifactRef === record.artifact.ref && request.assignmentId === record.assignmentId,
  'receipt_record_mismatch', { requestId, taskId: task.id });
  if (Object.hasOwn(request, 'assignmentGeneration')) {
    check(request.assignmentGeneration === record.assignmentGeneration, 'request_assignment_generation', { requestId });
  }
  check(isManualCriterion(task.acceptance?.criterion), 'manual_criterion', { requestId });
  assertManualCriterion(task.acceptance.criterion);
  assertIndependentReviewer(task.acceptance.criterion, record.reviewer.sessionUuid);
  pinIndependentReviewSubject(task.acceptance.criterion, record.subject);
  const bound = taskBinding(task);
  check(Object.entries(bound).every(([key, value]) => record[key] === value),
    'historical_subject_mismatch', { requestId, taskId: task.id });
  eventMatchesRecord(event, record, projectId);
  check(event.seq === receipt.result.eventSeq && object(event.details.technicalReview) &&
    same(event.details.technicalReview, record) && event.details.stateBefore === task.state,
  'event_record_mismatch', { requestId, taskId: task.id });
  for (const field of ['requestId', 'digest', 'requestDigest']) {
    if (Object.hasOwn(event, field)) check(event[field] === (field === 'requestId' ? requestId : receipt.digest),
      'event_request_fingerprint', { requestId, field });
  }
  const enriched = {
    ...clone(record), bindingVersion: 1, requestDigest: receipt.digest,
    requestAssignmentGeneration: Object.hasOwn(request, 'assignmentGeneration')
      ? { present: true, value: request.assignmentGeneration } : { present: false },
    ...material(task),
  };
  enrichedReviewRecord(enriched);
  check(legacyCanonicalJSON(reconstructedRequest(event, enriched)) === canonical,
    'original_request_not_reconstructible', { requestId });
  return enriched;
}

/** Every retained current review must have the same enriched permanent event. */
export function assertTechnicalReviewEventCoverage({ task, event, projectId } = {}) {
  check(object(task) && text(projectId) && task.projectId === projectId, 'coverage_task_identity');
  const record = task.currentTechnicalReview;
  if (record === undefined || record === null) return false;
  if (event === null || event === undefined) {
    fail('TECHNICAL_REVIEW_BINDING_MISSING', 'Migration cannot discard a retained technical review event.',
      { projectId, taskId: task.id, requestId: record.requestId, field: 'currentTechnicalReview' });
  }
  const authoritative = validateTechnicalReviewEvent({ event, projectId, requestId: record.requestId });
  check(authoritative.taskId === task.id && same(record, authoritative), 'current_review_coverage',
    { projectId, taskId: task.id, requestId: record.requestId });
  return true;
}

// Compare only the material retained on the task. This confers no authority
// and is not a substitute for event resolution or fresh evidence checks.
export function reviewMatchesTask(task, record) {
  return matchesBindings(task, record, taskBinding(task), material(task));
}

function matchesBindings(task, record, current, nowMaterial) {
  return positive(task.revision) && task.revision >= record.committedRevision &&
    Object.entries(current).every(([key, value]) => record[key] === value) &&
    Object.entries(nowMaterial).every(([key, value]) => record[key] === value);
}

/**
 * Resolve actual event evidence, never receipts or a replacement authority.
 * Caller retains finish holder/lease/question/dependency/run admission and M04's
 * fresh confined artifact/subject I/O. authorizeReview must explicitly return true.
 */
export function resolveTechnicalReviewEvent({ event, task, verification, projectId, authorizeReview } = {}) {
  let record;
  try {
    check(object(task) && text(projectId) && task.projectId === projectId, 'resolution_identity');
    const requestId = refId(verification?.ref);
    record = validateTechnicalReviewEvent({ event, projectId, requestId });
    check(record.taskId === task.id, 'resolution_identity', { requestId });
  } catch (error) {
    if (error?.code === 'TECHNICAL_REVIEW_BINDING_INVALID') {
      fail('VERIFICATION_RECORD_INVALID', 'A same-authority permanent technical review event is required.', error.details);
    }
    throw error;
  }
  assertManualCriterion(task.acceptance?.criterion);
  assertIndependentReviewer(task.acceptance.criterion, record.reviewer.sessionUuid);
  pinIndependentReviewSubject(task.acceptance.criterion, record.subject);
  requireValue(record.decision === 'accepted', 'EVIDENCE_UNVERIFIED',
    'A rejected technical review cannot establish the task criterion.');
  let current;
  try { current = taskBinding(task); }
  catch (error) {
    if (error?.code === 'TECHNICAL_REVIEW_BINDING_INVALID') {
      fail('VERIFICATION_STALE', 'The current assignment or run no longer matches the review.', error.details);
    }
    throw error;
  }
  const nowMaterial = material(task);
  requireValue(matchesBindings(task, record, current, nowMaterial) &&
    task.currentTechnicalReview?.ref === record.ref && same(task.currentTechnicalReview, record),
  'VERIFICATION_STALE',
  'The current review, criterion, assignment, run, resource, dependencies or questions changed after review.');
  requireValue(typeof authorizeReview === 'function', 'NOT_AUTHORIZED',
    'Current reviewer authority must be rechecked when consuming a review.');
  const input = { decision: record.decision, rationale: record.rationale,
    artifactRef: record.artifact.ref, consumeReviewRef: record.ref };
  requireValue(authorizeReview({ action: 'technical_review', task, input, actor: clone(record.reviewer) }) === true,
    'NOT_AUTHORIZED', 'The current policy did not admit the recorded reviewer.');
  return { reviewRecord: clone(record), reviewedTask: { projectId: record.projectId,
    id: record.taskId, revision: record.committedRevision, currentTechnicalReview: clone(record) } };
}
