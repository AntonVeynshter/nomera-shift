import { hasProjectOwnerAdministrativeContext } from './project-owner-store.mjs';
import { fail } from './errors.mjs';
import { needsFinalReleaseInspection } from './roles.mjs';
import { StoreError } from './store.mjs';
import { canonicalJson } from './canonical-json.mjs';
import { selectArtifactScope } from './artifacts.mjs';
import { independentReviewPolicy, isManualReviewer } from './manual-review-policy.mjs';

// These domain refusals occur before the requested task/role change or verification
// is published. Unknown backend/caller failures and indeterminate commits are
// deliberately excluded; a known receipt always takes precedence at the caller.
const DEFINITE_TASK_REFUSALS = new Set([
  'INVALID_INPUT', 'INVALID_ACTOR', 'TASK_OPERATION_INPUT_INVALID',
  'REVISION_REQUIRED', 'REVISION_CONFLICT', 'STALE_ASSIGNMENT', 'RENEWAL_CONFLICT',
  'REVISION_EXHAUSTED', 'EVENT_SEQUENCE_EXHAUSTED',
  'ASSIGNMENT_EXPIRED', 'ASSIGNMENT_EXPIRY_UNKNOWN', 'ASSIGNMENT_NOT_EXPIRED', 'ASSIGNMENT_HOLDER_UNKNOWN',
  'ALREADY_ASSIGNED', 'NOT_AUTHORIZED', 'NOT_CURRENT_HOLDER', 'DIRECTIVE_STOP',
  'TASK_NOT_FOUND', 'TASK_EXISTS', 'TASK_FINALIZED', 'TASK_BLOCKED',
  'TASK_NOT_IN_PROGRESS', 'NOT_CLAIMABLE', 'NOT_REOPENABLE', 'REOPEN_REQUIRED',
  'ROLE_NOT_FOUND', 'ROLE_NOT_CONFIGURED', 'ROLE_BUSY', 'ROLE_RESOURCE_MISMATCH', 'ROLE_OCCUPANCY_UNKNOWN',
  'INVALID_ROLE_POLICY', 'INVALID_ROLE_REGISTRY', 'ROLE_POLICY_INPUT_INVALID',
  'ROLE_POLICY_REVISION_REQUIRED', 'ROLE_POLICY_REVISION_CONFLICT',
  'ROLE_POLICY_ALREADY_INITIALIZED', 'ROLE_POLICY_SEED_REQUIRED',
  'PROJECT_OWNER_INPUT_INVALID', 'PROJECT_OWNER_PROOF_MISMATCH',
  'PROJECT_OWNER_KEY_INVALID', 'PROJECT_OWNER_SIGNATURE_INVALID',
  'PROJECT_OWNER_BINDING_INACTIVE', 'PROJECT_OWNER_NOT_YET_VALID', 'PROJECT_OWNER_EXPIRED',
  'PROJECT_OWNER_GRANT_INACTIVE', 'PROJECT_OWNER_GRANT_MISMATCH', 'PROJECT_OWNER_STATE_INVALID',
  'PROJECT_OWNER_ALREADY_CONFIGURED', 'PROJECT_OWNER_BOOTSTRAP_NOT_CONFIGURED', 'PROJECT_OWNER_NOT_CONFIGURED',
  'PROJECT_OWNER_GRANT_EXISTS', 'PROJECT_OWNER_GRANT_NOT_FOUND', 'PROJECT_OWNER_GRANT_REVISION_CONFLICT',
  'LAUNCH_NOT_CONFIGURED', 'RESOURCE_REQUIRED', 'COMMAND_NOT_APPROVED',
  'DEPENDENCY_CYCLE', 'DEPENDENCY_BLOCKED', 'RESOURCE_BUSY', 'RESOURCE_STATE_CONFLICT',
  'RESOURCE_ALREADY_BOUND', 'RESOURCE_MISMATCH', 'RUN_CONFLICT',
  'RUN_REQUIRED', 'RUN_MISMATCH', 'RUN_NOT_COMPLETED', 'RUN_RECONCILIATION_REQUIRED',
  'PREPARATION_NOT_AVAILABLE', 'OPEN_QUESTIONS', 'QUESTION_NOT_FOUND', 'QUESTION_RESOLVED',
  'HISTORY_FIELD_UNAVAILABLE',
  'ALREADY_VERIFIED', 'AUTHOR_ACCEPTANCE_NOT_READY', 'EVIDENCE_REQUIRED', 'EVIDENCE_UNVERIFIED',
  'VERIFICATION_REF_REQUIRED', 'VERIFICATION_RECORD_INVALID', 'VERIFICATION_STALE',
  'UNSUPPORTED_CRITERION', 'INVALID_MANUAL_CRITERION', 'INVALID_MANUAL_REVIEW_POLICY',
  'INVALID_INDEPENDENT_REVIEW',
  'REVIEW_AUTHOR_CONFLICT', 'REVIEW_SUBJECT_MISMATCH',
  'ARTIFACT_CRITERION_INVALID', 'ARTIFACT_PATH_INVALID', 'ARTIFACT_OUTSIDE_ROOTS',
  'ARTIFACT_NOT_FILE', 'ARTIFACT_CHANGED', 'ARTIFACT_HASH_MISMATCH',
  'DEPLOYMENT_CRITERION_INVALID', 'DEPLOYMENT_BINDING_MISMATCH', 'DEPLOYMENT_FILES_MISMATCH',
]);

