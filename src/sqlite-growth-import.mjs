import { createHash } from 'node:crypto';
import { canonicalJson } from './canonical-json.mjs';
import { fail, ShiftError } from './errors.mjs';
import { buildShortReceipt, isShortReceiptLive, receiptExpiresAt } from './sqlite-short-receipt.mjs';
import { normalizeRetainedRolePolicyDelta, normalizeRolePolicyHeader } from './role-policy.mjs';
import {
  enrichTechnicalReviewRecord, validateTechnicalReviewEvent,
  assertTechnicalReviewEventCoverage,
} from './technical-review-binding.mjs';

const FORMATS = [
  'shift.sqlite-export.v1', 'shift.sqlite-export.v2',
  'shift.sqlite-export.v3', 'shift.sqlite-export.v4', 'shift.sqlite-export.v5',
];
const SHA = /^[0-9a-f]{64}$/;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const counter = value => Number.isSafeInteger(value) && value >= 0;
const canonical = value => canonicalJson(value, { maxBytes: Number.MAX_SAFE_INTEGER });
const same = (a, b) => canonical(a) === canonical(b);
const hash = text => createHash('sha256').update(text, 'utf8').digest('hex');
const nativeRevision = value => typeof value === 'string' && /^-?\d+$/.test(value);
const id = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 200;

/**
 * A retained assignment must be one that some ownership operation can still
 * address and end: its generation equals the task's, the task generation is
 * not exhausted, and its ID is either absent/null (ended by takeover, cancel or reopen
 * with a null observation) or an ID a caller can supply (1-200 units, not
 * blank). Native transitions never write anything else; only an import can.
 * Returns null, or a short reason for the import error.
 */
export function retainedAssignmentDefect(task) {
  const assignment = task?.assignment;
  if (assignment == null) return null;
  if (!record(assignment)) return 'the assignment is not an object';
  if (assignment.generation !== task.assignmentGeneration)
    return 'the assignment generation differs from the task assignment generation';
  if (task.assignmentGeneration === Number.MAX_SAFE_INTEGER)
    return 'the assigned task generation is exhausted';
  if (Object.hasOwn(assignment, 'id') && assignment.id !== null && !id(assignment.id))
    return 'the assignment ID is neither null nor a nonblank string of at most 200 characters';
  return null;
}

function context(error, checkBudget) {
  if (typeof error !== 'function' || (checkBudget !== undefined && typeof checkBudget !== 'function')) {
    fail('INVALID_INPUT', 'Import error and budget callbacks must be functions.');
  }
  return {
    error, budget: checkBudget ?? (() => {}),
    reject(code, message, details) { throw error(code, message, details); },
    require(condition, field, message, details = {}) {
      if (!condition) this.reject('LEGACY_EXPORT_INVALID', message, { field, ...details });
    },
    evidence(condition, requestId, seq, message) {
      if (!condition) this.reject('MIGRATION_EVIDENCE_MISSING', message, { requestId, seq });
    },
    call(operation) {
      try { return operation(); }
      catch (cause) {
        if (cause instanceof ShiftError && error !== fail) throw error(cause.code, cause.message, cause.details);
        throw cause;
      }
    },
  };
}

/** Detached JSON with field-specific Unicode refusal; unknown history stays exact. */
function copyJson(value, field, c) {
  const holder = {}, active = new Set();
  const stack = [{ value, field, parent: holder, key: 'value' }];
  while (stack.length) {
    c.budget();
    const frame = stack.pop();
    if (frame.exit) { active.delete(frame.value); continue; }
    const item = frame.value;
    let copied = item;
    if (typeof item === 'string') {
      c.require(item.isWellFormed(), frame.field, 'Unpaired UTF-16 surrogates cannot be migrated to UTF-8.');
    } else if (typeof item === 'number') {
      c.require(Number.isFinite(item), frame.field, 'Stored JSON numbers must be finite.');
    } else if (item !== null && typeof item !== 'boolean') {
      c.require(typeof item === 'object' && !active.has(item), frame.field, 'Stored values must be acyclic JSON.');
      const array = Array.isArray(item);
      c.require(array || Object.prototype.toString.call(item) === '[object Object]',
        frame.field, 'Stored values must be JSON records or arrays.');
      copied = array ? [] : {};
      active.add(item);
      stack.push({ value: item, exit: true });
      const keys = array ? Array.from({ length: item.length }, (_, index) => index) : Object.keys(item);
      for (let index = keys.length - 1; index >= 0; index--) {
        const key = keys[index];
        const childField = frame.field + '[' + JSON.stringify(key) + ']';
        if (!array) c.require(key.isWellFormed(), childField, 'A stored JSON key contains an unpaired UTF-16 surrogate.');
        stack.push({ value: item[key], field: childField, parent: copied, key });
      }
    }
    Object.defineProperty(frame.parent, frame.key, {
      value: copied, enumerable: true, writable: true, configurable: true,
    });
  }
  return holder.value;
}