export function isDefiniteTaskRefusal(error) {
  // Only genuine Store refusals below establish a pre-commit rejection;
  // runner/caller errors with these codes can follow an actual effect.
  return (error?.name === 'ShiftError' || error?.name === 'StoreError' || error?.name === 'RoleError') &&
    error.details?.indeterminate !== true && (DEFINITE_TASK_REFUSALS.has(error.code) ||
      (error instanceof StoreError &&
        (error.code === 'RUN_IDENTITY_MISMATCH' || error.code === 'RENEWAL_NUMBER_EXHAUSTED' ||
          error.code === 'ASSIGNMENT_GENERATION_EXHAUSTED' || error.code === 'REQUEST_ID_CONFLICT')));
}

// Shared M13 operation data and one domain-call adapter. Store owns transitions.
// The outer adapters own project/actor binding, argument tokenization and deadlines.
const INPUT_BYTES = 65536;
const has = (object, key) => Object.hasOwn(object, key);
const text = (units, { nonblank = false, trimmed = false } = {}) => ({
  type: 'string', maxLength: units, 'x-shift-maxUtf16Units': units,
  description: 'At most ' + units + ' UTF-16 code units; preserve the supplied string.',
  ...(nonblank ? { minLength: 1, pattern: '\\S' } : {}),
  ...(trimmed ? { 'x-shift-noSurroundingWhitespace': true } : {}),
});
const id = text(200, { nonblank: true });
const reason = text(10000, { nonblank: true });
const decision = { type: 'string', enum: ['accepted', 'rejected'] };
const recipientActor = {
  type: 'object', additionalProperties: false, required: ['sessionUuid', 'name'],
  properties: {
    sessionUuid: { ...text(200, { nonblank: true }),
      pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' },
    name: text(200, { nonblank: true }),
    role: { anyOf: [text(200, { nonblank: true }), { type: 'null' }] },
  },
};
const revision = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const generation = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const assignment = { anyOf: [id, { type: 'null' }],
  description: 'Observed assigned ID, or explicit null for unassigned. Preserve absent generation for historical replay; Store requires it before a fresh ownership change.' };
const changes = {
  type: 'object', minProperties: 1, additionalProperties: false,
  properties: {
    title: text(10000, { nonblank: true }),
    source: text(10000),
    priority: { type: 'integer', minimum: 0, maximum: 4 },
    criterion: { anyOf: [{ type: 'string' }, { type: 'object', additionalProperties: true }],
      description: 'JSON criterion operand; M04 owns its semantic validation.' },
    dependencies: { type: 'array', items: id, uniqueItems: true },
    blocker: { anyOf: [reason, { type: 'null' }] },
    next: text(10000),
    role: { anyOf: [text(200, { nonblank: true, trimmed: true }), { type: 'null' }] },
    resource: { anyOf: [{ ...text(128, { nonblank: true }),
      pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$(?![\\s\\S])' }, { type: 'null' }] },
  },
};
const common = { taskId: id, requestId: id, expectedRevision: revision,
  assignmentId: assignment, assignmentGeneration: generation };
const ownerContextProperties = {
  ownerProof: { type: 'object', additionalProperties: true,
    description: 'Optional original owner proof. Store verifies authority; preserve this exact JSON for replay.' },
  expectedPolicyRevision: { anyOf: [revision, { type: 'null' }],
    description: 'Original observed policy revision. Never replace it with the current revision on retry.' },
};
const ownerContextFlags = { 'owner-proof': 'ownerProof', 'policy-revision': 'expectedPolicyRevision' };
const pairedFence = [
  { if: { required: ['assignmentGeneration'] }, then: { required: ['assignmentId'] } },
];
const editConditions = [
  { if: { properties: { changes: { anyOf: [{ required: ['role'] }, { required: ['resource'] }] } },
      required: ['changes'] },
    then: { required: ['assignmentId'] } },
  { if: { properties: { changes: { properties: { blocker: { type: 'null' } }, required: ['blocker'] } },
      required: ['changes'] },
    then: { required: ['reason'] } },
];
const commonFlags = {
  'request-id': 'requestId', revision: 'expectedRevision',
  assignment: 'assignmentId', generation: 'assignmentGeneration',
};
function descriptor(action, toolName, payload, required, {
  assigned = false, edit = false, method, inputFields, cliFields, cliBooleans = [], observeContext = false, creates = false,
} = {}) {
  const properties = { ...(creates ? { requestId: id } : common), ...ownerContextProperties, ...payload,
    ...(action === 'takeover' ? { assignmentId: {
      description: 'Observed string ID or { "missing": true } for an assigned record without an ID. Never unassigned.',
      anyOf: [id, { type: 'object', additionalProperties: false, required: ['missing'],
        properties: { missing: { type: 'boolean', enum: [true] } } }],
    } } : assigned ? { assignmentId: id } : {}) };
  return {
    action,
    service: { method, changes: edit, ...(creates ? { creates: true } : {}),
      inputFields: inputFields ?? Object.fromEntries(Object.keys(payload).filter(key => key !== 'changes')
        .map(key => [key, key === 'next' ? 'nextAction' : key])) },
    cli: {
      command: ['task', action],
      positional: creates ? [] : ['taskId'],
      optionFields: { ...(creates ? { 'request-id': 'requestId' } : commonFlags), ...ownerContextFlags,
        ...(cliFields ?? Object.fromEntries(Object.keys(payload).map(key => [key, key]))) },
      booleanFlags: [...(creates ? [] : action === 'takeover' ? ['missing-id'] : ['unassigned']), ...cliBooleans],
      observeContext,
      assignmentEncoding: action === 'takeover' ? 'Use --assignment ID or --missing-id for an expired retained assignment.' : creates ? 'Create has no observed revision or assignment fence.' : 'Use --assignment ID or --unassigned, never both. Preserve omitted --generation for historical replay; supplied generation requires an ID form. Store validates fresh ownership. Literal ID "null" stays a string.',
      context: creates ? 'The outer CLI prepares the native criterion and historical replay input before Store.'
        : 'The outer CLI handles project, actor, help and version; pass selected operation flags only.',
    },
    mcp: { name: toolName, mode: 'caller-bound',
      description: creates ? 'Create one task through the project Store. Omit id for a Store-generated ID; retain the original request ID for historical replay and recovery.'
        : 'Apply ' + action + ' to one task through the project Store. Use the original request ID and observed fences. A replay is historical; it grants no new assignment or launch.',
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false } },
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties, required: [...(creates ? ['requestId'] : ['taskId', 'requestId', 'expectedRevision']), ...required],
      ...(creates ? {} : { allOf: [...pairedFence, ...(edit ? editConditions : [])] }),
      'x-shift-maxEncodedBytes': INPUT_BYTES,
      description: 'Task mutation input only. Request identity is supplied before normalization; no project or actor override. The outer transport also checks its full framing budget.',
    },
  };
}
function freezeMetadata(value) {
  for (const child of Object.values(value)) if (child && typeof child === 'object') freezeMetadata(child);
  return Object.freeze(value);
}

const questionReadOperation = descriptor('question-read', 'shift_tasks_question_read',
  { questionId: id }, ['questionId'],
  { method: 'markQuestionRead', cliFields: {}, observeContext: true });
const questionResolveOperation = descriptor('question-resolve', 'shift_tasks_question_resolve',
  { questionId: id, text: text(100000, { nonblank: true }) }, ['questionId', 'text'],
  { method: 'resolveQuestion', cliFields: { text: 'text' }, observeContext: true });
for (const operation of [questionReadOperation, questionResolveOperation]) {
  operation.cli.positional = ['taskId', 'questionId'];
  operation.cli.booleanFlags = [];
  operation.cli.assignmentEncoding = 'Optional --assignment ID and --generation N preserve supplied fences; the CLI recovers omitted historical context from the original receipt.';
  delete operation.service.inputFields.questionId;
}
questionResolveOperation.service.inputFields.text = 'resolution';

export const TASK_OPERATION_REGISTRY = freezeMetadata({
  edit: descriptor('edit', 'shift_tasks_edit', { changes, reason }, ['changes'], { edit: true, method: 'editTask' }),
  'close-as-not-relevant': descriptor('close-as-not-relevant', 'shift_tasks_close_as_not_relevant',
    { reason }, ['assignmentId', 'reason'], { method: 'cancelTask' }),
  release: descriptor('release', 'shift_tasks_release', { reason, next: reason, evidence: reason },
    ['assignmentId', 'reason', 'next'], { assigned: true, method: 'releaseTask' }),
  takeover: descriptor('takeover', 'shift_tasks_takeover', { reason, next: reason },
    ['assignmentId', 'reason', 'next'], { assigned: true, method: 'takeoverTask' }),
  reopen: descriptor('reopen', 'shift_tasks_reopen', { reason, next: text(10000) },
    ['assignmentId', 'reason'], { method: 'reopenTask' }),
  comment: descriptor('comment', 'shift_tasks_comment', {
    text: text(100000, { nonblank: true }),
    kind: { type: 'string', enum: ['note', 'question'], default: 'note' },
  }, ['text'], { method: 'commentTask', cliFields: { text: 'text' },
    cliBooleans: ['question'], observeContext: true }),
  renew: descriptor('renew', 'shift_tasks_renew', {
    progress: reason, evidence: reason, next: reason,
    renewalNumber: { ...generation,
      description: 'Copy the original assignment.renewalNumber without incrementing it (0 stays 0). Keep the original request ID and operands after a lost reply.' },
  }, ['assignmentId', 'renewalNumber', 'progress', 'evidence'], {
    assigned: true, method: 'renewTask', observeContext: true,
    inputFields: { progress: 'progress', evidence: 'evidence', next: 'nextAction' },
    cliFields: { progress: 'progress', evidence: 'evidence', next: 'next', 'renewal-number': 'renewalNumber' },
  }),
  'bind-resource': descriptor('bind-resource', 'shift_tasks_bind_resource', {
    resource: { ...text(128, { nonblank: true }),
      pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$(?![\\s\\S])' },
  }, ['assignmentId', 'resource'], { assigned: true, method: 'bindResource', observeContext: true }),
  'author-accept': descriptor('author-accept', 'shift_tasks_author_accept', {
    decision: { type: 'string', enum: ['accepted', 'rejected'] }, evidence: reason,
  }, ['decision', 'evidence'], { method: 'recordAuthorAcceptance', observeContext: true }),
  transfer: descriptor('transfer', 'shift_tasks_transfer', {
    to: { type: 'object', additionalProperties: false,
      properties: { sessionUuid: { ...id,
        pattern: '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' },
      name: id, role: id }, required: ['sessionUuid', 'name'] },
    reason,
  }, ['assignmentId', 'to', 'reason'], {
    assigned: true, method: 'transferTask', observeContext: true,
    cliFields: { 'to-agent-id': 'to.sessionUuid', 'to-agent': 'to.name', 'to-role': 'to.role', reason: 'reason' },
  }),
  reassign: descriptor('reassign', 'shift_tasks_reassign', { to: recipientActor, reason },
    ['assignmentId', 'to', 'reason'], { assigned: true, method: 'reassignTask',
      cliFields: {
        'to-agent-id': 'to.sessionUuid',
        'to-agent': 'to.name',
        'to-role': 'to.role',
        reason: 'reason',
      },
      observeContext: true }),
  'question-read': questionReadOperation,
  'question-resolve': questionResolveOperation,
  claim: descriptor('claim', 'shift_tasks_claim', { prepare: { type: 'boolean' } },
    ['assignmentId'], { method: 'claimTask', cliBooleans: ['prepare'], observeContext: true }),
  create: descriptor('create', 'shift_tasks_create', {
    id, title: text(10000, { nonblank: true }),
    acceptance: { anyOf: [text(100000, { nonblank: true }), { type: 'object', additionalProperties: true }],
      description: 'Native acceptance string or object containing criterion; M04 owns semantic validation.' },
    source: text(10000), priority: { type: 'integer', minimum: 0, maximum: 4 },
    role: changes.properties.role, resource: changes.properties.resource,
    dependencies: { type: 'array', items: id, uniqueItems: true }, next: text(10000),
  }, ['title', 'acceptance'], { creates: true, method: 'createTask', observeContext: true,
    cliBooleans: ['requires-author-acceptance'],
    cliFields: { id: 'id', title: 'title', acceptance: 'acceptance', source: 'source', priority: 'priority',
      role: 'role', resource: 'resource', next: 'next', 'depends-on': 'dependencies',
      artifact: 'artifact', sha256: 'sha256', deployment: 'deployment',
      'review-subject': 'reviewSubject', 'review-sha256': 'reviewSha256',
      'review-revision': 'reviewRevision', 'review-authors': 'reviewAuthors' } }),
  finish: descriptor('finish', 'shift_tasks_finish', {
    verification: { type: 'object', additionalProperties: false,
      properties: { ref: reason }, required: ['ref'] },
  }, ['assignmentId', 'verification'], { assigned: true, method: 'finishTask',
    cliFields: { evidence: 'verification' }, observeContext: true }),
  review: descriptor('review', 'shift_tasks_review', { decision, artifact: reason, reason },
    ['assignmentId', 'decision', 'artifact', 'reason'], { method: 'reviewTask', observeContext: true,
      inputFields: { decision: 'decision', artifact: 'artifactRef', reason: 'rationale' } }),
  resume: descriptor('resume', 'shift_tasks_resume', {}, ['assignmentId'],
    { assigned: true, method: 'resumeTask', observeContext: true }),
  wait: descriptor('wait', 'shift_tasks_wait', {
    runId: { ...text(128, { nonblank: true }),
      pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$(?![\\s\\S])' },
    receiptRef: reason, next: reason, release: { type: 'boolean' },
  }, ['assignmentId', 'runId', 'next'], { assigned: true, method: 'waitTask', observeContext: true,
    cliFields: { run: 'runId', receipt: 'receiptRef', next: 'next' }, cliBooleans: ['release'],
    inputFields: { next: 'nextAction', release: 'release' } }),
});

// M13 checks decoded operands, not the JSON spelling: "\\ud800" is legitimate text.
// Only closed operand names and recognized child fields may appear in a refusal.
const storedChildren = new Set(['title', 'source', 'criterion', 'description', 'dependencies', 'blocker',
  'next', 'role', 'resource', 'sessionUuid', 'name', 'ref', 'upsert', 'remove', 'id', 'criticality',
  'scope', 'instructions', 'coordinatorSessionUuids', 'preparationClaimRoleIds', 'path', 'sha256',
  'type', 'artifact', 'expectedSha256', 'deploymentId', 'expectedBinding', 'bindingSha256',
  'manifestSha256', 'independentReview', 'authors', 'subject', 'revision']);
export function storedTextRefusal(input, actorName) {
  const refused = field => ({ ok: false, dispatched: false, effect: 'absent',
    error: { code: 'UTF8_TEXT_INVALID', field, message: field + ': unpaired UTF-16 surrogate.' } });
  if (typeof actorName === 'string' && !actorName.isWellFormed()) return refused('actor.name');
  const pending = [[input, 'input']];
  while (pending.length) {
    const [object, parent] = pending.pop();
    for (const [key, value] of Object.entries(object)) {
      if (!key.isWellFormed()) return refused(parent);
      const field = parent === 'input' || (parent.length < 96 && storedChildren.has(key))
        ? parent + '.' + key : parent;
      if (typeof value === 'string' && !value.isWellFormed()) return refused(field);
      if (value !== null && typeof value === 'object') pending.push([value, field]);
    }
  }
}

function invalid(operation, field, message) {
  fail('TASK_OPERATION_INPUT_INVALID', field + ': ' + message, {
    operation, field, retrySafe: false, effect: 'absent',
  });
}
function typeMatches(value, type) {
  if (type === 'null') return value === null;
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  if (type === 'integer') return Number.isSafeInteger(value);
  return typeof value === type;
}
function validate(value, schema, operation, field) {
  if (schema.anyOf) {
    const choice = schema.anyOf.find(item => typeMatches(value, item.type));
    if (!choice) invalid(operation, field, 'The field has an unsupported JSON type.');
    return validate(value, choice, operation, field);
  }
  if (!typeMatches(value, schema.type)) invalid(operation, field, 'The field has an unsupported JSON type.');
  if (schema.enum && !schema.enum.includes(value)) invalid(operation, field, 'The field has an unsupported value.');
  if (schema.type === 'string') {
    const units = schema['x-shift-maxUtf16Units'];
    if ((units !== undefined && value.length > units) ||
        (schema.minLength !== undefined && value.length < schema.minLength) ||
        (schema.pattern !== undefined && !new RegExp(schema.pattern, 'u').test(value)) ||
        (schema['x-shift-noSurroundingWhitespace'] && value.trim() !== value)) {
      invalid(operation, field, 'The string does not meet its declared length or content bound.');
    }
  } else if (schema.type === 'integer') {
    if (value < schema.minimum || value > schema.maximum) invalid(operation, field, 'The integer is outside its declared range.');
  } else if (schema.type === 'array') {
    for (const item of value) validate(item, schema.items, operation, field);
    if (schema.uniqueItems && new Set(value).size !== value.length) invalid(operation, field, 'Dependency IDs must be unique.');
  } else if (schema.type === 'object' && schema.additionalProperties === false) {
    const keys = Object.keys(value);
    if (schema.minProperties !== undefined && keys.length < schema.minProperties) invalid(operation, field, 'At least one changed field is required.');
    for (const key of keys) {
      if (!has(schema.properties, key)) invalid(operation, field, 'An unsupported field was supplied.');
      validate(value[key], schema.properties[key], operation, field + '.' + key);
    }
    for (const key of schema.required ?? []) if (!has(value, key)) invalid(operation, field + '.' + key, 'A required field is missing.');
  }
}
function jsonCopy(value, operation) {
  let encoded;
  try {
    encoded = JSON.stringify(value, (_key, item) => {
      if (item === undefined || ['function', 'symbol', 'bigint'].includes(typeof item) ||
          (typeof item === 'number' && !Number.isFinite(item))) throw new TypeError('Not JSON data');
      return item;
    });
  } catch (error) {
    if (!(error instanceof RangeError)) invalid(operation, 'input', 'Input must contain JSON data.');
    // Bounded JSON can be deeper than JSON.stringify's call stack. Preserve the
    // ordinary caller semantics and use the existing iterative encoder here.
    try { encoded = canonicalJson(value, { maxBytes: INPUT_BYTES }); }
    catch { invalid(operation, 'input', 'Input must contain JSON data.'); }
  }
  if (typeof encoded !== 'string' || Buffer.byteLength(encoded, 'utf8') > INPUT_BYTES) {
    invalid(operation, 'input', 'Encoded operation input exceeds the control-input budget.');
  }
  return JSON.parse(encoded);
}
function normalize(definition, input) {
  const operation = definition.action;
  validate(input, definition.inputSchema, operation, 'input');
  const copy = jsonCopy(input, operation);
  // Match the existing CLI recipient identity without changing its name or role.
  if (operation === 'transfer') copy.to.sessionUuid = copy.to.sessionUuid.toLowerCase();
  if (operation === 'takeover' && copy.assignmentId?.missing === true) copy.assignmentId = null;
  const hasId = has(copy, 'assignmentId'), hasGeneration = has(copy, 'assignmentGeneration');
  // Exact historical receipt inputs may omit generation. Never invent one here;
  // Store validates fresh ownership after its receipt-replay lookup.
  if (hasGeneration && !hasId) invalid(operation, 'assignment', 'A supplied assignment generation requires an assignment ID or explicit null.');
  if (operation === 'edit') {
    if ((has(copy.changes, 'role') || has(copy.changes, 'resource')) && !hasId) {
      invalid(operation, 'assignment', 'Role or resource edits require the observed assignment ID or explicit null.');
    }
    if (copy.changes.blocker === null && !has(copy, 'reason')) {
      invalid(operation, 'reason', 'Clearing an administrative blocker requires a reason.');
    }
  }
  return { operation, ...copy };
}

/** Parse only explicit owner context for registry and legacy CLI mutation routes. */
export function normalizeTaskOwnerContextCLI(flags, operation) {
  const context = {};
  if (has(flags, 'owner-proof')) {
    const encoded = flags['owner-proof'];
    if (typeof encoded !== 'string' || Buffer.byteLength(encoded, 'utf8') > INPUT_BYTES)
      invalid(operation, 'ownerProof', 'The owner proof must be JSON within the input budget.');
    try { context.ownerProof = JSON.parse(encoded); }
    catch { invalid(operation, 'ownerProof', 'The owner proof must be valid JSON.'); }
    validate(context.ownerProof, ownerContextProperties.ownerProof, operation, 'input.ownerProof');
  }
  if (has(flags, 'policy-revision')) {
    const encoded = flags['policy-revision'];
    if (typeof encoded !== 'string' || (encoded !== 'null' && !/^\d+$/.test(encoded)))
      invalid(operation, 'expectedPolicyRevision', 'The policy revision must be null or a positive decimal integer.');
    context.expectedPolicyRevision = encoded === 'null' ? null : Number(encoded);
    validate(context.expectedPolicyRevision, ownerContextProperties.expectedPolicyRevision, operation, 'input.expectedPolicyRevision');
  }
  return jsonCopy(context, operation);
}

/** Normalize already parsed CLI operation flags, after outer context selection. */
export function normalizeTaskOperationCLI(parsed) {
  const operation = Array.isArray(parsed?.positional) ? parsed.positional[1] : undefined;
  const definition = typeof operation === 'string' && has(TASK_OPERATION_REGISTRY, operation)
    ? TASK_OPERATION_REGISTRY[operation] : null;
  if (!definition) invalid('unknown', 'command', 'The task operation is unsupported.');
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed) ||
      Object.keys(parsed).some(key => !['flags', 'positional'].includes(key)) ||
      parsed.positional.length !== 2 + definition.cli.positional.length || parsed.positional[0] !== 'task' ||
      !typeMatches(parsed.flags, 'object')) {
    invalid(operation, 'command', 'Use one task operation with one task ID and parsed operation flags.');
  }
  const fields = definition.cli.optionFields;
  const input = { ...Object.fromEntries(definition.cli.positional.map((field, index) => [field, parsed.positional[index + 2]])),
    ...normalizeTaskOwnerContextCLI(parsed.flags, operation) };
  for (const [flag, value] of Object.entries(parsed.flags)) {
    if (operation === 'claim' && flag === 'prepare') {
      if (value !== true) invalid(operation, flag, '--prepare is a boolean switch.');
      input.prepare = true;
      continue;
    }
    if (operation === 'wait' && flag === 'release') {
      if (value !== true) invalid(operation, flag, '--release is a boolean switch.');
      input.release = true;
      continue;
    }
    if (operation === 'comment' && flag === 'question') {
      if (value !== true) invalid(operation, flag, '--question is a boolean switch.');
      input.kind = 'question';
      continue;
    }
    if (operation === 'takeover' && flag === 'missing-id') {
      if (value !== true || has(parsed.flags, 'assignment')) invalid(operation, flag, 'Use either --assignment ID or --missing-id.');
      input.assignmentId = { missing: true };
      continue;
    }
    if (flag === 'unassigned' && definition.cli.booleanFlags.includes(flag)) {
      if (value !== true) invalid(operation, flag, '--unassigned is a boolean switch.');
      continue;
    }
    if (has(ownerContextFlags, flag)) continue;
    if (!has(fields, flag) || typeof value !== 'string') invalid(operation, 'flags', 'An unsupported flag or flag value was supplied.');
    const field = fields[flag];
    if (field === 'expectedRevision' || field === 'assignmentGeneration' || field === 'renewalNumber') {
      if (!/^\d+$/.test(value)) invalid(operation, field, 'The flag requires a decimal integer.');
      input[field] = Number(value);
    } else if (field === 'changes') {
      if (Buffer.byteLength(value, 'utf8') > INPUT_BYTES) invalid(operation, field, 'The JSON changes operand exceeds the input budget.');
      try { input.changes = JSON.parse(value); }
      catch { invalid(operation, field, 'The changes operand must be JSON.'); }
    } else if ((operation === 'transfer' || operation === 'reassign') && field.startsWith('to.')) {
      (input.to ??= {})[field.slice(3)] = value;
    } else if (field === 'verification') input.verification = { ref: value };
    else input[field] = value;
  }
  if (has(parsed.flags, 'unassigned')) {
    if (has(parsed.flags, 'assignment')) invalid(operation, 'assignment', '--assignment and --unassigned cannot be combined.');
    input.assignmentId = null;
  }
  return normalize(definition, input);
}

/** Normalize JSON arguments for a caller-bound tool; no dispatch occurs. */
export function normalizeTaskOperationMCP(toolName, input) {
  const definition = Object.values(TASK_OPERATION_REGISTRY).find(item => item.mcp.name === toolName);
  if (!definition) invalid('unknown', 'tool', 'The task operation tool is unsupported.');
  return normalize(definition, input);
}


/** Preserve the normalized request exactly, including omitted historical fences. */
export function dispatchTaskOperation(store, normalized, actor, options = {}) {
  const definition = TASK_OPERATION_REGISTRY[normalized.operation];
  if (!definition) invalid('unknown', 'operation', 'The task operation is unsupported.');
  const input = definition.service.changes ? { ...normalized.changes } : {};
  if (has(input, 'next')) {
    input.nextAction = input.next;
    delete input.next;
  }
  for (const [from, to] of Object.entries(definition.service.inputFields)) {
    if (has(normalized, from)) input[to] = normalized[from];
  }
  const context = taskOperationContext(normalized, actor);
  if (normalized.operation === 'question-read') {
    return store.markQuestionRead(normalized.taskId, normalized.questionId, context, options);
  }
  if (normalized.operation === 'question-resolve') {
    return store.resolveQuestion(normalized.taskId, normalized.questionId, input, context, options);
  }
  return definition.service.creates
    ? store[definition.service.method](input, context, options)
    : store[definition.service.method](normalized.taskId, input, context, options);
}

/** Keep explicit caller fences and the absence of historical generation intact. */
export function taskOperationContext(normalized, actor) {
  const context = { actor };
  for (const key of ['requestId', 'expectedRevision', 'assignmentId', 'assignmentGeneration', 'ownerProof', 'expectedPolicyRevision']) {
    if (has(normalized, key)) context[key] = normalized[key];
  }
  if (has(normalized, 'renewalNumber')) context.expectedRenewalNumber = normalized.renewalNumber;
  if (normalized.operation === 'wait' && context.ownerProof !== undefined) {
    // Preserve caller choices before inspection resolves additional run fields.
    const publicInput = { runId: normalized.runId, next: normalized.next };
    for (const key of ['receiptRef', 'release']) {
      if (has(normalized, key)) publicInput[key] = normalized[key];
    }
    context.ownerPublicInput = Object.freeze(publicInput);
  }
  return context;
}

// Never accept a caller-provided outcome. Inspect only the retained run,
// after checking the coordinator's own grant and the explicit release
// fence. Store repeats the checks and validates the inspection at commit.
export async function inspectFinalRelease(profile, store, id, context, inspect, operationContext) {
  if ((context.assignmentGeneration !== Number.MAX_SAFE_INTEGER - 1 &&
       context.expectedRevision !== Number.MAX_SAFE_INTEGER - 1) ||
      context.ownerProof !== undefined || !isCoordinator(profile, context.actor)) return;
  const evidence = store.getRequestEvidence(context.requestId);
  if (evidence.receipt || evidence.committed) return;
  const task = store.getTask(id);
  if (task.revision !== context.expectedRevision || task.assignment?.id !== context.assignmentId ||
      !needsFinalReleaseInspection(task, Date.now())) return;
  return inspect(profile, task, { operationContext });
}

/** Existing trusted-caller policy grants; Store still checks holder and fences. */
export function authorizeTaskOperation(profile, argument, { directTaskClaim = false } = {}) {
  const { action, actor, task, input } = argument;
  if (action === 'author_acceptance') return (profile.acceptance?.authorSessionIds || [])
    .some(value => String(value).toLowerCase() === actor.sessionUuid.toLowerCase());
  // Preserve the existing create grants inside Store, after historical replay.
  if (action === 'create') {
    if (input.acceptance?.criterion?.type === 'sha256') {
      selectArtifactScope(profile, input.acceptance.criterion.artifact);
    }
    const independent = independentReviewPolicy(input.acceptance?.criterion);
    if (independent) selectArtifactScope(profile, independent.subject.ref);
  }
  if (action === 'finish') return profile.acceptance?.technicalAcceptance === 'current-holder' &&
    typeof task?.assignment?.holder?.sessionUuid === 'string' &&
    task.assignment.holder.sessionUuid.toLowerCase() === actor.sessionUuid;
  if (action === 'technical_review') return isManualReviewer(profile, actor.sessionUuid, argument.reviewerSeat);
  const roleRegistry = profile.roles || [];
  // The trusted caller distinguishes task operations from role-join continuation.
  // Store invokes this policy only after historical receipt replay.
  if (action === 'claim' && directTaskClaim && roleRegistry.length > 0 && task.role !== null &&
      !roleRegistry.some(role => role.id === task.role)) {
    fail('ROLE_NOT_FOUND', "The task's role is not in the project registry.");
  }
  if (action === 'prepare_claim') return new Set(profile.policy?.preparationClaimRoleIds || []).has(task?.role) &&
    roleRegistry.some(role => role.id === task.role &&
      (role.scope !== 'resource' || role.resource === task.resource));
  if (action === 'wait_release') return profile.policy?.allowWaitRelease === true;
  // Expired-work takeover is on unless the profile turns it off.
  if (action === 'takeover') return profile.policy?.allowExpiredAssignmentTakeover !== false;
  if (action === 'reassign') return isCoordinator(profile, actor) ||
    hasProjectOwnerAdministrativeContext(argument);
  // Closing, reopening or editing work assigned to another session belongs to
  // its holder and the coordinators; unassigned work stays open.
  if (HELD_WORK_ACTIONS.has(action)) return mayChangeHeldWork(profile, argument);
  return true;
}

const HELD_WORK_ACTIONS = new Set(['edit', 'cancel', 'reopen']);
function isCoordinator(profile, actor) {
  return (profile.policy?.coordinatorSessionUuids ?? [])
    .some(id => String(id).toLowerCase() === String(actor?.sessionUuid).toLowerCase());
}
/** Holder, coordinator or an owner administrative grant; anyone for unassigned work. */
export function mayChangeHeldWork(profile, argument) {
  const { actor, task } = argument;
  if (task?.assignment == null) return true;
  const holder = task.assignment?.holder?.sessionUuid;
  if (typeof holder === 'string' && typeof actor?.sessionUuid === 'string' &&
      holder.toLowerCase() === actor.sessionUuid.toLowerCase()) return true;
  return isCoordinator(profile, actor) || hasProjectOwnerAdministrativeContext(argument);
}