function utc(value, field, c) {
  c.require(typeof value === 'string' && Number.isFinite(Date.parse(value)) &&
    new Date(Date.parse(value)).toISOString() === value, field, 'Use an exact ISO UTC timestamp.');
  return Date.parse(value);
}

function originalReceipt(receipt, projectId, c, field) {
  c.require(record(receipt) && id(receipt.requestId) && SHA.test(receipt.digest ?? '') &&
    id(receipt.operation) && record(receipt.result), field, 'An original receipt identity and result are required.');
  let request, bytes;
  if (Object.hasOwn(receipt, 'requestCanonical')) {
    c.require(typeof receipt.requestCanonical === 'string', field + '.requestCanonical',
      'Original canonical request bytes must be a string.');
    bytes = receipt.requestCanonical;
    try { request = JSON.parse(bytes); }
    catch { c.reject('LEGACY_EXPORT_INVALID', 'Original canonical request JSON is invalid.',
      { field: field + '.requestCanonical', requestId: receipt.requestId }); }
    request = copyJson(request, field + '.requestCanonical(JSON)', c);
    if (Object.hasOwn(receipt, 'request')) {
      c.require(same(request, receipt.request), field + '.request', 'The two original request representations differ.',
        { requestId: receipt.requestId });
    }
  } else {
    c.evidence(record(receipt.request), receipt.requestId, receipt.result.eventSeq ?? null,
      'The original request bytes or JSON are missing.');
    request = receipt.request;
    // Shared serializer has the historical lexical UTF-16 ordering. This is
    // verification of a request-only legacy receipt, never a new identity.
    bytes = canonical(request);
  }
  c.require(record(request) && request.projectId === projectId && request.operation === receipt.operation &&
    record(request.actor) && id(request.actor.sessionUuid), field + '.request',
  'The original project, operation and actor must match the receipt.', { requestId: receipt.requestId });
  c.evidence(hash(bytes) === receipt.digest, receipt.requestId, receipt.result.eventSeq ?? null,
    'The original request digest cannot be established without changing its identity.');
  c.require(receipt.result.requestId === receipt.requestId, field + '.result.requestId',
    'The original result must retain its request ID.');
  utc(receipt.at, field + '.at', c);
  return { request, bytes };
}

function subject(event, projectId, c, field) {
  c.require(record(event) && event.projectId === projectId && positive(event.seq) &&
    id(event.id) && id(event.action) && positive(event.afterRevision) &&
    record(event.actor) && id(event.actor.sessionUuid), field, 'A complete permanent event identity is required.');
  c.evidence(record(event.details) && id(event.details.requestId), event.details?.requestId ?? null, event.seq,
    'The permanent event has no original request ID.');
  utc(event.at, field + '.at', c);
  if (event.subjectKind === 'role_policy') {
    c.require(event.taskId === null && event.action === 'role_policy_update', field,
      'A role-policy event must retain its non-task subject.');
    return { kind: 'role_policy', id: projectId };
  }
  c.require((event.subjectKind === undefined || event.subjectKind === 'task') && id(event.taskId) &&
    event.action !== 'role_policy_update', field, 'The event task subject is invalid.');
  return { kind: 'task', id: event.taskId };
}

function verifiedOriginal(receipt, event, projectId, c, field) {
  const { request } = originalReceipt(receipt, projectId, c, field);
  const response = receipt.result, policy = receipt.operation === 'role_policy_update';
  const task = response.task;
  const target = policy ? { kind: 'role_policy', id: projectId }
    : { kind: 'task', id: task?.id ?? response.target?.id ?? request.targetId };
  const revision = policy ? response.header?.revision ?? response.policyRevision ?? response.revision
    : task?.revision ?? response.revision;
  c.require(positive(revision) && id(target.id), field + '.result', 'An original target revision is required.');
  if (policy) {
    c.require(response.projectId === projectId && !Object.hasOwn(response, 'task') &&
      !['targetId', 'taskId', 'assignmentId', 'assignmentGeneration', 'expectedRevision']
        .some(key => Object.hasOwn(request, key)), field, 'A role-policy receipt cannot acquire task identity.');
  } else {
    c.require((record(task) ? task.projectId === projectId : response.target?.kind === 'task') &&
      (request.targetId === target.id || (receipt.operation === 'create' && request.targetId === null)),
    field, 'The original request and result task identities differ.');
  }
  if (event !== null && event !== undefined) {
    const eventTarget = subject(event, projectId, c, 'event');
    c.evidence(event.details.requestId === receipt.requestId && response.eventSeq === event.seq &&
      same(target, eventTarget) && event.afterRevision === revision && event.at === receipt.at &&
      same(event.actor, request.actor), receipt.requestId, event.seq,
    'The original receipt does not match its permanent event.');
    for (const key of ['requestId', 'digest', 'requestDigest']) {
      if (Object.hasOwn(event, key)) c.require(event[key] === (key === 'requestId' ? receipt.requestId : receipt.digest),
        'event.' + key, 'An optional event fingerprint contradicts its original receipt.');
    }
  } else {
    c.require(receipt.operation === 'renew' && response.eventSeq === null, field,
      'Only an explicitly eventless renewal can omit its event.');
  }

  return { request, target, revision };
}

function compactOriginal(receipt, event, projectId, c, field, verified) {
  const { request, target, revision } = verified ?? verifiedOriginal(receipt, event, projectId, c, field);
  const response = receipt.result, task = response.task, policy = receipt.operation === 'role_policy_update';
  const result = {};
  // Already compact operation results are accepted without inventing snapshots.
  const scalarNames = ['status', 'state', 'assignmentId', 'assignmentGeneration', 'renewalNumber', 'expiresAt',
    'commentId', 'questionId', 'runId', 'reviewRef', 'decision', 'policyRevision', 'changedCount',
    'removedCount', 'roleCount', 'continued', 'preparation', 'grantId', 'commandDigest', 'attemptId'];
  for (const key of scalarNames) if (Object.hasOwn(response, key)) result[key] = response[key];
  const put = (key, value) => {
    if (value === undefined || value === null) return;
    if (Object.hasOwn(result, key)) c.require(same(result[key], value), field + '.result.' + key,
      'A minimal result contradicts its original snapshot.');
    result[key] = value;
  };
  if (policy) {
    put('policyRevision', response.header?.revision);
    put('roleCount', response.header?.roleCount);
    if (Array.isArray(response.changed)) put('changedCount', response.changed.length);
    if (Array.isArray(response.removed)) put('removedCount', response.removed.length);
  } else if (record(task)) {
    put('state', task.state);
    if (['claim', 'renew', 'reassign', 'transfer', 'takeover', 'release'].includes(receipt.operation)) {
      put('assignmentId', task.assignment?.id);
      put('assignmentGeneration', task.assignment?.generation ?? task.assignmentGeneration);
      put('renewalNumber', task.assignment?.renewalNumber);
      put('expiresAt', task.assignment?.expiresAt);
    }
    if (receipt.operation === 'launch') {
      const grant = task.run?.launchGrant ?? task.run;
      put('runId', task.run?.runId);
      put('grantId', grant?.grantId);
      put('commandDigest', grant?.commandDigest);
      put('attemptId', grant?.attemptId);
      put('assignmentId', grant?.assignmentId);
    } else if (['wait', 'resume', 'release', 'finish', 'technical_review'].includes(receipt.operation)) {
      put('runId', task.run?.runId);
    }
    if (receipt.operation === 'technical_review') {
      put('reviewRef', task.currentTechnicalReview?.ref);
      put('decision', task.currentTechnicalReview?.decision);
    }
  }
  if (event?.details) {
    const fields = receipt.operation === 'comment' ? ['commentId']
      : ['question_read', 'question_resolve'].includes(receipt.operation) ? ['questionId']
      : receipt.operation === 'claim' ? ['continued', 'preparation']
      : receipt.operation === 'launch' ? ['runId', 'grantId', 'commandDigest']
      : receipt.operation === 'author_acceptance' ? ['decision'] : [];
    for (const key of fields) put(key, event.details[key]);
  }
  return c.call(() => buildShortReceipt({
    requestId: receipt.requestId, digest: receipt.digest, operation: receipt.operation,
    actorId: request.actor.sessionUuid, projectId, target, at: receipt.at,
    revision, eventSeq: event?.seq ?? null, result,
  }));
}

/**
 * Compact a fresh transient Store result or an original legacy receipt.
 * Never look at today's task, rewrite identity or retain body/snapshot data.
 * The caller can reserve event-sequence width in its normal prepare step.
 */
export function shortReceiptFromLegacy({ receipt, event, projectId, error = fail, checkBudget } = {}) {
  const c = context(error, checkBudget);
  c.require(id(projectId) && projectId.isWellFormed(), 'projectId', 'A matching project ID is required.');
  const original = copyJson({ receipt, event: event ?? null }, 'input', c);
  return compactOriginal(original.receipt, original.event, projectId, c, 'receipt');
}

function checkedPolicy(policy, projectId, c) {
  c.require(record(policy) && policy.projectId === projectId && Array.isArray(policy.roles),
    'rolePolicy', 'A complete matching role-policy snapshot is required.');
  const header = c.call(() => normalizeRolePolicyHeader(policy.header, { projectId }));
  c.require(same(header, policy.header), 'rolePolicy.header', 'The policy header must retain its normalized fields.');
  const roles = new Map();
  for (const value of policy.roles) {
    c.budget();
    const normalized = c.call(() => normalizeRetainedRolePolicyDelta({ upsert: [value] }).upsert[0]);
    c.require(same(normalized, value) && !roles.has(value.id), 'rolePolicy.roles',
      'A policy role is incomplete or duplicates an identity.');
    roles.set(value.id, value);
  }
  c.require(roles.size === (header?.roleCount ?? 0), 'rolePolicy.header.roleCount',
    'The policy catalogue count differs from its header.');
  return { header, roles };
}

function advancePolicy(receipt, event, history, c) {
  const request = Object.hasOwn(receipt, 'requestCanonical') ? JSON.parse(receipt.requestCanonical) : receipt.request;
  const result = receipt.result, before = history.header?.revision ?? null;
  c.require(request.expectedPolicyRevision === before && event.beforeRevision === before &&
    event.afterRevision === (before ?? 0) + 1, 'rolePolicy.history', 'The policy revision chain is inconsistent.');
  const delta = c.call(() => normalizeRetainedRolePolicyDelta(request.input));
  const removed = delta.remove.filter(key => history.roles.has(key));
  const added = delta.upsert.filter(role => !history.roles.has(role.id)).length;
  const expected = {
    revision: event.afterRevision,
    roleCount: history.roles.size + added - removed.length,
    coordinatorSessionUuids: delta.coordinatorSessionUuids ?? history.header?.coordinatorSessionUuids ?? [],
    preparationClaimRoleIds: delta.preparationClaimRoleIds ?? history.header?.preparationClaimRoleIds ?? [],
  };
  c.require(Array.isArray(result.changed) && Array.isArray(result.removed) &&
    Array.isArray(event.details.changedRoleIds) && Array.isArray(event.details.removedRoleIds) &&
    same(result.changed, delta.upsert) && same(result.removed, removed) &&
    same(event.details.changedRoleIds, delta.upsert.map(role => role.id)) &&
    same(event.details.removedRoleIds, removed) && same(result.header, expected),
  'rolePolicy.history', 'The policy event and result do not preserve the original delta.');
  for (const role of delta.upsert) { c.budget(); history.roles.set(role.id, role); }
  for (const key of removed) { c.budget(); history.roles.delete(key); }
  history.header = expected;
}

/**
 * Pure preparation for a NEW schema-7 destination. The caller owns all SQL,
 * target creation and the import transaction. No wall clock or filesystem I/O.
 */
export function prepareGrowthImport(data, { projectId, nowUtc, error = fail, checkBudget } = {}) {
  const c = context(error, checkBudget);
  c.require(id(projectId) && projectId.isWellFormed(), 'projectId', 'A matching project ID is required.');
  utc(nowUtc, 'nowUtc', c);
  const source = copyJson(data, 'data', c);
  c.require(record(source) && FORMATS.includes(source.format) && source.projectId === projectId,
    'data', 'Import requires a matching complete portable v1, v2, v3, v4 or v5 document.');
  const modern = source.format === FORMATS[2] || source.format === FORMATS[3] || source.format === FORMATS[4];
  c.require(Array.isArray(source.tasks) && Array.isArray(source.resources) && record(source.ledger) &&
    counter(source.ledger.seq) && nativeRevision(source.ledger.nativeRevision) &&
    Array.isArray(source.events) && Array.isArray(source.receipts), 'data', 'The full snapshot and history are required.');
  const taskIds = new Set(), taskEntries = new Map(), resourceIds = new Set();
  for (const entry of source.tasks) {
    c.budget();
    c.require(record(entry) && record(entry.task) && id(entry.task.id) && !taskIds.has(entry.task.id) &&
      entry.task.projectId === projectId && positive(entry.task.revision) &&
      counter(entry.task.assignmentGeneration) && (entry.task.assignment == null ||
        (record(entry.task.assignment) && counter(entry.task.assignment.generation))) &&
      nativeRevision(entry.nativeRevision), 'tasks', 'A task identity, revision or native counter is invalid.');
    if (record(entry.task.assignment)) {
      const assignment = entry.task.assignment;
      const defect = retainedAssignmentDefect(entry.task);
      c.require(defect === null, 'tasks[' + JSON.stringify(entry.task.id) + '].assignment',
        'A retained assignment that no operation could end cannot be imported: ' + defect + '.',
        { taskId: entry.task.id });
      if (!modern && !Object.hasOwn(assignment, 'renewalNumber')) assignment.renewalNumber = 0;
      c.require(Object.hasOwn(assignment, 'renewalNumber') && counter(assignment.renewalNumber),
        'tasks[' + JSON.stringify(entry.task.id) + '].assignment.renewalNumber',
        'A retained assignment must have a known nonnegative safe renewal number.');
    }
    taskIds.add(entry.task.id); taskEntries.set(entry.task.id, entry);
  }
  for (const entry of source.resources) {
    c.budget();
    c.require(record(entry) && id(entry.resourceId) && !resourceIds.has(entry.resourceId) &&
      record(entry.record) && entry.record.resourceId === entry.resourceId &&
      nativeRevision(entry.nativeRevision), 'resources', 'A resource identity or native counter is invalid.');
    resourceIds.add(entry.resourceId);
  }
  if (source.format === FORMATS[0]) c.require(!Object.hasOwn(source, 'rolePolicy'),
    'rolePolicy', 'Portable v1 cannot silently carry role-policy data.');
  const rolePolicy = source.format === FORMATS[0] ? { projectId, header: null, roles: [] } : source.rolePolicy;
  if (![FORMATS[3], FORMATS[4]].includes(source.format) && record(rolePolicy?.header)) {
    c.require(!Object.hasOwn(rolePolicy.header, 'projectOwner'), 'rolePolicy.header.projectOwner',
      'Legacy portable formats cannot carry a project-owner header field.');
  }
  const policy = checkedPolicy(rolePolicy, projectId, c);
  c.require(source.events.length === source.ledger.seq, 'events', 'Permanent history must reach the ledger sequence.');

  const rawReceipts = new Map(), fingerprints = new Map(), bySeq = new Map();
  for (const receipt of source.receipts) {
    c.budget();
    c.require(record(receipt) && id(receipt.requestId) && !rawReceipts.has(receipt.requestId),
      'receipts', 'A receipt identity is missing or repeated.');
    // A format boundary cannot be bypassed by expiry filtering or by stripping
    // the new field before an old destination sees the original evidence.
    if (source.format !== FORMATS[4]) {
      c.require(!Object.hasOwn(receipt, 'projectOwner'),
        'receipts[' + JSON.stringify(receipt.requestId) + '].projectOwner',
        'Legacy portable receipt formats cannot carry project-owner evidence.');
    }
    rawReceipts.set(receipt.requestId, receipt);
  }
  if (modern) {
    c.require(Array.isArray(source.requestEvents),
      'data', 'Portable v3/v4/v5 requires permanent request fingerprints.');
    for (const value of source.requestEvents) {
      c.budget();
      c.require(record(value) && id(value.requestId) && SHA.test(value.digest ?? '') &&
        id(value.operation) && id(value.actorId) && positive(value.eventSeq) &&
        !fingerprints.has(value.requestId) && !bySeq.has(value.eventSeq), 'requestEvents',
      'A permanent request fingerprint is invalid or repeated.');
      utc(value.at, 'requestEvents.at', c);
      fingerprints.set(value.requestId, value); bySeq.set(value.eventSeq, value);
    }
  }

  const events = [], receipts = [], eventByRequest = new Map();
  const latestRevisions = new Map(), history = { header: null, roles: new Map() };
  let latestPolicyRevision = null;
  for (let index = 0; index < source.events.length; index++) {
    c.budget();
    const event = source.events[index], target = subject(event, projectId, c, 'events[' + index + ']');
    const requestId = event.details.requestId;
    c.require(event.seq === index + 1 && !eventByRequest.has(requestId), 'events',
      'Permanent event sequence has a gap or repeats a request.');
    c.require(target.kind === 'role_policy' ? source.format !== FORMATS[0] : taskIds.has(target.id),
      'events', 'An event names an unavailable subject.');
    let fingerprint, short;
    if (modern) {
      fingerprint = fingerprints.get(requestId);
      c.evidence(fingerprint && fingerprint.eventSeq === event.seq && fingerprint.at === event.at &&
        fingerprint.actorId === event.actor.sessionUuid, requestId, event.seq,
      'The permanent event has no matching original request fingerprint.');
      c.require((target.kind === 'role_policy') === (fingerprint.operation === 'role_policy_update') &&
        (event.action === 'technical_review') === (fingerprint.operation === 'technical_review'),
        'requestEvents.operation', 'The permanent request and event subjects disagree.');
      for (const key of ['requestId', 'digest', 'requestDigest']) {
        if (Object.hasOwn(event, key)) c.require(event[key] === (key === 'requestId' ? requestId : fingerprint.digest),
          'event.' + key, 'An optional event fingerprint contradicts its journal record.');
      }
    } else {
      const receipt = rawReceipts.get(requestId);
      c.evidence(receipt !== undefined, requestId, event.seq, 'An original permanent-event receipt is missing.');
      const field = 'receipts[' + requestId + ']';
      const verified = verifiedOriginal(receipt, event, projectId, c, field);
      c.require((event.action === 'technical_review') === (receipt.operation === 'technical_review'),
        field + '.operation', 'A technical review event must retain its original review operation.');
      fingerprint = { digest: receipt.digest, operation: receipt.operation, actorId: verified.request.actor.sessionUuid };
      if (target.kind === 'role_policy') advancePolicy(receipt, event, history, c);
      if (receipt.operation === 'technical_review') {
        // Only the review record is enriched, in its existing permanent event.
        // No new event, revision, receipt identity or separate authority is created.
        const enriched = c.call(() => enrichTechnicalReviewRecord({ receipt, event, projectId }));
        event.details.technicalReview = enriched;
        const entry = taskEntries.get(target.id);
        if (entry.task.currentTechnicalReview?.requestId === requestId) {
          c.require(same(entry.task.currentTechnicalReview, receipt.result.task.currentTechnicalReview),
            'tasks.currentTechnicalReview', 'The current review differs from its original event record.');
          entry.task.currentTechnicalReview = copyJson(enriched, 'technicalReview', c);
        }
      }
      const lifetime = c.call(() => ({ at: receipt.at, expiresAt: receiptExpiresAt(receipt.at) }));
      if (c.call(() => isShortReceiptLive(lifetime, nowUtc))) {
        short = compactOriginal(receipt, event, projectId, c, field, verified);
        receipts.push(short);
      }
      rawReceipts.delete(requestId);
    }
    const prepared = { event, requestId, digest: fingerprint.digest,
      operation: fingerprint.operation, actorId: fingerprint.actorId };
    events.push(prepared); eventByRequest.set(requestId, prepared);
    if (target.kind === 'task') {
      // Retain forward gaps from older partial histories. A backwards
      // transition or an internally inconsistent pair is never replayable.
      const prior = latestRevisions.get(target.id) ?? 0;
      c.require(event.afterRevision > prior &&
        (event.beforeRevision == null || (counter(event.beforeRevision) && event.beforeRevision === event.afterRevision - 1)),
      'events[' + index + '].afterRevision', 'The task revision transition is inconsistent.', { taskId: target.id });
      latestRevisions.set(target.id, event.afterRevision);
    } else latestPolicyRevision = event.afterRevision;
  }

  if (!modern) {
    for (const [requestId, receipt] of rawReceipts) c.evidence(false, requestId, receipt.result?.eventSeq ?? null,
      'A legacy receipt has no provable permanent event.');
    c.require(same(policy.header, history.header) && policy.roles.size === history.roles.size,
      'rolePolicy', 'Current policy differs from its retained history.');
    for (const [key, role] of policy.roles) {
      c.budget();
      c.require(history.roles.has(key) && same(role, history.roles.get(key)), 'rolePolicy.roles',
        'A current role differs from its final retained policy result.');
    }
  } else {
    for (const value of fingerprints.values()) c.evidence(eventByRequest.has(value.requestId),
      value.requestId, value.eventSeq, 'A permanent request fingerprint has no matching event.');
    for (const receipt of rawReceipts.values()) {
      c.budget();
      const { expiresAt, ...input } = receipt;
      const short = c.call(() => buildShortReceipt(input));
      c.require(receipt.projectId === projectId && expiresAt === short.expiresAt &&
        (short.target.kind === 'task' ? taskIds.has(short.target.id)
          : short.target.kind === 'role_policy' && short.target.id === projectId),
      'receipts', 'A short receipt has a different project, target or lifetime.');
      const linked = eventByRequest.get(short.requestId);
      if (short.eventSeq === null) {
        c.require(short.operation === 'renew' && short.target.kind === 'task' && !linked,
          'receipts', 'Only eventless renewals can omit a permanent request event.');
      } else {
        c.evidence(linked && linked.event.seq === short.eventSeq && linked.digest === short.digest &&
          linked.operation === short.operation && linked.actorId === short.actorId &&
          linked.event.at === short.at && linked.event.afterRevision === short.revision &&
          same(subject(linked.event, projectId, c, 'event'), short.target),
        short.requestId, short.eventSeq, 'A short receipt differs from its permanent request event.');
        if (Object.hasOwn(short, 'projectOwner')) {
          const owner = short.projectOwner, audit = linked.event.details.projectOwner;
          c.evidence(record(audit) && owner.ownerId === audit.ownerId &&
            owner.ownerBindingRevision === audit.ownerBindingRevision &&
            owner.proofDigest === audit.proofDigest &&
            owner.expectedPolicyRevision === audit.policyRevision &&
            owner.grantId === (Object.hasOwn(audit, 'grantId') ? audit.grantId : null),
          short.requestId, short.eventSeq,
          'A short receipt owner projection differs from its permanent event audit.');
        }
      }
      if (c.call(() => isShortReceiptLive(short, nowUtc))) receipts.push(short);
    }
    for (const linked of events) if (linked.operation === 'technical_review') c.call(() =>
      validateTechnicalReviewEvent({ event: linked.event, projectId, requestId: linked.requestId, digest: linked.digest }));
    c.require((policy.header?.revision ?? null) === latestPolicyRevision, 'rolePolicy.header',
      'The current policy revision differs from its final permanent event.');
  }
  for (const entry of source.tasks) {
    c.budget();
    c.require(entry.task.revision === latestRevisions.get(entry.task.id), 'tasks.revision',
      'A current task revision differs from its final permanent event.');
    c.call(() => assertTechnicalReviewEventCoverage({
      task: entry.task, event: eventByRequest.get(entry.task.currentTechnicalReview?.requestId)?.event, projectId,
    }));
  }
  return { tasks: source.tasks, resources: source.resources, ledger: source.ledger, rolePolicy,
    events, receipts };
}
